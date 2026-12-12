/**
 * A small argument parser with the messages and rules of Python `argparse`, which the old client
 * used. A parse problem is a plain message; the caller turns it into a usage failure.
 */

export interface OptSpec {
  /** The long name first, then any aliases: `["--base-url", "--api-url"]`. */
  readonly names: ReadonlyArray<string>;
  readonly kind: "flag" | "one" | "many";
  readonly choices?: ReadonlyArray<string>;
}

export interface ArgSpec {
  readonly opts: ReadonlyArray<OptSpec>;
  /** Positionals in order. An optional one may be missing. */
  readonly positionals?: ReadonlyArray<{ readonly name: string; readonly optional?: boolean }>;
}

export interface Parsed {
  readonly flags: ReadonlySet<string>;
  readonly ones: ReadonlyMap<string, string>;
  readonly manys: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly pos: ReadonlyArray<string>;
  /** The long names in the order given, for conflict checks. */
  readonly seen: ReadonlyArray<string>;
}

/** One option per name, all of one kind: `opts("one", "code", "dir")`. */
export const opts = (kind: OptSpec["kind"], ...names: ReadonlyArray<string>): OptSpec[] =>
  names.map((name) => ({ names: [`--${name}`], kind }));

/** One option that takes one of `choices`. */
export const choice = (name: string, choices: ReadonlyArray<string>): OptSpec => ({
  names: [`--${name}`],
  kind: "one",
  choices,
});

export const flag = (parsed: Parsed, name: string): boolean => parsed.flags.has(`--${name}`);
export const one = (parsed: Parsed, name: string): string | undefined =>
  parsed.ones.get(`--${name}`);
export const many = (parsed: Parsed, name: string): ReadonlyArray<string> =>
  parsed.manys.get(`--${name}`) ?? [];

const HELP: OptSpec = { names: ["--help", "-h"], kind: "flag" };
const NUMBER_LIKE = /^-\d+$|^-\d*\.\d+$/u;

const quoted = (choices: ReadonlyArray<string>): string =>
  choices.map((choice) => `'${choice}'`).join(", ");

/** Parse `argv`. A string result is the argparse-style message of the first problem. */
export const parseArgv = (argv: ReadonlyArray<string>, spec: ArgSpec): Parsed | string => {
  const byName = new Map<string, OptSpec>();
  for (const opt of [...spec.opts, HELP]) for (const name of opt.names) byName.set(name, opt);
  const flags = new Set<string>();
  const ones = new Map<string, string>();
  const manys = new Map<string, string[]>();
  const seen: string[] = [];
  const pos: string[] = [];
  const stray: string[] = [];
  let rest = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (rest || token === "-" || !token.startsWith("-") || NUMBER_LIKE.test(token)) {
      pos.push(token);
      continue;
    }
    if (token === "--") {
      rest = true;
      continue;
    }
    const equals = token.startsWith("--") ? token.indexOf("=") : -1;
    const name = equals === -1 ? token : token.slice(0, equals);
    const opt = byName.get(name);
    if (opt === undefined) {
      stray.push(token);
      continue;
    }
    const key = opt.names[0] ?? name;
    seen.push(key);
    if (opt.kind === "flag") {
      if (equals !== -1)
        return `argument ${opt.names.join("/")}: ignored explicit argument '${token.slice(equals + 1)}'`;
      flags.add(key);
      continue;
    }
    let value: string;
    if (equals !== -1) value = token.slice(equals + 1);
    else {
      const next = argv[index + 1];
      if (next === undefined || (next.startsWith("-") && next !== "-" && !NUMBER_LIKE.test(next)))
        return `argument ${opt.names.join("/")}: expected one argument`;
      value = next;
      index += 1;
    }
    if (opt.choices !== undefined && !opt.choices.includes(value))
      return `argument ${opt.names.join("/")}: invalid choice: '${value}' (choose from ${quoted(opt.choices)})`;
    if (opt.kind === "one") ones.set(key, value);
    else manys.set(key, [...(manys.get(key) ?? []), value]);
  }
  const wanted = spec.positionals ?? [];
  const missing = wanted.slice(pos.length).filter((entry) => entry.optional !== true);
  if (missing.length > 0 && !flags.has("--help"))
    return `the following arguments are required: ${missing.map((entry) => entry.name).join(", ")}`;
  const extra = [...stray, ...pos.slice(wanted.length)];
  if (extra.length > 0 && !flags.has("--help")) return `unrecognized arguments: ${extra.join(" ")}`;
  return { flags, ones, manys, pos, seen };
};

export const isParsed = (value: Parsed | string): value is Parsed => typeof value !== "string";
