/**
 * `/dashboard/drafts/:ref`: one draft. A header with the actions, the latest-version summary, the
 * version history and the danger zone, plus a properties rail. Phones get a sticky action bar.
 */
import type { Html } from "effect/ui/html";
import {
  Badge,
  Button,
  Icon,
  IconButton,
  Input,
  PbAlertDialog,
  PbDrawer,
  PbMenu,
  type PbMenuItem,
} from "../design-system/index.ts";
import { type Model, Msg } from "./messages.ts";
import {
  accessSentence,
  type Chrome,
  type DetailData,
  exactBytes,
  exactTime,
  humanSize,
  relativeAge,
  type VersionRow,
} from "./model.ts";
import { copyBar, draftLink, noticeOf, shareDialog } from "./share.ts";

type H = Html.H<Msg>;

const aria = (value: boolean): "true" | "false" => (value ? "true" : "false");

/** `3d ago`, `just now`, or a date. */
const ago = (stamp: string, now: number): string => {
  const age = relativeAge(stamp, now);
  return age === "now" ? "just now" : /^\d/u.test(age) ? `${age} ago` : age;
};

const timeTag = (h: H, stamp: string, now: number) =>
  stamp === ""
    ? h.span.class("pb-muted").children("—")
    : h.time.attrs({ datetime: stamp, title: exactTime(stamp) }).children(ago(stamp, now));

const sizeTag = (h: H, bytes: number) =>
  h.span.class("pb-tabular").attr("title", exactBytes(bytes)).children(humanSize(bytes));

const dash = (h: H) => h.span.class("pb-muted").attr("aria-label", "None").children("—");

const external = (h: H, href: string, label: string, extra = "") =>
  h.a
    .class(`pb-link ${extra}`.trim())
    .attrs({ href, target: "_blank", rel: "noopener noreferrer" })
    .children(label);

const latestOf = (detail: DetailData): VersionRow | undefined =>
  detail.versions.reduce<VersionRow | undefined>(
    (best, version) => (best === undefined || version.number > best.number ? version : best),
    undefined,
  );

const versionUrl = (detail: DetailData, number: number): string =>
  `${detail.versionBase}/v/${number}`;

export const moreItems = (detail: DetailData): ReadonlyArray<PbMenuItem> => {
  const raw: PbMenuItem = { value: "raw", label: "Raw HTML", icon: "code" };
  if (detail.role !== "owner") return [raw];
  return [
    raw,
    detail.archived
      ? { value: "unarchive", label: "Unarchive", icon: "archive" }
      : { value: "archive", label: "Archive", icon: "archive" },
    detail.disabled
      ? { value: "enable", label: "Enable", icon: "check" }
      : { value: "disable", label: "Disable", icon: "lock", destructive: true },
  ];
};

const openLabel = (detail: DetailData): string =>
  detail.role === "owner" || detail.role === "admin" ? "Open latest draft" : "Open Draft";

const openButton = (h: H, detail: DetailData) =>
  h.a
    .class("pb-button")
    .attrs({
      href: detail.shareUrl,
      target: "_blank",
      rel: "noopener noreferrer",
      "data-variant": "primary",
      "data-size": "md",
    })
    .children(Icon(h, "externalLink", { size: 16 }), openLabel(detail));

const shareButton = (h: H) =>
  Button(h, { onPress: Msg.SetShare({ open: true }) }).children(
    Icon(h, "share", { size: 16 }),
    "Share",
  );

const moreMenu = (h: H, model: Model, detail: DetailData, key: string) =>
  PbMenu(h, {
    key,
    open: key === "more" ? model.moreMenu : model.openSelect === key,
    items: moreItems(detail),
    label: "More actions",
    icon: "moreHorizontal",
    onOpenChange: (open) =>
      key === "more" ? Msg.SetMoreMenu({ open }) : Msg.SetSelect({ key, open }),
    onPick: (value) => Msg.PickedMore({ value }),
  });

const header = (h: H, model: Model, detail: DetailData) =>
  h.header.class("pb-detail-head").children(
    h.div.class("pb-detail-title").children(
      h.h1.children(detail.title),
      detail.role === "owner"
        ? IconButton(h, {
            icon: detail.favorite ? "starFilled" : "star",
            label: detail.favorite ? "Unstar draft" : "Star draft",
            onPress: Msg.ToggledStar({ id: detail.draftId }),
          })
            .class("pb-star")
            .attr("aria-pressed", aria(detail.favorite))
        : undefined,
      detail.archived ? Badge(h).children("Archived") : undefined,
      detail.disabled ? Badge(h, { tone: "warning" }).children("Disabled") : undefined,
    ),
    h.div
      .class("pb-detail-actions")
      .children(openButton(h, detail), shareButton(h), moreMenu(h, model, detail, "more")),
    detail.description === "" ? undefined : h.p.class("pb-detail-sub").children(detail.description),
    detail.disabled
      ? h.p
          .class("pb-notice")
          .attr("role", "status")
          .children(
            detail.disabledReason === ""
              ? "This draft is disabled. Its links do not open."
              : `This draft is disabled: ${detail.disabledReason}`,
          )
      : undefined,
  );

const summaryCard = (h: H, chrome: Chrome, model: Model, detail: DetailData) => {
  const latest = latestOf(detail);
  const link = draftLink(detail.sharing) === "" ? detail.shareUrl : draftLink(detail.sharing);
  return h.section
    .class("pb-card pb-card-pad pb-summary")
    .attr("aria-labelledby", "pb-summary-title")
    .children(
      h.div
        .class("pb-section-head")
        .children(
          h.h2.attr("id", "pb-summary-title").children("Latest version"),
          latest === undefined
            ? undefined
            : Badge(h, { tone: "accent" }).children(`v${latest.number} · Current`),
        ),
      latest === undefined
        ? h.p.class("pb-muted").children("No versions yet.")
        : h.dl
            .class("pb-summary-stats")
            .children(
              h.div.children(h.dt.children("Size"), h.dd.children(sizeTag(h, latest.size))),
              h.div.children(
                h.dt.children("Pages"),
                h.dd.class("pb-tabular").children(String(latest.pages)),
              ),
              h.div.children(
                h.dt.children("Scripts"),
                h.dd.children(
                  latest.scripts
                    ? Badge(h, { tone: "warning" }).children("Inline scripts on")
                    : Badge(h, { tone: "success" }).children("Sandboxed"),
                ),
              ),
              h.div.children(
                h.dt.children("Published"),
                h.dd.children(timeTag(h, latest.createdAt, chrome.now)),
              ),
            ),
      link === "" ? undefined : copyBar(h, model, "summary", link, false),
    );
};

const versionActions = (h: H, detail: DetailData, version: VersionRow, audit: boolean) => {
  const url = versionUrl(detail, version.number);
  return h.div.class("pb-version-actions").children(
    external(h, url, "Open", "pb-touch").attr("aria-label", `Open v${version.number}`),
    external(h, `${url}/raw`, "Raw", "pb-touch").attr(
      "aria-label",
      `Raw HTML of v${version.number}`,
    ),
    version.ciRunUrl === ""
      ? undefined
      : external(h, version.ciRunUrl, "CI run", "pb-touch").attr(
          "aria-label",
          `CI run of v${version.number}`,
        ),
    audit && version.audit.length > 0
      ? Button(h, {
          variant: "ghost",
          size: "sm",
          onPress: Msg.SetAudit({ version: version.number }),
        })
          .attr("aria-label", `Audit v${version.number}`)
          .children("Audit")
      : undefined,
  );
};

const versionTable = (h: H, chrome: Chrome, detail: DetailData) => {
  const latest = latestOf(detail)?.number ?? 0;
  const audit = detail.role === "owner" || detail.role === "admin";
  const hasCommit = detail.versions.some((version) => version.subject !== "" || version.dirty);
  const hasRef = detail.versions.some((version) => version.branch !== "" || version.sha !== "");
  return h.section
    .class("pb-card pb-card-pad pb-versions")
    .attr("aria-labelledby", "pb-versions-title")
    .children(
      h.div
        .class("pb-section-head")
        .children(
          h.h2.attr("id", "pb-versions-title").children("Version history"),
          h.span
            .class("pb-muted pb-tabular")
            .children(
              `${detail.versions.length} version${detail.versions.length === 1 ? "" : "s"}`,
            ),
        ),
      detail.versions.length === 0
        ? h.p.class("pb-muted").children("No versions yet.")
        : h.div.class("pb-table-wrap").children(
            h.table.class("pb-table pb-version-table").children(
              h.thead.children(
                h.tr.children(
                  h.th.attr("scope", "col").children("Version"),
                  hasCommit ? h.th.attr("scope", "col").children("Commit") : undefined,
                  hasRef ? h.th.attr("scope", "col").children("Ref") : undefined,
                  h.th.attr("scope", "col").children("Published"),
                  h.th.class("pb-num").attr("scope", "col").children("Size"),
                  h.th
                    .attr("scope", "col")
                    .children(h.span.class("pb-sr-only").children("Actions")),
                ),
              ),
              h.tbody.children(
                detail.versions.map((version) =>
                  h.tr.key(`v${version.number}`).children(
                    h.td
                      .attr("data-label", "Version")
                      .children(
                        h.span.class("pb-version-num pb-tabular").children(`v${version.number}`),
                        version.number === latest
                          ? Badge(h, { tone: "accent" }).children("Current")
                          : undefined,
                      ),
                    hasCommit
                      ? h.td
                          .attr("data-label", "Commit")
                          .children(
                            version.subject === "" ? dash(h) : version.subject,
                            version.dirty
                              ? Badge(h, { tone: "warning" }).children("dirty")
                              : undefined,
                          )
                      : undefined,
                    hasRef
                      ? h.td
                          .class("pb-mono")
                          .attr("data-label", "Ref")
                          .children(
                            version.branch === "" ? undefined : h.span.children(version.branch),
                            version.sha === "" ? undefined : h.code.children(version.sha),
                            version.branch === "" && version.sha === "" ? dash(h) : undefined,
                          )
                      : undefined,
                    h.td
                      .attr("data-label", "Published")
                      .children(timeTag(h, version.createdAt, chrome.now)),
                    h.td
                      .class("pb-num")
                      .attr("data-label", "Size")
                      .children(sizeTag(h, version.size)),
                    h.td
                      .class("pb-version-cell-actions")
                      .attr("data-label", "Actions")
                      .children(versionActions(h, detail, version, audit)),
                  ),
                ),
              ),
            ),
          ),
    );
};

const auditDrawer = (h: H, model: Model, detail: DetailData) => {
  const version = detail.versions.find((item) => item.number === model.auditVersion);
  return PbDrawer(h, {
    key: "audit",
    open: version !== undefined,
    title: version === undefined ? "Audit" : `Audit · v${version.number}`,
    description: "Who published this version, from where, and what it contains.",
    onOpenChange: (open) => (open ? undefined : Msg.SetAudit({ version: 0 })),
    children: [
      version === undefined
        ? undefined
        : h.dl
            .class("pb-dl pb-audit")
            .children(
              version.audit.flatMap((field) => [
                h.dt.children(field.name),
                h.dd.class("pb-mono").children(field.value === "" ? "—" : field.value),
              ]),
            ),
    ],
  });
};

const dangerZone = (h: H, model: Model, detail: DetailData) => {
  const count = detail.versions.length;
  const urls =
    count === 0
      ? detail.shareUrl
      : count === 1
        ? versionUrl(detail, 1)
        : `${versionUrl(detail, 1)} … /v/${latestOf(detail)?.number ?? count}`;
  return h.section
    .class("pb-card pb-card-pad pb-danger")
    .attr("aria-labelledby", "pb-danger-title")
    .children(
      h.h2.attr("id", "pb-danger-title").children("Danger zone"),
      h.div.class("pb-danger-row").children(
        h.div.children(
          h.strong.children("Delete this draft"),
          h.p
            .class("pb-muted")
            .children(
              "Pressbed removes it from every list and turns off its link and every version URL.",
            ),
        ),
        Button(h, { variant: "destructive", onPress: Msg.SetDelete({ open: true }) })
          .attr("data-action", "delete")
          .children(Icon(h, "trash", { size: 16 }), "Delete draft"),
      ),
      PbAlertDialog(h, {
        key: "delete",
        open: model.deleteOpen,
        title: `Delete “${detail.title}”?`,
        description:
          `This turns off ${count === 1 ? "1 version" : `all ${count} versions`} and the draft link. ` +
          "Anyone who opens them gets a 404. You cannot undo this.",
        confirmLabel: "Delete draft",
        destructive: true,
        confirmDisabled: model.deleteText.trim().toLowerCase() !== "delete" || model.busy,
        onOpenChange: (open) => Msg.SetDelete({ open }),
        onConfirm: Msg.ConfirmedDelete(),
        children: [
          h.div
            .class("pb-delete-scope")
            .children(
              h.span.class("pb-field-label").children("Links that stop working"),
              h.span.class("pb-mono pb-delete-url").children(detail.shareUrl),
              count === 0 ? undefined : h.span.class("pb-mono pb-delete-url").children(urls),
            ),
          h.label.class("pb-field").children(
            h.span.class("pb-field-label").children("Type delete to confirm"),
            Input(h, {
              value: model.deleteText,
              label: "Type delete to confirm",
              placeholder: "delete",
              onUpdate: (value) => Msg.EditedDelete({ value }),
            }),
          ),
        ],
      }),
    );
};

const accessCard = (h: H, detail: DetailData) =>
  h.section
    .class("pb-card pb-card-pad pb-rail-card")
    .attr("aria-labelledby", "pb-access-title")
    .children(
      h.h2.attr("id", "pb-access-title").children("Access"),
      h.p.children(accessSentence(detail.sharing)),
      Button(h, { onPress: Msg.SetShare({ open: true }) }).children(
        Icon(h, "users", { size: 16 }),
        "Manage access",
      ),
    );

const tagsCard = (h: H, model: Model, detail: DetailData) =>
  h.section
    .class("pb-card pb-card-pad pb-rail-card")
    .attr("aria-labelledby", "pb-tags-title")
    .children(
      h.h2.attr("id", "pb-tags-title").children("Tags"),
      detail.tags.length === 0
        ? h.p.class("pb-muted").children("No tags yet.")
        : h.ul.class("pb-tag-list").children(
            detail.tags.map((tag) =>
              h.li
                .key(tag)
                .class("pb-tag-chip")
                .children(
                  h.span.children(tag),
                  h.button
                    .class("pb-tag-remove")
                    .attrs({
                      type: "button",
                      "aria-label": `Remove tag ${tag}`,
                      title: "Remove tag",
                    })
                    .on("click", Msg.RemovedTag({ tag }))
                    .children("×"),
                ),
            ),
          ),
      h.form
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
        ),
    );

const metaCard = (h: H, chrome: Chrome, model: Model, detail: DetailData) => {
  const latest = latestOf(detail);
  const link = draftLink(detail.sharing) === "" ? detail.shareUrl : draftLink(detail.sharing);
  return h.section
    .class("pb-card pb-card-pad pb-rail-card")
    .attr("aria-labelledby", "pb-meta-title")
    .children(
      h.h2.attr("id", "pb-meta-title").children("Details"),
      h.dl.class("pb-meta").children(
        h.dt.children("Version"),
        h.dd.class("pb-tabular").children(latest === undefined ? "—" : `v${latest.number}`),
        h.dt.children("Updated"),
        h.dd.children(timeTag(h, detail.updatedAt, chrome.now)),
        h.dt.children("Size"),
        h.dd.children(latest === undefined ? "—" : sizeTag(h, latest.size)),
        h.dt.children("Workspace"),
        h.dd.children(detail.sharing.workspace === "" ? "—" : detail.sharing.workspace),
        detail.repo === "" ? undefined : h.dt.children("Repository"),
        detail.repo === "" ? undefined : h.dd.class("pb-mono").children(detail.repo),
        h.dt.children("Share URL"),
        h.dd.class("pb-meta-url").children(
          h.span.class("pb-mono pb-truncate").attr("title", link).children(link),
          IconButton(h, {
            icon: model.copied === "rail" ? "check" : "copy",
            label: model.copied === "rail" ? "Copied" : "Copy share URL",
            size: "sm",
            onPress: Msg.Copy({ key: "rail", text: link }),
          }),
        ),
      ),
    );
};

const mobileBar = (h: H, model: Model, detail: DetailData) =>
  h.div
    .class("pb-detail-bar")
    .attr("aria-label", "Draft actions")
    .children(openButton(h, detail), shareButton(h), moreMenu(h, model, detail, "more-bar"));

export const detailPage = (h: H, chrome: Chrome, model: Model, initial: DetailData) => {
  const detail = model.detail ?? initial;
  const sharing = model.sharing ?? detail.sharing;
  const live: DetailData = { ...detail, sharing };
  const owner = live.role === "owner";
  return [
    h.div.class("pb-detail").children(
      header(h, model, live),
      noticeOf(h, model),
      h.div.class("pb-detail-grid").children(
        h.div
          .class("pb-detail-main")
          .children(
            summaryCard(h, chrome, model, live),
            versionTable(h, chrome, live),
            owner ? dangerZone(h, model, live) : undefined,
          ),
        h.aside
          .class("pb-detail-rail")
          .attr("aria-label", "Properties")
          .children(
            accessCard(h, live),
            owner ? tagsCard(h, model, live) : undefined,
            metaCard(h, chrome, model, live),
          ),
      ),
      mobileBar(h, model, live),
      shareDialog(h, model, live.title, sharing),
      auditDrawer(h, model, live),
    ),
  ];
};
