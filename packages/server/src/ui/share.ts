/**
 * The share panel: one view behind the draft page's Share dialog and the standalone share page.
 * Invite people or groups, change a role, remove access, set general access and copy the link.
 * An instance admin who owns or administers the draft also gets the Internet tab: encrypted links
 * and public pages outside the tailnet.
 */
import type { Html } from "effect/ui/html";
import {
  Avatar,
  Badge,
  Button,
  Icon,
  IconButton,
  IconLinkButton,
  LinkButton,
  type IconName,
  PbCheckbox,
  PbCombobox,
  PbDialog,
  PbSelect,
  PbTabs,
} from "../design-system/index.ts";
import { type ComposerMode, type Model, Msg } from "./messages.ts";
import {
  accessSentenceWhole,
  canExternalShare,
  type Chrome,
  copyNoteOf,
  dayLabel,
  pathPrefix,
  type PublicShareRow,
  type PublicSharing,
  type ScanFindingRow,
  type ShareData,
  type SharingData,
  workspaceLabel,
} from "./model.ts";

type H = Html.H<Msg>;

const ROLES = [
  { value: "viewer", label: "Viewer" },
  { value: "editor", label: "Editor" },
] as const;

export const pickValue = (type: string, value: string): string => `${type}:${value}`;

const accessIcon = (visibility: string): IconName =>
  visibility === "workspace"
    ? "users"
    : visibility === "authenticated"
      ? "key"
      : visibility === "link"
        ? "globe"
        : "lock";

/** The link that opens and shares the draft: `/d/<ref>/share`, falling back to `publicUrl`. */
export const draftLink = (sharing: SharingData): string =>
  sharing.shareUrl === "" ? sharing.publicUrl : sharing.shareUrl;

/** The last failed change, if any. */
export const noticeOf = (h: H, model: Model) =>
  model.notice === ""
    ? undefined
    : h.p.class("pb-notice").attr("role", "alert").children(model.notice);

export interface CopyBarOptions {
  /** Audience confirmation shown in the copy toast, such as `only you can open it`. */
  readonly note?: string | undefined;
  /** Draft title for mobile `navigator.share`. Present only for shareable draft links. */
  readonly shareTitle?: string | undefined;
}

/** A read-only URL field with a Copy button (and mobile Share button when supported). */
export const copyBar = (
  h: H,
  model: Model,
  key: string,
  url: string,
  primary: boolean,
  options: CopyBarOptions = {},
) => {
  const note = options.note;
  return h.div.class("pb-copy-bar").children(
    h.input
      .class("pb-input pb-copy-url")
      .attrs({ type: "text", readonly: "", value: url, "aria-label": "Draft link" }),
    Button(h, {
      variant: primary ? "primary" : "secondary",
      onPress:
        note === undefined ? Msg.Copy({ key, text: url }) : Msg.Copy({ key, text: url, note }),
    })
      .attr("data-copy", key)
      .children(
        Icon(h, model.copied === key ? "check" : "copy", { size: 16 }),
        h.span
          .attr("aria-live", "polite")
          .children(model.copied === key ? "Copied ✓" : "Copy link"),
      ),
    model.canShare && options.shareTitle !== undefined && url !== ""
      ? Button(h, {
          variant: "secondary",
          onPress: Msg.Shared({ title: options.shareTitle, url }),
        })
          .attr("data-native-share", key)
          .children(Icon(h, "share", { size: 16 }), "Share…")
      : undefined,
  );
};

const inviteRow = (h: H, model: Model, sharing: SharingData) => {
  const ready = model.invitePick !== null || model.inviteInput.trim() !== "";
  return h.form
    .class("pb-share-invite")
    .attr("aria-label", "Invite people")
    .on("submit", Msg.Invited(), { preventDefault: true })
    .children(
      PbCombobox(h, {
        key: "invite",
        open: model.inviteOpen,
        value: model.invitePick,
        inputValue: model.inviteInput,
        items: sharing.picks.map((pick) => ({
          value: pickValue(pick.type, pick.value),
          label: pick.name,
          detail: pick.detail,
        })),
        label: "Add people or groups",
        placeholder: "Add people, groups or emails…",
        emptyText: "Press Invite to add this email or login.",
        onOpenChange: (open) => Msg.SetInvite({ open }),
        onPick: (value) => Msg.PickedInvite({ value }),
        onInput: (value, reason) =>
          reason === "input-change" || reason === "clear-press"
            ? Msg.EditedInvite({ value })
            : undefined,
      }),
      PbSelect(h, {
        key: "invite-role",
        open: model.openSelect === "invite-role",
        value: model.inviteRole,
        items: ROLES,
        label: "Role for new people",
        onOpenChange: (open) => Msg.SetSelect({ key: "invite-role", open }),
        onPick: (role) => Msg.ChoseInviteRole({ role }),
      }),
      Button(h, {
        variant: "primary",
        type: "submit",
        disabled: !ready,
        loading: model.busy,
      }).children("Invite"),
    );
};

const people = (h: H, model: Model, sharing: SharingData, editable: boolean) =>
  sharing.grants.length === 0
    ? h.p.class("pb-muted pb-share-empty").children("No one is invited yet.")
    : h.ul.class("pb-share-people").children(
        sharing.grants.map((grant) => {
          const key = `role:${grant.type}:${grant.value}`;
          return h.li
            .key(key)
            .class("pb-share-person")
            .children(
              h.div
                .class("pb-share-ident")
                .children(
                  Avatar(h, { name: grant.name }),
                  h.div
                    .class("pb-share-who")
                    .children(
                      h.span.class("pb-share-name").children(grant.name),
                      h.span.class("pb-share-sub").children(grant.sub),
                    ),
                ),
              editable
                ? PbSelect(h, {
                    key,
                    open: model.openSelect === key,
                    value: grant.role === "editor" ? "editor" : "viewer",
                    items: ROLES,
                    label: `Role for ${grant.name}`,
                    onOpenChange: (open) => Msg.SetSelect({ key, open }),
                    onPick: (role) =>
                      Msg.ChoseGrantRole({ type: grant.type, value: grant.value, role }),
                  })
                : h.span
                    .class("pb-share-sub")
                    .children(grant.role === "editor" ? "Editor" : "Viewer"),
              editable
                ? IconButton(h, {
                    icon: "x",
                    label: `Remove ${grant.name}`,
                    onPress: Msg.Revoked({ type: grant.type, value: grant.value }),
                  }).class("pb-share-remove")
                : undefined,
            );
        }),
      );

const workspacePicker = (h: H, model: Model, sharing: SharingData) => {
  const hasDestination = sharing.workspaces.some(
    (workspace) => workspace.name !== sharing.workspace,
  );
  // With nowhere to move, the helper sentence already names the workspace: no second badge.
  if (!sharing.canMove || !hasDestination) return undefined;
  const hasCurrent = sharing.workspaces.some((workspace) => workspace.name === sharing.workspace);
  const items = [
    ...(!hasCurrent && sharing.workspace !== ""
      ? [
          {
            value: sharing.workspace,
            label: `${workspaceLabel(sharing.workspace)} (current)`,
            disabled: true,
          },
        ]
      : []),
    ...sharing.workspaces.map((workspace) => ({
      value: workspace.name,
      label:
        workspace.members > 0
          ? `${workspaceLabel(workspace.name)} · ${workspace.members} member${workspace.members === 1 ? "" : "s"}`
          : workspaceLabel(workspace.name),
    })),
  ];
  return PbSelect(h, {
    key: "workspace",
    open: model.openSelect === "workspace",
    value: sharing.workspace,
    items,
    label: "Workspace",
    onOpenChange: (open) => Msg.SetSelect({ key: "workspace", open }),
    onPick: (value) => Msg.ChoseWorkspace({ value }),
  });
};

const generalAccess = (h: H, model: Model, sharing: SharingData, editable: boolean) => {
  const picker = editable ? workspacePicker(h, model, sharing) : undefined;
  const sentence = accessSentenceWhole(sharing);
  // A short sentence beside a lone select reads as one line on a short screen; a long one stacks below at full width.
  const inline = picker === undefined && sentence.length <= 40;
  return h.section
    .class("pb-share-access")
    .attrs({
      "aria-labelledby": "pb-share-access-title",
      "data-helper": inline ? "inline" : "stacked",
    })
    .children(
      h.h3.attr("id", "pb-share-access-title").children("General access"),
      h.div.class("pb-share-access-row").children(
        h.span
          .class("pb-share-access-icon")
          .attr("aria-hidden", "true")
          .children(Icon(h, accessIcon(sharing.visibility), { size: 18 })),
        editable
          ? PbSelect(h, {
              key: "access",
              open: model.openSelect === "access",
              value: sharing.visibility,
              items: sharing.access,
              label: "Who can open this draft",
              onOpenChange: (open) => Msg.SetSelect({ key: "access", open }),
              onPick: (value) => Msg.ChoseAccess({ value }),
            })
          : h.span.children(
              sharing.access.find((item) => item.value === sharing.visibility)?.label ??
                sharing.visibility,
            ),
        picker,
      ),
      h.p.class("pb-share-helper").children(sentence),
    );
};

const footer = (h: H, model: Model, sharing: SharingData, title: string) => {
  const url = draftLink(sharing);
  return h.div.class("pb-share-footer").children(
    copyBar(h, model, "share-link", url, true, { note: copyNoteOf(sharing), shareTitle: title }),
    IconLinkButton(h, { href: url, icon: "externalLink", label: "Open draft in new tab" }).attrs({
      target: "_blank",
      rel: "noopener noreferrer",
    }),
  );
};

/** The roles that may change who has access on the tailnet. */
const EDIT_ROLES: ReadonlySet<string> = new Set(["owner", "admin", "editor"]);

/** The copy key of the one-time link banner. */
export const BANNER_KEY = "public-banner";

const tailnetPanel = (h: H, model: Model, sharing: SharingData, editable: boolean, title: string) =>
  h.div
    .class("pb-share-panel")
    .children(
      h.div
        .class("pb-share-col")
        .children(
          editable ? inviteRow(h, model, sharing) : undefined,
          h.h3.class("pb-share-heading").children("People with access"),
          people(h, model, sharing, editable),
        ),
      h.div
        .class("pb-share-col")
        .children(generalAccess(h, model, sharing, editable), footer(h, model, sharing, title)),
    );

// ---------------------------------------------------------------------------------------------
// Internet links
// ---------------------------------------------------------------------------------------------

const TTLS = [
  { value: "7d", label: "7 days" },
  { value: "14d", label: "14 days" },
  { value: "30d", label: "30 days" },
  { value: "90d", label: "90 days" },
  { value: "none", label: "Never" },
] as const;

const FINDING_GROUP_LIMIT = 8;

/** A 44px toggle chip in a group of exclusive choices. */
const optionChip = (h: H, label: string, pressed: boolean, message: Msg) =>
  h.button
    .class("pb-option-chip")
    .attrs({ type: "button", "aria-pressed": pressed ? "true" : "false" })
    .on("click", message)
    .children(pressed ? Icon(h, "check", { size: 14 }) : undefined, label);

const plural = (count: number, one: string, many = `${one}s`): string =>
  `${count} ${count === 1 ? one : many}`;

/** `s.example.com/s/abc…`: the link without its scheme or key. */
const whereOf = (row: PublicShareRow): string => `${row.host}/${row.path}`;

const bannerView = (h: H, model: Model, title: string) => {
  const banner = model.banner;
  if (banner === null) return undefined;
  const e2ee = banner.mode === "e2ee";
  return h.section
    .class("pb-public-banner")
    .attrs({ "data-mode": banner.mode, "aria-labelledby": "pb-public-banner-title" })
    .children(
      h.h3
        .attr("id", "pb-public-banner-title")
        .class("pb-public-banner-title")
        .children(
          Icon(h, e2ee ? "lock" : "globe", { size: 16 }),
          e2ee ? "Encrypted link ready" : "Public page is live",
        ),
      e2ee
        ? h.p
            .class("pb-public-warn")
            .attr("role", "note")
            .children(
              Icon(h, "alertTriangle", { size: 16 }),
              h.span.children("Shown once — this encryption key is not stored. Copy it now."),
            )
        : undefined,
      h.div
        .class("pb-public-url")
        .attrs({
          role: "textbox",
          "aria-readonly": "true",
          "aria-label": e2ee ? "Encrypted link with its key" : "Public page link",
          tabindex: "0",
        })
        .on("focus", Msg.SelectedBannerUrl())
        .children(banner.url),
      h.div.class("pb-public-banner-actions").children(
        Button(h, {
          variant: banner.copied ? "secondary" : "primary",
          onPress: Msg.Copy({ key: BANNER_KEY, text: banner.url }),
        })
          .attr("data-copy", BANNER_KEY)
          .children(
            Icon(h, banner.copied ? "check" : "copy", { size: 16 }),
            h.span.attr("aria-live", "polite").children(banner.copied ? "Copied ✓" : "Copy link"),
          ),
        e2ee
          ? model.canShare
            ? Button(h, { variant: "secondary", onPress: Msg.Shared({ title, url: banner.url }) })
                .attr("data-native-share", BANNER_KEY)
                .children(Icon(h, "share", { size: 16 }), "Share…")
            : undefined
          : LinkButton(h, { href: banner.url })
              .attrs({ target: "_blank", rel: "noopener noreferrer" })
              .children(Icon(h, "externalLink", { size: 16 }), "Open"),
        Button(h, { variant: "ghost", onPress: Msg.DismissedBanner() }).children("Dismiss"),
      ),
      e2ee && banner.passphrase
        ? h.p.class("pb-public-hint").children("Send the passphrase separately.")
        : undefined,
    );
};

const revokeConfirm = (h: H, row: PublicShareRow) =>
  h.div
    .class("pb-public-confirm")
    .attrs({ role: "group", "aria-label": `Revoke ${whereOf(row)}` })
    .children(
      h.p.children(
        "Revoke this link? It stops working for everyone.",
        row.mode === "public" ? " This slug stays locked for 8 days." : undefined,
      ),
      h.div.class("pb-public-confirm-actions").children(
        Button(h, { variant: "secondary", onPress: Msg.CancelledRevoke() }).children("Cancel"),
        Button(h, {
          variant: "destructive",
          onPress: Msg.ConfirmedRevoke({ shareId: row.shareId }),
        })
          .attr("data-confirm-revoke", row.shareId)
          .children("Revoke link"),
      ),
    );

const shareRow = (h: H, model: Model, block: PublicSharing, row: PublicShareRow, now: number) => {
  const revoking = row.status === "revoking" || model.revoking.includes(row.shareId);
  const outdated = row.draftVersion > 0 && row.draftVersion < block.latestVersion;
  const expiry = row.expiresAt === "" ? "Never expires" : `Expires ${dayLabel(row.expiresAt, now)}`;
  const fresh =
    model.banner !== null && model.banner.shareId === row.shareId && model.banner.url !== "";
  const copyKey = row.mode === "public" ? `public:${row.shareId}` : BANNER_KEY;
  const copyText = row.mode === "public" ? row.url : (model.banner?.url ?? "");
  const copied =
    row.mode === "public" ? model.copied === copyKey : fresh && (model.banner?.copied ?? false);
  const canCopy = row.mode === "public" ? row.url !== "" : fresh;
  return h.li
    .key(row.shareId)
    .class("pb-public-row")
    .attrs({ "data-share-id": row.shareId, "data-mode": row.mode })
    .children(
      h.div
        .class("pb-public-row-head")
        .children(
          Badge(h, { tone: row.mode === "public" ? "warning" : "accent" }).children(
            row.mode === "public" ? "Public" : "Encrypted",
          ),
          h.span.class("pb-public-where").attr("title", whereOf(row)).children(whereOf(row)),
        ),
      h.div
        .class("pb-public-meta")
        .children(
          h.span.children(`v${row.draftVersion}`),
          outdated ? Badge(h, { tone: "warning" }).children("Outdated") : undefined,
          h.span.children(expiry),
          row.hasPassphrase ? Badge(h).children("Passphrase") : undefined,
          revoking
            ? Badge(h, { tone: "neutral" }).attr("role", "status").children("Revoking…")
            : Badge(h, { tone: "success" }).children("Live"),
        ),
      row.mode === "e2ee" && !fresh
        ? h.p
            .class("pb-public-nokey")
            .children("Key not stored — revoke and create a new link if lost")
        : undefined,
      model.revokeConfirm === row.shareId
        ? revokeConfirm(h, row)
        : h.div.class("pb-public-row-actions").children(
            canCopy
              ? Button(h, {
                  variant: "secondary",
                  onPress: Msg.Copy({ key: copyKey, text: copyText }),
                })
                  .attr("data-copy", copyKey)
                  .children(
                    Icon(h, copied ? "check" : "copy", { size: 16 }),
                    h.span.attr("aria-live", "polite").children(copied ? "Copied ✓" : "Copy"),
                  )
              : undefined,
            row.mode === "public" && row.url !== ""
              ? LinkButton(h, { href: row.url })
                  .attrs({ target: "_blank", rel: "noopener noreferrer" })
                  .children(Icon(h, "externalLink", { size: 16 }), "Open")
              : undefined,
            Button(h, {
              variant: "destructive-outline",
              disabled: revoking,
              onPress: Msg.AskedRevoke({ shareId: row.shareId }),
            })
              .attr("data-revoke", row.shareId)
              .children("Revoke"),
          ),
    );
};

const shareList = (h: H, model: Model, block: PublicSharing, now: number) =>
  h.section
    .class("pb-public-list")
    .attr("aria-labelledby", "pb-public-list-title")
    .children(
      h.h3.class("pb-share-heading").attr("id", "pb-public-list-title").children("Internet links"),
      block.shares.length === 0
        ? h.p
            .class("pb-muted pb-share-empty")
            .children("No internet links yet. Create an encrypted link or a public page below.")
        : h.ul
            .class("pb-public-rows")
            .children(block.shares.map((row) => shareRow(h, model, block, row, now))),
    );

interface FindingGroup {
  readonly rule: string;
  readonly kind: string;
  readonly items: ReadonlyArray<ScanFindingRow>;
}

const groupFindings = (findings: ReadonlyArray<ScanFindingRow>): ReadonlyArray<FindingGroup> => {
  const groups = new Map<string, Array<ScanFindingRow>>();
  for (const item of findings) groups.set(item.rule, [...(groups.get(item.rule) ?? []), item]);
  return [...groups].map(([rule, items]) => ({
    rule,
    kind: items[0]?.kind ?? "credential",
    items,
  }));
};

const placeOf = (item: ScanFindingRow): string =>
  item.page === "" || item.page === "index.html"
    ? `line ${item.line}`
    : `${item.page} line ${item.line}`;

const scanCallout = (h: H, model: Model, mode: ComposerMode) => {
  if (model.findings.length === 0 || model.findingsMode !== mode) return undefined;
  const groups = groupFindings(model.findings);
  const shown = groups.slice(0, FINDING_GROUP_LIMIT);
  const rest = groups.length - shown.length;
  const topologyOnly = model.findings.every((item) => item.kind === "topology");
  const ackable = mode === "e2ee" && topologyOnly;
  return h.div
    .class("pb-scan-callout")
    .attrs({ role: "alert", "data-kind": topologyOnly ? "topology" : "credential" })
    .children(
      h.p
        .class("pb-scan-title")
        .children(
          Icon(h, "alertTriangle", { size: 16 }),
          topologyOnly
            ? "This draft names internal hosts or addresses."
            : "This draft contains secrets. Remove them, publish a new version and try again.",
        ),
      h.ul.class("pb-scan-groups").children(
        shown.map((group) =>
          h.li
            .key(group.rule)
            .class("pb-scan-group")
            .children(
              h.code.children(group.rule),
              h.span
                .class("pb-muted")
                .children(
                  ` · ${plural(group.items.length, "match", "matches")} · ${group.items
                    .slice(0, 3)
                    .map(placeOf)
                    .join(", ")}${group.items.length > 3 ? "…" : ""}`,
                ),
            ),
        ),
      ),
      rest > 0 ? h.p.class("pb-muted").children(`and ${rest} more`) : undefined,
      ackable
        ? PbCheckbox(h, {
            key: "topo-ack",
            checked: model.topoAck,
            label: "I reviewed these topology references and still want to encrypt and share them",
            onCheckedChange: (checked) => Msg.ToggledTopoAck({ checked }),
          })
        : undefined,
    );
};

const passphraseField = (h: H, model: Model) =>
  h.div.class("pb-public-field").children(
    h.label.attr("for", "pb-public-passphrase").children("Passphrase (optional)"),
    h.div.class("pb-public-pass").children(
      h.input
        .class("pb-input")
        .attrs({
          id: "pb-public-passphrase",
          type: model.showPassphrase ? "text" : "password",
          autocomplete: "new-password",
          spellcheck: "false",
          value: model.passphrase,
          maxlength: "256",
        })
        .on("input", ({ value }) => Msg.EditedPassphrase({ value })),
      IconButton(h, {
        icon: "eye",
        label: model.showPassphrase ? "Hide passphrase" : "Show passphrase",
        onPress: Msg.ToggledPassphrase(),
      }).attr("aria-pressed", model.showPassphrase ? "true" : "false"),
    ),
    h.p
      .class("pb-public-hint")
      .children("Readers type it after opening the link. Pressbed never stores it."),
  );

const slugFields = (h: H, model: Model, block: PublicSharing) => {
  const slug = model.publicSlug.trim();
  return [
    h.div.class("pb-public-field").children(
      h.label.attr("for", "pb-public-slug").children("Page address"),
      h.div.class("pb-public-slug").children(
        h.span.class("pb-public-prefix").children(`${block.hostShare}/p/`),
        h.input
          .class("pb-input")
          .attrs({
            id: "pb-public-slug",
            type: "text",
            autocomplete: "off",
            spellcheck: "false",
            placeholder: "from the title",
            value: model.publicSlug,
            maxlength: "64",
          })
          .on("input", ({ value }) => Msg.EditedSlug({ value })),
      ),
    ),
    PbCheckbox(h, {
      key: "public-replace",
      checked: model.publicReplace,
      label: `Replace existing /p/${slug === "" ? "<slug>" : slug}`,
      onCheckedChange: (checked) => Msg.ToggledReplace({ checked }),
    }),
    h.div.class("pb-public-ack").children(
      PbCheckbox(h, {
        key: "public-ack",
        checked: model.publicAck,
        label: "Anyone on the internet with this link can read this snapshot without a key.",
        onCheckedChange: (checked) => Msg.ToggledPublicAck({ checked }),
      }),
    ),
  ];
};

const composerView = (h: H, model: Model, block: PublicSharing, mode: "e2ee" | "public") => {
  const splitHosts =
    block.hostS !== "" && block.hostShare !== "" && block.hostS !== block.hostShare;
  const host = !splitHosts
    ? "share"
    : model.publicHost === ""
      ? mode === "e2ee"
        ? "s"
        : "share"
      : model.publicHost;
  const hosts = splitHosts
    ? [
        { value: "s", label: block.hostS },
        { value: "share", label: block.hostShare },
      ]
    : [];
  return h.form
    .class("pb-public-composer")
    .attrs({ "aria-labelledby": "pb-public-composer-title", "data-mode": mode })
    .on("submit", Msg.SubmittedPublic(), { preventDefault: true })
    .children(
      h.div
        .class("pb-public-composer-head")
        .children(
          h.h3
            .attr("id", "pb-public-composer-title")
            .children(mode === "e2ee" ? "New encrypted link" : "New public page"),
          h.p.class("pb-muted").children(`Publishes v${block.latestVersion} as it is now`),
        ),
      hosts.length > 1
        ? h.div.class("pb-public-field").children(
            h.span.class("pb-public-label").attr("id", "pb-public-host-label").children("Host"),
            h.div
              .class("pb-chip-row")
              .attrs({ role: "group", "aria-labelledby": "pb-public-host-label" })
              .children(
                hosts.map((item) =>
                  optionChip(
                    h,
                    item.label,
                    host === item.value,
                    Msg.ChosePublicHost({ host: item.value }),
                  ),
                ),
              ),
          )
        : undefined,
      h.div.class("pb-public-field").children(
        h.span.class("pb-public-label").attr("id", "pb-public-ttl-label").children("Expires after"),
        h.div
          .class("pb-chip-row")
          .attrs({ role: "group", "aria-labelledby": "pb-public-ttl-label" })
          .children(
            TTLS.map((item) =>
              optionChip(
                h,
                item.label,
                model.publicTtl === item.value,
                Msg.ChosePublicTtl({ ttl: item.value }),
              ),
            ),
          ),
      ),
      mode === "e2ee" ? passphraseField(h, model) : slugFields(h, model, block),
      scanCallout(h, model, mode),
      model.publicError === ""
        ? undefined
        : h.p.class("pb-notice").attr("role", "alert").children(model.publicError),
      h.div.class("pb-public-composer-actions").children(
        Button(h, { variant: "secondary", onPress: Msg.ClosedComposer() }).children("Cancel"),
        Button(h, {
          variant: "primary",
          type: "submit",
          loading: model.publicBusy,
          disabled: mode === "public" && !model.publicAck,
        }).children(mode === "e2ee" ? "Create encrypted link" : "Publish public page"),
      ),
    );
};

const createView = (h: H, model: Model, block: PublicSharing, disabled: boolean) => {
  if (!disabled && (model.composer === "e2ee" || model.composer === "public")) {
    return composerView(h, model, block, model.composer);
  }
  return h.div.class("pb-public-create").children(
    disabled
      ? h.p
          .class("pb-public-disabled")
          .attr("role", "note")
          .children("Enable this draft to create new internet links.")
      : undefined,
    h.div.class("pb-public-create-actions").children(
      Button(h, {
        variant: "secondary",
        disabled,
        onPress: Msg.OpenedComposer({ mode: "e2ee" }),
      }).children(Icon(h, "lock", { size: 16 }), "New encrypted link"),
      Button(h, {
        variant: "secondary",
        disabled,
        onPress: Msg.OpenedComposer({ mode: "public" }),
      }).children(Icon(h, "globe", { size: 16 }), "New public page"),
    ),
    model.publicError === "" || model.composer !== ""
      ? undefined
      : h.p.class("pb-notice").attr("role", "alert").children(model.publicError),
  );
};

const internetPanel = (h: H, model: Model, block: PublicSharing, title: string, now: number) => {
  const disabled = model.detail?.disabled ?? block.disabled;
  return h.div
    .class("pb-public-panel")
    .children(
      bannerView(h, model, title),
      shareList(h, model, block, now),
      createView(h, model, block, disabled),
    );
};

export interface SharePanelOptions {
  /** The caller's role on the draft. A viewer may only look. */
  readonly role: string;
  /** The caller may manage internet links: the server sent an enabled `publicSharing`. */
  readonly canExternalShare: boolean;
  readonly title?: string | undefined;
  /** The clock for expiry labels. */
  readonly now?: number | undefined;
}

/** The panel. With internet links it has a Tailnet and an Internet tab. */
export const SharePanel = (
  h: H,
  model: Model,
  sharing: SharingData,
  options: SharePanelOptions,
) => {
  const title = options.title ?? "";
  const tailnet = tailnetPanel(h, model, sharing, EDIT_ROLES.has(options.role), title);
  const block = sharing.publicSharing;
  if (!options.canExternalShare || block === null) return tailnet;
  const tab = model.shareTab === "internet" ? "internet" : "tailnet";
  return h.div.class("pb-share-tabs").children(
    PbTabs(h, {
      key: "share-tabs",
      value: tab,
      tabs: [
        { value: "tailnet", label: "Tailnet" },
        { value: "internet", label: `Internet · ${block.shares.length}` },
      ],
      label: "Where to share",
      onSelect: (value) => Msg.ChoseShareTab({ value }),
      children: [
        tab === "internet"
          ? internetPanel(h, model, block, title, options.now ?? Date.now())
          : tailnet,
      ],
    }),
  );
};

/** The Share dialog on the draft page. */
export const shareDialog = (
  h: H,
  model: Model,
  title: string,
  sharing: SharingData,
  role: string,
  now?: number,
) => {
  const external = canExternalShare(sharing);
  return PbDialog(h, {
    key: "share",
    open: model.shareOpen,
    title: `Share “${title}”`,
    size: "lg",
    popupClass: external ? "pb-share-dialog pb-share-dialog-tabs" : "pb-share-dialog",
    // The reason lets the update keep the dialog open when Escape or an outside press meant an
    // inner popup (a Select or the invite Combobox), or would lose an uncopied one-time key.
    onOpenChange: (open, reason) => Msg.SetShare({ open, reason }),
    children: [SharePanel(h, model, sharing, { role, canExternalShare: external, title, now })],
    closeButton: true,
    footer: [Button(h, { onPress: Msg.SetShare({ open: false }) }).children("Done")],
  });
};

/**
 * `/dashboard/drafts/:ref/share`: the same panel as an in-page card that SSR shows with no script.
 * It is a plain section, not a dialog: nothing outside it can dismiss it, and `Done` is a link.
 */
export const sharePage = (h: H, chrome: Chrome, model: Model, share: ShareData) => {
  const sharing = model.sharing ?? share.sharing;
  const back = `${pathPrefix(chrome.baseUrl)}${share.returnPath}`;
  const external = canExternalShare(sharing);
  return [
    h.div.class("pb-share-page").children(
      noticeOf(h, model),
      h.section
        .class(external ? "pb-card pb-share-card pb-share-card-tabs" : "pb-card pb-share-card")
        .attr("aria-labelledby", "pb-share-page-title")
        .children(
          h.header
            .class("pb-share-card-head")
            .children(
              h.h1
                .class("pb-share-card-title")
                .attr("id", "pb-share-page-title")
                .children(`Share “${share.title}”`),
              IconLinkButton(h, { href: back, icon: "x", label: "Close and go back" }),
            ),
          SharePanel(h, model, sharing, {
            role: share.role,
            canExternalShare: external,
            title: share.title,
            now: chrome.now,
          }),
          h.footer
            .class("pb-share-card-foot")
            .children(LinkButton(h, { href: back }).children("Done")),
        ),
    ),
  ];
};
