/**
 * Zero-dependency, offline, certified declarative interactivity runtime for Pressbed UI pages.
 * Supports tabs, filters, live input bindings with safe arithmetic expressions, and sortable tables.
 * Zero eval, new Function, network, storage, cookies, or dynamic import calls.
 */

type Root = Document | HTMLElement;

const N = Number;
const FIN = N.isFinite;
const ARR = Array.from;
const QA = <T extends Element = HTMLElement>(p: ParentNode, s: string): Array<T> =>
  ARR(p.querySelectorAll<T>(s));
const Q = <T extends Element = HTMLElement>(p: ParentNode, s: string): T | null =>
  p.querySelector<T>(s);
const GA = (el: Element, k: string): string | null => el.getAttribute(k);
const SA = (el: Element, k: string, v: string): void => el.setAttribute(k, v);
const HA = (el: Element, k: string): boolean => el.hasAttribute(k);
const DS = (el: HTMLElement): DOMStringMap => el.dataset;
const ON = (el: EventTarget, t: string, fn: (ev: Event) => void): void =>
  el.addEventListener(t, fn);
const LOW = (s?: string): string => (s ?? "").trim().toLowerCase();
const BTN = (el: Element): void => {
  if (el.tagName === "BUTTON" && !HA(el, "type")) SA(el, "type", "button");
};
const TABS_SEEN = new WeakSet<Element>();
const FILTER_SEEN = new WeakSet<Element>();
const BIND_SEEN = new WeakSet<Element>();
const SORT_SEEN = new WeakSet<Element>();
const ONCE = (seen: WeakSet<Element>, el: Element): boolean =>
  seen.has(el) ? false : (seen.add(el), true);
const F = "false";
const T = "true";
const A_ALL = "all";
const A_SORT = "aria-sort";
const A_SEL = "aria-selected";
const A_PRS = "aria-pressed";
const S_TABS = "[data-pb-tabs]";
const S_FG = "[data-pb-filter-group]";
const S_FVAL = "data-pb-filter-value";
const S_ITEM = "[data-pb-item]";
const S_NONE = "data-pb-sort-none";

const parseNum = (raw: string): number => {
  const s = raw
    .trim()
    .replaceAll("\u2212", "-")
    .replace(/[,$€£\s%]/gu, "");
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu.test(s)) return NaN;
  const v = N(s);
  return FIN(v) ? v : NaN;
};

const fmtOut = (raw: string | number, fmt?: string): string => {
  if (!fmt) {
    return typeof raw === "number" ? (FIN(raw) ? String(Math.round(raw * 1e6) / 1e6) : "—") : raw;
  }
  const n = typeof raw === "number" ? raw : raw.trim() ? N(raw) : NaN;
  if (!FIN(n)) return typeof raw === "number" ? "—" : raw;
  const o: Intl.NumberFormatOptions | undefined =
    fmt === "currency"
      ? { style: fmt, currency: "USD" }
      : fmt === "percent"
        ? { style: fmt, maximumFractionDigits: 2 }
        : fmt === "number"
          ? { maximumFractionDigits: 2 }
          : undefined;
  return o ? new Intl.NumberFormat("en-US", o).format(n) : String(n);
};

const evalExpr = (expr: string, vals: ReadonlyMap<string, string>): number => {
  let i = 0;
  const n = expr.length;
  const ws = () => {
    while (i < n && /\s/.test(expr[i] ?? "")) i++;
  };
  const atom = (d: number): number => {
    if (d > 64) return NaN;
    ws();
    const c = expr[i] ?? "";
    if (c === "(") {
      i++;
      const v = add(d + 1);
      ws();
      return expr[i++] === ")" ? v : NaN;
    }
    const s = i;
    if (/[0-9.]/.test(c)) {
      while (i < n && /[0-9.]/.test(expr[i] ?? "")) i++;
      const v = N(expr.slice(s, i));
      return FIN(v) ? v : NaN;
    }
    if (/[A-Za-z_]/.test(c)) {
      while (i < n && /\w/.test(expr[i] ?? "")) i++;
      const raw = vals.get(expr.slice(s, i));
      const v = raw && raw.trim() ? N(raw) : NaN;
      return FIN(v) ? v : NaN;
    }
    return NaN;
  };
  const unary = (d: number): number => {
    if (d > 64) return NaN;
    ws();
    const c = expr[i];
    return c === "+" || c === "-" ? (i++, c === "-" ? -unary(d + 1) : unary(d + 1)) : atom(d);
  };
  const mul = (d: number): number => {
    let a = unary(d);
    while (i < n) {
      ws();
      const op = expr[i];
      if (op !== "*" && op !== "/" && op !== "%") break;
      i++;
      const b = unary(d);
      a = op === "*" ? a * b : b ? (op === "/" ? a / b : a % b) : NaN;
    }
    return a;
  };
  const add = (d: number): number => {
    let a = mul(d);
    while (i < n) {
      ws();
      const op = expr[i];
      if (op !== "+" && op !== "-") break;
      i++;
      const b = mul(d);
      a = op === "+" ? a + b : a - b;
    }
    return a;
  };
  const r = add(0);
  ws();
  return i === n && FIN(r) ? r : NaN;
};

const initTabs = (root: Root): void => {
  QA(root, S_TABS).forEach((box, ci) => {
    if (!ONCE(TABS_SEEN, box)) return;
    const tabs = QA(box, "[data-pb-tab]").filter((el) => el.closest(S_TABS) === box);
    const panels = QA(box, "[data-pb-panel]").filter((el) => el.closest(S_TABS) === box);
    if (!tabs.length) return;
    const pm = new Map<string, HTMLElement>();
    for (const p of panels) {
      pm.set(DS(p).pbPanel ?? "", p);
      SA(p, "role", "tabpanel");
    }
    const list = tabs[0]?.parentElement;
    if (list && !HA(list, "role")) SA(list, "role", "tablist");
    tabs.forEach((t, ti) => {
      BTN(t);
      SA(t, "role", "tab");
      t.id ||= `pb-tab-${ci}-${ti}`;
      const p = pm.get(DS(t).pbTab ?? "");
      if (p) {
        p.id ||= `pb-panel-${ci}-${ti}`;
        SA(t, "aria-controls", p.id);
        SA(p, "aria-labelledby", t.id);
      }
    });
    const pick = (id: string, focus?: boolean) => {
      for (const t of tabs) {
        const sel = (DS(t).pbTab ?? "") === id;
        SA(t, A_SEL, sel ? T : F);
        t.tabIndex = sel ? 0 : -1;
        if (sel && focus) t.focus();
      }
      for (const p of panels) p.hidden = (DS(p).pbPanel ?? "") !== id;
    };
    const start =
      tabs.find((t) => GA(t, A_SEL) === T) ??
      tabs.find((t) => {
        const p = pm.get(DS(t).pbTab ?? "");
        return p && !p.hidden;
      }) ??
      tabs[0];
    if (start) pick(DS(start).pbTab ?? "");
    tabs.forEach((t, idx) => {
      ON(t, "click", () => pick(DS(t).pbTab ?? ""));
      ON(t, "keydown", (ev) => {
        const k = (ev as KeyboardEvent).key;
        const next =
          k === "ArrowRight"
            ? (idx + 1) % tabs.length
            : k === "ArrowLeft"
              ? (idx - 1 + tabs.length) % tabs.length
              : k === "Home"
                ? 0
                : k === "End"
                  ? tabs.length - 1
                  : -1;
        if (next >= 0) {
          ev.preventDefault();
          const el = tabs[next];
          if (el) pick(DS(el).pbTab ?? "", true);
        }
      });
    });
  });
};

const matchTok = (it: HTMLElement, tok: string): boolean => {
  if (!tok || tok === A_ALL) return true;
  const tags = DS(it).pbTags;
  return tags !== undefined
    ? tags
        .toLowerCase()
        .split(/[\s,]+/)
        .includes(tok)
    : (it.textContent ?? "").toLowerCase().includes(tok);
};

const initFilters = (root: Root): void => {
  const groups = new Map<string, Array<HTMLElement>>();
  for (const el of QA(root, "[data-pb-filter]")) {
    const g = DS(el).pbFilter ?? "";
    const list = groups.get(g) ?? [];
    list.push(el);
    groups.set(g, list);
  }
  for (const [g, ctrls] of groups) {
    const btns = ctrls.filter((el) => HA(el, S_FVAL));
    const sels = ctrls.filter((el): el is HTMLSelectElement => el.tagName === "SELECT");
    const inps = ctrls.filter(
      (el): el is HTMLInputElement =>
        (el.tagName === "INPUT" || el.tagName === "TEXTAREA") && !HA(el, S_FVAL),
    );
    const hosts = QA(root, S_FG).filter((el) => (DS(el).pbFilterGroup ?? "") === g);
    const items = () =>
      hosts.length
        ? hosts.flatMap((h) => QA(h, S_ITEM))
        : QA(root, S_ITEM).filter((el) => !el.closest(S_FG));
    const initBtn = btns.find((b) => GA(b, A_PRS) === T);
    let tag = initBtn ? LOW(DS(initBtn).pbFilterValue) : "";
    if (tag === A_ALL) tag = "";
    const sync = () => {
      for (const b of btns) {
        const v = LOW(DS(b).pbFilterValue);
        SA(b, A_PRS, (tag ? v === tag : !v || v === A_ALL) ? T : F);
      }
    };
    const apply = () => {
      const qs = inps.map((el) => LOW(el.value)).filter(Boolean);
      const sv = sels.map((el) => LOW(el.value)).filter((v) => v && v !== A_ALL);
      for (const it of items()) {
        const hay = `${DS(it).pbTags ?? ""} ${it.textContent ?? ""}`.toLowerCase();
        it.hidden = !(
          qs.every((q) => hay.includes(q)) &&
          sv.every((v) => matchTok(it, v)) &&
          matchTok(it, tag)
        );
      }
    };
    for (const b of btns) {
      if (!ONCE(FILTER_SEEN, b)) continue;
      BTN(b);
      ON(b, "click", () => {
        const v = LOW(DS(b).pbFilterValue);
        tag = !v || v === A_ALL || tag === v ? "" : v;
        sync();
        apply();
      });
    }
    for (const el of inps) {
      if (ONCE(FILTER_SEEN, el)) {
        ON(el, "input", apply);
        ON(el, "change", apply);
      }
    }
    for (const el of sels) if (ONCE(FILTER_SEEN, el)) ON(el, "change", apply);
    if (btns.length) sync();
    apply();
  }
};

const initBindings = (root: Root): void => {
  const inps = QA<HTMLInputElement | HTMLSelectElement>(
    root,
    "input[data-pb-bind],select[data-pb-bind]",
  );
  const outs = QA(root, "[data-pb-out]");
  const exprs = QA(root, "[data-pb-expr]");
  if (!inps.length && !outs.length && !exprs.length) return;
  const render = () => {
    const vals = new Map<string, string>();
    for (const el of inps) {
      const k = DS(el).pbBind ?? "";
      const inp = el.tagName === "INPUT" ? (el as HTMLInputElement) : undefined;
      const v =
        inp?.type === "checkbox"
          ? inp.checked
            ? "1"
            : "0"
          : inp?.type === "radio"
            ? inp.checked
              ? inp.value
              : undefined
            : el.value;
      if (k && v !== undefined) vals.set(k, v);
    }
    for (const o of outs) o.textContent = fmtOut(vals.get(DS(o).pbOut ?? "") ?? "", DS(o).pbFormat);
    for (const e of exprs) {
      e.textContent = fmtOut(evalExpr(DS(e).pbExpr ?? "", vals), DS(e).pbFormat);
    }
  };
  for (const el of inps) {
    if (ONCE(BIND_SEEN, el)) {
      ON(el, "input", render);
      ON(el, "change", render);
    }
  }
  render();
};

const initSort = (root: Root): void => {
  for (const tbl of QA<HTMLTableElement>(root, "table[data-pb-sort]")) {
    if (!ONCE(SORT_SEEN, tbl)) continue;
    const row = Q(tbl, "thead tr");
    if (!row) continue;
    const ths = QA<HTMLTableCellElement>(row, "th");
    ths.forEach((th, idx) => {
      if (HA(th, S_NONE)) return;
      if (!HA(th, A_SORT)) SA(th, A_SORT, "none");
      let btn = Q<HTMLButtonElement>(th, "button");
      if (!btn) {
        btn = document.createElement("button");
        btn.type = "button";
        SA(btn, "data-pb-sort-btn", "");
        while (th.firstChild) btn.append(th.firstChild);
        th.append(btn);
      }
      const col = th.cellIndex >= 0 ? th.cellIndex : idx;
      ON(btn, "click", () => {
        const body = Q(tbl, "tbody");
        if (!body) return;
        const dir = GA(th, A_SORT) === "ascending" ? -1 : 1;
        for (const o of ths) if (!HA(o, S_NONE)) SA(o, A_SORT, "none");
        SA(th, A_SORT, dir > 0 ? "ascending" : "descending");
        const rows = QA<HTMLTableRowElement>(body, ":scope > tr").map((r, ri) => {
          const cell =
            r.cells?.[col] ?? QA<HTMLTableCellElement>(r, ":scope > td,:scope > th")[col];
          const text = (cell ? (DS(cell).pbSortValue ?? cell.textContent ?? "") : "").trim();
          return { r, ri, text, num: parseNum(text) };
        });
        const filled = rows.filter((x) => x.text);
        const isNum = filled.length > 0 && filled.every((x) => FIN(x.num));
        rows.sort((a, b) =>
          !a.text && !b.text
            ? a.ri - b.ri
            : !a.text
              ? 1
              : !b.text
                ? -1
                : (isNum
                    ? (a.num - b.num) * dir
                    : a.text.localeCompare(b.text, undefined, {
                        numeric: true,
                        sensitivity: "base",
                      }) * dir) || a.ri - b.ri,
        );
        for (const x of rows) body.append(x.r);
      });
    });
  }
};

/** Bind certified declarative Pressbed interactivity controls within `root`. */
export const initPbInteractive = (root: Root = document): void => {
  initTabs(root);
  initFilters(root);
  initBindings(root);
  initSort(root);
};

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    ON(document, "DOMContentLoaded", () => initPbInteractive(document));
  } else {
    initPbInteractive(document);
  }
}
