/**
 * The `pressbed-ui` command line: bundle a page, check a page, browse the catalog, solve tokens.
 *
 * It works offline. A bad argument exits 2. A failed check exits 1.
 */
import { Effect, FileSystem, Option, Schema, Stdio, Stream } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import { TARGETS, UI_VERSION, bundle, isHue } from "./bundler.ts";
import * as S from "./color/solve.ts";
import * as T from "./color/tokens.ts";
import * as V from "./color/validate.ts";
import { getCloseMatches } from "./difflib.ts";
import { dumps } from "./pyjson.ts";
import { CATEGORIES, catalog, getItem, knownSlots } from "./registry.ts";
import { starterHtml } from "./starter.ts";
import { PROG, verifyHtml } from "./verify.ts";

/** A bad argument. The command exits 2. */
export class UsageError extends Schema.TaggedError<UsageError>()("UsageError", {
  message: Schema.String,
}) {}

/** A check found problems. The report is already printed. The command exits 1. */
export class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", {}) {}

// Output

const emit = (channel: "stdout" | "stderr", text: string) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio;
    yield* Stream.make(text).pipe(Stream.run(stdio[channel]({ endOnDone: false })));
  });

const out = (text: string) => emit("stdout", text);
const line = (text: string = "") => emit("stdout", `${text}\n`);
const warn = (text: string) => emit("stderr", `${text}\n`);
const printJson = (value: unknown) => emit("stdout", `${dumps(value, { indent: 2 })}\n`);

// Files and stdin

const readInput = Effect.fn("readInput")(function* (path: string) {
  if (path === "-") {
    const stdio = yield* Stdio.Stdio;
    return yield* stdio.stdin.pipe(
      Stream.decodeText(),
      Stream.mkString,
      Effect.mapError(
        (fault) => new UsageError({ message: `cannot read stdin: ${fault.message}` }),
      ),
    );
  }
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .readFileString(path)
    .pipe(
      Effect.mapError(
        (fault) => new UsageError({ message: `cannot read ${path}: ${fault.message}` }),
      ),
    );
});

const writeOutput = Effect.fn("writeOutput")(function* (path: string, text: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .writeFileString(path, text)
    .pipe(
      Effect.mapError(
        (fault) => new UsageError({ message: `cannot write ${path}: ${fault.message}` }),
      ),
    );
});

const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");

// bundle

const bundleCommand = Command.make(
  "bundle",
  {
    input: Argument.String("input").pipe(Argument.withDescription("HTML file, or - for stdin")),
    output: Flag.String("output").pipe(
      Flag.withAlias("o"),
      Flag.withDescription("Output file (default: stdout)"),
      Flag.optional,
    ),
    inPlace: Flag.Boolean("in-place").pipe(
      Flag.withDescription("Replace the input file"),
      Flag.withDefault(false),
    ),
    target: Flag.Literals("target", TARGETS).pipe(Flag.withDefault("standalone")),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Print metadata and byte counts as JSON"),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("bundle")(function* ({ input, output, inPlace, target, json }) {
    if (inPlace && Option.isSome(output))
      return yield* new UsageError({ message: "give -o or --in-place, not both" });
    if (inPlace && input === "-")
      return yield* new UsageError({ message: "--in-place needs a file, not stdin" });
    const source = yield* readInput(input);
    const [html, meta] = bundle(source, target);
    const path = inPlace ? Option.some(input) : Option.filter(output, (p) => p !== "-");
    if (Option.isSome(path)) yield* writeOutput(path.value, html);
    const report = {
      ...meta,
      input,
      output: Option.getOrElse(path, () => "-"),
      inputBytes: byteLength(source),
      outputBytes: byteLength(html),
    };
    if (json) {
      yield* printJson(Option.isSome(path) ? report : { ...report, html });
    } else if (Option.isSome(path)) {
      yield* line(
        `Wrote ${path.value}: ${report.outputBytes} bytes, ${meta.uiCssBytes} of them Pressbed UI CSS.`,
      );
    } else {
      yield* out(html);
    }
    for (const message of meta.warnings) yield* warn(`warning: ${message}`);
  }),
).pipe(Command.withDescription("Stamp the Pressbed UI style block into a page"));

// check and verify

const checkOptions = {
  file: Argument.String("file").pipe(Argument.withDescription("HTML file, or - for stdin")),
  strict: Flag.Boolean("strict").pipe(
    Flag.withDescription("Fail on warnings too"),
    Flag.withDefault(false),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the report as JSON"),
    Flag.withDefault(false),
  ),
};

const checkPage = Effect.fn("check")(function* ({
  file,
  strict,
  json,
}: {
  readonly file: string;
  readonly strict: boolean;
  readonly json: boolean;
}) {
  const report = verifyHtml(yield* readInput(file));
  const failed = report.errors.length > 0 || (strict && report.warnings.length > 0);
  if (json) {
    yield* printJson({ ...report, ok: !failed, file });
  } else {
    for (const [kind, items] of [
      ["error", report.errors],
      ["warning", report.warnings],
    ] as const) {
      for (const item of items) {
        const where = item.line === undefined ? `${file}: ` : `${file}:${item.line}: `;
        const fix = item.fix === undefined ? "" : ` Fix: ${item.fix}`;
        yield* line(`${where}${kind} ${item.code}: ${item.message}${fix}`);
      }
    }
    yield* line(
      `${file}: ${report.errors.length} errors, ${report.warnings.length} warnings, ${report.slotCount} slots.`,
    );
  }
  if (failed) return yield* new CheckFailed();
});

const CHECK_HELP = "Check a page offline: lint, slots, no script, no form";
const checkCommand = Command.make("check", checkOptions, checkPage).pipe(
  Command.withDescription(CHECK_HELP),
);
/** `verify` is the documented name (the skill and the Python command use it). */
const verifyCommand = Command.make("verify", checkOptions, checkPage).pipe(
  Command.withDescription(CHECK_HELP),
);

// catalog

const unknownMessage = (kind: string, value: string, choices: Iterable<string>): string => {
  const hint = Option.match(
    Option.fromNullishOr(getCloseMatches(value, [...choices].sort(), 1)[0]),
    {
      onNone: () => "",
      onSome: (close) => ` Did you mean "${close}"?`,
    },
  );
  return `unknown ${kind} "${value}".${hint} Run "${PROG} catalog --json" for the list.`;
};

const catalogCommand = Command.make(
  "catalog",
  {
    category: Flag.Literals("category", CATEGORIES).pipe(
      Flag.withDescription("Only list this category"),
      Flag.optional,
    ),
    slot: Flag.String("slot").pipe(
      Flag.withDescription("Show one slot with copyable markup"),
      Flag.optional,
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Print the catalog as JSON"),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("catalog")(function* ({ category, slot, json }) {
    if (Option.isSome(slot)) {
      const found = getItem(slot.value);
      if (Option.isNone(found)) {
        const message = unknownMessage("slot", slot.value, knownSlots()).replace(
          ` Run "${PROG} catalog --json" for the list.`,
          "",
        );
        return yield* new UsageError({ message });
      }
      const item = found.value;
      if (json) return yield* printJson(item);
      yield* line(`${item.slot}  (${item.category}, chunk ${item.chunk})`);
      yield* line(item.summary);
      for (const [label, values] of [
        ["Variants", item.variants],
        ["Subslots", item.subslots],
        ["Sizes", item.sizes ?? []],
      ] as const) {
        if (values.length > 0) yield* line(`${label}: ${values.join(", ")}`);
      }
      yield* line();
      return yield* line(item.markup);
    }
    const doc = catalog();
    const items = doc.items.filter((i) =>
      Option.match(category, { onNone: () => true, onSome: (c) => i.category === c }),
    );
    if (json) return yield* printJson({ version: doc.version, count: items.length, items });
    const width = items.reduce((w, i) => Math.max(w, i.slot.length), 4);
    for (const name of CATEGORIES) {
      const group = items.filter((i) => i.category === name);
      if (group.length === 0) continue;
      yield* line(`${name} (${group.length})`);
      for (const item of group) yield* line(`  ${item.slot.padEnd(width)}  ${item.summary}`);
    }
    yield* line(`\nRun "${PROG} catalog --slot SLOT" for markup.`);
  }),
).pipe(Command.withDescription("Browse the catalog slots"));

// tokens

interface Context {
  readonly kind: T.Kind;
  readonly ident: string;
  readonly pinned: S.Mode | undefined;
}

const resolveContext = Effect.fn("resolveContext")(function* (
  theme: Option.Option<string>,
  surface: Option.Option<string>,
): Effect.fn.Return<Context, UsageError> {
  if (Option.isSome(theme) && Option.isSome(surface)) {
    return yield* new UsageError({ message: "give --theme or --surface, not both" });
  }
  if (Option.isSome(surface)) {
    if (!Object.hasOwn(T.surfaces(), surface.value)) {
      return yield* new UsageError({
        message: unknownMessage("surface", surface.value, Object.keys(T.surfaces())),
      });
    }
    return { kind: "surface", ident: surface.value, pinned: undefined };
  }
  const name = Option.getOrElse(theme, () => T.DEFAULT_THEME);
  const resolved = T.resolveTheme(name);
  if (Option.isNone(resolved)) {
    const choices = [...T.presets().keys(), ...Object.keys(T.THEME_ALIASES)];
    return yield* new UsageError({ message: unknownMessage("theme", name, choices) });
  }
  return { kind: "theme", ident: resolved.value[0], pinned: resolved.value[1] };
});

/** A hex color or a hue from 0 to 360. */
const resolveSeed = Effect.fn("resolveSeed")(function* (
  value: string,
): Effect.fn.Return<S.Seed, UsageError> {
  if (isHue(value)) return Number(value);
  if (S.isHex(value)) return S.normalizeHex(value);
  return yield* new UsageError({
    message: `seed must be a hex color or a hue (#2563eb, or 0 to 360): '${value}'`,
  });
});

const resolveAccent = Effect.fn("resolveAccent")(function* (
  accent: Option.Option<string>,
  seed: Option.Option<string>,
): Effect.fn.Return<Option.Option<S.Seed>, UsageError> {
  if (Option.isSome(accent) && Option.isSome(seed)) {
    return yield* new UsageError({ message: "give --accent or --seed, not both" });
  }
  if (Option.isSome(seed)) return Option.some(yield* resolveSeed(seed.value));
  if (Option.isSome(accent)) {
    if (!Object.hasOwn(T.accents(), accent.value)) {
      return yield* new UsageError({
        message: unknownMessage("accent", accent.value, Object.keys(T.accents())),
      });
    }
    return Option.some(accent.value);
  }
  return Option.none();
});

const resolveViz = Effect.fn("resolveViz")(function* (
  viz: Option.Option<string>,
): Effect.fn.Return<Option.Option<string>, UsageError> {
  if (Option.isSome(viz) && !Object.hasOwn(T.vizSets(), viz.value)) {
    return yield* new UsageError({
      message: unknownMessage("viz set", viz.value, Object.keys(T.vizSets())),
    });
  }
  return viz;
});

const tokensCommand = Command.make(
  "tokens",
  {
    theme: Flag.String("theme").pipe(
      Flag.withDescription("Preset id or alias, such as graphite"),
      Flag.optional,
    ),
    surface: Flag.String("surface").pipe(
      Flag.withDescription("Neutral surface id, such as slate"),
      Flag.optional,
    ),
    accent: Flag.String("accent").pipe(
      Flag.withDescription("Accent id, such as cobalt"),
      Flag.optional,
    ),
    seed: Flag.String("seed").pipe(
      Flag.withDescription("Accent seed: a hex color or a hue from 0 to 360"),
      Flag.optional,
    ),
    viz: Flag.String("viz").pipe(
      Flag.withDescription("Viz set id, such as okabe-ito"),
      Flag.optional,
    ),
    mode: Flag.Literals("mode", ["light", "dark", "both"]).pipe(Flag.withDefault("both")),
    contrast: Flag.Literals("contrast", S.CONTRASTS).pipe(Flag.withDefault("normal")),
    check: Flag.Boolean("check").pipe(
      Flag.withDescription("Check WCAG contrast and CVD separation"),
      Flag.withDefault(false),
    ),
    all: Flag.Boolean("all").pipe(
      Flag.withDescription("Check every preset, surface, accent, and viz set"),
      Flag.withDefault(false),
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Print the result as JSON"),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("tokens")(function* (options) {
    const { theme, surface, accent, seed, viz, mode, contrast, check, all, json } = options;
    if (all) {
      if ([theme, surface, accent, seed, viz].some(Option.isSome)) {
        return yield* new UsageError({
          message: "--all takes no --theme, --surface, --accent, --seed, or --viz",
        });
      }
      const failures = V.validateAll();
      const contexts = V.contexts().map(([k, i]) => `${k}:${i}`);
      if (json) {
        yield* printJson({ ok: failures.length === 0, contexts, failures });
      } else {
        for (const failure of failures) yield* line(failure);
        yield* line(
          `${failures.length === 0 ? "pass" : "FAIL"}: ${contexts.length} contexts, ${failures.length} failures.`,
        );
      }
      if (failures.length > 0) return yield* new CheckFailed();
      return;
    }
    const context = yield* resolveContext(theme, surface);
    const spec = yield* resolveAccent(accent, seed);
    const vizId = yield* resolveViz(viz);
    const modes: ReadonlyArray<S.Mode> =
      mode === "both" ? (context.pinned === undefined ? S.MODES : [context.pinned]) : [mode];
    const solved = modes.map((m) => {
      const tokens = T.modeTokens(context.kind, context.ident, m, {
        accent: Option.getOrUndefined(spec),
        viz: Option.getOrUndefined(vizId),
        contrast,
      });
      const label = `${context.kind}:${context.ident}:${m}:${contrast}:`;
      const failures = check
        ? [
            ...V.checkMode(tokens, { contrast, label }),
            ...(Option.isSome(vizId)
              ? V.checkCvd(
                  Array.from({ length: T.CHART_SLOTS }, (_, i) => tokens[`chart-${i + 1}`] ?? ""),
                  label,
                )
              : []),
          ]
        : [];
      return { mode: m, tokens, failures };
    });
    const failures = solved.flatMap((entry) => entry.failures);
    if (json) {
      yield* printJson({
        context: { kind: context.kind, id: context.ident },
        contrast,
        modes: Object.fromEntries(solved.map((entry) => [entry.mode, entry.tokens])),
        ...(check ? { ok: failures.length === 0, failures } : {}),
      });
    } else {
      yield* line(`${context.kind} ${context.ident}, contrast ${contrast}`);
      for (const entry of solved) {
        yield* line(`${entry.mode}`);
        for (const [key, value] of Object.entries(entry.tokens)) yield* line(`  --${key} ${value}`);
      }
      if (check) {
        for (const failure of failures) yield* line(failure);
        yield* line(failures.length === 0 ? "pass" : `FAIL: ${failures.length} failures.`);
      }
    }
    if (failures.length > 0) return yield* new CheckFailed();
  }),
).pipe(
  Command.withDescription(
    "Solve Pigment tokens for a theme or surface, with an accent and a viz set",
  ),
);

// init

const MODES = ["auto", "light", "dark"] as const;

/** Python `html.escape(value, quote=True)`. */
const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");

const initAttributes = Effect.fn("initAttributes")(function* (input: {
  readonly theme: Option.Option<string>;
  readonly surface: Option.Option<string>;
  readonly accent: Option.Option<string>;
  readonly seed: Option.Option<string>;
  readonly viz: Option.Option<string>;
  readonly mode: string;
}): Effect.fn.Return<ReadonlyArray<readonly [string, string]>, UsageError> {
  const { theme, surface, accent, seed, viz, mode } = input;
  if (Option.isSome(theme) && Option.isSome(surface))
    return yield* new UsageError({ message: "give --theme or --surface, not both" });
  if (Option.isSome(accent) && Option.isSome(seed))
    return yield* new UsageError({ message: "give --accent or --seed, not both" });
  const attrs: Array<readonly [string, string]> = [];
  if (Option.isSome(theme)) {
    yield* resolveContext(theme, Option.none());
    attrs.push(["theme", theme.value]);
  }
  if (Option.isSome(surface)) {
    yield* resolveContext(Option.none(), surface);
    attrs.push(["surface", surface.value]);
  }
  if (Option.isSome(accent)) {
    yield* resolveAccent(accent, Option.none());
    attrs.push(["accent", accent.value]);
  }
  if (Option.isSome(seed)) {
    if (!S.isHex(seed.value))
      return yield* new UsageError({
        message: `--seed must be a hex color such as #2563eb: '${seed.value}'`,
      });
    attrs.push(["seed", S.normalizeHex(seed.value)]);
  }
  if (Option.isSome(viz)) {
    yield* resolveViz(viz);
    attrs.push(["viz", viz.value]);
  }
  if (mode !== "auto") attrs.push(["mode", mode]);
  return attrs;
});

/** Python `str(Path(p))` for plain paths: no `./`, no doubled or trailing slash. */
const displayPath = (path: string): string => {
  const absolute = path.startsWith("/");
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  return (absolute ? "/" : "") + (parts.join("/") || (absolute ? "" : "."));
};

const initCommand = Command.make(
  "init",
  {
    file: Argument.String("file").pipe(Argument.withDescription("HTML file, or - for stdout")),
    theme: Flag.String("theme").pipe(
      Flag.withDescription("Preset id, such as graphite"),
      Flag.optional,
    ),
    surface: Flag.String("surface").pipe(
      Flag.withDescription("Neutral surface id, such as slate"),
      Flag.optional,
    ),
    accent: Flag.String("accent").pipe(
      Flag.withDescription("Accent id, such as cobalt"),
      Flag.optional,
    ),
    seed: Flag.String("seed").pipe(
      Flag.withDescription("Accent seed hex, such as #2563eb"),
      Flag.optional,
    ),
    viz: Flag.String("viz").pipe(
      Flag.withDescription("Viz set id, such as okabe-ito"),
      Flag.optional,
    ),
    mode: Flag.Literals("mode", MODES).pipe(Flag.withDefault("auto")),
    title: Flag.String("title").pipe(Flag.withDefault("Untitled plan")),
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Replace an existing file"),
      Flag.withDefault(false),
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Print the result as JSON"),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("init")(function* ({ file, title, force, json, ...rest }) {
    const attrs = yield* initAttributes(rest);
    const text = attrs.map(([key, value]) => ` data-ui-${key}="${escapeHtml(value)}"`).join("");
    const page = starterHtml(text, escapeHtml(title));
    const report = {
      ok: true,
      output: file,
      attributes: Object.fromEntries(attrs.map(([key, value]) => [`data-ui-${key}`, value])),
      bytes: byteLength(page),
    };
    if (file === "-") {
      return yield* json ? printJson({ ...report, html: page }) : out(page);
    }
    const fs = yield* FileSystem.FileSystem;
    // A dangling symlink is not `exists`, but writing to it still follows the link.
    const present = yield* Effect.all([
      fs.exists(file),
      fs.readLink(file).pipe(Effect.as(true)),
    ]).pipe(
      Effect.map(([exists, link]) => exists || link),
      Effect.catch(() => fs.exists(file)),
      Effect.catch(() => Effect.succeed(false)),
    );
    const shown = displayPath(file);
    if (present && !force) {
      const message = `${shown} exists. Use --force to replace it.`;
      if (json) yield* printJson({ ok: false, error: message, output: file });
      else yield* warn(`${PROG}: ${message}`);
      return yield* new CheckFailed();
    }
    yield* writeOutput(file, page);
    if (json) return yield* printJson(report);
    yield* line(`Wrote ${shown}`);
    yield* line(`Preview: ${PROG} bundle ${shown} -o preview.html`);
    yield* line(`Check:   ${PROG} verify ${shown}`);
  }),
).pipe(Command.withDescription("Write an opt-in starter page"));

// Program

export const root = Command.make(PROG).pipe(
  Command.withDescription("Bundle, check, browse, and solve Pressbed UI pages offline."),
  Command.withSubcommands([
    initCommand,
    bundleCommand,
    verifyCommand,
    checkCommand,
    catalogCommand,
    tokensCommand,
  ]),
);

const reportUsage = Effect.fn("reportUsage")(function* (usage: UsageError) {
  const stdio = yield* Stdio.Stdio;
  const args = yield* stdio.args;
  yield* warn(`${PROG}: ${usage.message}`);
  if (args.includes("--json")) yield* printJson({ ok: false, error: usage.message });
});

/** Run the command with the arguments of the `Stdio` service. The result is the exit code. */
export const execute = root.pipe(
  Command.run({ version: UI_VERSION }),
  Effect.as(0),
  Effect.catchTags({
    UsageError: (usage) => reportUsage(usage).pipe(Effect.as(2)),
    CheckFailed: () => Effect.succeed(1),
  }),
  Effect.catchIf(CliError.isCliError, () => Effect.succeed(2)),
);
