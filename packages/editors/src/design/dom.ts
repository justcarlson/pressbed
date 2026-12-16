/// <reference lib="dom" />
/** A small builder for the parts of the page that the editor draws by hand. */

type Attributes = Readonly<Record<string, string | boolean | undefined>>;

export const make = <K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  attributes: Attributes = {},
  ...children: ReadonlyArray<Node | string>
): HTMLElementTagNameMap[K] => {
  const el = doc.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === true) {
      el.setAttribute(name, "");
    } else if (value !== undefined && value !== false) {
      el.setAttribute(name, value);
    }
  }
  el.append(...children);
  return el;
};

/** Run `run` on a native event, whatever its target; a handler never leaks its result. */
export const on = <K extends keyof HTMLElementEventMap>(
  el: HTMLElement,
  type: K,
  run: (event: HTMLElementEventMap[K]) => void,
): void => {
  el.addEventListener(type, run);
};
