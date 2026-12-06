/**
 * The static pages: sign-in, the one-time key, the one-time connect command and the sign-in error
 * pages. They carry a secret or
 * run before a session exists, so the server renders them to plain HTML. They ship no script and
 * no state, and their CSP keeps `script-src 'none'`. Each page is a leaf component without a model.
 */
import { Schema } from "effect";
import { Html } from "effect/ui/html";
import { AppShell, CodeBlock, Icon, PressbedMark } from "../design-system/index.ts";
import { NAV_HREFS, NAV_LABELS, NAVS } from "./nav.ts";

type H = Html.H<never>;

const csrfInput = (h: H, csrf: string) =>
  h.input.attrs({ type: "hidden", name: "csrf", value: csrf });

const button = (h: H, label: string, variant: "primary" | "secondary" = "secondary") =>
  h.button
    .class("pb-button")
    .attrs({ type: "submit", "data-variant": variant, "data-size": "lg" })
    .children(label);

const linkButton = (h: H, href: string, label: string, variant: "primary" | "secondary") =>
  h.a
    .class("pb-button")
    .attrs({ href, "data-variant": variant, "data-size": "lg" })
    .children(label);

const head = (h: H, title: string, lead: string) =>
  h.div
    .class("pb-auth-head")
    .children(
      h.span.class("pb-mark").children(PressbedMark(h, { label: "Pressbed" })),
      h.h1.children(title),
      h.p.children(lead),
    );

const props = <F extends Schema.Struct.Fields>(fields: F) => Schema.Struct(fields);

// --- Sign in -------------------------------------------------------------------------------

export const SignInProps = props({
  baseUrl: Schema.String,
  csrf: Schema.String,
  next: Schema.String,
  tailscale: Schema.Boolean,
  apiKey: Schema.Boolean,
  oidc: Schema.Boolean,
});

export const SignInPage = Html.component({
  name: "SignInPage",
  props: SignInProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { baseUrl, csrf, next, tailscale, apiKey, oidc } = h.props;
    const action = `${baseUrl}/auth/sign-in`;
    const hidden = [
      csrfInput(h, csrf),
      h.input.attrs({ type: "hidden", name: "next", value: next }),
    ];
    const sections = [
      oidc
        ? linkButton(
            h,
            `${baseUrl}/auth/oidc/start?next=${encodeURIComponent(next)}`,
            "Continue with single sign-on",
            "primary",
          )
        : undefined,
      tailscale
        ? h.form
            .attrs({ method: "post", action })
            .children(
              ...hidden,
              h.input.attrs({ type: "hidden", name: "method", value: "tailscale" }),
              button(h, "Continue with Tailscale", "primary"),
            )
        : undefined,
      (oidc || tailscale) && apiKey ? h.div.class("pb-auth-divider").children("or") : undefined,
      apiKey
        ? h.form.attrs({ method: "post", action }).children(
            ...hidden,
            h.label.attr("for", "token").children("API key"),
            h.input.class("pb-input").attrs({
              id: "token",
              name: "token",
              type: "password",
              autocomplete: "current-password",
              placeholder: "pb_...",
              required: "",
              maxlength: "512",
            }),
            button(h, "Sign in with API key", oidc || tailscale ? "secondary" : "primary"),
            h.p
              .class("pb-auth-note")
              .children(
                "Paste a key from API keys, ",
                h.span
                  .class("pb-keep")
                  .children("or run ", h.code.class("pb-cmd-pill").children("pressbed auth login")),
                " from your terminal.",
              ),
          )
        : undefined,
      !oidc && !tailscale && !apiKey
        ? h.p.class("pb-auth-note").children("No sign-in method is on. Ask an admin.")
        : undefined,
    ];
    return h.div
      .class("pb-auth-page")
      .children(
        h.main
          .class("pb-card pb-auth-card")
          .children(
            head(h, "Sign in to Pressbed", "Manage drafts and connect your agents."),
            ...sections,
          ),
      );
  },
});

// --- One-time key ----------------------------------------------------------------------------

export const KeyProps = props({
  baseUrl: Schema.String,
  name: Schema.String,
  token: Schema.String,
});

export const KeyPage = Html.component({
  name: "KeyPage",
  props: KeyProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { baseUrl, name, token } = h.props;
    return h.div.class("pb-auth-page").children(
      h.main.class("pb-card pb-auth-card pb-auth-card-wide").children(
        head(h, "Your new API key", "Copy this key now. Pressbed shows each key once."),
        h.div.class("pb-stack").children(
          h.label.attr("for", "key").children(name === "" ? "API key" : name),
          h.input.class("pb-input pb-key-value").attrs({
            id: "key",
            readonly: "",
            value: token,
            autocomplete: "off",
            spellcheck: "false",
          }),
          h.p
            .class("pb-auth-note")
            .children(
              "Paste the key into ",
              h.code.class("pb-cmd-pill").children("pressbed auth login"),
              " in your terminal.",
            ),
        ),
        h.a
          .class("pb-button")
          .attrs({ href: `${baseUrl}/cli/auth`, "data-variant": "secondary", "data-size": "lg" })
          .children(Icon(h, "arrowLeft", { size: 16 }), "Back to CLI setup"),
      ),
    );
  },
});

// --- Sign-in errors --------------------------------------------------------------------------

export const NoticeProps = props({
  baseUrl: Schema.String,
  title: Schema.String,
  body: Schema.String,
  backLabel: Schema.String,
});

/** The OIDC failure pages: a title, one sentence and a way back to sign-in. */
export const NoticePage = Html.component({
  name: "NoticePage",
  props: NoticeProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { baseUrl, title, body, backLabel } = h.props;
    return h.div
      .class("pb-auth-page")
      .children(
        h.main
          .class("pb-card pb-auth-card")
          .children(
            head(h, title, body),
            linkButton(h, `${baseUrl}/auth/sign-in`, backLabel, "secondary"),
          ),
      );
  },
});

// --- One-time connect command ----------------------------------------------------------------

export const ConnectCodeProps = props({
  baseUrl: Schema.String,
  csrf: Schema.String,
  account: Schema.String,
  expiresInMinutes: Schema.Number,
  expiresAt: Schema.String,
  expiresExact: Schema.String,
  agentCode: Schema.String,
  npxCode: Schema.String,
  uvxCode: Schema.String,
});

/** The sub-nav, from the same table the hydrated shell reads. `connect` is the current section. */
const subnav = (baseUrl: string) =>
  NAVS.map((nav) => ({
    label: NAV_LABELS[nav],
    href: `${baseUrl}${NAV_HREFS[nav]}`,
    current: nav === "connect",
  }));

/**
 * The page after "Generate 10-min connect command". The commands hold a one-time code, so this page
 * is plain HTML: no state, no script. The user selects and copies the text.
 */
export const ConnectCodePage = Html.component({
  name: "ConnectCodePage",
  props: ConnectCodeProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { baseUrl, csrf, account, expiresInMinutes, expiresAt, expiresExact } = h.props;
    const minutes = `${expiresInMinutes} minute${expiresInMinutes === 1 ? "" : "s"}`;
    return AppShell(h, {
      homeHref: `${baseUrl}/dashboard`,
      breadcrumb: [
        { label: "Pressbed", href: `${baseUrl}/dashboard` },
        { label: "Connect", href: `${baseUrl}/connect` },
        { label: "Connect command" },
      ],
      subnav: subnav(baseUrl),
      children: [
        h.div.class("pb-connect pb-connect-code").children(
          h.div
            .class("pb-page-head")
            .children(
              h.h1.children("Your connect command"),
              h.p
                .class("pb-muted")
                .children(
                  account === ""
                    ? "Paste one of these on the machine that publishes."
                    : `For ${account}. Paste one of these on the machine that publishes.`,
                ),
            ),
          h.section
            .class("pb-card pb-card-pad pb-connect-card")
            .attrs({ id: "use", "aria-labelledby": "pb-code-title" })
            .children(
              h.h2.attr("id", "pb-code-title").children("Use this Pressbed"),
              h.p
                .class("pb-connect-timer")
                .attr("role", "timer")
                .children(
                  h.span.class("pb-muted").children("Expires in "),
                  h.time.attrs({ datetime: expiresAt }).children(minutes),
                  h.span.class("pb-muted").children(` at ${expiresExact}. The code works once.`),
                ),
              h.h3.children("Copy for agent"),
              CodeBlock(h, { code: h.props.agentCode, label: "Prompt for your agent" }),
              h.h3.children("Terminal · npx"),
              CodeBlock(h, { code: h.props.npxCode, prompt: true, label: "Connect with npx" }),
              h.h3.children("Python · uvx"),
              CodeBlock(h, { code: h.props.uvxCode, prompt: true, label: "Connect with uvx" }),
              h.p.class("pb-muted").children("Works with Tailscale Serve."),
              h.form
                .class("pb-connect-form")
                .attrs({ method: "post", action: `${baseUrl}/connect/code` })
                .children(csrfInput(h, csrf), button(h, "Generate a new command")),
            ),
        ),
      ],
    });
  },
});

// --- Refused connect command -----------------------------------------------------------------

export const ConnectRefusedProps = props({
  baseUrl: Schema.String,
  /** The workspaces this account can read, for the one-line notice. */
  readable: Schema.Array(Schema.String),
});

/**
 * The reply to `POST /connect/code` for an account that cannot publish. It is plain HTML like
 * the page it replaces a command on: the CSP keeps `script-src 'none'`, so a button that needs a
 * script, such as a copy button or the command palette, would be dead. It has a notice and two
 * links back.
 */
export const ConnectRefusedPage = Html.component({
  name: "ConnectRefusedPage",
  props: ConnectRefusedProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { baseUrl, readable } = h.props;
    return AppShell(h, {
      homeHref: `${baseUrl}/dashboard`,
      breadcrumb: [
        { label: "Pressbed", href: `${baseUrl}/dashboard` },
        { label: "Connect", href: `${baseUrl}/connect` },
        { label: "Read-only" },
      ],
      subnav: subnav(baseUrl),
      children: [
        h.div.class("pb-connect").children(
          h.div
            .class("pb-page-head")
            .children(
              h.h1.children("No connect command"),
              h.p.class("pb-muted").children("This account can read drafts but not publish."),
            ),
          h.section
            .class("pb-card pb-card-pad pb-connect-card")
            .attrs({ "aria-labelledby": "pb-refused-title" })
            .children(
              h.h2.attr("id", "pb-refused-title").children("Editor access is required"),
              h.div
                .class("pb-notice")
                .attr("role", "status")
                .children(
                  h.p.children(
                    readable.length > 0
                      ? `Read-only access in ${readable.join(", ")}.`
                      : "You cannot publish here yet.",
                  ),
                  h.p.children("Ask your Pressbed admin for editor access to publish here."),
                ),
              h.div
                .class("pb-connect-form")
                .children(
                  linkButton(h, `${baseUrl}/connect`, "Back to Connect", "secondary"),
                  linkButton(h, `${baseUrl}/dashboard`, "Open drafts", "secondary"),
                ),
            ),
        ),
      ],
    });
  },
});
