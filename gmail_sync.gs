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
    '   (debited OR debit OR intimation OR spent OR paid OR credited OR reversal OR reversed OR refund OR "transaction alert" OR "Rs." OR "INR" OR "Amazon Pay")',
    '   -from:(mailers OR offers OR marketing OR promo)',
    '   -subject:(OTP OR "One Time Password" OR "Statement" OR "e-Statement" OR "Offer" OR "shipped" OR "delivered" OR "arriving" OR "sale" OR "deals" OR "Loan" OR "Credit Limit"))',
    '  OR',
    '  (from:(bank.in OR sbicard OR bobcard OR bobfinancial OR hdfcbank OR icicibank OR axisbank OR hsbc) ("Due Date" OR "Total Amount Due" OR "e-statement" OR "eStatement" OR "statement is ready" OR "bill is generated" OR "bill has been generated") (Statement OR eStatement OR "e-statement" OR Bill) -from:(mailers OR offers OR marketing))',
    '  OR',
    '  (from:(gyftr.com OR woohoo.in) (voucher OR "gift card" OR "e-gift" OR Swiggy OR Amazon OR Zomato OR Uber))',
    '  OR',
    '  (from:(swiggy.in OR instamart.in OR zomato.com OR dominos.co.in OR jubilantfoodworks.com OR bigbasket.com OR blinkit.com OR grofers.com OR zeptonow.com OR zepto.com) (order OR instamart OR delivered OR invoice OR summary OR receipt OR "Swiggy Money") -subject:(offer OR off OR coupon OR win OR sale OR deals))',
    '  OR',
    '  (from:(auto-confirm@amazon.in OR amazon.in OR meesho.com OR flipkart.com OR myntra.com OR nykaa.com) ("Your Amazon.in order" OR "Ordered:" OR "Order Total" OR "order confirmed" OR "order has been placed" OR "Order Summary" OR "Tax Invoice") -from:(amazonpay.in OR store-news OR marketing OR promo OR newsletter) -subject:(shipped OR dispatched OR "out for delivery" OR arriving OR "has been delivered" OR "was delivered" OR offer OR sale OR deals OR wishlist OR "price drop" OR review OR feedback))',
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
    const isRichReceipt = /(swiggy\.in|instamart\.in|zomato\.com|dominos\.co\.in|jubilantfoodworks\.com|bigbasket\.com|blinkit\.com|zepto|amazon\.in|meesho\.com|flipkart\.com|myntra\.com|nykaa\.com)/i.test(from);
    const body = (extractBody(full.payload) || full.snippet || '').slice(0, isRichReceipt ? 8000 : 2500);

    if (isRichReceipt || /(?:INR|Rs\.?|₹)\s*[0-9]/i.test(subject + ' ' + body)) {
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
    const isRichReceipt = /(swiggy\.in|instamart\.in|zomato\.com|dominos\.co\.in|jubilantfoodworks\.com|bigbasket\.com|blinkit\.com|zepto|amazon\.in|meesho\.com|flipkart\.com|myntra\.com|nykaa\.com)/i.test(from);
    const body = (extractBody(full.payload) || full.snippet || '').slice(0, isRichReceipt ? 8000 : 2500);
    const isStatementNotice = /(e-?statement|statement\s+(?:is\s+ready|has\s+been\s+generated|generated)|bill\s+(?:is\s+ready|is\s+generated|has\s+been\s+generated|generated)|due\s+date|total\s+amount\s+due)/i.test(subject + ' ' + body);
    if (isRichReceipt || isStatementNotice || /(?:INR|Rs\.?|₹)\s*[0-9]/i.test(subject + ' ' + body)) {
      items.push({ subject, from, date, body });
    }
    Utilities.sleep(100);
  }
  return { items, nextPageToken: res.nextPageToken || '' };
}

function isCardTagMatch(desc, targetLast4) {
  if (!desc || !targetLast4) return false;
  const m = desc.match(/\[SpendLens:CC:(\d{2,5})\]/);
  if (!m) return false;
  const tagDigits = m[1];
  return tagDigits === targetLast4 || tagDigits.endsWith(targetLast4) || targetLast4.endsWith(tagDigits);
}

function isManualPaidForCard(props, last4) {
  if (!last4) return false;
  const directTs = Number(props.getProperty(`manual_paid_${last4}`) || 0);
  if (directTs > 0 && ((Date.now() - directTs) / 86400000) <= 25) return true;
  // Also match 2-digit Axis mask (e.g. '53') against stored 4-digit key ('manual_paid_0533')
  const all = props.getProperties();
  for (const k of Object.keys(all)) {
    if (!k.startsWith('manual_paid_')) continue;
    const stored = k.slice('manual_paid_'.length);
    if (!stored) continue;
    if (stored.endsWith(last4) || last4.endsWith(stored)) {
      const ts = Number(all[k] || 0);
      if (ts > 0 && ((Date.now() - ts) / 86400000) <= 25) return true;
    }
  }
  return false;
}

function clearCalendarRemindersForCard(last4) {
  if (!last4) return 0;
  const cal = CalendarApp.getDefaultCalendar();
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 90);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 35);
  let removed = 0;
  for (const ev of cal.getEvents(start, end)) {
    if (isCardTagMatch(ev.getDescription() || '', last4)) {
      ev.deleteEvent();
      removed++;
    }
  }
  return removed;
}

// Deletes all past [SpendLens:CC:*] events older than keepDays (default: 2 days ago, up to 365 days back)
function cleanupPastCalendarReminders(keepDays) {
  const days = typeof keepDays === 'number' ? keepDays : 2;
  const cal = CalendarApp.getDefaultCalendar();
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 365);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
  if (end <= start) return 0;
  let removed = 0;
  for (const ev of cal.getEvents(start, end)) {
    if ((ev.getDescription() || '').includes('[SpendLens:CC:')) {
      ev.deleteEvent();
      removed++;
    }
  }
  Logger.log(`Cleaned up ${removed} past SpendLens Calendar reminder(s).`);
  return removed;
}

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    const token = params.token || '';
    if (!SYNC_TOKEN || token !== SYNC_TOKEN) {
      return ContentService.createTextOutput(JSON.stringify({ error: 'Unauthorized: invalid token' }))
        .setMimeType(ContentService.MimeType.JSON);
    }
    const action = (params.action || '').toLowerCase();
    const last4 = String(params.last4 || '').replace(/\D/g, '').slice(-4);
    if (action === 'mark_paid' && last4) {
      const props = PropertiesService.getScriptProperties();
      props.setProperty(`manual_paid_${last4}`, String(Date.now()));
      const removed = clearCalendarRemindersForCard(last4);
      return ContentService.createTextOutput(JSON.stringify({ ok: true, action: 'mark_paid', last4, removed }))
        .setMimeType(ContentService.MimeType.JSON);
    }
    if (action === 'unmark_paid' && last4) {
      const props = PropertiesService.getScriptProperties();
      props.deleteProperty(`manual_paid_${last4}`);
      return ContentService.createTextOutput(JSON.stringify({ ok: true, action: 'unmark_paid', last4 }))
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

function doPost(e) {
  try {
    const body = (e && e.postData && e.postData.contents) ? JSON.parse(e.postData.contents) : {};
    const token = body.token || '';
    if (!SYNC_TOKEN || token !== SYNC_TOKEN) {
      return ContentService.createTextOutput(JSON.stringify({ error: 'Unauthorized: invalid token' }))
        .setMimeType(ContentService.MimeType.JSON);
    }
    const action = String(body.action || '').toLowerCase();
    if (action === 'save_backup') {
      const content = typeof body.content === 'string' ? body.content : JSON.stringify(body.backup || {});
      if (!content || content.length < 2) {
        return ContentService.createTextOutput(JSON.stringify({ error: 'Empty backup payload' }))
          .setMimeType(ContentService.MimeType.JSON);
      }
      const rawName = String(body.fileName || `spendlens_backup_${new Date().toISOString().slice(0, 10)}.json`);
      const fileName = rawName.replace(/[^A-Za-z0-9._\-]/g, '_');
      const folderName = 'SpendLens Backups';
      const folders = DriveApp.getFoldersByName(folderName);
      const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(folderName);
      const existing = folder.getFilesByName(fileName);
      let file;
      if (existing.hasNext()) {
        file = existing.next();
        file.setContent(content);
      } else {
        file = folder.createFile(fileName, content, 'application/json');
      }
      return ContentService.createTextOutput(JSON.stringify({
        ok: true,
        action: 'save_backup',
        fileName,
        folderName,
        fileId: file.getId(),
        url: file.getUrl(),
        kb: Math.max(1, Math.round(content.length / 1024))
      })).setMimeType(ContentService.MimeType.JSON);
    }
    return ContentService.createTextOutput(JSON.stringify({ error: `Unknown action: ${action}` }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

// =========================================================================
// 4. Daily Google Calendar Reminders for Credit Card Bills
//    - Add "https://www.googleapis.com/auth/calendar.events" to appsscript.json
//    - Attach `checkCreditCardBillsForCalendar` to a Daily 9am-10am Trigger!
// =========================================================================
function parseIndianDateStr(str) {
  if (!str) return null;
  const m1 = str.match(/(\d{1,2})[\s\-\/]+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s,\-\/]+(\d{2,4})/i);
  if (m1) {
    const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
    const yr = m1[3].length === 2 ? 2000 + parseInt(m1[3], 10) : parseInt(m1[3], 10);
    return new Date(yr, months[m1[2].slice(0, 3).toLowerCase()], parseInt(m1[1], 10));
  }
  const m2 = str.match(/(\d{1,2})[\-\/](\d{1,2})[\-\/](\d{2,4})/);
  if (m2) {
    const yr = m2[3].length === 2 ? 2000 + parseInt(m2[3], 10) : parseInt(m2[3], 10);
    return new Date(yr, parseInt(m2[2], 10) - 1, parseInt(m2[1], 10));
  }
  return null;
}

function checkCreditCardBillsForCalendar() {
  const cal = CalendarApp.getDefaultCalendar();
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const props = PropertiesService.getScriptProperties();

  // 1. Find CC bill payments in last 25 days (bank CC receipt emails, BoB/BOBCARD, CRED/BBPS & PayZapp debits!)
  const paidCards = new Set();
  const paidAmounts = new Set();
  const payQ = 'from:(bank.in OR sbicard OR bobcard OR bobfinancial OR bankofbaroda OR hdfcbank OR icicibank OR axisbank OR hsbc OR aubank OR dcbbank OR cred.club OR bharatbillpay) ("credit card bill payment" OR "bill payment" OR "payment received" OR "thank you for your payment" OR "payment of" OR "payment towards" OR "credited to your" OR "PayZapp" OR "PZCREDIT" OR "PZHDFC" OR "PZ HDFC" OR "CC BILLPAY" OR "BBPS") -from:(mailers OR offers OR marketing) newer_than:25d';
  const payList = Gmail.Users.Messages.list('me', { q: payQ, maxResults: 75 }).messages || [];
  for (const m of payList) {
    const full = fetchMessageWithRetry(m.id);
    if (!full) continue;
    const hdrs = Object.fromEntries((full.payload.headers || []).map(h => [h.name.toLowerCase(), h.value]));
    const body = `${hdrs.subject || ''}\n${extractBody(full.payload) || full.snippet || ''}`;
    if (/(statement|minimum amount due|total amount due|due date)/i.test(body) && !/(received|credited|thank you for your payment|successful)/i.test(body)) {
      continue;
    }
    // If it's a credit card confirmation (not the debit card PayZapp alert), record the credit card's last 4 (or 2) digits
    if (!/debit card/i.test(body)) {
      const cardM = body.match(/(?:card|bobcard|ending(?:\s+in|\s+with)?|[xX*]{2,})\s*(?:no\.?\s*)?(?:\d{4,6})?[xX*\s]{0,30}(\d{4})\b/i)
        || body.match(/(?:xx+|x{2,}|\*{2,})\s*(\d{2})\b/i);
      if (cardM) paidCards.add(cardM[1]);
    }
    // Also record the paid rupee amount (matches PayZapp PZ* debits directly to Statement Total Due!)
    const pAmtM = body.match(/(?:INR|Rs\.?|₹)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
    if (pAmtM) {
      const val = Math.round(parseFloat(pAmtM[1].replace(/,/g, '')) || 0);
      if (val > 0) { paidAmounts.add(val); paidAmounts.add(val - 1); paidAmounts.add(val + 1); }
    }
    Utilities.sleep(100);
  }

  // 2. Find CC Statement / Bill Due emails in last 35 days
  const stmtQ = 'from:(bank.in OR sbicard OR bobcard OR bobfinancial OR bankofbaroda OR hdfcbank OR icicibank OR axisbank OR hsbc OR aubank) ("Due Date" OR "Total Amount Due") (Statement OR Bill) -from:(mailers OR offers OR marketing) newer_than:35d';
  const stmtList = Gmail.Users.Messages.list('me', { q: stmtQ, maxResults: 30 }).messages || [];
  const DATE_PAT = '(\\d{1,2}[\\s\\-\\/]+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\\s,\\-\\/]+\\d{2,4}|\\d{1,2}[\\-\\/]\\d{1,2}[\\-\\/]\\d{2,4})';
  const seenCards = {};

  for (const m of stmtList) {
    const full = fetchMessageWithRetry(m.id);
    if (!full) continue;
    const hdrs = Object.fromEntries((full.payload.headers || []).map(h => [h.name.toLowerCase(), h.value]));
    const text = `${hdrs.subject || ''}\n${extractBody(full.payload) || full.snippet || ''}`;
    const cardM = text.match(/(?:card|bobcard|ending(?:\s+in|\s+with)?|[xX*]{2,})\s*(?:no\.?\s*)?(?:\d{4,6})?[xX*\s]{0,30}(\d{4})\b/i)
      || text.match(/(?:xx+|x{2,}|\*{2,})\s*(\d{2})\b/i);
    const dueM = text.match(new RegExp(`(?:payment\\s+due\\s+date|due\\s+date|pay\\s+by|due\\s+on)\\s*[:\\-]?\\s*${DATE_PAT}`, 'i'));
    if (!cardM || !dueM) continue;

    const last4 = cardM[1];
    if (seenCards[last4]) continue; // keep newest statement per card
    const dueDt = parseIndianDateStr(dueM[1]);
    if (!dueDt) continue;

    const amtM = text.match(/(?:total\s+amount\s+due|total\s+due|amount\s+due)\s*[:\-]?\s*(?:INR|Rs\.?|₹)?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
    const dueAmt = amtM ? `₹${amtM[1]}` : '';
    const dueNum = amtM ? Math.round(parseFloat(amtM[1].replace(/,/g, '')) || 0) : 0;
    const bankName = (hdrs.from || '').match(/(HDFC|ICICI|SBI|Axis|HSBC|BOB|AU|DCB)/i)?.[1]?.toUpperCase() || 'Credit Card';
    seenCards[last4] = { bankName, last4, dueDt, dueAmt, dueNum, msgId: m.id };
    Utilities.sleep(100);
  }

  // 3. Create Calendar notifications (New bill alert + Daily 7-day countdown until paid)
  for (const last4 of Object.keys(seenCards)) {
    const c = seenCards[last4];
    const tag = `[SpendLens:CC:${last4}]`;
    const dueStr = Utilities.formatDate(c.dueDt, 'Asia/Kolkata', 'dd MMM');
    const daysLeft = Math.round((c.dueDt - today) / 86400000);
    const isManualPaid = isManualPaidForCard(props, last4);
    const isPaid = isManualPaid || paidCards.has(last4) || (c.dueNum > 0 && paidAmounts.has(c.dueNum));

    // If paid, clean up today's/upcoming unpaid reminders for this card
    if (isPaid) {
      clearCalendarRemindersForCard(last4);
      Logger.log(`Card ${c.bankName} ${last4} is PAID — cleared reminders.`);
      continue;
    }

    // 3a. Notify once when a brand-new statement is detected
    const seenKey = `stmt_notified_${last4}_${c.msgId}`;
    if (!props.getProperty(seenKey)) {
      const start = new Date(now.getTime() + 2 * 60000);
      const ev = cal.createEvent(
        `🧾 New CC Bill: ${c.bankName} ${last4} (${c.dueAmt || 'Check bill'}) — Due ${dueStr}`,
        start,
        new Date(start.getTime() + 15 * 60000),
        { description: `${tag} New credit card statement detected in Gmail.` }
      );
      ev.addPopupReminder(0);
      props.setProperty(seenKey, '1');
    }

    // 3b. Daily reminder starting 7 days before due date until paid
    if (daysLeft >= 0 && daysLeft <= 7) {
      const dayKey = `rem_${last4}_${Utilities.formatDate(today, 'Asia/Kolkata', 'yyyy-MM-dd')}`;
      if (!props.getProperty(dayKey)) {
        const start = new Date(now.getTime() + 5 * 60000);
        const urgency = daysLeft === 0 ? '🚨 DUE TODAY' : daysLeft === 1 ? '🚨 DUE TOMORROW' : `⏰ Due in ${daysLeft}d (${dueStr})`;
        const ev = cal.createEvent(
          `${urgency}: Pay ${c.bankName} ${last4} ${c.dueAmt}`,
          start,
          new Date(start.getTime() + 20 * 60000),
          { description: `${tag} Daily reminder from SpendLens until bill payment email arrives.` }
        );
        ev.addPopupReminder(0);
        props.setProperty(dayKey, '1');
      }
    }
  }
  cleanupPastCalendarReminders(2);
  Logger.log(`Checked ${Object.keys(seenCards).length} credit card bills for Calendar reminders.`);
}
