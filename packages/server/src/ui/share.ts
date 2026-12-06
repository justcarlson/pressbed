/**
 * The share panel: one view behind the draft page's Share dialog and the standalone share page.
 * Invite people or groups, change a role, remove access, set general access and copy the link.
 */
import type { Html } from "effect/ui/html";
import {
  Avatar,
  Button,
  Icon,
  IconButton,
  type IconName,
  PbCombobox,
  PbDialog,
  PbSelect,
} from "../design-system/index.ts";
import { type Model, Msg } from "./messages.ts";
import {
  accessSentenceWhole,
  type Chrome,
  copyNoteOf,
  pathPrefix,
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
      Button(h, { variant: "primary", type: "submit", disabled: !ready || model.busy }).children(
        "Invite",
      ),
    );
};

const people = (h: H, model: Model, sharing: SharingData) =>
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
              PbSelect(h, {
                key,
                open: model.openSelect === key,
                value: grant.role === "editor" ? "editor" : "viewer",
                items: ROLES,
                label: `Role for ${grant.name}`,
                onOpenChange: (open) => Msg.SetSelect({ key, open }),
                onPick: (role) =>
                  Msg.ChoseGrantRole({ type: grant.type, value: grant.value, role }),
              }),
              IconButton(h, {
                icon: "x",
                label: `Remove ${grant.name}`,
                onPress: Msg.Revoked({ type: grant.type, value: grant.value }),
              }).class("pb-share-remove"),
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

const generalAccess = (h: H, model: Model, sharing: SharingData) => {
  const picker = workspacePicker(h, model, sharing);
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
        PbSelect(h, {
          key: "access",
          open: model.openSelect === "access",
          value: sharing.visibility,
          items: sharing.access,
          label: "Who can open this draft",
          onOpenChange: (open) => Msg.SetSelect({ key: "access", open }),
          onPick: (value) => Msg.ChoseAccess({ value }),
        }),
        picker,
      ),
      h.p.class("pb-share-helper").children(sentence),
    );
};

const footer = (h: H, model: Model, sharing: SharingData, title: string) => {
  const url = draftLink(sharing);
  return h.div.class("pb-share-footer").children(
    copyBar(h, model, "share-link", url, true, { note: copyNoteOf(sharing), shareTitle: title }),
    h.a
      .class("pb-button pb-icon-button")
      .attrs({
        href: url,
        target: "_blank",
        rel: "noopener noreferrer",
        "data-variant": "ghost",
        "data-size": "md",
        "aria-label": "Open draft in new tab",
        title: "Open draft in new tab",
      })
      .children(Icon(h, "externalLink")),
  );
};

/** The panel. `editable` is false for a role that may only look. */
export const SharePanel = (
  h: H,
  model: Model,
  sharing: SharingData,
  editable: boolean,
  title = "",
) =>
  h.div
    .class("pb-share-panel")
    .children(
      h.div
        .class("pb-share-col")
        .children(
          editable ? inviteRow(h, model, sharing) : undefined,
          h.h3.class("pb-share-heading").children("People with access"),
          people(h, model, sharing),
        ),
      h.div
        .class("pb-share-col")
        .children(generalAccess(h, model, sharing), footer(h, model, sharing, title)),
    );

/** The Share dialog on the draft page. */
export const shareDialog = (h: H, model: Model, title: string, sharing: SharingData) =>
  PbDialog(h, {
    key: "share",
    open: model.shareOpen,
    title: `Share “${title}”`,
    size: "lg",
    popupClass: "pb-share-dialog",
    // The reason lets the update keep the dialog open when Escape or an outside press meant an
    // inner popup: a Select or the invite Combobox.
    onOpenChange: (open, reason) => Msg.SetShare({ open, reason }),
    children: [SharePanel(h, model, sharing, true, title)],
    closeButton: true,
    footer: [Button(h, { onPress: Msg.SetShare({ open: false }) }).children("Done")],
  });

/**
 * `/dashboard/drafts/:ref/share`: the same panel as an in-page card that SSR shows with no script.
 * It is a plain section, not a dialog: nothing outside it can dismiss it, and `Done` is a link.
 */
export const sharePage = (h: H, chrome: Chrome, model: Model, share: ShareData) => {
  const sharing = model.sharing ?? share.sharing;
  const back = `${pathPrefix(chrome.baseUrl)}${share.returnPath}`;
  return [
    h.div.class("pb-share-page").children(
      noticeOf(h, model),
      h.section
        .class("pb-card pb-share-card")
        .attr("aria-labelledby", "pb-share-page-title")
        .children(
          h.header.class("pb-share-card-head").children(
            h.h1
              .class("pb-share-card-title")
              .attr("id", "pb-share-page-title")
              .children(`Share “${share.title}”`),
            h.a
              .class("pb-button pb-icon-button")
              .attrs({
                href: back,
                "data-variant": "ghost",
                "data-size": "md",
                "aria-label": "Close and go back",
                title: "Close and go back",
              })
              .children(Icon(h, "x")),
          ),
          SharePanel(h, model, sharing, true, share.title),
          h.footer
            .class("pb-share-card-foot")
            .children(
              h.a
                .class("pb-button")
                .attrs({ href: back, "data-variant": "secondary", "data-size": "md" })
                .children("Done"),
            ),
        ),
    ),
  ];
};
