/**
 * Video embeds. Only two services load, each from one host: YouTube from
 * `www.youtube-nocookie.com` and Vimeo from `player.vimeo.com`. A document holds a play button.
 * The frame loads only when the reader presses it. The artifact CSP names the same two hosts in
 * `frame-src`, and nothing else may be framed.
 */
import { escapeHtml } from "./markdown.ts";

export type EmbedService = "youtube" | "vimeo";

export type EmbedParse =
  | { readonly kind: "ok"; readonly service: EmbedService; readonly id: string }
  | { readonly kind: "error"; readonly message: string };

/** The frame hosts. The CSP `frame-src` for a `doc` lists exactly these. */
export const EMBED_HOSTS: Readonly<Record<EmbedService, string>> = {
  youtube: "https://www.youtube-nocookie.com",
  vimeo: "https://player.vimeo.com",
};

const YOUTUBE_ID = /^[A-Za-z0-9_-]{6,20}$/u;
const VIMEO_ID = /^\d{6,12}$/u;

/** True when `id` is a well-formed id for `service`. */
export const isEmbedId = (service: EmbedService, id: string): boolean =>
  (service === "vimeo" ? VIMEO_ID : YOUTUBE_ID).test(id);

/** The frame address for an embed, or `undefined` when the id is malformed. */
export const embedSrc = (service: EmbedService, id: string): string | undefined => {
  if (!isEmbedId(service, id)) {
    return undefined;
  }
  return service === "vimeo"
    ? `${EMBED_HOSTS.vimeo}/video/${id}`
    : `${EMBED_HOSTS.youtube}/embed/${id}?autoplay=1`;
};

export const embedLabel = (service: EmbedService): string =>
  service === "vimeo" ? "Vimeo" : "YouTube";

const NOT_SUPPORTED = "That is not a supported YouTube or Vimeo link.";

const idFrom = (url: URL): { readonly service: EmbedService; readonly id: string } | undefined => {
  const host = url.hostname.toLowerCase();
  if (host === "youtu.be" || host.endsWith(".youtu.be")) {
    return { service: "youtube", id: url.pathname.split("/")[1] ?? "" };
  }
  if (host === "youtube.com" || host.endsWith(".youtube.com")) {
    const fromPath = /\/(?:embed|shorts|live)\/([^/]+)/u.exec(url.pathname)?.[1];
    return { service: "youtube", id: url.searchParams.get("v") ?? fromPath ?? "" };
  }
  if (host === "vimeo.com" || host.endsWith(".vimeo.com")) {
    return {
      service: "vimeo",
      id: /(?:video\/)?(\d{6,12})(?:\/|$)/u.exec(url.pathname)?.[1] ?? "",
    };
  }
  return undefined;
};

/** Read a pasted video address. Only `https:` links to YouTube and Vimeo pass. */
export const parseEmbedUrl = (input: string): EmbedParse => {
  const url = URL.canParse(input.trim()) ? new URL(input.trim()) : undefined;
  if (url === undefined) {
    return { kind: "error", message: "Enter a YouTube or Vimeo URL." };
  }
  if (url.protocol !== "https:") {
    return { kind: "error", message: NOT_SUPPORTED };
  }
  const found = idFrom(url);
  if (found === undefined || !isEmbedId(found.service, found.id)) {
    return { kind: "error", message: NOT_SUPPORTED };
  }
  return { kind: "ok", service: found.service, id: found.id };
};

/** The saved form of an embed: a play button, with no frame. */
export const embedFigureHtml = (service: EmbedService, id: string): string => {
  const label = embedLabel(service);
  return (
    `<figure class="media-embed size-medium" data-embed="${service}" data-id="${escapeHtml(id)}">` +
    `<button class="embed-button" type="button"><b>▶</b><small>Play on ${label}<br>Loads from ${label} only when you choose.</small></button>` +
    "<figcaption></figcaption></figure><p><br></p>"
  );
};
