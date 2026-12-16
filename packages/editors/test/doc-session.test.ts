// @vitest-environment happy-dom
import { describe, expect, it, vi } from "@effect/vitest";
import { Deferred, Effect, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { BridgeError, DOC_PATH, type DocBridge, type FileBody } from "../src/doc/bridge.ts";
import {
  startDocSession,
  VERSION_EVENT,
  type DocFact,
  type DocSession,
} from "../src/doc/session.ts";

const PLAN = "<h1>Plan</h1><p>a</p>";
const text = (body: string): string => `<h1>Plan</h1><p>${body}</p>`;

/** An artifact the test moves by hand, and a bridge over it that can be made to fail. */
const artifact = () => {
  const server = {
    version: 1,
    title: "Plan",
    files: new Map<string, FileBody>([[DOC_PATH, PLAN]]),
  };
  const writes: Array<{ readonly paths: ReadonlyArray<string>; readonly base: number }> = [];
  const knobs = {
    failInfo: false,
    failRead: false,
    failMine: false,
    /** Holds a document save open after it has landed. */
    hold: undefined as Deferred.Deferred<void> | undefined,
    /** Holds a read of the document open. */
    holdRead: undefined as Deferred.Deferred<void> | undefined,
    /** Holds a read of the head info open. */
    holdInfo: undefined as Deferred.Deferred<void> | undefined,
    /** Runs between a save and the rename that follows it. */
    beforeRename: undefined as (() => void) | undefined,
  };
  const commit = (files: Readonly<Record<string, FileBody>>): number => {
    server.version += 1;
    for (const [path, body] of Object.entries(files)) {
      server.files.set(path, body);
    }
    return server.version;
  };
  const bridge: DocBridge = {
    me: Effect.succeed({ canEdit: true }),
    info: Effect.gen(function* info() {
      if (knobs.holdInfo !== undefined) {
        yield* Deferred.await(knobs.holdInfo);
      }
      return knobs.failInfo
        ? undefined
        : { version: server.version, title: server.title, files: Array.from(server.files.keys()) };
    }),
    read: (path) =>
      Effect.gen(function* read() {
        const body = server.files.get(path);
        if (path === DOC_PATH && knobs.holdRead !== undefined) {
          yield* Deferred.await(knobs.holdRead);
        }
        return knobs.failRead || typeof body !== "string" ? undefined : body;
      }),
    write: (files, { base }) =>
      Effect.gen(function* write() {
        writes.push({ paths: Object.keys(files), base });
        const document = DOC_PATH in files;
        if (knobs.failMine && !document) {
          return yield* new BridgeError({ message: "disk full", stale: false });
        }
        if (base !== server.version) {
          return yield* new BridgeError({ message: "409 conflict: base moved", stale: true });
        }
        const version = commit(files);
        if (document && knobs.hold !== undefined) {
          yield* Deferred.await(knobs.hold);
        }
        return { version };
      }),
    rename: (title) =>
      Effect.sync(() => {
        knobs.beforeRename?.();
        server.title = title;
        return commit({});
      }),
    live: Effect.void,
  };
  return { server, writes, knobs, bridge, commit };
};

type Artifact = ReturnType<typeof artifact>;

interface Open {
  readonly session: DocSession;
  readonly host: HTMLElement;
  readonly facts: Array<DocFact>;
  readonly status: () => string;
  readonly phase: () => string;
}

/** `insert` makes `insertHTML` change the page the way a browser does; other commands do nothing. */
const shimCommands = (insert: () => HTMLElement | undefined): void => {
  Object.defineProperty(document, "execCommand", {
    value: (command: string, _ui: boolean, arg?: string) => {
      const root = insert();
      if (command === "insertHTML" && root !== undefined && arg !== undefined) {
        root.insertAdjacentHTML("beforeend", arg);
      }
      return true;
    },
    configurable: true,
  });
  Object.defineProperty(document, "queryCommandState", { value: () => false, configurable: true });
};

const open = (
  made: Artifact,
  { inserting = false }: { readonly inserting?: boolean } = {},
): Effect.Effect<Open, never, Scope.Scope> =>
  Effect.gen(function* opening() {
    const host = document.createElement("div");
    document.body.append(host);
    const page: { root?: HTMLElement } = {};
    shimCommands(() => (inserting ? page.root : undefined));
    const facts: Array<DocFact> = [];
    const session = yield* startDocSession(host, made.bridge, (fact) => facts.push(fact));
    page.root = session.controller.root;
    const last = (): DocFact | undefined => facts.filter((fact) => fact.kind === "status").at(-1);
    return {
      session,
      host,
      facts,
      status: () => {
        const fact = last();
        return fact?.kind === "status" ? fact.text : "";
      },
      phase: () => {
        const fact = last();
        return fact?.kind === "status" ? fact.phase : "";
      },
    };
  });

/** Type into the surface the way the browser reports it. */
const type = (opened: Open, html: string): void => {
  opened.session.controller.root.innerHTML = html;
  opened.session.controller.root.dispatchEvent(new Event("input", { bubbles: true }));
};

const until = (check: () => void): Effect.Effect<void> =>
  Effect.promise(() => vi.waitFor(check, { timeout: 2000 }));

/** A real pause, for what must not happen. */
const quiet = Effect.promise(() => new Promise<void>((done) => setTimeout(done, 30)));

const announce = (): void => {
  window.dispatchEvent(new CustomEvent(VERSION_EVENT, { detail: {} }));
};

/** An edit, the pause of the machine, and the save it makes. */
const save = (opened: Open, html: string): Effect.Effect<void> =>
  Effect.gen(function* saving() {
    type(opened, html);
    yield* TestClock.adjust("800 millis");
  });

const picture = new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" });

const dropPicture = (opened: Open): void => {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { files: [picture] } });
  opened.session.controller.root.dispatchEvent(event);
};

const body = (opened: Open): string => opened.session.controller.html();

describe("a merge file that cannot be written (R1-1)", () => {
  it.effect("keeps the conflict open, says so truthfully and still resolves", () =>
    Effect.gen(function* failing() {
      const made = artifact();
      made.knobs.failMine = true;
      const opened = yield* open(made);

      type(opened, text("mine"));
      made.commit({ [DOC_PATH]: text("theirs") });
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(opened.phase()).toBe("conflict"));
      yield* until(() => expect(opened.status()).toContain("this page only"));
      expect(opened.status()).not.toContain("doc-mine.html");

      opened.session.resolve("theirs");
      yield* until(() => expect(opened.phase()).toBe("idle"));
      expect(body(opened)).toBe(text("theirs"));
    }).pipe(Effect.scoped),
  );

  it.effect("names the merge file once it is written", () =>
    Effect.gen(function* written() {
      const made = artifact();
      const opened = yield* open(made);

      type(opened, text("mine"));
      made.commit({ [DOC_PATH]: text("theirs") });
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(opened.status()).toContain("project/doc-mine.html"));
      expect(made.server.files.get("project/doc-mine.html")).toBe(text("mine"));
    }).pipe(Effect.scoped),
  );
});

describe("a picture or a title after a commit the page has not seen (R1-2)", () => {
  it.effect("does not move the base over the collaborator's text on an upload", () =>
    Effect.gen(function* uploading() {
      const made = artifact();
      const opened = yield* open(made);

      type(opened, text("mine"));
      made.commit({ [DOC_PATH]: text("theirs") });
      dropPicture(opened);
      yield* until(() =>
        expect(made.writes.some((w) => w.paths[0]?.startsWith("project/img/"))).toBe(true),
      );
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(opened.phase()).toBe("conflict"));

      // Nothing of the page's text reached the document: the collaborator's text stands.
      expect(made.server.files.get(DOC_PATH)).toBe(text("theirs"));
      expect(made.writes.filter((w) => w.paths.includes(DOC_PATH) && w.base > 1)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("moves the base on an upload that is the only commit since the last one", () =>
    Effect.gen(function* alone() {
      const made = artifact();
      const opened = yield* open(made);

      dropPicture(opened);
      yield* until(() => expect(opened.status()).toContain("v2"));
      yield* save(opened, text("mine"));
      yield* until(() => expect(made.server.files.get(DOC_PATH)).toBe(text("mine")));
      expect(made.writes.at(-1)?.base).toBe(2);
      expect(opened.phase()).not.toBe("conflict");
    }).pipe(Effect.scoped),
  );

  it.effect("does not move the base over a commit that came between a save and its rename", () =>
    Effect.gen(function* renaming() {
      const made = artifact();
      made.knobs.beforeRename = () => {
        made.knobs.beforeRename = undefined;
        made.commit({ [DOC_PATH]: text("collab") });
      };
      const opened = yield* open(made);

      yield* save(opened, "<h1>Plan B</h1><p>a</p>");
      // The page learns of the collaborator's text and shows it, instead of saving over it.
      yield* until(() => expect(body(opened)).toBe(text("collab")));
      expect(made.server.files.get(DOC_PATH)).toBe(text("collab"));
    }).pipe(Effect.scoped),
  );

  it.effect("follows a title when its rename is the very next version", () =>
    Effect.gen(function* followed() {
      const made = artifact();
      const opened = yield* open(made);

      yield* save(opened, "<h1>Plan B</h1><p>a</p>");
      yield* until(() => expect(made.server.title).toBe("Plan B"));
      yield* until(() => expect(opened.status()).toContain("v3"));
      expect(opened.phase()).toBe("idle");
    }).pipe(Effect.scoped),
  );
});

describe("a conflict that cannot be read (R1-3)", () => {
  const conflict = Effect.gen(function* made() {
    const made = artifact();
    const opened = yield* open(made);
    type(opened, text("mine"));
    made.commit({ [DOC_PATH]: text("theirs") });
    yield* TestClock.adjust("800 millis");
    yield* until(() => expect(opened.phase()).toBe("conflict"));
    return { made, opened };
  });

  it.effect("stays in the conflict when the head cannot be read", () =>
    Effect.gen(function* head() {
      const { made, opened } = yield* conflict;
      made.knobs.failInfo = true;
      const writes = made.writes.length;
      opened.session.resolve("mine");
      yield* quiet;
      expect(opened.phase()).toBe("conflict");
      expect(made.writes).toHaveLength(writes);
      made.knobs.failInfo = false;
      opened.session.resolve("mine");
      yield* until(() => expect(made.server.files.get(DOC_PATH)).toBe(text("mine")));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the page's text when the other side cannot be read", () =>
    Effect.gen(function* theirs() {
      const { made, opened } = yield* conflict;
      made.knobs.failRead = true;
      opened.session.resolve("theirs");
      yield* quiet;
      expect(opened.phase()).toBe("conflict");
      expect(body(opened)).toBe(text("mine"));
      made.knobs.failRead = false;
      opened.session.resolve("theirs");
      yield* until(() => expect(opened.phase()).toBe("idle"));
      expect(body(opened)).toBe(text("theirs"));
    }).pipe(Effect.scoped),
  );
});

describe("taking their text while the page is still editable", () => {
  it.effect("keeps a text typed while the server text is being read", () =>
    Effect.gen(function* typing() {
      const made = artifact();
      const opened = yield* open(made);
      type(opened, text("mine"));
      made.commit({ [DOC_PATH]: text("theirs") });
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(opened.status()).toContain("project/doc-mine.html"));

      made.knobs.holdRead = yield* Deferred.make<void>();
      opened.session.resolve("theirs");
      yield* quiet;
      type(opened, text("typed during the read"));
      yield* Deferred.succeed(made.knobs.holdRead, undefined);
      made.knobs.holdRead = undefined;
      yield* quiet;

      // The newer text is neither dropped from the page nor left out of the merge file.
      expect(opened.phase()).toBe("conflict");
      expect(body(opened)).toBe(text("typed during the read"));
      yield* until(() =>
        expect(made.server.files.get("project/doc-mine.html")).toBe(text("typed during the read")),
      );

      // A second, undisturbed choice takes their text, and nothing is lost.
      opened.session.resolve("theirs");
      yield* until(() => expect(opened.phase()).toBe("idle"));
      expect(body(opened)).toBe(text("theirs"));
    }).pipe(Effect.scoped),
  );
});

describe("taking their text while the head is still being read", () => {
  it.effect("keeps a text typed while the head info is pending", () =>
    Effect.gen(function* typing() {
      const made = artifact();
      const opened = yield* open(made);
      type(opened, text("mine"));
      made.commit({ [DOC_PATH]: text("theirs") });
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(opened.status()).toContain("project/doc-mine.html"));

      made.knobs.holdInfo = yield* Deferred.make<void>();
      opened.session.resolve("theirs");
      yield* quiet;
      type(opened, text("typed during the info"));
      // The machine has the new text before the head comes back.
      yield* TestClock.adjust("800 millis");
      yield* Deferred.succeed(made.knobs.holdInfo, undefined);
      made.knobs.holdInfo = undefined;
      yield* quiet;

      expect(opened.phase()).toBe("conflict");
      expect(body(opened)).toBe(text("typed during the info"));
      yield* until(() =>
        expect(made.server.files.get("project/doc-mine.html")).toBe(text("typed during the info")),
      );
    }).pipe(Effect.scoped),
  );
});

describe("a remote text adopted when a save completes (C3)", () => {
  it.effect("reaches the writing surface", () =>
    Effect.gen(function* race() {
      const made = artifact();
      made.knobs.hold = yield* Deferred.make<void>();
      const opened = yield* open(made);

      yield* save(opened, text("mine"));
      yield* until(() => expect(opened.phase()).toBe("saving"));
      // The save has landed; before its answer comes, a collaborator commits again.
      made.commit({ [DOC_PATH]: text("remote") });
      announce();
      yield* quiet;
      yield* Deferred.succeed(made.knobs.hold, undefined);

      yield* until(() => expect(opened.phase()).toBe("idle"));
      yield* until(() => expect(body(opened)).toBe(text("remote")));
      expect(opened.status()).toContain("v3");
    }).pipe(Effect.scoped),
  );

  it.effect("never takes the page from a writer who typed in the meantime", () =>
    Effect.gen(function* typing() {
      const made = artifact();
      made.knobs.hold = yield* Deferred.make<void>();
      const opened = yield* open(made);

      yield* save(opened, text("mine"));
      yield* until(() => expect(opened.phase()).toBe("saving"));
      made.commit({ [DOC_PATH]: text("remote") });
      announce();
      yield* quiet;
      type(opened, text("mine and more"));
      yield* Deferred.succeed(made.knobs.hold, undefined);
      yield* quiet;

      expect(body(opened)).toBe(text("mine and more"));
    }).pipe(Effect.scoped),
  );

  it.effect("never takes the page from a writer who types as the save completes (R2-1)", () =>
    Effect.gen(function* racing() {
      const made = artifact();
      made.knobs.hold = yield* Deferred.make<void>();
      const opened = yield* open(made);

      yield* save(opened, text("mine"));
      yield* until(() => expect(opened.phase()).toBe("saving"));
      made.commit({ [DOC_PATH]: text("remote") });
      announce();
      yield* quiet;
      // The answer of the save and a keystroke reach the machine in the same turn.
      yield* Deferred.succeed(made.knobs.hold, undefined);
      type(opened, text("mine and more"));
      yield* quiet;
      yield* quiet;

      expect(body(opened)).toBe(text("mine and more"));
    }).pipe(Effect.scoped),
  );
});

describe("a picture dropped on an idle page (R2-1)", () => {
  it.effect("stays on the page when the base moves under it", () =>
    Effect.gen(function* dropped() {
      const made = artifact();
      const opened = yield* open(made, { inserting: true });

      dropPicture(opened);
      yield* until(() => expect(opened.phase()).toBe("debouncing"));
      yield* quiet;

      expect(opened.session.controller.root.querySelector("figure.media img")).not.toBeNull();
      expect(body(opened)).toContain("<figure");
    }).pipe(Effect.scoped),
  );

  it.effect("is saved with the text, never erased by the version that follows it", () =>
    Effect.gen(function* saved() {
      const made = artifact();
      const opened = yield* open(made, { inserting: true });

      dropPicture(opened);
      yield* until(() => expect(opened.phase()).toBe("debouncing"));
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(made.server.files.get(DOC_PATH)).toContain("<figure"));
      expect(made.writes.at(-1)?.base).toBe(2);
      yield* until(() => expect(opened.phase()).toBe("idle"));
    }).pipe(Effect.scoped),
  );
});
