/* oxlint-disable executor/no-error-constructor,executor/no-try-catch-or-throw -- filesystem boundary: it writes and removes token files and refuses unsafe paths */
/**
 * The token file of one agent thread: `<state>/turns/<sha256(threadId)>.token`, mode 0600 in a 0700
 * folder. The file holds the short-lived turn token and nothing else. The `pressbed` command
 * reads it; the prompt never names its content.
 */
import { TURN_THREAD_RE } from "@pressbed/core/schemas";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { TokenFile } from "./delivery.ts";

const isMissing = (thrown: unknown): boolean =>
  typeof thrown === "object" &&
  thrown !== null &&
  "code" in thrown &&
  (thrown.code === "ENOENT" || thrown.code === "ENOTDIR");

export const turnsDir = (stateDir: string): string => join(stateDir, "turns");

/**
 * The path the CLI reads: `<state>/turns/<sha256 of the thread id>.token`. The name is a hash, so no
 * thread id can climb out of the folder. An id that cannot be a thread id is still refused.
 */
export const turnTokenFile = (stateDir: string, threadId: string): string => {
  if (!TURN_THREAD_RE.test(threadId)) throw new Error("thread id is not usable as a thread id");
  return join(turnsDir(stateDir), `${createHash("sha256").update(threadId).digest("hex")}.token`);
};

/** Make a private folder. A symlink or a folder of another mode is not trusted. */
export const ensurePrivateDir = (path: string): void => {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("state folder is not a folder");
  if ((info.mode & 0o077) !== 0) chmodSync(path, 0o700);
};

/** Write a private file whole: a temporary file in the same folder, then a rename. */
export const atomicPrivateWrite = (path: string, text: string): void => {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } catch (thrown) {
    closeSync(fd);
    unlinkSync(temp);
    throw thrown;
  }
  closeSync(fd);
  try {
    renameSync(temp, path);
  } catch (thrown) {
    unlinkSync(temp);
    throw thrown;
  }
};

/** What is on disk for this thread: nothing, a private file, or anything else. */
export const inspectTokenFile = (stateDir: string, threadId: string): TokenFile => {
  try {
    const info = lstatSync(turnTokenFile(stateDir, threadId));
    return info.isFile() && !info.isSymbolicLink() && (info.mode & 0o777) === 0o600
      ? "0600"
      : "loose";
  } catch (thrown) {
    return isMissing(thrown) ? "absent" : "loose";
  }
};

/** Write the token. The result says what mode the file really has. */
export const writeTokenFile = (stateDir: string, threadId: string, token: string): TokenFile => {
  ensurePrivateDir(turnsDir(stateDir));
  atomicPrivateWrite(turnTokenFile(stateDir, threadId), `${token}\n`);
  return inspectTokenFile(stateDir, threadId);
};

/** Remove the file. A missing file is already clean. */
export const deleteTokenFile = (stateDir: string, threadId: string): void => {
  try {
    unlinkSync(turnTokenFile(stateDir, threadId));
  } catch (thrown) {
    if (!isMissing(thrown)) throw thrown;
  }
};
