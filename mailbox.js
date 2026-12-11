import PostalMime, { addressParser, decodeWords } from "postal-mime";
import { isValidEmail, stripHtml } from "./message-text.js";

const BODY_LIMIT = 160_000;
const MIME_LIMIT = 5 * 1024 * 1024;
const PAGE_SIZE = 25;

export function mailboxOwner(env) {
  return String(env.INBOX_OWNER || env.INBOX_FORWARD_TO || "").trim().toLowerCase();
}

export function inboxConfigured(env) {
  return Boolean(env.MAIL_DB && env.INBOX_ADDRESS && env.INBOX_FORWARD_TO);
}

export async function archiveSent(db, owner, from, message, resendId) {
  await archiveMessage(db, {
    id: "sent-" + resendId,
    folder: "sent",
    owner,
    from,
    to: message.to,
    cc: message.cc,
    bcc: message.bcc,
    subject: message.subject,
    body: message.text,
    attachmentNames: message.attachments?.map((file) => file.filename),
  });
}

export async function receiveMail(message, env, ctx) {
  if (!env.INBOX_ADDRESS || !env.INBOX_FORWARD_TO) {
    throw new Error("Inbox forwarding is not configured");
  }

  const [user, domain] = message.to.toLowerCase().split("@");
  const alias = user.split("+", 1)[0] + "@" + domain;
  if (alias !== env.INBOX_ADDRESS.trim().toLowerCase()) {
    message.setReject("Address not configured for this mailbox.");
    return;
  }

  if (env.MAIL_DB) {
    ctx.waitUntil(archiveIncoming(env.MAIL_DB, mailboxOwner(env), message).catch(() => {
      console.error("Inbound email archive write failed");
    }));
  }
  await message.forward(env.INBOX_FORWARD_TO.trim());
}

async function archiveIncoming(db, owner, message) {
  let subject = decodeWords(message.headers.get("subject") || "");
  let body = "";
  let attachmentNames = [];
  let note = "这封邮件的正文和附件可在转发邮箱查看。";
  if (message.rawSize <= MIME_LIMIT) {
    try {
      const parsed = await PostalMime.parse(message.raw, { maxNestingDepth: 30 });
      subject = parsed.subject || subject;
      body = parsed.text?.trim() || stripHtml(parsed.html || "");
      attachmentNames = parsed.attachments.map((file) => file.filename).filter(Boolean);
      note = "";
    } catch {
      // Archive the headers even when MIME parsing fails. Forwarding runs independently.
    }
  }

  const rawMessageId = message.headers.get("message-id")?.trim();
  const digest = rawMessageId && await crypto.subtle.digest("SHA-256", new TextEncoder().encode(
    JSON.stringify([rawMessageId, message.from, message.to]),
  ));
  const id = digest
    ? Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
    : crypto.randomUUID();
  await archiveMessage(db, {
    id: "inbox-" + id,
    folder: "inbox",
    owner,
    from: message.from,
    to: [message.to],
    subject,
    body,
    attachmentNames,
    note,
    replyAddresses: replyAddresses(message.headers),
    messageId: messageIds(rawMessageId)[0],
    threadReferences: messageIds(message.headers.get("references") || message.headers.get("in-reply-to"))
      .slice(-10).join(" "),
  });
}

function replyAddresses(headers) {
  const replyTo = parsedAddresses(headers.get("reply-to"));
  return replyTo.length ? replyTo : parsedAddresses(headers.get("from"));
}

function parsedAddresses(header) {
  if (!header) return [];
  const addresses = addressParser(header, { flatten: true }).map(({ address }) => address).filter(isValidEmail);
  return [...new Set(addresses)].slice(0, 50);
}

function messageIds(header = "") {
  return ((header || "").match(/<[^\s<>@]{1,150}@[^\s<>@]{1,150}>/g) || [])
    .filter((id) => /^[\x21-\x7e]+$/.test(id));
}

export function replyRecipients(message) {
  const saved = JSON.parse(message.reply_addresses);
  return saved.length ? saved : [message.sender].filter(isValidEmail);
}

export function replyThreadHeaders(message) {
  const parent = message.message_id;
  if (!parent) return undefined;
  const references = message.thread_references.split(" ").filter((id) => id && id !== parent);
  return { "In-Reply-To": parent, References: [...references, parent].join(" ") };
}

async function archiveMessage(db, message) {
  const body = message.body || "";
  const names = (message.attachmentNames || []).slice(0, 100).map((name) => name.slice(0, 500));
  const note = body.length > BODY_LIMIT ? "正文较长，网页仅显示开头。" : message.note || "";
  await db.prepare(
    "INSERT INTO mail_messages (id, folder, owner, sender, recipients, cc, bcc, subject, body, attachment_names, archived_at, note," +
    " reply_addresses, message_id, thread_references)" +
    " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
  ).bind(
    message.id, message.folder, message.owner, message.from,
    JSON.stringify(message.to), JSON.stringify(message.cc || []), JSON.stringify(message.bcc || []),
    message.subject.slice(0, 1000), body.slice(0, BODY_LIMIT), JSON.stringify(names),
    new Date().toISOString(), note,
    JSON.stringify(message.replyAddresses || []), message.messageId || "", message.threadReferences || "",
  ).run();
}

export function readMessage(db, owner, folder, id) {
  return db.prepare("SELECT * FROM mail_messages WHERE folder = ? AND owner = ? AND id = ?")
    .bind(folder, owner, id).first();
}

export async function readMailbox(db, owner, folder, params) {
  const messageId = params.get("message");
  if (messageId) {
    return { selected: await readMessage(db, owner, folder, messageId) };
  }

  const before = Number(params.get("before"));
  const query = db.prepare(
    "SELECT position, id, sender, recipients, subject, archived_at," +
    " substr(body, 1, 160) AS preview, json_array_length(attachment_names) AS attachments" +
    " FROM mail_messages WHERE folder = ? AND owner = ? AND position < ? ORDER BY position DESC LIMIT ?",
  ).bind(folder, owner, Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER, PAGE_SIZE + 1);
  const { results } = await query.all();
  const items = results.slice(0, PAGE_SIZE);
  return { items, next: results.length > PAGE_SIZE ? items.at(-1).position : null, before };
}
