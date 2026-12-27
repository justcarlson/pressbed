/* oxlint-disable executor/no-try-catch-or-throw -- tests catch errors on purpose to assert on them */
import { assert, describe, it } from "@effect/vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Ctx } from "../../cli/src/base.ts";
import { turnTokenPath } from "../../cli/src/state.ts";
import type { LedgerRow } from "../src/ledger.ts";
import { ledgerKey, LEDGER_LIMIT, openLedger } from "../src/ledger.ts";
import { DEFAULT_TRIGGER_MIN_ROLE, parseTriggerMinRole, roleRank } from "../src/roles.ts";
import { resolveT3Bin } from "../src/t3-binary.ts";
import {
  atomicPrivateWrite,
  deleteTokenFile,
  inspectTokenFile,
  turnTokenFile,
  writeTokenFile,
} from "../src/turn-files.ts";

const scratch = (): string => mkdtempSync(join(tmpdir(), "pressbed-node-files-"));

describe("trigger roles", () => {
  it("ranks the wire role names", () => {
    assert.deepStrictEqual(
      ["viewer", "commenter", "interactor", "editor", "admin", "owner"].map(roleRank),
      [1, 2, 3, 4, 5, 6],
    );
    assert.strictEqual(roleRank("root"), 0);
    assert.strictEqual(roleRank("toString"), 0);
    assert.strictEqual(roleRank(undefined), 0);
    assert.strictEqual(roleRank(null), 0);
  });

  it("defaults to editors and refuses anything below the floor", () => {
    assert.deepStrictEqual(parseTriggerMinRole(undefined), { ok: true, rank: 4 });
    assert.deepStrictEqual(parseTriggerMinRole("  "), { ok: true, rank: DEFAULT_TRIGGER_MIN_ROLE });
    assert.deepStrictEqual(parseTriggerMinRole("interactor"), { ok: true, rank: 3 });
    assert.deepStrictEqual(parseTriggerMinRole("6"), { ok: true, rank: 6 });
    assert.deepStrictEqual(parseTriggerMinRole("Owner"), { ok: true, rank: 6 });
    for (const bad of ["2", "1", "0", "commenter", "7", "-1", "4.5", "everyone", "NaN"]) {
      assert.isFalse(parseTriggerMinRole(bad).ok, bad);
    }
  });
});

describe("turn token files", () => {
  it("writes a 0600 file in a 0700 folder and removes it", () => {
    const dir = scratch();
    try {
      assert.strictEqual(writeTokenFile(dir, "thr-1", "secret-value"), "0600");
      const file = turnTokenFile(dir, "thr-1");
      assert.strictEqual(readFileSync(file, "utf8"), "secret-value\n");
      assert.strictEqual(statSync(file).mode & 0o777, 0o600);
      assert.strictEqual(statSync(join(dir, "turns")).mode & 0o777, 0o700);
      assert.strictEqual(inspectTokenFile(dir, "thr-1"), "0600");
      deleteTokenFile(dir, "thr-1");
      assert.strictEqual(inspectTokenFile(dir, "thr-1"), "absent");
      // A second delete is already clean.
      deleteTokenFile(dir, "thr-1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a loose mode and a symlink as loose", () => {
    const dir = scratch();
    try {
      writeTokenFile(dir, "thr-1", "a");
      chmodSync(turnTokenFile(dir, "thr-1"), 0o644);
      assert.strictEqual(inspectTokenFile(dir, "thr-1"), "loose");
      rmSync(turnTokenFile(dir, "thr-1"));
      writeFileSync(join(dir, "elsewhere"), "x", { mode: 0o600 });
      symlinkSync(join(dir, "elsewhere"), turnTokenFile(dir, "thr-1"));
      assert.strictEqual(inspectTokenFile(dir, "thr-1"), "loose");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tightens a loose turns folder and refuses a symlinked one", () => {
    const dir = scratch();
    try {
      mkdirSync(join(dir, "turns"), { mode: 0o755 });
      chmodSync(join(dir, "turns"), 0o755);
      writeTokenFile(dir, "thr-1", "a");
      assert.strictEqual(statSync(join(dir, "turns")).mode & 0o777, 0o700);
      const other = scratch();
      const linked = scratch();
      try {
        symlinkSync(other, join(linked, "turns"));
        assert.throws(() => writeTokenFile(linked, "thr-1", "a"));
        assert.deepStrictEqual(readdirSync(other), []);
      } finally {
        rmSync(other, { recursive: true, force: true });
        rmSync(linked, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never writes outside the turns folder: the file is named by a hash of the id", () => {
    const dir = scratch();
    try {
      for (const bad of [
        "../x",
        "a/b",
        "a\\b",
        "",
        ".",
        "..",
        ".hidden",
        "x\0y",
        "a b",
        "a".repeat(257),
      ]) {
        assert.throws(() => turnTokenFile(dir, bad), "not usable as a thread id");
      }
      // Real T3 ids carry colons and percent signs, and still land inside the folder, by hash.
      for (const real of [
        `mcp:launch:${"ab12".repeat(16)}`,
        "mcp:6f1c2c52-6d2b-4a47-9c31-0c2f2f7d9e10",
        "thread:project:6f1c2c52",
        "thread:delegated-task:epic-x%3Aship-v1",
        "a".repeat(256),
      ]) {
        const file = turnTokenFile(dir, real);
        assert.strictEqual(dirname(file), join(dir, "turns"));
        assert.match(basename(file), /^[0-9a-f]{64}\.token$/u);
        assert.strictEqual(
          basename(file),
          `${createHash("sha256").update(real).digest("hex")}.token`,
        );
        writeTokenFile(dir, real, "tok");
        assert.strictEqual(readFileSync(file, "utf8"), "tok\n");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names the file as the CLI looks for it", () => {
    const dir = scratch();
    try {
      // oxlint-disable-next-line executor/no-double-cast -- a bare Ctx double: only env and home are read
      const ctx = { env: {}, home: dir } as unknown as Ctx;
      for (const id of [
        "thr-1",
        `mcp:launch:${"cd34".repeat(16)}`,
        "thread:delegated-task:a%3Ab",
      ]) {
        assert.strictEqual(turnTokenPath(ctx, id), turnTokenFile(join(dir, ".pressbed"), id), id);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an atomic write leaves the old file whole when the write cannot finish", () => {
    const dir = scratch();
    try {
      const file = join(dir, "state.json");
      atomicPrivateWrite(file, "one");
      mkdirSync(join(dir, "blocked"));
      // A rename onto a folder fails; the temporary file must not stay behind.
      assert.throws(() => atomicPrivateWrite(join(dir, "blocked"), "two"));
      assert.strictEqual(readFileSync(file, "utf8"), "one");
      assert.deepStrictEqual(readdirSync(dir).sort(), ["blocked", "state.json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const row = (over: Partial<LedgerRow> = {}): LedgerRow => ({
  key: ledgerKey("abc", "c1", "comment"),
  deliveryId: "d1",
  ref: "abc",
  itemId: "c1",
  kind: "comment",
  rev: 3,
  chainStart: 100,
  threadId: "thr-1",
  runtimeMode: "approval-required",
  tokenMinted: true,
  tokenFile: "0600",
  kvStatus: "delivering",
  terminalStatus: "none",
  updatedAt: 10,
  ...over,
});

describe("delivery ledger", { timeout: 30_000 }, () => {
  it("keeps rows across a reopen, in a private file", () => {
    const dir = scratch();
    try {
      const first = openLedger(dir);
      first.put(row());
      first.put(row({ key: ledgerKey("abc", "c2", "comment"), itemId: "c2", updatedAt: 11 }));
      first.remove(ledgerKey("abc", "c2", "comment"));
      const second = openLedger(dir);
      assert.strictEqual(second.rows().length, 1);
      assert.deepStrictEqual(second.get(ledgerKey("abc", "c1", "comment")), row());
      assert.strictEqual(statSync(join(dir, "node", "deliveries.json")).mode & 0o777, 0o600);
      assert.notInclude(readFileSync(join(dir, "node", "deliveries.json"), "utf8"), 'token":');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a damaged file as empty and keeps the newest rows at the limit", () => {
    const dir = scratch();
    try {
      mkdirSync(join(dir, "node"), { recursive: true });
      writeFileSync(join(dir, "node", "deliveries.json"), "{not json");
      const ledger = openLedger(dir);
      assert.strictEqual(ledger.rows().length, 0);
      for (let index = 0; index < LEDGER_LIMIT + 3; index += 1) {
        ledger.put(row({ key: `comment:abc:${index}`, itemId: String(index), updatedAt: index }));
      }
      const kept = openLedger(dir).rows();
      assert.strictEqual(kept.length, LEDGER_LIMIT);
      assert.isFalse(kept.some((item) => item.itemId === "0"));
      assert.isTrue(kept.some((item) => item.itemId === String(LEDGER_LIMIT + 2)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveT3Bin", () => {
  const install = (home: string, version = "1.2.3"): string => {
    const versions = join(home, "runtime", "versions", version);
    mkdirSync(versions, { recursive: true, mode: 0o700 });
    for (const part of [home, join(home, "runtime"), join(home, "runtime", "versions"), versions]) {
      chmodSync(part, 0o700);
    }
    const bin = join(versions, "t3");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    writeFileSync(
      join(home, "runtime", "service-state.json"),
      JSON.stringify({ activeVersion: version }),
      { mode: 0o600 },
    );
    return bin;
  };

  it("finds the active binary without a PATH lookup", () => {
    const home = scratch();
    const savedPath = process.env["PATH"];
    try {
      const bin = install(home);
      process.env["PATH"] = "";
      assert.deepStrictEqual(resolveT3Bin(home), { ok: true, bin });
    } finally {
      process.env["PATH"] = savedPath;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports why it refuses", () => {
    const reasonOf = (home: string): string | undefined => {
      const found = resolveT3Bin(home);
      return found.ok ? undefined : found.reason;
    };
    const cases: Array<[string, (home: string) => void, string]> = [
      ["no state", () => undefined, "absent"],
      [
        "path-like version",
        (home) => {
          install(home);
          writeFileSync(
            join(home, "runtime", "service-state.json"),
            JSON.stringify({ activeVersion: "../../evil" }),
          );
        },
        "bad_version",
      ],
      [
        "state is not JSON",
        (home) => {
          install(home);
          writeFileSync(join(home, "runtime", "service-state.json"), "nope");
        },
        "invalid_state",
      ],
      [
        "binary not executable",
        (home) => {
          chmodSync(install(home), 0o600);
        },
        "not_executable",
      ],
      [
        "binary writable by others",
        (home) => {
          chmodSync(install(home), 0o777);
        },
        "unsafe_path",
      ],
      [
        "folder writable by others",
        (home) => {
          install(home);
          chmodSync(join(home, "runtime", "versions"), 0o777);
        },
        "unsafe_path",
      ],
      [
        "binary is a symlink",
        (home) => {
          const bin = install(home);
          writeFileSync(join(home, "real-t3"), "#!/bin/sh\n", { mode: 0o700 });
          rmSync(bin);
          symlinkSync(join(home, "real-t3"), bin);
        },
        "unsafe_path",
      ],
      [
        "state is a symlink",
        (home) => {
          install(home);
          const state = join(home, "runtime", "service-state.json");
          writeFileSync(join(home, "state.real"), readFileSync(state), { mode: 0o600 });
          rmSync(state);
          symlinkSync(join(home, "state.real"), state);
        },
        "invalid_state",
      ],
    ];
    for (const [name, setup, expected] of cases) {
      const home = scratch();
      try {
        chmodSync(home, 0o700);
        setup(home);
        assert.strictEqual(reasonOf(home), expected, name);
        assert.isFalse(existsSync(join(home, "evil")));
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  });
});
