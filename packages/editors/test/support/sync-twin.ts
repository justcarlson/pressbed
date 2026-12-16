/**
 * A line-by-line twin of `ArtifactEditorSync.tla`. Documents are sets of tokens, kept as sorted
 * strings. The twin has two switches that undo the two guards the spec exists to protect, so a
 * test can plant each flaw and see the invariants catch it.
 */
export interface TwinParams {
  readonly tokens: ReadonlyArray<string>;
  readonly maxUndo: number;
  readonly maxVersion: number;
  /** `ReDebounceOnLocalDiff`: go back to `debouncing` when `local /= sent`. */
  readonly reDebounceOnLocalDiff: boolean;
  /** `remVer > newBase`. `false` plants the `>=` flaw. */
  readonly strictNewer: boolean;
}

export type Phase = "idle" | "debouncing" | "saving" | "conflict";

export interface TwinState {
  readonly phase: Phase;
  readonly local: string;
  readonly sent: string;
  readonly server: string;
  readonly undo: ReadonlyArray<string>;
  readonly redo: ReadonlyArray<string>;
  readonly base: number;
  readonly remVer: number;
  readonly remBody: string;
  readonly undoWipedByEcho: boolean;
}

export type TwinAction =
  | { readonly kind: "edit"; readonly token: string }
  | { readonly kind: "startSave" }
  | { readonly kind: "saveComplete" }
  | { readonly kind: "saveStale" }
  | { readonly kind: "resolveConflict" }
  | { readonly kind: "undo" }
  | { readonly kind: "redo" }
  | { readonly kind: "remoteCollabIdle"; readonly token: string }
  | { readonly kind: "ownSaveEchoPending" };

export const CORRECT: TwinParams = {
  tokens: ["a", "b"],
  maxUndo: 2,
  maxVersion: 2,
  reDebounceOnLocalDiff: true,
  strictNewer: true,
};

export const initialTwin: TwinState = {
  phase: "idle",
  local: "",
  sent: "",
  server: "",
  undo: [],
  redo: [],
  base: 0,
  remVer: 0,
  remBody: "",
  undoWipedByEcho: false,
};

export const tokenSet = (doc: string): string => [...new Set(doc)].sort().join("");

const add = (set: string, token: string): string => tokenSet(set + token);
const remove = (set: string, token: string): string => set.replaceAll(token, "");
const nextVersion = (params: TwinParams, version: number): number =>
  version < params.maxVersion ? version + 1 : version;

/** Every action the spec enables in `state`. */
export const enabled = (params: TwinParams, state: TwinState): ReadonlyArray<TwinAction> => {
  const actions: Array<TwinAction> = [];
  for (const token of params.tokens) {
    if (!state.local.includes(token) && state.undo.length < params.maxUndo) {
      actions.push({ kind: "edit", token });
    }
    if (
      state.phase === "idle" &&
      state.base < params.maxVersion &&
      !state.local.includes(token) &&
      !state.undo.includes(token) &&
      !state.redo.includes(token)
    ) {
      actions.push({ kind: "remoteCollabIdle", token });
    }
  }
  if (state.phase === "debouncing") {
    actions.push({ kind: "startSave" });
  }
  if (state.phase === "saving") {
    actions.push({ kind: "saveComplete" }, { kind: "saveStale" });
    if (state.remVer === 0) {
      actions.push({ kind: "ownSaveEchoPending" });
    }
  }
  if (state.phase === "conflict") {
    actions.push({ kind: "resolveConflict" });
  }
  if (state.undo.length > 0) {
    actions.push({ kind: "undo" });
  }
  if (state.redo.length > 0 && state.undo.length < params.maxUndo) {
    actions.push({ kind: "redo" });
  }
  return actions;
};

const editedPhase = (phase: Phase): Phase => (phase === "idle" ? "debouncing" : phase);

export const step = (params: TwinParams, state: TwinState, action: TwinAction): TwinState => {
  if (action.kind === "edit") {
    return {
      ...state,
      local: add(state.local, action.token),
      undo: [...state.undo, action.token],
      redo: [],
      phase: editedPhase(state.phase),
    };
  }
  if (action.kind === "startSave") {
    return { ...state, sent: state.local, phase: "saving" };
  }
  if (action.kind === "saveComplete") {
    const newBase = nextVersion(params, state.base);
    const newer = params.strictNewer ? state.remVer > newBase : state.remVer >= newBase;
    if (newer) {
      return {
        ...state,
        base: newBase,
        server: state.remBody,
        local: state.remBody,
        sent: state.remBody,
        undo: [],
        redo: [],
        phase: "idle",
        remVer: 0,
        remBody: "",
        undoWipedByEcho:
          state.undoWipedByEcho || (state.remVer === newBase && state.remBody === state.sent),
      };
    }
    return {
      ...state,
      base: newBase,
      server: state.sent,
      phase: params.reDebounceOnLocalDiff && state.local !== state.sent ? "debouncing" : "idle",
      remVer: 0,
      remBody: "",
    };
  }
  if (action.kind === "saveStale") {
    return { ...state, phase: "conflict" };
  }
  if (action.kind === "resolveConflict") {
    // One refinement of the spec: the machine drops the stashed echo here, because the save that
    // the echo belonged to was the one the server refused.
    return {
      ...state,
      base: nextVersion(params, state.base),
      sent: state.local,
      phase: "saving",
      remVer: 0,
      remBody: "",
    };
  }
  if (action.kind === "undo") {
    const token = state.undo.at(-1) ?? "";
    return {
      ...state,
      local: remove(state.local, token),
      undo: state.undo.slice(0, -1),
      redo: [...state.redo, token],
      phase: editedPhase(state.phase),
    };
  }
  if (action.kind === "redo") {
    const token = state.redo.at(-1) ?? "";
    return {
      ...state,
      local: add(state.local, token),
      redo: state.redo.slice(0, -1),
      undo: [...state.undo, token],
      phase: editedPhase(state.phase),
    };
  }
  if (action.kind === "remoteCollabIdle") {
    const merged = add(state.local, action.token);
    return { ...state, local: merged, sent: merged, server: merged, base: state.base + 1 };
  }
  return { ...state, remVer: nextVersion(params, state.base), remBody: state.sent };
};

export const serializeTwin = (state: TwinState): string => JSON.stringify(state);

/** The three invariants the spec checks, as names of the ones `state` breaks. */
export const violations = (state: TwinState): ReadonlyArray<string> => [
  ...(state.phase === "idle" &&
  !(state.local === state.sent && state.local === state.server && state.remVer === 0)
    ? ["NoLostInFlightEdit"]
    : []),
  ...(state.undoWipedByEcho ? ["NoUndoWipeOnOwnSaveEcho"] : []),
];

export interface Exploration {
  readonly states: number;
  readonly violated: ReadonlyArray<string>;
}

/** Breadth-first search over every state the twin can reach. */
export const explore = (params: TwinParams): Exploration => {
  const seen = new Set<string>([serializeTwin(initialTwin)]);
  const queue: Array<TwinState> = [initialTwin];
  const violated = new Set<string>();
  for (let index = 0; index < queue.length; index += 1) {
    const state = queue[index];
    if (state === undefined) {
      continue;
    }
    for (const name of violations(state)) {
      violated.add(name);
    }
    for (const action of enabled(params, state)) {
      const next = step(params, state, action);
      const key = serializeTwin(next);
      if (!seen.has(key)) {
        seen.add(key);
        queue.push(next);
      }
    }
  }
  return { states: seen.size, violated: [...violated].sort() };
};
