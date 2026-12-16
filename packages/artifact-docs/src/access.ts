/** Shared checks: find an artifact the caller can see and test one role against it. */
import { Effect } from "effect";

import { InvalidInput } from "@pressbed/capability";

import { ArtifactForbidden, ArtifactNotFound } from "./errors.ts";
import { ArtifactHost } from "./ports.ts";
import type { Access } from "./ports.ts";

export type Role = "view" | "comment" | "interact" | "edit" | "owner";

export const can = (access: Access, role: Role): boolean => access[role];

const NOT_FOUND = "Artifact not found.";

/** An artifact the caller may view. An unseen artifact and a missing one look the same. */
export const requireView = Effect.fn("artifact.requireView")(function* requireView(ref: string) {
  const host = yield* ArtifactHost;
  const found = yield* host.access(ref);
  if (found === undefined || !found.view) {
    return yield* new ArtifactNotFound({ message: NOT_FOUND });
  }
  return found;
});

export const requireRole = Effect.fn("artifact.requireRole")(function* requireRole(
  ref: string,
  role: Role,
) {
  const found = yield* requireView(ref);
  if (!can(found, role)) {
    return yield* new ArtifactForbidden({ message: `This needs the ${role} role.` });
  }
  return found;
});

export const invalid = (message: string): InvalidInput => new InvalidInput({ message });

export const utf8Size = (text: string): number => new TextEncoder().encode(text).byteLength;
