import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  archiveSent, inboxConfigured, mailboxOwner, readMailbox, readMessage, receiveMail, replyRecipients, replyThreadHeaders,
} from "./mailbox.js";
import { mailboxContent } from "./mailbox-view.js";
import { escapeHtml, isValidEmail, stripHtml } from "./message-text.js";

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const ACCESS_JWKS_CACHE = new Map();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && ["/", "/sent", "/inbox"].includes(url.pathname)) {
      const access = await requireAccess(request, env);
      if (!access.ok) return access.response;
      if (url.pathname === "/") return showComposer(url, env, access.userEmail);
      return showMailbox(url, env, access.userEmail);
    }

    if (request.method === "POST" && url.pathname === "/api/send") {
      const access = await requireAccess(request, env);
      if (!access.ok) return access.response;
      return handleSendRequest(request, env, { owner: access.userEmail });
    }

    if (request.method === "POST" && url.pathname === "/") {
      return handleSendRequest(request, env, { requireClientToken: Boolean(env.CLIENT_TOKEN) });
    }

    return jsonResponse({ error: "Not Found" }, 404);
  },
  email: receiveMail,
};

async function showComposer(url, env, userEmail) {
  const replyId = url.searchParams.get("reply");
  if (!replyId) return htmlResponse(renderComposePage(env, userEmail));

  if (!inboxConfigured(env) || userEmail !== mailboxOwner(env)) {
    return htmlResponse(renderPage(userEmail, "inbox", mailboxContent("inbox", null, "当前帐号无法回复这封邮件。")), 403);
  }
  const message = await readMessage(env.MAIL_DB, userEmail, "inbox", replyId);
  if (!message) {
    return htmlResponse(renderPage(userEmail, "inbox", mailboxContent("inbox", { selected: null })), 404);
  }
  return htmlResponse(renderComposePage(env, userEmail, message));
}

async function showMailbox(url, env, userEmail) {
  const folder = url.pathname.slice(1);
  const sent = url.searchParams.get("sent");
  if (!userEmail || (folder === "inbox" && inboxConfigured(env) && userEmail !== mailboxOwner(env))) {
    return htmlResponse(renderPage(userEmail, folder, mailboxContent(folder, null, "当前帐号没有权限查看此邮箱。")), 403);
  }

  let data;
  let notice = "";
  if (!env.MAIL_DB) {
    notice = "邮件存档尚未配置。";
  } else if (folder === "inbox" && !inboxConfigured(env)) {
    notice = "收件箱尚未接入来信。请在现有转发邮箱中查收。";
  } else {
    try {
      data = await readMailbox(env.MAIL_DB, userEmail, folder, url.searchParams);
    } catch {
      console.error("Mailbox read failed");
      notice = "暂时无法读取邮件，请刷新重试。";
    }
  }
  return htmlResponse(renderPage(userEmail, folder, mailboxContent(folder, data, notice, sent)));
}

async function requireAccess(request, env) {
  const teamDomain = normalizeAccessTeamDomain(env.ACCESS_TEAM_DOMAIN);
  const audience = String(env.ACCESS_AUD || "").trim();

  if (!teamDomain || !audience) {
    return {
      ok: false,
      response: jsonResponse({
        error: "Cloudflare Access is not configured. Set ACCESS_TEAM_DOMAIN and ACCESS_AUD.",
      }, 403),
    };
  }

  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) {
    return {
      ok: false,
      response: jsonResponse({ error: "Cloudflare Access authentication is required." }, 401),
    };
  }

  try {
    const jwks = getAccessJwks(teamDomain);
    const { payload } = await jwtVerify(token, jwks, {
      issuer: teamDomain,
      audience,
    });

    const userEmail = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
    return { ok: true, userEmail };
  } catch {
    return {
      ok: false,
      response: jsonResponse({ error: "Invalid Cloudflare Access token." }, 403),
    };
  }
}

function normalizeAccessTeamDomain(value) {
  const raw = String(value || "").trim().replace(/\/+$/, "");
  if (!raw) return "";
  if (raw.startsWith("https://")) return raw;
  if (raw.startsWith("http://")) return raw.replace(/^http:\/\//, "https://");
  return `https://${raw}`;
}

function getAccessJwks(teamDomain) {
  const certsUrl = `${teamDomain}/cdn-cgi/access/certs`;
  let jwks = ACCESS_JWKS_CACHE.get(certsUrl);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(certsUrl));
    ACCESS_JWKS_CACHE.set(certsUrl, jwks);
  }
  return jwks;
}

async function handleSendRequest(request, env, options) {
  try {
    if (options.requireClientToken) {
      const authHeader = request.headers.get("Authorization");
      if (authHeader !== `Bearer ${env.CLIENT_TOKEN}`) {
        return jsonResponse({ error: "Unauthorized" }, 401);
      }
    }

    const payload = await request.json();
    const normalized = normalizeEmailPayload(payload);
    if (normalized.error) {
      return jsonResponse({ error: normalized.error }, 400);
    }

    const fromEmail = env.FROM_EMAIL;
    if (!fromEmail) {
      return jsonResponse({
        error: "Configuration Error: FROM_EMAIL environment variable is not defined.",
      }, 500);
    }

    if (!env.RESEND_API_KEY) {
      return jsonResponse({
        error: "Configuration Error: RESEND_API_KEY secret is not defined.",
      }, 500);
    }

    let threadHeaders;
    if (options.owner !== undefined && payload.replyId) {
      if (!inboxConfigured(env) || options.owner !== mailboxOwner(env)) {
        return jsonResponse({ error: "当前帐号无法回复这封邮件。" }, 403);
      }
      if (typeof payload.replyId !== "string" || payload.replyId.length > 80) {
        return jsonResponse({ error: "找不到要回复的邮件。" }, 404);
      }
      const original = await readMessage(env.MAIL_DB, options.owner, "inbox", payload.replyId);
      if (!original) return jsonResponse({ error: "找不到要回复的邮件。" }, 404);
      threadHeaders = replyThreadHeaders(original);
    }

    const headers = {
      Authorization: "Bearer " + env.RESEND_API_KEY,
      "Content-Type": "application/json",
    };
    const requestKey = request.headers.get("Idempotency-Key");
    if (options.owner && requestKey && /^[a-f0-9-]{36}$/i.test(requestKey)) {
      headers["Idempotency-Key"] = "webmail/" + requestKey;
    }

    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers,
      body: JSON.stringify({
        from: fromEmail,
        to: normalized.to,
        cc: normalized.cc,
        bcc: normalized.bcc,
        reply_to: normalized.replyTo,
        subject: normalized.subject,
        text: normalized.text,
        html: normalized.html,
        attachments: normalized.attachments,
        headers: threadHeaders,
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      return jsonResponse({ success: false, error: data }, response.status);
    }

    if (!options.owner) return jsonResponse({ success: true, id: data.id });

    let archived = false;
    if (env.MAIL_DB && typeof data.id === "string") {
      try {
        await archiveSent(env.MAIL_DB, options.owner, fromEmail, normalized, data.id);
        archived = true;
      } catch {
        console.error("Sent email archive write failed");
      }
    }
    return jsonResponse({ success: true, id: data.id, archived });
  } catch (error) {
    return jsonResponse({ error: error.message || "Unexpected error" }, 500);
  }
}

function normalizeEmailPayload(payload) {
  const to = normalizeAddressList(payload.to);
  const cc = normalizeAddressList(payload.cc);
  const bcc = normalizeAddressList(payload.bcc);
  const replyTo = normalizeAddressList(payload.replyTo || payload.reply_to);
  const subject = String(payload.subject || "").trim();
  const html = String(payload.html || "").trim();
  const text = String(payload.text || "").trim();
  const attachments = normalizeAttachments(payload.attachments);

  if (!to.length) return { error: "At least one recipient is required." };
  if (!subject) return { error: "Subject is required." };
  if (!html && !text) return { error: "Email content is required." };
  if (to.length + cc.length + bcc.length > 50) {
    return { error: "Too many recipients. Please keep To, Cc, and Bcc under 50 total addresses." };
  }

  const invalid = [...to, ...cc, ...bcc, ...replyTo].find((email) => !isValidEmail(email));
  if (invalid) return { error: `Invalid email address: ${invalid}` };

  if (attachments.error) return { error: attachments.error };

  return {
    to,
    cc: cc.length ? cc : undefined,
    bcc: bcc.length ? bcc : undefined,
    replyTo: replyTo.length ? replyTo : undefined,
    subject,
    html: html || undefined,
    text: text || stripHtml(html),
    attachments: attachments.files.length ? attachments.files : undefined,
  };
}

function normalizeAddressList(value) {
  if (!value) return [];
  const values = Array.isArray(value) ? value : String(value).split(/[,\n;]/);
  return values.map((item) => String(item).trim()).filter(Boolean);
}

function normalizeAttachments(value) {
  if (!Array.isArray(value)) return { files: [] };

  let totalBytes = 0;
  const files = [];
  for (const item of value) {
    const filename = String(item.filename || "").trim();
    const content = String(item.content || "");
    if (!filename || !content) continue;

    const size = Number(item.size || 0);
    totalBytes += size;
    if (totalBytes > MAX_ATTACHMENT_BYTES) {
      return { error: "Attachments are too large. Please keep the total under 10 MB." };
    }

    files.push({
      filename,
      content,
      content_type: String(item.contentType || item.content_type || "application/octet-stream"),
    });
  }

  return { files };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: JSON_HEADERS,
  });
}

function htmlResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    },
  });
}

function renderPage(accessUser, active, content) {
  const sections = [
    ["inbox", "/inbox", "收件箱"],
    ["sent", "/sent", "已发送"],
    ["compose", "/", "写邮件"],
  ];
  const navigation = sections.map(([key, path, label]) =>
    '<a href="' + path + '"' + (key === active ? ' aria-current="page"' : '') + '>' + label + '</a>'
  ).join("");
  const title = sections.find(([key]) => key === active)[2];
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · My Mail</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f6f7f9;
      --panel: #ffffff;
      --line: #d8dee8;
      --line-strong: #bac5d3;
      --text: #1d2733;
      --muted: #637083;
      --accent: #1463ff;
      --accent-weak: #e8f0ff;
      --danger: #b42318;
      --success: #067647;
      --shadow: 0 16px 36px rgba(22, 34, 51, 0.10);
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      min-height: 100vh;
      color: var(--text);
      background:
        linear-gradient(180deg, #eef3fa 0, var(--bg) 260px),
        var(--bg);
    }

    button,
    input,
    textarea,
    select {
      font: inherit;
    }

    .app {
      display: grid;
      grid-template-rows: auto 1fr;
      min-height: 100vh;
    }

    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 14px 24px;
      border-bottom: 1px solid var(--line);
      background: rgba(255, 255, 255, 0.86);
      backdrop-filter: blur(16px);
      position: sticky;
      top: 0;
      z-index: 5;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }

    .brand-mark {
      display: grid;
      place-items: center;
      width: 36px;
      height: 36px;
      border-radius: 8px;
      color: #fff;
      background: #111827;
      font-weight: 800;
    }

    .brand-title {
      display: grid;
      gap: 1px;
      min-width: 0;
    }

    .brand-title strong {
      font-size: 15px;
      line-height: 1.2;
    }

    .brand-title span,
    .identity {
      color: var(--muted);
      font-size: 12px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .identity {
      text-align: right;
      max-width: 40vw;
    }

    .mail-nav {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
    }

    .mail-nav a, .mail-link {
      color: var(--accent);
      text-decoration: none;
      font-weight: 650;
    }

    .mail-nav a {
      padding: 8px 12px;
      border-radius: 7px;
      font-size: 14px;
      white-space: nowrap;
      color: var(--muted);
    }

    .mail-nav a:hover, .mail-nav a[aria-current="page"] {
      background: var(--accent-weak);
      color: #0d3f9f;
    }

    .mail-link:hover { text-decoration: underline; }
    a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

    .mail-actions { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .mail-reply {
      border-radius: 7px;
      background: var(--accent);
      color: white;
      padding: 8px 14px;
      text-decoration: none;
      font-size: 14px;
      font-weight: 650;
    }
    .mail-reply:hover { background: #0d4fdb; }

    .mail-workspace {
      width: min(920px, 100%);
      margin-inline: auto;
      padding: 20px 24px 32px;
    }

    .mail-card {
      min-width: 0;
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 10px;
      box-shadow: var(--shadow);
    }

    .mail-heading {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 18px 22px;
      border-bottom: 1px solid var(--line);
    }

    .mail-heading h1 { margin: 0; font-size: 21px; }
    .mail-link, .mail-contact, .mail-preview, .mail-row-meta { font-size: 13px; }
    .mail-list { list-style: none; margin: 0; padding: 0; }
    .mail-list li + li { border-top: 1px solid var(--line); }

    .mail-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 16px;
      padding: 14px 22px;
      text-decoration: none;
      color: var(--text);
    }

    .mail-row:hover { background: #f3f7ff; }
    .mail-row-text, .mail-row-meta { display: grid; align-content: start; gap: 4px; }
    .mail-row-text > span, .mail-row-text > strong {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mail-row-meta { justify-items: end; text-align: right; }
    .mail-contact, .mail-preview, .mail-row-meta, .mail-note { color: var(--muted); }
    .mail-badge { background: var(--accent-weak); color: #0d3f9f; border-radius: 6px; padding: 3px 7px; }
    .mail-pagination { display: flex; gap: 18px; padding: 14px 22px; }
    .mail-pagination:empty { display: none; }
    .empty-mail { color: var(--muted); padding: 32px 22px; margin: 0; }
    .empty-mail .mail-link { margin-inline-start: 8px; }
    .mail-alert { background: #eaf9f0; color: var(--success); margin: 16px 22px; border-radius: 7px; padding: 10px 12px; }
    .mail-alert-warning { background: #fff3dd; color: #754100; }
    .mail-detail { padding: 22px; overflow-wrap: anywhere; }
    .mail-detail h2 { margin: 14px 0; font-size: 24px; }
    .mail-metadata { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 12px; margin: 0 0 20px; font-size: 14px; }
    .mail-metadata dt { color: var(--muted); }
    .mail-metadata dd { margin: 0; }
    .mail-note { font-size: 13px; }
    .mail-body { padding-top: 18px; border-top: 1px solid var(--line); white-space: pre-wrap; line-height: 1.65; }
    .reply-context { padding: 12px 16px; border-bottom: 1px solid var(--line); }
    .reply-context .mail-actions { flex-wrap: wrap; }
    .reply-context details { margin-top: 8px; color: var(--muted); font-size: 13px; }
    .reply-context summary { cursor: pointer; width: fit-content; }
    .reply-context p { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 200px; overflow: auto; }

    .workspace {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 320px;
      gap: 18px;
      width: min(1360px, 100%);
      margin: 0 auto;
      padding: 20px 24px 24px;
    }

    .composer,
    .side {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
      box-shadow: var(--shadow);
      min-width: 0;
    }

    .composer {
      display: grid;
      grid-template-rows: auto auto auto minmax(360px, 1fr) auto;
      min-height: calc(100vh - 110px);
    }

    .composer[data-reply-id]:not([data-reply-id=""]) {
      grid-template-rows: auto auto auto auto minmax(360px, 1fr) auto;
    }

    .message-row {
      display: grid;
      grid-template-columns: 86px minmax(0, 1fr);
      gap: 12px;
      align-items: start;
      min-height: 54px;
      padding: 10px 16px;
      border-bottom: 1px solid var(--line);
    }

    .message-row label {
      color: var(--muted);
      font-size: 13px;
      padding-top: 9px;
    }

    .recipient-box {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      min-height: 34px;
      padding: 2px 0;
    }

    .chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 100%;
      min-height: 28px;
      padding: 3px 8px;
      border-radius: 6px;
      background: var(--accent-weak);
      color: #0d3f9f;
      font-size: 13px;
    }

    .chip[data-invalid="true"] {
      background: #fff0ef;
      color: var(--danger);
    }

    .chip span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .chip button,
    .icon-button {
      border: 0;
      background: transparent;
      color: inherit;
      cursor: pointer;
    }

    .chip button {
      width: 18px;
      height: 18px;
      padding: 0;
      line-height: 18px;
      border-radius: 4px;
    }

    .address-input,
    .subject-input,
    .reply-input {
      min-width: 160px;
      flex: 1 1 180px;
      height: 32px;
      border: 0;
      outline: 0;
      color: var(--text);
      background: transparent;
    }

    .subject-input,
    .reply-input {
      width: 100%;
      flex: none;
      font-size: 15px;
    }

    .field-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      justify-content: flex-end;
    }

    .link-button {
      border: 0;
      padding: 0;
      background: transparent;
      color: var(--accent);
      cursor: pointer;
      font-size: 13px;
    }

    .optional-row[hidden] {
      display: none;
    }

    .toolbar {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
      padding: 10px 12px;
      border-bottom: 1px solid var(--line);
      background: #fbfcfe;
    }

    .toolbar-group {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      padding-right: 7px;
      margin-right: 1px;
      border-right: 1px solid var(--line);
    }

    .toolbar-group:last-child {
      border-right: 0;
    }

    .icon-button {
      display: inline-grid;
      place-items: center;
      width: 32px;
      height: 32px;
      border-radius: 6px;
      color: #2f3a4a;
    }

    .icon-button:hover,
    .icon-button.is-active {
      background: #e9edf5;
    }

    .icon-button svg {
      width: 17px;
      height: 17px;
      stroke: currentColor;
      stroke-width: 2;
      fill: none;
      stroke-linecap: round;
      stroke-linejoin: round;
    }

    .toolbar-select,
    .color-input {
      height: 32px;
      border: 1px solid var(--line);
      border-radius: 6px;
      background: #fff;
      color: var(--text);
    }

    .toolbar-select {
      max-width: 132px;
      padding: 0 8px;
    }

    .color-input {
      width: 34px;
      padding: 3px;
      cursor: pointer;
    }

    .editor-wrap {
      min-height: 360px;
      overflow: auto;
    }

    .editor {
      min-height: 100%;
      padding: 24px 28px 40px;
      outline: 0;
      line-height: 1.6;
      font-size: 15px;
      word-break: break-word;
    }

    .editor:empty::before {
      content: attr(data-placeholder);
      color: #9aa5b5;
    }

    .editor blockquote {
      margin: 1em 0;
      padding-left: 14px;
      border-left: 3px solid var(--line-strong);
      color: #4b596b;
    }

    .composer-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 16px;
      border-top: 1px solid var(--line);
      background: #fbfcfe;
      border-radius: 0 0 8px 8px;
    }

    .send-group {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }

    .send-button {
      min-width: 116px;
      height: 38px;
      border: 0;
      border-radius: 7px;
      color: #fff;
      background: var(--accent);
      font-weight: 700;
      cursor: pointer;
    }

    .send-button:disabled {
      cursor: wait;
      opacity: 0.65;
    }

    .secondary-button {
      height: 34px;
      border: 1px solid var(--line);
      border-radius: 7px;
      color: #253247;
      background: #fff;
      cursor: pointer;
    }

    .status {
      min-width: 0;
      color: var(--muted);
      font-size: 13px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .status.error { color: var(--danger); }
    .status.success { color: var(--success); }

    .side {
      display: flex;
      flex-direction: column;
      align-self: start;
      overflow: hidden;
    }

    .side-section {
      padding: 16px;
      border-bottom: 1px solid var(--line);
    }

    .side-section:last-child {
      border-bottom: 0;
    }

    .side-section h2 {
      margin: 0 0 10px;
      font-size: 13px;
      line-height: 1.3;
      color: #344054;
    }

    .side-section p,
    .meta-list {
      margin: 0;
      color: var(--muted);
      font-size: 13px;
      line-height: 1.5;
    }

    .meta-list {
      display: grid;
      gap: 8px;
    }

    .meta-list div {
      display: grid;
      gap: 2px;
    }

    .meta-list strong {
      color: var(--text);
      font-weight: 650;
      overflow-wrap: anywhere;
    }

    .file-input {
      width: 100%;
      color: var(--muted);
      font-size: 13px;
    }

    .attachments {
      display: grid;
      gap: 8px;
      margin-top: 12px;
    }

    .attachment {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 8px;
      align-items: center;
      padding: 8px;
      border: 1px solid var(--line);
      border-radius: 7px;
      background: #fbfcfe;
      font-size: 13px;
    }

    .attachment span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .attachment button {
      border: 0;
      background: transparent;
      color: var(--danger);
      cursor: pointer;
    }

    @media (max-width: 980px) {
      .workspace {
        grid-template-columns: 1fr;
      }

      .composer {
        min-height: 680px;
      }

      .side {
        order: -1;
      }
    }

    @media (max-width: 640px) {
      .topbar {
        flex-wrap: wrap;
        padding: 12px 14px;
      }

      .identity {
        display: none;
      }

      .workspace, .mail-workspace {
        padding: 12px;
      }

      .message-row {
        grid-template-columns: 1fr;
        gap: 4px;
        padding: 10px 12px;
      }

      .message-row label {
        padding-top: 0;
      }

      .composer-footer {
        align-items: stretch;
        flex-direction: column;
      }

      .send-group {
        width: 100%;
      }

      .send-button,
      .secondary-button {
        flex: 1;
      }
    }
  </style>
</head>
<body>
  <div class="app">
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark">M</div>
        <div class="brand-title">
          <strong>My Mail</strong>
        </div>
      </div>
      <nav class="mail-nav" aria-label="邮件导航">${navigation}</nav>
      <div class="identity">${escapeHtml(accessUser || "Access 用户")}</div>
    </header>
    ${content}
  </div>
</body>
</html>`;
}

function renderComposePage(env, accessUser, original) {
  const fromEmail = env.FROM_EMAIL || "未配置 FROM_EMAIL";
  const recipients = original ? replyRecipients(original) : [];
  const subject = original ? original.subject.trim() || "（无主题）" : "";
  const replySubject = original && !/^re\s*[:：]/i.test(subject) ? "Re: " + subject : subject;
  const replyContext = original ? `
        <section class="reply-context" aria-label="原邮件">
          <div class="mail-actions">
            <strong>回复邮件</strong>
            <a class="mail-link" href="/inbox?message=${encodeURIComponent(original.id)}">返回原邮件</a>
          </div>
          ${original.body ? `<details><summary>查看原邮件正文</summary><p>${escapeHtml(original.body)}</p></details>` : ""}
        </section>` : "";
  return renderPage(accessUser, "compose", `
    <main class="workspace">
      <form class="composer" id="composeForm" data-reply-id="${escapeHtml(original?.id || "")}" data-recipients="${escapeHtml(JSON.stringify(recipients))}">
        ${replyContext}
        <div class="message-row">
          <label for="toInput">收件人</label>
          <div>
            <div class="recipient-box" data-field="to">
              <input class="address-input" id="toInput" autocomplete="off" placeholder="输入邮箱后按 Enter">
            </div>
            <div class="field-actions">
              <button class="link-button" type="button" data-toggle="ccRow">Cc</button>
              <button class="link-button" type="button" data-toggle="bccRow">Bcc</button>
            </div>
          </div>
        </div>

        <div class="message-row optional-row" id="ccRow" hidden>
          <label for="ccInput">Cc</label>
          <div class="recipient-box" data-field="cc">
            <input class="address-input" id="ccInput" autocomplete="off" placeholder="抄送">
          </div>
        </div>

        <div class="message-row optional-row" id="bccRow" hidden>
          <label for="bccInput">Bcc</label>
          <div class="recipient-box" data-field="bcc">
            <input class="address-input" id="bccInput" autocomplete="off" placeholder="密送">
          </div>
        </div>

        <div class="message-row">
          <label for="subjectInput">主题</label>
          <input class="subject-input" id="subjectInput" autocomplete="off" placeholder="邮件主题" value="${escapeHtml(replySubject)}">
        </div>

        <div class="toolbar" aria-label="格式工具栏">
          <div class="toolbar-group">
            <select class="toolbar-select" id="blockFormat" title="段落格式">
              <option value="P">正文</option>
              <option value="H1">标题 1</option>
              <option value="H2">标题 2</option>
              <option value="H3">标题 3</option>
              <option value="BLOCKQUOTE">引用</option>
            </select>
          </div>
          <div class="toolbar-group">
            <button class="icon-button" type="button" data-command="bold" title="加粗"><strong>B</strong></button>
            <button class="icon-button" type="button" data-command="italic" title="斜体"><em>I</em></button>
            <button class="icon-button" type="button" data-command="underline" title="下划线"><u>U</u></button>
            <button class="icon-button" type="button" data-command="strikeThrough" title="删除线"><s>S</s></button>
          </div>
          <div class="toolbar-group">
            <button class="icon-button" type="button" data-command="insertUnorderedList" title="项目符号">
              <svg viewBox="0 0 24 24"><path d="M8 6h13M8 12h13M8 18h13"/><path d="M3 6h.01M3 12h.01M3 18h.01"/></svg>
            </button>
            <button class="icon-button" type="button" data-command="insertOrderedList" title="编号列表">
              <svg viewBox="0 0 24 24"><path d="M10 6h11M10 12h11M10 18h11"/><path d="M4 6h1v4M4 10h2M4 14h2l-2 4h2"/></svg>
            </button>
            <button class="icon-button" type="button" data-command="outdent" title="减少缩进">
              <svg viewBox="0 0 24 24"><path d="M11 6h10M11 12h10M11 18h10"/><path d="m7 8-4 4 4 4"/></svg>
            </button>
            <button class="icon-button" type="button" data-command="indent" title="增加缩进">
              <svg viewBox="0 0 24 24"><path d="M11 6h10M11 12h10M11 18h10"/><path d="m3 8 4 4-4 4"/></svg>
            </button>
          </div>
          <div class="toolbar-group">
            <button class="icon-button" type="button" data-command="justifyLeft" title="左对齐">
              <svg viewBox="0 0 24 24"><path d="M3 6h18M3 12h12M3 18h16"/></svg>
            </button>
            <button class="icon-button" type="button" data-command="justifyCenter" title="居中">
              <svg viewBox="0 0 24 24"><path d="M3 6h18M7 12h10M5 18h14"/></svg>
            </button>
            <button class="icon-button" type="button" data-command="justifyRight" title="右对齐">
              <svg viewBox="0 0 24 24"><path d="M3 6h18M9 12h12M5 18h16"/></svg>
            </button>
          </div>
          <div class="toolbar-group">
            <input class="color-input" id="foreColor" type="color" value="#1d2733" title="文字颜色">
            <input class="color-input" id="backColor" type="color" value="#fff2a8" title="背景颜色">
            <button class="icon-button" type="button" id="linkButton" title="插入链接">
              <svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
            </button>
            <button class="icon-button" type="button" data-command="removeFormat" title="清除格式">
              <svg viewBox="0 0 24 24"><path d="m4 7 7 7"/><path d="m9 5 10 10"/><path d="M6 19h12"/><path d="m14 4-9 9 5 5 9-9z"/></svg>
            </button>
          </div>
          <div class="toolbar-group">
            <button class="icon-button" type="button" data-command="undo" title="撤销">
              <svg viewBox="0 0 24 24"><path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-1"/></svg>
            </button>
            <button class="icon-button" type="button" data-command="redo" title="重做">
              <svg viewBox="0 0 24 24"><path d="m15 14 5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h1"/></svg>
            </button>
          </div>
        </div>

        <div class="editor-wrap">
          <div class="editor" id="editor" contenteditable="true" data-placeholder="输入邮件正文..."></div>
        </div>

        <footer class="composer-footer">
          <div class="send-group">
            <button class="send-button" id="sendButton" type="submit">${original ? "发送回复" : "发送"}</button>
            <button class="secondary-button" id="clearButton" type="button">清空</button>
          </div>
          <div class="status" id="status" role="status">准备就绪</div>
        </footer>
      </form>

      <aside class="side">
        <section class="side-section">
          <h2>发件信息</h2>
          <div class="meta-list">
            <div>
              <span>From</span>
              <strong>${escapeHtml(fromEmail)}</strong>
            </div>
            <div>
              <span>Reply-To</span>
              <input class="reply-input" id="replyToInput" autocomplete="off" placeholder="可选">
            </div>
          </div>
        </section>

        <section class="side-section">
          <h2>附件</h2>
          <input class="file-input" id="fileInput" type="file" multiple>
          <div class="attachments" id="attachments"></div>
        </section>

      </aside>
    </main>

  <script>
    const composeForm = document.getElementById("composeForm");
    const initialRecipients = JSON.parse(composeForm.dataset.recipients);
    const state = {
      to: [...initialRecipients],
      cc: [],
      bcc: [],
      attachments: [],
    };
    let pendingSend;

    const editor = document.getElementById("editor");
    const statusEl = document.getElementById("status");
    const sendButton = document.getElementById("sendButton");
    const subjectInput = document.getElementById("subjectInput");
    const replyToInput = document.getElementById("replyToInput");
    const fileInput = document.getElementById("fileInput");
    const attachmentsEl = document.getElementById("attachments");
    renderRecipients("to");

    document.querySelectorAll("[data-toggle]").forEach((button) => {
      button.addEventListener("click", () => {
        const row = document.getElementById(button.dataset.toggle);
        row.hidden = false;
        const input = row.querySelector("input");
        input.focus();
        button.hidden = true;
      });
    });

    document.querySelectorAll(".recipient-box").forEach((box) => {
      const field = box.dataset.field;
      const input = box.querySelector("input");

      input.addEventListener("keydown", (event) => {
        if (["Enter", ",", ";"].includes(event.key)) {
          event.preventDefault();
          addAddresses(field, input.value);
          input.value = "";
        }

        if (event.key === "Backspace" && !input.value && state[field].length) {
          state[field].pop();
          renderRecipients(field);
        }
      });

      input.addEventListener("paste", (event) => {
        const text = event.clipboardData.getData("text");
        if (/[\\n,;]/.test(text)) {
          event.preventDefault();
          addAddresses(field, text);
          input.value = "";
        }
      });

      input.addEventListener("blur", () => {
        addAddresses(field, input.value);
        input.value = "";
      });
    });

    document.querySelectorAll("[data-command]").forEach((button) => {
      button.addEventListener("click", () => runCommand(button.dataset.command));
    });

    document.getElementById("blockFormat").addEventListener("change", (event) => {
      runCommand("formatBlock", event.target.value);
      event.target.value = "P";
    });

    document.getElementById("foreColor").addEventListener("input", (event) => {
      runCommand("foreColor", event.target.value);
    });

    document.getElementById("backColor").addEventListener("input", (event) => {
      runCommand("hiliteColor", event.target.value);
    });

    document.getElementById("linkButton").addEventListener("click", () => {
      const url = prompt("输入链接地址");
      if (!url) return;
      runCommand("createLink", url);
    });

    document.getElementById("clearButton").addEventListener("click", () => {
      if (!confirm("清空当前邮件内容？")) return;
      pendingSend = undefined;
      state.to = [...initialRecipients];
      state.cc = [];
      state.bcc = [];
      state.attachments = [];
      ["to", "cc", "bcc"].forEach(renderRecipients);
      attachmentsEl.innerHTML = "";
      subjectInput.value = subjectInput.defaultValue;
      replyToInput.value = "";
      editor.innerHTML = "";
      fileInput.value = "";
      setStatus("已清空");
    });

    fileInput.addEventListener("change", async () => {
      const selected = Array.from(fileInput.files || []);
      const existingBytes = state.attachments.reduce((sum, file) => sum + file.size, 0);
      const selectedBytes = selected.reduce((sum, file) => sum + file.size, 0);
      if (existingBytes + selectedBytes > ${MAX_ATTACHMENT_BYTES}) {
        setStatus("附件总大小不能超过 10 MB", "error");
        fileInput.value = "";
        return;
      }

      for (const file of selected) {
        const content = await readFileAsBase64(file);
        state.attachments.push({
          filename: file.name,
          content,
          contentType: file.type || "application/octet-stream",
          size: file.size,
        });
      }
      fileInput.value = "";
      renderAttachments();
    });

    composeForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (sendButton.disabled) return;
      flushAddressInputs();

      const payload = {
        to: state.to,
        cc: state.cc,
        bcc: state.bcc,
        replyTo: replyToInput.value.trim(),
        subject: subjectInput.value.trim(),
        html: normalizeHtml(editor.innerHTML),
        text: editor.innerText.trim(),
        attachments: state.attachments,
        replyId: composeForm.dataset.replyId || undefined,
      };

      if (!payload.to.length) return setStatus("请至少填写一个收件人", "error");
      if (!payload.subject) return setStatus("请填写主题", "error");
      if (!payload.text && !payload.html) return setStatus("请填写正文", "error");

      sendButton.disabled = true;
      setStatus("正在发送...");

      const body = JSON.stringify(payload);
      if (!pendingSend || pendingSend.body !== body) {
        pendingSend = { body, key: crypto.randomUUID() };
      }
      try {
        const response = await fetch("/api/send", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": pendingSend.key,
          },
          body,
        });
        if (response.redirected) throw new Error("登录已过期，请重新登录后重试。");
        const data = await response.json();
        if (!response.ok || !data.success) {
          throw new Error(readableError(data));
        }
        pendingSend = undefined;
        window.location.replace(data.archived ? "/sent?sent=1" : "/sent?sent=unarchived");
      } catch (error) {
        setStatus(error.message || "发送失败", "error");
        sendButton.disabled = false;
      }
    });

    function runCommand(command, value = null) {
      editor.focus();
      document.execCommand(command, false, value);
    }

    function addAddresses(field, raw) {
      const items = String(raw || "")
        .split(/[\\n,;]/)
        .map((item) => item.trim())
        .filter(Boolean);
      for (const item of items) {
        if (!state[field].includes(item)) state[field].push(item);
      }
      renderRecipients(field);
    }

    function renderRecipients(field) {
      const box = document.querySelector('[data-field="' + field + '"]');
      const input = box.querySelector("input");
      box.querySelectorAll(".chip").forEach((chip) => chip.remove());
      for (const email of state[field]) {
        const chip = document.createElement("span");
        chip.className = "chip";
        chip.dataset.invalid = String(!isValidEmail(email));

        const text = document.createElement("span");
        text.textContent = email;

        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "×";
        remove.title = "移除";
        remove.addEventListener("click", () => {
          state[field] = state[field].filter((item) => item !== email);
          renderRecipients(field);
        });

        chip.append(text, remove);
        box.insertBefore(chip, input);
      }
    }

    function flushAddressInputs() {
      document.querySelectorAll(".recipient-box").forEach((box) => {
        const input = box.querySelector("input");
        addAddresses(box.dataset.field, input.value);
        input.value = "";
      });
    }

    function renderAttachments() {
      attachmentsEl.innerHTML = "";
      state.attachments.forEach((file, index) => {
        const row = document.createElement("div");
        row.className = "attachment";

        const name = document.createElement("span");
        name.textContent = file.filename + " · " + formatBytes(file.size);

        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "移除";
        remove.addEventListener("click", () => {
          state.attachments.splice(index, 1);
          renderAttachments();
        });

        row.append(name, remove);
        attachmentsEl.append(row);
      });
    }

    function readFileAsBase64(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
    }

    function normalizeHtml(html) {
      const cleaned = String(html || "").trim();
      if (!cleaned || cleaned === "<br>") return "";
      return '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#1d2733">' + cleaned + "</div>";
    }

    function isValidEmail(email) {
      return /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email);
    }

    function setStatus(message, type = "") {
      statusEl.textContent = message;
      statusEl.className = "status" + (type ? " " + type : "");
    }

    function readableError(data) {
      if (typeof data.error === "string") return data.error;
      if (data.error && data.error.message) return data.error.message;
      return JSON.stringify(data.error || data);
    }

    function formatBytes(bytes) {
      if (bytes < 1024) return bytes + " B";
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
      return (bytes / 1024 / 1024).toFixed(1) + " MB";
    }
  </script>
`);
}
