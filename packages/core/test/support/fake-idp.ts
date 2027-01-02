/**
 * A small OpenID Connect provider for tests. It listens on loopback only and takes the same JSON
 * commands that the retired Python fake IdP took:
 *
 *   mode, claims, authorize, id_token, logout_token, sign, alg_none, state, rotate
 */
import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomBytes,
  constants as cryptoConstants,
} from "node:crypto";
import type { KeyObject } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const CLIENT_ID = "tailplan-test";
export const CLIENT_SECRET = "client-secret-for-tests";

type Json = Record<string, unknown>;

const b64url = (data: Buffer | string): string => Buffer.from(data).toString("base64url");

const rsaKey = (): KeyObject => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;

const ALGORITHMS: Readonly<Record<string, { readonly hash: string; readonly pss: boolean }>> = {
  RS256: { hash: "RSA-SHA256", pss: false },
  RS384: { hash: "RSA-SHA384", pss: false },
  RS512: { hash: "RSA-SHA512", pss: false },
  PS256: { hash: "RSA-SHA256", pss: true },
  PS384: { hash: "RSA-SHA384", pss: true },
  PS512: { hash: "RSA-SHA512", pss: true },
};

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

const dropNulls = (claims: Json): Json =>
  Object.fromEntries(Object.entries(claims).filter(([, value]) => value !== null));

export class FakeIdp {
  key: KeyObject = rsaKey();
  kid = "key-1";
  claims: Json = {
    sub: "user-1",
    email: "user@example.test",
    email_verified: true,
    name: "Test User",
    groups: ["staff"],
  };
  userinfo: Json | null = null;
  readonly accessTokens = new Map<string, Json>();
  mode = "normal";
  readonly requests: Array<string> = [];
  readonly tokenRequests: Array<{ form: Record<string, string>; authorization: string | null }> =
    [];
  private readonly codes = new Map<string, Record<string, string>>();
  private readonly server: Server;
  issuer = "";

  private constructor() {
    this.server = createServer((req, res) => this.handle(req, res));
  }

  static async start(): Promise<FakeIdp> {
    const idp = new FakeIdp();
    await new Promise<void>((resolve) => idp.server.listen(0, "127.0.0.1", resolve));
    idp.issuer = `http://127.0.0.1:${(idp.server.address() as AddressInfo).port}`;
    return idp;
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private publicJwk(): Json {
    const jwk = this.key.export({ format: "jwk" }) as Json;
    return { kty: jwk["kty"], n: jwk["n"], e: jwk["e"], kid: this.kid, use: "sig", alg: "RS256" };
  }

  sign(
    claims: Json,
    options: { algorithm?: string; key?: KeyObject; headers?: Json } = {},
  ): string {
    const algorithm = options.algorithm ?? "RS256";
    const spec = ALGORITHMS[algorithm];
    if (spec === undefined) {
      // oxlint-disable-next-line executor/no-try-catch-or-throw, executor/no-error-constructor -- a test double rejects a bad command with a plain Error
      throw new Error(`unsupported algorithm ${algorithm}`);
    }
    const header = b64url(
      JSON.stringify({ alg: algorithm, typ: "JWT", kid: this.kid, ...options.headers }),
    );
    const input = `${header}.${b64url(JSON.stringify(claims))}`;
    const signer = createSign(spec.hash).update(input);
    const signature = signer.sign(
      spec.pss
        ? {
            key: options.key ?? this.key,
            padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
            saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST,
          }
        : { key: options.key ?? this.key },
    );
    return `${input}.${b64url(signature)}`;
  }

  idToken(nonce: string, overrides: Json = {}): string {
    const now = nowSeconds();
    return this.sign(
      dropNulls({
        iss: this.issuer,
        aud: CLIENT_ID,
        iat: now,
        exp: now + 300,
        nonce,
        ...this.claims,
        ...overrides,
      }),
    );
  }

  logoutToken(overrides: Json = {}): string {
    const now = nowSeconds();
    return this.sign(
      dropNulls({
        iss: this.issuer,
        aud: CLIENT_ID,
        iat: now,
        exp: now + 120,
        jti: randomBytes(8).toString("hex"),
        sub: this.claims["sub"],
        events: { "http://schemas.openid.net/event/backchannel-logout": {} },
        ...overrides,
      }),
    );
  }

  /** Run one command and return its JSON reply. */
  async command(command: Json): Promise<Json> {
    const overrides = (command["overrides"] as Json | undefined) ?? {};
    const handlers: Readonly<Record<string, () => Json | Promise<Json>>> = {
      mode: () => {
        this.mode = String(command["mode"]);
        return { ok: true };
      },
      claims: () => {
        this.claims = command["claims"] as Json;
        this.userinfo = (command["userinfo"] as Json | null | undefined) ?? null;
        return { ok: true };
      },
      authorize: () => this.authorize(String(command["url"])),
      id_token: () => ({ token: this.idToken(String(command["nonce"]), overrides) }),
      logout_token: () => ({ token: this.logoutToken(overrides) }),
      sign: () => ({
        token: this.sign(command["claims"] as Json, {
          ...(command["algorithm"] === undefined
            ? {}
            : { algorithm: String(command["algorithm"]) }),
          ...(command["other_key"] === true ? { key: rsaKey() } : {}),
          ...(command["headers"] === undefined ? {} : { headers: command["headers"] as Json }),
        }),
      }),
      alg_none: () => ({
        token: `${b64url(JSON.stringify({ alg: "none", typ: "JWT", kid: this.kid }))}.${b64url(
          JSON.stringify(command["claims"]),
        )}.`,
      }),
      state: () => ({ requests: this.requests, token_requests: this.tokenRequests }),
      rotate: () => {
        this.key = rsaKey();
        this.kid = typeof command["kid"] === "string" ? command["kid"] : "key-2";
        return { kid: this.kid };
      },
    };
    const handler = handlers[String(command["op"])];
    if (handler === undefined) {
      // oxlint-disable-next-line executor/no-try-catch-or-throw, executor/no-error-constructor -- a test double rejects a bad command with a plain Error
      throw new Error(`unknown command ${String(command["op"])}`);
    }
    return handler();
  }

  private authorize(url: string): Promise<Json> {
    const parsed = new URL(url);
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname + parsed.search,
          timeout: 5000,
        },
        (res) => {
          res.resume();
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, location: res.headers.location ?? null }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
  }

  private send(res: ServerResponse, status: number, body: unknown, headers: Json = {}): void {
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": raw.length,
      ...headers,
    });
    res.end(raw);
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const parsed = new URL(req.url ?? "/", this.issuer);
    this.requests.push(parsed.pathname);
    if (req.method === "POST") {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => this.post(req, res, parsed, Buffer.concat(chunks).toString("utf8")));
      return;
    }
    this.get(req, res, parsed);
  }

  private get(req: IncomingMessage, res: ServerResponse, parsed: URL): void {
    const path = parsed.pathname;
    const query = Object.fromEntries(parsed.searchParams);
    if (path.endsWith("/.well-known/openid-configuration")) {
      this.discovery(res);
    } else if (path === "/jwks") {
      this.send(res, 200, { keys: [this.publicJwk()] });
    } else if (path === "/authorize") {
      const code = randomBytes(16).toString("base64url");
      this.codes.set(code, query);
      const location = `${query["redirect_uri"]}?${new URLSearchParams({
        code,
        state: query["state"] ?? "",
      })}`;
      res.writeHead(302, { Location: location, "Content-Length": 0 });
      res.end();
    } else if (path === "/userinfo") {
      if (req.headers.authorization !== `Bearer access-${String(this.claims["sub"])}`) {
        this.send(res, 401, { error: "invalid_token" });
      } else {
        this.send(res, 200, { sub: this.claims["sub"], ...this.userinfo });
      }
    } else if (path === "/slow") {
      res.writeHead(200, { "Content-Type": "application/json" });
      let sent = 0;
      const timer = setInterval(() => {
        res.write(" ");
        sent += 1;
        if (sent >= 40) {
          clearInterval(timer);
          res.end();
        }
      }, 50);
      res.on("close", () => clearInterval(timer));
    } else {
      this.send(res, 404, { error: "not_found" });
    }
  }

  private discovery(res: ServerResponse): void {
    const base = this.issuer;
    const document: Json = {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      jwks_uri: `${base}/jwks`,
      userinfo_endpoint: `${base}/userinfo`,
      introspection_endpoint: `${base}/introspect`,
    };
    if (this.mode === "redirect") {
      res.writeHead(302, { Location: `${base}/elsewhere`, "Content-Length": 0 });
      res.end();
      return;
    }
    if (this.mode === "cross-origin") {
      document["jwks_uri"] = "https://keys.example.test/jwks";
    }
    if (this.mode === "wrong-issuer") {
      document["issuer"] = `${base}/other`;
    }
    if (this.mode === "large") {
      document["padding"] = "x".repeat(1024 * 1024);
    }
    this.send(res, 200, document);
  }

  private post(req: IncomingMessage, res: ServerResponse, parsed: URL, body: string): void {
    if (parsed.pathname !== "/token" && parsed.pathname !== "/introspect") {
      this.send(res, 404, { error: "not_found" });
      return;
    }
    const form = Object.fromEntries(new URLSearchParams(body));
    const authorization = req.headers.authorization ?? null;
    this.tokenRequests.push({ form, authorization });
    const basic = /^Basic ([A-Za-z0-9+/]+=*)$/u.exec(authorization ?? "")?.[1] ?? "";
    const pair = Buffer.from(basic, "base64").toString().split(":");
    if (
      pair.length !== 2 ||
      decodeURIComponent(pair[0] ?? "") !== CLIENT_ID ||
      decodeURIComponent(pair[1] ?? "") !== CLIENT_SECRET
    ) {
      this.send(res, 401, { error: "invalid_client" });
      return;
    }
    if (parsed.pathname === "/introspect") {
      const access =
        form["token_type_hint"] === "access_token"
          ? this.accessTokens.get(form["token"] ?? "")
          : undefined;
      this.send(res, 200, access ?? { active: false });
      return;
    }
    const grant = this.codes.get(form["code"] ?? "");
    this.codes.delete(form["code"] ?? "");
    if (grant === undefined) {
      this.send(res, 400, { error: "invalid_grant" });
      return;
    }
    const challenge = createHash("sha256")
      .update(form["code_verifier"] ?? "")
      .digest("base64url");
    if (grant["code_challenge_method"] !== "S256" || challenge !== grant["code_challenge"]) {
      this.send(res, 400, { error: "invalid_grant", error_description: "PKCE" });
      return;
    }
    if (form["redirect_uri"] !== grant["redirect_uri"]) {
      this.send(res, 400, { error: "invalid_grant" });
      return;
    }
    this.send(res, 200, {
      id_token: this.idToken(grant["nonce"] ?? ""),
      access_token: `access-${String(this.claims["sub"])}`,
      token_type: "Bearer",
    });
  }
}
