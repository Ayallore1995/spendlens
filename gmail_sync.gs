/**
 * SpendLens — Read-Only Gmail Exporter (Full Year + Automated Daily/Hourly Sync)
 *
 * Functions you can pick in the Apps Script Run dropdown:
 *   - exportFullYear()   -> One-time pull for the last 365 days (paginated safely)
 *   - syncRecentEmails() -> Fast 7-day sync (attach this to a Daily or Hourly Trigger!)
 */

function buildQuery(daysBack, afterDate, beforeDate) {
  const dateFilter = (afterDate || beforeDate)
    ? [afterDate ? `after:${afterDate}` : '', beforeDate ? `before:${beforeDate}` : ''].filter(Boolean).join(' ')
    : `newer_than:${daysBack}d`;
  return [
    '(',
    '  (from:(bank.in OR hdfcbank OR icicibank OR sbi OR sbicard OR axisbank OR dcbbank OR bankofbaroda OR bobfinancial OR bobcard OR aubank OR hsbc OR amazonpay)',
    '   (debited OR debit OR intimation OR spent OR paid OR credited OR "transaction alert" OR "Rs." OR "INR" OR "Amazon Pay")',
    '   -from:(mailers OR offers OR marketing OR promo)',
    '   -subject:(OTP OR "One Time Password" OR "Statement" OR "e-Statement" OR "Offer" OR "shipped" OR "delivered" OR "arriving" OR "sale" OR "deals" OR "Loan" OR "Credit Limit"))',
    '  OR',
    '  (from:(bank.in OR sbicard OR bobcard OR bobfinancial OR hdfcbank OR icicibank OR axisbank OR hsbc) ("Due Date" OR "Total Amount Due") (Statement OR Bill) -from:(mailers OR offers OR marketing))',
    '  OR',
    '  (from:(swiggy.in OR instamart.in OR zomato.com) (order OR instamart OR delivered OR invoice OR summary OR "Swiggy Money") -subject:(offer OR off OR coupon OR win))',
    ')',
    dateFilter
  ].join(' ');
}

function decodeData(data) {
  if (!data) return '';
  try {
    if (Array.isArray(data)) {
      return Utilities.newBlob(data).getDataAsString('UTF-8');
    }
    return Utilities.newBlob(Utilities.base64DecodeWebSafe(String(data).replace(/\s+/g, ''))).getDataAsString('UTF-8');
  } catch (e) {
    return '';
  }
}

function stripHtml(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#8377;|&#x20b9;/gi, '₹')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractBody(payload) {
  if (!payload) return '';
  let plain = '';
  let html = '';

  function walk(part) {
    if (!part) return;
    if (part.mimeType === 'text/plain' && part.body && part.body.data && !plain) {
      plain = decodeData(part.body.data);
    } else if (part.mimeType === 'text/html' && part.body && part.body.data && !html) {
      html = decodeData(part.body.data);
    }
    if (part.parts) part.parts.forEach(walk);
  }

  walk(payload);
  if (plain) return plain;
  if (html) return stripHtml(html);
  if (payload.body && payload.body.data) return stripHtml(decodeData(payload.body.data));
  return '';
}

function fetchMessageWithRetry(id) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return Gmail.Users.Messages.get('me', id, { format: 'full' });
    } catch (e) {
      if (String(e).indexOf('Quota exceeded') !== -1 || String(e).indexOf('rateLimitExceeded') !== -1) {
        Utilities.sleep(2000 * (attempt + 1));
      } else {
        throw e;
      }
    }
  }
  return null;
}

function runExport(daysBack, maxEmails, fileName) {
  const startedAt = Date.now();
  const MAX_RUNTIME_MS = 270000; // 4.5 min safety guard (Apps Script hard limit is 6 min)
  const query = buildQuery(daysBack);

  // Paginate message IDs
  const allMsgs = [];
  let pageToken = null;
  do {
    const opts = { q: query, maxResults: 200 };
    if (pageToken) opts.pageToken = pageToken;
    const res = Gmail.Users.Messages.list('me', opts);
    if (res.messages) allMsgs.push(...res.messages);
    pageToken = res.nextPageToken || null;
  } while (pageToken && allMsgs.length < maxEmails);

  const toFetch = allMsgs.slice(0, maxEmails);
  Logger.log(`Matched ${toFetch.length} candidate emails (last ${daysBack} days). Fetching safely...`);

  const items = [];
  for (let i = 0; i < toFetch.length; i++) {
    if (Date.now() - startedAt > MAX_RUNTIME_MS) {
      Logger.log(`Stopping early at ${i}/${toFetch.length} to stay within Apps Script's 6-min limit.`);
      break;
    }
    const full = fetchMessageWithRetry(toFetch[i].id);
    if (!full) continue;

    const hdrs = Object.fromEntries((full.payload.headers || []).map(h => [h.name.toLowerCase(), h.value]));
    const subject = hdrs.subject || '';
    const from = hdrs.from || '';
    const date = hdrs.date ? new Date(hdrs.date).toISOString() : new Date(Number(full.internalDate)).toISOString();
    const isSwiggyOrder = /(swiggy\.in|instamart\.in)/i.test(from) && /order/i.test(subject);
    const body = (extractBody(full.payload) || full.snippet || '').slice(0, isSwiggyOrder ? 8000 : 2500);

    if (isSwiggyOrder || /(?:INR|Rs\.?|₹)\s*[0-9]/i.test(subject + ' ' + body)) {
      items.push({ subject, from, date, body });
    }
    Utilities.sleep(150);
  }

  const boundary = 'spendlens_boundary';
  const meta = JSON.stringify({ name: fileName, mimeType: 'application/json' });
  const payload =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(items, null, 2)}\r\n` +
    `--${boundary}--`;

  const resp = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
    method: 'post',
    contentType: `multipart/related; boundary=${boundary}`,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    payload: payload
  });
  const created = JSON.parse(resp.getContentText());
  Logger.log(`Exported ${items.length} emails: https://drive.google.com/file/d/${created.id}/view`);
}

// 1. Run this ONCE for a full 12-month backfill
function exportFullYear() {
  runExport(365, 900, `gmail_spends_year_${new Date().toISOString().slice(0, 10)}.json`);
}

// 2. Attach this to a Daily or Hourly Trigger for automatic ongoing sync
function syncRecentEmails() {
  runExport(7, 120, `gmail_spends_daily_${new Date().toISOString().slice(0, 10)}.json`);
}

// =========================================================================
// 3. Direct 1-Click Sync Endpoint for SpendLens ("🔄 Sync Gmail" button)
//    Change SYNC_TOKEN below to any secret passphrase of your choice!
//    Deploy -> New deployment -> Web app -> Execute as: Me -> Access: Anyone
// =========================================================================
const SYNC_TOKEN = 'CHANGE_ME_TO_YOUR_SECRET';

function fetchEmailsPage({ daysBack = 14, afterDate = '', beforeDate = '', pageToken = '', maxEmails = 75 }) {
  const query = buildQuery(daysBack, afterDate, beforeDate);
  const opts = { q: query, maxResults: maxEmails };
  if (pageToken) opts.pageToken = pageToken;
  const res = Gmail.Users.Messages.list('me', opts);
  const msgs = res.messages || [];
  const items = [];
  for (let i = 0; i < msgs.length; i++) {
    const full = fetchMessageWithRetry(msgs[i].id);
    if (!full) continue;
    const hdrs = Object.fromEntries((full.payload.headers || []).map(h => [h.name.toLowerCase(), h.value]));
    const subject = hdrs.subject || '';
    const from = hdrs.from || '';
    const date = hdrs.date ? new Date(hdrs.date).toISOString() : new Date(Number(full.internalDate)).toISOString();
    const isSwiggyOrder = /(swiggy\.in|instamart\.in|zomato\.com)/i.test(from) && /order/i.test(subject);
    const body = (extractBody(full.payload) || full.snippet || '').slice(0, isSwiggyOrder ? 8000 : 2500);
    if (isSwiggyOrder || /(?:INR|Rs\.?|₹)\s*[0-9]/i.test(subject + ' ' + body)) {
      items.push({ subject, from, date, body });
    }
    Utilities.sleep(100);
  }
  return { items, nextPageToken: res.nextPageToken || '' };
}

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    const token = params.token || '';
    if (!SYNC_TOKEN || token !== SYNC_TOKEN) {
      return ContentService.createTextOutput(JSON.stringify({ error: 'Unauthorized: invalid token' }))
        .setMimeType(ContentService.MimeType.JSON);
    }
    const daysBack = Math.min(Math.max(parseInt(params.days || '14', 10) || 14, 1), 1200);
    const afterDate = params.after || '';
    const beforeDate = params.before || '';
    const pageToken = params.pageToken || '';
    const { items, nextPageToken } = fetchEmailsPage({ daysBack, afterDate, beforeDate, pageToken, maxEmails: 50 });
    return ContentService.createTextOutput(JSON.stringify({ ok: true, count: items.length, nextPageToken, items }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
