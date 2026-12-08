/**
 * The decryptor shell: the one static page that opens a Mode 1 (E2EE) share in the browser.
 *
 * The page holds the signed envelope and the public key ring as inert JSON blocks, reads the
 * document key from the URL fragment (`#k=...`, never sent to a server), checks the signature,
 * decrypts with WebCrypto, and shows the document in an opaque `<iframe sandbox="" srcdoc>`.
 *
 * Safety rules baked in:
 *   - One `<script>`, pinned by SHA-256 in an embedded CSP. The CSP allows no network at all
 *     (`connect-src 'none'`), no remote images, no forms and no base tag. The `srcdoc` frame
 *     inherits this policy, so a script inside the document cannot run either.
 *   - The frame has an empty `sandbox`, so it has an opaque origin, cannot run scripts, cannot
 *     navigate the parent and cannot reach the key.
 *   - Verify order: expiry, signature, key, then AES-GCM. A bad signature shows "tampered". A
 *     GCM failure after a good signature shows a wrong key or passphrase.
 *
 * The script is plain browser JavaScript held in a string, so the shell is byte-identical for
 * every share and its hash never changes. Outside a browser (no `document`) it exposes its core
 * as `globalThis.__pbCore`, so tests can run the same code the browser runs.
 */
import { createHash } from "node:crypto";
import type { PbEnvelopeV1, PublicKeyEntry } from "./schema.ts";

// The script must not contain a backtick or a template placeholder: it lives in `String.raw`.
export const SHELL_SCRIPT: string = String.raw`
(function () {
  "use strict";
  var subtle = globalThis.crypto && globalThis.crypto.subtle;
  var enc = new TextEncoder();
  var dec = new TextDecoder("utf-8", { fatal: true });
  var PAD = 4096;
  // The key ring is part of the script, so its hash pins it. A key change changes the hash.
  var KEYS = /*pb-keys*/[]/*end-pb-keys*/;

  function fail(reason) {
    var error = new Error(reason);
    error.pbReason = reason;
    return error;
  }

  function hex(bytes) {
    var out = "";
    for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    return out;
  }

  function b64uDecode(text) {
    if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) throw fail("malformed");
    var b64 = text.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function canon(value) {
    if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
    if (typeof value === "number") return isFinite(value) ? JSON.stringify(value) : "null";
    if (Array.isArray(value)) {
      return "[" + value.map(function (item) { return canon(item === undefined ? null : item); }).join(",") + "]";
    }
    if (typeof value === "object") {
      var keys = Object.keys(value).filter(function (key) { return value[key] !== undefined; }).sort();
      return "{" + keys.map(function (key) { return JSON.stringify(key) + ":" + canon(value[key]); }).join(",") + "}";
    }
    return "null";
  }

  async function sha256Hex(text) {
    return hex(new Uint8Array(await subtle.digest("SHA-256", enc.encode(text))));
  }

  function aadOf(env) {
    return canon({
      fmt: env.fmt, shareId: env.shareId, version: env.version, mode: env.mode,
      expiresAt: env.expiresAt, passphrase: env.passphrase, contentType: env.contentType
    });
  }

  function payloadOf(env) {
    return canon({
      salt: env.salt, pbkdf2Salt: env.pbkdf2Salt, pbkdf2Iterations: env.pbkdf2Iterations,
      iv: env.iv, padded: env.padded, ciphertext: env.ciphertext
    });
  }

  async function checkSignature(env, keys) {
    var m = env.manifest;
    var bound =
      m.shareId === env.shareId && m.version === env.version && m.mode === env.mode &&
      m.expiresAt === env.expiresAt && m.kid === env.kid &&
      m.aadSha256 === (await sha256Hex(aadOf(env))) &&
      m.payloadSha256 === (await sha256Hex(payloadOf(env)));
    if (!bound) throw fail("tampered");
    var entry = null;
    for (var i = 0; i < keys.length; i++) if (keys[i].kid === env.kid) entry = keys[i];
    if (entry === null) throw fail("tampered");
    var publicKey;
    try {
      publicKey = await subtle.importKey("raw", b64uDecode(entry.publicKey), { name: "Ed25519" }, false, ["verify"]);
    } catch (error) {
      throw fail("unsupported");
    }
    var valid = await subtle.verify("Ed25519", publicKey, b64uDecode(env.signature), enc.encode(canon(m)));
    if (!valid) throw fail("tampered");
  }

  async function contentKey(env, k, passphrase) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(k)) throw fail("wrong-key");
    var docKey = b64uDecode(k);
    var ikm = docKey;
    if (env.passphrase) {
      var iterations = env.pbkdf2Iterations === undefined ? 600000 : env.pbkdf2Iterations;
      if (!env.pbkdf2Salt || !(iterations >= 600000 && iterations <= 10000000)) throw fail("malformed");
      var material = await subtle.importKey("raw", enc.encode(passphrase.normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
      var stretched = new Uint8Array(await subtle.deriveBits(
        { name: "PBKDF2", hash: "SHA-256", salt: b64uDecode(env.pbkdf2Salt), iterations: iterations }, material, 256));
      ikm = new Uint8Array(docKey.length + stretched.length);
      ikm.set(docKey, 0);
      ikm.set(stretched, docKey.length);
    }
    var base = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    var bits = await subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: b64uDecode(env.salt), info: enc.encode("pressbed-e2ee-v1:content:" + env.shareId) },
      base, 256);
    return subtle.importKey("raw", bits, "AES-GCM", false, ["decrypt"]);
  }

  function unpad(bytes, padded) {
    if (!padded) return bytes;
    if (bytes.length < PAD || bytes.length % PAD !== 0) throw fail("malformed");
    var length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
    if (4 + length > bytes.length || Math.ceil((4 + length) / PAD) * PAD !== bytes.length) throw fail("malformed");
    for (var i = 4 + length; i < bytes.length; i++) if (bytes[i] !== 0) throw fail("malformed");
    return bytes.subarray(4, 4 + length);
  }

  async function inflate(bytes) {
    try {
      var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (error) {
      throw fail("malformed");
    }
  }

  function checkArchive(archive) {
    var ok = archive && archive.format === "pb-archive-v1" && typeof archive.entry === "string" &&
      archive.pages && typeof archive.pages === "object" && Array.isArray(archive.externalLinks) &&
      typeof archive.pages[archive.entry] === "string";
    if (!ok) throw fail("malformed");
    Object.keys(archive.pages).forEach(function (name) {
      if (typeof archive.pages[name] !== "string") throw fail("malformed");
    });
    archive.externalLinks.forEach(function (link) {
      if (!link || typeof link.href !== "string" || typeof link.label !== "string") throw fail("malformed");
    });
    return archive;
  }

  /** input: { envelope, keys, k, passphrase, now }. Resolves to the archive or throws pbReason. */
  async function openEnvelope(input) {
    if (!subtle) throw fail("unsupported");
    var env = input.envelope;
    if (!env || env.fmt !== "pb-e2ee-v1" || env.version !== 1 || env.mode !== "e2ee" || !env.manifest ||
        !(typeof env.expiresAt === "string" || env.expiresAt === null)) throw fail("malformed");
    var now = input.now === undefined ? Date.now() : input.now;
    if (env.expiresAt !== null && !(now <= Date.parse(env.expiresAt))) throw fail("expired");
    await checkSignature(env, input.keys || KEYS);
    if (!input.k) throw fail("missing-key");
    if (env.passphrase && !input.passphrase) throw fail("passphrase");
    var key = await contentKey(env, input.k, input.passphrase || "");
    var sealed;
    try {
      sealed = new Uint8Array(await subtle.decrypt(
        { name: "AES-GCM", iv: b64uDecode(env.iv), additionalData: enc.encode(aadOf(env)), tagLength: 128 },
        key, b64uDecode(env.ciphertext)));
    } catch (error) {
      throw fail(env.passphrase ? "wrong-passphrase" : "wrong-key");
    }
    var packed = unpad(sealed, env.padded === true);
    var text;
    try {
      text = dec.decode(await inflate(packed));
      return checkArchive(JSON.parse(text));
    } catch (error) {
      throw error && error.pbReason ? error : fail("malformed");
    }
  }

  var core = { canon: canon, sha256Hex: sha256Hex, b64uDecode: b64uDecode, openEnvelope: openEnvelope };

  if (typeof document === "undefined") {
    globalThis.__pbCore = core;
    return;
  }

  // --- Browser UI ---------------------------------------------------------------------------
  var VIEWS = {
    "expired": ["expired", "This link has expired", "The owner set a time limit and it has passed. Ask them for a new link."],
    "tampered": ["tampered", "This document did not verify", "Its signature does not match, so it may have been changed after it was published. Do not trust it."],
    "unsupported": ["unavailable", "This browser cannot open it", "It needs Ed25519 and AES-GCM in WebCrypto. Try a current Safari, Chrome or Firefox."],
    "malformed": ["unavailable", "This document is damaged", "The data could not be read. Ask the owner to publish it again."]
  };

  function byId(id) { return document.getElementById(id); }
  var root = byId("pb-root");

  function show(state, title, message) {
    root.setAttribute("data-state", state);
    byId("pb-title").textContent = title || "";
    byId("pb-msg").textContent = message || "";
    byId("pb-status").hidden = state === "ready";
    byId("pb-pass").hidden = state !== "passphrase";
    byId("pb-keyform").hidden = state !== "key-entry";
    byId("pb-doc").hidden = state !== "ready";
  }

  function safeLink(href) { return /^(?:https?:|mailto:|tel:)/i.test(href); }

  function fillLinks(links) {
    var list = byId("pb-links");
    list.textContent = "";
    var shown = 0;
    links.forEach(function (link) {
      if (!safeLink(link.href)) return;
      shown += 1;
      var item = document.createElement("li");
      var anchor = document.createElement("a");
      anchor.href = link.href;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.textContent = link.label;
      var where = document.createElement("small");
      where.textContent = link.href;
      item.appendChild(anchor);
      item.appendChild(where);
      list.appendChild(item);
    });
    byId("pb-extn").textContent = String(shown);
    byId("pb-ext").hidden = shown === 0;
  }

  function showPage(archive, name) {
    byId("pb-frame").srcdoc = archive.pages[name];
    var tabs = byId("pb-tabs").children;
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].setAttribute("aria-selected", String(tabs[i].getAttribute("data-page") === name));
    }
  }

  function renderDocument(archive) {
    var names = Object.keys(archive.pages).sort();
    var strip = byId("pb-tabs");
    strip.textContent = "";
    names.forEach(function (name) {
      var tab = document.createElement("button");
      tab.type = "button";
      tab.setAttribute("role", "tab");
      tab.setAttribute("data-page", name);
      tab.textContent = name.replace(/\.html$/, "");
      tab.addEventListener("click", function () { showPage(archive, name); });
      strip.appendChild(tab);
    });
    strip.hidden = names.length < 2;
    fillLinks(archive.externalLinks);
    showPage(archive, archive.entry);
    show("ready");
  }

  var envelope = JSON.parse(byId("pb-envelope").textContent);
  // The key lives in a variable only. It is never written to storage, the page or an attribute.
  var k = new URLSearchParams(location.hash.slice(1)).get("k") || "";
  var secret = "";

  function keyFrom(text) {
    var found = /(?:^|[#&?\s])k=([A-Za-z0-9_-]+)/.exec(text);
    return (found ? found[1] : text).trim();
  }

  async function attempt(passphrase) {
    show("opening", "Opening…", "Checking the signature and unlocking.");
    try {
      renderDocument(await openEnvelope({ envelope: envelope, k: k, passphrase: passphrase }));
    } catch (error) {
      var reason = (error && error.pbReason) || "malformed";
      if (reason === "passphrase" || reason === "wrong-passphrase") {
        secret = "";
        show("passphrase", "This document needs a passphrase", reason === "wrong-passphrase" ? "That passphrase did not work. Try again." : "The owner set a passphrase. Type it to open the document.");
        byId("pb-pw").value = "";
        byId("pb-pw").focus();
        return;
      }
      if (reason === "missing-key" || reason === "wrong-key") {
        var again = reason === "wrong-key" && k !== "";
        k = "";
        show("key-entry", again ? "That key did not work" : "Enter the document key", again ? "Check the key and try again." : "This link has no key. Paste the key the owner sent you. It stays in this tab.");
        byId("pb-key").value = "";
        byId("pb-key").focus();
        return;
      }
      var view = VIEWS[reason] || VIEWS.malformed;
      show(view[0], view[1], view[2]);
    }
  }

  byId("pb-keyform").addEventListener("submit", function (event) {
    event.preventDefault();
    k = keyFrom(byId("pb-key").value);
    byId("pb-key").value = "";
    attempt(secret);
  });
  byId("pb-pass").addEventListener("submit", function (event) {
    event.preventDefault();
    secret = byId("pb-pw").value;
    attempt(secret);
  });
  byId("pb-ext").addEventListener("click", function () {
    var drawer = byId("pb-drawer");
    drawer.hidden = !drawer.hidden;
    byId("pb-ext").setAttribute("aria-expanded", String(!drawer.hidden));
  });
  byId("pb-close").addEventListener("click", function () {
    byId("pb-drawer").hidden = true;
    byId("pb-ext").setAttribute("aria-expanded", "false");
  });

  attempt("");
})();
`;

const SHELL_STYLE: string = String.raw`
:root{color-scheme:light dark;--bg:#fafaf9;--fg:#1c1917;--muted:#57534e;--line:#d6d3d1;--card:#ffffff;--accent:#1d4ed8;--bad:#b91c1c}
@media (prefers-color-scheme:dark){:root{--bg:#0c0a09;--fg:#fafaf9;--muted:#a8a29e;--line:#292524;--card:#1c1917;--accent:#93c5fd;--bad:#fca5a5}}
*{box-sizing:border-box}
[hidden]{display:none!important}
html,body{height:100%;margin:0}
body{background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{min-height:100dvh;display:flex;flex-direction:column;justify-content:center}
#pb-status,#pb-pass,#pb-keyform{margin-left:auto;margin-right:auto;width:100%;max-width:30rem;padding:24px 16px;padding-left:max(16px,env(safe-area-inset-left));padding-right:max(16px,env(safe-area-inset-right))}
#pb-status h1{font-size:1.35rem;line-height:1.25;margin:0 0 8px}
#pb-status p{margin:0;color:var(--muted)}
[data-state=tampered] #pb-title{color:var(--bad)}
#pb-pass,#pb-keyform{display:flex;flex-direction:column;gap:12px;padding-top:0;margin-top:0}
#pb-pass label,#pb-keyform label{font-weight:600}
#pb-keyform small{color:var(--muted)}
#pb-status:has(~ form:not([hidden])){padding-bottom:12px}
#pb-tabs{display:flex;gap:6px;overflow-x:auto;padding:6px 12px;border-bottom:1px solid var(--line);background:var(--card)}
#pb-tabs button{flex:none;border-radius:999px;min-height:36px;padding:0 14px;font-weight:500}
#pb-tabs button[aria-selected=true]{background:var(--accent);color:var(--bg);border-color:var(--accent)}
input,button,select{font:inherit;color:inherit;min-height:44px;border-radius:10px;border:1px solid var(--line);background:var(--card);padding:0 14px}
button{cursor:pointer;font-weight:600}
button.primary{background:var(--accent);color:var(--bg);border-color:var(--accent)}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
#pb-doc{position:relative;flex:1;display:flex;flex-direction:column;min-height:0;height:100dvh}
.bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;padding-top:max(8px,env(safe-area-inset-top));padding-left:max(12px,env(safe-area-inset-left));padding-right:max(12px,env(safe-area-inset-right));border-bottom:1px solid var(--line);background:var(--card)}
.bar strong{flex:1;min-width:8rem}
#pb-frame{flex:1;width:100%;border:0;min-height:0;padding-bottom:env(safe-area-inset-bottom)}
#pb-drawer{position:absolute;z-index:2;left:0;right:0;bottom:0;max-height:70%;overflow:auto;background:var(--card);border-top:1px solid var(--line);padding:16px;padding-bottom:max(16px,env(safe-area-inset-bottom));padding-left:max(16px,env(safe-area-inset-left));padding-right:max(16px,env(safe-area-inset-right))}
#pb-drawer h2{font-size:1rem;margin:0 0 8px}
#pb-drawer p{margin:0 0 12px;color:var(--muted);font-size:.9rem}
#pb-links{list-style:none;margin:0 0 12px;padding:0}
#pb-links li{padding:8px 0;border-top:1px solid var(--line);overflow-wrap:anywhere}
#pb-links a{color:var(--accent);display:block;min-height:24px}
#pb-links small{display:block;color:var(--muted)}
@media (min-width:768px){#pb-drawer{left:auto;top:0;width:24rem;max-height:none;border-top:0;border-left:1px solid var(--line)}}
`;

const sha256Base64 = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("base64");

const KEYS_PLACEHOLDER = "/*pb-keys*/[]/*end-pb-keys*/";

/** Escape what could end a script or break a line in a JS string. Used for JSON in HTML and JS. */
const safeJson = (value: unknown): string =>
  JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");

/** The exact script the page carries: the static core with the public key ring baked in. */
export const shellScript = (publicKeys: ReadonlyArray<PublicKeyEntry>): string =>
  SHELL_SCRIPT.replace(KEYS_PLACEHOLDER, () => safeJson(publicKeys));

/** The base64 SHA-256 of the script for these keys. Another key ring gives another hash. */
export const shellScriptSha256 = (publicKeys: ReadonlyArray<PublicKeyEntry>): string =>
  sha256Base64(shellScript(publicKeys));

/** The `script-src` hash source for the shell script. */
export const shellScriptHash = (publicKeys: ReadonlyArray<PublicKeyEntry>): string =>
  `'sha256-${shellScriptSha256(publicKeys)}'`;

const csp = (publicKeys: ReadonlyArray<PublicKeyEntry>): ReadonlyArray<string> => [
  "default-src 'none'",
  `script-src ${shellScriptHash(publicKeys)}`,
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "media-src data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
];

/**
 * The CSP that the shell embeds as a `<meta>` tag. The `srcdoc` frame inherits it. Inline styles
 * stay allowed so the document can carry its own `<style>`.
 */
export const shellCsp = (publicKeys: ReadonlyArray<PublicKeyEntry>): string =>
  csp(publicKeys).join("; ");

/** The same policy as a response header. A header can add `frame-ancestors`, a meta tag cannot. */
export const shellHeaderCsp = (publicKeys: ReadonlyArray<PublicKeyEntry>): string =>
  [...csp(publicKeys), "frame-ancestors 'none'"].join("; ");

export const OG_TITLE = "Encrypted Pressbed Document";
const OG_DESCRIPTION = "This document is end-to-end encrypted. Only the full link opens it.";

const esc = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export interface ShellInput {
  readonly envelope: PbEnvelopeV1;
  readonly publicKeys: ReadonlyArray<PublicKeyEntry>;
  /** The public host that serves the page. It sets the absolute URL of the generic preview card. */
  readonly host?: string | undefined;
}

const ogTags = (host: string | undefined): ReadonlyArray<string> => {
  if (host === undefined) return [];
  const image = `https://${host}/assets/encrypted-preview.png`;
  return [
    '<meta property="og:type" content="website">',
    `<meta property="og:title" content="${OG_TITLE}">`,
    `<meta property="og:description" content="${OG_DESCRIPTION}">`,
    `<meta property="og:image" content="${esc(image)}">`,
    '<meta name="twitter:card" content="summary_large_image">',
    `<meta name="twitter:title" content="${OG_TITLE}">`,
    `<meta name="twitter:image" content="${esc(image)}">`,
  ];
};

/** The full HTML page for one share. Everything except the envelope block and key ring is constant. */
export const buildShellHtml = (input: ShellInput): string =>
  [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${shellCsp(input.publicKeys)}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="referrer" content="no-referrer">',
    '<meta name="robots" content="noindex, nofollow, noarchive">',
    '<meta name="color-scheme" content="light dark">',
    '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#fafaf9">',
    '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0c0a09">',
    ...ogTags(input.host),
    `<title>${OG_TITLE}</title>`,
    `<style>${SHELL_STYLE}</style>`,
    "</head>",
    "<body>",
    '<main id="pb-root" data-state="opening">',
    '<section id="pb-status" role="status" aria-live="polite"><h1 id="pb-title">Opening…</h1><p id="pb-msg">This private document needs JavaScript.</p></section>',
    '<form id="pb-keyform" hidden autocomplete="off"><label for="pb-key">Document key</label>',
    '<input id="pb-key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required>',
    '<button class="primary" type="submit">Unlock</button>',
    "<small>On iPhone, a Files or Mail preview cannot keep the link key. Choose Open in Safari, then paste the key here.</small></form>",
    '<form id="pb-pass" hidden autocomplete="off"><label for="pb-pw">Passphrase</label>',
    '<input id="pb-pw" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required>',
    '<button class="primary" type="submit">Open</button></form>',
    '<section id="pb-doc" hidden>',
    '<header class="bar"><strong>Private document</strong>',
    '<button id="pb-ext" type="button" aria-expanded="false" aria-controls="pb-drawer" hidden>External links (<span id="pb-extn">0</span>)</button></header>',
    '<div id="pb-tabs" role="tablist" aria-label="Pages" hidden></div>',
    '<iframe id="pb-frame" sandbox="" title="Document" referrerpolicy="no-referrer"></iframe>',
    '<aside id="pb-drawer" aria-label="External links" hidden><h2>External links</h2>',
    "<p>Links in the document are off. Open one here only if you trust where it goes.</p>",
    '<ul id="pb-links"></ul><button id="pb-close" type="button">Close</button></aside>',
    "</section>",
    "</main>",
    `<script type="application/json" id="pb-envelope">${safeJson(input.envelope)}</script>`,
    `<script>${shellScript(input.publicKeys)}</script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
