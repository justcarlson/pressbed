import { assert, describe, it } from "@effect/vitest";

import { checkChat, checkComment, deleteProblem } from "../src/system-docs.ts";
import type { Judge, Verdict } from "../src/system-docs.ts";

const judge = (principal: string, extra: Partial<Judge> = {}): Judge => ({
  principal,
  edit: false,
  now: "2026-12-16T00:00:00Z",
  ...extra,
});

const valueOf = (verdict: Verdict): Record<string, unknown> => {
  assert.isTrue(verdict.ok, JSON.stringify(verdict));
  return verdict.ok ? verdict.value : {};
};

const problemOf = (verdict: Verdict) => {
  assert.isFalse(verdict.ok);
  return verdict.ok ? undefined : verdict.problem;
};

const chat = {
  host: "host-1",
  owner: "ann",
  agent: "requested",
  title: "Plan",
  msgs: [{ by: "ann", text: "hello" }],
};

describe("comment documents", () => {
  it("stamps the writer and the time on a new message", () => {
    const value = valueOf(
      checkComment({ msgs: [{ by: "ann", text: "hi", time: "forged" }] }, undefined, judge("ann")),
    );
    assert.deepEqual(value["msgs"], [{ by: "ann", text: "hi", time: "2026-12-16T00:00:00Z" }]);
  });

  it("refuses a message signed by someone else", () => {
    const problem = problemOf(
      checkComment({ msgs: [{ by: "bob", text: "hi" }] }, undefined, judge("ann")),
    );
    assert.isTrue(problem?.forbidden);
  });

  it("keeps old messages and refuses edits to them", () => {
    const prev = { msgs: [{ by: "ann", text: "one", time: "t1" }] };
    const grown = valueOf(
      checkComment({ msgs: [...prev.msgs, { by: "bob", text: "two" }] }, prev, judge("bob")),
    );
    assert.strictEqual((grown["msgs"] as ReadonlyArray<unknown>).length, 2);
    const edited = problemOf(
      checkComment({ msgs: [{ by: "ann", text: "changed", time: "t1" }] }, prev, judge("ann")),
    );
    assert.isFalse(edited?.forbidden);
    const dropped = problemOf(checkComment({ msgs: [] }, prev, judge("ann")));
    assert.isFalse(dropped?.forbidden);
  });

  it("lets only an editor change the agent state", () => {
    const next = { msgs: [{ by: "ann", text: "hi" }], agent: "requested" };
    assert.isTrue(problemOf(checkComment(next, undefined, judge("ann")))?.forbidden);
    assert.isTrue(checkComment(next, undefined, judge("ann", { edit: true })).ok);
  });

  it("refuses unknown fields and a non-object", () => {
    assert.isFalse(
      checkComment({ msgs: [{ by: "ann", text: "x" }], extra: 1 }, undefined, judge("ann")).ok,
    );
    assert.isFalse(checkComment("text", undefined, judge("ann")).ok);
  });
});

describe("chat documents", () => {
  it("accepts a new chat from its owner", () => {
    assert.isTrue(checkChat(chat, undefined, judge("ann")).ok);
  });

  it("refuses a chat that names another owner", () => {
    assert.isTrue(problemOf(checkChat(chat, undefined, judge("bob")))?.forbidden);
  });

  it("lets only the chat's own thread add an agent message", () => {
    const started = valueOf(checkChat(chat, undefined, judge("ann")));
    const live = { ...started, thread: "t-1", agent: "delivered" };
    const reply = {
      ...live,
      msgs: [...(started["msgs"] as Array<unknown>), { text: "ok", agent: true }],
    };
    assert.isTrue(problemOf(checkChat(reply, started, judge("ann")))?.forbidden);
    assert.isTrue(problemOf(checkChat(reply, live, judge("ann", { thread: "t-2" })))?.forbidden);
    assert.isTrue(checkChat(reply, live, judge("ann", { thread: "t-1" })).ok);
  });

  it("holds host, owner and title fixed", () => {
    const started = valueOf(checkChat(chat, undefined, judge("ann")));
    assert.isFalse(checkChat({ ...started, title: "Other" }, started, judge("ann")).ok);
  });
});

describe("deleting system documents", () => {
  it("lets an editor delete a comment and nobody delete a chat", () => {
    assert.isUndefined(deleteProblem("comment", judge("ann", { edit: true })));
    assert.isTrue(deleteProblem("comment", judge("ann"))?.forbidden);
    assert.isTrue(deleteProblem("chat", judge("ann", { edit: true }))?.forbidden);
  });
});
