#!/usr/bin/env node
import { homedir } from "node:os";
import { Effect } from "effect";
import type { Ctx } from "./base.ts";
import { run } from "./main.ts";
import { readSecretLine } from "./secret.ts";

const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
};

const ctx: Ctx = {
  env: process.env,
  home: homedir(),
  cwd: process.cwd(),
  out: (text) => void process.stdout.write(text),
  err: (text) => void process.stderr.write(text),
  stdin: readStdin,
  readSecretLine: (prompt) =>
    readSecretLine(
      process.stdin,
      prompt,
      (text) => void process.stderr.write(text),
      () => void process.kill(process.pid, "SIGINT"),
    ),
  warned: new Set(),
};

process.exitCode = await Effect.runPromise(run(ctx, process.argv.slice(2)));
