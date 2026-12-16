/** Agent machines: one row per account and host, kept fresh by a heartbeat. */
import { Effect } from "effect";

import type { SqlPort } from "./log.ts";

/** A machine counts as online for this long after its last heartbeat. */
export const MACHINE_FRESH_MS = 90_000;
export const MAX_HEARTBEAT_BYTES = 4096;

/** A host is one plain name: no path, no space, no colon. */
export const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export interface MachineView {
  readonly host: string;
  /** ISO 8601 time of the last heartbeat. */
  readonly seen: string;
}

/** The row key. A host holds no `:`, so account and host never collide. */
export const machineKey = (account: string, host: string): string => `${account}:${host}`;

export const recordHeartbeat = <E>(db: SqlPort<E>, account: string, host: string, nowMs: number) =>
  Effect.gen(function* heartbeat() {
    const stamp = new Date(nowMs).toISOString();
    yield* db.run(
      `INSERT INTO agent_machines (machine_id, account_id, name, caps_json, last_seen_at, created_at)
       VALUES (?, ?, ?, '{}', ?, ?)
       ON CONFLICT (machine_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
      [machineKey(account, host), account, host, nowMs, stamp],
    );
    return { host, seen: stamp } satisfies MachineView;
  });

/** The caller's own machines seen within 90 seconds, by host. */
export const listMachines = <E>(db: SqlPort<E>, account: string, nowMs: number) =>
  Effect.map(
    db.all<{ readonly name: string; readonly last_seen_at: number }>(
      `SELECT name, last_seen_at FROM agent_machines
       WHERE account_id = ? AND last_seen_at >= ? ORDER BY name`,
      [account, nowMs - MACHINE_FRESH_MS],
    ),
    (rows): ReadonlyArray<MachineView> =>
      rows
        .map((row) => ({
          host: row.name,
          seen: new Date(Number(row.last_seen_at)).toISOString(),
        }))
        .sort((left, right) => (left.host < right.host ? -1 : left.host > right.host ? 1 : 0)),
  );
