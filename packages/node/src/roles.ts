/**
 * Draft roles as the server ranks them. The node cannot import the server's
 * table, so this mirror stays small and a test pins it to the wire names.
 */
export const ROLE_RANK: Readonly<Record<string, number>> = {
  viewer: 1,
  commenter: 2,
  interactor: 3,
  editor: 4,
  admin: 5,
  owner: 6,
};

/** Editors and owners trigger the agent unless the operator says otherwise. */
export const DEFAULT_TRIGGER_MIN_ROLE = 4;

/** No setting may let a role below `interactor` trigger the agent. */
export const FLOOR_TRIGGER_MIN_ROLE = 3;

export const roleRank = (role: string | null | undefined): number =>
  typeof role === "string" && Object.hasOwn(ROLE_RANK, role) ? (ROLE_RANK[role] ?? 0) : 0;

/**
 * Read `PRESSBED_NODE_TRIGGER_MIN_ROLE`: a rank from 3 to 6 or a role name.
 * An unset value gives the default. A value that does not parse, or one below
 * the floor, is an error: a silent fallback would widen who can trigger the
 * agent.
 */
export const parseTriggerMinRole = (
  raw: string | undefined,
):
  | { readonly ok: true; readonly rank: number }
  | { readonly ok: false; readonly reason: string } => {
  if (raw === undefined || raw.trim() === "") {
    return { ok: true, rank: DEFAULT_TRIGGER_MIN_ROLE };
  }
  const text = raw.trim().toLowerCase();
  const rank = /^[0-9]+$/u.test(text) ? Number(text) : roleRank(text);
  const top = Math.max(...Object.values(ROLE_RANK));
  if (!Number.isInteger(rank) || rank < FLOOR_TRIGGER_MIN_ROLE || rank > top) {
    return {
      ok: false,
      reason: `trigger min role must be a role name or a rank from ${FLOOR_TRIGGER_MIN_ROLE} to ${top}`,
    };
  }
  return { ok: true, rank };
};
