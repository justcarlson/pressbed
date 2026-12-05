/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/* oxlint-disable executor/no-try-catch-or-throw, executor/no-error-constructor, executor/no-raw-fetch, executor/no-promise-catch, executor/no-json-parse, executor/no-unknown-error-message, executor/no-redundant-primitive-cast, executor/no-instanceof-error */
// Pressbed dashboard: instant actions on top of server-rendered forms. Every action also works without it.
// This file runs in the browser. esbuild bundles it into one script, so it has no runtime imports.
import type {
  AddTagRequest,
  ApiReply,
  BulkAction,
  BulkReply,
  BulkRequest,
  SearchDraft,
  SearchReply,
  ShareReply,
  ShareRequest,
  Theme,
  ThemeRequest,
} from "./types.ts";

/** The legacy page script for Detail, Share and Connect. `entry.ts` starts it on pages without `#pb-app`. Wave 4 removes it. */
export function startLegacy(): void {
  // Page elements that carry state of their own.
  interface Row extends HTMLElement {
    _desc?: HTMLElement | null;
    _home?: string | undefined;
    _gone?: boolean;
    _match?: boolean;
  }
  interface PickPanel extends HTMLElement {
    _pickTpl?: HTMLElement | null;
  }
  interface Strip extends HTMLElement {
    _server?: Array<Element>;
  }
  interface Grant {
    type: string | undefined;
    value: string | undefined;
    role: string | undefined;
    name: string | undefined;
  }
  interface Known {
    visibility?: string | undefined;
    workspace?: string | undefined;
    grants: Array<Grant>;
  }
  type Undo = (() => unknown) | null;
  interface ShareTask {
    kind: string;
    tail: string;
    body: ShareRequest;
    panel?: HTMLElement | null;
    input?: HTMLInputElement | null;
    clearIf?: string;
    scope?: ParentNode;
    undoOf?: boolean;
    carry?: Known;
    saved?: ShareReply;
  }
  interface Queue {
    tasks: Array<ShareTask>;
    running: boolean;
  }
  interface Press {
    x?: number;
    y?: number;
    timer?: number;
    fired?: boolean;
  }
  interface Command {
    label: string;
    hint: string;
    run: (shift?: boolean) => unknown;
  }
  interface PinSlot {
    pin: HTMLElement;
    parent: Node;
    next: ChildNode | null;
  }
  type Attrs = Record<string, string | undefined>;

  const $ = <E extends Element = HTMLElement>(sel: string, node: ParentNode = document): E | null =>
    node.querySelector<E>(sel);
  const $$ = <E extends Element = HTMLElement>(
    sel: string,
    node: ParentNode = document,
  ): Array<E> => [...node.querySelectorAll<E>(sel)];
  // An element that the page always has. A missing one throws at the first use, as before.
  const must = <E extends Element = HTMLElement>(sel: string, node: ParentNode = document): E =>
    node.querySelector<E>(sel) as E;
  const el = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attrs: Attrs = {},
    ...kids: Array<Node | string>
  ): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, `${value}`);
    node.append(...kids);
    return node;
  };
  const tgt = (event: Event): HTMLElement => event.target as HTMLElement;

  const root = $("#dashboard-root");
  const base: string | undefined = root
    ? root.dataset.base
    : ($(".brand")?.getAttribute("href") || "").replace(/\/dashboard$/, "");
  const csrf = root?.dataset.csrf || $<HTMLInputElement>("input[name=csrf]")?.value || "";
  const view = root?.dataset.view || "";
  const search = $<HTMLInputElement>("#dash-q");
  const toolbar = $<HTMLFormElement>("form.toolbar");
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
  document.documentElement.classList.add("js-ready");

  async function post<T extends ApiReply>(url: string, body: object): Promise<T> {
    const res = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ csrf, ...body }),
    });
    let data: T | null = null;
    try {
      data = await res.json();
    } catch {
      /* A non-JSON error page. */
    }
    if (!res.ok || !data || data.ok === false)
      throw new Error(data?.error || `Request failed (${res.status}).`);
    return data;
  }

  // Only http and https URLs open. A details URL must also be on this origin.
  function safeUrl(raw: string | undefined, { sameOrigin = false } = {}): string | null {
    if (!raw) return null;
    let u: URL;
    try {
      u = new URL(raw, location.origin);
    } catch {
      return null;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (sameOrigin && u.origin !== location.origin) return null;
    return u.href;
  }
  function openShare(raw: string | undefined): void {
    const url = safeUrl(raw);
    if (url) window.open(url, "_blank", "noopener,noreferrer");
  }
  function openDetail(raw: string | undefined): void {
    const url = safeUrl(raw, { sameOrigin: true });
    if (url) location.assign(url);
  }

  // Toasts and undo.
  const toasts = el("div", { class: "float toasts", role: "status", "aria-live": "polite" });
  document.body.append(toasts);
  let undoLast: { undo: () => unknown; node: HTMLElement } | null = null;
  function toast(
    text: string,
    { error = false, undo = null }: { error?: boolean; undo?: Undo } = {},
  ): void {
    const node = el("div", { class: "toast" + (error ? " error" : "") }, el("span", {}, text));
    if (undo) {
      // Each button runs its own action. The `z` key runs the latest one.
      undoLast = { undo, node };
      const button = el("button", { type: "button" }, "Undo", el("kbd", {}, "Z"));
      button.addEventListener("click", () => {
        node.remove();
        if (undoLast?.undo === undo) undoLast = null;
        undo();
      });
      node.append(button);
    }
    toasts.append(node);
    while (toasts.children.length > 3) toasts.firstChild?.remove();
    window.setTimeout(() => node.remove(), error ? 7000 : 5000);
  }
  function runUndo(): void {
    const last = undoLast;
    undoLast = null;
    if (!last) return;
    last.node.remove();
    last.undo();
  }
  const fail = (err: unknown): void =>
    toast((err as { message?: string }).message || "Something went wrong.", { error: true });

  // Keep the anchor element at the same place on screen while the page changes.
  function keep(anchor: Element | null | undefined, fn: () => void): void {
    const top =
      anchor?.isConnected && anchor.getClientRects().length
        ? anchor.getBoundingClientRect().top
        : null;
    fn();
    if (top !== null && anchor?.isConnected && anchor.getClientRects().length) {
      const shift = anchor.getBoundingClientRect().top - top;
      if (shift) window.scrollBy(0, shift);
    }
  }

  // Theme.
  document.addEventListener("click", (event) => {
    const button = tgt(event).closest<HTMLButtonElement>(".theme-switch button[name=theme]");
    if (button) {
      event.preventDefault();
      setTheme(button.value as Theme);
    }
    if (tgt(event).closest(".search kbd")) openPalette();
  });
  async function setTheme(theme: Theme): Promise<void> {
    const html = document.documentElement;
    const before = (html.dataset.theme || "system") as Theme;
    const apply = (value: Theme): void => {
      if (value === "system") delete html.dataset.theme;
      else html.dataset.theme = value;
      $$<HTMLButtonElement>(".theme-switch button[name=theme]").forEach((b) =>
        b.setAttribute("aria-pressed", String(b.value === value)),
      );
      syncThemeColor(value);
    };
    apply(theme);
    try {
      const request: ThemeRequest = { theme };
      await post(`${base}/dashboard/theme`, request);
    } catch (err) {
      apply(before);
      fail(err);
    }
  }

  // The browser bar color follows the theme. System gets one meta per color scheme.
  const THEME_COLORS: Record<string, string> = { light: "#ffffff", dark: "#0a0a0a" };
  function syncThemeColor(value: string): void {
    $$('meta[name="theme-color"]').forEach((meta) => meta.remove());
    const metas: Array<Attrs> =
      value in THEME_COLORS
        ? [{ content: THEME_COLORS[value] }]
        : Object.entries(THEME_COLORS).map(([scheme, content]) => ({
            media: `(prefers-color-scheme: ${scheme})`,
            content,
          }));
    for (const attrs of metas) document.head.append(el("meta", { name: "theme-color", ...attrs }));
  }

  // Rows, counts, and sections.
  const idOf = (node: HTMLElement): string => node.dataset.draftId as string;
  const owned = (): Array<Row> => $$<Row>(".draft-row[data-draft-id]:not(.shared)");
  const visibleRows = (): Array<Row> =>
    $$<Row>(".draft-row").filter((row) => !row.hidden && row.getClientRects().length);
  const nodesFor = (id: string): Array<Row> =>
    $$<Row>(
      `.draft-row[data-draft-id="${CSS.escape(id)}"]:not(.shared), .pin[data-draft-id="${CSS.escape(id)}"]`,
    );
  const rowFor = (id: string): Row | undefined => owned().find((row) => row.dataset.draftId === id);
  // Keep the plain description of each row. A page loaded with ?q= has a snippet, so it uses data-desc.
  function plainDesc(row: Row): HTMLElement | null {
    if (row.dataset.desc === undefined)
      return ($(".row-desc", row)?.cloneNode(true) as HTMLElement | undefined) || null;
    return row.dataset.desc ? el("p", { class: "row-desc" }, row.dataset.desc) : null;
  }
  for (const row of $$<Row>(".draft-row")) row._desc = plainDesc(row);
  // On a touch screen the row boxes show only in bulk mode. A long press on a row starts it.
  const coarse = matchMedia("(pointer: coarse)");
  for (const row of owned()) {
    row._home = row.dataset.archived;
    const box = $(".row-select", row);
    if (box) box.hidden = coarse.matches;
  }
  for (const row of $$(".draft-row[data-share-url]")) {
    if (!row.dataset.shareUrl) continue;
    const button = el(
      "button",
      {
        class: "ghost sm copy-url",
        type: "button",
        "aria-label": `Copy URL of ${row.dataset.title}`,
      },
      "Copy URL",
    );
    const meta = $(".row-meta", row);
    meta?.insertBefore(button, $(".details", meta));
  }
  if (view !== "shared")
    $$("section.group").forEach((sec) => {
      if ($(".draft-row.shared", sec)) sec.dataset.shared = "1";
    });
  if (search && !isMac) {
    const kbd = $(".search kbd");
    if (kbd) kbd.textContent = "Ctrl K";
  }

  function bump(key: string, delta: number): void {
    if (!delta) return;
    const nums = [
      $(`.tab[data-view="${key}"] .num`),
      $(`.more-view[data-more-view="${key}"] .num`),
    ];
    if (key === "favorites") nums.push($(".shelf .section-head .num"));
    for (const num of nums)
      if (num)
        num.textContent = `${Math.max(0, (parseInt(num.textContent as string, 10) || 0) + delta)}`;
  }
  function filtering(): boolean {
    return Boolean(
      search?.value.trim() || toolbar?.querySelector("input[name=tag],input[name=repo]"),
    );
  }
  function refresh(): void {
    const unstarred = (row: Row): boolean => view === "favorites" && row.dataset.favorite !== "1";
    for (const row of owned())
      row.hidden = Boolean(row._gone || row._match === false || unstarred(row));
    for (const row of $$<Row>(".draft-row.shared")) row.hidden = row._match === false;
    let shown = 0;
    for (const sec of $$("section.group")) {
      const count = $$(".draft-row", sec).filter((row) => !row.hidden).length;
      const num = $(".section-head .num", sec);
      if (num && !sec.dataset.shared) num.textContent = `${count}`;
      sec.hidden = !count || Boolean(sec.dataset.shared && filtering());
      if (!sec.dataset.shared) shown += count;
    }
    const shelf = $(".shelf");
    if (shelf) shelf.hidden = filtering() || !$$(".pin", shelf).some((pin) => !pin.hidden);
    let empty = $(".js-empty");
    if (!shown && !$(".empty:not(.js-empty)") && root) {
      if (!empty) {
        empty = el("div", { class: "empty js-empty" }, el("p", {}, "No drafts match."));
        (shelf || toolbar)?.after(empty);
      }
      empty.hidden = false;
    } else if (empty) empty.hidden = true;
    if (cursor?.hidden) setCursor(null);
    syncBulk();
  }

  // Favorites.
  function setFavorite(id: string, on: boolean): void {
    if (on) restorePin(id);
    for (const node of nodesFor(id)) {
      node.dataset.favorite = on ? "1" : "0";
      if (node.matches(".draft-row")) node.classList.toggle("fav", on);
      const form = $<HTMLFormElement>(".star-form", node);
      const button = form && $<HTMLButtonElement>("button", form);
      if (!form || !button) continue;
      const label = on ? "Remove from favorites" : "Add to favorites";
      form.action = form.action.replace(/\/(un)?favorite$/, on ? "/unfavorite" : "/favorite");
      button.textContent = on ? "★" : "☆";
      button.classList.toggle("on", on);
      button.setAttribute("aria-label", label);
      button.setAttribute("aria-pressed", String(on));
      button.title = label;
    }
    if (!on) unpin(id);
    refresh();
  }
  const pinSel = (id: string): string => `.pin[data-draft-id="${CSS.escape(id)}"]`;
  const unpinned = new Map<string, PinSlot>();
  function unpin(id: string): void {
    for (const pin of $$(pinSel(id))) {
      unpinned.set(id, { pin, parent: pin.parentNode as Node, next: pin.nextSibling });
      pin.remove();
    }
  }
  function restorePin(id: string): void {
    if ($(pinSel(id))) return;
    const saved = unpinned.get(id);
    unpinned.delete(id);
    const row = rowFor(id);
    if (saved?.parent.isConnected) {
      saved.pin.hidden = row?.dataset.archived === "1";
      saved.parent.insertBefore(
        saved.pin,
        saved.next?.parentNode === saved.parent ? saved.next : null,
      );
      return;
    }
    if (!row) return;
    const grid = $(".shelf-grid") || makeShelf();
    if (grid) grid.prepend(buildPin(row));
  }
  // The first star on the Active view adds the Favorites shelf.
  function makeShelf(): HTMLElement | null {
    if (view !== "active" || !toolbar) return null;
    const grid = el("div", { class: "shelf-grid" });
    const all = el(
      "a",
      { href: viewUrl("favorites") },
      "View all ",
      el("span", { class: "num" }, $('.tab[data-view="favorites"] .num')?.textContent || "0"),
    );
    const shelf = el(
      "section",
      { class: "shelf", "aria-label": "Favorites" },
      el("div", { class: "section-head" }, el("h2", {}, "Favorites"), all),
      grid,
    );
    ($(".facets") || toolbar).after(shelf);
    return grid;
  }
  function buildPin(row: Row): HTMLElement {
    const d = row.dataset;
    const pin = el("article", {
      class: "pin",
      "data-draft-id": d.draftId,
      "data-favorite": "1",
      "data-title": d.title,
      "data-share-url": d.shareUrl,
      "data-detail-url": d.detailUrl,
    });
    const meta = el("div", { class: "pin-meta" });
    const ver = $(".ver", row);
    if (ver) meta.append(ver.cloneNode(true));
    const tag = (d.tags || "").split(" ")[0];
    if (tag) meta.append(el("span", {}, tag));
    const title = el(
      "div",
      { class: "pin-title" },
      ...[...must(".row-title", row).childNodes].map((n) => n.cloneNode(true)),
    );
    const detail = safeUrl(d.detailUrl, { sameOrigin: true });
    pin.append(
      must(".star-form", row).cloneNode(true),
      el("div", { class: "pin-body" }, title, meta),
      el("a", { class: "details", ...(detail ? { href: detail } : {}) }, "Details"),
    );
    return pin;
  }
  const pending = new Set<string>();
  // The first visible element after `node` that stays on screen: a row, or the content below the shelf.
  function nextVisible(node: HTMLElement): HTMLElement | null {
    if (node.matches(".pin")) {
      let next = node.closest(".shelf")?.nextElementSibling as HTMLElement | null | undefined;
      while (next && (next.hidden || !next.getClientRects().length))
        next = next.nextElementSibling as HTMLElement | null;
      return next || null;
    }
    const rows = visibleRows().filter((r) => r !== node);
    return (
      rows.find((r) => node.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING) ||
      rows
        .reverse()
        .find((r) => node.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_PRECEDING) ||
      null
    );
  }
  async function toggleFavorite(id: string, trigger: Element | null = null): Promise<void> {
    const node = trigger?.closest?.<HTMLElement>(".draft-row, .pin") || nodesFor(id)[0];
    if (!node || pending.has(id)) return;
    const on = node.dataset.favorite !== "1";
    const live = rowFor(id)?.dataset.archived !== "1";
    // When the clicked item goes away, hold the next item in place.
    const leaves = !on && (node.matches(".pin") || view === "favorites");
    const anchor = leaves ? nextVisible(node) : node;
    pending.add(id);
    keep(anchor, () => {
      setFavorite(id, on);
      if (live) bump("favorites", on ? 1 : -1);
    });
    try {
      await post(`${base}/dashboard/drafts/${id}/${on ? "favorite" : "unfavorite"}`, {});
    } catch (err) {
      keep(anchor, () => {
        setFavorite(id, !on);
        if (live) bump("favorites", on ? -1 : 1);
      });
      fail(err);
    } finally {
      pending.delete(id);
    }
  }

  // Archive.
  function setArchived(row: Row, archived: boolean): void {
    const was = row.dataset.archived === "1";
    if (was === archived) return;
    row.dataset.archived = archived ? "1" : "0";
    row.classList.toggle("archived", archived);
    row._gone = row.dataset.archived !== row._home;
    const form = $<HTMLFormElement>(".archive-form", row);
    if (form) {
      form.action = form.action.replace(/\/(un)?archive$/, archived ? "/unarchive" : "/archive");
      must("button", form).textContent = archived ? "Unarchive" : "Archive";
    }
    const sign = archived ? -1 : 1;
    bump("active", sign);
    bump("archived", -sign);
    if (row.dataset.favorite === "1") bump("favorites", sign);
    if (+(row.dataset.versions as string) > 1) bump("living", sign);
    for (const pin of $$(`.pin[data-draft-id="${CSS.escape(idOf(row))}"]`)) pin.hidden = archived;
    if (archived) {
      const box = $<HTMLInputElement>(".row-select", row);
      if (box?.checked) {
        box.checked = false;
        syncBulk();
      }
    }
  }
  async function archiveRows(
    rowList: Array<Row>,
    archived: boolean,
    { undo = false }: { undo?: boolean } = {},
  ): Promise<void> {
    const rows = rowList.filter(
      (row) => (row.dataset.archived === "1") !== archived && !pending.has(idOf(row)),
    );
    if (!rows.length) return;
    const first = rows[0] as Row;
    const others = visibleRows().filter((r) => !rows.includes(r));
    const next =
      others.find((r) => first.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING) ||
      others
        .reverse()
        .find((r) => first.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_PRECEDING) ||
      null;
    const apply = (value: boolean): void =>
      keep(next, () => {
        rows.forEach((row) => setArchived(row, value));
        refresh();
      });
    const hadCursor = Boolean(cursor && rows.includes(cursor));
    rows.forEach((row) => pending.add(idOf(row)));
    apply(archived);
    if (hadCursor && next) setCursor(next);
    try {
      const action = archived ? "archive" : "unarchive";
      if (rows.length === 1) await post(`${base}/dashboard/drafts/${idOf(first)}/${action}`, {});
      else {
        const request: BulkRequest = { draftIds: rows.map((row) => idOf(row)), action };
        await post(`${base}/dashboard/bulk`, request);
      }
      const noun = rows.length === 1 ? `“${first.dataset.title}”` : `${rows.length} drafts`;
      toast(`${undo ? "Restored" : archived ? "Archived" : "Unarchived"} ${noun}`, {
        undo: undo ? null : () => archiveRows(rows, !archived, { undo: true }),
      });
    } catch (err) {
      apply(!archived);
      fail(err);
    } finally {
      rows.forEach((row) => pending.delete(idOf(row)));
    }
  }

  // Tags.
  function addTagPill(row: Row, tag: string): void {
    const tags = (row.dataset.tags || "").split(" ").filter(Boolean);
    if (tags.includes(tag)) return;
    row.dataset.tags = [...tags, tag].join(" ");
    row.dataset.s += ` ${tag}`;
    $(".suggest-form", row)?.remove();
    if (tags.length >= 3) return;
    const meta = must(".row-meta", row);
    const tagPills = $$(":scope > a.pill", meta).slice(0, tags.length);
    const pill = el(
      "a",
      { class: "pill", href: `${base}/dashboard?tag=${encodeURIComponent(tag)}` },
      tag,
    );
    // A new tag goes after the last tag pill, before the repo pill and the other chips.
    if (tagPills.length) tagPills.at(-1)?.after(pill);
    else meta.prepend(pill);
  }
  async function acceptSuggestion(form: HTMLFormElement): Promise<void> {
    const row = must<Row>(".draft-row", form.parentElement as HTMLElement).closest<Row>(
      ".draft-row",
    ) as Row;
    const tag = (form.elements.namedItem("add_tag") as HTMLInputElement).value;
    const holder = form.parentNode as Node;
    const after = form.nextSibling;
    const prevS = row.dataset.s;
    addTagPill(row, tag);
    try {
      const request: AddTagRequest = { add_tag: tag };
      await post(form.action, request);
      toast(`Tagged “${tag}”`);
    } catch (err) {
      row.dataset.tags = (row.dataset.tags || "")
        .split(" ")
        .filter((t) => t !== tag)
        .join(" ");
      row.dataset.s = prevS as string;
      $$<HTMLAnchorElement>(".row-meta > a.pill", row)
        .find((a) => a.textContent === tag)
        ?.remove();
      holder.insertBefore(form, after);
      fail(err);
    }
  }

  document.addEventListener("submit", (event) => {
    const form = event.target as HTMLFormElement;
    const item = form.closest<Row>(".draft-row, .pin");
    if (form === toolbar) {
      event.preventDefault();
      closeMenus();
      clearTimeout(timer);
      remoteSearch();
      return;
    }
    if (!item) return;
    if (form.matches(".star-form")) {
      event.preventDefault();
      toggleFavorite(idOf(item), item);
    } else if (form.matches(".archive-form")) {
      event.preventDefault();
      archiveRows([item], item.dataset.archived !== "1");
    } else if (form.matches(".suggest-form")) {
      event.preventDefault();
      acceptSuggestion(form);
    }
  });

  // Copy. The note names who can open the link, such as `only you can open it`.
  async function copyText(text: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const area = el("textarea", { readonly: "", style: "position:fixed;opacity:0" });
      area.value = text;
      document.body.append(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    }
  }
  async function copyUrl(url: string | undefined, note = ""): Promise<void> {
    if (!url) return;
    if (!(await copyText(url))) {
      toast("Copy failed. Select the URL and copy it by hand.", { error: true });
      return;
    }
    toast(note ? `Link copied · ${note}` : "Link copied");
  }
  document.addEventListener("click", (event) => {
    const button = tgt(event).closest(".copy-url");
    if (button) copyUrl(must(".draft-row", button.parentElement as HTMLElement).dataset.shareUrl);
  });

  // Share: the panel on a page, the summary on a draft page, and the sheet on the dashboard.
  // The server draws the panel. A JSON reply carries the same markup as `panelHtml`.
  const shareSel = (attr: string, id: string): string =>
    `[${attr}][data-draft-id="${CSS.escape(id)}"]`;
  const sharingUrl = (id: string, tail = ""): string =>
    `${base}/dashboard/drafts/${encodeURIComponent(id)}/sharing${tail}`;
  const grantsOf = (panel: HTMLElement): Array<Grant> =>
    $$(".sp-grant", panel).map((li) => ({
      type: li.dataset.type,
      value: li.dataset.value,
      role: li.dataset.role,
      name: $(".sp-name", li)?.textContent || li.dataset.value,
    }));
  const roomy = matchMedia("(min-width: 701px) and (min-height: 481px)");
  const small = matchMedia("(max-width: 700px), (max-height: 480px)");
  function revealShare(node: ParentNode): void {
    $$(".sp-copy", node).forEach((button) => {
      button.hidden = false;
    });
    if (typeof navigator.share === "function")
      $$(".sp-native", node).forEach((button) => {
        button.hidden = false;
      });
  }
  // The chips filter as the user types, so the browser list is not necessary.
  // The More row opens by itself on a wide and tall screen.
  function prepShare(panel: HTMLElement): void {
    revealShare(panel);
    $(".sp-add input[name=value]", panel)?.removeAttribute("list");
    const more = $<HTMLDetailsElement>(".sp-more", panel);
    if (more && !more.hidden && roomy.matches) more.open = true;
  }
  revealShare(document);
  $$("[data-share-panel]").forEach(prepShare);

  // The sheet: a bottom sheet on a phone, a right drawer on a wide screen, and two columns on a short screen.
  const sheet = el("dialog", {
    class: "share-sheet",
    "data-slot": "sheet",
    "aria-labelledby": "sharing-title",
  });
  sheet.addEventListener("click", (event) => {
    if (event.target === sheet) sheet.close();
  });
  let sheetFrom: HTMLElement | null = null;
  sheet.addEventListener("close", () => {
    // Toasts go into the sheet while it is open, because a modal dialog covers the page.
    document.body.append(toasts);
    $("[data-share-panel]", sheet)?.remove();
    document.documentElement.classList.remove("kb-open");
    if (sheetFrom?.isConnected) sheetFrom.focus();
    sheetFrom = null;
  });
  document.body.append(sheet);
  function decorate(panel: HTMLElement): void {
    if (!sheet.contains(panel)) return;
    const heading = $("#sharing-title", panel);
    if (heading && sheet.dataset.title && !$(".sheet-title", heading)) {
      heading.append(
        el(
          "span",
          { class: "sheet-title" },
          el("span", { "aria-hidden": "true" }, " · "),
          sheet.dataset.title,
        ),
      );
    }
    const close = el(
      "button",
      { type: "button", class: "sheet-close", "aria-label": "Close" },
      "×",
    );
    close.addEventListener("click", () => sheet.close());
    $(".sp-head", panel)?.append(close);
  }
  function fromHtml(html: string): HTMLElement {
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    return tpl.content.firstElementChild as HTMLElement;
  }
  // Only the newest open request draws the sheet. An older reply that comes back late does nothing.
  let sheetSeq = 0;
  async function openSheet(link: HTMLAnchorElement | null | undefined): Promise<void> {
    const href = link && safeUrl(link.href, { sameOrigin: true });
    if (!link || !href) return;
    const url = new URL(href);
    url.searchParams.set("format", "json");
    const mine = ++sheetSeq;
    let data: ShareReply;
    try {
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        credentials: "same-origin",
      });
      data = await res.json();
      if (!res.ok || !data.ok || !data.panelHtml) throw new Error("No panel.");
    } catch {
      if (mine === sheetSeq) location.assign(href);
      return;
    }
    if (mine !== sheetSeq) return;
    palette.close();
    help.close();
    sheetFrom = link;
    sheet.dataset.title =
      link.closest<HTMLElement>(".draft-row, .pin, [data-share-summary]")?.dataset.title || "";
    $("[data-share-panel]", sheet)?.remove();
    const panel = fromHtml(data.panelHtml);
    if (!queues.get(panel.dataset.draftId as string)?.running)
      remember(panel.dataset.draftId as string, data);
    sheet.prepend(panel);
    decorate(panel);
    prepShare(panel);
    sheet.append(toasts);
    if (!sheet.open) sheet.showModal();
    sheet.scrollTop = 0;
    $("#sharing-title", sheet)?.focus();
  }

  // A reply patches each `data-part` region in place. The Add form, the open More row, and the scroll stay.
  // Focus goes back to the same control, or to the heading when that control is gone.
  function focusKey(panel: HTMLElement): (() => Element | null | undefined) | null {
    const node = document.activeElement as HTMLElement | null;
    if (!node || !panel.contains(node) || node.closest(".sp-add, .sp-actions, .sp-head"))
      return null;
    if (node.closest(".sp-access")) return () => $(".sp-access select", panel);
    if (node.closest(".sp-ws")) return () => $(".sp-ws button[aria-pressed=true]", panel);
    const li = node.closest<HTMLElement>(".sp-grant");
    if (li) {
      return () =>
        $$(".sp-grant", panel)
          .find(
            (item) =>
              item.dataset.type === li.dataset.type && item.dataset.value === li.dataset.value,
          )
          ?.querySelector(".sp-role-trigger");
    }
    const chips = $$(".sp-suggest .chip", panel);
    const at = chips.indexOf(node);
    if (at >= 0)
      return () => {
        const next = $$(".sp-suggest .chip", panel);
        return next[Math.min(at, next.length - 1)];
      };
    return null;
  }
  const PARTS = ["audience", "access", "grants", "suggest"];
  function patchShare(panel: HTMLElement, fresh: HTMLElement): void {
    for (const name of ["shareUrl", "copyNote", "workspace", "visibility"])
      panel.dataset[name] = fresh.dataset[name] || "";
    const scrolled = [panel, sheet, ...$$(".sp-col", panel)].map((node): [HTMLElement, number] => [
      node,
      node.scrollTop,
    ]);
    for (const part of PARTS) {
      const now = $(`[data-part="${part}"]`, panel);
      const next = $(`[data-part="${part}"]`, fresh);
      if (now && next) now.replaceWith(next);
    }
    const more = $('[data-part="more"]', panel);
    const nextMore = $('[data-part="more"]', fresh);
    if (more && nextMore) {
      more.hidden = nextMore.hidden;
      more.replaceChildren(...nextMore.childNodes);
    }
    const open = $(".sp-open", panel);
    const nextOpen = $(".sp-open", fresh);
    if (open && nextOpen) open.setAttribute("href", nextOpen.getAttribute("href") as string);
    else if (open) open.remove();
    else if (nextOpen) $(".sp-url", panel)?.before(nextOpen);
    const url = $<HTMLInputElement>(".sp-url", panel);
    if (url) url.value = panel.dataset.shareUrl as string;
    const list = $(".sp-add datalist", panel);
    const nextList = $(".sp-add datalist", fresh);
    if (list && nextList) list.replaceChildren(...nextList.childNodes);
    revealShare(panel);
    filterPicks(panel);
    for (const [node, top] of scrolled) node.scrollTop = top;
  }
  function applyShare(id: string, data: ShareReply, active: HTMLElement | null | undefined): void {
    for (const panel of $$(shareSel("data-share-panel", id))) {
      const key = panel === active ? focusKey(panel) : null;
      patchShare(panel, fromHtml(data.panelHtml));
      if (key)
        ((key() || $("#sharing-title", panel)) as HTMLElement | null)?.focus({
          preventScroll: true,
        });
    }
    for (const box of $$(shareSel("data-share-summary", id))) {
      box.dataset.copyNote = data.copyNote || "";
      const text = $(".sp-audience-text", box);
      if (text) text.textContent = data.audienceSummary ? `${data.audienceSummary}.` : "";
      const dot = $(".sp-audience .dot", box);
      if (dot) dot.className = `dot vis-${data.visibility}`;
      const scope = $(".badge.scope", box);
      if (scope) scope.textContent = data.visibility;
    }
    for (const row of $$(`.draft-row[data-draft-id="${CSS.escape(id)}"]`)) {
      const ws = $(".badge.ws", row);
      const scope = $(".badge.scope", row);
      if (ws) ws.textContent = data.workspace;
      if (scope) scope.textContent = data.visibility;
      for (const dot of $$(".vis .dot, a.share-link .dot", row))
        dot.className = `dot vis-${data.visibility}`;
    }
  }

  // The suggestion chips: the server picks come first. Typing shows the first six matches from the directory.
  function pickChip(tpl: HTMLElement, option: HTMLOptionElement): HTMLElement {
    const form = tpl.cloneNode(true) as HTMLElement;
    const name = option.textContent || option.value;
    const count = option.dataset.count;
    must<HTMLInputElement>("input[name=type]", form).value = option.dataset.type || "email";
    must<HTMLInputElement>("input[name=value]", form).value = option.value;
    const button = must("button", form);
    button.title = `Add ${option.value} as a viewer`;
    button.dataset.s = `${name} ${option.value}`.toLowerCase();
    button.replaceChildren(
      el("span", { "aria-hidden": "true" }, "+"),
      ` ${name}`,
      ...(count ? [" ", el("span", { class: "num" }, `· ${count}`)] : []),
    );
    return form;
  }
  function filterPicks(panel: PickPanel): void {
    const input = $<HTMLInputElement>(".sp-add input[name=value]", panel);
    const strip = $<Strip>(".sp-suggest", panel);
    const list = $(".sp-add datalist", panel);
    if (!input || !strip || !list) return;
    if (!strip._server) strip._server = [...strip.children];
    const tpl =
      panel._pickTpl || (panel._pickTpl = $(".sp-pick", panel)?.cloneNode(true) as HTMLElement);
    const q = input.value.trim().toLowerCase();
    if (!q || !tpl) {
      strip.replaceChildren(...strip._server);
      strip.hidden = false;
      return;
    }
    const hits = $$<HTMLOptionElement>("option", list)
      .filter((o) => `${o.textContent} ${o.value}`.toLowerCase().includes(q))
      .slice(0, 6);
    strip.replaceChildren(...hits.map((o) => pickChip(tpl, o)));
    strip.hidden = !hits.length;
    strip.scrollLeft = 0;
  }
  document.addEventListener("input", (event) => {
    const input = tgt(event).closest?.("[data-share-panel] .sp-add input[name=value]");
    if (input) filterPicks(input.closest("[data-share-panel]") as PickPanel);
  });

  // Each draft has one queue of share changes, so the replies come back in order.
  // A new access or workspace change replaces a waiting change of the same kind.
  // The last change that the user picks is always the one that the server keeps.
  type GrantRef = { readonly type?: string | undefined; readonly value?: string | undefined };
  const grantKey = (grant: GrantRef): string =>
    `${grant.type}:${(grant.value || "").toLowerCase()}`;
  const sameKey = (a: GrantRef) => (b: GrantRef) => grantKey(a) === grantKey(b);
  const known = new Map<string, Known>();
  const queues = new Map<string, Queue>();
  function remember(id: string, data: ShareReply): void {
    known.set(id, {
      visibility: data.visibility,
      workspace: data.workspace,
      grants: (data.grants || []).map((g) => ({
        type: g.type,
        value: g.value,
        role: g.role,
        name: g.displayName || g.value,
      })),
    });
  }
  function knownOf(id: string, panel: HTMLElement | null | undefined): Known {
    if (!known.has(id) && panel) {
      known.set(id, {
        visibility: panel.dataset.visibility,
        workspace: panel.dataset.workspace,
        grants: grantsOf(panel),
      });
    }
    return known.get(id) || { grants: [] };
  }
  function enqueue(id: string, task: ShareTask): void {
    let q = queues.get(id);
    if (!q) {
      q = { tasks: [], running: false };
      queues.set(id, q);
    }
    const last = q.tasks[q.tasks.length - 1];
    if (task.kind && last && last.kind === task.kind && !last.undoOf && !task.undoOf)
      Object.assign(last, task);
    else q.tasks.push(task);
    if (!q.running) drain(id, q);
  }
  async function drain(id: string, q: Queue): Promise<void> {
    q.running = true;
    while (q.tasks.length) {
      const task = q.tasks.shift() as ShareTask;
      try {
        await runShare(id, task, q);
      } catch (err) {
        // A newer change failed after an older one was saved. Draw the saved state.
        if (task.saved) applyShare(id, task.saved, null);
        fail(err);
      }
    }
    q.running = false;
  }
  function undoTask(id: string, tail: string, body: ShareRequest): () => void {
    return () =>
      enqueue(id, { kind: (tail ? "" : Object.keys(body)[0]) as string, tail, body, undoOf: true });
  }
  async function runShare(id: string, task: ShareTask, q: Queue): Promise<void> {
    const { kind, tail, body } = task;
    const field = kind as "workspace" | "visibility";
    const active = task.panel?.isConnected
      ? task.panel
      : $(shareSel("data-share-panel", id), task.scope || document);
    const now = knownOf(id, active);
    const before = task.carry || now;
    if (!task.undoOf && !task.carry) {
      if (kind && body[kind] === now[field]) return;
      const old = tail === "/grants" && body.type ? now.grants.find(sameKey(body)) : null;
      if (old && old.role === body.role) return;
    }
    const nextPath = active?.dataset.next;
    const data = await post<ShareReply>(sharingUrl(id, tail), {
      ...body,
      ...(nextPath ? { next: nextPath } : {}),
    });
    remember(id, data);
    // The Add field empties after a save, unless the user typed something new while it was sent.
    if (task.input?.isConnected && task.input.value.trim() === task.clearIf) task.input.value = "";
    const next = q.tasks[0];
    if (kind && next?.kind === kind && !next.undoOf) {
      // A newer change of the same kind waits. It draws the panel, and its Undo goes back to this state.
      next.carry = before;
      next.saved = data;
      return;
    }
    applyShare(id, data, active);
    if (task.undoOf) {
      toast("Undone");
      return;
    }
    let note = "";
    let undo: Undo = null;
    const after = (known.get(id) as Known).grants;
    if (kind === "workspace" || kind === "visibility") {
      if (before[field] !== data[field]) undo = undoTask(id, "", { [kind]: before[field] });
    } else if (tail === "/revoke") {
      const old = before.grants.find(sameKey(body));
      note = `Removed ${old?.name || body.value}`;
      if (old) undo = undoTask(id, "/grants", { type: old.type, value: old.value, role: old.role });
    } else {
      // A grant with no type can match a person who has access. So compare the grants from the reply.
      const changed = after.find((g) =>
        before.grants.some((b) => sameKey(b)(g) && b.role !== g.role),
      );
      const added = after.find((g) => !before.grants.some(sameKey(g)));
      if (changed) {
        const old = before.grants.find(sameKey(changed)) as Grant;
        note = `${changed.name} can now ${changed.role === "editor" ? "edit" : "view"}`;
        undo = undoTask(id, "/grants", { type: old.type, value: old.value, role: old.role });
      } else if (added) {
        note = `Added ${added.name}`;
        undo = undoTask(id, "/revoke", { type: added.type, value: added.value });
      } else note = "Access saved";
    }
    toast(note || `${data.audienceSummary}.`, { undo });
  }
  function shareSubmit(
    panel: HTMLElement,
    form: HTMLFormElement,
    submitter: HTMLButtonElement | HTMLInputElement | null,
  ): void {
    const id = idOf(panel);
    const body = Object.fromEntries(new FormData(form)) as Record<string, string>;
    if (submitter?.name) body[submitter.name] = submitter.value;
    delete body.csrf;
    const kind = form.matches(".sp-ws")
      ? "workspace"
      : form.matches(".sp-access")
        ? "visibility"
        : "";
    const tail = kind ? "" : form.matches(".sp-x") ? "/revoke" : "/grants";
    const input = form.matches(".sp-add, .sp-pick")
      ? $<HTMLInputElement>(".sp-add input[name=value]", panel)
      : null;
    const clearIf = input ? input.value.trim() : "";
    enqueue(id, {
      kind,
      tail,
      body,
      panel,
      input,
      clearIf,
      scope: sheet.contains(panel) ? sheet : document,
    });
  }
  document.addEventListener("submit", (event) => {
    const form = event.target as HTMLFormElement;
    const panel = form.closest?.<HTMLElement>("[data-share-panel]");
    if (!panel) return;
    event.preventDefault();
    const menu = form.closest<HTMLDetailsElement>("details.sp-role-menu");
    if (menu) {
      menu.open = false;
      $("summary", menu)?.focus();
    }
    shareSubmit(panel, form, event.submitter as HTMLButtonElement | HTMLInputElement | null);
  });
  document.addEventListener("change", (event) => {
    const select = tgt(event).closest?.<HTMLSelectElement>("[data-share-panel] .sp-access select");
    if (select) (select.form as HTMLFormElement).requestSubmit();
  });

  // The role menu: one is open at a time. An outside click, Escape, or a choice closes it.
  // It opens up when there is no room below it in the panel.
  const openRoleMenus = (): Array<HTMLDetailsElement> =>
    $$<HTMLDetailsElement>("details.sp-role-menu[open]");
  function placeMenu(menu: HTMLElement): void {
    const pop = $(".sp-menu", menu);
    if (!pop) return;
    pop.classList.remove("up");
    const frame = [
      menu.closest(".sp-col"),
      menu.closest("dialog"),
      menu.closest("[data-share-panel]"),
    ].find(
      (node) =>
        node &&
        (node.matches("[data-share-panel]") || getComputedStyle(node).overflowY !== "visible"),
    ) as Element;
    const box = frame.getBoundingClientRect();
    const bottom = Math.min(box.bottom, window.visualViewport?.height ?? innerHeight);
    const below = pop.getBoundingClientRect();
    if (
      below.bottom > bottom &&
      menu.getBoundingClientRect().top - below.height - 4 >= Math.max(box.top, 0)
    )
      pop.classList.add("up");
  }
  document.addEventListener(
    "toggle",
    (event) => {
      const menu = event.target as HTMLDetailsElement;
      if (!menu.matches?.("details.sp-role-menu") || !menu.open) return;
      for (const other of openRoleMenus()) if (other !== menu) other.open = false;
      placeMenu(menu);
    },
    true,
  );
  document.addEventListener("click", (event) => {
    for (const menu of openRoleMenus()) if (!menu.contains(event.target as Node)) menu.open = false;
  });
  document.addEventListener(
    "keydown",
    (event) => {
      const menu = event.key === "Escape" && openRoleMenus()[0];
      if (!menu) return;
      event.preventDefault();
      event.stopPropagation();
      menu.open = false;
      $("summary", menu)?.focus();
    },
    true,
  );
  sheet.addEventListener("cancel", (event) => {
    const menu = openRoleMenus().find((node) => sheet.contains(node));
    if (!menu) return;
    event.preventDefault();
    menu.open = false;
  });

  // The keyboard: --vvh and --vvt follow the visual viewport. On a small or short screen,
  // typing in the Add field hides the controls above it, so the field and the chips stay in view.
  const vv = window.visualViewport;
  let vvFrame = 0;
  let kbTimer = 0;
  function syncViewport(): void {
    if (vvFrame) return;
    vvFrame = requestAnimationFrame(() => {
      vvFrame = 0;
      const html = document.documentElement;
      const height = vv ? vv.height : innerHeight;
      html.style.setProperty("--vvh", `${Math.round(height)}px`);
      html.style.setProperty("--vvt", `${Math.round(vv ? vv.offsetTop : 0)}px`);
      const typing = Boolean(document.activeElement?.closest?.("[data-share-panel] .sp-add"));
      if (typing && (small.matches || height < 420)) {
        window.clearTimeout(kbTimer);
        html.classList.add("kb-open");
      }
      // Wait before the controls come back, so a tap on a chip lands before the layout moves.
      else if (!typing && html.classList.contains("kb-open")) {
        window.clearTimeout(kbTimer);
        kbTimer = window.setTimeout(() => {
          if (!document.activeElement?.closest?.("[data-share-panel] .sp-add")) {
            html.classList.remove("kb-open");
            openRoleMenus().forEach(placeMenu);
          }
        }, 250);
      }
    });
  }
  vv?.addEventListener("resize", syncViewport);
  vv?.addEventListener("scroll", syncViewport);
  document.addEventListener("focusin", (event) => {
    if (tgt(event).closest?.("[data-share-panel] .sp-add")) syncViewport();
  });
  document.addEventListener("focusout", (event) => {
    if (tgt(event).closest?.("[data-share-panel] .sp-add")) syncViewport();
  });

  document.addEventListener("click", (event) => {
    const box = tgt(event).closest?.<HTMLElement>("[data-share-panel], [data-share-summary]");
    if (tgt(event).closest(".sp-copy") && box) {
      copyUrl(box.dataset.shareUrl, box.dataset.copyNote);
      return;
    }
    if (tgt(event).closest(".sp-native") && box) {
      if (!box.dataset.shareUrl) return;
      const title =
        (sheet.contains(box) && sheet.dataset.title) || box.dataset.title || document.title;
      navigator.share({ title, url: box.dataset.shareUrl }).catch((err) => {
        if (err?.name !== "AbortError") fail(err);
      });
      return;
    }
    const link = tgt(event).closest<HTMLAnchorElement>("a.share-link[data-draft-id]");
    if (
      !link ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    openSheet(link);
  });
  const shareLink = (row: HTMLElement | null | undefined): HTMLAnchorElement | null | undefined =>
    row && $<HTMLAnchorElement>("a.share-link[data-draft-id]", row);

  // Search: an instant local filter, then a full-text search on the server.
  let timer = 0;
  let seq = 0;
  const OPERATORS = /[:"()*]|(^|\s)-|\b(OR|AND|NOT)\b/;
  function localFilter(): void {
    const box = search as HTMLInputElement;
    const q = box.value.trim().toLowerCase();
    if (OPERATORS.test(box.value)) return;
    const words = q.split(/\s+/).filter(Boolean);
    for (const row of $$<Row>(".draft-row"))
      row._match = words.every((w) => (row.dataset.s || "").includes(w));
    refresh();
  }
  function params(): URLSearchParams {
    const out = new URLSearchParams();
    for (const [key, value] of new FormData(toolbar as HTMLFormElement)) {
      if (
        value &&
        !(key === "group" && value === "time") &&
        !(key === "view" && value === "active")
      )
        out.set(key, value as string);
    }
    return out;
  }
  function snippet(html: string): DocumentFragment | null {
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    const out = document.createDocumentFragment();
    for (const node of tpl.content.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) out.append(node.textContent as string);
      else if (
        node.nodeName === "MARK" &&
        !(node as Element).attributes.length &&
        [...node.childNodes].every((c) => c.nodeType === Node.TEXT_NODE)
      ) {
        out.append(el("mark", {}, node.textContent as string));
      } else return null;
    }
    return out;
  }
  function setDesc(row: Row, draft: SearchDraft): void {
    const main = must(".row-main", row);
    const old = $(".row-desc", main);
    let next: HTMLElement | null =
      (row._desc?.cloneNode(true) as HTMLElement | undefined) ||
      (draft.description ? el("p", { class: "row-desc" }, draft.description) : null);
    const marked = draft.snippet ? snippet(String(draft.snippet)) : null;
    if (draft.snippet) {
      next = el("p", { class: "row-desc" });
      if (marked) next.append(marked);
      else next.textContent = draft.description || "";
    }
    if (old) old.replaceWith(...(next ? [next] : []));
    else if (next) main.append(next);
  }
  async function remoteSearch(): Promise<void> {
    syncBadge();
    const mine = ++seq;
    const qs = params().toString();
    const page = `${base}/dashboard${qs ? `?${qs}` : ""}`;
    let state: SearchReply;
    try {
      const res = await fetch(`${base}/dashboard?${qs ? `${qs}&` : ""}format=json`, {
        headers: { Accept: "application/json" },
        credentials: "same-origin",
      });
      state = await res.json();
      if (!res.ok || !state.ok) throw new Error(state.error || "Search failed.");
    } catch (err) {
      if (mine === seq) fail(err);
      return;
    }
    if (mine !== seq) return;
    // An archived row is gone from this view. If the server still lists it, load the page.
    const rows = new Map(
      $$<Row>("section.group:not([data-shared]) .draft-row")
        .filter((row) => !row._gone)
        .map((row): [string, Row] => [idOf(row), row]),
    );
    if (state.view !== view || state.drafts.some((d) => !rows.has(d.draftId))) {
      location.assign(page);
      return;
    }
    const order = new Map(state.drafts.map((d, i): [string, number] => [d.draftId, i]));
    for (const [id, row] of rows) {
      row._match = order.has(id);
      if (row._match) setDesc(row, state.drafts[order.get(id) as number] as SearchDraft);
    }
    for (const row of $$<Row>("section.group[data-shared] .draft-row")) row._match = true;
    for (const list of $$("section.group:not([data-shared]) .list")) {
      [...list.children]
        .sort(
          (a, b) =>
            (order.get((a as HTMLElement).dataset.draftId as string) ?? 1e9) -
            (order.get((b as HTMLElement).dataset.draftId as string) ?? 1e9),
        )
        .forEach((row) => list.append(row));
    }
    syncSort(state);
    syncLinks();
    refresh();
    history.replaceState(history.state, "", page);
  }
  // Links that the server built for the old query get the new one.
  function syncLinks(): void {
    const tb = toolbar as HTMLFormElement;
    const q = (search as HTMLInputElement).value.trim();
    for (const a of $$<HTMLAnchorElement>(
      "a.dir, .facets a.pill, .sheet-facets a.pill, .row-meta > a.pill",
    )) {
      const u = new URL(a.href, location.origin);
      if (q) u.searchParams.set("q", q);
      else u.searchParams.delete("q");
      a.href = u.href;
    }
    const qs = params();
    const show = ["q", "tag", "repo"].some((k) => qs.get(k));
    ["q", "tag", "repo"].forEach((k) => qs.delete(k));
    let clear = $<HTMLAnchorElement>("a.clear", tb);
    if (show && !clear)
      ($(".filters-sheet", tb) || tb).append((clear = el("a", { class: "clear" }, "Clear")));
    if (clear) {
      clear.hidden = !show;
      clear.href = `${base}/dashboard${qs.size ? `?${qs}` : ""}`;
    }
  }
  function syncSort(state: SearchReply): void {
    const select = $<HTMLSelectElement>("#dash-sort");
    if (!select) return;
    let relevance = [...select.options].find((o) => o.textContent === "Relevance");
    if (state.ranked && !relevance)
      select.prepend((relevance = el("option", { value: "relevance" }, "Relevance")));
    if (!state.ranked && relevance) relevance.remove();
    const updated = [...select.options].find((o) => o.textContent === "Updated");
    if (updated) updated.value = state.ranked ? "updated" : "";
    for (const option of select.options)
      option.selected = (option.value || "updated") === state.sort;
  }
  if (search && toolbar) {
    const tb = toolbar;
    search.addEventListener("input", () => {
      localFilter();
      clearTimeout(timer);
      timer = window.setTimeout(remoteSearch, 180);
    });
    for (const select of $$<HTMLSelectElement>("select", tb))
      select.addEventListener("change", () => {
        syncBadge();
        tb.submit();
      });
  }

  // The views and filters menus are details elements. Close them on an outside click or Escape.
  const MENUS = "details.views-more[open], details.filters-menu[open]";
  function closeMenus(except?: Element | null): void {
    for (const menu of $$<HTMLDetailsElement>(MENUS)) if (menu !== except) menu.open = false;
  }
  document.addEventListener("click", (event) => {
    const inside = tgt(event).closest?.("details.views-more, details.filters-menu, .filters-sheet");
    const menu = inside?.matches(".filters-sheet") ? inside.previousElementSibling : inside;
    closeMenus(menu);
  });
  // The badge counts the filters that differ from the defaults, the same as the server.
  function syncBadge(): void {
    const summary = toolbar && $(".filters-menu > summary", toolbar);
    if (!toolbar || !summary) return;
    const value = (name: string): string =>
      (toolbar.elements.namedItem(name) as HTMLInputElement | RadioNodeList | null)?.value || "";
    const sort = value("sort");
    const dir = value("dir");
    const count = [
      !["", "updated", "relevance"].includes(sort),
      Boolean(dir) && dir !== (sort === "title" ? "asc" : "desc"),
      !["", "time"].includes(value("group")),
      Boolean(value("tag")),
      Boolean(value("repo")),
    ].filter(Boolean).length;
    let badge = $(".filters-count", summary);
    if (count && !badge) summary.append((badge = el("span", { class: "filters-count" })));
    if (badge) {
      badge.hidden = !count;
      badge.textContent = String(count);
    }
    summary.setAttribute("aria-label", count ? `Filters, ${count} active` : "Filters");
  }

  // Selection and the bulk bar.
  const bar = el("div", {
    class: "float bulk-bar",
    role: "region",
    "aria-label": "Bulk actions",
    hidden: "",
  });
  const barCount = el("span", { class: "count" });
  const tagInput = el("input", {
    type: "text",
    name: "tag",
    placeholder: "Add tag",
    "aria-label": "Tag to add",
    maxlength: "40",
  });
  const tagForm = el(
    "form",
    {},
    tagInput,
    el("button", { class: "secondary sm", type: "submit" }, "Apply"),
  );
  const barButton = (label: string, fn: () => unknown): HTMLButtonElement => {
    const b = el("button", { class: "ghost sm", type: "button" }, label);
    b.addEventListener("click", fn);
    return b;
  };
  const archiveButton = barButton("Archive", () => {
    const rows = selected();
    archiveRows(rows, !rows.every((row) => row.dataset.archived === "1"));
  });
  bar.append(
    barCount,
    barButton("Star", () => bulk("favorite")),
    barButton("Unstar", () => bulk("unfavorite")),
    archiveButton,
    tagForm,
    barButton("Clear", () => clearSelection()),
  );
  tagForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const tag = tagInput.value.trim().toLowerCase();
    if (tag)
      bulk("add_tag", tag).then((ok) => {
        if (ok) tagInput.value = "";
      });
  });
  if (root) document.body.append(bar);
  const selected = (): Array<Row> =>
    owned().filter((row) => !row.hidden && $<HTMLInputElement>(".row-select", row)?.checked);
  function syncBulk(): void {
    const rows = selected();
    for (const row of owned())
      row.classList.toggle("selected", Boolean($<HTMLInputElement>(".row-select", row)?.checked));
    bar.hidden = !rows.length;
    document.body.classList.toggle("has-bulk", rows.length > 0);
    if (coarse.matches)
      for (const row of owned()) {
        const box = $(".row-select", row);
        if (box) box.hidden = !rows.length;
      }
    barCount.textContent = `${rows.length} selected`;
    archiveButton.textContent =
      rows.length && rows.every((row) => row.dataset.archived === "1") ? "Unarchive" : "Archive";
  }
  function clearSelection(): void {
    $$<HTMLInputElement>(".row-select").forEach((box) => {
      box.checked = false;
    });
    syncBulk();
  }
  async function bulk(action: BulkAction, tag?: string): Promise<boolean> {
    const rows = selected();
    if (!rows.length) return false;
    try {
      const request: BulkRequest = { draftIds: rows.map((row) => idOf(row)), action, tag };
      const data = await post<BulkReply>(`${base}/dashboard/bulk`, request);
      keep(rows[0], () => {
        for (const d of data.drafts) {
          const row = rowFor(d.draftId);
          if (row && (row.dataset.favorite === "1") !== d.favorite) {
            setFavorite(d.draftId, d.favorite);
            if (!d.archived) bump("favorites", d.favorite ? 1 : -1);
          }
          if (row && tag) addTagPill(row, tag);
        }
      });
      const verbs: Partial<Record<BulkAction, string>> = {
        favorite: "Starred",
        unfavorite: "Unstarred",
        add_tag: `Tagged “${tag}”:`,
      };
      toast(`${verbs[action] || "Changed"} ${data.count} draft${data.count === 1 ? "" : "s"}`);
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  }
  let anchor: Row | null = null;
  function toggleBox(row: Row | null | undefined, range: boolean): void {
    const box = row && $<HTMLInputElement>(".row-select", row);
    if (!box) return;
    const value = !box.checked;
    const rows = visibleRows();
    if (range && anchor && rows.includes(anchor)) {
      const [a, b] = [rows.indexOf(anchor), rows.indexOf(row)].sort((x, y) => x - y) as [
        number,
        number,
      ];
      rows.slice(a, b + 1).forEach((r) => {
        const c = $<HTMLInputElement>(".row-select", r);
        if (c) c.checked = value;
      });
    } else box.checked = value;
    anchor = row;
    syncBulk();
  }
  document.addEventListener("click", (event) => {
    const box = tgt(event).closest<HTMLInputElement>(".row-select");
    if (!box) return;
    const row = box.closest<Row>(".draft-row");
    if (event.shiftKey) {
      box.checked = !box.checked;
      toggleBox(row, true);
    } else {
      anchor = row;
      syncBulk();
    }
  });
  let press: Press | null = null;
  const endPress = (): void => {
    if (press) clearTimeout(press.timer);
    press = null;
  };
  document.addEventListener("pointerdown", (event) => {
    endPress();
    const row =
      event.pointerType === "touch" &&
      tgt(event).closest?.<Row>(".draft-row[data-draft-id]:not(.shared)");
    if (!row || tgt(event).closest("button, input, select, summary, .share-link")) return;
    const held: Press = { x: event.clientX, y: event.clientY };
    press = held;
    held.timer = window.setTimeout(() => {
      press = { fired: true };
      toggleBox(row, false);
      navigator.vibrate?.(10);
    }, 500);
  });
  document.addEventListener("pointermove", (event) => {
    if (press && !press.fired) {
      if (Math.hypot(event.clientX - (press.x as number), event.clientY - (press.y as number)) > 10)
        endPress();
    }
  });
  document.addEventListener("pointercancel", endPress);
  document.addEventListener("pointerup", () => {
    if (press && !press.fired) endPress();
    else if (press)
      setTimeout(() => {
        if (press?.fired) press = null;
      }, 400);
  });
  // The click and menu that follow a long press do nothing.
  document.addEventListener(
    "click",
    (event) => {
      if (!press?.fired) return;
      press = null;
      event.preventDefault();
      event.stopPropagation();
    },
    true,
  );
  document.addEventListener("contextmenu", (event) => {
    if (press?.fired) event.preventDefault();
  });

  // The row cursor.
  let cursor: Row | null = null;
  function setCursor(row: Row | null): void {
    if (cursor) delete cursor.dataset.cursor;
    cursor = row;
    if (row) {
      row.dataset.cursor = "1";
      row.scrollIntoView({ block: "nearest" });
    }
  }
  function move(step: number): void {
    const rows = visibleRows();
    if (!rows.length) return;
    const at = cursor ? rows.indexOf(cursor) : -1;
    setCursor(
      rows[
        at < 0
          ? step > 0
            ? 0
            : rows.length - 1
          : Math.min(rows.length - 1, Math.max(0, at + step))
      ] as Row,
    );
  }
  const focused = (): Row | null =>
    cursor || document.activeElement?.closest?.<Row>(".draft-row") || null;

  // Dialogs: the command palette and the shortcut list.
  function dialog(cls: string, label: string): HTMLDialogElement {
    const node = el("dialog", { class: cls, "aria-label": label });
    node.addEventListener("click", (event) => {
      if (event.target === node) node.close();
    });
    document.body.append(node);
    return node;
  }
  const palette = dialog("palette", "Command palette");
  const palInput = el("input", {
    type: "text",
    role: "combobox",
    "aria-expanded": "true",
    "aria-controls": "pal-list",
    "aria-autocomplete": "list",
    placeholder: "Type a command or draft title…",
    "aria-label": "Command",
  });
  const palList = el("ul", { id: "pal-list", role: "listbox" });
  palette.append(palInput, palList);
  let items: Array<Command> = [];
  let shown: Array<Command> = [];
  let active = 0;
  const go = (url: string) => (): void => location.assign(url);
  const viewUrl = (key: string): string =>
    $<HTMLAnchorElement>(`.tab[data-view="${key}"]`)?.href ||
    `${base}/dashboard${key === "active" ? "" : `?view=${key}`}`;
  function commands(): Array<Command> {
    const out: Array<Command> = [];
    const row = focused();
    if (row && !row.matches(".shared")) {
      out.push({
        label: `${row.dataset.favorite === "1" ? "Unstar" : "Star"} focused draft`,
        hint: "F",
        run: () => toggleFavorite(idOf(row), row),
      });
      out.push({
        label: `${row.dataset.archived === "1" ? "Unarchive" : "Archive"} focused draft`,
        hint: "E",
        run: () => archiveRows([row], row.dataset.archived !== "1"),
      });
    }
    if (row?.dataset.shareUrl)
      out.push({ label: "Copy share URL", hint: "C", run: () => copyUrl(row.dataset.shareUrl) });
    if (shareLink(row))
      out.push({ label: "Share focused draft…", hint: "S", run: () => openSheet(shareLink(row)) });
    const seen = new Set<string | undefined>();
    for (const node of $$(".draft-row, .pin")) {
      const d = node.dataset;
      if (seen.has(d.draftId) || !d.shareUrl) continue;
      seen.add(d.draftId);
      out.push({
        label: d.title || "Untitled",
        hint: d.detailUrl ? "↵ open · ⇧↵ details" : "Open",
        run: (shift) => (shift && d.detailUrl ? openDetail(d.detailUrl) : openShare(d.shareUrl)),
      });
    }
    // Share commands come after the open commands, so a title search opens the draft first.
    const sharing = new Set<string | undefined>();
    for (const node of owned()) {
      const link = shareLink(node);
      if (!link || sharing.has(node.dataset.draftId)) continue;
      sharing.add(node.dataset.draftId);
      out.push({
        label: `Share ${node.dataset.title || "Untitled"}…`,
        hint: "Share",
        run: () => openSheet(link),
      });
    }
    (
      [
        ["active", "Active"],
        ["favorites", "Favorites"],
        ["living", "Living"],
        ["shared", "Shared"],
        ["archived", "Archived"],
      ] as const
    ).forEach(([key, name], i) =>
      out.push({ label: `View: ${name}`, hint: String(i + 1), run: go(viewUrl(key)) }),
    );
    for (const pill of $$<HTMLAnchorElement>(".facets a.pill"))
      out.push({
        label: `${pill.dataset.facet === "repo" ? "Repo" : "Tag"}: ${(pill.firstChild as ChildNode).textContent}`,
        hint: "Filter",
        run: go(pill.href),
      });
    for (const [id, word] of [
      ["dash-sort", "Sort by"],
      ["dash-group", "Group by"],
    ] as const) {
      const select = $<HTMLSelectElement>(`#${id}`);
      for (const option of select ? select.options : []) {
        out.push({
          label: `${word} ${option.textContent}`,
          hint: word.split(" ")[0] as string,
          run: () => {
            (select as HTMLSelectElement).value = option.value;
            (toolbar as HTMLFormElement).submit();
          },
        });
      }
    }
    for (const theme of ["dark", "light", "system"] as const)
      out.push({
        label: `Theme: ${theme.charAt(0).toUpperCase()}${theme.slice(1)}`,
        hint: "Theme",
        run: () => setTheme(theme),
      });
    out.push({ label: "CLI setup", hint: "Page", run: go(`${base}/cli/auth`) });
    out.push({ label: "Keyboard shortcuts", hint: "?", run: () => help.showModal() });
    return out;
  }
  function renderPalette(): void {
    const words = palInput.value.toLowerCase().split(/\s+/).filter(Boolean);
    shown = items
      .filter((item) => words.every((w) => item.label.toLowerCase().includes(w)))
      .slice(0, 60);
    active = Math.min(active, Math.max(0, shown.length - 1));
    palList.replaceChildren(
      ...shown.map((item, i) => {
        const li = el(
          "li",
          { role: "option", id: `pal-${i}`, "aria-selected": String(i === active) },
          el("span", {}, item.label),
          el("small", { class: "muted" }, item.hint),
        );
        li.addEventListener("click", () => choose(i, false));
        li.addEventListener("mousemove", () => {
          if (active !== i) {
            active = i;
            mark();
          }
        });
        return li;
      }),
    );
    if (!shown.length)
      palList.append(
        el("li", { class: "none", role: "option", "aria-disabled": "true" }, "No matches"),
      );
    mark();
  }
  function mark(): void {
    $$("li[role=option]", palList).forEach((li, i) =>
      li.setAttribute("aria-selected", String(i === active && shown.length > 0)),
    );
    if (shown.length) palInput.setAttribute("aria-activedescendant", `pal-${active}`);
    else palInput.removeAttribute("aria-activedescendant");
    $(`#pal-${active}`)?.scrollIntoView({ block: "nearest" });
  }
  function choose(i: number, shift: boolean): void {
    const item = shown[i];
    if (!item) return;
    palette.close();
    item.run(shift);
  }
  function openPalette(): void {
    if (palette.open) return;
    help.close();
    items = commands();
    palInput.value = "";
    active = 0;
    renderPalette();
    palette.showModal();
    palInput.focus();
  }
  palInput.addEventListener("input", () => {
    active = 0;
    renderPalette();
  });
  palInput.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (shown.length) {
        active = (active + (event.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length;
        mark();
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(active, event.shiftKey);
    }
  });

  const help = dialog("shortcuts", "Keyboard shortcuts");
  const keys: Array<[string, string]> = [
    [isMac ? "⌘ K" : "Ctrl K", "Command palette"],
    ["/", "Search"],
    ["j k or ↓ ↑", "Move between drafts"],
    ["Enter", "Open the share URL"],
    ["o", "Open details"],
    ["f", "Star or unstar"],
    ["e", "Archive or unarchive"],
    ["z", "Undo"],
    ["c", "Copy the share URL"],
    ["s", "Share"],
    ["x", "Select"],
    ["Shift x", "Select a range"],
    ["1 – 5", "Switch view"],
    ["?", "This list"],
    ["Esc", "Close or clear"],
  ];
  const closeHelp = el("button", { class: "secondary sm", type: "button" }, "Close");
  closeHelp.addEventListener("click", () => help.close());
  help.append(
    el("h2", {}, "Keyboard shortcuts"),
    el("dl", {}, ...keys.flatMap(([k, v]) => [el("dt", {}, el("kbd", {}, k)), el("dd", {}, v)])),
    el("div", { class: "actions" }, closeHelp),
  );

  // Keyboard.
  const TYPING =
    'textarea,select,[contenteditable=""],[contenteditable=true],input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit])';
  document.addEventListener("keydown", (event) => {
    const key = event.key;
    const menu = key === "Escape" && !$("dialog[open]") && $<HTMLDetailsElement>(MENUS);
    if (menu) {
      event.preventDefault();
      menu.open = false;
      must("summary", menu).focus();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && key.toLowerCase() === "k") {
      event.preventDefault();
      if (palette.open) palette.close();
      else openPalette();
      return;
    }
    if (
      $("dialog[open]") ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.defaultPrevented
    )
      return;
    const target = tgt(event);
    if (target.closest?.(TYPING)) {
      if (key === "Escape" && target === search) {
        if (search.value) {
          search.value = "";
          search.dispatchEvent(new Event("input"));
        } else search.blur();
      }
      return;
    }
    const row = focused();
    const ownedRow = row && !row.matches(".shared") ? row : null;
    const handlers: Record<string, (() => unknown) | undefined> = {
      "/": () => search?.focus(),
      j: () => move(1),
      ArrowDown: () => move(1),
      k: () => move(-1),
      ArrowUp: () => move(-1),
      Enter: () => openShare(row?.dataset.shareUrl),
      o: () => openDetail(row?.dataset.detailUrl),
      f: () => ownedRow && toggleFavorite(idOf(ownedRow), ownedRow),
      e: () => ownedRow && archiveRows([ownedRow], ownedRow.dataset.archived !== "1"),
      z: runUndo,
      c: () => copyUrl(row?.dataset.shareUrl),
      s: () => openSheet(shareLink(ownedRow)),
      x: () => toggleBox(ownedRow, false),
      X: () => toggleBox(ownedRow, true),
      "?": () => help.showModal(),
      Escape: () => {
        if (selected().length) clearSelection();
        else setCursor(null);
      },
    };
    ["active", "favorites", "living", "shared", "archived"].forEach((v, i) => {
      handlers[String(i + 1)] = () => location.assign(viewUrl(v));
    });
    const fn = handlers[key];
    if (!fn || (key === "Enter" && target.closest?.("a,button,summary"))) return;
    if ((key === "ArrowDown" || key === "ArrowUp") && !root) return;
    event.preventDefault();
    fn();
  });
  document.addEventListener("focusin", (event) => {
    const row = tgt(event).closest?.<Row>(".draft-row");
    if (row && row !== cursor) {
      if (cursor) delete cursor.dataset.cursor;
      cursor = row;
      row.dataset.cursor = "1";
    }
  });

  // Connect: Copy buttons on each card, and a countdown for the one-time code. The page works without them.
  for (const button of $$(".copy-text-button")) {
    button.hidden = false;
    button.addEventListener("click", async () => {
      const text = $$("pre.copy-text", button.closest(".copy-card") as HTMLElement).find(
        (node) => node.getClientRects().length,
      );
      if (!text) return;
      if (await copyText(text.textContent as string)) {
        button.textContent = "Copied";
        setTimeout(() => {
          button.textContent = "Copy";
        }, 2000);
        toast("Copied");
      } else toast("Copy failed. Select the text and copy it by hand.", { error: true });
    });
  }
  const minted = $(".connect-minted[data-expires]");
  if (minted) {
    const clock = $(".connect-timer time", minted);
    const ends = Date.parse(minted.dataset.expires as string);
    let ticker: number | undefined;
    const tick = (): void => {
      const left = Math.max(0, Math.round((ends - Date.now()) / 1000));
      if (clock)
        clock.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
      if (left > 0) return;
      minted.classList.add("expired");
      const note = $(".expired-note", minted);
      if (note) note.hidden = false;
      sync();
      clearInterval(ticker);
    };
    // After expiry only the browser-approval prompt still works, because it has no code.
    const browser = $<HTMLInputElement>("#connect-browser-approval", minted);
    const sync = (): void => {
      const expired = minted.classList.contains("expired");
      for (const button of $$<HTMLButtonElement>(".copy-text-button", minted)) {
        button.disabled = expired && !(browser?.checked && button.closest("#connect-agent"));
      }
    };
    browser?.addEventListener("change", sync);
    if (Number.isFinite(ends)) {
      ticker = window.setInterval(tick, 1000);
      tick();
    }
  }
}
