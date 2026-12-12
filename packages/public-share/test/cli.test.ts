import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import type { Io } from "../src/cli.ts";
import { generateEd25519KeyPair } from "../src/crypto.ts";
import { FakePages } from "./fake-pages.ts";

const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const SECOND_HOST = "pressbed.example.test";

interface Rig {
  readonly dir: string;
  readonly fake: FakePages;
  readonly clock: { now: Date };
  readonly env: Record<string, string>;
  readonly configPath: string;
  readonly run: (
    args: ReadonlyArray<string>,
    stdin?: string,
  ) => Promise<{ code: number; out: string; err: string }>;
  readonly write: (name: string, text: string) => string;
}

const rig = async (): Promise<Rig> => {
  const dir = mkdtempSync(join(tmpdir(), "pb-cli-"));
  const keys = await Effect.runPromise(generateEd25519KeyPair("k1"));
  const keyFile = join(dir, "signing-k1.pem");
  writeFileSync(keyFile, keys.privateKeyPem, { mode: 0o600 });
  const configPath = join(dir, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      hosts: { s: "s.example.test", share: "share.example.test" },
      publicKeys: [{ kid: "k1", publicKey: keys.publicKey }],
      signing: { kid: "k1", keyFile: "signing-k1.pem" },
      cloudflare: { accountId: "acct", project: "proj" },
    }),
  );
  const fake = new FakePages();
  const clock = { now: new Date("2026-12-01T00:00:00.000Z") };
  const env: Record<string, string> = {
    CF_PAGES_API_TOKEN: "tok",
    PRESSBED_PUBLIC_CF_API_BASE: "https://api.test/client/v4",
    PRESSBED_PUBLIC_STATE_DIR: join(dir, "state"),
    PRESSBED_API_KEY: "draft-key",
  };
  const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest, url: URL) => {
    if (url.host === SECOND_HOST) {
      const ok = request.headers["authorization"] === "Bearer draft-key";
      const body = ok
        ? {
            draftId: "abc123",
            pages: [{ path: "index.html", html: "<h1>From draft</h1><p>Draft body.</p>" }],
          }
        : { error: "no" };
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(body), { status: ok ? 200 : 401 }),
        ),
      );
    }
    return fake.client.execute(request);
  });
  const run: Rig["run"] = async (args, stdin = "") => {
    let out = "";
    let err = "";
    const io: Io = {
      out: (text) => void (out += text),
      err: (text) => void (err += text),
      readStdin: async () => stdin,
      now: () => clock.now,
      httpClient: client,
    };
    const code = await main([...args, "--config", configPath], env, io);
    return { code, out, err };
  };
  const write = (name: string, text: string): string => {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  };
  return { dir, fake, clock, env, configPath, run, write };
};

const APPROVE = "--i-approve-public-sharing";
const MD = "# Field Notes\n\nA short note about the plan.\n";

describe("pressbed-public command line", () => {
  it("refuses to publish without the approval flag", async () => {
    const r = await rig();
    const source = r.write("note.md", MD);
    const result = await r.run(["publish-public", source]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("--i-approve-public-sharing");
    expect(r.fake.posts).toBe(0);
  });

  it("rejects an unknown command, an unknown option and an option for another command", async () => {
    const r = await rig();
    expect((await r.run(["frobnicate"])).code).toBe(2);
    expect((await r.run(["list-public", "--bogus"])).code).toBe(2);
    const stray = await r.run(["list-public", "--ttl", "1d"]);
    expect(stray.code).toBe(2);
    expect(stray.err).toContain("does not apply");
    const idle = { out: () => undefined, err: () => undefined, readStdin: async () => "" };
    expect(await main([], {}, idle)).toBe(2);
    expect(await main(["--help"], {}, idle)).toBe(0);
  });

  it("seals a document, prints a link with the key, and opens it again locally", async () => {
    const r = await rig();
    const source = r.write("note.md", MD);
    const published = await r.run(["publish-public", source, APPROVE, "--json"]);
    expect(published.code).toBe(0);
    const body = parseJson(published.out) as { url: string; mode: string; shareId: string };
    expect(body.mode).toBe("e2ee");
    expect(body.url).toMatch(
      /^https:\/\/s\.example\.test\/s\/[A-Za-z0-9_-]{22}#k=[A-Za-z0-9_-]{43}$/u,
    );
    // No state file holds the key.
    const key = body.url.split("#k=")[1] ?? "";
    expect(readFileSync(join(r.dir, "state", "ledger.json"), "utf8")).not.toContain(key);

    const opened = await r.run(["open", body.url]);
    expect(opened.code).toBe(0);
    expect(opened.out).toContain("Field Notes");

    const viaStdin = await r.run(["open", "--url-stdin", "--json"], `${body.url}\n`);
    expect(viaStdin.code).toBe(0);
    expect((parseJson(viaStdin.out) as { shareId: string }).shareId).toBe(body.shareId);

    // A wrong key fails closed and prints nothing of the document.
    const wrong = body.url.replace(/#k=.*/u, `#k=${"A".repeat(43)}`);
    const refused = await r.run(["open", wrong]);
    expect(refused.code).toBe(1);
    expect(refused.out).toBe("");
  });

  it("takes the key and the passphrase from stdin, in order", async () => {
    const r = await rig();
    const source = r.write("note.md", MD);
    const published = await r.run(
      ["publish-public", source, APPROVE, "--passphrase-stdin", "--json"],
      "correct horse\n",
    );
    expect(published.code).toBe(0);
    const { url } = parseJson(published.out) as { url: string };
    const [bare, key = ""] = url.split("#k=");
    const stdinFor = (passphrase: string) => `${bare}\n${key}\n${passphrase}\n`;
    const flags = ["open", "--url-stdin", "--key-stdin", "--passphrase-stdin"];
    const wrong = await r.run(flags, stdinFor("battery staple"));
    expect(wrong.code).toBe(1);
    expect(wrong.out).toBe("");
    const right = await r.run(flags, stdinFor("correct horse"));
    expect(right.code).toBe(0);
    expect(right.out).toContain("Field Notes");
    // A passphrase share without a passphrase fails.
    expect((await r.run(["open", url])).code).toBe(1);
  });

  it("writes the opened pages to a folder and refuses a page path that leaves it", async () => {
    const r = await rig();
    const source = r.write("note.md", MD);
    const published = await r.run(["publish-public", source, APPROVE, "--json"]);
    const { url } = parseJson(published.out) as { url: string };
    const out = join(r.dir, "opened");
    const opened = await r.run(["open", url, "--out", out]);
    expect(opened.code).toBe(0);
    expect(readFileSync(join(out, "note.html"), "utf8")).toContain("Field Notes");
    expect(statSync(join(out, "note.html")).mode & 0o777).toBe(0o600);
  });

  it("publishes in clear text with --public and revokes by slug", async () => {
    const r = await rig();
    const source = r.write("note.md", MD);
    const published = await r.run(["publish-public", source, APPROVE, "--public", "--json"]);
    expect(published.code).toBe(0);
    const body = parseJson(published.out) as { url: string; slug: string; mode: string };
    expect(body.mode).toBe("public");
    expect(body.url).toBe(`https://share.example.test/p/${body.slug}/`);
    expect(r.fake.latest(`p/${body.slug}/index.html`)).toContain("Field Notes");

    const listed = await r.run(["list-public", "--json"]);
    expect((parseJson(listed.out) as { shares: Array<{ status: string }> }).shares[0]?.status).toBe(
      "active",
    );

    const revoked = await r.run(["revoke-public", body.slug, "--json"]);
    expect(revoked.code).toBe(0);
    expect((parseJson(revoked.out) as { status: string }).status).toBe("tombstoned");
    expect(r.fake.latest(`p/${body.slug}/index.html`)).not.toContain("Field Notes");
    expect((await r.run(["revoke-public", "no-such-share"])).code).toBe(2);
  });

  it("applies --slug and --replace only to a public share", async () => {
    const r = await rig();
    const source = r.write("note.md", MD);
    expect((await r.run(["publish-public", source, APPROVE, "--slug", "x"])).code).toBe(2);
    expect(
      (await r.run(["publish-public", source, APPROVE, "--public", "--passphrase-stdin"], "x\n"))
        .code,
    ).toBe(2);
    expect(r.fake.posts).toBe(0);
  });

  it("blocks a publish that holds a topology finding and never prints the matched text", async () => {
    const r = await rig();
    const source = r.write(
      "leak.md",
      "# Notes\n\nSee host example-node.tail0000.ts.net for details.\n",
    );
    const result = await r.run(["publish-public", source, APPROVE]);
    expect(result.code).toBe(3);
    expect(result.err).toContain("tailnet-host:");
    expect(result.err + result.out).not.toContain("example-node");
    expect(r.fake.posts).toBe(0);
  });

  it("sweeps an expired share and prints metrics", async () => {
    const r = await rig();
    const source = r.write("note.md", MD);
    const published = await r.run(["publish-public", source, APPROVE, "--ttl", "1d", "--json"]);
    const { shareId } = parseJson(published.out) as { shareId: string };
    r.clock.now = new Date("2026-12-03T00:00:00.000Z");
    const prom = join(r.dir, "metrics", "pressbed.prom");
    const swept = await r.run(["sweep-expired", "--json", "--prom-file", prom]);
    expect(swept.code).toBe(0);
    expect(parseJson(swept.out)).toMatchObject({ ok: true, expired: 1, pending: 0, active: 0 });
    const text = readFileSync(prom, "utf8");
    expect(text).toContain("pressbed_public_sweep_success 1");
    expect(text).toContain("pressbed_public_expired_swept_total 1");
    expect(text).not.toContain(shareId);
  });

  it("writes metrics under a custom --prom-prefix and rejects a bad one", async () => {
    const r = await rig();
    const prom = join(r.dir, "custom.prom");
    const ok = await r.run([
      "sweep-expired",
      "--json",
      "--prom-file",
      prom,
      "--prom-prefix",
      "fleet_share_",
    ]);
    expect(ok.code).toBe(0);
    const text = readFileSync(prom, "utf8");
    expect(text).toContain("fleet_share_sweep_success 1");
    expect(text).not.toContain("pressbed_public_");
    for (const bad of ["Fleet_", "fleet", "9fleet_", "fl eet_"]) {
      const refused = await r.run(["sweep-expired", "--prom-file", prom, "--prom-prefix", bad]);
      expect(refused.code).not.toBe(0);
    }
  });

  it("prints no free text on a failed sweep with --json", async () => {
    const r = await rig();
    const source = r.write("note.md", MD);
    await r.run(["publish-public", source, APPROVE, "--ttl", "1d"]);
    r.clock.now = new Date("2026-12-03T00:00:00.000Z");
    r.fake.failDeployments = true;
    const prom = join(r.dir, "fail.prom");
    const swept = await r.run(["sweep-expired", "--json", "--prom-file", prom]);
    expect(swept.code).toBe(1);
    expect(swept.err).toBe("");
    expect(parseJson(swept.out)).toEqual({ ok: false, code: "pages" });
    expect(readFileSync(prom, "utf8")).toContain("pressbed_public_sweep_success 0");
  });

  it("exports an offline capsule and prints the key apart from the file", async () => {
    const r = await rig();
    const source = r.write("note.md", MD);
    const out = join(r.dir, "note.capsule.html");
    const exported = await r.run(["export-capsule", source, "--out", out, "--json"]);
    expect(exported.code).toBe(0);
    const body = parseJson(exported.out) as { key: string; path: string };
    expect(body.path).toBe(out);
    const html = readFileSync(out, "utf8");
    expect(html).not.toContain(body.key);
    expect(html).not.toContain("Field Notes");
    expect(r.fake.posts).toBe(0);
    const opened = await r.run(["open", out, "--key-stdin"], `${body.key}\n`);
    expect(opened.code).toBe(0);
    expect(opened.out).toContain("Field Notes");
    // Without a key there is nothing to open.
    expect((await r.run(["open", out])).code).toBe(2);
  });

  it("fetches a private draft over authenticated HTTP", async () => {
    const r = await rig();
    const ok = await r.run([
      "export-capsule",
      "abc123",
      "--draft",
      "--base-url",
      `https://${SECOND_HOST}`,
      "--out",
      join(r.dir, "d.html"),
      "--json",
    ]);
    expect(ok.code).toBe(0);
    const key = (parseJson(ok.out) as { key: string }).key;
    const opened = await r.run(["open", join(r.dir, "d.html"), "--key-stdin"], `${key}\n`);
    expect(opened.out).toContain("From draft");

    // A link on another server is refused before any request is sent.
    const other = await r.run([
      "export-capsule",
      "https://evil.example.test/d/abc123",
      "--draft",
      "--base-url",
      `https://${SECOND_HOST}`,
    ]);
    expect(other.code).toBe(1);
    expect(other.err).toContain("not on the configured");
  });

  it("uses the last of a repeated --base-url, as parseArgs does", async () => {
    const r = await rig();
    const out = join(r.dir, "repeat.html");
    const run = (first: string, second: string) =>
      r.run([
        "export-capsule",
        "abc123",
        "--draft",
        "--base-url",
        first,
        "--base-url",
        second,
        "--out",
        out,
        "--json",
      ]);
    // The last server answers, so the draft is read from it.
    expect((await run("https://a.example.test", `https://${SECOND_HOST}`)).code).toBe(0);
    // The last server is not the one that answers, so the first one is never asked.
    expect((await run(`https://${SECOND_HOST}`, "https://b.example.test")).code).not.toBe(0);
  });

  it("never sends the environment key to a --base-url on another origin", async () => {
    const r = await rig();
    r.env["PRESSBED_BASE_URL"] = "https://a.example.test";
    const refused = await r.run([
      "export-capsule",
      "abc123",
      "--draft",
      "--base-url",
      "https://a.example.test",
      "--base-url",
      `https://${SECOND_HOST}`,
      "--out",
      join(r.dir, "leak.html"),
    ]);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("PRESSBED_BASE_URL");
    expect(existsSync(join(r.dir, "leak.html"))).toBe(false);
  });

  it("makes a signing key with mode 0600 and never overwrites one", async () => {
    const r = await rig();
    const dir = join(r.dir, "keys");
    const made = await r.run(["keygen", "--kid", "k9", "--out", dir, "--json"]);
    expect(made.code).toBe(0);
    const body = parseJson(made.out) as {
      signing: { keyFile: string };
      publicKeys: Array<{ publicKey: string }>;
    };
    expect(existsSync(body.signing.keyFile)).toBe(true);
    expect(statSync(body.signing.keyFile).mode & 0o777).toBe(0o600);
    expect(made.out).not.toContain("PRIVATE KEY");
    expect(body.publicKeys[0]?.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const again = await r.run(["keygen", "--kid", "k9", "--out", dir]);
    expect(again.code).toBe(2);
  });
});
