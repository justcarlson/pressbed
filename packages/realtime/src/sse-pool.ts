/**
 * The pool of open event streams. It is separate from the request handler slots and from streamed
 * downloads: a stream lives for up to an hour, so it must not eat a request's slot.
 */

export const SSE_GLOBAL_LIMIT = 256;
export const SSE_PER_PRINCIPAL_LIMIT = 8;

export interface SsePool {
  /** A release function, or `undefined` when either cap is full. Release is idempotent. */
  readonly acquire: (principal: string) => (() => void) | undefined;
  readonly open: () => number;
}

export const makeSsePool = (
  global: number = SSE_GLOBAL_LIMIT,
  perPrincipal: number = SSE_PER_PRINCIPAL_LIMIT,
): SsePool => {
  const held = new Map<string, number>();
  let total = 0;
  return {
    acquire: (principal) => {
      const own = held.get(principal) ?? 0;
      if (total >= global || own >= perPrincipal) {
        return undefined;
      }
      held.set(principal, own + 1);
      total += 1;
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        total -= 1;
        const left = (held.get(principal) ?? 1) - 1;
        if (left <= 0) {
          held.delete(principal);
        } else {
          held.set(principal, left);
        }
      };
    },
    open: () => total,
  };
};
