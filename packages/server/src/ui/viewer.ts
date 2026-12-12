/**
 * `/f/<ref>`: one file. A stage on the left (player, zoomable image, live site or a file card) and
 * an inspector on the right. Below 1024px the inspector stacks under the stage like a drawer.
 */
import type { Html } from "effect/ui/html";
import {
  Badge,
  Button,
  Icon,
  type IconName,
  Input,
  LinkButton,
  PbSelect,
  PbTabs,
} from "../design-system/index.ts";
import { middleTruncate } from "./detail.ts";
import { type Model, Msg, SPEEDS, ZOOMS } from "./messages.ts";
import {
  type Chrome,
  durationLabel,
  exactBytes,
  exactTime,
  humanSize,
  isProcessing,
  MANIFEST_PAGE,
  relativeAge,
  resolutionLabel,
  type ViewerData,
} from "./model.ts";
import { alertOf, NEW_TAB } from "./share.ts";

type H = Html.H<Msg>;

const aria = (value: boolean): "true" | "false" => (value ? "true" : "false");

type Shape = "video" | "audio" | "image" | "site" | "archive" | "file";

/** What the stage draws, from the kind and the MIME type. */
export const shapeOf = (viewer: ViewerData): Shape =>
  viewer.kind === "site"
    ? "site"
    : viewer.mimeType.startsWith("video/")
      ? "video"
      : viewer.mimeType.startsWith("audio/")
        ? "audio"
        : viewer.mimeType.startsWith("image/")
          ? "image"
          : viewer.archive
            ? "archive"
            : "file";

const SHAPE_ICONS: Readonly<Record<Shape, IconName>> = {
  video: "film",
  audio: "music",
  image: "image",
  site: "globe",
  archive: "package",
  file: "file",
};

const agoOf = (stamp: string, now: number): string => {
  const age = relativeAge(stamp, now);
  return age === "now" ? "just now" : /^\d/u.test(age) ? `${age} ago` : age;
};

const PIPELINE_LABELS: Readonly<Record<string, string>> = {
  queued: "Queued",
  running: "Working",
  done: "Done",
  failed: "Failed",
};

// ---------------------------------------------------------------------------------------------
// Stage
// ---------------------------------------------------------------------------------------------

const speedBar = (h: H, model: Model) =>
  h.div.class("pb-player-bar").children(
    h.span.class("pb-field-label").children("Speed"),
    PbSelect(h, {
      key: "speed",
      open: model.openSelect === "speed",
      value: String(model.speed),
      items: SPEEDS.map((speed) => ({ value: String(speed), label: `${speed}×` })),
      label: "Playback speed",
      onOpenChange: (open) => Msg.SetSelect({ key: "speed", open }),
      onPick: (value) => {
        const speed = Number(value);
        return Number.isFinite(speed) && speed > 0 ? Msg.ChoseSpeed({ speed }) : undefined;
      },
    }),
  );

const video = (h: H, model: Model, viewer: ViewerData) =>
  h.div.class("pb-stage-frame pb-stage-video").children(
    h.video
      .class("pb-player")
      .attrs({
        controls: "",
        preload: "metadata",
        playsinline: "",
        src: viewer.rawUrl,
        "aria-label": viewer.title,
        ...(viewer.posterUrl === "" ? {} : { poster: viewer.posterUrl }),
      })
      .prop("playbackRate", model.speed),
    speedBar(h, model),
  );

const audio = (h: H, model: Model, viewer: ViewerData) =>
  h.div.class("pb-stage-frame pb-stage-audio").children(
    h.div
      .class("pb-stage-icon")
      .children(
        viewer.posterUrl === ""
          ? Icon(h, "music", { size: 40 })
          : h.img.class("pb-stage-cover").attrs({ src: viewer.posterUrl, alt: "" }),
      ),
    h.audio
      .class("pb-player pb-player-audio")
      .attrs({
        controls: "",
        preload: "metadata",
        src: viewer.rawUrl,
        "aria-label": viewer.title,
      })
      .prop("playbackRate", model.speed),
    speedBar(h, model),
  );

const image = (h: H, model: Model, viewer: ViewerData) =>
  h.div.class("pb-stage-frame pb-stage-image").children(
    h.div
      .class("pb-zoom-bar")
      .attr("role", "group")
      .attr("aria-label", "Zoom")
      .children(
        ZOOMS.map((zoom) =>
          Button(h, { size: "sm", onPress: Msg.SetZoom({ zoom }) })
            .key(`zoom-${zoom}`)
            .class("pb-choice")
            .attr("aria-pressed", aria(model.zoom === zoom))
            .children(`${zoom}%`),
        ),
      ),
    h.div
      .class("pb-zoom")
      .attrs({
        "data-zoom": String(model.zoom),
        tabindex: "0",
        "aria-label": `${viewer.title}, zoomable`,
      })
      .children(h.img.class("pb-zoom-img").attrs({ src: viewer.rawUrl, alt: viewer.title })),
  );

const site = (h: H, model: Model, viewer: ViewerData) =>
  h.div.class("pb-stage-frame pb-stage-site").children(
    viewer.siteUrl !== "" && model.siteState !== "failed"
      ? h.iframe
          .key("site-frame")
          .class("pb-site-frame")
          .attrs({
            src: viewer.siteUrl,
            title: `${viewer.title}, live preview`,
            loading: "lazy",
            sandbox: "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox",
            referrerpolicy: "no-referrer",
          })
          // No `load` handler: a refused connection fires `load` for the browser's error page.
          // The probe in the app's subscriptions says whether the site is up.
          .on("error", Msg.SiteFailed())
      : viewer.shotUrl !== ""
        ? h.div.class("pb-site-fallback").children(
            h.img
              .class("pb-site-shot")
              .attrs({ src: viewer.shotUrl, alt: `${viewer.title}, screenshot` }),
            h.p
              .class("pb-muted pb-site-note")
              .attr("role", "status")
              .children(
                viewer.siteUrl === ""
                  ? "The live site is not open to this view. This is its saved screenshot."
                  : "The live site did not load. This is its saved screenshot.",
              ),
            viewer.siteUrl === ""
              ? undefined
              : Button(h, { size: "sm", onPress: Msg.RetriedSite() })
                  .attr("data-action", "retry-site")
                  .children("Try the live site"),
          )
        : h.div.class("pb-site-fallback pb-site-empty").children(
            Icon(h, "globe", { size: 40 }),
            h.p
              .class("pb-muted pb-site-note")
              .attr("role", "status")
              .children(
                viewer.siteUrl === ""
                  ? "No preview yet. The files are listed on the right."
                  : "The live site did not load, and it has no saved screenshot.",
              ),
            viewer.siteUrl === ""
              ? undefined
              : Button(h, { size: "sm", onPress: Msg.RetriedSite() })
                  .attr("data-action", "retry-site")
                  .children("Try the live site"),
          ),
  );

/** The first names of an archive, as a monospace tree preview. */
const tree = (h: H, viewer: ViewerData) =>
  viewer.files.length === 0
    ? undefined
    : h.ul
        .class("pb-tree")
        .attr("aria-label", "Archive contents")
        .children(
          viewer.files.slice(0, 14).map((entry) => {
            const depth = entry.path.split("/").length - 1;
            const name =
              entry.path
                .split("/")
                .filter((part) => part !== "")
                .at(-1) ?? entry.path;
            return h.li
              .key(entry.path)
              .class("pb-tree-row")
              .attr("data-depth", String(Math.min(depth, 4)))
              .children(h.span.class("pb-mono").children(name));
          }),
          viewer.filesTotal > 14
            ? h.li.class("pb-tree-row pb-muted").children(`+ ${viewer.filesTotal - 14} more`)
            : undefined,
        );

const fileCard = (h: H, viewer: ViewerData, shape: Shape) =>
  h.div
    .class("pb-stage-frame pb-stage-file")
    .children(
      h.div.class("pb-stage-icon").children(Icon(h, SHAPE_ICONS[shape], { size: 40 })),
      h.p.class("pb-stage-name").children(viewer.title),
      h.p
        .class("pb-muted pb-tabular")
        .children(
          [viewer.mimeType, humanSize(viewer.sizeBytes)].filter((part) => part !== "").join(" · "),
        ),
      shape === "archive" ? tree(h, viewer) : undefined,
    );

const stage = (h: H, model: Model, viewer: ViewerData) => {
  const shape = shapeOf(viewer);
  return h.section
    .class("pb-stage")
    .attr("aria-label", "Preview")
    .children(
      shape === "video"
        ? video(h, model, viewer)
        : shape === "audio"
          ? audio(h, model, viewer)
          : shape === "image"
            ? image(h, model, viewer)
            : shape === "site"
              ? site(h, model, viewer)
              : fileCard(h, viewer, shape),
    );
};

// ---------------------------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------------------------

const neighbour = (h: H, href: string, title: string, label: string, back: boolean) =>
  href === ""
    ? h.span
        .class("pb-pager-link pb-pager-off")
        .attr("aria-disabled", "true")
        .children(
          back ? Icon(h, "chevronLeft", { size: 16 }) : undefined,
          label,
          back ? undefined : Icon(h, "chevronRight", { size: 16 }),
        )
    : h.a
        .class("pb-pager-link")
        .attrs({ href, title, rel: back ? "prev" : "next", "aria-label": `${label}: ${title}` })
        .children(
          back ? Icon(h, "chevronLeft", { size: 16 }) : undefined,
          label,
          back ? undefined : Icon(h, "chevronRight", { size: 16 }),
        );

const header = (h: H, chrome: Chrome, viewer: ViewerData) => {
  const shape = shapeOf(viewer);
  return h.header.class("pb-viewer-head").children(
    h.div
      .class("pb-viewer-title")
      .children(
        h.h1.children(viewer.title),
        Badge(h).children(
          shape === "site"
            ? "Site"
            : shape === "archive"
              ? "Archive"
              : viewer.kind === "media"
                ? "Media"
                : "File",
        ),
        viewer.trashed ? Badge(h, { tone: "warning" }).children("In trash") : undefined,
      ),
    h.p
      .class("pb-viewer-sub pb-muted")
      .children(
        [
          viewer.provenance,
          viewer.updatedAt === "" ? "" : agoOf(viewer.updatedAt, chrome.now),
          humanSize(viewer.sizeBytes),
        ]
          .filter((part) => part !== "")
          .join(" · "),
      ),
    h.nav
      .class("pb-viewer-pager")
      .attr("aria-label", "Neighbouring files")
      .children(
        neighbour(h, viewer.prevHref, viewer.prevTitle, "Previous", true),
        neighbour(h, viewer.nextHref, viewer.nextTitle, "Next", false),
      ),
  );
};

// ---------------------------------------------------------------------------------------------
// Inspector
// ---------------------------------------------------------------------------------------------

const section = (h: H, id: string, title: string) =>
  h.section
    .class("pb-insp-section")
    .attr("aria-labelledby", `pb-insp-${id}`)
    .children(h.h2.attr("id", `pb-insp-${id}`).children(title));

/** A labelled read-only field with a Copy button. */
const copyRow = (h: H, model: Model, key: string, label: string, text: string, mono: boolean) => {
  const copied = model.copied === key;
  return h.div.class("pb-copy-bar pb-insp-copy").children(
    // A wrapping block, not an input: a long URL or command wraps and stays fully readable.
    h.div
      .class(mono ? "pb-copy-text pb-mono" : "pb-copy-text")
      .attrs({ role: "textbox", "aria-readonly": "true", "aria-label": label, tabindex: "0" })
      .children(text),
    Button(h, { variant: "secondary", onPress: Msg.Copy({ key, text }) })
      .attr("data-copy", key)
      .children(
        Icon(h, copied ? "check" : "copy", { size: 16 }),
        h.span.attr("aria-live", "polite").children(copied ? "Copied ✓" : "Copy"),
      ),
  );
};

const actions = (h: H, viewer: ViewerData) => {
  const shape = shapeOf(viewer);
  return h.div.class("pb-insp-actions").children(
    shape === "site"
      ? viewer.siteUrl === ""
        ? undefined
        : LinkButton(h, { variant: "primary", href: viewer.siteUrl })
            .attrs(NEW_TAB)
            .children(Icon(h, "externalLink", { size: 16 }), "Open site")
      : LinkButton(h, { variant: "primary", href: viewer.rawUrl })
          .attrs(NEW_TAB)
          .children(Icon(h, "externalLink", { size: 16 }), "Open"),
    LinkButton(h, { variant: "secondary", href: viewer.downloadUrl })
      .attr("download", "")
      .children(Icon(h, "download", { size: 16 }), "Download"),
  );
};

const summary = (h: H, viewer: ViewerData) =>
  section(h, "summary", "Summary").children(
    viewer.autoSummary !== ""
      ? h.p.class("pb-summary-text").children(viewer.autoSummary)
      : h.p
          .class("pb-muted")
          .children(isProcessing(viewer.pipelineStatus) ? "Writing a summary…" : "No summary yet."),
  );

const tags = (h: H, model: Model, viewer: ViewerData) =>
  section(h, "tags", "Tags").children(
    viewer.tags.length === 0
      ? h.p.class("pb-muted").children("No tags yet.")
      : h.ul.class("pb-tag-list").children(
          viewer.tags.map((tag) =>
            h.li
              .key(tag)
              .class("pb-tag-chip")
              .children(
                h.span.children(tag),
                viewer.canEdit
                  ? h.button
                      .class("pb-tag-remove")
                      .attrs({
                        type: "button",
                        "aria-label": `Remove tag ${tag}`,
                        title: "Remove tag",
                      })
                      .on("click", Msg.RemovedTag({ tag }))
                      .children(Icon(h, "x", { size: 12 }))
                  : undefined,
              ),
          ),
        ),
    viewer.canEdit
      ? h.form
          .class("pb-tag-form")
          .on("submit", Msg.AddedTag(), { preventDefault: true })
          .children(
            Input(h, {
              value: model.tagInput,
              label: "Add tag",
              placeholder: "Add tag",
              onUpdate: (value) => Msg.EditedTag({ value }),
            }).attr("maxlength", "32"),
            Button(h, { type: "submit", disabled: model.tagInput.trim() === "" }).children("Add"),
          )
      : undefined,
  );

/** The manifest page `page` of `viewer`, from 0. */
export const manifestSlice = (viewer: ViewerData, page: number) =>
  viewer.files.slice(page * MANIFEST_PAGE, (page + 1) * MANIFEST_PAGE);

const files = (h: H, model: Model, viewer: ViewerData) => {
  const failed = model.filesFailedAt >= 0;
  if (viewer.filesTotal === 0 && !failed) return undefined;
  const pages = Math.max(1, Math.ceil(viewer.filesTotal / MANIFEST_PAGE));
  const page = Math.min(model.filesPage, pages - 1);
  const shown = manifestSlice(viewer, page);
  const first = page * MANIFEST_PAGE + 1;
  const last = page * MANIFEST_PAGE + shown.length;
  return section(h, "files", `Files ${viewer.filesTotal}`).children(
    h.ul
      .class("pb-files")
      .attr("aria-label", "Files")
      .children(
        shown.map((entry) =>
          h.li
            .key(entry.path)
            .class("pb-files-row")
            .children(
              h.span.class("pb-mono pb-files-path").attr("title", entry.path).children(entry.path),
              // A ZIP preview keeps names only: size 0 means unknown, so show nothing.
              h.span
                .class("pb-muted pb-tabular")
                .children(entry.size > 0 ? humanSize(entry.size) : ""),
            ),
        ),
        model.filesLoading ? h.li.class("pb-files-row pb-muted").children("Loading…") : undefined,
        failed && !model.filesLoading
          ? h.li
              .class("pb-files-row pb-muted")
              .children(
                "The files did not load. ",
                Button(h, { size: "sm", onPress: Msg.RetriedFiles() }).children("Try again"),
              )
          : undefined,
      ),
    pages > 1
      ? h.div.class("pb-files-pager").children(
          Button(h, {
            size: "sm",
            disabled: page === 0,
            onPress: Msg.ChoseFilesPage({ page: page - 1 }),
          }).children("Previous"),
          h.span
            .class("pb-muted pb-tabular")
            .attr("aria-live", "polite")
            .children(shown.length === 0 ? "…" : `${first}–${last} of ${viewer.filesTotal}`),
          Button(h, {
            size: "sm",
            disabled: page >= pages - 1,
            onPress: Msg.ChoseFilesPage({ page: page + 1 }),
          }).children("Next"),
        )
      : undefined,
  );
};

const pipeline = (h: H, model: Model, viewer: ViewerData) => {
  if (viewer.pipelineStatus === "none" && viewer.pipelineTotal === 0) return undefined;
  const label = PIPELINE_LABELS[viewer.pipelineStatus] ?? viewer.pipelineStatus;
  return section(h, "pipeline", `Pipeline ${viewer.pipelineDone}/${viewer.pipelineTotal}`).children(
    h.div.class("pb-pipeline").children(
      Badge(h, {
        tone:
          viewer.pipelineStatus === "failed"
            ? "warning"
            : isProcessing(viewer.pipelineStatus)
              ? "accent"
              : "neutral",
      }).children(label),
      isProcessing(viewer.pipelineStatus)
        ? h.span.class("pb-spinner").attr("aria-hidden", "true")
        : undefined,
      viewer.canEdit
        ? Button(h, {
            size: "sm",
            disabled: model.reindexing || isProcessing(viewer.pipelineStatus),
            onPress: Msg.Reindex(),
          }).children(Icon(h, "refresh", { size: 14 }), "Reindex")
        : undefined,
    ),
  );
};

const technical = (h: H, chrome: Chrome, viewer: ViewerData) => {
  const resolution =
    viewer.width > 0 && viewer.height > 0 ? `${viewer.width}×${viewer.height}` : "";
  const rows: ReadonlyArray<readonly [string, string, string]> = [
    ["Type", viewer.mimeType, ""],
    ["Size", humanSize(viewer.sizeBytes), exactBytes(viewer.sizeBytes)],
    [
      "Resolution",
      resolution === "" ? "" : `${resolution} (${resolutionLabel(viewer.width, viewer.height)})`,
      "",
    ],
    ["Length", durationLabel(viewer.durationSeconds), ""],
    ["SHA-256", middleTruncate(viewer.sha256), viewer.sha256],
    [
      "Updated",
      viewer.updatedAt === "" ? "" : agoOf(viewer.updatedAt, chrome.now),
      exactTime(viewer.updatedAt),
    ],
    ["Source", viewer.provenance, ""],
    ["Repository", viewer.repo, ""],
    [
      "Expires",
      viewer.expiresAt === "" ? "" : agoOf(viewer.expiresAt, chrome.now),
      exactTime(viewer.expiresAt),
    ],
  ];
  return section(h, "meta", "Details").children(
    h.dl.class("pb-meta pb-insp-meta").children(
      rows
        .filter(([, value]) => value !== "")
        .map(([name, value, title]) =>
          h.div
            .key(name)
            .class("pb-insp-meta-row")
            .children(
              h.dt.children(name),
              h.dd
                .class("pb-mono-ish")
                .attrs(title === "" ? {} : { title })
                .children(value),
            ),
        ),
    ),
  );
};

const stateRow = (h: H, viewer: ViewerData) =>
  viewer.canEdit
    ? h.div.class("pb-insp-state").children(
        viewer.trashed
          ? Button(h, { size: "sm", onPress: Msg.RestoredDraft({ id: viewer.draftId }) }).children(
              Icon(h, "refresh", { size: 14 }),
              "Restore",
            )
          : Button(h, {
              size: "sm",
              variant: "secondary",
              onPress: Msg.TrashedDraft({ id: viewer.draftId }),
            }).children(Icon(h, "trash", { size: 14 }), "Move to trash"),
      )
    : undefined;

const detailsPanel = (h: H, chrome: Chrome, model: Model, viewer: ViewerData) => [
  actions(h, viewer),
  section(h, "links", "Share").children(
    copyRow(h, model, "viewer-url", "File URL", viewer.pageUrl, false),
    copyRow(h, model, "viewer-cmd", "Get command", viewer.getCommand, true),
  ),
  summary(h, viewer),
  tags(h, model, viewer),
  files(h, model, viewer),
  pipeline(h, model, viewer),
  technical(h, chrome, viewer),
  stateRow(h, viewer),
];

const transcriptPanel = (h: H, viewer: ViewerData) => [
  viewer.transcript === ""
    ? h.p
        .class("pb-muted")
        .children(
          isProcessing(viewer.pipelineStatus) ? "Transcribing…" : "No transcript for this file.",
        )
    : h.pre.class("pb-transcript").children(viewer.transcript),
];

const inspector = (h: H, chrome: Chrome, model: Model, viewer: ViewerData) => {
  const speaks = shapeOf(viewer) === "video" || shapeOf(viewer) === "audio";
  const details = detailsPanel(h, chrome, model, viewer);
  return h.aside
    .class("pb-inspector")
    .attr("aria-label", "Inspector")
    .children(
      speaks
        ? PbTabs(h, {
            key: "viewer-tabs",
            value: model.viewerTab,
            label: "Inspector",
            tabs: [
              { value: "details", label: "Details" },
              { value: "transcript", label: "Transcript" },
            ],
            onSelect: (value) =>
              value === "details" || value === "transcript"
                ? Msg.ChoseViewerTab({ tab: value })
                : undefined,
            children: model.viewerTab === "transcript" ? transcriptPanel(h, viewer) : details,
          })
        : h.div.class("pb-insp-body").children(details),
    );
};

export const viewerPage = (h: H, chrome: Chrome, model: Model) => {
  const viewer = model.viewer;
  if (viewer === null) return [];
  return [
    h.div
      .class("pb-viewer")
      .children(
        header(h, chrome, viewer),
        alertOf(h, model.notice),
        viewer.trashed
          ? h.p
              .class("pb-notice")
              .attr("role", "status")
              .children("This file is in the trash. Restore it to open it again.")
          : undefined,
        h.div
          .class("pb-viewer-grid")
          .children(stage(h, model, viewer), inspector(h, chrome, model, viewer)),
      ),
  ];
};
