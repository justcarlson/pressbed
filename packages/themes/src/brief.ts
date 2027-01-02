/**
 * Brief layout: one page that outlines a source, such as a video, a talk, or a paper.
 * A port of `tailplan_themes/brief.py`.
 */
import { Effect, Option, Predicate, Schema } from "effect";
import { fmtFixed, htmlEscape, pyRound, pyRoundN, pyStrip } from "@pressbed/ui/py";
import { pyRegex } from "@pressbed/ui/pyre";
import {
  fenceCloses,
  fenceOpening,
  heading as markdownHeading,
  inline,
  markdownToBody,
  plainText,
  safeLinkDestination,
  splitLinesPlain,
} from "./markdown.ts";
import { hostnameOf, parseQsl, urlencode, urlsplit, urlunsplit } from "./pyurl.ts";

export const MAX_FRONT_MATTER_LINES = 64;
export const MAX_FIELD_LENGTH = 2000;
export const TOPIC_SLOTS = 8;
const SOURCE_LABELS: ReadonlyMap<string, string> = new Map([
  ["video", "Watch"],
  ["talk", "Watch"],
  ["audio", "Listen"],
  ["article", "Read"],
  ["paper", "Read"],
  ["book", "Read"],
  ["meeting", "Open"],
  ["other", "Open"],
]);
const FRONT_MATTER_KEYS =
  "kicker dek source source-label kind length date people topics note pack archetype mode".split(
    " ",
  );
const DESIGN_FRONT_MATTER_KEYS = new Set(["pack", "archetype", "mode"]);
const HEADING_ATTRIBUTES = ["at", "topic"];
// Axis labels must stay readable on a 360 px phone with a 16 px gutter on each side.
const AXIS_WIDTH_PX = 328;
const AXIS_MIN_GAP_PX = 64;
const AXIS_STEPS = [60, 120, 300, 600, 900, 1200, 1800, 3600, 7200, 10800, 21600, 43200, 86400];
const LAST_AXIS_STEP = 86400;

/** The brief source is not valid. */
export class BriefError extends Schema.TaggedError<BriefError>()("BriefError", {
  message: Schema.String,
}) {}

const fail = (message: string): BriefError => new BriefError({ message });

/** The visible text of inline Markdown, escaped for an HTML attribute or element. */
export const plain = (markdownText: string): string => htmlEscape(plainText(inline(markdownText)));

const TIME = pyRegex("^(\\d{1,3}):([0-5]\\d)(?::([0-5]\\d))?$");
const DECIMAL = /^\p{Nd}$/u;

/** Python `int(text)` for a string of decimal digits from any script. */
const digitsToInt = (text: string): number => {
  let total = 0;
  for (const char of text) {
    const at = char.codePointAt(0) ?? 0;
    let start = at;
    while (DECIMAL.test(String.fromCodePoint(start - 1))) start -= 1;
    total = total * 10 + ((at - start) % 10);
  }
  return total;
};

/** Parse M:SS or H:MM:SS. Return seconds, or `undefined` for a locator that is not a time. */
export const parseTime = (value: string): number | undefined => {
  const match = TIME.exec(pyStrip(value));
  const first = match?.[1];
  const second = match?.[2];
  if (Predicate.isUndefined(first) || Predicate.isUndefined(second)) return undefined;
  const third = match?.[3];
  return Predicate.isUndefined(third)
    ? digitsToInt(first) * 60 + digitsToInt(second)
    : digitsToInt(first) * 3600 + digitsToInt(second) * 60 + digitsToInt(third);
};

const two = (value: number): string => String(value).padStart(2, "0");

export const clock = (seconds: number, longForm: boolean): string =>
  longForm
    ? `${Math.floor(seconds / 3600)}:${two(Math.floor((seconds % 3600) / 60))}`
    : `${Math.floor(seconds / 60)}:${two(seconds % 60)}`;

/** Section time. Seconds stay visible unless the time is a whole minute. */
export const stamp = (seconds: number, longForm: boolean): string =>
  longForm && seconds % 60 !== 0
    ? `${Math.floor(seconds / 3600)}:${two(Math.floor((seconds % 3600) / 60))}:${two(seconds % 60)}`
    : clock(seconds, longForm);

export const durationText = (seconds: number): string => {
  let hours = Math.floor(seconds / 3600);
  let minutes = pyRound((seconds % 3600) / 60);
  if (minutes === 60) {
    hours += 1;
    minutes = 0;
  }
  if (hours > 0 && minutes > 0) return `${hours} h ${minutes} min`;
  return hours > 0 ? `${hours} h` : `${Math.max(minutes, 1)} min`;
};

/** Link to a time in the source. YouTube hosts take a `t` query value, other hosts a fragment. */
export const deepLink = (source: string, seconds: number): Option.Option<string> => {
  const parts = urlsplit(source);
  if (Predicate.isUndefined(parts)) return Option.none();
  const host = (hostnameOf(parts.netloc) ?? "").toLowerCase();
  if (host === "youtu.be" || host === "youtube.com" || host.endsWith(".youtube.com")) {
    const query = parseQsl(parts.query).filter(([name]) => name !== "t");
    return Option.some(
      urlunsplit({ ...parts, query: urlencode([...query, ["t", `${seconds}s`]]) }),
    );
  }
  return Option.some(urlunsplit({ ...parts, fragment: `t=${seconds}` }));
};

const FRONT_MATTER_LINE = pyRegex("^([a-z][a-z-]*):[ \\t]*(.*)$", "s");

export interface FrontMatter {
  readonly fields: ReadonlyMap<string, string>;
  readonly body: string;
}

const codePointLength = (text: string): number => Array.from(text).length;

export const splitFrontMatter = (content: string): Effect.Effect<FrontMatter, BriefError> =>
  Effect.gen(function* () {
    const lines = splitLinesPlain(content);
    if (lines.length === 0 || pyStrip(lines[0] ?? "") !== "---")
      return { fields: new Map(), body: content };
    let end = -1;
    for (let at = 1; at < Math.min(lines.length, MAX_FRONT_MATTER_LINES + 2); at++) {
      if (pyStrip(lines[at] ?? "") === "---") {
        end = at;
        break;
      }
    }
    if (end < 0) return yield* fail("Front matter has no closing --- line within 64 lines");
    const fields = new Map<string, string>();
    for (let at = 1; at < end; at++) {
      const line = pyStrip(lines[at] ?? "");
      if (line === "") continue;
      const match = FRONT_MATTER_LINE.exec(line);
      const key = match?.[1];
      if (Predicate.isUndefined(key))
        return yield* fail(`Front matter line ${at + 1} must be key: value`);
      const value = pyStrip(match?.[2] ?? "");
      if (!FRONT_MATTER_KEYS.includes(key)) {
        return yield* fail(
          `Unknown front matter key: ${key}. Keys: ${[...FRONT_MATTER_KEYS].sort().join(", ")}`,
        );
      }
      if (fields.has(key)) return yield* fail(`Duplicate front matter key: ${key}`);
      if (codePointLength(value) > MAX_FIELD_LENGTH)
        return yield* fail(`Front matter value for ${key} is too long`);
      fields.set(key, value);
    }
    return { fields, body: lines.slice(end + 1).join("\n") };
  });

export interface Topic {
  readonly slot: number;
  readonly label: string;
}

const TOPIC = pyRegex("^([a-z][a-z0-9-]{0,31})\\s*=\\s*(.+)$", "s");

export const parseTopics = (value: string): Effect.Effect<ReadonlyMap<string, Topic>, BriefError> =>
  Effect.gen(function* () {
    const topics = new Map<string, Topic>();
    for (const item of value
      .split(",")
      .map((part) => pyStrip(part))
      .filter((part) => part !== "")) {
      const match = TOPIC.exec(item);
      const ident = match?.[1];
      const label = match?.[2];
      if (Predicate.isUndefined(ident) || Predicate.isUndefined(label)) {
        return yield* fail("Each topic must be id=Label, for example pol=Politics");
      }
      if (topics.has(ident)) return yield* fail(`Duplicate topic: ${ident}`);
      if (topics.size === TOPIC_SLOTS) return yield* fail(`Use no more than ${TOPIC_SLOTS} topics`);
      topics.set(ident, { slot: topics.size + 1, label: pyStrip(label) });
    }
    return topics;
  });

const HEADING_WITH_ATTRIBUTES = pyRegex("^(.*?)[ \\t]*\\{([^{}]*)\\}[ \\t]*$", "s");
const ATTRIBUTE_TOKEN = pyRegex('\\s*([a-z]+)=(?:"([^"]*)"|([^\\s"]+))\\s*', "y");

export interface ParsedHeading {
  readonly title: string;
  readonly attributes: ReadonlyMap<string, string>;
}

export const parseHeading = (text: string): Effect.Effect<ParsedHeading, BriefError> =>
  Effect.gen(function* () {
    const match = HEADING_WITH_ATTRIBUTES.exec(text);
    const title = match?.[1];
    const raw = match?.[2];
    if (Predicate.isUndefined(title) || Predicate.isUndefined(raw))
      return { title: text, attributes: new Map() };
    const attributes = new Map<string, string>();
    let position = 0;
    while (position < raw.length) {
      ATTRIBUTE_TOKEN.lastIndex = position;
      const found = ATTRIBUTE_TOKEN.exec(raw);
      const key = found?.[1];
      if (found === null || Predicate.isUndefined(key)) {
        return yield* fail(`Heading attributes must be key=value or key="value": ${text}`);
      }
      if (!HEADING_ATTRIBUTES.includes(key)) {
        return yield* fail(`Unknown heading attribute: ${key}. Use at or topic`);
      }
      attributes.set(key, found[2] ?? found[3] ?? "");
      position = ATTRIBUTE_TOKEN.lastIndex;
    }
    return { title, attributes };
  });

export interface RawSection {
  readonly heading: string;
  readonly lines: ReadonlyArray<string>;
}

export interface SplitSections {
  readonly title: string | undefined;
  readonly preamble: ReadonlyArray<string>;
  readonly sections: ReadonlyArray<RawSection>;
}

export const splitSections = (body: string): SplitSections => {
  let title: string | undefined;
  const preamble: Array<string> = [];
  const sections: Array<{ heading: string; lines: Array<string> }> = [];
  let fence: { readonly marker: string; readonly length: number } | undefined;
  for (const line of splitLinesPlain(body)) {
    const target = sections[sections.length - 1]?.lines ?? preamble;
    if (Predicate.isNotUndefined(fence)) {
      if (fenceCloses(line, fence.marker, fence.length)) fence = undefined;
      target.push(line);
      continue;
    }
    const opening = fenceOpening(line);
    if (Option.isSome(opening)) {
      fence = { marker: opening.value.marker, length: opening.value.length };
      target.push(line);
      continue;
    }
    const head = markdownHeading(line);
    const level = Option.match(head, { onNone: () => 0, onSome: ([found]) => found });
    const text = Option.match(head, { onNone: () => "", onSome: ([, content]) => content });
    if (level === 1 && Predicate.isUndefined(title) && sections.length === 0) {
      title = text;
    } else if (level === 2) {
      sections.push({ heading: text, lines: [] });
    } else {
      target.push(line);
    }
  }
  return { title, preamble, sections };
};

/** A CSS declaration that sets the topic color, or an empty string. */
const topicColor = (
  topic: string | undefined,
  topics: ReadonlyMap<string, Topic>,
  heading: string,
): Effect.Effect<string, BriefError> =>
  Effect.gen(function* () {
    if (Predicate.isUndefined(topic)) return "";
    const found = topics.get(topic);
    if (Predicate.isUndefined(found))
      return yield* fail(`Unknown topic ${topic} in heading ${heading}. Define it in topics`);
    return `--k: var(--k${found.slot}); `;
  });

/** Axis ticks as a left offset in percent and a label. */
export const axisTicks = (total: number): ReadonlyArray<readonly [number, string]> => {
  const longForm = total >= 3600;
  const step =
    AXIS_STEPS.find((candidate) => total / candidate <= AXIS_WIDTH_PX / AXIS_MIN_GAP_PX - 1) ??
    LAST_AXIS_STEP;
  const minimumTail = (total * AXIS_MIN_GAP_PX) / AXIS_WIDTH_PX;
  const ticks: Array<readonly [number, string]> = [];
  for (let at = 0; at < total; at += step) {
    if (at > 0 && total - at < minimumTail) break;
    const label = longForm ? clock(at, true) : String(Math.floor(at / 60));
    ticks.push([pyRoundN((at / total) * 100, 1), label]);
  }
  const end = longForm ? `${clock(total, true)} h` : `${pyRound(total / 60)} min`;
  ticks.push([100, end]);
  return ticks;
};

interface Section {
  readonly id: string;
  readonly heading: string;
  readonly lines: ReadonlyArray<string>;
  readonly locator: string | undefined;
  readonly seconds: number | undefined;
  readonly end: number | undefined;
  readonly color: string;
  readonly topic: string | undefined;
}

const styleAttribute = (color: string): string =>
  color !== "" ? ` style="${pyStrip(color)}"` : "";

const runOfShow = (
  sections: ReadonlyArray<Section>,
  topics: ReadonlyMap<string, Topic>,
  length: number | undefined,
  longForm: boolean,
): string => {
  const timed = sections.filter((section) => Predicate.isNotUndefined(section.seconds));
  const out: Array<string> = ['<nav class="ros" aria-label="Contents">', "<h2>Contents</h2>"];
  if (Predicate.isNotUndefined(length) && timed.length >= 2) {
    out.push(
      '<p class="sub">Bar widths show how long each part runs. Select a part to go to it.</p><div class="bar">',
    );
    const firstStart = timed[0]?.seconds ?? 0;
    if (firstStart > 0) out.push(`<span style="flex: ${firstStart}"></span>`);
    for (const section of timed) {
      const seconds = section.seconds ?? 0;
      const label = `${plain(section.heading)}, ${stamp(seconds, longForm)}`;
      out.push(
        `<a href="#${section.id}" title="${label}" aria-label="${label}"` +
          ` style="${section.color}flex: ${(section.end ?? length) - seconds}"></a>`,
      );
    }
    out.push("</div>");
    const ticks = axisTicks(length);
    out.push(
      '<div class="axis" aria-hidden="true">' +
        ticks
          .map(([left, label]) => `<span style="left: ${fmtFixed(left, 1)}%">${label}</span>`)
          .join("") +
        "</div>",
    );
    const used = [...topics.keys()].filter((ident) =>
      sections.some((section) => section.topic === ident),
    );
    if (used.length > 0) {
      out.push(
        '<div class="legend">' +
          used
            .map((ident) => {
              const topic = topics.get(ident);
              return `<span style="--k: var(--k${topic?.slot ?? 0})">${plain(topic?.label ?? "")}</span>`;
            })
            .join("") +
          "</div>",
      );
    }
  }
  out.push('<ol class="toc">');
  for (const section of sections) {
    const labelTime = Predicate.isNotUndefined(section.seconds)
      ? stamp(section.seconds, longForm)
      : plain(section.locator ?? "");
    out.push(
      `<li><a href="#${section.id}"${styleAttribute(section.color)}><span class="ts">${labelTime}` +
        `</span><span class="t">${plain(section.heading)}</span></a></li>`,
    );
  }
  out.push("</ol></nav>");
  return out.join("");
};

export interface BriefBody {
  readonly body: string;
  readonly title: string | undefined;
  readonly fields: ReadonlyMap<string, string>;
}

/**
 * Extract optional `pack` / `archetype` / `mode` front matter from plain Markdown.
 * Leaves non-design `---` dividers untouched so standard Markdown rules keep working.
 */
export const extractDesignFrontMatter = (content: string): FrontMatter => {
  const lines = splitLinesPlain(content);
  if (lines.length === 0 || pyStrip(lines[0] ?? "") !== "---") {
    return { fields: new Map(), body: content };
  }
  let end = -1;
  for (let at = 1; at < Math.min(lines.length, MAX_FRONT_MATTER_LINES + 2); at++) {
    if (pyStrip(lines[at] ?? "") === "---") {
      end = at;
      break;
    }
  }
  if (end < 0) return { fields: new Map(), body: content };
  const fields = new Map<string, string>();
  for (let at = 1; at < end; at++) {
    const line = pyStrip(lines[at] ?? "");
    if (line === "") continue;
    const match = FRONT_MATTER_LINE.exec(line);
    const key = match?.[1];
    if (Predicate.isUndefined(key) || !DESIGN_FRONT_MATTER_KEYS.has(key) || fields.has(key)) {
      return { fields: new Map(), body: content };
    }
    const value = pyStrip(match?.[2] ?? "");
    if (value === "" || codePointLength(value) > MAX_FIELD_LENGTH) {
      return { fields: new Map(), body: content };
    }
    fields.set(key, value);
  }
  if (fields.size === 0) return { fields: new Map(), body: content };
  return { fields, body: lines.slice(end + 1).join("\n") };
};

/** Render brief Markdown. Return the body HTML and the document title. */
export const briefToBody = (content: string): Effect.Effect<BriefBody, BriefError> =>
  Effect.gen(function* () {
    const { fields, body } = yield* splitFrontMatter(content);
    const split = splitSections(body);
    const { title, preamble } = split;
    const topics = yield* parseTopics(fields.get("topics") ?? "");

    const kind = fields.get("kind") ?? "other";
    if (!SOURCE_LABELS.has(kind)) {
      return yield* fail(`Unknown kind. Kinds: ${[...SOURCE_LABELS.keys()].sort().join(", ")}`);
    }
    const source = fields.get("source");
    if (Predicate.isNotUndefined(source) && !safeLinkDestination(source)) {
      return yield* fail("Source must be an absolute http or https URL");
    }
    const lengthField = fields.get("length");
    let length: number | undefined;
    if (Predicate.isNotUndefined(lengthField)) {
      length = parseTime(lengthField);
      if (Predicate.isUndefined(length) || length <= 0)
        return yield* fail("Length must be M:SS or H:MM:SS");
    }

    const drafts: Array<Omit<Section, "id" | "end">> = [];
    for (const raw of split.sections) {
      const parsed = yield* parseHeading(raw.heading);
      const locator = parsed.attributes.get("at");
      const topic = parsed.attributes.get("topic");
      drafts.push({
        heading: parsed.title,
        lines: raw.lines,
        locator,
        seconds:
          Predicate.isNotUndefined(locator) && locator !== "" ? parseTime(locator) : undefined,
        color: yield* topicColor(topic, topics, parsed.title),
        topic,
      });
    }
    const starts = drafts.flatMap((draft) =>
      Predicate.isUndefined(draft.seconds) ? [] : [draft.seconds],
    );
    if (starts.some((later, at) => at > 0 && later <= (starts[at - 1] ?? 0))) {
      return yield* fail("Section times must increase from one section to the next");
    }
    const lastStart = starts[starts.length - 1];
    if (
      Predicate.isNotUndefined(length) &&
      Predicate.isNotUndefined(lastStart) &&
      lastStart >= length
    ) {
      return yield* fail("Section times must be less than length");
    }
    const longForm = (length ?? lastStart ?? 0) >= 3600;
    let timedCount = 0;
    const sections = drafts.map((draft, at): Section => {
      const id = `s${at + 1}`;
      if (Predicate.isUndefined(draft.seconds)) return { ...draft, id, end: undefined };
      timedCount += 1;
      return { ...draft, id, end: starts[timedCount] ?? length };
    });

    const out: Array<string> = ['<header class="brief-head">'];
    const kicker = fields.get("kicker");
    if (Predicate.isNotUndefined(kicker)) out.push(`<p class="kicker">${inline(kicker)}</p>`);
    out.push(Predicate.isNotUndefined(title) && title !== "" ? `<h1>${inline(title)}</h1>` : "");
    const dek = fields.get("dek");
    if (Predicate.isNotUndefined(dek)) out.push(`<p class="dek">${inline(dek)}</p>`);
    const facts: Array<string> = [];
    if (Predicate.isNotUndefined(source)) {
      const label = fields.get("source-label") || (SOURCE_LABELS.get(kind) ?? "");
      facts.push(
        `<a class="source" href="${htmlEscape(source)}" target="_blank" rel="noopener noreferrer">${plain(label)} ↗</a>`,
      );
    }
    if (Predicate.isNotUndefined(length))
      facts.push(`<span class="chip">${durationText(length)}</span>`);
    const date = fields.get("date");
    if (Predicate.isNotUndefined(date)) facts.push(`<span class="chip">${plain(date)}</span>`);
    for (const person of (fields.get("people") ?? "")
      .split(",")
      .map((part) => pyStrip(part))
      .filter((part) => part !== "")) {
      facts.push(`<span class="chip">${plain(person)}</span>`);
    }
    if (facts.length > 0) out.push(`<div class="facts">${facts.join("")}</div>`);
    const note = fields.get("note");
    if (Predicate.isNotUndefined(note)) out.push(`<p class="fine">${inline(note)}</p>`);
    out.push("</header>");

    const usedIds = new Set(sections.map((section) => section.id));
    const intro = markdownToBody(preamble.join("\n"), true, 0, usedIds);
    if (intro !== "") out.push(intro);

    if (sections.length >= 2) out.push(runOfShow(sections, topics, length, longForm));

    let count = 0;
    for (const section of sections) {
      const head: Array<string> = [];
      if (Predicate.isNotUndefined(section.locator)) {
        count += 1;
        head.push(`<span class="n">${two(count)}</span>`);
      }
      head.push(`<h2>${inline(section.heading)}</h2>`);
      if (Predicate.isNotUndefined(section.seconds)) {
        let span = stamp(section.seconds, longForm);
        if (Predicate.isNotUndefined(section.end)) span += `–${stamp(section.end, longForm)}`;
        if (Predicate.isNotUndefined(source)) {
          const href = htmlEscape(
            Option.getOrElse(deepLink(source, section.seconds), () => source),
          );
          head.push(
            `<a class="time" href="${href}" target="_blank" ` +
              `rel="noopener noreferrer" title="Open the source at ` +
              `${stamp(section.seconds, longForm)}">${span}</a>`,
          );
        } else {
          head.push(`<span class="time">${span}</span>`);
        }
      } else if (Predicate.isNotUndefined(section.locator)) {
        head.push(`<span class="time">${plain(section.locator)}</span>`);
      }
      out.push(
        `<section class="seg" id="${section.id}"${styleAttribute(section.color)}>` +
          `<div class="seg-head">${head.join("")}</div>` +
          markdownToBody(section.lines.join("\n"), true, 0, usedIds) +
          "</section>",
      );
    }
    return { body: out.join("\n"), title, fields };
  });
