/* oxlint-disable executor/no-instanceof-error,executor/no-instanceof-tagged-error,executor/no-json-parse,executor/no-promise-catch,executor/no-try-catch-or-throw -- HTTP boundary: it speaks OAuth and MCP to the local T3 server and maps every failure to a typed T3 failure */
/**
 * `T3HttpMcpAdapter`: drive T3 Code through its local HTTP MCP server.
 *
 * Threads start idle in `approval-required` mode. The adapter reads the mode back before each
 * send and refuses any other. It holds one T3 access token (30 days, renewed in the last 10) in a
 * private file. It never sees the node key or a turn token: the prompt it sends has neither.
 */
import { Effect } from "effect";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runBinary, type ResolvedBinary } from "./t3-binary.ts";
import { countOf, RUNTIME_MODE, T3Error, type T3Adapter, type T3Thread } from "./t3-adapter.ts";
import { atomicPrivateWrite, ensurePrivateDir } from "./turn-files.ts";

export const RENEW_BEFORE_MS = 10 * 24 * 60 * 60 * 1000;
const DEFAULT_TOKEN_TTL_S = 30 * 24 * 60 * 60;
const REQUEST_TIMEOUT_MS = 30_000;
const PROTOCOL_VERSION = "2025-06-18";
const CALLBACK = "http://127.0.0.1:9/callback";
const SCOPE = "orchestration:read orchestration:operate";

export interface T3Token {
  readonly baseUrl: string;
  readonly accessToken: string;
  readonly expiresAt: string;
}

export interface T3HttpOptions {
  readonly baseUrl: string;
  /** The Pressbed state folder; the token lives in `<state>/node/t3-token.json`. */
  readonly stateDir: string;
  readonly binary: ResolvedBinary;
  /** The environment for the child processes. */
  readonly childEnv: Readonly<Record<string, string>>;
  /**
   * The T3 project a launched thread belongs to (`PRESSBED_NODE_T3_PROJECT_ID`). Without one, a
   * thread starts in a scratch workspace.
   */
  readonly projectId?: string | undefined;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

export interface T3HttpAdapter extends T3Adapter {
  /** Sign in with a fresh pairing code and store the token. */
  readonly pair: () => Effect.Effect<T3Token, T3Error>;
  readonly tokenInfo: () => T3Token | undefined;
}

const tokenPath = (stateDir: string): string => join(stateDir, "node", "t3-token.json");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const b64url = (bytes: Buffer): string => bytes.toString("base64url");

export const readTokenFile = (stateDir: string): T3Token | undefined => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(tokenPath(stateDir), "utf8"));
    if (!isRecord(parsed)) return undefined;
    const baseUrl = str(parsed["baseUrl"]);
    const accessToken = str(parsed["accessToken"]);
    const expiresAt = str(parsed["expiresAt"]);
    return baseUrl && accessToken && expiresAt ? { baseUrl, accessToken, expiresAt } : undefined;
  } catch {
    return undefined;
  }
};

const writeTokenFile = (stateDir: string, token: T3Token): void => {
  ensurePrivateDir(dirname(tokenPath(stateDir)));
  atomicPrivateWrite(tokenPath(stateDir), JSON.stringify(token));
};

/** The JSON-RPC answer in a JSON body or in the `data:` lines of an event stream. */
const parseRpc = (contentType: string, text: string, id: number): Record<string, unknown> => {
  const candidates: Array<unknown> = [];
  if (contentType.includes("text/event-stream")) {
    for (const line of text.split(/\r?\n/u)) {
      if (!line.startsWith("data:")) continue;
      try {
        candidates.push(JSON.parse(line.slice(5).trim()));
      } catch {
        // A frame that is not JSON is not the answer.
      }
    }
  } else {
    try {
      candidates.push(JSON.parse(text));
    } catch {
      // Handled below.
    }
  }
  const found = candidates.find((item) => isRecord(item) && item["id"] === id);
  if (!isRecord(found)) throw new T3Error({ kind: "http", message: "T3 sent no usable answer" });
  return found;
};

/** What a tool returned: `structuredContent`, else the JSON in the first text block. */
const toolData = (result: unknown): Record<string, unknown> => {
  if (!isRecord(result)) return {};
  if (result["isError"] === true) {
    const first = Array.isArray(result["content"]) ? result["content"][0] : undefined;
    const text = isRecord(first) ? (str(first["text"]) ?? "") : "";
    throw new T3Error({ kind: "tool", message: `T3 tool failed: ${text.slice(0, 200)}` });
  }
  if (isRecord(result["structuredContent"])) return result["structuredContent"];
  const first = Array.isArray(result["content"]) ? result["content"][0] : undefined;
  const text = isRecord(first) ? str(first["text"]) : undefined;
  if (text === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const threadOf = (data: Record<string, unknown>, fallbackId: string): T3Thread => {
  const nested = isRecord(data["thread"]) ? data["thread"] : data;
  return {
    threadId: str(nested["threadId"]) ?? str(nested["id"]) ?? fallbackId,
    runtimeMode: str(nested["runtimeMode"]) ?? "",
    status: str(nested["status"]) ?? "",
    pendingRequestCount: countOf(nested["pendingRequestCount"]),
  };
};

export const makeT3HttpAdapter = (options: T3HttpOptions): T3HttpAdapter => {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const base = options.baseUrl.replace(/\/+$/u, "");
  let token = readTokenFile(options.stateDir);
  if (token !== undefined && token.baseUrl !== base) token = undefined;
  let sessionId: string | undefined;
  let rpcId = 0;
  // One sign-in at a time, and one session setup at a time. They are separate locks: a session
  // setup may need a sign-in.
  const lock = (): (<A>(body: () => Promise<A>) => Promise<A>) => {
    let chain: Promise<unknown> = Promise.resolve();
    return (body) => {
      const next = chain.then(body, body);
      chain = next.catch(() => undefined);
      return next;
    };
  };
  const signLock = lock();
  const sessionLock = lock();

  const post = async (
    path: string,
    init: { readonly body: string; readonly headers: Record<string, string> },
  ): Promise<Response> => {
    try {
      return await doFetch(`${base}${path}`, {
        method: "POST",
        body: init.body,
        headers: init.headers,
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (thrown) {
      const timeout = thrown instanceof Error && thrown.name === "TimeoutError";
      throw new T3Error({
        kind: timeout ? "timeout" : "http",
        message: timeout ? "T3 did not answer in time" : "T3 could not be reached",
      });
    }
  };

  const pairingCode = async (): Promise<string> => {
    if (!options.binary.ok) {
      throw new T3Error({
        kind: "unauthorized",
        message: `T3 sign-in needs the T3 binary (${options.binary.reason}); pair again by hand`,
      });
    }
    const result = await runBinary(
      options.binary.bin,
      ["auth", "pairing", "create", "--ttl", "5m", "--label", "pressbed-node", "--json"],
      { timeoutMs: 15_000, env: options.childEnv },
    ).catch(() => {
      throw new T3Error({ kind: "unauthorized", message: "the T3 binary could not run" });
    });
    const start = result.stdout.indexOf("{");
    let credential: string | undefined;
    try {
      const parsed: unknown = JSON.parse(result.stdout.slice(Math.max(0, start)));
      credential = isRecord(parsed) ? str(parsed["credential"]) : undefined;
    } catch {
      credential = undefined;
    }
    if (result.code !== 0 || credential === undefined) {
      throw new T3Error({ kind: "unauthorized", message: "T3 gave no pairing code" });
    }
    return credential;
  };

  const redirectOf = async (response: Response): Promise<URL> => {
    const location = response.headers.get("location");
    let target = location ?? undefined;
    if (target === undefined && response.ok) {
      const parsed: unknown = await response.json().catch(() => undefined);
      if (isRecord(parsed)) {
        target =
          str(parsed["redirectUrl"]) ??
          str(parsed["redirect_uri"]) ??
          str(parsed["redirectTo"]) ??
          str(parsed["location"]);
      }
    }
    if (target === undefined) {
      throw new T3Error({ kind: "unauthorized", message: "T3 refused the sign-in" });
    }
    return new URL(target, base);
  };

  const signIn = (): Promise<T3Token> =>
    signLock(async () => {
      const json = { "content-type": "application/json" };
      const registered = await post("/oauth/mcp/register", {
        headers: json,
        body: JSON.stringify({
          client_name: "pressbed-node",
          redirect_uris: [CALLBACK],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      });
      const registration: unknown = await registered.json().catch(() => undefined);
      const clientId = isRecord(registration) ? str(registration["client_id"]) : undefined;
      if (clientId === undefined) {
        throw new T3Error({ kind: "unauthorized", message: "T3 would not register a client" });
      }
      const verifier = b64url(randomBytes(48));
      const challenge = b64url(createHash("sha256").update(verifier).digest());
      const state = b64url(randomBytes(16));
      const code = await pairingCode();
      const decided = await post("/oauth/mcp/decision", {
        headers: json,
        body: JSON.stringify({
          authorization: {
            response_type: "code",
            client_id: clientId,
            redirect_uri: CALLBACK,
            code_challenge: challenge,
            code_challenge_method: "S256",
            state,
            resource: `${base}/mcp`,
            scope: SCOPE,
          },
          // This is T3's grant for the orchestration scopes. It is never a thread runtime mode.
          decision: { _tag: "pairing-code", access: "full-access", code },
        }),
      });
      const redirect = await redirectOf(decided);
      const granted = redirect.searchParams.get("code");
      if (redirect.searchParams.get("state") !== state || granted === null) {
        throw new T3Error({ kind: "unauthorized", message: "T3 sign-in answer did not match" });
      }
      const exchanged = await post("/oauth/mcp/token", {
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: granted,
          redirect_uri: CALLBACK,
          client_id: clientId,
          code_verifier: verifier,
          resource: `${base}/mcp`,
        }).toString(),
      });
      const answer: unknown = await exchanged.json().catch(() => undefined);
      const accessToken = isRecord(answer) ? str(answer["access_token"]) : undefined;
      if (accessToken === undefined) {
        throw new T3Error({ kind: "unauthorized", message: "T3 gave no access token" });
      }
      const seconds =
        isRecord(answer) && typeof answer["expires_in"] === "number"
          ? answer["expires_in"]
          : DEFAULT_TOKEN_TTL_S;
      const fresh: T3Token = {
        baseUrl: base,
        accessToken,
        expiresAt: new Date(now() + seconds * 1000).toISOString(),
      };
      writeTokenFile(options.stateDir, fresh);
      token = fresh;
      sessionId = undefined;
      return fresh;
    });

  const bearer = async (): Promise<string> => {
    const have = token;
    const left = have === undefined ? 0 : Date.parse(have.expiresAt) - now();
    if (have !== undefined && left > RENEW_BEFORE_MS) return have.accessToken;
    try {
      return (await signIn()).accessToken;
    } catch (thrown) {
      // A token that still works stays in use; the heartbeat reports its expiry.
      if (have !== undefined && left > 0) return have.accessToken;
      throw thrown;
    }
  };

  const rpc = async (
    method: string,
    params: unknown,
    notification = false,
    retried = false,
  ): Promise<Record<string, unknown>> => {
    const id = notification ? 0 : ++rpcId;
    const headers: Record<string, string> = {
      authorization: `Bearer ${await bearer()}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
    };
    if (sessionId !== undefined) headers["mcp-session-id"] = sessionId;
    const response = await post("/mcp", {
      headers,
      body: JSON.stringify(
        notification ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id, method, params },
      ),
    });
    const text = await response.text();
    // Only a refusal says the access was revoked. A 200 answer may quote the phrase in a thread.
    const revoked = !response.ok && /access revoked/iu.test(text);
    const handshake = method === "initialize" || method === "notifications/initialized";
    if ((response.status === 401 || revoked) && !retried) {
      token = undefined;
      await signIn();
      // A new token starts a new session: the handshake runs again before the call is retried.
      if (!handshake) await initialize();
      return rpc(method, params, notification, true);
    }
    if (response.status === 401 || revoked) {
      throw new T3Error({ kind: "unauthorized", message: "T3 refused the access token" });
    }
    if (response.status === 404 && sessionId !== undefined && !retried && !handshake) {
      sessionId = undefined;
      await initialize();
      return rpc(method, params, notification, true);
    }
    if (!response.ok) {
      throw new T3Error({ kind: "http", message: `T3 answered ${response.status}` });
    }
    const fromServer = response.headers.get("mcp-session-id");
    if (fromServer !== null) sessionId = fromServer;
    if (notification) return {};
    const answer = parseRpc(response.headers.get("content-type") ?? "", text, id);
    if (isRecord(answer["error"])) {
      const message = str(answer["error"]["message"]) ?? "";
      // A structured error that says the access is revoked is handled like a 401.
      if (/access revoked/iu.test(message) && !retried) {
        token = undefined;
        await signIn();
        if (!handshake) await initialize();
        return rpc(method, params, notification, true);
      }
      throw new T3Error({ kind: "tool", message: `T3 error: ${message.slice(0, 200)}` });
    }
    return isRecord(answer["result"]) ? answer["result"] : {};
  };

  const initialize = (): Promise<void> =>
    sessionLock(async () => {
      if (sessionId !== undefined) return;
      await rpc("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "pressbed-node", version: "1" },
      });
      await rpc("notifications/initialized", {}, true);
    });

  const callTool = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    if (sessionId === undefined) await initialize();
    return toolData(await rpc("tools/call", { name, arguments: args }));
  };

  const read = async (threadId: string): Promise<T3Thread> =>
    threadOf(await callTool("t3_thread_read", { threadId, view: "messages", limit: 1 }), threadId);

  const lift = <A>(run: () => Promise<A>): Effect.Effect<A, T3Error> =>
    Effect.tryPromise({
      try: run,
      catch: (thrown) =>
        thrown instanceof T3Error
          ? thrown
          : new T3Error({ kind: "http", message: "T3 request failed" }),
    });

  return {
    launchIdle: ({ title, clientRequestId }) =>
      lift(async () => {
        // No `message`: the thread starts idle, so a token can be minted for its id first.
        const launched = threadOf(
          await callTool("t3_thread_launch", {
            title,
            // T3 needs a place for the thread: the configured project, else a scratch workspace.
            ...(options.projectId === undefined || options.projectId === ""
              ? { scratch: true }
              : { projectId: options.projectId }),
            runtimeMode: RUNTIME_MODE,
            clientRequestId,
          }),
          "",
        );
        if (launched.threadId === "") {
          throw new T3Error({ kind: "tool", message: "T3 returned no thread id" });
        }
        const seen = await read(launched.threadId);
        return { threadId: launched.threadId, runtimeMode: seen.runtimeMode };
      }),
    readThread: (threadId) => lift(() => read(threadId)),
    send: ({ threadId, prompt, clientRequestId }) =>
      lift(async () => {
        const seen = await read(threadId);
        if (seen.runtimeMode !== RUNTIME_MODE) {
          throw new T3Error({
            kind: "runtime_mode_rejected",
            message: "the thread is not in approval-required mode",
          });
        }
        await callTool("t3_thread_send", {
          threadId,
          message: prompt,
          mode: "auto",
          clientRequestId,
        });
      }),
    pair: () => lift(signIn),
    tokenInfo: () => token,
  };
};
