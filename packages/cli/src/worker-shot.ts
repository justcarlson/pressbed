/**
 * The `site_shot` step: a 1280x720 PNG of a served site, taken by a system Chromium that the worker
 * drives over the DevTools protocol with the built-in `WebSocket`.
 *
 * A site is user content, so the page is boxed in. Chromium resolves no name but the site host
 * (`--host-resolver-rules`), sends all traffic but the exact site host and port to a dead proxy
 * (loopback included), and every request that is not for the site origin is failed at the `Fetch`
 * domain. That domain never pauses a WebSocket handshake, and `Network.setBlockedURLs` does not
 * stop one either, so the proxy rules are the wall for sockets. The temp profile and the process group are
 * removed on every exit.
 */
import { Effect, Option } from "effect";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonOf, recOf, strOf, tryOption } from "./base.ts";
import type { Rec } from "./base.ts";
import { StepError, finished, runTool, skipped } from "./worker-media.ts";
import type { Outcome, Processor, Work } from "./worker-media.ts";

export const SHOT_WIDTH = 1280;
export const SHOT_HEIGHT = 720;
const START_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 30_000;
const LOAD_TIMEOUT_MS = 20_000;
const SETTLE_MS = 400;
/** A dead proxy: whatever is not the site goes nowhere. */
const DEAD_PROXY = "http://127.0.0.1:9";

interface Cdp {
  readonly send: (method: string, params: Rec, sessionId?: string) => Effect.Effect<Rec, StepError>;
  readonly onEvent: (handler: (event: Rec) => void) => void;
}

/** Open the DevTools socket. The effect is interrupted to close it. */
const openCdp = (endpoint: string): Effect.Effect<Cdp, StepError> =>
  Effect.callback<Cdp, StepError>((resume) => {
    const socket = new WebSocket(endpoint);
    let nextId = 1;
    const pending = new Map<number, (reply: Rec) => void>();
    const handlers: Array<(event: Rec) => void> = [];
    const cdp: Cdp = {
      send: (method, params, sessionId) =>
        Effect.callback<Rec, StepError>((done) => {
          const id = nextId;
          nextId += 1;
          pending.set(id, (reply) => {
            const message = strOf(recOf(reply["error"])["message"]);
            done(
              message === undefined
                ? Effect.succeed(recOf(reply["result"]))
                : Effect.fail(new StepError({ message: `${method} failed: ${message}` })),
            );
          });
          socket.send(
            JSON.stringify({
              id,
              method,
              params,
              ...(sessionId === undefined ? {} : { sessionId }),
            }),
          );
          return Effect.sync(() => void pending.delete(id));
        }).pipe(
          Effect.timeoutOrElse({
            duration: CALL_TIMEOUT_MS,
            orElse: () => Effect.fail(new StepError({ message: `${method} timed out` })),
          }),
        ),
      onEvent: (handler) => void handlers.push(handler),
    };
    socket.addEventListener("open", () => resume(Effect.succeed(cdp)));
    socket.addEventListener("error", () =>
      resume(Effect.fail(new StepError({ message: "Chromium DevTools connection failed" }))),
    );
    socket.addEventListener("message", (event) => {
      const message = recOf(jsonOf(String(event.data)));
      const id = message["id"];
      if (typeof id === "number") {
        pending.get(id)?.(message);
        pending.delete(id);
      } else {
        for (const handler of handlers) handler(message);
      }
    });
    socket.addEventListener("close", () => {
      for (const reply of pending.values()) reply({ error: { message: "connection closed" } });
      pending.clear();
    });
    return Effect.sync(() => socket.close());
  });

interface Browser {
  readonly endpoint: Effect.Effect<string, StepError>;
  readonly kill: () => void;
  readonly dir: string;
}

const endpointOf = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)/u;

/**
 * The proxy bypass entry for the site: host and port, always with the port. `URL.host` drops a
 * default port, and a bypass entry with no port matches every port on that host.
 */
export const bypassEntry = (site: URL): string =>
  `${site.hostname}:${site.port === "" ? (site.protocol === "https:" ? "443" : "80") : site.port}`;

/**
 * WebRTC can open UDP sockets that skip the proxy. Both flags force it onto the proxy path only, and
 * the dead proxy carries no UDP, so a page can never reach a host with a peer connection.
 */
export const WEBRTC_FLAGS: ReadonlyArray<string> = [
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
];

export interface ChromeArgsInput {
  readonly dir: string;
  readonly host: string;
  readonly hostPort: string;
  readonly root: boolean;
}

/** The command line of the screenshot browser: headless, no network except the site itself. */
export const chromeArgs = ({ dir, host, hostPort, root }: ChromeArgsInput): Array<string> => [
  "--headless=new",
  "--disable-gpu",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-sync",
  "--disable-dev-shm-usage",
  "--hide-scrollbars",
  "--mute-audio",
  ...(root ? ["--no-sandbox"] : []),
  `--user-data-dir=${dir}`,
  "--remote-debugging-port=0",
  `--window-size=${SHOT_WIDTH},${SHOT_HEIGHT}`,
  `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${host}`,
  `--proxy-server=${DEAD_PROXY}`,
  // `<-loopback>` drops Chromium's implicit loopback bypass. Only the exact site host and
  // port skip the dead proxy, so a page cannot reach another service on this host.
  `--proxy-bypass-list=<-loopback>;${hostPort}`,
  ...WEBRTC_FLAGS,
  "about:blank",
];

const launch = (
  binary: string,
  host: string,
  hostPort: string,
  env: Readonly<Record<string, string>>,
): Effect.Effect<Browser, StepError> =>
  Effect.gen(function* () {
    const dir = yield* Effect.try({
      try: () => mkdtempSync(join(tmpdir(), "pressbed-shot-")),
      catch: () => new StepError({ message: "The browser profile folder could not be made" }),
    });
    const root = typeof process.getuid === "function" && process.getuid() === 0;
    const child = tryOption(() =>
      spawn(binary, chromeArgs({ dir, host, hostPort, root }), {
        stdio: ["ignore", "ignore", "pipe"],
        env: { ...env },
        detached: true,
      }),
    );
    if (Option.isNone(child)) {
      tryOption(() => rmSync(dir, { recursive: true, force: true }));
      return yield* new StepError({ message: "Chromium could not start" });
    }
    const proc = child.value;
    const kill = (): void => {
      // The group goes down together: Chromium starts helper processes of its own.
      const pid = proc.pid;
      if (pid === undefined) tryOption(() => proc.kill("SIGKILL"));
      else if (Option.isNone(tryOption(() => process.kill(-pid, "SIGKILL")))) {
        tryOption(() => proc.kill("SIGKILL"));
      }
    };
    const endpoint = Effect.callback<string, StepError>((resume) => {
      let seen = "";
      let settled = false;
      const finish = (result: Effect.Effect<string, StepError>): void => {
        if (settled) return;
        settled = true;
        resume(result);
      };
      proc.stderr.on("data", (chunk: Buffer) => {
        seen = (seen + chunk.toString("utf8")).slice(-8192);
        const found = endpointOf.exec(seen)?.[1];
        if (found !== undefined) finish(Effect.succeed(found));
      });
      proc.on("error", () =>
        finish(Effect.fail(new StepError({ message: "Chromium could not start" }))),
      );
      proc.on("exit", () =>
        finish(Effect.fail(new StepError({ message: "Chromium stopped before it was ready" }))),
      );
      return Effect.void;
    }).pipe(
      Effect.timeoutOrElse({
        duration: START_TIMEOUT_MS,
        orElse: () => Effect.fail(new StepError({ message: "Chromium did not start in time" })),
      }),
    );
    return { endpoint, kill, dir };
  });

/** Origins that a shot may load: the site, and inline data. */
const allowed = (requestUrl: string, origin: string): boolean => {
  const parsed = tryOption(() => new URL(requestUrl));
  if (Option.isNone(parsed)) return false;
  const protocol = parsed.value.protocol;
  if (protocol === "data:" || protocol === "blob:") return true;
  if (requestUrl === "about:blank") return true;
  return parsed.value.origin === origin;
};

interface Shot {
  readonly png: Buffer;
  readonly blocked: number;
}

const capture = (
  endpoint: string,
  siteUrl: string,
  origin: string,
): Effect.Effect<Shot, StepError> =>
  Effect.gen(function* () {
    const cdp = yield* openCdp(endpoint);
    const created = yield* cdp.send("Target.createTarget", { url: "about:blank" });
    const targetId = strOf(created["targetId"]);
    if (targetId === undefined) return yield* new StepError({ message: "Chromium made no page" });
    const attached = yield* cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const session = strOf(attached["sessionId"]);
    if (session === undefined)
      return yield* new StepError({ message: "Chromium gave no page session" });
    let blocked = 0;
    let mainStatus: number | undefined;
    let loaded: (() => void) | undefined;
    const load = new Promise<void>((resolve) => {
      loaded = resolve;
    });
    cdp.onEvent((event) => {
      if (event["sessionId"] !== session) return;
      const method = strOf(event["method"]);
      const params = recOf(event["params"]);
      if (method === "Page.loadEventFired") loaded?.();
      // The first document answer is the page itself: later ones are frames of it.
      if (method === "Network.responseReceived" && mainStatus === undefined) {
        const response = recOf(params["response"]);
        if (strOf(params["type"]) === "Document" && typeof response["status"] === "number") {
          mainStatus = response["status"];
        }
      }
      if (method !== "Fetch.requestPaused") return;
      const requestId = strOf(params["requestId"]);
      if (requestId === undefined) return;
      const url = strOf(recOf(params["request"])["url"]) ?? "";
      if (allowed(url, origin)) {
        Effect.runFork(
          cdp.send("Fetch.continueRequest", { requestId }, session).pipe(Effect.ignore),
        );
      } else {
        blocked += 1;
        Effect.runFork(
          cdp
            .send("Fetch.failRequest", { requestId, errorReason: "AccessDenied" }, session)
            .pipe(Effect.ignore),
        );
      }
    });
    yield* cdp.send("Page.enable", {}, session);
    yield* cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, session);
    yield* cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { width: SHOT_WIDTH, height: SHOT_HEIGHT, deviceScaleFactor: 1, mobile: false },
      session,
    );
    yield* cdp.send("Network.enable", {}, session);
    const navigated = yield* cdp.send("Page.navigate", { url: siteUrl }, session);
    // A refused connection or an unknown host: Chromium would show its own error page, and a shot
    // of that is not a shot of the site. Fail so that the step retries.
    const navigationError = strOf(navigated["errorText"]);
    if (navigationError !== undefined && navigationError !== "") {
      return yield* new StepError({
        message: `The site could not be reached (${navigationError})`,
      });
    }
    // A page that never finishes loading still gets a shot of what it has.
    yield* Effect.promise(() => load).pipe(
      Effect.timeoutOrElse({ duration: LOAD_TIMEOUT_MS, orElse: () => Effect.void }),
    );
    if (mainStatus !== undefined && (mainStatus < 200 || mainStatus >= 400)) {
      return yield* new StepError({ message: `The site answered with status ${mainStatus}` });
    }
    const history = yield* cdp
      .send("Page.getNavigationHistory", {}, session)
      .pipe(Effect.orElseSucceed(() => ({}) as Record<string, unknown>));
    const entries = Array.isArray(history["entries"]) ? history["entries"] : [];
    const index = typeof history["currentIndex"] === "number" ? history["currentIndex"] : -1;
    const shownUrl = strOf(recOf(entries[index])["url"]) ?? "";
    if (shownUrl.startsWith("chrome-error:")) {
      return yield* new StepError({ message: "The site could not be reached (error page)" });
    }
    yield* Effect.sleep(SETTLE_MS);
    const shot = yield* cdp.send("Page.captureScreenshot", { format: "png" }, session);
    const data = strOf(shot["data"]);
    if (data === undefined || data === "")
      return yield* new StepError({ message: "Chromium sent no image" });
    return { png: Buffer.from(data, "base64"), blocked };
  });

/** The first of `names` that starts, or none. */
const findBinary = (work: Work): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    for (const name of work.config.chromium) {
      const ran = yield* runTool(name, ["--version"], work.config.toolEnv, 15_000);
      if (ran.started) return name;
    }
    return undefined;
  });

export const siteShot: Processor = (work) =>
  Effect.gen(function* () {
    const raw = work.job.siteUrl;
    const parsed = raw === undefined ? Option.none() : tryOption(() => new URL(raw));
    if (Option.isNone(parsed)) return skipped("The site has no served address");
    const site = parsed.value;
    const unsafe = /[\s,;]/u.test(site.hostname) || site.hostname === "";
    if ((site.protocol !== "http:" && site.protocol !== "https:") || unsafe) {
      return { status: "failed", error: "The site address is not safe to open" } satisfies Outcome;
    }
    const binary = yield* findBinary(work);
    if (binary === undefined) return skipped("Chromium is not installed");
    const shot = yield* Effect.acquireUseRelease(
      launch(binary, site.hostname, bypassEntry(site), work.config.toolEnv),
      (browser) =>
        Effect.gen(function* () {
          const endpoint = yield* browser.endpoint;
          return yield* capture(endpoint, site.href, site.origin);
        }),
      (browser) =>
        Effect.sync(() => {
          browser.kill();
          tryOption(() => rmSync(browser.dir, { recursive: true, force: true }));
        }),
    );
    const file = join(work.dir, "shot.png");
    yield* Effect.try({
      try: () => writeFileSync(file, shot.png),
      catch: () => new StepError({ message: "The shot could not be saved" }),
    });
    const size = readFileSync(file).length;
    if (size === 0) return yield* new StepError({ message: "The shot is empty" });
    yield* work.upload("site_shot", file, "image/png", { width: SHOT_WIDTH, height: SHOT_HEIGHT });
    return finished({ mediaMeta: { siteShot: { blockedRequests: shot.blocked } } });
  });
