import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { BridgeError, bridgeFrom, freeName, mediaName, windowBridge } from "../src/doc/bridge.ts";

// oxlint-disable-next-line executor/no-promise-reject, executor/no-error-constructor -- the sandbox bridge rejects with a bare Error
const refuse = (message: string): Promise<never> => Promise.reject(new Error(message));

describe("mediaName", () => {
  it("keeps a safe name and cleans an unsafe one", () => {
    assert.strictEqual(mediaName("cat.png", false), "cat.png");
    assert.strictEqual(mediaName("my cat (1).png", false), "my-cat-1-.png");
    assert.strictEqual(mediaName("../../etc/passwd", false), "file..-..-etc-passwd");
    assert.strictEqual(mediaName(".hidden", false), "file.hidden");
  });

  it("falls back to a generic name", () => {
    assert.strictEqual(mediaName("", false), "picture.png");
    assert.strictEqual(mediaName("", true), "video.mp4");
  });
});

describe("freeName", () => {
  it("counts up before the extension", () => {
    assert.strictEqual(freeName("a.png", new Set()), "a.png");
    assert.strictEqual(freeName("a.png", new Set(["a.png"])), "a-2.png");
    assert.strictEqual(freeName("a.png", new Set(["a.png", "a-2.png"])), "a-3.png");
    assert.strictEqual(freeName("clip", new Set(["clip"])), "clip-2");
  });
});

describe("bridgeFrom", () => {
  const user = { me: () => ({ canEdit: true }) };

  it.effect("reads who may edit and fails closed on a bad answer", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* bridgeFrom({}, user).me, { canEdit: true });
      assert.deepStrictEqual(yield* bridgeFrom({}, { me: () => "yes" }).me, { canEdit: false });
      assert.deepStrictEqual(yield* bridgeFrom({}, {}).me, { canEdit: false });
      assert.deepStrictEqual(
        yield* bridgeFrom(
          {},
          {
            me: () => refuse("no"),
          },
        ).me,
        { canEdit: false },
      );
    }),
  );

  it.effect("reads file lists as a list or as a map", () =>
    Effect.gen(function* () {
      const listed = bridgeFrom(
        { info: () => ({ version: 3, title: "T", files: ["a", "b"] }) },
        user,
      );
      assert.deepStrictEqual(yield* listed.info, { version: 3, title: "T", files: ["a", "b"] });
      const mapped = bridgeFrom({ info: () => ({ version: 1, files: { a: {}, b: {} } }) }, user);
      assert.deepStrictEqual(yield* mapped.info, { version: 1, title: "", files: ["a", "b"] });
      assert.isUndefined(yield* bridgeFrom({ info: () => ({ nope: 1 }) }, user).info);
    }),
  );

  it.effect("reads a body given as text, content or a plain string", () =>
    Effect.gen(function* () {
      for (const body of ["x", { text: "x" }, { content: "x" }]) {
        assert.strictEqual(yield* bridgeFrom({ read: () => body }, user).read("p"), "x");
      }
      assert.isUndefined(yield* bridgeFrom({ read: () => 5 }, user).read("p"));
      assert.isUndefined(yield* bridgeFrom({}, user).read("p"));
    }),
  );

  it.effect("writes with the base and reports a lost race as stale", () =>
    Effect.gen(function* () {
      const seen: Array<unknown> = [];
      const ok = bridgeFrom(
        {
          write: (...args: Array<unknown>) => {
            seen.push(args);
            return { version: 8 };
          },
        },
        user,
      );
      assert.deepStrictEqual(yield* ok.write({ "project/doc.html": "<p>a</p>" }, { base: 7 }), {
        version: 8,
      });
      assert.deepStrictEqual(seen, [[{ "project/doc.html": "<p>a</p>" }, { base: 7 }]]);

      const stale = yield* bridgeFrom({ write: () => refuse("409 conflict: base moved") }, user)
        .write({}, { base: 1 })
        .pipe(Effect.flip);
      assert.instanceOf(stale, BridgeError);
      assert.isTrue(stale.stale);

      const other = yield* bridgeFrom({ write: () => refuse("disk is full") }, user)
        .write({}, { base: 1 })
        .pipe(Effect.flip);
      assert.isFalse(other.stale);
      assert.strictEqual(other.message, "disk is full");

      // A word that only contains "base" is not a lost race.
      for (const message of ["not valid base64", "database locked", "the bass is low"]) {
        const failed = yield* bridgeFrom({ write: () => refuse(message) }, user)
          .write({}, { base: 1 })
          .pipe(Effect.flip);
        assert.isFalse(failed.stale, message);
      }
      for (const message of [
        "The artifact moved.",
        "The artifact changed since you read it.",
        "HTTP 409",
        "stale write",
        "base version mismatch",
      ]) {
        const lost = yield* bridgeFrom({ write: () => refuse(message) }, user)
          .write({}, { base: 1 })
          .pipe(Effect.flip);
        assert.isTrue(lost.stale, message);
      }

      const none = yield* bridgeFrom({ write: () => ({}) }, user)
        .write({}, { base: 1 })
        .pipe(Effect.flip);
      assert.isFalse(none.stale);
    }),
  );

  it.effect("renames and goes live, and survives a missing or throwing op", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* bridgeFrom({ rename: () => ({ version: 4 }) }, user).rename("T"),
        4,
      );
      assert.isUndefined(yield* bridgeFrom({}, user).rename("T"));
      yield* bridgeFrom({ live: () => refuse("x") }, user).live;
      yield* bridgeFrom({}, user).live;
    }),
  );
});

describe("windowBridge", () => {
  it.effect("has no editor and no files without window.pressbed", () =>
    Effect.gen(function* () {
      const bridge = windowBridge();
      assert.deepStrictEqual(yield* bridge.me, { canEdit: false });
      assert.isUndefined(yield* bridge.info);
      assert.isUndefined(yield* bridge.read("project/doc.html"));
    }),
  );

  it.effect("takes both capabilities from window.pressbed.use", () =>
    Effect.gen(function* () {
      const uses: Array<string> = [];
      Reflect.set(globalThis, "pressbed", {
        use: (name: string) => {
          uses.push(name);
          return name === "user"
            ? { me: () => ({ canEdit: true }) }
            : { info: () => ({ version: 2 }) };
        },
      });
      const bridge = yield* Effect.sync(windowBridge).pipe(
        Effect.ensuring(Effect.sync(() => Reflect.deleteProperty(globalThis, "pressbed"))),
      );
      assert.deepStrictEqual(uses.sort(), ["artifact", "user"]);
      assert.deepStrictEqual(yield* bridge.me, { canEdit: true });
      assert.deepStrictEqual(yield* bridge.info, { version: 2, title: "", files: [] });
    }),
  );
});
