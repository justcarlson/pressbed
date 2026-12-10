/** Validation findings: one entry per `(level, code, message)`, with a count. */
import { Predicate } from "effect";
import type { Pos } from "@pressbed/ui/html-parser";

export type IssueLevel = "error" | "warning";

/** One validation finding. `line` and `column` are 1-based, and the column counts code points. */
export interface Issue {
  readonly level: IssueLevel;
  readonly code: string;
  readonly message: string;
  count: number;
  readonly fix?: string | undefined;
  readonly line?: number | undefined;
  readonly column?: number | undefined;
  readonly path?: string | undefined;
}

interface IssueOptions {
  readonly fix?: string | undefined;
  readonly pos?: Pos | undefined;
}

const issueKey = (level: string, code: string, message: string): string =>
  JSON.stringify([level, code, message]);

/** Python `_IssueList`: one entry per `(level, code, message)`, with a count. */
export class IssueList {
  private readonly byKey = new Map<string, Issue>();

  add(level: IssueLevel, code: string, message: string, options: IssueOptions = {}): void {
    const key = issueKey(level, code, message);
    const existing = this.byKey.get(key);
    if (Predicate.isNotUndefined(existing)) {
      existing.count += 1;
      return;
    }
    const entry: Issue = {
      level,
      code,
      message,
      count: 1,
      ...(options.fix === undefined || options.fix === "" ? {} : { fix: options.fix }),
      ...(options.pos === undefined ? {} : { line: options.pos[0], column: options.pos[1] + 1 }),
    };
    this.byKey.set(key, entry);
  }

  error(code: string, message: string, options: IssueOptions = {}): void {
    this.add("error", code, message, options);
  }

  warning(code: string, message: string, options: IssueOptions = {}): void {
    this.add("warning", code, message, options);
  }

  has(level: string, code: string, message: string): boolean {
    return this.byKey.has(issueKey(level, code, message));
  }

  merge(item: Issue): void {
    const existing = this.byKey.get(issueKey(item.level, item.code, item.message));
    if (Predicate.isNotUndefined(existing)) {
      existing.count += item.count;
      return;
    }
    this.byKey.set(issueKey(item.level, item.code, item.message), { ...item });
  }

  items(): Array<Issue> {
    return [...this.byKey.values()];
  }
}

/** Python `format_issue`. */
export const formatIssue = (issue: Issue): string => {
  const location =
    Predicate.isNotUndefined(issue.line) && issue.line > 0
      ? `line ${issue.line}:${issue.column ?? 0}`
      : undefined;
  const where = [issue.path, location]
    .filter((part) => Predicate.isNotUndefined(part) && part !== "")
    .join(" ");
  const count = issue.count > 1 ? ` (${issue.count} places)` : "";
  const fix = Predicate.isNotUndefined(issue.fix) && issue.fix !== "" ? ` Fix: ${issue.fix}` : "";
  const prefix = where === "" ? "" : `${where}: `;
  return `${prefix}${issue.message}${count}${fix}`;
};
