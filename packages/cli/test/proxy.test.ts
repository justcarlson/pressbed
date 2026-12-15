/**
 * HTTP and HTTPS proxy support of the CLI's HTTP client: `HTTPS_PROXY` through a CONNECT tunnel,
 * `HTTP_PROXY` with the full URL, Basic auth, `NO_PROXY` matching, clean failures, and no second
 * proxy hop when `NODE_USE_ENV_PROXY=1` is also set.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { NetError } from "../src/base.ts";
import { download, send, sendJson } from "../src/http.ts";
import { bypassesProxy, proxyFor } from "../src/proxy.ts";
import { tempDir } from "../../server/test/support/harness.ts";
import {
  closedPort,
  HOST,
  PAYLOAD,
  pki,
  proxyEnv,
  sendInNode,
  settle,
  sha256,
  startProxy,
  startTarget,
} from "./support/proxy.ts";

const TIMEOUT = { timeout: 30_000 };

const basic = (text: string): string => `Basic ${Buffer.from(text).toString("base64")}`;

describe("NO_PROXY matching", () => {
  const url = (text: string): URL => new URL(text);
  const cases: ReadonlyArray<readonly [string, string, boolean]> = [
    ["*", "https://pressbed.test/", true],
    ["", "https://pressbed.test/", false],
    ["pressbed.test", "https://pressbed.test/", true],
    ["pressbed.test", "https://api.pressbed.test/", true],
    ["pressbed.test", "https://notpressbed.test/", false],
    [".pressbed.test", "https://api.pressbed.test/", true],
    ["*.pressbed.test", "https://api.pressbed.test/", true],
    ["other.test, pressbed.test", "https://PRESSBED.test/", true],
    ["pressbed.test:8443", "https://pressbed.test:8443/", true],
    ["pressbed.test:8443", "https://pressbed.test/", false],
    ["pressbed.test:443", "https://pressbed.test/", true],
    ["10.0.0.0/8", "http://10.1.2.3/", true],
    ["10.0.0.0/8", "http://100.64.0.1/", false],
    ["100.64.0.0/10", "http://100.64.0.1/", true],
    ["100.64.0.0/10", "http://100.127.255.254/", true],
    ["100.64.0.0/10", "http://100.128.0.1/", false],
    ["100.64.0.0/10", "http://10.1.2.3/", false],
    ["10.0.0.0/8", "http://pressbed.test/", false],
    ["10.0.0.0/33", "http://10.1.2.3/", false],
    ["0.0.1", "http://10.0.0.1/", false],
    ["localhost,127.0.0.1,::1", "http://localhost:3000/", true],
    ["localhost,127.0.0.1,::1", "http://127.0.0.1:3000/", true],
    ["localhost,127.0.0.1,::1", "http://[::1]:3000/", true],
    ["localhost,127.0.0.1,::1", "http://127.0.0.2/", false],
    ["[::1]:3000", "http://[::1]:3000/", true],
    ["[::1]:3000", "http://[::1]:3001/", false],
    ["fd00::/8", "http://[fd12::1]/", true],
    ["fd00::/8", "http://[fe80::1]/", false],
    ["fd00::/8", "http://10.1.2.3/", false],
  ];
  it.each(cases)("%j against %s is %s", (list, target, expected) => {
    assert.strictEqual(bypassesProxy(url(target), list), expected);
  });
});

describe("proxy choice", () => {
  it("uses the variable that matches the scheme, and the upper case name first", () => {
    const env = {
      HTTPS_PROXY: "http://secure:1",
      http_proxy: "http://plain:2",
      https_proxy: "http://lower:3",
    };
    assert.strictEqual(proxyFor(new URL("https://pressbed.test/"), env)?.url.host, "secure:1");
    assert.strictEqual(proxyFor(new URL("http://pressbed.test/"), env)?.url.host, "plain:2");
    assert.isUndefined(proxyFor(new URL("http://pressbed.test/"), {}));
  });

  it("decodes credentials and ignores a proxy it cannot use", () => {
    const named = proxyFor(new URL("https://pressbed.test/"), {
      HTTPS_PROXY: "https://us%40er:p%3Ass@proxy.test:8443",
    });
    assert.strictEqual(named?.url.protocol, "https:");
    assert.strictEqual(named?.authorization, basic("us@er:p:ss"));
    assert.strictEqual(
      proxyFor(new URL("http://pressbed.test/"), { HTTP_PROXY: "proxy.test:3128" })?.url.host,
      "proxy.test:3128",
    );
    assert.isUndefined(
      proxyFor(new URL("http://pressbed.test/"), { HTTP_PROXY: "socks5://proxy.test:1080" }),
    );
    assert.isUndefined(
      proxyFor(new URL("http://pressbed.test/"), { HTTP_PROXY: "http://p:1", NO_PROXY: ".test" }),
    );
  });
});

describe("through a proxy", () => {
  it.live(
    "https goes through a CONNECT tunnel, with SNI, and sendJson works",
    () =>
      Effect.gen(function* () {
        const certs = yield* pki;
        const target = yield* startTarget(certs);
        const proxy = yield* startProxy();
        yield* proxyEnv({ https: `http://127.0.0.1:${proxy.port}` });
        const url = `https://${HOST}:${target.port}/hello`;
        const plain = yield* send({ url });
        assert.strictEqual(plain.status, 200);
        const posted = yield* sendJson(url, { method: "POST", token: "tok", payload: { a: 1 } });
        assert.strictEqual(posted.status, 200);
        assert.deepStrictEqual(proxy.connects, [
          `${HOST}:${target.port}`,
          `${HOST}:${target.port}`,
        ]);
        assert.strictEqual(proxy.connectHeaders[0]?.host, `${HOST}:${target.port}`);
        assert.isUndefined(proxy.connectHeaders[0]?.["proxy-authorization"]);
        assert.deepStrictEqual(target.sni, [HOST, HOST]);
        assert.strictEqual(target.seen[1]?.headers["authorization"], "Bearer tok");
        assert.strictEqual(target.seen[1]?.length, '{"a":1}'.length);
        assert.isTrue(yield* settle(() => proxy.openSockets() === 0));
      }),
    TIMEOUT,
  );

  it.live(
    "https sends decoded Basic credentials to the proxy, and sets no SNI for an IP",
    () =>
      Effect.gen(function* () {
        const certs = yield* pki;
        const target = yield* startTarget(certs);
        const proxy = yield* startProxy({ auth: basic("us@er:p:ss") });
        yield* proxyEnv({ https: `http://us%40er:p%3Ass@127.0.0.1:${proxy.port}` });
        const named = yield* send({ url: `https://${HOST}:${target.port}/` });
        const literal = yield* send({ url: `https://127.0.0.1:${target.port}/` });
        assert.strictEqual(named.status, 200);
        assert.strictEqual(literal.status, 200);
        assert.deepStrictEqual(target.sni, [HOST, undefined]);
        assert.strictEqual(proxy.connectHeaders[0]?.["proxy-authorization"], basic("us@er:p:ss"));
      }),
    TIMEOUT,
  );

  it.live(
    "https streams an upload and saves a download through the tunnel",
    () =>
      Effect.gen(function* () {
        const certs = yield* pki;
        const target = yield* startTarget(certs);
        const proxy = yield* startProxy();
        const dir = yield* tempDir;
        yield* proxyEnv({ https: `http://127.0.0.1:${proxy.port}` });
        const chunks = [Buffer.alloc(100_000, 1), Buffer.alloc(50_000, 2)];
        const upload = yield* send({
          url: `https://${HOST}:${target.port}/up`,
          method: "PUT",
          headers: { "Content-Length": "150000" },
          stream: Readable.from(chunks),
        });
        assert.strictEqual(upload.status, 200);
        assert.strictEqual(target.seen[0]?.sha256, sha256(Buffer.concat(chunks)));
        const file = join(dir, "got.bin");
        const saved = yield* download(`https://${HOST}:${target.port}/file`, {}, file);
        assert.strictEqual(saved.status, 200);
        assert.strictEqual(saved.sha256, sha256(PAYLOAD));
        assert.strictEqual(
          createHash("sha256").update(readFileSync(file)).digest("hex"),
          saved.sha256,
        );
        assert.strictEqual(proxy.connects.length, 2);
      }),
    TIMEOUT,
  );

  it.live(
    "an https proxy URL carries both an https and an http target",
    () =>
      Effect.gen(function* () {
        const certs = yield* pki;
        const secureTarget = yield* startTarget(certs);
        const plainTarget = yield* startTarget(undefined);
        const proxy = yield* startProxy({ secure: certs, auth: basic("u:p") });
        const via = `https://u:p@127.0.0.1:${proxy.port}`;
        yield* proxyEnv({ http: via, https: via });
        const tunneled = yield* send({ url: `https://${HOST}:${secureTarget.port}/a` });
        const forwarded = yield* send({ url: `http://${HOST}:${plainTarget.port}/b` });
        assert.strictEqual(tunneled.status, 200);
        assert.strictEqual(forwarded.status, 200);
        assert.strictEqual(plainTarget.seen[0]?.url, "/b");
      }),
    TIMEOUT,
  );

  it.live(
    "http sends the full URL and Host to the proxy, with auth, for send and download",
    () =>
      Effect.gen(function* () {
        const target = yield* startTarget(undefined);
        const proxy = yield* startProxy({ auth: basic("user:pass") });
        const dir = yield* tempDir;
        yield* proxyEnv({ http: `http://user:pass@127.0.0.1:${proxy.port}` });
        const answer = yield* send({
          url: `http://${HOST}:${target.port}/a?b=1`,
          method: "POST",
          body: "x",
        });
        assert.strictEqual(answer.status, 200);
        assert.strictEqual(proxy.forwards[0]?.url, `http://${HOST}:${target.port}/a?b=1`);
        assert.strictEqual(proxy.forwards[0]?.headers.host, `${HOST}:${target.port}`);
        assert.strictEqual(proxy.forwards[0]?.headers["proxy-authorization"], basic("user:pass"));
        assert.strictEqual(target.seen[0]?.url, "/a?b=1");
        assert.strictEqual(target.seen[0]?.length, 1);
        const saved = yield* download(
          `http://${HOST}:${target.port}/file`,
          {},
          join(dir, "got.bin"),
        );
        assert.strictEqual(saved.sha256, sha256(PAYLOAD));
        assert.strictEqual(proxy.forwards.length, 2);
      }),
    TIMEOUT,
  );

  it.live(
    "a host in NO_PROXY is reached directly",
    () =>
      Effect.gen(function* () {
        const target = yield* startTarget(undefined);
        const proxy = yield* startProxy();
        const via = `http://127.0.0.1:${proxy.port}`;
        yield* proxyEnv({ http: via, https: via, no: "127.0.0.1" });
        const direct = yield* send({ url: `http://127.0.0.1:${target.port}/` });
        assert.strictEqual(direct.status, 200);
        assert.strictEqual(proxy.forwards.length, 0);
        assert.strictEqual(target.seen.length, 1);
      }),
    TIMEOUT,
  );
});

describe("proxy failures", () => {
  it.live(
    "a refused tunnel or an unreachable proxy is a NetError",
    () =>
      Effect.gen(function* () {
        const certs = yield* pki;
        const target = yield* startTarget(certs);
        const url = `https://${HOST}:${target.port}/`;
        const refusals = [403, 502, 407];
        const messages: Array<string> = [];
        for (const code of refusals) {
          const proxy = yield* startProxy({ refuse: code });
          yield* proxyEnv({ https: `http://127.0.0.1:${proxy.port}` });
          const problem = yield* Effect.flip(send({ url }));
          assert.instanceOf(problem, NetError);
          messages.push(problem.message);
          assert.isTrue(yield* settle(() => proxy.openSockets() === 0));
        }
        assert.deepStrictEqual(
          messages.map((text) => /HTTP (\d+)/u.exec(text)?.[1]),
          refusals.map(String),
        );
        yield* proxyEnv({ https: `http://127.0.0.1:${yield* closedPort}` });
        assert.instanceOf(yield* Effect.flip(send({ url })), NetError);
      }),
    TIMEOUT,
  );

  it.live(
    "a proxy that never answers times out and leaves no socket open",
    () =>
      Effect.gen(function* () {
        const proxy = yield* startProxy({ hang: true });
        yield* proxyEnv({ https: `http://127.0.0.1:${proxy.port}` });
        const problem = yield* Effect.flip(send({ url: `https://${HOST}/`, timeoutMs: 150 }));
        assert.strictEqual(problem.message, "request timed out");
        assert.isTrue(yield* settle(() => proxy.openSockets() === 0));
      }),
    TIMEOUT,
  );

  it.live(
    "interrupting a request through a proxy closes the tunnel",
    () =>
      Effect.gen(function* () {
        const proxy = yield* startProxy({ hang: true });
        yield* proxyEnv({ https: `http://127.0.0.1:${proxy.port}` });
        const fiber = yield* Effect.forkChild(send({ url: `https://${HOST}/`, timeoutMs: 30_000 }));
        assert.isTrue(yield* settle(() => proxy.connects.length === 1));
        yield* Fiber.interrupt(fiber);
        assert.isTrue(yield* settle(() => proxy.openSockets() === 0));
      }),
    TIMEOUT,
  );

  it.live(
    "an upload stream error before CONNECT completes returns NetError and closes the tunnel",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const proxy = yield* startProxy({ hang: true });
        yield* proxyEnv({ https: `http://127.0.0.1:${proxy.port}` });
        const stream = createReadStream(join(dir, "missing.bin"));
        const problem = yield* Effect.flip(
          send({ url: `https://${HOST}/upload`, method: "PUT", stream, timeoutMs: 30_000 }),
        );
        assert.instanceOf(problem, NetError);
        assert.isTrue(yield* settle(() => proxy.openSockets() === 0));
      }),
    TIMEOUT,
  );

  it.live(
    "a refused proxy tunnel destroys the pending upload stream",
    () =>
      Effect.gen(function* () {
        const proxy = yield* startProxy({ refuse: 403 });
        yield* proxyEnv({ https: `http://127.0.0.1:${proxy.port}` });
        const stream = Readable.from(["chunk"]);
        const problem = yield* Effect.flip(
          send({ url: `https://${HOST}/upload`, method: "PUT", stream }),
        );
        assert.instanceOf(problem, NetError);
        assert.isTrue(stream.destroyed);
        assert.isTrue(yield* settle(() => proxy.openSockets() === 0));
      }),
    TIMEOUT,
  );
});

describe("NODE_USE_ENV_PROXY", () => {
  it.live(
    "does not send a request through the proxy twice",
    () =>
      Effect.gen(function* () {
        const certs = yield* pki;
        const secureTarget = yield* startTarget(certs);
        const plainTarget = yield* startTarget(undefined);
        const proxy = yield* startProxy();
        const via = `http://127.0.0.1:${proxy.port}`;
        const env = {
          HTTP_PROXY: via,
          HTTPS_PROXY: via,
          NODE_EXTRA_CA_CERTS: certs.certFile,
        };
        const secure = yield* sendInNode(`https://${HOST}:${secureTarget.port}/s`, env);
        assert.match(secure, /"ok":true,"status":200/u);
        const plain = yield* sendInNode(`http://${HOST}:${plainTarget.port}/p`, env);
        assert.match(plain, /"ok":true,"status":200/u);
        assert.deepStrictEqual(proxy.connects, [`${HOST}:${secureTarget.port}`]);
        assert.deepStrictEqual(
          proxy.forwards.map((item) => item.url),
          [`http://${HOST}:${plainTarget.port}/p`],
        );
      }),
    TIMEOUT,
  );
});
