#!/usr/bin/env node
/* oxlint-disable executor/no-try-catch-or-throw, executor/no-promise-catch, executor/no-error-constructor -- a Playwright adapter boundary: the driver rejects with untyped errors and WebKit must close on every path */
/**
 * The WebKit overflow check of the chrome hill-climb. Chromium never reproduces what iPhone
 * Safari does with the dashboard toolbar: the intrinsic width of `<input type="search">` and a
 * flex child with no `min-width: 0` push the page wider than the screen. This script loads the
 * dashboard in Playwright WebKit with an iPhone descriptor at 430x932 and 390x844 and asserts
 * `document.documentElement.scrollWidth <= clientWidth`.
 *
 *   node packages/evals-ui/src/chrome-climb/webkit-overflow.ts [--candidate-dir <dir>]
 *
 * It prints one JSON line on stdout and exits 1 on any overflow, or when WebKit cannot run.
 * The dev evaluator imports `measureWebkit` and counts an overflow as a hard defect.
 */
/* oxlint-disable executor/no-unknown-error-message -- error-report boundary of the command line */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { devices, webkit } from "playwright-core";
import { describe } from "../files.ts";
import { startChromeServer } from "./server.ts";
import type { SessionCookie } from "../seed.ts";

export class WebkitOverflowError extends Schema.TaggedError<WebkitOverflowError>()(
  "WebkitOverflowError",
  { message: Schema.String },
) {}

/** The two iPhone widths of the report: 430 is a Pro Max, 390 a standard iPhone. */
const IPHONES = [
  { width: 430, height: 932, device: "iPhone 15 Pro Max" },
  { width: 390, height: 844, device: "iPhone 14" },
] as const;

export interface WebkitTarget {
  readonly baseUrl: string;
  /** The sessions to load, by surface. The dashboard and the library give the realistic data. */
  readonly sessions: Readonly<Record<string, SessionCookie>>;
}

export interface WebkitCell {
  readonly surface: string;
  readonly width: number;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  /** The page width beyond the screen, in px. Zero or less means no overflow. */
  readonly overflowPx: number;
}

export interface WebkitResult {
  readonly cells: ReadonlyArray<WebkitCell>;
  /** The largest overflow in px per iPhone width. */
  readonly overflowByWidth: Readonly<Record<string, number>>;
  readonly maxOverflowPx: number;
}

export const measureWebkit = async (target: WebkitTarget): Promise<WebkitResult> => {
  const browser = await webkit.launch({ headless: true });
  try {
    const cells: Array<WebkitCell> = [];
    for (const phone of IPHONES) {
      const descriptor = devices[phone.device];
      if (descriptor === undefined) {
        throw new Error(`Playwright has no ${phone.device} descriptor.`);
      }
      for (const [surface, session] of Object.entries(target.sessions)) {
        const context = await browser.newContext({
          ...descriptor,
          viewport: { width: phone.width, height: phone.height },
          screen: { width: phone.width, height: phone.height },
          colorScheme: "light",
          reducedMotion: "reduce",
        });
        try {
          await context.addCookies([
            { name: session.name, value: session.value, url: target.baseUrl },
          ]);
          const page = await context.newPage();
          await page.goto(`${target.baseUrl}/dashboard`, {
            waitUntil: "networkidle",
            timeout: 30_000,
          });
          await page.waitForSelector("html.js-ready", { timeout: 5_000 }).catch(() => undefined);
          await page.waitForTimeout(250);
          const sizes = await page.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth,
            // A mobile engine may widen the layout viewport instead of scrolling.
            innerWidth: window.innerWidth,
            visualWidth: window.visualViewport?.width ?? window.innerWidth,
          }));
          cells.push({
            surface,
            width: phone.width,
            scrollWidth: sizes.scrollWidth,
            clientWidth: sizes.clientWidth,
            overflowPx: Math.max(
              sizes.scrollWidth - sizes.clientWidth,
              sizes.innerWidth - phone.width,
              sizes.visualWidth - phone.width,
            ),
          });
        } finally {
          await context.close();
        }
      }
    }
    const overflowByWidth: Record<string, number> = {};
    for (const cell of cells) {
      overflowByWidth[String(cell.width)] = Math.max(
        overflowByWidth[String(cell.width)] ?? 0,
        cell.overflowPx,
      );
    }
    return {
      cells,
      overflowByWidth,
      maxOverflowPx: Math.max(0, ...cells.map((cell) => cell.overflowPx)),
    };
  } finally {
    await browser.close();
  }
};

const candidateDirOf = (argv: ReadonlyArray<string>): string | undefined => {
  const at = argv.indexOf("--candidate-dir");
  return at >= 0 ? argv[at + 1] : undefined;
};

export const program = (argv: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const writeOut = process.stdout.write.bind(process.stdout);
      // The seed server announces itself on stdout; keep the JSON line alone there.
      process.stdout.write = ((chunk: string | Uint8Array) =>
        process.stderr.write(chunk)) as typeof process.stdout.write;
      const server = yield* startChromeServer({
        candidateDir: candidateDirOf(argv),
        reader: false,
      }).pipe(Effect.mapError((error) => new WebkitOverflowError({ message: error.message })));
      const result = yield* Effect.tryPromise({
        try: () =>
          measureWebkit({
            baseUrl: server.baseUrl,
            sessions: { dashboard: server.ownerCookie, library: server.libraryCookie },
          }),
        catch: (cause) => new WebkitOverflowError({ message: describe(cause) }),
      });
      process.stdout.write = writeOut;
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (result.maxOverflowPx > 0) {
        process.exitCode = 1;
      }
    }),
  );

if (import.meta.main) {
  NodeRuntime.runMain(
    program(process.argv.slice(2)).pipe(
      Effect.catch((error: WebkitOverflowError) =>
        Effect.sync(() => {
          process.stderr.write(`${describe(error)}\n`);
          process.exitCode = 1;
        }),
      ),
      Effect.provide(NodeServices.layer),
    ),
    { disableErrorReporting: true },
  );
}
