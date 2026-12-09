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
 *   - The shell follows the OS light or dark setting (Flexoki tokens under `prefers-color-scheme`)
 *     and has no theme toggle. It never styles or rewrites the document. The frame inherits only
 *     `color-scheme`, so the document's own `prefers-color-scheme` rules match the shell.
 *   - The script builds every node with DOM APIs and `textContent`. It never uses `innerHTML`.
 *
 * The script is plain browser JavaScript held in a string, so the shell is byte-identical for
 * every share and its hash never changes. Outside a browser (no `document`) it exposes its core
 * as `globalThis.__pbCore`, so tests can run the same code the browser runs.
 */
import { createHash } from "node:crypto";
import { sandboxRunnerUrl } from "./sandbox-runner.ts";
import type { PbEnvelopeV1, PublicKeyEntry } from "./schema.ts";

// The script must not contain a backtick or a template placeholder: it lives in `String.raw`.
export const SHELL_SCRIPT: string = String.raw`
(function () {
  "use strict";
  var subtle = globalThis.crypto && globalThis.crypto.subtle;
  var enc = new TextEncoder();
  var dec = new TextDecoder("utf-8", { fatal: true });
  var PAD = 4096;
  // The key ring and sandbox config are part of the script, so its hash pins them.
  var KEYS = /*pb-keys*/[]/*end-pb-keys*/;
  var SHELL_CFG = /*pb-shell-cfg*/null/*end-pb-shell-cfg*/;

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
    if (entry === null) {
      var unknown = fail("tampered");
      unknown.pbDetail = "unknown-key";
      throw unknown;
    }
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
  // [kicker, title, message]. The kicker carries the status mark; the copy stays in primary ink.
  var VIEWS = {
    "expired": ["Expired", "This link has expired", "The owner set a time limit and it has passed. Nothing was decrypted. Ask them for a new link."],
    "tampered": ["Did not verify", "This document did not verify", "Do not trust it. Its signature does not match, so it may have been changed after it was published. Nothing was decrypted."],
    "unsupported": ["", "This browser cannot open it", "It needs Ed25519 and AES-GCM in WebCrypto. Try a current Safari, Chrome or Firefox."],
    "malformed": ["", "This document is damaged", "The data could not be read. Ask the owner to publish it again."]
  };
  var UNKNOWN_KEY = "Do not trust it. It is signed with a key this page does not know, so it could not be checked. Nothing was decrypted.";

  function byId(id) { return document.getElementById(id); }
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  var root = byId("pb-root");
  var drawer = byId("pb-drawer");
  var strip = byId("pb-tabs");
  var pager = byId("pb-pager");
  // Below 1120px the panel is a modal sheet. At 600px and below the pages always use the pager.
  var SHEET = matchMedia("(max-width: 1119.98px)");
  var COMPACT = matchMedia("(max-width: 600px)");
  var slowTimer = 0;
  var pages = [];
  var archiveNow = null;
  var current = "";
  var section = "colo";
  var opener = null;
  root.setAttribute("data-js", "");

  var envelope = null;
  try { envelope = JSON.parse(byId("pb-envelope").textContent); } catch (error) { envelope = null; }

  function field(name) {
    var value = envelope && envelope[name];
    return typeof value === "string" && value !== "" ? value : "unknown";
  }

  function when(iso) {
    var time = Date.parse(iso);
    return isNaN(time) ? iso : new Date(time).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }

  /** rows: [label, value, mono]. Only facts the shell knows for this state. */
  function facts(list, rows) {
    list.textContent = "";
    rows.forEach(function (row) {
      list.appendChild(el("dt", "", row[0]));
      var value = el("dd", row[2] ? "mono" : "", row[1]);
      list.appendChild(value);
    });
  }

  function show(state, title, message, kicker) {
    clearTimeout(slowTimer);
    root.removeAttribute("data-slow");
    root.setAttribute("data-state", state);
    byId("pb-kicker").textContent = kicker || "";
    byId("pb-title").textContent = title || "";
    byId("pb-msg").textContent = message || "";
    byId("pb-facts").textContent = "";
    byId("pb-status").hidden = state === "ready";
    byId("pb-pass").hidden = state !== "passphrase";
    byId("pb-keyform").hidden = state !== "key-entry";
    byId("pb-doc").hidden = state !== "ready";
    if (state !== "ready") closePanel(false);
  }

  // --- Panel: Pages, Links and Colophon in one place ----------------------------------------
  var SECTIONS = { pages: ["pb-pt-pages", "pb-s-pages"], links: ["pb-pt-links", "pb-s-links"], colo: ["pb-pt-colo", "pb-s-colo"] };

  function panelOpen() { return !drawer.hidden; }

  function syncExpanded() {
    var open = panelOpen();
    byId("pb-ext").setAttribute("aria-expanded", String(open && section === "links"));
    byId("pb-colo").setAttribute("aria-expanded", String(open && section === "colo"));
    byId("pb-pgbtn").setAttribute("aria-expanded", String(open && section === "pages"));
  }

  function syncModal() {
    var modal = panelOpen() && SHEET.matches;
    byId("pb-scrim").hidden = !modal;
    drawer.setAttribute("aria-modal", String(modal));
    byId("pb-nav").toggleAttribute("inert", modal);
    byId("pb-frame").toggleAttribute("inert", modal);
  }

  function setSection(name) {
    section = name;
    Object.keys(SECTIONS).forEach(function (key) {
      var on = key === name;
      var tab = byId(SECTIONS[key][0]);
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      byId(SECTIONS[key][1]).hidden = !on;
    });
    syncExpanded();
  }

  function togglePanel(name, from) {
    if (panelOpen() && section === name) { closePanel(true); return; }
    opener = from;
    setSection(name);
    drawer.hidden = false;
    syncModal();
    syncExpanded();
    if (SHEET.matches) byId(SECTIONS[name][0]).focus();
  }

  function closePanel(restore) {
    if (drawer.hidden) return;
    drawer.hidden = true;
    syncModal();
    syncExpanded();
    if (restore && opener && opener.offsetParent !== null) opener.focus();
  }

  // --- Pages: hairline strip when it fits, compact pager when it does not -------------------
  function stem(name) { return name.replace(/\.html$/, ""); }

  function layoutNav() {
    var many = pages.length > 1;
    strip.hidden = !many;
    pager.hidden = true;
    if (many && (COMPACT.matches || strip.scrollWidth > strip.clientWidth + 1)) {
      strip.hidden = true;
      pager.hidden = false;
    }
    byId("pb-pt-pages").hidden = pager.hidden;
    if (pager.hidden && section === "pages") {
      if (panelOpen()) setSection(byId("pb-ext").hidden ? "colo" : "links");
      else section = "colo";
    }
  }

  var layoutQueued = false;
  function queueLayout() {
    if (layoutQueued) return;
    layoutQueued = true;
    requestAnimationFrame(function () { layoutQueued = false; if (pages.length) layoutNav(); });
  }
  addEventListener("resize", queueLayout);
  COMPACT.addEventListener("change", queueLayout);
  SHEET.addEventListener("change", syncModal);

  var activeSandbox = null;

  function hasExecutableScript(html) {
    if (typeof DOMParser !== "function") return false;
    var parsed = new DOMParser().parseFromString(html, "text/html");
    var scripts = parsed.querySelectorAll("script");
    var execTypes = { "": 1, "text/javascript": 1, "application/javascript": 1, "module": 1 };
    for (var i = 0; i < scripts.length; i++) {
      var kind = (scripts[i].getAttribute("type") || "").trim().toLowerCase();
      if (scripts[i].hasAttribute("src") || execTypes[kind]) return true;
    }
    var nodes = parsed.querySelectorAll("*");
    for (var j = 0; j < nodes.length; j++) {
      var attrs = nodes[j].attributes;
      for (var n = 0; n < attrs.length; n++) {
        if (/^on[a-z]+$/i.test(attrs[n].name)) return true;
      }
    }
    return false;
  }

  function replaceFrame(sandboxValue) {
    var oldFrame = byId("pb-frame");
    var nextFrame = document.createElement("iframe");
    nextFrame.id = "pb-frame";
    nextFrame.setAttribute("sandbox", sandboxValue);
    nextFrame.title = "Document";
    nextFrame.setAttribute("referrerpolicy", "no-referrer");
    oldFrame.parentNode.replaceChild(nextFrame, oldFrame);
    syncModal();
    return nextFrame;
  }

  function mountPage(html) {
    var sandboxUrl = SHELL_CFG && SHELL_CFG.sandboxUrl;
    if (sandboxUrl && location.protocol !== "file:" && hasExecutableScript(html)) {
      var sandboxHtml = html
        .replace(/href="about:srcdoc#/g, 'href="#')
        .replace(/xlink:href="about:srcdoc#/g, 'xlink:href="#');
      var frame = replaceFrame("allow-scripts allow-popups allow-popups-to-escape-sandbox");
      activeSandbox = { frame: frame, html: sandboxHtml, sent: false };
      frame.src = sandboxUrl;
      return;
    }
    activeSandbox = null;
    var cur = byId("pb-frame");
    if (cur.getAttribute("sandbox") !== "" || cur.hasAttribute("src")) {
      cur = replaceFrame("");
    }
    cur.srcdoc = html;
  }

  window.addEventListener("message", function (event) {
    if (!activeSandbox || activeSandbox.sent) return;
    if (event.source !== activeSandbox.frame.contentWindow || event.origin !== "null") return;
    if (event.data && event.data.type === "pb-sandbox-ready") {
      activeSandbox.sent = true;
      activeSandbox.frame.contentWindow.postMessage({ type: "pb-render", html: activeSandbox.html }, "*");
    }
  });

  function showPage(name) {
    if (!archiveNow || typeof archiveNow.pages[name] !== "string") return;
    current = name;
    mountPage(archiveNow.pages[name]);
    var at = pages.indexOf(name);
    var tabs = strip.children;
    for (var i = 0; i < tabs.length; i++) {
      var on = tabs[i].getAttribute("data-page") === name;
      tabs[i].setAttribute("aria-selected", String(on));
      tabs[i].tabIndex = on ? 0 : -1;
    }
    var items = byId("pb-pagelist").querySelectorAll("button");
    for (var j = 0; j < items.length; j++) {
      if (items[j].getAttribute("data-page") === name) items[j].setAttribute("aria-current", "page");
      else items[j].removeAttribute("aria-current");
    }
    byId("pb-pgname").textContent = stem(name);
    byId("pb-pgpos").textContent = (at + 1) + "/" + pages.length;
    byId("pb-pgbtn").setAttribute("aria-label", "Page " + stem(name) + ", " + (at + 1) + " of " + pages.length + ". Show all pages");
    byId("pb-prev").disabled = at <= 0;
    byId("pb-next").disabled = at >= pages.length - 1;
  }

  function step(by) {
    var at = pages.indexOf(current) + by;
    if (at >= 0 && at < pages.length) showPage(pages[at]);
  }

  function arrows(list, event) {
    var moves = { ArrowLeft: -1, ArrowRight: 1, Home: 0, End: 0 };
    if (!Object.prototype.hasOwnProperty.call(moves, event.key)) return;
    var items = Array.prototype.filter.call(list.querySelectorAll('[role="tab"]'), function (tab) { return !tab.hidden; });
    var at = items.indexOf(document.activeElement);
    if (at < 0) return;
    var next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (at + moves[event.key] + items.length) % items.length;
    event.preventDefault();
    items[next].focus();
    items[next].click();
  }

  function safeLink(href) { return /^(?:https?:|mailto:|tel:)/i.test(href); }

  function fillLinks(links) {
    var list = byId("pb-links");
    list.textContent = "";
    var shown = 0;
    links.forEach(function (link) {
      if (!safeLink(link.href)) return;
      shown += 1;
      var item = el("li");
      var anchor = el("a");
      anchor.href = link.href;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      var body = el("span", "b");
      body.appendChild(el("span", "t", link.label));
      body.appendChild(el("span", "h", link.href));
      anchor.appendChild(el("span", "i", String(shown)));
      anchor.appendChild(body);
      var arrow = el("span", "ar", "↗");
      arrow.setAttribute("aria-hidden", "true");
      anchor.appendChild(arrow);
      item.appendChild(anchor);
      list.appendChild(item);
    });
    byId("pb-extn").textContent = String(shown);
    byId("pb-linkn").textContent = String(shown);
    byId("pb-ext").hidden = shown === 0;
    byId("pb-pt-links").hidden = shown === 0;
  }

  function fillPages() {
    var list = byId("pb-pagelist");
    list.textContent = "";
    strip.textContent = "";
    pages.forEach(function (name, index) {
      var tab = el("button", "tab", stem(name));
      tab.type = "button";
      tab.id = "pb-tab-" + index;
      tab.setAttribute("role", "tab");
      tab.setAttribute("data-page", name);
      tab.setAttribute("aria-controls", "pb-frame");
      tab.addEventListener("click", function () { showPage(name); });
      strip.appendChild(tab);

      var item = el("li");
      var button = el("button");
      button.type = "button";
      button.setAttribute("data-page", name);
      button.appendChild(el("span", "i", String(index + 1)));
      var body = el("span", "b");
      body.appendChild(el("span", "t", stem(name)));
      button.appendChild(body);
      button.addEventListener("click", function () {
        showPage(name);
        if (SHEET.matches) closePanel(true);
      });
      item.appendChild(button);
      list.appendChild(item);
    });
    byId("pb-pgn").textContent = String(pages.length);
  }

  function fillColophon() {
    var locked = envelope.passphrase === true;
    facts(byId("pb-props"), [
      ["Signature", "Ed25519 · Verified"],
      ["Key ID", field("kid"), true],
      ["Share ID", field("shareId"), true],
      ["Cipher", "AES-256-GCM"],
      ["KDF", "HKDF-SHA256" + (locked ? " · PBKDF2" : "")],
      ["Passphrase", locked ? "Yes" : "No"],
      ["Padding", envelope.padded === true ? "4 KiB blocks" : "None"],
      ["Expires", envelope.expiresAt === null ? "Never" : when(field("expiresAt"))],
      ["Format", "pb-e2ee-v" + String(envelope.version)],
      ["Pages", String(pages.length)]
    ]);
  }

  function renderDocument(archive) {
    archiveNow = archive;
    // Entry first, so the pager opens at 1/n; the rest stay in name order.
    pages = [archive.entry].concat(Object.keys(archive.pages).sort().filter(function (name) { return name !== archive.entry; }));
    fillPages();
    fillLinks(archive.externalLinks);
    fillColophon();
    show("ready");
    showPage(archive.entry);
    layoutNav();
  }

  // The key lives in a variable only. It is never written to storage, the page or an attribute.
  var k = new URLSearchParams(location.hash.slice(1)).get("k") || "";
  var secret = "";

  function keyFrom(text) {
    var found = /(?:^|[#&?\s])k=([A-Za-z0-9_-]+)/.exec(text);
    return (found ? found[1] : text).trim();
  }

  function stopped(reason, detail) {
    var unknownKey = reason === "tampered" && detail === "unknown-key";
    var view = VIEWS[reason] || VIEWS.malformed;
    show(VIEWS[reason] ? reason : "malformed", view[1], unknownKey ? UNKNOWN_KEY : view[2], view[0]);
    if (reason === "expired") {
      facts(byId("pb-facts"), [
        ["Share ID", field("shareId"), true],
        ["Expired", when(field("expiresAt"))],
        ["Result", "Nothing decrypted"]
      ]);
    } else if (reason === "tampered") {
      facts(byId("pb-facts"), [
        ["Share ID", field("shareId"), true],
        ["Key ID", field("kid"), true],
        ["Reason", unknownKey ? "Unknown signing key" : "Signature or manifest does not match"],
        ["Result", "Nothing decrypted"]
      ]);
    }
  }

  async function attempt(passphrase) {
    show("opening", "Opening…", "");
    // Bare paper first. The line shows only when opening takes longer than 150ms.
    slowTimer = setTimeout(function () { root.setAttribute("data-slow", ""); }, 150);
    try {
      renderDocument(await openEnvelope({ envelope: envelope, k: k, passphrase: passphrase }));
    } catch (error) {
      var reason = (error && error.pbReason) || "malformed";
      if (reason === "passphrase" || reason === "wrong-passphrase") {
        var wrong = reason === "wrong-passphrase";
        secret = "";
        show("passphrase", "This document needs a passphrase", wrong ? "That passphrase did not work. Try again." : "The owner set a passphrase. Type it to open the document.");
        byId("pb-pw").value = "";
        byId("pb-pw").setAttribute("aria-invalid", String(wrong));
        byId("pb-pw").focus();
        return;
      }
      if (reason === "missing-key" || reason === "wrong-key") {
        var again = reason === "wrong-key" && k !== "";
        k = "";
        show("key-entry", again ? "That key did not work" : "Enter the document key", again ? "Check the key and try again." : "This link has no key. Paste the key the owner sent you. It stays in this tab.");
        byId("pb-key").value = "";
        byId("pb-key").setAttribute("aria-invalid", String(again));
        byId("pb-key").focus();
        return;
      }
      stopped(reason, error && error.pbDetail);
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
  ["pb-key", "pb-pw"].forEach(function (id) {
    byId(id).addEventListener("input", function () { byId(id).setAttribute("aria-invalid", "false"); });
  });

  byId("pb-ext").addEventListener("click", function () { togglePanel("links", byId("pb-ext")); });
  byId("pb-colo").addEventListener("click", function () { togglePanel("colo", byId("pb-colo")); });
  byId("pb-pgbtn").addEventListener("click", function () { togglePanel("pages", byId("pb-pgbtn")); });
  byId("pb-close").addEventListener("click", function () { closePanel(true); });
  byId("pb-scrim").addEventListener("click", function () { closePanel(true); });
  byId("pb-prev").addEventListener("click", function () { step(-1); });
  byId("pb-next").addEventListener("click", function () { step(1); });
  Object.keys(SECTIONS).forEach(function (key) {
    byId(SECTIONS[key][0]).addEventListener("click", function () { setSection(key); });
  });
  strip.addEventListener("keydown", function (event) { arrows(strip, event); });
  byId("pb-ptabs").addEventListener("keydown", function (event) { arrows(byId("pb-ptabs"), event); });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && panelOpen()) closePanel(true);
  });

  if (SHELL_CFG && SHELL_CFG.canonicalHost && Array.isArray(SHELL_CFG.aliasHosts) && location.protocol !== "file:") {
    var curHost = location.host.toLowerCase();
    var curName = location.hostname.toLowerCase();
    if (SHELL_CFG.aliasHosts.indexOf(curHost) !== -1 || SHELL_CFG.aliasHosts.indexOf(curName) !== -1) {
      location.replace(location.protocol + "//" + SHELL_CFG.canonicalHost + location.pathname + location.search + location.hash);
      return;
    }
  }

  attempt("");
})();
`;

// Flexoki tokens. Only the ones the shell uses. `--in` is the input underline at rest (>= 3:1).
const DARK_TOKENS =
  "--bg:#100F0F;--ui:#282726;--tx:#CECDC3;--tx-2:#878580;--cy:#3AA99F;--ye:#D0A215;--re:#D14D41;--scrim:rgba(0,0,0,.5)";

const SHELL_STYLE: string = String.raw`
:root{--bg:#FFFCF0;--ui:#E6E4D9;--tx:#100F0F;--tx-2:#6F6E69;--in:#878580;--cy:#24837B;--ye:#AD8301;--re:#AF3029;--scrim:rgba(16,15,15,.12);--safe-top:0px;--sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--col:calc(15px + .25vw);color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{${DARK_TOKENS}}}
@media (display-mode:standalone){:root{--safe-top:env(safe-area-inset-top,0px)}}
*,*::before,*::after{box-sizing:border-box}
[hidden]{display:none!important}
html{background:var(--bg);-webkit-text-size-adjust:100%;text-size-adjust:100%}
html,body{height:100%;margin:0}
body{background:var(--bg);color:var(--tx);font:15px/1.5 var(--sans);-webkit-font-smoothing:antialiased;overflow:hidden}
button,input{font:inherit;color:inherit;margin:0}
button{-webkit-appearance:none;appearance:none;background:none;border:0;border-radius:0;padding:0;cursor:pointer}
button:disabled{cursor:default;opacity:.35}
:focus{outline:none}
:focus-visible{outline:2px solid var(--cy);outline-offset:2px}
.mono{font-family:var(--mono);font-size:.9em}
#pb-root{height:100%;height:100dvh;display:flex;flex-direction:column}
.nav{flex:none;position:sticky;top:0;z-index:10;background:var(--bg);border-bottom:1px solid var(--ui);padding:var(--safe-top) env(safe-area-inset-right,0px) 0 env(safe-area-inset-left,0px)}
.nav-in{display:flex;align-items:center;gap:22px;min-height:44px;max-width:calc(var(--col) * 37 + 32px);margin:0 auto;padding:0 16px}
.brand{flex:none;font-weight:500;letter-spacing:-.01em;white-space:nowrap}
.tabs{flex:1 1 auto;min-width:0;display:flex;gap:18px;overflow:hidden}
.tab,.nb{flex:none;display:inline-flex;align-items:center;min-height:44px;white-space:nowrap;color:var(--tx-2);transition:color .1s ease}
.tab[aria-selected=true]{color:var(--tx);text-decoration:underline;text-decoration-thickness:1px;text-underline-offset:.32em}
.nb{gap:.3em}
.nb[aria-expanded=true]{color:var(--tx)}
.n{color:var(--tx-2);font-variant-numeric:tabular-nums}
.pager{flex:1 1 auto;min-width:0;display:flex;align-items:center}
.pg{flex:0 1 auto;min-width:0;gap:.45em;color:var(--tx)}
#pb-pgname{overflow:hidden;text-overflow:ellipsis}
.ib{flex:none;display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;color:var(--tx-2);transition:color .1s ease}
.ib svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
.steps{flex:none;display:flex;margin-left:4px}
.nav-r{flex:none;display:flex;align-items:center;gap:18px;margin-left:auto}
#pb-root:not([data-state=ready]) .doc-only{display:none!important}
.paper{flex:1 1 auto;min-height:0;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:clamp(24px,10vh,104px) max(16px,env(safe-area-inset-right,0px)) calc(64px + env(safe-area-inset-bottom,0px)) max(16px,env(safe-area-inset-left,0px))}
#pb-root[data-state=ready] .paper{display:none}
.sheet{max-width:37em;margin:0 auto;font-size:var(--col)}
#pb-root[data-state=opening]:not([data-js]) #pb-status{animation:pb-late 0s 1.5s both}
#pb-root[data-state=opening][data-js]:not([data-slow]) #pb-status{visibility:hidden}
@keyframes pb-late{from{visibility:hidden}to{visibility:visible}}
.kicker{display:flex;align-items:center;gap:.6em;margin:0 0 .5em;font-size:.8em;color:var(--tx-2)}
.kicker:empty,#pb-msg:empty,.facts:empty{display:none}
[data-state=expired] .kicker::before,[data-state=tampered] .kicker::before{content:"";flex:none;width:.6em;height:.6em;background:var(--ye)}
[data-state=tampered] .kicker::before{background:var(--re)}
#pb-title{font-weight:500;font-size:calc(1.35em + .55vw);letter-spacing:-.02em;line-height:1.25;margin:0 0 .45em}
#pb-msg{margin:0 0 1.6em;max-width:31em;color:var(--tx-2)}
[data-state=expired] #pb-msg,[data-state=tampered] #pb-msg{color:var(--tx)}
.facts{display:grid;grid-template-columns:minmax(6.5em,max-content) minmax(0,1fr);column-gap:1.25em;margin:0;font-size:.875em;font-variant-numeric:tabular-nums}
.facts dt,.facts dd{margin:0;padding:.55em 0;border-top:1px solid var(--ui);line-height:1.35}
.facts dt{color:var(--tx-2)}
.facts dd{overflow-wrap:anywhere}
.sheet form{margin:0}
.sheet label{display:block;font-size:.875em;padding-bottom:.1em}
.row{display:flex;flex-wrap:wrap;align-items:flex-end;gap:14px 18px}
.u-input{flex:1 1 13em;min-width:0;max-width:20em;min-height:44px;font-size:max(16px,1em);background:transparent;border:0;border-bottom:1px solid var(--in);border-radius:0;padding:.5em 0;-webkit-appearance:none;appearance:none;transition:border-color .1s ease}
.u-input::placeholder{color:var(--tx-2);opacity:1}
.u-input:focus{border-bottom-color:var(--cy);background:linear-gradient(var(--cy),var(--cy)) left bottom/100% 1px no-repeat}
.u-input:focus-visible{outline:0}
.u-input[aria-invalid=true]{border-bottom-color:var(--re)}
.u-input[aria-invalid=true]:focus{background-image:linear-gradient(var(--re),var(--re))}
.pill{flex:none;min-height:44px;padding:0 1.3em;border-radius:44px;background:var(--tx);color:var(--bg);font-size:max(15px,.94em);transition:background-color .1s ease}
.pill:focus-visible{outline-offset:3px}
.note{margin:1.2em 0 0;max-width:31em;font-size:.8em;color:var(--tx-2)}
#pb-doc{flex:1 1 auto;min-height:0;display:flex;padding:0 env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)}
#pb-frame{flex:1 1 auto;min-width:0;width:100%;border:0;display:block;background:var(--bg);color-scheme:inherit}
.scrim{position:fixed;inset:0;z-index:20;background:var(--scrim)}
#pb-drawer{position:fixed;z-index:30;top:0;right:0;bottom:0;width:min(22em,calc(100vw - 48px));display:flex;flex-direction:column;background:var(--bg);border-left:1px solid var(--ui);padding:var(--safe-top) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) 0}
.dh{flex:none;display:flex;align-items:center;gap:8px;padding-left:16px;border-bottom:1px solid var(--ui)}
.ptabs{flex:1 1 auto;min-width:0;display:flex;gap:18px}
.ptab{flex:none;min-height:44px;white-space:nowrap;color:var(--tx-2);border-bottom:1px solid transparent;margin-bottom:-1px;transition:color .1s ease}
.ptab[aria-selected=true]{color:var(--tx);border-bottom-color:var(--tx)}
.sec{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:4px 16px 24px}
.sec .note{margin:.9em 0 .6em}
.sec .facts{font-size:.93em;grid-template-columns:minmax(5em,max-content) minmax(0,1fr);column-gap:1em}
.sec .facts dt:first-of-type,.sec .facts dd:first-of-type{border-top:0}
.list{list-style:none;margin:0;padding:0}
.list li{border-bottom:1px solid var(--ui)}
.list a,.list button{display:flex;align-items:baseline;gap:.8em;width:100%;min-height:44px;padding:.7em 0;text-align:left;color:var(--tx);text-decoration:none;transition:color .1s ease}
.list .i{flex:none;min-width:1.4em;font-size:.8em;color:var(--tx-2);font-variant-numeric:tabular-nums}
.list .b{flex:1 1 auto;min-width:0}
.list .t{display:block;line-height:1.35;overflow-wrap:anywhere}
.list .h{display:block;margin-top:.15em;font-size:.8em;color:var(--tx-2);overflow-wrap:anywhere}
.list .ar{flex:none;color:var(--tx-2)}
.list [aria-current=page] .t{text-decoration:underline;text-decoration-thickness:1px;text-underline-offset:.28em}
@media (hover:hover) and (pointer:fine){
.tab[aria-selected=false]:hover,.nb:hover,.ib:hover:not(:disabled),.ptab[aria-selected=false]:hover,.list a:hover,.list button:hover,.list a:hover .ar{color:var(--cy)}
.pill:hover{background-color:var(--cy)}
.u-input:hover:not(:focus):not([aria-invalid=true]){border-bottom-color:var(--tx-2)}
}
@media (min-width:1120px){
#pb-drawer{position:static;z-index:auto;flex:none;width:300px;padding:0}
.scrim{display:none!important}
}
@media (max-width:600px){
.nav{font-size:14px}
.nav-in,.nav-r{gap:14px}
.paper{padding-top:clamp(20px,7vh,56px)}
.u-input{max-width:none}
}
@media (max-width:600px) and (orientation:portrait){
#pb-drawer{top:auto;left:0;width:auto;max-height:min(86dvh,calc(100dvh - 104px - var(--safe-top)));border-left:0;border-top:1px solid var(--ui);padding-left:env(safe-area-inset-left,0px)}
}
@media (max-width:520px){
.nav-in{flex-wrap:wrap;row-gap:0}
.pager{order:3;flex:1 0 100%;margin:0 -16px;padding:0 4px 0 16px;border-top:1px solid var(--ui)}
.steps{margin-left:auto}
}
@media (max-height:420px){
.paper{padding-top:16px;padding-bottom:calc(24px + env(safe-area-inset-bottom,0px))}
#pb-title{margin-bottom:.3em}
#pb-msg{margin-bottom:1em}
}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
`;

const sha256Base64 = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("base64");

const KEYS_PLACEHOLDER = "/*pb-keys*/[]/*end-pb-keys*/";
const SHELL_CFG_PLACEHOLDER = "/*pb-shell-cfg*/null/*end-pb-shell-cfg*/";

export interface ShellPolicyOptions {
  /** Separate-origin sandbox runner origin (for example `https://pressbed-sandbox.pages.dev`). */
  readonly sandboxOrigin?: string | undefined;
  /** Canonical host to redirect alias hosts to (for example `share.justcarlson.com`). */
  readonly canonicalHost?: string | undefined;
  /** Alias hosts that should redirect to `canonicalHost` (for example `["s.justcarlson.com"]`). */
  readonly aliasHosts?: ReadonlyArray<string> | undefined;
}

/** Escape what could end a script or break a line in a JS string. Used for JSON in HTML and JS. */
const safeJson = (value: unknown): string =>
  JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");

const shellCfgPayload = (options: ShellPolicyOptions | undefined): unknown => {
  if (
    options === undefined ||
    (options.sandboxOrigin === undefined &&
      (options.canonicalHost === undefined || (options.aliasHosts?.length ?? 0) === 0))
  ) {
    return null;
  }
  return {
    sandboxUrl: options.sandboxOrigin === undefined ? "" : sandboxRunnerUrl(options.sandboxOrigin),
    canonicalHost: options.canonicalHost ?? "",
    aliasHosts: options.aliasHosts ?? [],
  };
};

/** The exact script the page carries: the static core with the public key ring and policy baked in. */
export const shellScript = (
  publicKeys: ReadonlyArray<PublicKeyEntry>,
  options?: ShellPolicyOptions,
): string =>
  SHELL_SCRIPT.replace(KEYS_PLACEHOLDER, () => safeJson(publicKeys)).replace(
    SHELL_CFG_PLACEHOLDER,
    () => safeJson(shellCfgPayload(options)),
  );

/** The base64 SHA-256 of the script for these keys and options. */
export const shellScriptSha256 = (
  publicKeys: ReadonlyArray<PublicKeyEntry>,
  options?: ShellPolicyOptions,
): string => sha256Base64(shellScript(publicKeys, options));

/** The `script-src` hash source for the shell script. */
export const shellScriptHash = (
  publicKeys: ReadonlyArray<PublicKeyEntry>,
  options?: ShellPolicyOptions,
): string => `'sha256-${shellScriptSha256(publicKeys, options)}'`;

const csp = (
  publicKeys: ReadonlyArray<PublicKeyEntry>,
  options?: ShellPolicyOptions,
): ReadonlyArray<string> => [
  "default-src 'none'",
  `script-src ${shellScriptHash(publicKeys, options)}`,
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "media-src data:",
  "connect-src 'none'",
  `frame-src ${options?.sandboxOrigin ?? "'none'"}`,
  "base-uri 'none'",
  "form-action 'none'",
];

/**
 * The CSP that the shell embeds as a `<meta>` tag. The `srcdoc` frame inherits it. Inline styles
 * stay allowed so the document can carry its own `<style>`.
 */
export const shellCsp = (
  publicKeys: ReadonlyArray<PublicKeyEntry>,
  options?: ShellPolicyOptions,
): string => csp(publicKeys, options).join("; ");

/** The same policy as a response header. A header can add `frame-ancestors`, a meta tag cannot. */
export const shellHeaderCsp = (
  publicKeys: ReadonlyArray<PublicKeyEntry>,
  options?: ShellPolicyOptions,
): string => [...csp(publicKeys, options), "frame-ancestors 'none'"].join("; ");

export const OG_TITLE = "Encrypted Pressbed Document";
const OG_DESCRIPTION = "This document is end-to-end encrypted. Only the full link opens it.";

const esc = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export interface ShellInput extends ShellPolicyOptions {
  readonly envelope: PbEnvelopeV1;
  readonly publicKeys: ReadonlyArray<PublicKeyEntry>;
  /** The public host that serves the page. It sets the absolute URL of the generic preview card. */
  readonly host?: string | undefined;
  /** The site path of the preview card for `host`. Default `assets/encrypted-preview.png`. */
  readonly previewPath?: string | undefined;
}

export const ENCRYPTED_PREVIEW_PATH = "assets/encrypted-preview.png";
/** The preview card for the `share` host, when it differs from the `s` host. */
export const ENCRYPTED_PREVIEW_SHARE_PATH = "assets/encrypted-preview-share.png";

const ogTags = (host: string | undefined, previewPath: string): ReadonlyArray<string> => {
  if (host === undefined) return [];
  const image = `https://${host}/${previewPath}?card=pressbed-v3`;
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

// Inline icons live in the static markup, so the script never builds markup from strings.
const svg = (className: string, body: string): string =>
  `<svg class="${className}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${body}</svg>`;
const PREV = svg("i-prev", '<path d="M15 18l-6-6 6-6"/>');
const NEXT = svg("i-next", '<path d="M9 18l6-6-6-6"/>');
const CLOSE = svg("i-close", '<path d="M18 6 6 18M6 6l12 12"/>');

/** The full HTML page for one share. Everything except the envelope block and key ring is constant. */
export const buildShellHtml = (input: ShellInput): string => {
  const policy: ShellPolicyOptions = {
    sandboxOrigin: input.sandboxOrigin,
    canonicalHost: input.canonicalHost,
    aliasHosts: input.aliasHosts,
  };
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${shellCsp(input.publicKeys, policy)}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="referrer" content="no-referrer">',
    '<meta name="robots" content="noindex, nofollow, noarchive">',
    '<meta name="color-scheme" content="light dark">',
    '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#FFFCF0">',
    '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#100F0F">',
    ...ogTags(input.host, input.previewPath ?? ENCRYPTED_PREVIEW_PATH),
    `<title>${OG_TITLE}</title>`,
    `<style>${SHELL_STYLE}</style>`,
    "</head>",
    "<body>",
    '<main id="pb-root" data-state="opening">',
    '<header class="nav" id="pb-nav"><nav class="nav-in" aria-label="Document">',
    '<span class="brand">Pressbed</span>',
    '<div id="pb-tabs" class="tabs doc-only" role="tablist" aria-label="Pages" hidden></div>',
    '<div id="pb-pager" class="pager doc-only" hidden>',
    '<button id="pb-pgbtn" class="nb pg" type="button" aria-haspopup="dialog" aria-controls="pb-drawer" aria-expanded="false"><span id="pb-pgname"></span><span class="n" aria-hidden="true">·</span><span id="pb-pgpos" class="n"></span></button>',
    `<span class="steps"><button id="pb-prev" class="ib" type="button" aria-label="Previous page">${PREV}</button><button id="pb-next" class="ib" type="button" aria-label="Next page">${NEXT}</button></span></div>`,
    '<div class="nav-r">',
    '<button id="pb-ext" class="nb doc-only" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="pb-drawer" hidden>Links <span id="pb-extn" class="n">0</span></button>',
    '<button id="pb-colo" class="nb doc-only" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="pb-drawer">Colophon</button>',
    "</div></nav></header>",
    '<div class="paper"><div class="sheet">',
    '<section id="pb-status" role="status" aria-live="polite"><p id="pb-kicker" class="kicker"></p><h1 id="pb-title">This document needs JavaScript</h1>',
    '<p id="pb-msg">It is decrypted in this browser, so it cannot open while JavaScript is off.</p><dl id="pb-facts" class="facts"></dl></section>',
    '<form id="pb-keyform" hidden autocomplete="off"><label for="pb-key">Document key</label>',
    '<div class="row"><input id="pb-key" class="u-input" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Paste the key or the full link" aria-describedby="pb-msg" required>',
    '<button class="pill" type="submit">Unlock</button></div>',
    '<p class="note">On iPhone, a Files or Mail preview cannot keep the link key. Choose Open in Safari, then paste the key here.</p></form>',
    '<form id="pb-pass" hidden autocomplete="off"><label for="pb-pw">Passphrase</label>',
    '<div class="row"><input id="pb-pw" class="u-input" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="pb-msg" required>',
    '<button class="pill" type="submit">Open</button></div></form>',
    "</div></div>",
    '<section id="pb-doc" hidden>',
    '<iframe id="pb-frame" sandbox="" title="Document" referrerpolicy="no-referrer"></iframe>',
    '<div id="pb-scrim" class="scrim" hidden></div>',
    '<aside id="pb-drawer" role="dialog" aria-label="Document details" aria-modal="false" hidden>',
    '<div class="dh"><div id="pb-ptabs" class="ptabs" role="tablist" aria-label="Details">',
    '<button id="pb-pt-pages" class="ptab" type="button" role="tab" aria-controls="pb-s-pages" aria-selected="false" tabindex="-1" hidden>Pages <span id="pb-pgn" class="n">0</span></button>',
    '<button id="pb-pt-links" class="ptab" type="button" role="tab" aria-controls="pb-s-links" aria-selected="false" tabindex="-1" hidden>Links <span id="pb-linkn" class="n">0</span></button>',
    '<button id="pb-pt-colo" class="ptab" type="button" role="tab" aria-controls="pb-s-colo" aria-selected="true">Colophon</button>',
    `</div><button id="pb-close" class="ib" type="button" aria-label="Close">${CLOSE}</button></div>`,
    '<section id="pb-s-pages" class="sec" role="tabpanel" aria-labelledby="pb-pt-pages" hidden><ol id="pb-pagelist" class="list"></ol></section>',
    '<section id="pb-s-links" class="sec" role="tabpanel" aria-labelledby="pb-pt-links" hidden>',
    '<p class="note">Links in the document are off. Open one here only if you trust where it goes.</p><ol id="pb-links" class="list"></ol></section>',
    '<section id="pb-s-colo" class="sec" role="tabpanel" aria-labelledby="pb-pt-colo"><dl id="pb-props" class="facts"></dl>',
    '<p class="note">Checked on this device before decryption. This page never sends the key anywhere.</p></section>',
    "</aside>",
    "</section>",
    "</main>",
    `<script type="application/json" id="pb-envelope">${safeJson(input.envelope)}</script>`,
    `<script>${shellScript(input.publicKeys, policy)}</script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
};
