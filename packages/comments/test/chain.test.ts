import { assert, describe, it } from "@effect/vitest";

import { appendMessage, GENESIS, verifyCommentChain } from "../src/chain.ts";
import type { ChainMessage } from "../src/chain.ts";

const KEY = "test-chain-key";
const SCOPE = { draftId: "draft-1", path: "_comments/c1" };

const build = (): ReadonlyArray<ChainMessage> => {
  const first = appendMessage(KEY, SCOPE, [], {
    by: "alice",
    text: "first",
    time: "2026-11-29T12:00:00.000Z",
  });
  const second = appendMessage(KEY, SCOPE, [first], {
    by: "bob",
    text: "second",
    time: "2026-11-29T12:01:00.000Z",
  });
  const third = appendMessage(KEY, SCOPE, [first, second], {
    by: "agent",
    text: "third",
    time: "2026-11-29T12:02:00.000Z",
    agent: true,
  });
  return [first, second, third];
};

const verify = (stored: unknown, key = KEY, scope = SCOPE) =>
  verifyCommentChain(key, scope, stored);

const at = (chain: ReadonlyArray<ChainMessage>, index: number): ChainMessage =>
  chain[index] ?? assert.fail(`no message at ${index}`);

const swap = (chain: ReadonlyArray<ChainMessage>, index: number, patch: Partial<ChainMessage>) =>
  chain.map((message, i) => (i === index ? { ...message, ...patch } : message));

const failedAt = (stored: unknown): number => {
  const verdict = verify(stored);
  assert.isFalse(verdict.ok);
  return verdict.ok ? -1 : verdict.index;
};

describe("comment chain", () => {
  it("starts at genesis and verifies a whole thread", () => {
    const chain = build();
    assert.strictEqual(at(chain, 0).prevHash, GENESIS);
    assert.notStrictEqual(at(chain, 1).prevHash, GENESIS);
    const verdict = verify(chain);
    assert.isTrue(verdict.ok);
    assert.strictEqual(verdict.ok ? verdict.messages.length : 0, 3);
  });

  it("rejects an edited text, by or time", () => {
    const chain = build();
    assert.strictEqual(failedAt(swap(chain, 1, { text: "edited" })), 1);
    assert.strictEqual(failedAt(swap(chain, 0, { by: "mallory" })), 0);
    assert.strictEqual(failedAt(swap(chain, 2, { time: "2020-01-01T00:00:00.000Z" })), 2);
  });

  it("rejects a forged prevHash or hmac", () => {
    const chain = build();
    assert.strictEqual(failedAt(swap(chain, 1, { prevHash: GENESIS })), 1);
    assert.strictEqual(failedAt(swap(chain, 1, { prevHash: "0".repeat(64) })), 1);
    assert.strictEqual(failedAt(swap(chain, 2, { hmac: "0".repeat(64) })), 2);
    assert.strictEqual(failedAt(swap(chain, 2, { hmac: "not hex" })), 2);
  });

  it("rejects a forged agent flag, added or removed", () => {
    const chain = build();
    assert.strictEqual(failedAt(swap(chain, 1, { agent: true })), 1);
    const { by, text, time, prevHash, hmac } = at(chain, 2);
    assert.strictEqual(
      failedAt([at(chain, 0), at(chain, 1), { by, text, time, prevHash, hmac }]),
      2,
    );
  });

  it("rejects a reordered, dropped-from-the-middle or swapped-in message", () => {
    const [first, second, third] = [at(build(), 0), at(build(), 1), at(build(), 2)];
    assert.isFalse(verify([first, third, second]).ok);
    assert.isFalse(verify([second, first, third]).ok);
    assert.isFalse(verify([first, third]).ok);
    assert.isFalse(verify([first, second, second]).ok);
  });

  it("binds a thread to its draft, path and key", () => {
    const chain = build();
    assert.isFalse(verify(chain, KEY, { ...SCOPE, path: "_comments/c2" }).ok);
    assert.isFalse(verify(chain, KEY, { ...SCOPE, draftId: "draft-2" }).ok);
    assert.isFalse(verify(chain, "another-key").ok);
  });

  it("rejects a message with an unknown field or the wrong shape", () => {
    const chain = build();
    assert.isFalse(verify(swap(chain, 0, { extra: 1 } as Partial<ChainMessage>)).ok);
    assert.isFalse(verify([{ by: "x" }]).ok);
    assert.isFalse(verify("not a list").ok);
    assert.isFalse(verify([null]).ok);
  });
});
