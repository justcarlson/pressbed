/// <reference lib="dom" />
/**
 * Every op a frame may call, answered with a real `/api/a/:ref/*` call. The shell owns the session;
 * the frame owns nothing. An op that writes needs a role that may write, a bad path is refused
 * before any request leaves, and a stale write keeps its `409` meaning in the error text so that
 * the editors can tell a conflict from any other failure.
 */
import { Predicate } from "effect";
import {
  CAPABILITIES,
  OP_NEED,
  PATH_OPS,
  docPathError,
  encodeFilePath,
  isAllowedOp,
  type AllowedOp,
  type OpNeed,
} from "../protocol.ts";
import { type Api, type ApiReply, field, isRecord, messageOf, numberOf, textOf } from "./api.ts";

export interface Answer {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
}

/** What the signed-in reader may do. `isOwner` is the only key to the owner chat. */
export interface Caps {
  readonly role: string;
  readonly canEdit: boolean;
  readonly canComment: boolean;
  readonly canInteract: boolean;
  readonly isOwner: boolean;
}

export interface Hooks {
  readonly toast: (text: string) => void;
  readonly resize: (height: number) => void;
  readonly openLink: (url: string) => void;
  readonly shot: (request: unknown) => Promise<Answer>;
  readonly picked: (anchor: unknown) => void;
  /** The frame asked for version events. */
  readonly live: () => void;
  /** The frame follows a document path. A trailing `/` follows a whole prefix. */
  readonly follow: (path: string) => void;
}

export interface OpsDeps {
  readonly api: Api;
  readonly me: string;
  readonly caps: Caps;
  readonly hooks: Hooks;
  readonly pinned?: number;
}

const fail = (error: string): Answer => ({ ok: false, error });
const done = (value?: unknown): Answer => ({ ok: true, ...(value === undefined ? {} : { value }) });

/** The error text of a failed reply. A `409` always says `conflict`, so a stale write reads as one. */
const failed = (reply: ApiReply): Answer => {
  if (reply.status === 404) {
    return fail("not found");
  }
  const text = messageOf(reply);
  return fail(reply.status === 409 && !/conflict/iu.test(text) ? `conflict (409): ${text}` : text);
};

const allowed = (need: OpNeed, caps: Caps): boolean => {
  if (need === "view") {
    return true;
  }
  if (need === "comment") {
    return caps.canComment;
  }
  return need === "interact" ? caps.canInteract : caps.canEdit;
};

const MAX_LIST_WITH_DATA = 300;
const LIST_BATCH = 8;
const MAX_HEIGHT = 20_000;

/** A conditional write header from an `{ifMatch}` option: a number is a revision, 0 means "new". */
const matchHeaders = (option: unknown): Readonly<Record<string, string>> => {
  const rev = numberOf(field(option, "ifMatch"));
  return rev === undefined ? {} : { "If-Match": `"${rev}"` };
};

const docFrom = (reply: ApiReply): Readonly<Record<string, unknown>> | undefined => {
  const doc = field(reply.body, "doc");
  return isRecord(doc) ? doc : undefined;
};

const writeResult = (reply: ApiReply): Answer => {
  if (!reply.ok) {
    return failed(reply);
  }
  const rev = numberOf(field(docFrom(reply), "rev")) ?? numberOf(field(reply.body, "rev"));
  return done(rev === undefined ? {} : { rev });
};

const headOf = (reply: ApiReply): number | undefined => numberOf(field(reply.body, "head"));

export interface Ops {
  readonly handle: (op: string, args: ReadonlyArray<unknown>) => Promise<Answer>;
}

const listPrefixError = (prefix: string, me: string): string | undefined => {
  if (prefix === "") {
    return undefined;
  }
  const trimmed = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  if (trimmed === "" || trimmed.length > 512) {
    return "bad path";
  }
  const segments = trimmed.split("/");
  if (segments.some((part) => part === "" || part === "." || part === "..")) {
    return "bad path";
  }
  const first = segments[0] ?? "";
  if (first.startsWith("_")) {
    return "private path";
  }
  if (first.startsWith(".")) {
    return "bad path";
  }
  if (first === "users" && (segments.length < 2 || segments[1] !== me)) {
    return "private path";
  }
  return undefined;
};

export const makeOps = (deps: OpsDeps): Ops => {
  const { api, me, caps, hooks } = deps;
  const pinned = deps.pinned ?? 0;

  const readDoc = async (path: string): Promise<Answer> => {
    const refused = docPathError(path, me);
    if (refused !== undefined) {
      return fail(refused);
    }
    const suffix = api.pathOf("d", path);
    if (suffix === undefined) {
      return fail("bad path");
    }
    const reply = await api.get(suffix);
    if (!reply.ok) {
      return failed(reply);
    }
    const doc = docFrom(reply);
    return doc === undefined ? fail("bad reply") : done({ ...doc, rev: numberOf(doc["rev"]) ?? 0 });
  };

  const list = async (prefix: unknown, option: unknown): Promise<Answer> => {
    const text = textOf(prefix) ?? "";
    const refused = listPrefixError(text, me);
    if (refused !== undefined) {
      return fail(refused);
    }
    const reply = await api.get("/d", {
      query: { prefix: text, limit: numberOf(field(option, "limit")) },
    });
    if (!reply.ok) {
      return failed(reply);
    }
    const rows = field(reply.body, "docs");
    const metas = Array.isArray(rows)
      ? rows.filter(isRecord).filter((meta) => docPathError(textOf(meta["path"]), me) === undefined)
      : [];
    const wantData = field(option, "data") !== false && metas.length <= MAX_LIST_WITH_DATA;
    if (!wantData) {
      return done({ docs: metas });
    }
    const docs: Array<Readonly<Record<string, unknown>>> = [];
    for (let start = 0; start < metas.length; start += LIST_BATCH) {
      const batch = metas.slice(start, start + LIST_BATCH);
      const read = await Promise.all(batch.map((meta) => readDoc(textOf(meta["path"]) ?? "")));
      batch.forEach((meta, index) => {
        const got = read[index];
        const data = got?.ok === true ? field(got.value, "data") : undefined;
        docs.push(got?.ok === true ? { ...meta, data } : meta);
      });
    }
    return done({ docs });
  };

  const writeDoc = async (
    method: "PUT" | "PATCH",
    path: string,
    data: unknown,
    option: unknown,
  ): Promise<Answer> => {
    const suffix = api.pathOf("d", path);
    if (suffix === undefined) {
      return fail("bad path");
    }
    return writeResult(
      await api.request(method, suffix, {
        json: data === undefined ? null : data,
        headers: matchHeaders(option),
      }),
    );
  };

  const removeDoc = async (path: string, option: unknown): Promise<Answer> => {
    const suffix = api.pathOf("d", path);
    if (suffix === undefined) {
      return fail("bad path");
    }
    const reply = await api.request("DELETE", suffix, { headers: matchHeaders(option) });
    return reply.ok ? done({}) : failed(reply);
  };

  const info = async (): Promise<Answer> => {
    const [artifact, versions] = await Promise.all([api.get(""), api.get("/v")]);
    if (!artifact.ok) {
      return failed(artifact);
    }
    const view = field(artifact.body, "artifact");
    const head = headOf(versions) ?? numberOf(field(view, "head")) ?? 1;
    const target = pinned > 0 ? pinned : head;
    const rows = field(versions.body, "versions");
    const chosen = Array.isArray(rows)
      ? (rows as ReadonlyArray<unknown>).find((row) => numberOf(field(row, "n")) === target)
      : undefined;
    const files = field(chosen, "files");
    return done({
      id: textOf(field(view, "id")),
      title: textOf(field(view, "title")) ?? "",
      type: textOf(field(view, "type")),
      version: target,
      versions: Array.isArray(rows) ? rows.length : 1,
      role: textOf(field(view, "role")),
      files: isRecord(files) ? Object.keys(files) : [],
    });
  };

  const read = async (path: string): Promise<Answer> => {
    const suffix = api.pathOf("f", path);
    if (suffix === undefined) {
      return fail("bad path");
    }
    const reply = await api.get(suffix, pinned > 0 ? { query: { version: pinned } } : undefined);
    if (!reply.ok) {
      return failed(reply);
    }
    const content = textOf(field(reply.body, "content")) ?? "";
    return done(
      field(reply.body, "encoding") === "base64"
        ? { base64: content, encoding: "base64" }
        : content,
    );
  };

  const write = async (files: unknown, option: unknown): Promise<Answer> => {
    if (!isRecord(files) || Object.keys(files).length === 0) {
      return fail("nothing to write");
    }
    if (Object.keys(files).some((path) => encodeFilePath(path) === undefined)) {
      return fail("bad path");
    }
    const base = numberOf(field(option, "base"));
    const msg = textOf(field(option, "msg"));
    const reply = await api.request("POST", "/v", {
      json: {
        files,
        ...(base === undefined ? {} : { base }),
        ...(msg === undefined ? {} : { msg }),
      },
    });
    if (!reply.ok) {
      return failed(reply);
    }
    const made = numberOf(field(field(reply.body, "version"), "n"));
    return done({ version: made ?? numberOf(field(reply.body, "version")) ?? 0 });
  };

  const rename = async (title: unknown): Promise<Answer> => {
    const text = textOf(title)?.trim() ?? "";
    if (text === "" || text.length > 200) {
      return fail("bad title");
    }
    const reply = await api.request("PATCH", "", { json: { title: text } });
    if (!reply.ok) {
      return failed(reply);
    }
    const versions = await api.get("/v");
    return done({
      version: headOf(versions) ?? numberOf(field(field(reply.body, "artifact"), "head")) ?? 0,
      title: text,
    });
  };

  const run = async (op: AllowedOp, args: ReadonlyArray<unknown>): Promise<Answer> => {
    const path = textOf(args[0]) ?? "";
    if (op === "sys.caps") {
      return done(Object.keys(CAPABILITIES));
    }
    if (op === "user.me") {
      return done({
        id: me === "" ? null : me,
        role: caps.role,
        canEdit: caps.canEdit,
        canComment: caps.canComment,
        canInteract: caps.canInteract,
        isOwner: caps.isOwner,
      });
    }
    if (op === "db.get") {
      return readDoc(path);
    }
    if (op === "db.list") {
      return list(args[0], args[1]);
    }
    if (op === "db.set") {
      return writeDoc("PUT", path, args[1], args[2]);
    }
    if (op === "db.update") {
      return writeDoc("PATCH", path, args[1], args[2]);
    }
    if (op === "db.delete") {
      return removeDoc(path, args[1]);
    }
    if (op === "db.subscribe") {
      hooks.follow(path);
      return done();
    }
    if (op === "artifact.info") {
      return info();
    }
    if (op === "artifact.read") {
      return read(path);
    }
    if (op === "artifact.write") {
      return write(args[0], args[1]);
    }
    if (op === "artifact.rename") {
      return rename(args[0]);
    }
    if (op === "artifact.live") {
      hooks.live();
      return done();
    }
    if (op === "comment.picked") {
      hooks.picked(args[0]);
      return done();
    }
    if (op === "link.open") {
      const url = URL.parse(textOf(args[0]) ?? "");
      if (url === null || (url.protocol !== "https:" && url.protocol !== "http:")) {
        return fail("bad link");
      }
      hooks.openLink(url.href);
      return done();
    }
    if (op === "shot") {
      return hooks.shot(args[0]);
    }
    if (op === "resize") {
      const height = Number(args[0]);
      if (!Number.isFinite(height) || height < 0) {
        return fail("bad height");
      }
      hooks.resize(Math.min(Math.round(height), MAX_HEIGHT));
      return done();
    }
    hooks.toast(String(args[0] ?? ""));
    return done();
  };

  return {
    handle: (op, args) => {
      if (!isAllowedOp(op)) {
        return Promise.resolve(fail("unknown op"));
      }
      if (PATH_OPS.includes(op)) {
        // A followed prefix ends in `/`: the rest must still be a clean path.
        const first =
          op === "db.subscribe"
            ? Predicate.isString(args[0])
              ? args[0].replace(/\/$/u, "")
              : args[0]
            : args[0];
        const problem = docPathError(first, me === "" ? undefined : me);
        if (problem !== undefined) {
          return Promise.resolve(fail(problem));
        }
      }
      if (!allowed(OP_NEED[op], caps)) {
        return Promise.resolve(fail(OP_NEED[op] === "comment" ? "not allowed" : "read-only"));
      }
      return run(op, args);
    },
  };
};
