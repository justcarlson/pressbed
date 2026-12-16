/**
 * An in-memory shell for the board: the `db` and `user` capabilities the page gets from
 * `window.pressbed.use`, with the revision rules of the real database. A test can hold writes
 * open, serve an older list, or write as another person.
 */
export interface Row {
  readonly path: string;
  readonly rev: number;
  readonly data: object;
}

export interface LogEntry {
  readonly op: "set" | "update" | "delete" | "get" | "list";
  readonly path: string;
  readonly ifMatch?: number;
  readonly data?: unknown;
}

// oxlint-disable-next-line executor/no-promise-reject, executor/no-error-constructor -- the shell rejects with a bare Error
const refuse = (message: string): Promise<never> => Promise.reject(new Error(message));

const idOf = (path: string): string => path.replace(/^shapes\//u, "");

export const makeFakeBoard = (seed: Readonly<Record<string, object>>, canEdit = true) => {
  const docs = new Map<string, { rev: number; data: object }>(
    Object.entries(seed).map(([id, data]) => [id, { rev: 1, data }]),
  );
  const log: Array<LogEntry> = [];
  const state: { gate: Promise<void>; older: ReadonlyArray<Row> | undefined } = {
    gate: Promise.resolve(),
    older: undefined,
  };

  const rows = (): ReadonlyArray<Row> =>
    [...docs].map(([id, doc]) => ({ path: `shapes/${id}`, rev: doc.rev, data: doc.data }));

  const guard = (path: string, ifMatch: unknown): Promise<number> => {
    const current = docs.get(idOf(path))?.rev ?? 0;
    const wanted = Reflect.get(Object(ifMatch), "ifMatch");
    return wanted === current
      ? Promise.resolve(current)
      : refuse(`The document is at revision ${current}, not ${String(wanted)}.`);
  };

  const db = {
    list: async (_prefix: string): Promise<ReadonlyArray<Row>> => {
      log.push({ op: "list", path: "shapes/" });
      return state.older ?? rows();
    },
    get: async (path: string): Promise<Row | null> => {
      log.push({ op: "get", path });
      const doc = docs.get(idOf(path));
      return doc === undefined ? null : { path, rev: doc.rev, data: doc.data };
    },
    set: async (path: string, data: object, options: unknown): Promise<{ rev: number }> => {
      await state.gate;
      log.push({ op: "set", path, ifMatch: Reflect.get(Object(options), "ifMatch"), data });
      const current = await guard(path, options);
      docs.set(idOf(path), { rev: current + 1, data });
      return { rev: current + 1 };
    },
    update: async (path: string, patch: object, options: unknown): Promise<{ rev: number }> => {
      await state.gate;
      log.push({
        op: "update",
        path,
        ifMatch: Reflect.get(Object(options), "ifMatch"),
        data: patch,
      });
      const current = await guard(path, options);
      const doc = docs.get(idOf(path));
      if (doc === undefined) {
        return refuse("The document does not exist.");
      }
      docs.set(idOf(path), { rev: current + 1, data: { ...doc.data, ...patch } });
      return { rev: current + 1 };
    },
    delete: async (path: string, options: unknown): Promise<{ rev: number }> => {
      await state.gate;
      log.push({ op: "delete", path, ifMatch: Reflect.get(Object(options), "ifMatch") });
      const current = await guard(path, options);
      if (!docs.has(idOf(path))) {
        return refuse("The document does not exist.");
      }
      docs.delete(idOf(path));
      return { rev: current + 1 };
    },
  };
  const user = { me: async (): Promise<{ canEdit: boolean }> => ({ canEdit }) };

  return {
    db,
    user,
    log,
    /** Hold every write until `release` runs. */
    hold: (): (() => void) => {
      let release = (): void => undefined;
      state.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
    /** Serve this list, older than the documents, until `fresh`. */
    serveOlder: (list: ReadonlyArray<Row>): void => {
      state.older = list;
    },
    fresh: (): void => {
      state.older = undefined;
    },
    /** Another person's write. */
    remote: (id: string, data: object): void => {
      const doc = docs.get(id);
      docs.set(id, { rev: (doc?.rev ?? 0) + 1, data: { ...doc?.data, ...data } });
    },
    erase: (id: string): void => {
      docs.delete(id);
    },
    snapshot: (): ReadonlyArray<Row> => rows(),
    doc: (id: string): { rev: number; data: object } | undefined => docs.get(id),
  };
};
