/** The device-code, draft detail, API key and Connect pages. */
import { resolveEnv } from "@pressbed/core/brand";
import { Effect, Predicate } from "effect";
import { truthy } from "../store/util.ts";
import { repoLabel, starForm, versionChip } from "./dashboard-view.ts";
import { csrfField, externalLink, webPage } from "./page.ts";
import { renderShareSummary, renderSharing } from "./share-view.ts";
import {
  dictOf,
  esc,
  exact,
  get,
  head,
  type Json,
  listOf,
  type NowInput,
  nowMillis,
  orStr,
  pyOr,
  pyStr,
  quote,
  rstripSlash,
  shlexQuote,
  timeTag,
} from "./pyx.ts";

/** A required key. Python raises `KeyError`; here a missing key is empty text. */
const required = (value: unknown): string => (Predicate.isUndefined(value) ? "" : pyStr(value));

export interface ActivateOptions {
  readonly result?: string | null;
  readonly workspaces?: ReadonlyArray<string> | null;
  readonly sourceIp?: string | null;
  readonly confirmError?: boolean;
  readonly theme?: string;
  readonly scriptNonce?: string | null;
}

const ACTIVATE_MESSAGES: Readonly<Record<string, readonly [string, string]>> = {
  approved: ["CLI approved", "Return to your terminal. The CLI finishes sign-in."],
  denied: ["CLI denied", "The CLI does not get a key."],
};

const NOT_FOUND: readonly [string, string] = [
  "Code not found",
  "The code is wrong, used, or expired. Start again in the terminal.",
];

/**
 * Show a device code for approval. RFC 8628 asks the page to name the client and what it gets.
 * Approve needs a checked box that says the code matches the terminal.
 */
export const renderActivate = (
  baseUrl: string,
  session: Json,
  code: string | null | undefined,
  info: Json | null | undefined,
  options: ActivateOptions = {},
): string => {
  const { result = null, confirmError = false, theme = "system" } = options;
  const scriptNonce = options.scriptNonce ?? null;
  const base = esc(rstripSlash(baseUrl));
  const nextPath = truthy(code) ? `/cli/activate?code=${quote(pyStr(code), "")}` : "/cli/activate";
  const page = { theme, nav: "connect", nextPath, scriptNonce } as const;
  if (result !== null) {
    const message = Object.hasOwn(ACTIVATE_MESSAGES, result)
      ? (ACTIVATE_MESSAGES[result] ?? NOT_FOUND)
      : NOT_FOUND;
    const body =
      `<div class="narrow"><h1>${esc(message[0])}</h1><p class="muted lead">${esc(message[1])}</p>` +
      `<p><a class="button secondary" href="${base}/connect">Back to Connect</a></p></div>`;
    return webPage(message[0], body, baseUrl, session, page);
  }
  let body = '<div class="narrow"><h1>Connect a CLI</h1><div class="card">';
  if (Predicate.isNullish(info)) {
    if (truthy(code)) {
      body += '<p class="notice">Pressbed cannot find that code. It can be wrong or expired.</p>';
    }
    body += `<form method="get" action="${base}/cli/activate"><label for="code">Code from your terminal</label>`;
    body +=
      '<input id="code" name="code" class="mono" required maxlength="16" autocomplete="off" ' +
      `value="${esc(truthy(code) ? code : "")}">`;
    body += '<p class="after"><button>Continue</button></p></form></div></div>';
    return webPage("Connect a CLI", body, baseUrl, session, page);
  }
  const sourceIp = options.sourceIp ?? null;
  const source = truthy(sourceIp)
    ? `<code>${esc(sourceIp)}</code>`
    : '<span class="muted">Not known. Approve only a sign-in that you started.</span>';
  const spaces = (options.workspaces ?? []).map((name) => `<code>${esc(name)}</code>`).join(", ");
  let grant =
    spaces === ""
      ? "This creates a 90-day key. Your account cannot publish to a workspace yet."
      : `This creates a 90-day key that can publish to: ${spaces}.`;
  if (get(session, "instanceRole") === "admin") {
    grant += " You are an instance admin, so the key can publish to every workspace.";
  }
  body +=
    `<p>A CLI asks for an API key on <strong>${esc(get(session, "accountName"))}</strong>.</p>` +
    `<dl><dt>Code</dt><dd><code>${esc(get(info, "userCode"))}</code></dd>` +
    `<dt>Client</dt><dd>${esc(pyOr(get(info, "clientName"), "tailplan CLI"))}</dd>` +
    `<dt>From</dt><dd>${source}</dd>` +
    `<dt>Expires</dt><dd><time>${esc(exact(get(info, "expiresAt")))}</time></dd></dl>` +
    `<p>${grant}</p>`;
  if (confirmError) {
    body +=
      '<p class="notice" role="alert">Confirm that the code matches your terminal, then approve.</p>';
  }
  body +=
    '<label class="confirm"><input type="checkbox" name="confirm" value="1" required form="approve-form">' +
    '<span>I started this sign-in, and this code matches my terminal.</span></label><div class="actions">';
  for (const [decision, label, css] of [
    ["approve", "Approve", ""],
    ["deny", "Deny", "secondary"],
  ] as const) {
    const formId = decision === "approve" ? ' id="approve-form"' : "";
    body +=
      `<form method="post" action="${base}/cli/activate"${formId}>${csrfField(get(session, "csrf"))}` +
      `<input type="hidden" name="code" value="${esc(get(info, "userCode"))}">` +
      `<input type="hidden" name="decision" value="${decision}">` +
      `<button class="${css}">${label}</button></form>`;
  }
  body += "</div></div></div>";
  return webPage("Connect a CLI", body, baseUrl, session, page);
};

export interface DetailOptions {
  readonly sharing?: Json | null;
  readonly role?: string;
  readonly theme?: string;
  readonly scriptNonce?: string | null;
  readonly now?: NowInput;
}

const AUDIT_FIELDS = [
  "fileSha256",
  "requestId",
  "apiKeyId",
  "sourceIp",
  "cliVersion",
  "ciActor",
  "hasInlineScript",
  "externalImageHosts",
] as const;

/**
 * Render one draft. Only the owner sees the tag, star, archive, disable, and delete controls. An
 * editor sees a short page with Open Draft, Sharing, and a version list with no audit data. An
 * instance admin sees the audit data but no owner controls.
 */
export const renderDetail = (
  baseUrl: string,
  session: Json,
  detail: Json,
  options: DetailOptions = {},
): string => {
  const { role = "owner", theme = "system" } = options;
  const sharing = options.sharing ?? null;
  const nowMs = nowMillis(options.now);
  const owner = role === "owner";
  const audit = role === "owner" || role === "admin";
  const draft = dictOf(get(detail, "draft"));
  const base = esc(rstripSlash(baseUrl));
  const draftId = esc(get(draft, "draftId"));
  const actionBase = `${base}/dashboard/drafts/${draftId}`;
  const nextPath = `/dashboard/drafts/${pyStr(get(draft, "draftId"))}`;
  const csrf = csrfField(get(session, "csrf"));
  const hiddenNext = `<input type="hidden" name="next" value="${esc(nextPath)}">`;
  const star = owner ? starForm(base, draft, get(session, "csrf"), nextPath) : "";
  let body =
    `<p class="crumb"><a class="muted" href="${base}/dashboard">← Drafts</a></p>` +
    `<div class="detail-head">${star}<h1>${esc(get(draft, "title"))}</h1></div>`;
  const meta = [versionChip(draft)];
  if (truthy(get(draft, "updatedAt"))) {
    meta.push(`<span>Updated ${timeTag(get(draft, "updatedAt"), nowMs)}</span>`);
  }
  if (repoLabel(draft) !== "") meta.push(`<span class="pill">${esc(repoLabel(draft))}</span>`);
  if (owner && truthy(get(draft, "archived"))) meta.push('<span class="badge">archived</span>');
  body += `<div class="detail-sub actions">${meta.join("")}</div>`;
  if (truthy(get(draft, "description"))) {
    body += `<p class="detail-sub">${esc(get(draft, "description"))}</p>`;
  }
  if (owner) {
    body += '<div class="tag-editor" aria-label="Tags">';
    for (const tag of listOf(get(draft, "tags"))) {
      body +=
        `<span class="pill">${esc(tag)}<form method="post" action="${actionBase}/tags">${csrf}${hiddenNext}` +
        `<input type="hidden" name="remove_tag" value="${esc(tag)}">` +
        `<button type="submit" aria-label="Remove tag ${esc(tag)}" title="Remove tag">×</button>` +
        "</form></span>";
    }
    body +=
      `<form method="post" action="${actionBase}/tags">${csrf}${hiddenNext}` +
      '<label class="sr-only" for="add-tag">Add tag</label>' +
      '<input id="add-tag" name="add_tag" maxlength="32" placeholder="Add tag" autocomplete="off" required>' +
      '<button class="secondary sm" type="submit">Add</button></form></div>';
  }
  const openLabel = audit ? "Open latest draft" : "Open Draft";
  body +=
    `<div class="links">${externalLink(get(draft, "shareUrl"), openLabel, { css: "button sm" })}` +
    `${externalLink(get(draft, "rawUrl"), "Raw HTML", { css: "button secondary sm" })}`;
  if (owner) {
    const [archiveAction, archiveLabel] = truthy(get(draft, "archived"))
      ? (["unarchive", "Unarchive"] as const)
      : (["archive", "Archive"] as const);
    body +=
      `<form method="post" action="${actionBase}/${archiveAction}" class="flush">${csrf}${hiddenNext}` +
      `<button class="secondary sm">${archiveLabel}</button></form>`;
    const [toggleAction, toggleLabel] = truthy(get(draft, "disabled"))
      ? (["enable", "Enable draft"] as const)
      : (["disable", "Disable draft"] as const);
    body +=
      `<form method="post" action="${actionBase}/${toggleAction}" class="flush">${csrf}` +
      `<button class="secondary sm">${toggleLabel}</button></form>`;
  }
  body += "</div>";
  if (truthy(get(draft, "disabled"))) {
    body += `<p class="notice">Disabled: ${esc(get(draft, "disabledReason"))}</p>`;
  }
  if (!Predicate.isNull(sharing)) {
    // One summary card. With a script, Manage opens the share sheet. With no script, the full panel
    // shows below the card, so every share control still works.
    body += renderShareSummary(baseUrl, sharing, {
      returnPath: nextPath,
      title: orStr(get(draft, "title"), ""),
    });
    body += `<noscript>${renderSharing(baseUrl, session, sharing, { nextPath, now: nowMs })}</noscript>`;
  }
  body +=
    '<div class="section-head"><h2>Version history</h2></div><div class="table-wrap"><table><thead><tr>' +
    "<th>Version</th><th>Commit</th><th>Ref</th><th>Published</th><th>Source</th></tr></thead><tbody>";
  const versionBase = pyStr(
    pyOr(get(draft, "versionBaseUrl"), `${rstripSlash(baseUrl)}/d/${pyStr(get(draft, "draftId"))}`),
  );
  for (const entry of listOf(get(detail, "versions"))) {
    const version = dictOf(entry);
    const number = pyStr(get(version, "versionNumber"));
    const url = `${versionBase}/v/${number}`;
    const dirty = truthy(get(version, "gitDirty")) ? ' <span class="badge warn">dirty</span>' : "";
    body +=
      `<tr><td data-label="Version" class="mono">${externalLink(url, `v${number}`)}<br>` +
      `${externalLink(`${url}/raw`, "Raw HTML")}</td>`;
    body +=
      `<td data-label="Commit">${esc(get(version, "gitCommitSubject"))}${dirty}</td>` +
      `<td data-label="Ref" class="mono">${esc(get(version, "gitBranch"))}<br>` +
      `<code>${esc(head(orStr(get(version, "gitCommitSha"), ""), 12))}</code></td>`;
    body +=
      `<td data-label="Published" class="mono"><time>${esc(exact(get(version, "createdAt")))}</time></td>` +
      `<td data-label="Source"><span class="num">${esc(get(version, "fileSize"))}</span> bytes`;
    if (truthy(get(version, "ciRunUrl"))) {
      body += `<br>${externalLink(get(version, "ciRunUrl"), "CI run")}`;
    }
    if (audit) {
      body += "<details><summary>Audit</summary><dl>";
      for (const field of AUDIT_FIELDS) {
        const value = get(version, field);
        if (!Predicate.isNullish(value)) {
          body += `<dt>${esc(field)}</dt><dd class="mono">${esc(value)}</dd>`;
        }
      }
      body += "</dl></details>";
    }
    body += "</td></tr>";
  }
  body += "</tbody></table></div>";
  if (owner) {
    body +=
      "<details><summary>Delete this draft</summary>" +
      "<p>Deletion removes this draft from the list and disables every version URL.</p>" +
      `<form method="post" action="${actionBase}/delete">${csrf}` +
      '<button class="danger">Delete draft</button></form></details>';
  }
  return webPage(get(draft, "title"), body, baseUrl, session, {
    theme,
    nav: "drafts",
    nextPath,
    scriptNonce: options.scriptNonce ?? null,
  });
};

export interface KeysOptions {
  readonly theme?: string;
  readonly scriptNonce?: string | null;
}

export const renderKeys = (
  baseUrl: string,
  session: Json,
  keys: ReadonlyArray<Json>,
  options: KeysOptions = {},
): string => {
  const { theme = "system" } = options;
  const scriptNonce = options.scriptNonce ?? null;
  const base = `${esc(rstripSlash(baseUrl))}/cli/auth/keys`;
  let body =
    '<h1>Connect your CLI</h1><p class="muted lead">Run <code>pressbed auth login</code>, ' +
    "then paste a new key into the terminal.</p>";
  body +=
    `<form method="post" action="${base}" class="card inline">${csrfField(get(session, "csrf"))}` +
    '<div><label for="name">Key name</label>' +
    '<input id="name" name="name" maxlength="255" placeholder="Laptop agent" required></div>' +
    "<button>Generate API key</button></form>";
  body += '<div class="section-head"><h2>Active keys</h2></div>';
  const page = { theme, nav: "connect", nextPath: "/cli/auth", scriptNonce } as const;
  if (keys.length === 0) {
    body += '<p class="muted">No active API keys.</p>';
    return webPage("CLI setup", body, baseUrl, session, page);
  }
  body +=
    '<div class="table-wrap"><table><thead><tr><th>Name</th>' +
    "<th>Created</th><th>Last used</th><th>Action</th></tr></thead><tbody>";
  for (const key of keys) {
    body +=
      `<tr><td data-label="Name">${esc(get(key, "name"))}</td>` +
      `<td data-label="Created" class="mono"><time>${esc(head(required(get(key, "createdAt")), 16))}</time></td>` +
      `<td data-label="Last used" class="mono"><time>${esc(head(orStr(get(key, "lastUsedAt"), "Never"), 16))}</time></td>`;
    body +=
      `<td data-label="Action"><form method="post" action="${base}/${esc(get(key, "id"))}/revoke" class="flush">` +
      `${csrfField(get(session, "csrf"))}<button class="secondary sm">Revoke</button></form></td></tr>`;
  }
  body += "</tbody></table></div>";
  return webPage("CLI setup", body, baseUrl, session, page);
};

export const renderKey = (
  baseUrl: string,
  session: Json,
  result: Json,
  options: { readonly theme?: string } = {},
): string => {
  let body =
    '<div class="narrow"><h1>Your new API key</h1>' +
    '<p class="muted lead">Copy this key now. Pressbed shows each key once.</p>';
  body +=
    `<div class="card"><label for="key">${esc(get(dictOf(get(result, "apiKey")), "name"))}</label>` +
    `<input id="key" readonly value="${esc(get(result, "token"))}">`;
  body += '<p class="after">Paste the key into <code>pressbed auth login</code>.</p></div>';
  body += `<p><a href="${esc(rstripSlash(baseUrl))}/cli/auth">← Back to CLI setup</a></p></div>`;
  // No theme switch: it posts away from this page, and the key is shown only once.
  return webPage("New API key", body, baseUrl, session, {
    theme: options.theme ?? "system",
    nav: "connect",
    nextPath: null,
  });
};

// -- Connect ---------------------------------------------------------------------------------

export const CONNECT_SPEC_DEFAULTS: Readonly<Record<string, string>> = {
  npx: "github:justcarlson/pressbed",
  uvx: "git+https://github.com/justcarlson/pressbed",
};

// A package spec goes into a shell command that people copy. Allow no spaces, quotes, or a leading dash.
const SPEC_RE = /^[A-Za-z0-9@][A-Za-z0-9@:/._+#=~-]{0,199}$/u;

const connectSpecEnv = (
  name: string,
  environ: Readonly<Record<string, string | undefined>>,
): string =>
  Effect.runSync(
    resolveEnv(`CONNECT_${name.toUpperCase()}_SPEC`, { environ }).pipe(
      Effect.map((value) => value.trim()),
      Effect.catchTag("EnvConflictError", (error) =>
        Effect.sync(() => {
          process.stderr.write(
            `Warning: ${error.newKey} and ${error.legacyKey} are both set to different values; ` +
              `unset ${error.legacyKey} or make them match; falling back to default ${name} connect spec.\n`,
          );
          // A conflict names no safe spec, so the built-in default applies.
          return "";
        }),
      ),
    ),
  );

/**
 * The npx and uvx package specs from PRESSBED_CONNECT_NPX_SPEC and PRESSBED_CONNECT_UVX_SPEC. The
 * legacy TAILPLAN_CONNECT_* names still work.
 */
export const connectSpecs = (
  environ: Readonly<Record<string, string | undefined>> = process.env,
): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Object.entries(CONNECT_SPEC_DEFAULTS).map(([name, fallback]) => {
      const value = connectSpecEnv(name, environ);
      return [name, SPEC_RE.test(value) ? value : fallback];
    }),
  );

/** The copy text for the connect page: commands and agent prompts. */
export const connectCommands = (
  baseUrl: string,
  code: string | null | undefined,
  specs: Json,
  workspaces: ReadonlyArray<string> | null | undefined = undefined,
): Readonly<Record<string, string>> => {
  const raw = rstripSlash(baseUrl);
  const base = shlexQuote(raw);
  const npx = pyStr(get(specs, "npx"));
  const uvx = pyStr(get(specs, "uvx"));
  const npxBrowser = `npx -y ${npx} connect ${base}`;
  const uvxBrowser = `uvx --from ${uvx} pressbed connect ${base}`;
  const compose = "docker compose -f ./pressbed/compose.yaml up -d";
  const check =
    workspaces !== null && workspaces !== undefined && workspaces.length > 0
      ? `2. Check that the output lists these workspaces: ${workspaces.join(", ")}.\n`
      : "2. Check that the output names your account and workspaces.\n";
  const follow = "3. Then follow the skill that the command installs to publish drafts.";
  const commands: Record<string, string> = {
    npxBrowser,
    uvxBrowser,
    agentBrowser:
      `Connect this machine to the Pressbed at ${raw}.\n` +
      `1. Run: ${npxBrowser}\n   It prints a code and a link. Ask me to approve the code in ` +
      `my browser.\n${check}${follow}`,
    selfHostNpx: `npx -y ${npx} init ./pressbed\n${compose}`,
    selfHostUvx: `uvx --from ${uvx} pressbed init ./pressbed\n${compose}`,
    selfHostAgent:
      "Deploy a self-hosted Pressbed on this machine. It must have Docker. It works with " +
      `Tailscale Serve.\n1. Run: npx -y ${npx} init ./pressbed\n2. Run: ${compose}\n` +
      "3. Follow the next steps that init prints, then tell me the Pressbed URL.",
  };
  if (truthy(code)) {
    const quoted = shlexQuote(pyStr(code));
    const npxCode = `${npxBrowser} --code ${quoted}`;
    commands["npxCode"] = npxCode;
    commands["uvxCode"] = `${uvxBrowser} --code ${quoted}`;
    commands["agentCode"] =
      `Connect this machine to the Pressbed at ${raw}.\n` +
      `1. Run: ${npxCode}\n   The code works once and expires in 10 ` +
      `minutes.\n${check}${follow}`;
  }
  return commands;
};

/** One copy card. The text is selectable without the script; the script adds a Copy button. */
const copyCard = (title: string, cardId: string, text: string, extra = ""): string =>
  `<div class="copy-card" id="${esc(cardId)}"><div class="copy-head"><h3>${esc(title)}</h3>` +
  '<button type="button" class="secondary sm copy-text-button" hidden>Copy</button></div>' +
  `${extra}<pre class="copy-text">${esc(text)}</pre></div>`;

const selfHostSection = (commands: Readonly<Record<string, string>>, featured: boolean): string => {
  const css = featured ? "card featured" : "card";
  return (
    `<section class="${css}" id="self-host" aria-labelledby="self-host-title">` +
    '<h2 id="self-host-title">Deploy your own</h2>' +
    '<p class="muted lead">Run your own Pressbed on a machine with Docker. It works with Tailscale Serve.</p>' +
    copyCard("Terminal · npx", "host-npx", commands["selfHostNpx"] ?? "") +
    copyCard("Python · uvx", "host-uvx", commands["selfHostUvx"] ?? "") +
    copyCard("Agent self-host prompt", "host-agent", commands["selfHostAgent"] ?? "") +
    "</section>"
  );
};

export interface ConnectOptions {
  readonly canPublish: boolean;
  readonly workspaces: ReadonlyArray<string>;
  readonly readable?: ReadonlyArray<string> | null;
  readonly minted?: Json | null;
  readonly specs?: Json | null;
  readonly theme?: string;
  readonly scriptNonce?: string | null;
}

/** Render /connect. A publisher gets a one-time connect command. Everyone can deploy their own. */
export const renderConnect = (baseUrl: string, session: Json, options: ConnectOptions): string => {
  const { canPublish, workspaces, theme = "system" } = options;
  const minted = options.minted ?? null;
  const base = esc(rstripSlash(baseUrl));
  const specs =
    truthy(options.specs) && Predicate.isNotNullish(options.specs) ? options.specs : connectSpecs();
  const isMinted = truthy(minted);
  const commands = connectCommands(
    baseUrl,
    isMinted ? orStr(get(minted, "code"), "") : null,
    specs,
    workspaces,
  );
  let body =
    '<div class="connect"><div class="page-head"><h1>Connect</h1>' +
    '<span class="muted">Publish drafts from your terminal or agent.</span></div>';
  const selfHost = selfHostSection(commands, !canPublish);
  if (!canPublish) {
    const spaces = (options.readable ?? [])
      .map((name) => `<strong>${esc(name)}</strong>`)
      .join(", ");
    const access =
      spaces === "" ? "You cannot publish here yet." : `Read-only access in ${spaces}.`;
    body +=
      '<section class="card" id="use" aria-labelledby="use-title"><h2 id="use-title">Use this Pressbed</h2>' +
      `<p class="lead">${access} Ask your Pressbed admin for editor access to publish here.</p>` +
      '<p class="muted">You can also deploy your own Pressbed below.</p></section>';
    body += selfHost;
  } else {
    const [first, ...others] = workspaces;
    let meta = `<span class="label">Signed in as</span> <strong>${esc(get(session, "accountName"))}</strong>`;
    if (truthy(first)) {
      meta +=
        '<span aria-hidden="true">·</span><span class="label">Publishes to</span> ' +
        `<code>${esc(first)}</code> <span class="label">by default</span>`;
    }
    if (others.length > 0) {
      meta +=
        '<span aria-hidden="true">·</span><span class="label">Also</span> ' +
        others.map((name) => `<code>${esc(name)}</code>`).join(" ");
    }
    body +=
      '<section class="card" id="use" aria-labelledby="use-title"><h2 id="use-title">Use this Pressbed</h2>' +
      `<p class="meta">${meta}</p>`;
    const mintForm = (css: string, label: string): string =>
      `<form method="post" action="${base}/connect/code" class="connect-mint">` +
      `${csrfField(get(session, "csrf"))}<button${css}>${label}</button></form>`;
    if (isMinted) {
      const expires = get(minted, "expiresAt");
      body +=
        `<div class="connect-minted" data-expires="${esc(expires)}">` +
        '<p class="connect-timer" role="timer"><span class="muted">Expires in</span>' +
        `<time class="mono" datetime="${esc(expires)}">10:00</time>` +
        `<span class="muted">at ${esc(exact(expires))}. The code works once.</span></p>` +
        '<p class="notice expired-note" role="alert" hidden>This code expired. Generate a new command.</p>';
      const toggle =
        '<input type="checkbox" class="variant-toggle" id="connect-browser-approval">' +
        '<label class="toggle-label" for="connect-browser-approval">Use browser approval instead</label>';
      body +=
        '<div class="copy-card" id="connect-agent"><div class="copy-head"><h3>Copy for agent</h3>' +
        '<button type="button" class="secondary sm copy-text-button" hidden>Copy</button></div>' +
        `${toggle}<pre class="copy-text variant-code">${esc(commands["agentCode"])}</pre>` +
        `<pre class="copy-text variant-browser">${esc(commands["agentBrowser"])}</pre></div>`;
      body += copyCard("Terminal · npx", "connect-npx", commands["npxCode"] ?? "");
      body += copyCard("Python · uvx", "connect-uvx", commands["uvxCode"] ?? "");
      body += '<p class="muted">Works with Tailscale Serve.</p></div>';
      body += mintForm(' class="secondary"', "Generate a new command");
    } else {
      body +=
        "<p>Generate a one-time command. Paste it into your terminal or agent on the machine " +
        "that publishes.</p>";
      body += mintForm("", "Generate 10-min connect command");
      body +=
        '<p class="muted">Works with Tailscale Serve. Or run ' +
        `<code>${esc(commands["npxBrowser"])}</code> and approve the code in this browser.</p>`;
    }
    body += `</section>${selfHost}`;
  }
  body += `<p><a href="${base}/cli/auth">Manage API keys →</a></p></div>`;
  // No theme switch: it would post the one-time page away.
  const nextPath = isMinted ? null : "/connect";
  return webPage("Connect", body, baseUrl, session, {
    theme,
    nav: "connect",
    nextPath,
    scriptNonce: options.scriptNonce ?? null,
  });
};
