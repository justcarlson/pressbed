/**
 * `/dashboard/drafts/:ref`: one draft. A header with the actions, the latest-version summary beside
 * a properties rail, then the version history and the danger zone across the full width. Below
 * 1024px the cards stack in that order; a phone keeps the header actions under the title.
 */
import type { Html } from "effect/ui/html";
import {
  Badge,
  Button,
  Icon,
  IconButton,
  LinkButton,
  Input,
  PbAlertDialog,
  PbDrawer,
  PbMenu,
  type PbMenuItem,
} from "../design-system/index.ts";
import { type Model, Msg } from "./messages.ts";
import {
  accessSentenceWhole,
  type Chrome,
  copyNoteOf,
  type DetailData,
  exactBytes,
  exactTime,
  humanSize,
  relativeAge,
  type VersionRow,
  workspaceLabel,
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

/** A compact ghost button that opens `href` in a new tab. */
const ghostLink = (h: H, href: string, label: string) =>
  LinkButton(h, { variant: "ghost", size: "sm", href })
    .attrs({ target: "_blank", rel: "noopener noreferrer" })
    .children(label);

/** `068c7119…f13e4f13`: a long hash cut in the middle. Short values stay whole. */
export const middleTruncate = (value: string, keep = 8): string =>
  value.length <= keep * 2 + 1 ? value : `${value.slice(0, keep)}…${value.slice(-keep)}`;

const HASH = /^[0-9a-f]{20,}$/iu;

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
  LinkButton(h, { variant: "primary", href: detail.shareUrl })
    .attrs({ target: "_blank", rel: "noopener noreferrer" })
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
    detail.disabled ? externalNotice(h, detail) : undefined,
  );

/** Disabling a draft leaves its internet links live: say how many, and where to revoke them. */
export const externalNotice = (h: H, detail: DetailData) => {
  const live = detail.sharing.publicSharing?.shares.length ?? 0;
  if (live === 0) return undefined;
  return h.p
    .class("pb-notice pb-external-notice")
    .attr("role", "status")
    .children(
      `This draft is disabled on the tailnet. ${live} external internet ${live === 1 ? "link remains" : "links remain"} live until revoked in Share.`,
    );
};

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
      link === ""
        ? undefined
        : copyBar(h, model, "summary", link, false, {
            note: copyNoteOf(detail.sharing),
            shareTitle: detail.title,
          }),
    );
};

const versionActions = (h: H, detail: DetailData, version: VersionRow, audit: boolean) => {
  const url = versionUrl(detail, version.number);
  return h.div.class("pb-version-actions").children(
    ghostLink(h, url, "Open").attr("aria-label", `Open v${version.number}`),
    ghostLink(h, `${url}/raw`, "Raw").attr("aria-label", `Raw HTML of v${version.number}`),
    version.ciRunUrl === ""
      ? undefined
      : ghostLink(h, version.ciRunUrl, "CI").attr("aria-label", `CI run of v${version.number}`),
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
                  hasRef
                    ? h.th
                        .class("pb-version-ref")
                        .attr("scope", "col")
                        .children(
                          h.span.class("pb-sr-only").children("Ref"),
                          h.span
                            .class("pb-version-ref-head")
                            .attr("aria-hidden", "true")
                            .children(h.span.children("Branch"), h.span.children("SHA")),
                        )
                    : undefined,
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
                      .class("pb-nowrap")
                      .attr("data-label", "Version")
                      .children(
                        h.span
                          .class("pb-td-val")
                          .children(
                            h.span
                              .class("pb-version-num pb-tabular")
                              .children(`v${version.number}`),
                            version.sha === ""
                              ? undefined
                              : h.code.class("pb-version-sha").children(version.sha.slice(0, 7)),
                            version.number === latest
                              ? Badge(h, { tone: "accent" }).children("Current")
                              : undefined,
                          ),
                      ),
                    hasCommit
                      ? h.td
                          .class("pb-version-commit")
                          .attr("data-label", "Commit")
                          .children(
                            h.span.class("pb-td-val").children(
                              version.subject === ""
                                ? dash(h)
                                : h.span
                                    .class("pb-truncate")
                                    .attr(
                                      "title",
                                      [version.subject, version.branch, version.sha.slice(0, 7)]
                                        .filter((part) => part !== "")
                                        .join(" · "),
                                    )
                                    .children(version.subject),
                              version.dirty
                                ? Badge(h, { tone: "warning" }).children("dirty")
                                : undefined,
                            ),
                          )
                      : undefined,
                    hasRef
                      ? h.td
                          .class("pb-version-ref")
                          .attr("data-label", "Ref")
                          .children(
                            h.span
                              .class("pb-td-val pb-mono")
                              .attr(
                                "title",
                                [version.branch, version.sha]
                                  .filter((part) => part !== "")
                                  .join(" "),
                              )
                              .children(
                                version.branch === ""
                                  ? undefined
                                  : h.span.class("pb-truncate").children(version.branch),
                                version.sha === ""
                                  ? undefined
                                  : h.code.children(version.sha.slice(0, 7)),
                                version.branch === "" && version.sha === "" ? dash(h) : undefined,
                              ),
                          )
                      : undefined,
                    h.td
                      .class("pb-nowrap")
                      .attr("data-label", "Published")
                      .children(
                        h.span
                          .class("pb-td-val")
                          .children(timeTag(h, version.createdAt, chrome.now)),
                      ),
                    h.td
                      .class("pb-num pb-nowrap")
                      .attr("data-label", "Size")
                      .children(h.span.class("pb-td-val").children(sizeTag(h, version.size))),
                    h.td
                      .class("pb-version-cell-actions pb-nowrap")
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
        : h.p
            .class("pb-audit-context")
            .children(
              h.strong.class("pb-audit-title").children(detail.title),
              h.span
                .class("pb-muted")
                .children(
                  [
                    `Version ${version.number} of ${detail.versions.length}`,
                    version.branch,
                    version.sha.slice(0, 7),
                  ]
                    .filter((part) => part !== "")
                    .join(" · "),
                ),
            ),
      version === undefined
        ? undefined
        : h.dl.class("pb-dl pb-audit").children(
            version.audit
              .filter((field) => field.value.trim() !== "")
              .flatMap((field) => [
                h.dt.key(`t:${field.name}`).children(field.name),
                HASH.test(field.value)
                  ? h.dd
                      .key(`d:${field.name}`)
                      .class("pb-audit-hash")
                      .children(
                        h.span
                          .class("pb-mono")
                          .attr("title", field.value)
                          .children(middleTruncate(field.value)),
                        IconButton(h, {
                          icon: model.copied === `audit:${field.name}` ? "check" : "copy",
                          label:
                            model.copied === `audit:${field.name}`
                              ? "Copied"
                              : `Copy ${field.name}`,
                          size: "sm",
                          onPress: Msg.Copy({ key: `audit:${field.name}`, text: field.value }),
                        }),
                      )
                  : h.dd.key(`d:${field.name}`).class("pb-mono").children(field.value),
              ]),
          ),
    ],
  });
};

const dangerZone = (h: H, model: Model, detail: DetailData) => {
  const count = detail.versions.length;
  const link = draftLink(detail.sharing) === "" ? detail.shareUrl : draftLink(detail.sharing);
  // The host and slug may shrink to an ellipsis. The version range after them never does.
  const urlHead = count === 0 ? detail.shareUrl : detail.versionBase;
  const urlTail =
    count === 0 ? "" : count === 1 ? "/v/1" : `/v/1 … /v/${latestOf(detail)?.number ?? count}`;
  const urls = `${urlHead}${urlTail}`;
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
        Button(h, { variant: "destructive-outline", onPress: Msg.SetDelete({ open: true }) })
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
          h.div.class("pb-delete-scope").children(
            h.span.class("pb-field-label").children("Links that stop working"),
            h.span.class("pb-mono pb-delete-url").attr("title", link).children(link),
            count === 0
              ? undefined
              : h.span
                  .class("pb-mono pb-delete-url pb-delete-url-split")
                  .attr("title", urls)
                  .children(
                    h.span.class("pb-delete-url-head").children(urlHead),
                    urlTail === ""
                      ? undefined
                      : h.span.class("pb-delete-url-tail").children(urlTail),
                  ),
            (detail.sharing.publicSharing?.shares ?? []).map((row) =>
              h.span
                .key(row.shareId)
                .class("pb-mono pb-delete-url pb-delete-external")
                .attrs({ title: `${row.host}/${row.path}`, "data-share-id": row.shareId })
                .children(`${row.host}/${row.path}`),
            ),
          ),
          h.label.class("pb-field").children(
            h.span
              .class("pb-field-label")
              .children("Type ", h.code.class("pb-code-chip").children("delete"), " to confirm"),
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
      h.p.children(accessSentenceWhole(detail.sharing)),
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
                    .children(Icon(h, "x", { size: 12 })),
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

const metaCard = (h: H, detail: DetailData) =>
  h.section
    .class("pb-card pb-card-pad pb-rail-card pb-detail-meta")
    .attr("aria-labelledby", "pb-meta-title")
    .children(
      h.h2.attr("id", "pb-meta-title").children("Details"),
      h.dl
        .class("pb-meta")
        .children(
          h.dt.children("Workspace"),
          h.dd.children(
            detail.sharing.workspace === "" ? "—" : workspaceLabel(detail.sharing.workspace),
          ),
          detail.repo === "" ? undefined : h.dt.children("Repository"),
          detail.repo === "" ? undefined : h.dd.class("pb-mono").children(detail.repo),
        ),
    );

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
        // An owner's rail holds Access and Tags, so Details moves under the latest version and both
        // columns end level. Without Tags the rail is short, and Details stays in it.
        h.div
          .class("pb-detail-main")
          .children(summaryCard(h, chrome, model, live), owner ? metaCard(h, live) : undefined),
        h.aside
          .class("pb-detail-rail")
          .attr("aria-label", "Properties")
          .children(
            accessCard(h, live),
            owner ? tagsCard(h, model, live) : undefined,
            owner ? undefined : metaCard(h, live),
          ),
        h.div.class("pb-detail-wide").children(versionTable(h, chrome, live)),
        owner ? h.div.class("pb-detail-wide").children(dangerZone(h, model, live)) : undefined,
      ),
      shareDialog(h, model, live.title, sharing, live.role, chrome.now),
      auditDrawer(h, model, live),
    ),
  ];
};
