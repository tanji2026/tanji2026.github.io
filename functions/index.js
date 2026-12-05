'use strict';

/**
 * TanJi 碳吉 Firebase Cloud Functions（濃縮整合版）
 *
 * 整合原四支後端模組：
 *  1. 文章社群分享預覽（render-note）：OG / Twitter Meta Tags 與伺服器端 HTML 安全清理
 *  2. 電子報資料模型（newsletter-model）：Asia/Taipei 週別邊界計算、安全驗證、深紫信件模板
 *  3. 電子報核心服務（newsletter-service）：自動週報預覽、核准雜湊鎖定、租約分批寄送與防重寄機制
 *  4. HTTP 與排程入口（index）：shareNote、subscribeNewsletter、unsubscribe、sendNewsletter、
 *     newsletterAdmin、weeklyNewsletter、retryNewsletter
 *
 * 執行環境：Node.js 22（沿用原本 functions/package.json 相依套件，無須新增套件）
 */

require('dotenv').config();
const { createHash, randomUUID, randomBytes, timingSafeEqual } = require('node:crypto');
const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const nodemailer = require('nodemailer');
const { JSDOM } = require('jsdom');
const createDOMPurify = require('dompurify');

if (!getApps().length) {
  initializeApp();
}

const domPurify = createDOMPurify(new JSDOM('').window);

/* =========================================================
   1. 共用常數與基礎安全工具（原 newsletter-model.js）
   ========================================================= */
const SITE_URL = 'https://tanji.tw/';
const ADMIN = 'tanji2026@gmail.com';
const FROM = '"TanJi 碳吉" <tanji2026@gmail.com>';
const MAX_ITEMS = 30;
const MAX_AUDIENCE = 2000;
const BATCH_SIZE = 20;
const LEASE_MS = 10 * 60 * 1000;
const RETRY_MS = 30 * 60 * 1000;
const MAX_ATTEMPTS = 5;

const hash = value => createHash('sha256').update(String(value)).digest('hex');
const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

function fail(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function validId(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(value)) {
    fail('資料 ID 格式不正確。');
  }
  return value;
}

function emailAddress(value) {
  const email = String(value || '').trim().toLowerCase();
  return email.length <= 200 && /^[^@\s<>"&]+@[^@\s<>"&]+\.[^@\s<>"&]+$/.test(email) ? email : '';
}

function isAdmin(token) {
  return token?.email === ADMIN
    && token.email_verified === true
    && token.firebase?.sign_in_provider === 'google.com';
}

function text(value, max, label) {
  if (typeof value !== 'string' || value.length > max) {
    fail(label + '格式或長度不正確。');
  }
  return value.trim();
}

function httpsUrl(v) {
  try {
    const u = new URL(String(v || '').trim());
    return u.protocol === 'https:' ? u.href : '';
  } catch {
    return '';
  }
}

function assetUrl(v) {
  if (/^\.\/(assets|images)\/[a-zA-Z0-9_./-]+$/.test(v || '') && !v.includes('..')) {
    return new URL(v, SITE_URL).href;
  }
  return httpsUrl(v);
}

/**
 * 台灣無日光節約時間，統一採用 UTC+8 算術確保不受伺服器時區影響。
 */
function nextMonday(now) {
  const local = new Date(Number(now) + 8 * 3600000);
  const day = local.getUTCDay();
  let delta = (8 - day) % 7;
  if (delta === 0 && local.getUTCHours() >= 8) delta = 7;
  const at = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + delta, 0);
  return {
    id: 'week-' + new Date(at + 8 * 3600000).toISOString().slice(0, 10),
    scheduledAtMs: at
  };
}

function period(id) {
  validId(id);
  if (!/^week-\d{4}-\d{2}-\d{2}$/.test(id)) fail('週別格式不正確。');
  const end = Date.parse(id.slice(5) + 'T00:00:00+08:00');
  const localEnd = new Date(end + 8 * 3600000);
  if (!Number.isFinite(end) || localEnd.getUTCDay() !== 1 || localEnd.toISOString().slice(0, 10) !== id.slice(5)) {
    fail('週別必須是星期一。');
  }
  return {
    id,
    startAtMs: end - 7 * 86400000,
    endAtMs: end,
    scheduledAtMs: end + 8 * 3600000
  };
}

function currentPeriods(now) {
  const local = new Date(Number(now) + 8 * 3600000);
  const monday = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - ((local.getUTCDay() + 6) % 7));
  return [
    period('week-' + new Date(monday).toISOString().slice(0, 10)),
    period('week-' + new Date(monday + 7 * 86400000).toISOString().slice(0, 10))
  ];
}

function publishedMillis(value) {
  if (value?.toMillis) return value.toMillis();
  if (typeof value !== 'string') return NaN;
  let s = value;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += 'T00:00:00+08:00';
  else if (!/(Z|[+-]\d{2}:\d{2})$/.test(s)) s += '+08:00';
  return Date.parse(s);
}

function sourceItem(id, note) {
  if (!note || note.status !== 'published') {
    fail('電子報只能收錄已正式發布的文章。', 409);
  }
  const item = {
    noteId: validId(id),
    title: String(note.titleZh || note.titleEn || '').trim(),
    summary: String(
      note.summaryZh
      || note.summaryEn
      || String(note.bodyZh || note.bodyEn || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 200)
    ).trim(),
    url: 'https://tanji.tw/#/notes/' + encodeURIComponent(id),
    cover: /^https:\/\//i.test(note.cover || '') ? String(note.cover) : '',
    revision: Number(note.revision) || 0
  };
  if (!item.title) fail('已發布文章缺少標題。', 409);
  return { ...item, sourceHash: hash(JSON.stringify(item)) };
}

function digestInput(input) {
  if (!Array.isArray(input?.items) || !input.items.length || input.items.length > MAX_ITEMS) {
    fail('請選擇 1–30 篇已發布筆記。');
  }
  const ids = new Set();
  const items = input.items.map(item => {
    const noteId = validId(item.noteId);
    if (ids.has(noteId)) fail('同一期不能重複收錄文章。');
    ids.add(noteId);
    return {
      noteId,
      title: text(item.title, 200, '文章標題'),
      summary: text(item.summary, 1000, '文章摘要')
    };
  });
  if (items.some(item => !item.title)) fail('請填寫文章標題。');
  const subject = text(input.subject, 160, '信件主旨');
  if (!subject || /[\r\n]/.test(subject)) fail('請填寫單行信件主旨。');
  return { subject, intro: text(input.intro, 4000, '本期前言'), items };
}

/**
 * 深紫系 Email Table 模板（避免郵件客戶端移除樣式導致文字變淡）
 */
function renderDigest(snapshot, { number = null, unsubscribeUrl = '', test = false } = {}) {
  const label = number ? '第 ' + number + ' 期' : '期號於正式發行時編定';
  const subject = (test ? '【測試信】' : '') + '【碳吉筆記' + (number ? ' 第 ' + number + ' 期' : '') + '】' + snapshot.subject;
  const itemsHtml = snapshot.items.map(item => `
    <tr>
      <td bgcolor="#181622" style="background-color:#181622;padding:28px 24px 12px;font-family:Arial,sans-serif;color:#f3f0fa;">
        ${item.cover ? `<img src="${escapeHTML(item.cover)}" alt="" width="552" style="display:block;width:100%;max-width:552px;height:auto;border-radius:10px;margin-bottom:20px;">` : ''}
        <h2 style="color:#ffffff;font-size:22px;line-height:1.5;margin:0 0 16px;font-weight:700;">${escapeHTML(item.title)}</h2>
        <p style="color:#e6e0f0;font-size:16px;line-height:1.85;margin:0 0 24px;white-space:pre-wrap;">${escapeHTML(item.summary)}</p>
        <table role="presentation" cellspacing="0" cellpadding="0" border="0">
          <tr>
            <td bgcolor="#c6b6ff" style="background-color:#c6b6ff;border-radius:6px;">
              <a href="${escapeHTML(item.url)}" style="display:inline-block;padding:12px 28px;color:#181622;font-size:15px;font-weight:700;text-decoration:none;">閱讀完整內容 ↗</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>`).join('');

  const optOut = unsubscribeUrl
    ? `<a style="color:#c6b6ff;text-decoration:underline;" href="${escapeHTML(unsubscribeUrl)}">取消訂閱</a>`
    : '這是預覽／測試，不會變更訂閱狀態';

  const html = `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta name="supported-color-schemes" content="dark">
</head>
<body bgcolor="#0d0b12" style="margin:0;padding:24px 12px;background-color:#0d0b12;color:#f3f0fa;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#0d0b12">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" bgcolor="#181622" style="width:100%;max-width:600px;background-color:#181622;border-radius:12px;">
          <tr>
            <td bgcolor="#181622" style="padding:32px 24px 4px;background-color:#181622;font-family:Arial,sans-serif;color:#f3f0fa;">
              ${test ? '<p style="color:#ffdfba;font-size:14px;margin:0 0 12px;">管理員測試信，未對訂閱者寄送。</p>' : ''}
              <p style="color:#c6b6ff;font-size:13px;letter-spacing:1px;margin:0 0 12px;">TANJI NOTES · 碳吉筆記${number ? ' · 第 ' + number + ' 期' : ''}</p>
              <h1 style="color:#ffffff;font-size:26px;line-height:1.5;margin:0;font-weight:700;">${escapeHTML(snapshot.subject)}</h1>
              ${snapshot.intro ? `<p style="color:#e6e0f0;font-size:16px;line-height:1.85;margin:14px 0 0;">${escapeHTML(snapshot.intro)}</p>` : ''}
            </td>
          </tr>
          ${itemsHtml}
          <tr>
            <td bgcolor="#181622" style="padding:28px 24px 32px;background-color:#181622;">
              <hr style="border:0;border-top:1px solid #4a4060;margin:0 0 20px;">
              <p style="font-family:Arial,sans-serif;color:#c9c0d9;font-size:13px;line-height:1.85;margin:0;">
                您因在 tanji.tw 訂閱碳吉筆記而收到此信。<br>
                ${optOut}<br>
                © TanJi 碳吉 · <a href="https://tanji.tw" style="color:#c6b6ff;text-decoration:none;">tanji.tw</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const plain = [
    '碳吉筆記 · ' + label,
    snapshot.subject,
    snapshot.intro,
    ...snapshot.items.map(item => item.title + '\n' + item.summary + '\n' + item.url),
    unsubscribeUrl ? '取消訂閱：' + unsubscribeUrl : '測試／預覽不提供退訂操作'
  ].filter(Boolean).join('\n\n');

  return { subject, html, text: plain };
}

/**
 * 歡迎信模板（已對齊自動週報機制，並支援中英文雙語與 Email Table 深紫配色）
 */
function renderWelcomeEmail(cleanEmail, unsubsLink, lang = 'zh') {
  const isEn = lang === 'en';
  const subject = isEn ? 'Welcome to TanJi Notes!' : '歡迎訂閱「碳吉筆記」！';
  const html = `<!doctype html>
<html lang="${isEn ? 'en' : 'zh-Hant'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta name="supported-color-schemes" content="dark">
</head>
<body bgcolor="#0d0b12" style="margin:0;padding:24px 12px;background-color:#0d0b12;color:#f3f0fa;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#0d0b12">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" bgcolor="#181622" style="width:100%;max-width:600px;background-color:#181622;border-radius:12px;">
          <tr>
            <td bgcolor="#181622" style="padding:32px 24px;background-color:#181622;font-family:Arial,sans-serif;color:#f3f0fa;line-height:1.85;">
              <p style="color:#c6b6ff;font-size:13px;letter-spacing:1px;margin:0 0 12px;">TANJI NOTES · 碳吉筆記</p>
              <h1 style="color:#ffffff;font-size:24px;line-height:1.45;margin:0 0 18px;font-weight:700;">
                ${isEn ? 'Exploring sustainability solutions — TanJi' : '探索永續解方的新創團隊 ── 碳吉'}
              </h1>
              <p style="color:#e6e0f0;font-size:16px;margin:0 0 14px;">
                ${isEn ? 'Thank you for subscribing to TanJi Notes.' : '哈囉！感謝您訂閱碳吉筆記。'}
              </p>
              <p style="color:#e6e0f0;font-size:16px;margin:0 0 24px;">
                ${isEn
                  ? 'Each week, newly published sustainability research and reflection notes are automatically compiled and reviewed before Monday morning delivery (Asia/Taipei). When there are no new notes, that week is paused.'
                  : '我們會自動彙整當週公開的永續研究與思考筆記，經團隊預覽確認後於週一上午寄送（臺北時間）；當週若沒有新文章則暫停一期。'}
              </p>
              <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:0 auto 26px;">
                <tr>
                  <td bgcolor="#c6b6ff" style="background-color:#c6b6ff;border-radius:6px;">
                    <a href="https://tanji.tw/#/notes" style="display:inline-block;padding:12px 28px;color:#181622;font-size:15px;font-weight:700;text-decoration:none;">
                      ${isEn ? 'Explore TanJi Notes ↗' : '瀏覽最新碳吉筆記 ↗'}
                    </a>
                  </td>
                </tr>
              </table>
              <hr style="border:0;border-top:1px solid #4a4060;margin:0 0 20px;">
              <p style="color:#c9c0d9;font-size:13px;line-height:1.85;margin:0;">
                ${isEn ? 'This email was sent automatically to ' : '這封信是由系統自動發送至 '}${escapeHTML(cleanEmail)}。<br>
                ${isEn ? 'You may ' : '若您不想再收到電子報，可隨時點此 '}<a href="${escapeHTML(unsubsLink)}" style="color:#c6b6ff;text-decoration:underline;">${isEn ? 'unsubscribe anytime' : '取消訂閱'}</a>。<br>
                © TanJi 碳吉 · <a href="https://tanji.tw" style="color:#c6b6ff;text-decoration:none;">tanji.tw</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
  return { subject, html };
}

/**
 * 僅在確定郵件服務未接受時才允許自動重試；SMTP DATA 後的逾時可能已寄達，絕不盲目重寄。
 */
function definitelyNotAccepted(error) {
  return ['EAUTH', 'EENVELOPE', 'EDNS', 'ECONNECTION'].includes(error?.code)
    || (Number(error?.responseCode) >= 400 && Number(error?.responseCode) < 600)
    || (error?.code === 'ETIMEDOUT' && ['CONN', 'EHLO', 'HELO', 'AUTH'].includes(error?.command));
}

const model = {
  ADMIN, FROM, MAX_ITEMS, MAX_AUDIENCE, BATCH_SIZE, LEASE_MS, RETRY_MS, MAX_ATTEMPTS,
  hash, escapeHTML, fail, validId, period, currentPeriods, publishedMillis,
  emailAddress, isAdmin, nextMonday, sourceItem, digestInput, renderDigest,
  renderWelcomeEmail, definitelyNotAccepted
};

/* =========================================================
   2. 社群分享預覽 HTML 渲染器（原 render-note.js）
   ========================================================= */
function cleanBody(html) {
  return domPurify.sanitize(String(html || ''), {
    ALLOWED_TAGS: [
      'p', 'br', 'div', 'span', 'h2', 'h3', 'h4', 'strong', 'b', 'em', 'i', 'u', 's',
      'blockquote', 'ul', 'ol', 'li', 'a', 'hr', 'pre', 'code',
      'table', 'thead', 'tbody', 'tr', 'th', 'td',
      'figure', 'figcaption', 'img', 'video', 'source', 'iframe'
    ],
    ALLOWED_ATTR: [
      'href', 'src', 'alt', 'title', 'width', 'height', 'colspan', 'rowspan', 'scope',
      'controls', 'preload', 'playsinline', 'poster', 'type', 'allowfullscreen'
    ],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    FORBID_ATTR: ['style', 'srcdoc'],
    ALLOWED_URI_REGEXP: /^(https:\/\/|\.\/(assets|images)\/)/i
  });
}

function renderNote(n, url, lang = 'zh') {
  const field = k => n[k + (lang === 'en' ? 'En' : 'Zh')] || n[k + 'Zh'] || n[k + 'En'] || '';
  const title = field('title');
  const summary = field('summary');
  const cover = assetUrl(n.cover);
  const imageMeta = cover
    ? `<meta property="og:image" content="${escapeHTML(cover)}"><meta name="twitter:image" content="${escapeHTML(cover)}">`
    : '';
  const canonical = httpsUrl(url);
  const original = SITE_URL + '#/notes/' + encodeURIComponent(n.id);
  const body = cleanBody(field('body'));

  // 僅保留隱私強化版 YouTube 嵌入播放器，並鎖定安全屬性
  const box = new JSDOM('<body>' + body + '</body>');
  const doc = box.window.document;
  doc.querySelectorAll('[src],[href],[poster]').forEach(el => {
    for (const attr of ['src', 'href', 'poster']) {
      if (el.hasAttribute(attr)) {
        const resolved = assetUrl(el.getAttribute(attr));
        if (resolved) el.setAttribute(attr, resolved);
        else el.removeAttribute(attr);
      }
    }
  });
  doc.querySelectorAll('iframe').forEach(el => {
    const src = httpsUrl(el.getAttribute('src'));
    if (!/^https:\/\/www\.youtube-nocookie\.com\/embed\/[a-zA-Z0-9_-]{11}$/.test(src)) {
      el.remove();
      return;
    }
    el.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
    el.setAttribute('title', 'YouTube');
    el.setAttribute('allowfullscreen', '');
  });
  doc.querySelectorAll('video').forEach(el => {
    el.setAttribute('controls', '');
    el.setAttribute('playsinline', '');
    el.setAttribute('preload', 'metadata');
  });
  doc.querySelectorAll('a').forEach(el => {
    el.setAttribute('rel', 'noopener noreferrer');
    el.setAttribute('target', '_blank');
  });
  const clean = doc.body.innerHTML;
  box.window.close();

  const source = n.format === 'news' && httpsUrl(n.sourceUrl)
    ? `<aside><small>${lang === 'en' ? 'News source' : '新聞來源'}</small><h2>${escapeHTML(n.sourceTitle)}</h2><p>${escapeHTML(n.sourceName)} · ${escapeHTML(n.sourceDate)}</p><a href="${escapeHTML(httpsUrl(n.sourceUrl))}" rel="noopener noreferrer">${lang === 'en' ? 'Read original↗' : '閱讀原文↗'}</a></aside>`
    : '';

  return `<!doctype html>
<html lang="${lang === 'en' ? 'en' : 'zh-Hant'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHTML(title)}｜TanJi 碳吉</title>
  <meta name="description" content="${escapeHTML(summary)}">
  <meta property="og:type" content="article">
  <meta property="og:site_name" content="TanJi 碳吉">
  <meta property="og:title" content="${escapeHTML(title)}">
  <meta property="og:description" content="${escapeHTML(summary)}">
  <meta property="og:url" content="${escapeHTML(canonical)}">
  ${imageMeta}
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHTML(title)}">
  <meta name="twitter:description" content="${escapeHTML(summary)}">
  <link rel="canonical" href="${escapeHTML(canonical)}">
  <style>
    html{color-scheme:dark}*{box-sizing:border-box}
    body{margin:0;background:#101015;color:#f6f4fa;font:18px/2 system-ui,sans-serif}
    header,main,footer{max-width:850px;margin:auto;padding:28px 24px}
    header{border-bottom:1px solid #ffffff20;display:flex;justify-content:space-between;gap:20px}
    header a{font-weight:650}a{color:#c6b6ff;overflow-wrap:anywhere}
    h1{font-size:clamp(28px,4vw,42px);line-height:1.5;margin:26px 0}
    h2{font-size:26px;margin:28px 0 14px}h3{font-size:22px}p{margin:0 0 20px}
    .meta,footer{font-size:14px;color:#b5b0c4}.summary{font-size:20px;color:#c9bfda}
    .body{overflow-wrap:anywhere}
    img,video{max-width:100%;height:auto;max-height:650px;display:block;margin:auto}
    iframe{width:100%;aspect-ratio:16/9;border:0}figure{margin:28px 0}
    figcaption{font-size:14px;text-align:center;color:#b5b0c4}figure>a{font-size:14px}
    table{display:block;max-width:100%;overflow:auto;border-collapse:collapse;margin:24px 0}
    td,th{border:1px solid #ffffff40;padding:12px;min-width:120px}
    blockquote,aside{border-left:3px solid #b5a0ff;background:#b5a0ff10;padding:20px;margin:24px 0}
    pre{overflow:auto}footer{border-top:1px solid #ffffff20}
  </style>
</head>
<body>
  <header>
    <a href="${SITE_URL}">TanJi 碳吉</a>
    <a href="${original}">${lang === 'en' ? 'Open on website↗' : '在官網閱讀↗'}</a>
  </header>
  <main>
    <p class="meta">${lang === 'en' ? 'TanJi Notes' : '碳吉筆記'}</p>
    <h1>${escapeHTML(title)}</h1>
    <p class="meta">${escapeHTML(n.author || 'Coco')} · ${escapeHTML(String(n.publishedAt || '').slice(0, 10))}</p>
    <p class="summary">${escapeHTML(summary)}</p>
    ${cover ? `<figure><img src="${escapeHTML(cover)}" alt="${escapeHTML(n.coverAlt || '')}"></figure>` : ''}
    ${source}
    <div class="body">${clean}</div>
  </main>
  <footer>
    © ${new Date().getFullYear()} TanJi 碳吉. ${lang === 'en'
      ? 'All rights reserved. Copyright in this article and its project materials belongs to the respective rights holders. Except as permitted by law, fair use or an express licence, reproduction, adaptation, distribution or public transmission requires the copyright owner’s prior written consent.'
      : '保留所有權利。本文及所附作品之著作權由各該權利人依法享有；除法令、合理使用或另有授權外，未經著作財產權人事前書面同意，不得擅自重製、改作、散布或公開傳輸。'}
    <p><a href="${original}">${lang === 'en' ? 'View all website features↗' : '返回官網文章↗'}</a></p>
  </footer>
</body>
</html>`;
}

/* =========================================================
   3. 電子報核心服務（原 newsletter-service.js）
   ========================================================= */
function createNewsletterService({ db, sendMail, now = Date.now, projectId = 'tanji-official-1219f' }) {
  const issueRef = id => db.doc('newsletterIssues/' + validId(id));
  const articleRef = id => db.doc('newsletterArticles/' + validId(id));
  const selectionRef = id => db.doc('newsletterSelections/' + validId(id));
  const counterRef = db.doc('newsletterMeta/counter');
  const deliveryRef = (id, email) => db.doc('newsletterIssues/' + validId(id) + '/deliveries/' + hash(email));
  const data = snapshot => (snapshot.exists ? snapshot.data() : null);

  const assertRevision = (issue, expected) => {
    if (!Number.isInteger(expected) || (issue?.revision || 0) !== expected) {
      fail('內容已在其他視窗更新，請重新讀取。', 409);
    }
  };
  const getDocs = async refs => (refs.length ? db.getAll(...refs) : []);
  const txDocs = (tx, refs) => Promise.all(refs.map(ref => tx.get(ref)));

  function publicIssue(issue) {
    if (!issue) return null;
    const { audience, leaseToken, ...safe } = issue;
    return safe;
  }

  async function unsubscribeUrl(email) {
    email = emailAddress(email);
    if (!email) fail('信箱格式不正確。');
    const key = hash(email);
    const ref = db.doc('newsletterOptOut/' + key);
    const token = await db.runTransaction(async tx => {
      const old = data(await tx.get(ref));
      if (old?.token) return old.token;
      const value = randomBytes(32).toString('hex');
      tx.set(ref, { email, token: value });
      return value;
    });
    return 'https://asia-east1-' + projectId + '.cloudfunctions.net/unsubscribe?key=' + key + '&token=' + token;
  }

  async function emailForToken(key, token) {
    if (!/^[a-f0-9]{64}$/.test(key || '') || !/^[a-f0-9]{64}$/.test(token || '')) return '';
    const record = data(await db.doc('newsletterOptOut/' + key).get());
    if (!/^[a-f0-9]{64}$/.test(record?.token || '')) return '';
    return timingSafeEqual(Buffer.from(record.token), Buffer.from(token)) ? record.email : '';
  }

  async function automaticDigest(tx, range, owner) {
    const query = db.collection('notes').where('status', '==', 'published');
    const published = tx ? await tx.get(query) : await query.get();
    const candidates = published.docs.filter(doc => {
      const at = publishedMillis(doc.data().publishedAt);
      return at >= range.startAtMs && at < range.endAtMs;
    });
    const records = tx
      ? await txDocs(tx, candidates.map(doc => articleRef(doc.id)))
      : await getDocs(candidates.map(doc => articleRef(doc.id)));

    const items = candidates
      .filter((doc, i) =>
        !doc.data().newsletterSentAt
        && data(records[i])?.state !== 'sent'
        && (!data(records[i])?.issueId || data(records[i]).issueId === owner)
      )
      .sort((a, b) => publishedMillis(a.data().publishedAt) - publishedMillis(b.data().publishedAt) || a.id.localeCompare(b.id))
      .map(doc => sourceItem(doc.id, doc.data()));

    if (items.length > MAX_ITEMS) {
      fail('本週文章超過 30 篇，請先調整寄送容量；本期尚未寄送。', 409);
    }
    return {
      subject: '本週碳吉筆記',
      intro: '',
      items,
      previewHash: hash(JSON.stringify(items.map(item => item.sourceHash)))
    };
  }

  async function automaticState(input = {}) {
    const ranges = currentPeriods(now());
    let range;
    if (input.issueId) {
      range = period(input.issueId);
      if (!ranges.some(r => r.id === range.id)) fail('請重新讀取本週電子報。', 409);
    } else {
      const previous = data(await issueRef(ranges[0].id).get());
      const prevDigest = await automaticDigest(null, ranges[0], ranges[0].id);
      range = ((previous && !['sent', 'skipped', 'cancelled'].includes(previous.status)) || prevDigest.items.length)
        ? ranges[0]
        : ranges[1];
    }

    const issue = data(await issueRef(range.id).get());
    const digest = await automaticDigest(null, range, range.id);
    const started = !!issue?.audience;
    const approved = issue?.mode === 'automatic-week'
      && issue.status === 'approved'
      && issue.approvalHash === digest.previewHash;
    const view = started
      ? issue
      : { ...issue, id: range.id, revision: issue?.revision || 0, status: approved ? 'approved' : 'draft', ...digest, ...range };
    const snapshot = started ? (issue.snapshot || digest) : digest;
    const mail = renderDigest(snapshot, { number: issue?.number });

    return {
      issue: publicIssue(view),
      period: range,
      previewHash: digest.previewHash,
      html: mail.html,
      subject: mail.subject,
      changed: !started && issue?.status === 'approved' && !approved,
      canApprove: !started && digest.items.length > 0 && (!approved || range.scheduledAtMs <= now()),
      message: started
        ? '本期已開始寄送，系統會沿用原期號處理。'
        : approved
          ? '本期已確認，等待週一上午 8 點寄送。'
          : '尚未確認，本期不會正式寄出。'
    };
  }

  async function testAutomatic(input) {
    const state = await automaticState(input);
    if (state.previewHash !== input.previewHash) fail('文章已變更，請重新讀取預覽後再寄測試信。', 409);
    const issue = data(await issueRef(state.period.id).get());
    const digest = issue?.audience ? issue.snapshot : await automaticDigest(null, state.period, state.period.id);
    if (!digest.items.length) fail('本週沒有可寄送的文章。', 409);
    const info = await sendMail({ from: FROM, to: ADMIN, ...renderDigest(digest, { number: issue?.number, test: true }) });
    if (!info?.accepted?.some(v => emailAddress(v?.address || v) === ADMIN)) {
      fail('測試信尚未被郵件服務接受。', 503);
    }
    return { message: '測試信已寄給管理員；本期尚未因測試而核准。' };
  }

  async function approveAutomatic(input) {
    const range = period(input.issueId);
    if (!currentPeriods(now()).some(r => r.id === range.id)) fail('請重新讀取本週電子報。', 409);
    await db.runTransaction(async tx => {
      const old = data(await tx.get(issueRef(range.id)));
      const counter = data(await tx.get(counterRef));
      assertRevision(old, input.revision);
      if (old?.audience || ['sent', 'skipped'].includes(old?.status)) fail('本期已開始處理，不能再次核准。', 409);
      if (counter?.activeIssueId && counter.activeIssueId !== range.id) fail('前一期有寄送結果待核對，請先處理前一期。', 409);

      const digest = await automaticDigest(tx, range, range.id);
      if (!digest.items.length) fail('本週沒有可寄送的文章，不會寄空信。', 409);
      if (digest.previewHash !== input.previewHash) fail('文章已變更，請先重新讀取預覽。', 409);

      const keep = new Set(digest.items.map(item => item.noteId));
      for (const item of old?.items || []) {
        if (!keep.has(item.noteId)) tx.delete(articleRef(item.noteId));
      }
      tx.set(issueRef(range.id), {
        id: range.id,
        mode: 'automatic-week',
        ...range,
        ...digest,
        approvalHash: digest.previewHash,
        status: 'approved',
        revision: (old?.revision || 0) + 1,
        createdAtMs: old?.createdAtMs || now(),
        updatedAtMs: now(),
        approvedAtMs: now(),
        approvedBy: ADMIN,
        snapshot: { subject: digest.subject, intro: '', items: digest.items, templateVersion: 2 }
      });
      digest.items.forEach(item => tx.set(articleRef(item.noteId), { state: 'reserved', issueId: range.id }));
    });

    return {
      message: range.scheduledAtMs > now()
        ? '已確認，將於週一上午 8 點寄送。'
        : '已確認補寄，系統將在下一次處理時開始（最遲約 15 分鐘）。'
    };
  }

  async function getState(id) {
    const next = nextMonday(now());
    if (id) validId(id);
    const [published, selections, articles, history, current] = await Promise.all([
      db.collection('notes').where('status', '==', 'published').get(),
      db.collection('newsletterSelections').get(),
      db.collection('newsletterArticles').get(),
      db.collection('newsletterIssues').orderBy('createdAtMs', 'desc').limit(12).get(),
      issueRef(id || next.id).get()
    ]);
    const selected = new Map(selections.docs.map(s => [s.id, s.data().included === true]));
    const records = new Map(articles.docs.map(s => [s.id, s.data()]));
    const notes = published.docs.map(s => {
      const n = s.data(), record = records.get(s.id);
      let item;
      try { item = sourceItem(s.id, n); } catch { return null; }
      return {
        ...item,
        included: selected.get(s.id) === true,
        sent: !!n.newsletterSentAt || record?.state === 'sent',
        reservedBy: record?.state === 'reserved' ? record.issueId : '',
        publishedAt: n.publishedAt || ''
      };
    }).filter(Boolean).sort((a, b) => String(a.publishedAt).localeCompare(String(b.publishedAt)) || a.noteId.localeCompare(b.noteId));

    const currentIssue = data(current);
    if (id && !currentIssue) fail('找不到此期電子報。', 404);
    const issue = currentIssue || {
      id: next.id,
      scheduledAtMs: next.scheduledAtMs,
      revision: 0,
      status: 'draft',
      subject: '本週碳吉筆記',
      intro: '',
      items: notes.filter(n => n.included && !n.sent && !n.reservedBy).slice(0, MAX_ITEMS).map(n => ({ ...n }))
    };
    const deliveries = currentIssue?.audience
      ? await getDocs(currentIssue.audience.map(email => deliveryRef(issue.id, email)))
      : [];

    return {
      next,
      issue: publicIssue(issue),
      notes,
      history: history.docs.map(s => publicIssue(s.data())),
      deliveries: deliveries.filter(s => s.exists).map(s => {
        const d = s.data();
        return { id: s.id, email: d.email, status: d.status, attempts: d.attempts, error: d.error || '' };
      })
    };
  }

  async function setSelection(input) {
    const id = validId(input.noteId);
    if (typeof input.included !== 'boolean') fail('請指定是否收錄。');
    await db.runTransaction(async tx => {
      const [note, record] = await txDocs(tx, [db.doc('notes/' + id), articleRef(id)]);
      sourceItem(id, data(note));
      if (data(record)?.state === 'reserved') fail('文章已在核准的電子報內，請先撤回該期核准。', 409);
      tx.set(selectionRef(id), { included: input.included, updatedAtMs: now(), updatedBy: ADMIN });
    });
    return { message: '收錄設定已儲存。' };
  }

  async function rememberLegacy(input) {
    const id = validId(input.noteId);
    await db.runTransaction(async tx => {
      const [note, record] = await txDocs(tx, [db.doc('notes/' + id), articleRef(id)]);
      const old = data(note);
      if (old?.newsletterSentAt && data(record)?.state !== 'sent') {
        tx.set(articleRef(id), { state: 'sent', legacy: true, legacySentAt: old.newsletterSentAt });
      }
    });
    return { message: '舊版寄送紀錄已保留。' };
  }

  async function readSources(tx, items, owner) {
    const refs = items.flatMap(item => [db.doc('notes/' + item.noteId), selectionRef(item.noteId), articleRef(item.noteId)]);
    const docs = await txDocs(tx, refs);
    return items.map((item, i) => {
      const n = data(docs[i * 3]), selected = data(docs[i * 3 + 1]), record = data(docs[i * 3 + 2]);
      const source = sourceItem(item.noteId, n);
      if (!selected?.included) fail('請先將文章勾選為收錄電子報。', 409);
      if (n.newsletterSentAt || record?.state === 'sent') fail('這篇文章已正式寄送過。', 409);
      if (record?.issueId && record.issueId !== owner) fail('文章已收錄於另一個核准期別。', 409);
      return source;
    });
  }

  async function saveIssue(input) {
    const next = nextMonday(now());
    const id = validId(input.issueId);
    const digest = digestInput(input);
    if (id !== next.id) fail('此排程時間已過，請切換到下一期後重新彙整。', 409);
    await db.runTransaction(async tx => {
      const old = data(await tx.get(issueRef(id)));
      assertRevision(old, input.revision);
      if (old && old.status !== 'draft') fail('請先撤回核准，才能修改本期內容。', 409);
      const sources = await readSources(tx, digest.items, id);
      tx.set(issueRef(id), {
        id, status: 'draft', revision: (old?.revision || 0) + 1, ...digest,
        items: digest.items.map((item, i) => ({ ...sources[i], ...item })),
        scheduledAtMs: next.scheduledAtMs,
        createdAtMs: old?.createdAtMs || now(),
        updatedAtMs: now(),
        updatedBy: ADMIN
      });
    });
    return { message: '本期草稿已儲存，尚未核准寄送。' };
  }

  async function savedIssue(id, expected) {
    const issue = data(await issueRef(id).get());
    if (!issue) fail('請先儲存本期電子報。', 404);
    assertRevision(issue, expected);
    if (issue.status === 'draft') {
      await db.runTransaction(async tx => {
        const latest = data(await tx.get(issueRef(id)));
        assertRevision(latest, expected);
        if (latest.status !== 'draft') fail('狀態已更新，請重新讀取。', 409);
        const sources = await readSources(tx, latest.items, id);
        if (sources.some((s, i) => s.sourceHash !== latest.items[i].sourceHash)) {
          fail('公開文章已更新，請重新儲存本期並預覽。', 409);
        }
      });
    }
    return issue;
  }

  async function previewIssue(input) {
    const issue = await savedIssue(validId(input.issueId), input.revision);
    const snapshot = issue.snapshot || { subject: issue.subject, intro: issue.intro, items: issue.items };
    return { ...renderDigest(snapshot, { number: issue.number }), revision: issue.revision };
  }

  async function testIssue(input) {
    const issue = await savedIssue(validId(input.issueId), input.revision);
    const mail = renderDigest(issue.snapshot || issue, { number: issue.number, test: true });
    const info = await sendMail({ from: FROM, to: ADMIN, ...mail });
    if (!info?.accepted?.some(address => emailAddress(address?.address || address) === ADMIN)) {
      fail('郵件服務未確認接受測試信，請核對管理員信箱。', 503);
    }
    return { message: '整期測試信已寄給管理員；尚未對訂閱者寄送。' };
  }

  async function approveIssue(input) {
    const id = validId(input.issueId);
    await db.runTransaction(async tx => {
      const issue = data(await tx.get(issueRef(id)));
      const counter = data(await tx.get(counterRef));
      assertRevision(issue, input.revision);
      if (!issue || issue.status !== 'draft') fail('只能核准已儲存的電子報草稿。', 409);
      if (counter?.activeIssueId && counter.activeIssueId !== id) {
        fail('前一期尚未正式發行，請先處理該期的失敗或待核對對象，再核准下一期。', 409);
      }
      if (id !== nextMonday(now()).id || issue.scheduledAtMs <= now()) {
        fail('排程時間已過，請重新彙整下一期。', 409);
      }
      const digest = digestInput(issue);
      const sources = await readSources(tx, digest.items, id);
      if (sources.some((s, i) => s.sourceHash !== issue.items[i].sourceHash)) {
        fail('公開文章已更新，請重新儲存本期並預覽。', 409);
      }
      const snapshot = { subject: issue.subject, intro: issue.intro, items: issue.items, templateVersion: 1 };
      tx.update(issueRef(id), {
        status: 'approved', snapshot, revision: issue.revision + 1,
        approvedAtMs: now(), approvedBy: ADMIN, updatedAtMs: now()
      });
      issue.items.forEach(item => tx.set(articleRef(item.noteId), { state: 'reserved', issueId: id }));
    });
    return { message: '已核准並保存內容快照，將於排定的週一上午 8 點寄送。' };
  }

  async function revokeIssue(input) {
    const id = validId(input.issueId);
    await db.runTransaction(async tx => {
      const issue = data(await tx.get(issueRef(id)));
      const counter = data(await tx.get(counterRef)) || {};
      assertRevision(issue, input.revision);
      if (!issue || !['approved', 'blocked', 'partial', 'needs_review'].includes(issue.status) || issue.firstSentAtMs || issue.leaseUntilMs > now()) {
        fail('本期已寄出或正在處理，不能撤回。', 409);
      }
      const deliveryDocs = await txDocs(tx, (issue.audience || []).map(email => deliveryRef(id, email)));
      if (deliveryDocs.some(s => ['sent', 'sending', 'unknown'].includes(data(s)?.status))) {
        fail('有寄送結果待確認，請先核對寄送紀錄。', 409);
      }
      const future = issue.scheduledAtMs > now();
      tx.update(issueRef(id), {
        status: future ? 'draft' : 'cancelled',
        snapshot: null, audience: null, number: null,
        revision: issue.revision + 1, leaseUntilMs: 0, updatedAtMs: now()
      });
      issue.items.forEach(item => tx.delete(articleRef(item.noteId)));
      if (counter.activeIssueId === id) tx.set(counterRef, { ...counter, activeIssueId: null });
    });
    return { message: '已撤回核准；內容不會寄出，文章保留供後續收錄。' };
  }

  async function retryIssue(input) {
    const id = validId(input.issueId);
    await db.runTransaction(async tx => {
      const issue = data(await tx.get(issueRef(id)));
      if (!issue || !['partial', 'needs_review', 'blocked'].includes(issue.status) || issue.leaseUntilMs > now()) {
        fail('本期目前不能重試。', 409);
      }
      const docs = await txDocs(tx, issue.audience.map(email => deliveryRef(id, email)));
      const failed = docs.filter(s => data(s)?.status === 'failed');
      if (!failed.length && !docs.some(s => !s.exists)) {
        fail('沒有可重試的失敗對象；結果不明者請先核對。', 409);
      }
      failed.forEach(s => tx.update(s.ref, { attempts: 0, nextAttemptAtMs: now() }));
      tx.update(issueRef(id), { status: 'partial', updatedAtMs: now() });
    });
    return { message: '已安排補寄失敗對象；成功對象不會再寄。' };
  }

  async function markAccepted(id, email, attemptId, evidence) {
    await db.runTransaction(async tx => {
      const [i, c, d] = await txDocs(tx, [issueRef(id), counterRef, deliveryRef(id, email)]);
      const issue = data(i), counter = data(c) || { lastIssued: 0 }, delivery = data(d);
      if (evidence) {
        if (!issue || issue.leaseUntilMs > now() || delivery?.status !== 'unknown') fail('本筆紀錄目前不能核對。', 409);
      } else if (delivery?.attemptId !== attemptId || !['sending', 'unknown'].includes(delivery.status)) {
        fail('寄送紀錄已變更，需要人工核對。', 409);
      }
      if (!issue.firstSentAtMs) {
        if (counter.activeIssueId !== id || (counter.lastIssued || 0) + 1 !== issue.number) {
          fail('期號狀態不一致，請核對寄送紀錄。', 409);
        }
        tx.set(counterRef, { lastIssued: issue.number, activeIssueId: null });
        issue.items.forEach(item => tx.set(articleRef(item.noteId), {
          state: 'sent', issueId: id, number: issue.number, sentAtMs: now()
        }));
      }
      tx.update(deliveryRef(id, email), {
        status: 'sent', sentAtMs: now(), error: '',
        ...(evidence ? { evidence, resolvedBy: ADMIN } : {})
      });
      tx.update(issueRef(id), {
        firstSentAtMs: issue.firstSentAtMs || now(),
        ...(evidence ? { status: 'partial' } : {}),
        updatedAtMs: now()
      });
    });
  }

  async function resolveDelivery(input) {
    const id = validId(input.issueId);
    const email = emailAddress(input.email);
    if (!email || !['sent', 'not_sent'].includes(input.result) || typeof input.evidence !== 'string' || input.evidence.trim().length < 5 || input.evidence.length > 500) {
      fail('請填寫核對結果與至少 5 字的郵件紀錄依據。');
    }
    if (input.result === 'sent') {
      await markAccepted(id, email, null, input.evidence.trim());
    } else {
      await db.runTransaction(async tx => {
        const issue = data(await tx.get(issueRef(id)));
        const ref = deliveryRef(id, email);
        const old = data(await tx.get(ref));
        if (!issue || issue.leaseUntilMs > now() || old?.status !== 'unknown') fail('本筆紀錄目前不能核對。', 409);
        tx.update(ref, {
          status: 'failed', attempts: 0, nextAttemptAtMs: now(),
          evidence: input.evidence.trim(), resolvedBy: ADMIN
        });
        tx.update(issueRef(id), { status: 'partial', updatedAtMs: now() });
      });
    }
    return { message: '已保存核對結果，後續沿用本期處理。' };
  }

  async function claimIssue(id) {
    const ref = issueRef(id);
    const initial = data(await ref.get());
    if (!initial || !['approved', 'sending', 'partial'].includes(initial.status) || initial.scheduledAtMs > now()) {
      return null;
    }
    let audience = initial.audience;
    if (!audience) {
      const active = await db.collection('subscribers').where('status', '==', 'active').limit(MAX_AUDIENCE + 1).get();
      if (active.docs.length > MAX_AUDIENCE) {
        fail('訂閱名單超過本服務單期處理上限，請先調整寄送服務。', 409);
      }
      audience = [...new Set(active.docs.map(s => emailAddress(s.data().email)).filter(Boolean))].sort();
    }

    return db.runTransaction(async tx => {
      const [i, c] = await txDocs(tx, [ref, counterRef]);
      const issue = data(i), counter = data(c) || { lastIssued: 0 };
      if (!issue || !['approved', 'sending', 'partial'].includes(issue.status) || issue.leaseUntilMs > now() || issue.scheduledAtMs > now()) {
        return null;
      }
      if (!issue.snapshot?.items?.length) return null;

      if (!issue.audience) {
        if (issue.mode !== 'automatic-week') {
          tx.update(ref, { status: 'blocked', error: '請至新版電子報管理重新預覽並確認本週寄送。' });
          return null;
        }
        const range = period(id);
        const digest = await automaticDigest(tx, range, id);
        if (digest.previewHash !== issue.approvalHash || !digest.items.length) {
          tx.update(ref, {
            status: 'draft', snapshot: null, revision: issue.revision + 1,
            error: '文章清單或內容已變更，請重新確認。', updatedAtMs: now()
          });
          issue.items.forEach(item => tx.delete(articleRef(item.noteId)));
          return null;
        }
      }

      const notes = await txDocs(tx, issue.items.map(item => db.doc('notes/' + item.noteId)));
      if (notes.some(s => data(s)?.status !== 'published')) {
        tx.update(ref, { status: 'blocked', error: '本期有文章已下架，請核對後處理。', updatedAtMs: now() });
        return null;
      }
      if (!issue.firstSentAtMs && counter.activeIssueId && counter.activeIssueId !== id) return null;

      const frozenAudience = issue.audience || audience;
      if (!frozenAudience.length) {
        tx.update(ref, {
          status: 'skipped', number: null,
          counts: { sent: 0, skipped: 0, failed: 0, unknown: 0, pending: 0 },
          updatedAtMs: now()
        });
        issue.items.forEach(item => tx.delete(articleRef(item.noteId)));
        return null;
      }

      const number = issue.number || (counter.lastIssued || 0) + 1;
      if (!issue.firstSentAtMs) tx.set(counterRef, { ...counter, activeIssueId: id });
      const claimed = {
        ...issue, status: 'sending', audience: frozenAudience, number,
        leaseToken: randomUUID(), leaseUntilMs: now() + LEASE_MS
      };
      tx.set(ref, claimed);
      return claimed;
    });
  }

  async function claimDelivery(issue, email) {
    return db.runTransaction(async tx => {
      const [i, d] = await txDocs(tx, [issueRef(issue.id), deliveryRef(issue.id, email)]);
      if (data(i)?.leaseToken !== issue.leaseToken || data(i).leaseUntilMs <= now()) return null;
      const old = data(d);
      if (['sent', 'skipped', 'unknown'].includes(old?.status)) return null;
      if (old?.status === 'sending') {
        tx.update(d.ref, { status: 'unknown', error: '上次處理中斷，請核對 Gmail 寄件紀錄，避免重複寄送。' });
        return null;
      }
      if (old?.attempts >= MAX_ATTEMPTS || old?.nextAttemptAtMs > now()) return null;
      const attemptId = randomUUID();
      tx.set(deliveryRef(issue.id, email), {
        ...old, email, status: 'sending', attemptId,
        attempts: (old?.attempts || 0) + 1,
        totalAttempts: (old?.totalAttempts || 0) + 1,
        startedAtMs: now()
      });
      return attemptId;
    });
  }

  async function recordResult(issue, email, attemptId, fields) {
    await db.runTransaction(async tx => {
      const ref = deliveryRef(issue.id, email);
      const old = data(await tx.get(ref));
      if (old?.attemptId !== attemptId || old.status !== 'sending') return;
      tx.update(ref, { ...fields, updatedAtMs: now() });
    });
  }

  async function finishIssue(issue) {
    await db.runTransaction(async tx => {
      const [i, c] = await txDocs(tx, [issueRef(issue.id), counterRef]);
      const latest = data(i), counter = data(c) || {};
      if (latest?.leaseToken !== issue.leaseToken) return;
      const docs = await txDocs(tx, issue.audience.map(email => deliveryRef(issue.id, email)));
      const counts = { sent: 0, skipped: 0, failed: 0, unknown: 0, pending: 0 };
      let retryable = false;
      for (const doc of docs) {
        const d = data(doc), status = d?.status || 'pending';
        if (status === 'sending') {
          counts.unknown++;
          tx.update(doc.ref, { status: 'unknown', error: '寄送中斷，請核對 Gmail 寄件紀錄，避免重複寄送。' });
        } else {
          counts[status in counts ? status : 'pending']++;
        }
        if (status === 'failed' && d.attempts < MAX_ATTEMPTS) retryable = true;
      }
      const status = counts.unknown
        ? 'needs_review'
        : counts.pending || retryable
          ? 'partial'
          : counts.failed
            ? 'needs_review'
            : counts.sent
              ? 'sent'
              : 'skipped';
      tx.update(issueRef(issue.id), { status, counts, leaseUntilMs: 0, updatedAtMs: now() });
      if (status === 'skipped') {
        issue.items.forEach(item => tx.delete(articleRef(item.noteId)));
        tx.update(issueRef(issue.id), { number: null });
        if (counter.activeIssueId === issue.id) tx.set(counterRef, { ...counter, activeIssueId: null });
      }
    });
  }

  async function processIssue(id) {
    const issue = await claimIssue(id);
    if (!issue) return;
    let attempts = 0;
    try {
      for (const email of issue.audience) {
        if (attempts >= BATCH_SIZE || now() > issue.leaseUntilMs - 60000) break;
        const attemptId = await claimDelivery(issue, email);
        if (!attemptId) continue;
        attempts++;

        let url;
        try {
          const subscribers = await db.collection('subscribers').where('email', '==', email).get();
          if (!subscribers.docs.some(s => s.data().status === 'active')) {
            await recordResult(issue, email, attemptId, { status: 'skipped', error: '寄送前已退訂。' });
            continue;
          }
          url = await unsubscribeUrl(email);
        } catch {
          await recordResult(issue, email, attemptId, {
            status: 'failed', error: '寄送前準備失敗，尚未寄信。', nextAttemptAtMs: now() + RETRY_MS
          });
          continue;
        }

        try {
          const info = await sendMail({
            from: FROM,
            to: email,
            messageId: '<newsletter-' + issue.id + '-' + hash(email).slice(0, 24) + '@tanji.tw>',
            ...renderDigest(issue.snapshot, { number: issue.number, unsubscribeUrl: url })
          });
          const accepted = info?.accepted?.some(address => emailAddress(address?.address || address) === email);
          if (!accepted) {
            const error = new Error('郵件服務未確認收件對象。');
            if (info?.rejected?.length) error.code = 'EENVELOPE';
            throw error;
          }
        } catch (error) {
          const failed = definitelyNotAccepted(error);
          await recordResult(issue, email, attemptId, {
            status: failed ? 'failed' : 'unknown',
            error: failed ? '郵件服務未接受，可安排補寄。' : '無法確認是否已寄出，請核對 Gmail 寄件紀錄。',
            nextAttemptAtMs: now() + RETRY_MS
          });
          continue;
        }

        // 若標記成功時發生例外，將由復原流程保留為待人工核對，絕不重複寄送
        await markAccepted(issue.id, email, attemptId);
      }
    } finally {
      await finishIssue(issue);
    }
  }

  async function weekly(scheduleTime) {
    const at = new Date(scheduleTime).getTime();
    if (!Number.isFinite(at)) return;
    const local = new Date(at + 8 * 3600000);
    if (local.getUTCDay() !== 1 || local.getUTCHours() !== 8 || local.getUTCMinutes() !== 0) return;
    const id = 'week-' + local.toISOString().slice(0, 10);
    const issue = data(await issueRef(id).get());
    if (issue?.scheduledAtMs === at && ['approved', 'sending', 'partial'].includes(issue.status)) {
      await processIssue(id);
    }
  }

  async function retryPending() {
    const pending = await db.collection('newsletterIssues').where('status', 'in', ['approved', 'sending', 'partial']).get();
    for (const doc of pending.docs) {
      await processIssue(doc.id);
    }
  }

  async function admin(action, input = {}) {
    const actions = {
      automaticState: () => automaticState(input),
      testAutomatic: () => testAutomatic(input),
      approveAutomatic: () => approveAutomatic(input),
      getState: () => getState(input.issueId),
      setSelection: () => setSelection(input),
      rememberLegacy: () => rememberLegacy(input),
      saveIssue: () => saveIssue(input),
      previewIssue: () => previewIssue(input),
      testIssue: () => testIssue(input),
      approveIssue: () => approveIssue(input),
      revokeIssue: () => revokeIssue(input),
      retryIssue: () => retryIssue(input),
      resolveDelivery: () => resolveDelivery(input)
    };
    if (!Object.hasOwn(actions, action)) fail('不支援的電子報操作。');
    return actions[action]();
  }

  return { admin, weekly, retryPending, unsubscribeUrl, emailForToken };
}

/* =========================================================
   4. SMTP 傳輸器與服務單例
   ========================================================= */
function getTransporter() {
  const user = process.env.GMAIL_USER || ADMIN;
  const pass = process.env.GMAIL_APP_PASS;
  if (!pass) throw new Error('尚未設定 GMAIL_APP_PASS 應用程式密碼');
  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user, pass },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000
  });
}

let cachedService;
function newsletterService() {
  if (!cachedService) {
    cachedService = createNewsletterService({
      db: getFirestore(),
      sendMail: mail => getTransporter().sendMail(mail),
      projectId: String(process.env.GCLOUD_PROJECT || 'tanji-official-1219f').replace(/[^a-z0-9-]/g, '')
    });
  }
  return cachedService;
}

/* =========================================================
   5. Firebase Cloud Functions HTTP 與排程端點
   ========================================================= */

// 1. 社群分享預覽（提供文章 OG / Twitter Meta Tags）
exports.shareNote = onRequest({
  region: 'asia-east1',
  maxInstances: 3,
  minInstances: 0,
  memory: '256MiB',
  timeoutSeconds: 30
}, async (req, res) => {
  if (!['GET', 'HEAD'].includes(req.method)) return res.status(405).send('Method not allowed');
  const id = req.path.split('/').filter(Boolean).pop() || '';
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) return res.status(404).send('Note not found');
  try {
    const snap = await getFirestore().doc('notes/' + id).get();
    if (!snap.exists || snap.data().status !== 'published') {
      return res.set('Cache-Control', 'no-store').status(404).send('這篇筆記尚未公開或已下架。');
    }
    const project = String(process.env.GCLOUD_PROJECT || 'tanji-official-1219f').replace(/[^a-z0-9-]/g, '');
    const base = 'https://asia-east1-' + project + '.cloudfunctions.net/shareNote/' + encodeURIComponent(id);
    const lang = req.query.lang === 'en' ? 'en' : 'zh';
    res.set('Cache-Control', 'public,max-age=60,s-maxage=60');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set(
      'Content-Security-Policy',
      "default-src 'none'; img-src https:; media-src https:; style-src 'unsafe-inline'; frame-src https://www.youtube-nocookie.com; base-uri 'none'; form-action 'none'"
    );
    return res.type('html').status(200).send(renderNote({ ...snap.data(), id }, base, lang));
  } catch (error) {
    console.error('shareNote failed', error.code || error.message);
    return res.set('Cache-Control', 'no-store').status(503).send('暫時無法讀取文章，請稍後重試。');
  }
});

// 2. 訪客訂閱電子報（建立／更新訂閱並寄送深紫雙語歡迎信）
exports.subscribeNewsletter = onRequest({
  region: 'asia-east1',
  cors: true,
  maxInstances: 5,
  timeoutSeconds: 30
}, async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: '僅接受 POST 請求' });
  const { email, language } = req.body || {};
  const cleanEmail = emailAddress(email);
  if (!cleanEmail) {
    return res.status(400).json({ error: '電子信箱格式不正確' });
  }
  const lang = language === 'en' ? 'en' : 'zh';
  const db = getFirestore();

  try {
    const existing = await db.collection('subscribers').where('email', '==', cleanEmail).get();
    let alreadySubscribed = false;
    if (!existing.empty) {
      const doc = existing.docs[0];
      if (doc.data().status === 'active') alreadySubscribed = true;
      await doc.ref.update({ status: 'active', language: lang, updatedAt: FieldValue.serverTimestamp() });
    } else {
      await db.collection('subscribers').add({
        email: cleanEmail,
        language: lang,
        status: 'active',
        createdAt: FieldValue.serverTimestamp()
      });
    }

    const unsubsLink = await newsletterService().unsubscribeUrl(cleanEmail);
    const welcome = renderWelcomeEmail(cleanEmail, unsubsLink, lang);
    await getTransporter().sendMail({
      from: FROM,
      to: cleanEmail,
      subject: welcome.subject,
      html: welcome.html
    });

    const successMsg = lang === 'en'
      ? (alreadySubscribed ? 'Welcome email re-sent! Thank you for following TanJi.' : 'Subscribed! A welcome email is on its way.')
      : (alreadySubscribed ? '歡迎信已重新補寄至您的信箱！感謝支持碳吉。' : '訂閱成功！歡迎信已送至您的信箱。');
    return res.status(200).json({ success: true, message: successMsg });
  } catch (error) {
    console.error('subscribe failed', error.code || 'unknown');
    return res.status(500).json({ error: lang === 'en' ? 'Subscription failed. Please try again later.' : '訂閱過程發生異常，請稍後再試。' });
  }
});

// 3. 安全退訂（GET 僅顯示確認按鈕防掃描器誤退訂；POST 才正式更新狀態）
exports.unsubscribe = onRequest({
  region: 'asia-east1',
  maxInstances: 3,
  timeoutSeconds: 30
}, async (req, res) => {
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).send('Method not allowed');
  try {
    const query = req.query || {};
    const email = (query.key || query.token)
      ? await newsletterService().emailForToken(String(query.key || ''), String(query.token || ''))
      : emailAddress(query.email);
    res.set('Cache-Control', 'no-store');
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    if (!email) return res.status(400).send('無效的取消訂閱連結');

    const confirmed = req.method === 'POST';
    if (confirmed) {
      const snap = await getFirestore().collection('subscribers').where('email', '==', email).get();
      for (const doc of snap.docs) {
        await doc.ref.update({ status: 'unsubscribed', unsubscribedAt: FieldValue.serverTimestamp() });
      }
    }

    return res.type('html').send(`<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>取消訂閱｜TanJi 碳吉</title>
</head>
<body style="background:#0d0b12;color:#f3f0fa;font-family:-apple-system,BlinkMacSystemFont,sans-serif;padding:48px 20px;text-align:center;line-height:1.8;">
  <main style="max-width:480px;margin:auto;background:#181622;border:1px solid #38304d;border-radius:16px;padding:32px 24px;">
    <h1 style="color:#c6b6ff;font-size:24px;margin:0 0 14px;">${confirmed ? '已成功取消訂閱' : '取消訂閱碳吉筆記'}</h1>
    <p style="color:#d8d2ea;margin:0 0 24px;">${confirmed ? '未來不會再主動寄送電子報至此信箱。' : '確認後，將停止寄送碳吉筆記電子報至此信箱。'}</p>
    ${confirmed ? '' : '<form method="post"><button type="submit" style="background:#c6b6ff;color:#181622;border:0;border-radius:999px;padding:12px 28px;font-size:15px;font-weight:700;cursor:pointer;">確認取消訂閱</button></form>'}
    <p style="margin:24px 0 0;"><a style="color:#c6b6ff;text-decoration:none;" href="https://tanji.tw">返回碳吉官網 ↗</a></p>
  </main>
</body>
</html>`);
  } catch (error) {
    console.error('unsubscribe failed', error.code || 'unknown');
    return res.status(503).send('暫時無法處理，請稍後重試。');
  }
});

// 4. 舊版單篇群發端點停用（Fail-Closed，避免誤觸即時發信）
exports.sendNewsletter = onRequest({
  region: 'asia-east1',
  cors: true,
  maxInstances: 1
}, (req, res) => {
  return res.status(410).json({ error: '單篇直接寄送已停用，請使用「電子報管理」預覽、測試及核准整期。' });
});

// 5. 後台電子報管理 API（僅限指定 Google 管理員 ID Token）
exports.newsletterAdmin = onRequest({
  region: 'asia-east1',
  cors: ['https://tanji.tw', 'https://www.tanji.tw', 'https://tanji2026.github.io'],
  maxInstances: 3,
  timeoutSeconds: 120
}, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: '僅接受 POST 請求' });
  const match = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
  if (!match) return res.status(401).json({ error: '請先登入管理員帳號。' });

  let token;
  try {
    token = await getAuth().verifyIdToken(match[1], true);
  } catch {
    return res.status(401).json({ error: '登入已失效，請重新登入。' });
  }
  if (!isAdmin(token)) return res.status(403).json({ error: '僅限指定的 Google 管理員操作。' });

  try {
    const result = await newsletterService().admin(req.body?.action, req.body?.input || {});
    return res.json(result);
  } catch (error) {
    if (!error.status) console.error('newsletterAdmin failed', error.code || 'unknown');
    return res.status(error.status || 503).json({
      error: error.status ? error.message : '操作未完成，請稍後重試；系統不會自動群發。'
    });
  }
});

// 6. 每週一上午 8:00（臺北時間）排程寄送已核准週報
exports.weeklyNewsletter = onSchedule({
  region: 'asia-east1',
  schedule: '0 8 * * 1',
  timeZone: 'Asia/Taipei',
  maxInstances: 1,
  concurrency: 1,
  timeoutSeconds: 300,
  retryCount: 3,
  minBackoffSeconds: 60
}, async event => {
  await newsletterService().weekly(event.scheduleTime);
});

// 7. 每 15 分鐘自動補寄未完成項目或已過時核准之補寄期別
exports.retryNewsletter = onSchedule({
  region: 'asia-east1',
  schedule: 'every 15 minutes',
  timeZone: 'Asia/Taipei',
  maxInstances: 1,
  concurrency: 1,
  timeoutSeconds: 300
}, async () => {
  await newsletterService().retryPending();
});

// 保留內部模組匯出，方便日後單元測試直接載入驗證
exports._internal = { model, renderNote, cleanBody, createNewsletterService };