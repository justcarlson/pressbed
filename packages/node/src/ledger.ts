/* oxlint-disable executor/no-try-catch-or-throw,executor/no-json-parse -- disk boundary: a torn or missing ledger line is skipped, never trusted */
/**
 * The delivery ledger: one row per comment or chat request this node took. It lets a restart find
 * its open deliveries and lets a replayed event skip a request that was answered. It holds ids and
 * states only: never a token, a prompt or a message.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DeliveryKind, KvStatus, TerminalStatus, TokenFile } from "./delivery.ts";
import { atomicPrivateWrite, ensurePrivateDir } from "./turn-files.ts";

export interface LedgerRow {
  readonly key: string;
  readonly deliveryId: string;
  readonly ref: string;
  readonly itemId: string;
  readonly kind: DeliveryKind;
  /** The revision of the document that asked. A replay with this revision or less is stale. */
  readonly rev: number;
  /** Seconds since the epoch of the first turn token of this delivery's chain. */
  readonly chainStart: number;
  readonly threadId: string;
  readonly runtimeMode: string;
  readonly tokenMinted: boolean;
  readonly tokenFile: TokenFile;
  readonly kvStatus: KvStatus;
  readonly terminalStatus: TerminalStatus;
  readonly updatedAt: number;
}

export const ledgerKey = (ref: string, itemId: string, kind: DeliveryKind): string =>
  `${kind}:${ref}:${itemId}`;

export const LEDGER_LIMIT = 2000;

export interface Ledger {
  readonly get: (key: string) => LedgerRow | undefined;
  readonly put: (row: LedgerRow) => void;
  readonly remove: (key: string) => void;
  readonly rows: () => ReadonlyArray<LedgerRow>;
}

const readRows = (path: string): ReadonlyMap<string, LedgerRow> => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    const list =
      typeof parsed === "object" &&
      parsed !== null &&
      "rows" in parsed &&
      Array.isArray(parsed.rows)
        ? (parsed.rows as ReadonlyArray<LedgerRow>)
        : [];
    return new Map(
      list.filter((row) => typeof row?.key === "string").map((row) => [row.key, row] as const),
    );
  } catch {
    // A missing or damaged ledger reads as empty. The server state is the truth.
    return new Map();
  }
};

/** A ledger in `<state>/node/deliveries.json`. Every change is written before it returns. */
export const openLedger = (stateDir: string): Ledger => {
  const path = join(stateDir, "node", "deliveries.json");
  ensurePrivateDir(dirname(path));
  const map = new Map(readRows(path));
  const save = (): void => {
    const rows = [...map.values()].sort((left, right) => right.updatedAt - left.updatedAt);
    for (const old of rows.slice(LEDGER_LIMIT)) map.delete(old.key);
    atomicPrivateWrite(path, JSON.stringify({ rows: rows.slice(0, LEDGER_LIMIT) }));
  };
  return {
    get: (key) => map.get(key),
    put: (row) => {
      map.set(row.key, row);
      save();
    },
    remove: (key) => {
      if (map.delete(key)) save();
    },
    rows: () => [...map.values()],
  };
};
