/**
 * The visual save machine.
 *
 * A viewer asks a sandboxed frame for pixels and saves them as a PNG, a JPEG or a PDF. The frame
 * is untrusted, so the machine is the gate:
 *
 *   idle -> capturing -> validating -> (buildingPdf) -> ready
 *                     \-> failed | cancelled
 *
 * - `capturing` holds a single-use nonce and a 90 second timeout. A reply with another nonce, or
 *   with a nonce that an earlier save already spent, fails the save.
 * - `validating` checks magic bytes, size and hidden markup, then re-encodes each picture through
 *   `OffscreenCanvas`, so only decoded pixels go on.
 * - `buildingPdf` lays the clean pictures out as a PDF 1.4 document.
 */
import { createEffectLogic, setupEffect } from "@xstate/effect";
import { Context, Effect, Layer, Result, Schema } from "effect";
import {
  reencodeCapture,
  validateCapture,
  type Capture,
  type CaptureError,
  type RasterHost,
} from "./capture.ts";
import type { ImageMime } from "./image.ts";
import { buildPdf } from "./pdf.ts";

export const SAVE_TIMEOUT_MS = 90_000;
export const MAX_PICS = 200;
export const MAX_PIC_BYTES = 100_000_000;
export const MAX_TOTAL_BYTES = 250_000_000;

export const SAVE_FORMATS = ["png", "jpeg", "pdf"] as const;
export type SaveFormat = (typeof SAVE_FORMATS)[number];

export const ARTIFACT_KINDS = ["doc", "design", "slides", "whiteboard", "sheet", "page"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** The service that re-encodes a validated picture. The browser build uses `OffscreenCanvas`. */
export class Rasterizer extends Context.Service<
  Rasterizer,
  {
    readonly reencode: (
      capture: Capture,
      target: ImageMime,
    ) => Effect.Effect<Capture, CaptureError>;
  }
>()("@pressbed/export-static/Rasterizer") {
  static readonly layerFrom = (host: RasterHost): Layer.Layer<Rasterizer> =>
    Layer.succeed(Rasterizer, {
      reencode: (capture, target) => reencodeCapture(host, capture, target),
    });
}

const Format = Schema.Literals(SAVE_FORMATS);
const Kind = Schema.Literals(ARTIFACT_KINDS);

/** What a finished save hands to the viewer. */
export interface SavedVisual {
  readonly mime: ImageMime | "application/pdf";
  readonly bytes: Uint8Array;
  readonly pages: number;
}

const Failure = Schema.Struct({ ok: Schema.Literal(false), reason: Schema.String });

interface ValidOutput {
  readonly ok: true;
  readonly captures: ReadonlyArray<Capture>;
}
type StepOutput = ValidOutput | typeof Failure.Type;

const refused = (reason: string): StepOutput => ({ ok: false, reason });

/** The format of the pictures that leave `validating`: a PDF is built from JPEG pages. */
const targetMime = (format: SaveFormat): ImageMime =>
  format === "png" ? "image/png" : "image/jpeg";

const validate = createEffectLogic({
  schemas: {
    input: Schema.Struct({ captures: Schema.Array(Schema.Unknown), format: Format }),
    output: Schema.Unknown,
  },
  effect: ({ input }) =>
    Effect.gen(function* () {
      const rasterizer = yield* Rasterizer;
      const clean: Array<Capture> = [];
      for (const raw of input.captures) {
        const checked = validateCapture(raw);
        if (Result.isFailure(checked)) return refused(checked.failure.reason);
        const again = yield* Effect.result(
          rasterizer.reencode(checked.success, targetMime(input.format)),
        );
        if (Result.isFailure(again)) return refused(again.failure.reason);
        clean.push(again.success);
      }
      const output: StepOutput = { ok: true, captures: clean };
      return output;
    }),
});

const assemble = createEffectLogic({
  schemas: {
    input: Schema.Struct({ captures: Schema.Array(Schema.Unknown) }),
    output: Schema.Unknown,
  },
  effect: ({ input }) =>
    Effect.sync(
      (): StepOutput | { readonly ok: true; readonly pdf: Uint8Array; readonly pages: number } => {
        const pages: Array<Capture> = [];
        for (const raw of input.captures) {
          const checked = validateCapture(raw);
          if (Result.isFailure(checked)) return refused(checked.failure.reason);
          pages.push(checked.success);
        }
        const built = buildPdf(pages.map(({ mime, bytes }) => ({ mime, bytes })));
        if (Result.isFailure(built)) return refused(built.failure.reason);
        return { ok: true, pdf: built.success, pages: pages.length };
      },
    ),
});

const sizeOf = (raw: unknown): number => {
  if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) return raw.byteLength;
  if (typeof raw === "object" && raw !== null) {
    const bytes: unknown = Reflect.get(raw, "bytes");
    if (bytes instanceof Uint8Array || bytes instanceof ArrayBuffer) return bytes.byteLength;
  }
  return 0;
};

/** Page limit for one save: only a slide deck saved as a PDF may carry many pictures. */
const pageLimit = (kind: ArtifactKind, format: SaveFormat): number =>
  kind === "slides" && format === "pdf" ? MAX_PICS : 1;

const Context_ = Schema.Struct({
  nonce: Schema.UndefinedOr(Schema.String),
  spent: Schema.Array(Schema.String),
  format: Format,
  kind: Kind,
  captures: Schema.Array(Schema.Unknown),
  output: Schema.UndefinedOr(Schema.Unknown),
  failure: Schema.UndefinedOr(Schema.String),
});

type SaveContext = typeof Context_.Type;

const initial = (): SaveContext => ({
  nonce: undefined,
  spent: [],
  format: "png",
  kind: "page",
  captures: [],
  output: undefined,
  failure: undefined,
});

/** Add the nonce of the capture in flight to `spent`, so a late or replayed message cannot reuse it. */
const burn = (context: SaveContext): ReadonlyArray<string> =>
  context.nonce === undefined || context.spent.includes(context.nonce)
    ? context.spent
    : [...context.spent, context.nonce];

const failWith = (context: SaveContext, failure: string) => ({
  target: "failed" as const,
  context: { ...context, spent: burn(context), nonce: undefined, captures: [], failure },
});

export const visualSaveMachine = setupEffect({
  schemas: {
    context: Context_,
    events: {
      SAVE: Schema.Struct({ nonce: Schema.String, format: Format, kind: Kind }),
      CAPTURED: Schema.Struct({ nonce: Schema.String, captures: Schema.Array(Schema.Unknown) }),
      CAPTURE_FAILED: Schema.Struct({ nonce: Schema.String, reason: Schema.String }),
      CANCEL: Schema.Struct({}),
      RESET: Schema.Struct({}),
    },
  },
  actors: { validate, assemble },
}).createMachine({
  id: "visualSave",
  context: initial(),
  initial: "idle",
  states: {
    idle: {
      on: {
        SAVE: ({ context, event }) =>
          event.nonce.length === 0 || context.spent.includes(event.nonce)
            ? undefined
            : {
                target: "capturing",
                context: {
                  ...context,
                  nonce: event.nonce,
                  format: event.format,
                  kind: event.kind,
                  captures: [],
                  output: undefined,
                  failure: undefined,
                },
              },
      },
    },
    capturing: {
      after: { [SAVE_TIMEOUT_MS]: ({ context }) => failWith(context, "timeout") },
      on: {
        CAPTURED: ({ context, event }) => {
          if (event.nonce !== context.nonce || context.spent.includes(event.nonce)) {
            return failWith(context, "nonce-mismatch");
          }
          const spent = [...context.spent, event.nonce];
          const burned = { ...context, spent };
          const count = event.captures.length;
          if (count === 0 || count > pageLimit(context.kind, context.format)) {
            return failWith(burned, "bad-capture-count");
          }
          const sizes = event.captures.map(sizeOf);
          if (
            sizes.some((size) => size > MAX_PIC_BYTES) ||
            sizes.reduce((sum, size) => sum + size, 0) > MAX_TOTAL_BYTES
          ) {
            return failWith(burned, "capture-too-large");
          }
          return {
            target: "validating",
            context: { ...burned, nonce: undefined, captures: event.captures },
          };
        },
        CAPTURE_FAILED: ({ context, event }) =>
          event.nonce === context.nonce
            ? failWith({ ...context, spent: [...context.spent, event.nonce] }, event.reason)
            : failWith(context, "nonce-mismatch"),
        CANCEL: ({ context }) => ({
          target: "cancelled",
          context: { ...context, spent: burn(context), nonce: undefined, captures: [] },
        }),
      },
    },
    validating: {
      invoke: {
        src: "validate",
        input: ({ context }) => ({ captures: context.captures, format: context.format }),
        onDone: ({ context, event }) => {
          const output = event.output as StepOutput;
          if (!output.ok || !("captures" in output)) {
            return failWith(context, output.ok ? "internal" : output.reason);
          }
          if (context.format === "pdf") {
            return { target: "buildingPdf", context: { ...context, captures: output.captures } };
          }
          const [first] = output.captures;
          if (first === undefined) return failWith(context, "internal");
          const saved: SavedVisual = { mime: first.mime, bytes: first.bytes, pages: 1 };
          return {
            target: "ready",
            context: { ...context, captures: [], output: saved },
          };
        },
        onError: ({ context }) => failWith(context, "internal"),
      },
      on: {
        CANCEL: ({ context }) => ({
          target: "cancelled",
          context: { ...context, captures: [] },
        }),
      },
    },
    buildingPdf: {
      invoke: {
        src: "assemble",
        input: ({ context }) => ({ captures: context.captures }),
        onDone: ({ context, event }) => {
          const output = event.output as
            | StepOutput
            | { readonly ok: true; readonly pdf: Uint8Array; readonly pages: number };
          if (!output.ok) return failWith(context, output.reason);
          if (!("pdf" in output)) return failWith(context, "internal");
          const saved: SavedVisual = {
            mime: "application/pdf",
            bytes: output.pdf,
            pages: output.pages,
          };
          return { target: "ready", context: { ...context, captures: [], output: saved } };
        },
        onError: ({ context }) => failWith(context, "internal"),
      },
      on: {
        CANCEL: ({ context }) => ({
          target: "cancelled",
          context: { ...context, captures: [] },
        }),
      },
    },
    ready: {
      on: {
        RESET: ({ context }) => ({ target: "idle", context: { ...context, output: undefined } }),
      },
    },
    failed: {
      on: {
        RESET: ({ context }) => ({ target: "idle", context: { ...context, failure: undefined } }),
      },
    },
    cancelled: { on: { RESET: () => ({ target: "idle" }) } },
  },
});
