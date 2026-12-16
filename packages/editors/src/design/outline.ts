/// <reference lib="dom" />
/**
 * The frame around the selection. It moves when something says the selection moved: the canvas
 * pans or zooms, the layout changes, the selection changes, the selected thing is resized, or its
 * board is edited. Each of those is an event, so nothing polls and nothing waits for a frame. In a
 * preview and for a viewer there is nothing to show, so the frame stays hidden and no observer
 * is made.
 */
export interface Outline {
  /** Frame `target`, a node inside the board `watch` (a shadow root or the board's own element). */
  readonly track: (target: Element | undefined, watch: Node | undefined) => void;
  /** Put the frame back over the target now. */
  readonly update: () => void;
  readonly dispose: () => void;
}

export interface OutlineOptions {
  readonly pick: HTMLElement;
  readonly view: HTMLElement;
  /** Only an editor sees a frame, and not in a preview. */
  readonly active: boolean;
}

export const createOutline = (options: OutlineOptions): Outline => {
  const { pick, view, active } = options;
  let target: Element | undefined;
  let resize: ResizeObserver | undefined;
  let mutate: MutationObserver | undefined;

  const hide = (): void => {
    pick.hidden = true;
  };
  hide();

  const update = (): void => {
    if (!active || target === undefined || !target.isConnected) {
      hide();
      return;
    }
    const box = target.getBoundingClientRect();
    const frame = view.getBoundingClientRect();
    pick.hidden = false;
    pick.style.left = `${box.left - frame.left}px`;
    pick.style.top = `${box.top - frame.top}px`;
    pick.style.width = `${box.width}px`;
    pick.style.height = `${box.height}px`;
  };

  const stop = (): void => {
    resize?.disconnect();
    mutate?.disconnect();
    resize = undefined;
    mutate = undefined;
  };

  const track = (next: Element | undefined, watch: Node | undefined): void => {
    stop();
    target = next;
    if (!active || next === undefined) {
      hide();
      return;
    }
    if (typeof ResizeObserver !== "undefined") {
      resize = new ResizeObserver(update);
      resize.observe(next);
    }
    if (watch !== undefined && typeof MutationObserver !== "undefined") {
      mutate = new MutationObserver(update);
      mutate.observe(watch, {
        attributes: true,
        childList: true,
        characterData: true,
        subtree: true,
      });
    }
    update();
  };

  if (active) {
    view.addEventListener("scroll", update);
  }
  return {
    track,
    update,
    dispose: () => {
      stop();
      view.removeEventListener("scroll", update);
    },
  };
};
