/** The share panel, the share summary card and the Quick-Share page. */
import { Predicate } from "effect";
import { truthy } from "../store/util.ts";
import { csrfField, httpUrl, webPage } from "./page.ts";
import {
  capitalize,
  dictOf,
  esc,
  exact,
  get,
  has,
  intValue,
  isPyInt,
  isoSecond,
  type Json,
  listOf,
  type NowInput,
  nowMillis,
  orStr,
  pyInt,
  pyOr,
  pyStr,
  quote,
  relative,
  rstripSlash,
  stamp,
} from "./pyx.ts";

export const VISIBILITY_LABELS: Readonly<Record<string, string>> = {
  private: "Private: only you and people you add",
  workspace: "Workspace: members of this workspace",
  authenticated: "Signed in: any signed-in account",
  link: "Link: anyone with the URL",
};

/** General access labels for the share panel. The workspace label names the workspace. */
export const SHARE_ACCESS_LABELS: Readonly<Record<string, string>> = {
  private: "Only people you add",
  workspace: "Everyone in {workspace}",
  authenticated: "Anyone signed in",
  link: "Anyone with the link",
};

const VISIBILITY_ORDER: ReadonlyArray<string> = ["private", "workspace", "authenticated", "link"];
const PRINCIPAL_LABELS: Readonly<Record<string, string>> = {
  email: "email",
  group: "group",
  workspace: "workspace",
  tailscale_login: "Tailscale login",
};

/** A required key. Python raises `KeyError`; here a missing key is empty text. */
const required = (value: unknown): string => (Predicate.isUndefined(value) ? "" : pyStr(value));

/** `esc(value or "")`. */
const escOr = (value: unknown): string => esc(truthy(value) ? value : "");

const initials = (name: string): string => {
  const words = (name.split("@")[0] ?? "").match(/[\p{L}\p{N}]+/gu) ?? [];
  return (
    words
      .slice(0, 2)
      .map((word) => Array.from(word)[0] ?? "")
      .join("")
      .toUpperCase() || "?"
  );
};

const grantName = (grant: Json): string => {
  if (truthy(get(grant, "displayName"))) return pyStr(get(grant, "displayName"));
  if (get(grant, "type") === "workspace") return `${pyStr(get(grant, "value"))} workspace`;
  return orStr(get(grant, "value"), "");
};

const seenLabel = (seen: Json, nowMs: number): string => {
  const moment = stamp(get(seen, "viewedAt"));
  let ago = relative(moment, nowMs);
  if (/^\d+[mhd]$/u.test(ago)) ago += " ago";
  else if (ago === "now") ago = "just now";
  const parts = [esc(orStr(get(seen, "displayName"), "Someone"))];
  if (truthy(get(seen, "version"))) parts.push(`v${esc(get(seen, "version"))}`);
  if (moment !== undefined) {
    parts.push(
      `<time datetime="${esc(isoSecond(moment))}" ` +
        `title="${esc(exact(get(seen, "viewedAt")))}">${esc(ago)}</time>`,
    );
  }
  return parts.join(" · ");
};

/** The general access choices up to the server maximum, with plain labels. */
export const shareAccessOptions = (sharing: Json): ReadonlyArray<readonly [string, string]> => {
  const raw = pyOr(get(sharing, "allowedVisibilities"), VISIBILITY_ORDER);
  const allowed: ReadonlyArray<unknown> = Predicate.isString(raw) ? Array.from(raw) : listOf(raw);
  const top = get(sharing, "maxVisibility");
  const index = Predicate.isString(top) ? VISIBILITY_ORDER.indexOf(top) : -1;
  const limit = index >= 0 ? index : VISIBILITY_ORDER.length - 1;
  const workspace = orStr(get(sharing, "workspace"), "this workspace");
  return VISIBILITY_ORDER.slice(0, limit + 1)
    .filter((value) => allowed.includes(value))
    .map((value) => [
      value,
      (SHARE_ACCESS_LABELS[value] ?? "").replaceAll("{workspace}", () => workspace),
    ]);
};

/** The second line of a grant row: the address of a person, or the kind and size of a group. */
const grantSub = (grant: Json, name: string, counts: ReadonlyMap<string, unknown>): string => {
  const kind = orStr(get(grant, "type"), "");
  const value = orStr(get(grant, "value"), "");
  if (kind === "group") {
    const count = has(grant, "memberCount") ? get(grant, "memberCount") : counts.get(value);
    if (isPyInt(count) && intValue(count) > 0) {
      return `Group · ${pyStr(count)} member${intValue(count) === 1 ? "" : "s"}`;
    }
    return "Group";
  }
  if (kind === "workspace") return "Workspace";
  if ((kind === "email" || kind === "tailscale_login") && name !== value) return value;
  return capitalize(
    Object.hasOwn(PRINCIPAL_LABELS, kind) ? (PRINCIPAL_LABELS[kind] ?? kind) : kind,
  );
};

interface Pick {
  readonly kind: unknown;
  readonly item: Json;
}

/**
 * The grant picks in suggestion order, without principals that already have access. The server
 * order in `ranked` comes first. With no ranked list, people come before groups.
 */
const sharePicks = (
  directory: Json,
  granted: ReadonlyArray<readonly [unknown, unknown]>,
): ReadonlyArray<Pick> => {
  const ranked = get(directory, "ranked");
  const picks: ReadonlyArray<Pick> = truthy(ranked)
    ? listOf(ranked).map((entry) => ({
        kind: orStr(get(entry, "type"), "email"),
        item: dictOf(entry),
      }))
    : [
        ...listOf(get(directory, "people")).map((entry) => ({
          kind: pyOr(get(entry, "type"), "email"),
          item: dictOf(entry),
        })),
        ...listOf(get(directory, "groups")).map((entry) => ({
          kind: "group",
          item: dictOf(entry),
        })),
      ];
  return picks.filter(
    ({ kind, item }) =>
      truthy(get(item, "value")) &&
      !granted.some(
        ([type, value]) => type === (kind ?? null) && value === (get(item, "value") ?? null),
      ),
  );
};

/** The folded More row: the workspace chips and Seen by. It is closed in the HTML. */
const renderShareMore = (
  actionBase: string,
  hidden: string,
  sharing: Json,
  workspace: string,
  nowMs: number,
): string => {
  const movable = listOf(get(sharing, "movableWorkspaces")).filter((item) =>
    truthy(get(item, "name")),
  );
  const chips = truthy(get(sharing, "canMoveWorkspace")) && movable.length > 0;
  const seen = listOf(get(sharing, "seenBy"));
  const label: Array<string> = [];
  let inner = "";
  if (chips) {
    const current = movable.find((item) => get(item, "name") === workspace);
    const count = current === undefined ? 0 : pyInt(pyOr(get(current, "memberCount"), 0));
    label.push(
      current === undefined ? `Workspace · ${workspace}` : `Workspace · ${workspace} (${count})`,
    );
    inner +=
      `<form method="post" action="${actionBase}" class="sp-ws">${hidden}` +
      '<span class="sp-label" id="sp-ws-label">Workspace</span>' +
      '<div class="sp-chips" role="group" aria-labelledby="sp-ws-label">';
    for (const item of movable) {
      const name = pyStr(get(item, "name"));
      const members = pyInt(pyOr(get(item, "memberCount"), 0));
      const noun = members === 1 ? "member" : "members";
      const pressed = name === workspace ? "true" : "false";
      inner +=
        `<button type="submit" class="chip" name="workspace" value="${esc(name)}"` +
        ` aria-pressed="${pressed}" title="${members} ${noun}">${esc(name)}` +
        ` <span class="num">${members}</span></button>`;
    }
    inner += "</div></form>";
  }
  if (seen.length > 0) {
    label.push(`Seen by ${seen.length}`);
    inner +=
      '<p class="sp-seen"><span class="sp-label">Seen by</span><span class="sp-seen-list">' +
      seen
        .slice(0, 3)
        .map((item) => seenLabel(dictOf(item), nowMs))
        .join(", ") +
      "</span></p>";
  }
  const shown = inner === "" ? " hidden" : "";
  return (
    `<details class="sp-more" data-part="more"${shown}><summary><span class="sp-more-label">` +
    `${esc(label.join(" · "))}</span><span class="sp-chev" aria-hidden="true">›</span></summary>` +
    `<div class="sp-more-body">${inner}</div></details>`
  );
};

/** One person or group with access, and the role menu: Viewer, Editor, and Remove access. */
const renderGrantRow = (
  actionBase: string,
  hidden: string,
  grant: Json,
  counts: ReadonlyMap<string, unknown>,
): string => {
  const name = grantName(grant);
  const kind = orStr(get(grant, "type"), "");
  const value = orStr(get(grant, "value"), "");
  const role = orStr(get(grant, "role"), "viewer");
  const principal =
    `<input type="hidden" name="type" value="${esc(kind)}">` +
    `<input type="hidden" name="value" value="${esc(value)}">`;
  let row =
    `<li class="sp-grant" data-type="${esc(kind)}" data-value="${esc(value)}" data-role="${esc(role)}">` +
    `<span class="sp-av" aria-hidden="true">${esc(initials(name))}</span>` +
    `<span class="sp-who"><span class="sp-name">${esc(name)}</span>` +
    `<span class="sp-sub">${esc(grantSub(grant, name, counts))}</span></span>` +
    `<details class="sp-role-menu"><summary class="sp-role-trigger">${esc(capitalize(role))}` +
    `<span class="sr-only">, role of ${esc(name)}</span><span class="sp-caret" aria-hidden="true"></span></summary>` +
    `<div class="sp-menu"><form method="post" action="${actionBase}/grants" class="sp-role" role="group"` +
    ` aria-label="Role of ${esc(name)}">${hidden}${principal}`;
  for (const option of ["viewer", "editor"] as const) {
    const pressed = option === role ? "true" : "false";
    row +=
      `<button type="submit" name="role" value="${option}" aria-pressed="${pressed}">` +
      `${capitalize(option)}</button>`;
  }
  row +=
    `</form><form method="post" action="${actionBase}/revoke" class="sp-x">${hidden}${principal}` +
    `<button type="submit" aria-label="Remove ${esc(name)}">Remove access</button></form></div></details></li>`;
  return row;
};

export interface SharingOptions {
  readonly nextPath?: string | null;
  readonly now?: NowInput;
  readonly title?: string | null;
  readonly back?: readonly [string, string] | null;
}

/**
 * The share panel. The actions come first, then general access, then the people. Every control is
 * a plain form, so the panel works with no script. dashboard.js sends the same forms as JSON.
 */
export const renderSharing = (
  baseUrl: string,
  session: Json,
  sharing: Json,
  options: SharingOptions = {},
): string => {
  const nowMs = nowMillis(options.now);
  const nextPath = options.nextPath ?? "";
  const title = options.title ?? "";
  const back = options.back ?? null;
  const rawId = required(get(sharing, "draftId"));
  const draftId = esc(rawId);
  const actionBase = `${esc(rstripSlash(baseUrl))}/dashboard/drafts/${draftId}/sharing`;
  let hidden = csrfField(get(session, "csrf"));
  if (nextPath !== "") hidden += `<input type="hidden" name="next" value="${esc(nextPath)}">`;
  const shareUrl = httpUrl(get(sharing, "shareUrl"));
  const workspace = orStr(get(sharing, "workspace"), "");
  const visibility = orStr(get(sharing, "visibility"), "");
  const audience = orStr(get(sharing, "audienceSummary"), "");
  let body =
    `<section class="card sp" id="sharing" data-share-panel data-draft-id="${draftId}"` +
    ` data-share-url="${esc(shareUrl)}" data-copy-note="${escOr(get(sharing, "copyNote"))}"` +
    ` data-workspace="${esc(workspace)}" data-visibility="${esc(visibility)}"` +
    ` data-next="${esc(nextPath)}" aria-labelledby="sharing-title">`;
  // The head row: the title, then the actions. A short landscape screen puts them on one 48px row.
  body += '<div class="sp-top"><div class="sp-head">';
  if (back !== null) {
    body +=
      `<a class="sp-back" href="${esc(back[0])}" aria-label="${esc(back[1].replace(/^[← ]+/u, ""))}">` +
      '<span aria-hidden="true">←</span> Back</a>';
  }
  body += '<h2 id="sharing-title" tabindex="-1"><span class="sp-kicker">Share</span>';
  if (title !== "") {
    body += `<span class="sheet-title"><span aria-hidden="true"> · </span>${esc(title)}</span>`;
  }
  body += '</h2></div><div class="sp-actions">';
  body += '<button type="button" class="sp-copy" hidden>Copy link</button>';
  body += '<button type="button" class="sp-native secondary" hidden>Share…</button>';
  if (shareUrl !== "") {
    body +=
      `<a class="button secondary sp-open" href="${esc(shareUrl)}" target="_blank"` +
      ' rel="noopener noreferrer" aria-label="Open" title="Open">↗</a>';
  }
  body +=
    `<input class="sp-url" readonly value="${esc(shareUrl)}" aria-label="Share link"></div></div>` +
    '<div class="sp-main"><div class="sp-col sp-left">';
  body +=
    '<p class="sp-audience" data-part="audience" aria-live="polite">' +
    `${esc(audience)}${audience === "" ? "" : "."}</p>`;
  body +=
    `<form method="post" action="${actionBase}" class="sp-access" data-part="access">${hidden}` +
    `<label class="sp-label" for="sp-vis-${draftId}">General access</label>` +
    `<select id="sp-vis-${draftId}" name="visibility">`;
  for (const [value, label] of shareAccessOptions(sharing)) {
    const selected = value === visibility ? " selected" : "";
    body += `<option value="${esc(value)}"${selected}>${esc(label)}</option>`;
  }
  body += '</select><button class="secondary sp-save">Save</button></form>';
  body += renderShareMore(actionBase, hidden, sharing, workspace, nowMs);
  const grants = listOf(get(sharing, "grants")).map(dictOf);
  const directory = dictOf(get(sharing, "directory"));
  const counts = new Map<string, unknown>();
  for (const group of listOf(get(directory, "groups"))) {
    const count = get(group, "memberCount");
    if (isPyInt(count)) counts.set(pyStr(get(group, "value")), count);
  }
  const listId = `sp-dir-${draftId}`;
  const granted = grants.map(
    (grant) => [get(grant, "type") ?? null, get(grant, "value") ?? null] as const,
  );
  const picks = sharePicks(directory, granted);
  const countOf = ({ kind, item }: Pick): unknown =>
    kind === "group"
      ? has(item, "memberCount")
        ? get(item, "memberCount")
        : counts.get(pyStr(get(item, "value")))
      : undefined;
  body +=
    '</div><div class="sp-col sp-right sp-people" role="group" aria-label="People with access">' +
    `<form method="post" action="${actionBase}/grants" class="sp-add">${hidden}` +
    '<input type="hidden" name="role" value="viewer">' +
    `<label class="sr-only" for="sp-add-${draftId}">Add people or groups</label>` +
    `<input id="sp-add-${draftId}" name="value" list="${listId}" required maxlength="255" autocomplete="off"` +
    ' autocapitalize="none" spellcheck="false" inputmode="email" enterkeyhint="done"' +
    ` placeholder="Add people or groups"><datalist id="${listId}">`;
  for (const pick of picks) {
    const count = countOf(pick);
    const more = isPyInt(count) ? ` data-count="${pyStr(count)}"` : "";
    body +=
      `<option value="${esc(get(pick.item, "value"))}" data-type="${esc(pick.kind)}"${more}>` +
      `${esc(pyOr(get(pick.item, "displayName"), get(pick.item, "value")))}</option>`;
  }
  body += '</datalist><button class="secondary sp-go">Add</button></form>';
  body +=
    '<div class="sp-suggest" data-part="suggest" role="group" aria-label="Suggested people and groups">';
  for (const pick of picks.slice(0, 6)) {
    const { kind, item } = pick;
    const value = get(item, "value");
    const name = pyStr(pyOr(get(item, "displayName"), value));
    const count = countOf(pick);
    const tail = isPyInt(count) ? ` <span class="num">· ${pyStr(count)}</span>` : "";
    body +=
      `<form method="post" action="${actionBase}/grants" class="sp-pick">${hidden}` +
      `<input type="hidden" name="type" value="${esc(kind)}">` +
      `<input type="hidden" name="value" value="${esc(value)}">` +
      '<input type="hidden" name="role" value="viewer">' +
      `<button type="submit" class="chip add" data-s="${esc(`${name} ${pyStr(value)}`.toLowerCase())}"` +
      ` title="Add ${esc(value)} as a viewer"><span aria-hidden="true">+</span> ${esc(name)}${tail}` +
      "</button></form>";
  }
  body += '</div><ul class="sp-grants" data-part="grants">';
  for (const grant of grants) body += renderGrantRow(actionBase, hidden, grant, counts);
  if (grants.length === 0) body += '<li class="sp-none">No one else has access yet.</li>';
  return `${body}</ul></div></div></section>`;
};

/**
 * The share card at the top of a draft page: who can open it, Copy, Share, and Manage. With a
 * script, Manage opens the share sheet. With no script, it goes to the share page.
 */
export const renderShareSummary = (
  baseUrl: string,
  sharing: Json,
  options: { readonly returnPath: string; readonly title?: string },
): string => {
  const rawId = required(get(sharing, "draftId"));
  const sharePage =
    `${rstripSlash(baseUrl)}/dashboard/drafts/${quote(rawId, "")}/share` +
    `?return=${quote(options.returnPath, "/")}`;
  const audience = orStr(get(sharing, "audienceSummary"), "");
  const visibility = orStr(get(sharing, "visibility"), "");
  return (
    `<div class="share-summary" data-share-summary data-draft-id="${esc(rawId)}" data-title="${esc(options.title ?? "")}"` +
    ` data-share-url="${esc(httpUrl(get(sharing, "shareUrl")))}"` +
    ` data-copy-note="${escOr(get(sharing, "copyNote"))}">` +
    `<p class="sp-audience"><span class="dot vis-${esc(visibility)}" aria-hidden="true"></span>` +
    `<span class="sp-audience-text">${esc(audience)}${audience === "" ? "" : "."}</span>` +
    ` <span class="badge scope">${esc(visibility)}</span></p><div class="actions">` +
    '<button type="button" class="sp-copy" hidden>Copy link</button>' +
    '<button type="button" class="sp-native secondary" hidden>Share…</button>' +
    `<a class="button secondary share-link" data-draft-id="${esc(rawId)}" href="${esc(sharePage)}">Manage</a>` +
    "</div></div>"
  );
};

const ROLE_NOTES: Readonly<Record<string, string>> = {
  owner: "You own this draft.",
  editor: "You can edit this draft and its sharing.",
  admin: "You manage this draft as an instance admin.",
};

/** Name the place that the back link of the share page goes to. */
export const shareBackLabel = (returnPath: string): string => {
  const path = returnPath.split("?")[0] ?? "";
  if (path.startsWith("/d/")) return "← Back to draft";
  if (path === "/dashboard") return "← Drafts";
  return "← Details";
};

export interface SharePageOptions {
  readonly role?: string;
  readonly returnPath?: string;
  readonly theme?: string;
  readonly scriptNonce?: string | null;
  /** The clock for the "seen by" times. Python reads the real clock. */
  readonly now?: NowInput;
}

/** The Quick-Share page: one share panel and a back link. It works with no script. */
export const renderSharePage = (
  baseUrl: string,
  session: Json,
  draft: Json,
  sharing: Json,
  options: SharePageOptions = {},
): string => {
  const { role = "owner", returnPath = "/dashboard", theme = "system" } = options;
  const rawId = required(get(draft, "draftId"));
  const title = orStr(get(draft, "title"), "Untitled");
  let selfPath = `/dashboard/drafts/${rawId}/share`;
  if (returnPath !== `/dashboard/drafts/${rawId}`) {
    selfPath += `?return=${quote(returnPath, "/")}`;
  }
  const back = [rstripSlash(baseUrl) + returnPath, shareBackLabel(returnPath)] as const;
  // A small or short screen hides the site bar, the crumb, and the role note. The panel head then
  // holds Back and the title in one row.
  const note = Object.hasOwn(ROLE_NOTES, role) ? (ROLE_NOTES[role] ?? "") : "";
  const body =
    `<p class="crumb share-crumb"><a class="muted" href="${esc(back[0])}">${back[1]}</a></p>` +
    `<div class="share-page"><h1 class="share-title">${esc(title)}</h1>` +
    `<p class="muted share-role">${note}</p>` +
    `${renderSharing(baseUrl, session, sharing, { nextPath: selfPath, title, back, ...(options.now === undefined ? {} : { now: options.now }) })}</div>`;
  return webPage(`Share ${title}`, body, baseUrl, session, {
    theme,
    nav: "drafts",
    nextPath: selfPath,
    scriptNonce: options.scriptNonce ?? null,
  });
};
