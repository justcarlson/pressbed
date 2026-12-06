/**
 * `/connect`: connect a terminal or agent to this Pressbed, or deploy your own. A side column shows
 * who is signed in and where they can publish. The one-time code page is static: see `static.ts`.
 */
import type { Html } from "effect/ui/html";
import { Avatar, Badge, CodeBlock, Icon, PbTabs } from "../design-system/index.ts";
import { type Model, Msg } from "./messages.ts";
import { type Chrome, type ConnectData, pathPrefix, roleName, workspaceLabel } from "./model.ts";
import { csrfInput } from "./views.ts";

type H = Html.H<Msg>;

const STEPS = [
  "Generate one-time command",
  "Paste in your terminal or agent",
  "Approve in Pressbed",
] as const;

export const DEPLOY_TABS = [
  { value: "npx", label: "npx" },
  { value: "uvx", label: "uvx" },
  { value: "agent", label: "Agent prompt" },
] as const;

const deployCode = (connect: ConnectData, tab: string): string =>
  tab === "uvx"
    ? connect.commands.selfHostUvx
    : tab === "agent"
      ? connect.commands.selfHostAgent
      : connect.commands.selfHostNpx;

/** The sentence for an account that cannot publish. */
export const readOnlyText = (connect: ConnectData): string =>
  connect.readable.length > 0
    ? `Read-only access in ${connect.readable.join(", ")}.`
    : "You cannot publish here yet.";

const stepper = (h: H) =>
  h.ol
    .class("pb-stepper")
    .attr("aria-label", "Steps")
    .children(
      STEPS.map((step, index) =>
        h.li
          .key(step)
          .class("pb-step")
          .children(
            h.span
              .class("pb-step-num")
              .attr("aria-hidden", "true")
              .children(String(index + 1)),
            h.span.class("pb-step-text").children(step),
          ),
      ),
    );

const useCard = (h: H, chrome: Chrome, model: Model, connect: ConnectData) => {
  const publisher = connect.publishTo.length > 0;
  return h.section
    .class("pb-card pb-card-pad pb-connect-card")
    .attrs({ id: "use", "aria-labelledby": "pb-use-title" })
    .children(
      h.h2.attr("id", "pb-use-title").children("Use this Pressbed"),
      h.p.class("pb-muted").children("Publish drafts from your terminal or agent."),
      stepper(h),
      publisher
        ? h.form
            .class("pb-connect-form")
            .attrs({ method: "post", action: `${pathPrefix(chrome.baseUrl)}/connect/code` })
            .children(
              csrfInput(h, chrome.csrf),
              h.button
                .class("pb-button")
                .attrs({ type: "submit", "data-variant": "primary", "data-size": "md" })
                .children(Icon(h, "terminal", { size: 16 }), "Generate 10-min connect command"),
            )
        : h.div
            .class("pb-notice")
            .attr("role", "status")
            .children(
              h.p.children(readOnlyText(connect)),
              h.p.children("Ask your Pressbed admin for editor access to publish here."),
            ),
      publisher
        ? h.div.class("pb-connect-alt").children(
            h.p
              .class("pb-muted")
              .children("Or sign in from the browser. This command asks you to approve a code:"),
            CodeBlock(h, {
              code: connect.commands.npxBrowser,
              prompt: true,
              label: "Connect with npx",
              copied: model.copied === "npx-browser",
              onCopy: Msg.Copy({ key: "npx-browser", text: connect.commands.npxBrowser }),
            }),
          )
        : undefined,
    );
};

const deployCard = (h: H, model: Model, connect: ConnectData) => {
  const tab = DEPLOY_TABS.some((item) => item.value === model.connectTab)
    ? model.connectTab
    : "npx";
  const code = deployCode(connect, tab);
  return h.section
    .class("pb-card pb-card-pad pb-connect-card")
    .attrs({ id: "self-host", "aria-labelledby": "pb-deploy-title" })
    .children(
      h.h2.attr("id", "pb-deploy-title").children("Deploy your own"),
      h.p
        .class("pb-muted")
        .children("Run your own Pressbed on a machine with Docker. It works with Tailscale Serve."),
      PbTabs(h, {
        key: "deploy",
        value: tab,
        tabs: DEPLOY_TABS,
        label: "Install method",
        onSelect: (value) => Msg.ChoseConnectTab({ value }),
        children: [
          CodeBlock(h, {
            code,
            prompt: tab !== "agent",
            label: tab === "agent" ? "Agent prompt" : `Deploy with ${tab}`,
            copied: model.copied === `deploy-${tab}`,
            onCopy: Msg.Copy({ key: `deploy-${tab}`, text: code }),
          }),
        ],
      }),
    );
};

const identityCard = (h: H, chrome: Chrome, connect: ConnectData) => {
  const primary = connect.publishTo[0];
  const others = [
    ...connect.publishTo.slice(1),
    ...connect.readable.filter((name) => !connect.publishTo.includes(name)),
  ];
  return h.section
    .class("pb-card pb-card-pad pb-rail-card")
    .attr("aria-labelledby", "pb-identity-title")
    .children(
      h.h2.attr("id", "pb-identity-title").children("Signed in as"),
      h.div.class("pb-identity").children(
        Avatar(h, { name: chrome.account }),
        h.div.class("pb-identity-text").children(
          h.span.class("pb-identity-name").children(chrome.account),
          primary === undefined
            ? h.span.class("pb-muted").children("No publishing workspace")
            : h.span.class("pb-identity-ws").children(
                // The same role the account menu shows, then the workspace it publishes to.
                chrome.role === "" ? "" : `${roleName(chrome.role)} · `,
                `${workspaceLabel(primary)} workspace`,
                " ",
                Badge(h, { tone: "accent" }).children("Default"),
              ),
        ),
      ),
      others.length === 0
        ? undefined
        : h.p.class("pb-muted").children(`Also: ${others.map(workspaceLabel).join(", ")}`),
      h.a
        .class("pb-button")
        .attrs({
          href: `${pathPrefix(chrome.baseUrl)}/cli/auth`,
          "data-variant": "secondary",
          "data-size": "md",
        })
        .children(Icon(h, "key", { size: 16 }), "Manage API keys"),
    );
};

const tailscaleNote = (h: H) =>
  h.section
    .class("pb-card pb-card-pad pb-rail-card")
    .attr("aria-labelledby", "pb-tailscale-title")
    .children(
      h.h2.attr("id", "pb-tailscale-title").children("Private by default"),
      h.p
        .class("pb-muted")
        .children(
          "Works with Tailscale Serve. Only people on your tailnet can reach this Pressbed.",
        ),
    );

export const connectPage = (h: H, chrome: Chrome, model: Model, connect: ConnectData) => [
  h.div.class("pb-connect").children(
    h.div
      .class("pb-page-head")
      .children(
        h.h1.children("Connect"),
        h.p.class("pb-muted").children("Publish from a terminal or agent, or run your own."),
      ),
    h.div.class("pb-connect-grid").children(
      h.div
        .class("pb-connect-main")
        .children(useCard(h, chrome, model, connect), deployCard(h, model, connect)),
      h.aside
        .class("pb-connect-aside")
        .attr("aria-label", "Account")
        .children(identityCard(h, chrome, connect), tailscaleNote(h)),
    ),
  ),
];
