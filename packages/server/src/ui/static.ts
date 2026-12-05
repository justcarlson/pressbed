/**
 * The static pages: sign-in, the one-time key and the sign-in error pages. They carry a secret or
 * run before a session exists, so the server renders them to plain HTML. They ship no script and
 * no state, and their CSP keeps `script-src 'none'`. Each page is a leaf component without a model.
 */
import { Schema } from "effect";
import { Html } from "effect/ui/html";
import { Icon, PressbedMark } from "../design-system/index.ts";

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
              required: "",
              maxlength: "512",
            }),
            button(h, "Sign in with API key", oidc || tailscale ? "secondary" : "primary"),
            h.p.class("pb-auth-note").children("Use your installed Pressbed token or a named key."),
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
            .children("Paste the key into ", h.code.children("pressbed auth login"), "."),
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
