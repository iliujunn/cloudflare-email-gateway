import { escapeHtml } from "./message-text.js";

const mailDate = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "short",
});

export function mailboxContent(folder, data, notice = "", sent = "") {
  const heading = folder === "sent" ? "已发送" : "收件箱";
  const success = folder === "sent" && sent === "1"
    ? '<p class="mail-alert" role="status">邮件已提交发送。</p>'
    : "";
  const archiveError = folder === "sent" && sent === "unarchived"
    ? '<p class="mail-alert mail-alert-warning" role="status">邮件已提交发送，网页存档暂时未能写入。</p>'
    : "";
  const inner = notice ? `<p class="empty-mail">${escapeHtml(notice)}</p>` : renderFolder(folder, data);
  return `<main class="mail-workspace">
    <section class="mail-card" aria-labelledby="folder-heading">
      <header class="mail-heading">
        <h1 id="folder-heading">${heading}</h1>
        ${folder === "inbox" && !notice ? '<a class="mail-link" href="/inbox">刷新</a>' : ""}
      </header>
      ${success}${archiveError}${inner}
    </section>
  </main>`;
}

function renderFolder(folder, data) {
  const path = "/" + folder;
  if (data.selected === null) {
    return `<p class="empty-mail">找不到这封邮件。<a class="mail-link" href="${path}">返回列表</a></p>`;
  }
  if (data.selected) {
    return renderMessage(path, data.selected);
  }
  if (!data.items.length) {
    return `<p class="empty-mail">${folder === "sent" ? "还没有已发送的邮件。" : "还没有收到邮件。"}
      ${data.before ? `<a class="mail-link" href="${path}">返回最新邮件</a>` : ""}</p>`;
  }

  const rows = data.items.map((item) => {
    const contact = folder === "sent" ? JSON.parse(item.recipients).join("、") : item.sender;
    const attachment = item.attachments ? `<span class="mail-badge">附件 ${item.attachments}</span>` : "";
    return `<li><a class="mail-row" href="${path}?message=${encodeURIComponent(item.id)}">
      <span class="mail-row-text">
        <span class="mail-contact">${escapeHtml(contact)}</span>
        <strong>${escapeHtml(item.subject || "（无主题）")}</strong>
        ${item.preview ? `<span class="mail-preview">${escapeHtml(item.preview)}</span>` : ""}
      </span>
      <span class="mail-row-meta"><time datetime="${escapeHtml(item.archived_at)}">${formatDate(item)}</time>${attachment}</span>
    </a></li>`;
  }).join("");
  return `<ul class="mail-list">${rows}</ul>
    <nav class="mail-pagination" aria-label="邮件列表分页">
      ${data.before ? `<a class="mail-link" href="${path}">最新邮件</a>` : ""}
      ${data.next ? `<a class="mail-link" href="${path}?before=${data.next}">更早的邮件</a>` : ""}
    </nav>`;
}

function renderMessage(path, message) {
  const cc = JSON.parse(message.cc);
  const bcc = JSON.parse(message.bcc);
  const attachments = JSON.parse(message.attachment_names);
  return `<article class="mail-detail">
    <div class="mail-actions">
      <a class="mail-link" href="${path}">返回列表</a>
      ${path === "/inbox" ? `<a class="mail-reply" href="/?reply=${encodeURIComponent(message.id)}">回复</a>` : ""}
    </div>
    <h2>${escapeHtml(message.subject || "（无主题）")}</h2>
    <dl class="mail-metadata">
      <dt>发件人</dt><dd>${escapeHtml(message.sender)}</dd>
      <dt>收件人</dt><dd>${escapeHtml(JSON.parse(message.recipients).join("、"))}</dd>
      ${cc.length ? `<dt>抄送</dt><dd>${escapeHtml(cc.join("、"))}</dd>` : ""}
      ${bcc.length ? `<dt>密送</dt><dd>${escapeHtml(bcc.join("、"))}</dd>` : ""}
      <dt>时间</dt><dd><time datetime="${escapeHtml(message.archived_at)}">${formatDate(message)}</time></dd>
      ${attachments.length ? `<dt>附件</dt><dd>${escapeHtml(attachments.join("、"))}${path === "/inbox" ? "（原文件见转发邮箱）" : ""}</dd>` : ""}
    </dl>
    ${message.note ? `<p class="mail-note">${escapeHtml(message.note)}</p>` : ""}
    ${message.body ? `<div class="mail-body">${escapeHtml(message.body)}</div>` : ""}
  </article>`;
}

function formatDate(message) {
  return escapeHtml(mailDate.format(new Date(message.archived_at)));
}
