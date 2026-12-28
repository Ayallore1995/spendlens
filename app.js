/* ==========================================================================
   SpendLens — UI Controller & Local Persistence
   ========================================================================== */

const STORAGE_KEY = 'spendlens_v1_state';

const DEFAULT_SYNC_URL = '';

let state = {
  ownerName: '',
  rawTransactions: [],
  transactions: [],
  rules: [...SpendEngine.DEFAULT_RULES],
  merchantMemory: {},
  wallets: [...SpendEngine.DEFAULT_WALLETS],
  creditCards: {}, // { "HDFC credit 6621": { stmtDay: 12, dueDay: 2, limit: 50000 } }
  hiddenCards: [], // last-4 suffixes of closed/debit/extra cards to hide
  categoryColors: {}, // { "GROCERIES": "#22c55e", ... }
  syncConfig: { url: DEFAULT_SYNC_URL, token: '', days: 14, autoSync: false, lastSyncedAt: '' }
};

const DEFAULT_CATEGORY_COLORS = {
  'GROCERIES': '#22c55e',
  'ONLINE FOOD': '#f97316',
  'COMMON FOOD': '#14b8a6',
  'RESTAURANTS & DINING': '#ef4444',
  'FAMILY & SPLITWISE': '#ec4899',
  'SHOPPING': '#a855f7',
  'CAB / AUTO / COMMUTE': '#eab308',
  'FUEL': '#d97706',
  'FUEL & CAR': '#d97706',
  'PLANE / BUS / TRAIN': '#0ea5e9',
  'HOTELS & STAYS': '#0891b2',
  'HEALTH': '#14b8a6',
  'HOUSE BILLS': '#6366f1',
  'BILLS & UTILITIES': '#3b82f6',
  'ENTERTAINMENT': '#f43f5e',
  'HOBBY': '#84cc16',
  'SUBSCRIPTIONS': '#8b5cf6',
  'PERSONAL CARE': '#fb7185',
  'CASH / ATM': '#94a3b8',
  'EDUCATION': '#06b6d4',
  'GIFTS': '#f59e0b',
  'UNCATEGORIZED': '#64748b'
};

const CATEGORY_ICONS = {
  'GROCERIES': '🛒',
  'ONLINE FOOD': '🍔',
  'COMMON FOOD': '🍱',
  'RESTAURANTS & DINING': '🍽️',
  'FAMILY & SPLITWISE': '👥',
  'SHOPPING': '🛍️',
  'CAB / AUTO / COMMUTE': '🚕',
  'FUEL': '⛽',
  'FUEL & CAR': '🚗',
  'PLANE / BUS / TRAIN': '✈️',
  'HOTELS & STAYS': '🏨',
  'HEALTH': '🏥',
  'HOUSE BILLS': '🏠',
  'BILLS & UTILITIES': '⚡',
  'ENTERTAINMENT': '🎬',
  'HOBBY': '🎮',
  'SUBSCRIPTIONS': '🔄',
  'PERSONAL CARE': '🧴',
  'CASH / ATM': '💵',
  'EDUCATION': '📚',
  'GIFTS': '🎁',
  'UNCATEGORIZED': '🏷️'
};

function getCategoryIcon(cat) {
  return CATEGORY_ICONS[(cat || 'UNCATEGORIZED').toUpperCase()] || '💳';
}

function formatDayHeading(isoDate) {
  if (!isoDate) return '';
  const now = new Date();
  const todayIso = toIsoDate(now);
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (isoDate === todayIso) return 'Today';
  if (isoDate === toIsoDate(yest)) return 'Yesterday';
  const [y, m, d] = isoDate.split('-').map(Number);
  return `${d} ${MONTH_NAMES[(m || 1) - 1]}${y !== now.getFullYear() ? ` ${y}` : ''}`;
}

function getCategoryColor(cat) {
  const key = (cat || 'UNCATEGORIZED').toUpperCase();
  if (state.categoryColors && state.categoryColors[key]) return state.categoryColors[key];
  if (DEFAULT_CATEGORY_COLORS[key]) return DEFAULT_CATEGORY_COLORS[key];
  let h = 0;
  for (let i = 0; i < key.length; i++) h = ((h << 5) - h + key.charCodeAt(i)) | 0;
  return CHART_COLORS[Math.abs(h) % CHART_COLORS.length];
}

function catBadgeHtml(cat) {
  const c = getCategoryColor(cat);
  return `<span class="kpi-badge cat-pill" style="background:${c}22;color:${c};border:1px solid ${c}44;">${escapeHtml(cat)}</span>`;
}

function openCatColorsModal() {
  const allCats = new Set([
    ...SpendEngine.DEFAULT_CATEGORIES,
    ...(state.transactions || []).map(t => t.category).filter(Boolean)
  ]);
  const sorted = [...allCats].sort((a, b) => a.localeCompare(b));
  document.getElementById('catColorsList').innerHTML = sorted.map(cat => {
    const col = getCategoryColor(cat);
    return `
      <div class="cat-color-row">
        ${catBadgeHtml(cat)}
        <input type="color" class="cat-color-swatch" value="${col}" onchange="setCategoryColor('${escapeJs(cat)}', this.value)" title="Pick color for ${escapeHtml(cat)}" />
      </div>
    `;
  }).join('');
  document.getElementById('catColorsModal').classList.add('open');
}

function setCategoryColor(cat, hex) {
  const key = (cat || '').toUpperCase();
  if (!key || !/^#[0-9a-f]{6}$/i.test(hex)) return;
  if (!state.categoryColors) state.categoryColors = {};
  state.categoryColors[key] = hex;
  saveState();
  openCatColorsModal();
  renderAll();
}

function resetCategoryColors() {
  state.categoryColors = {};
  saveState();
  openCatColorsModal();
  renderAll();
  showToast('Reset category colors to defaults.');
}

let editingCardKey = null;
let ccViewMode = localStorage.getItem('spendlens_cc_mode') || 'cycle';
let ccPeriodOffset = 0; // 0 = current, -1 = previous cycle/year, -2 = 2 ago, etc.

let editingTxId = null;
let selectedDrilldownCategory = null;
let drilldownViewMode = 'tx'; // 'tx' (all transactions) | 'merchants'
let lastAnalytics = null;
let lastScoped = [];
let activeTab = 'overview';
let navHistory = [];
let dirtyTabs = new Set(['overview', 'breakdown', 'transactions', 'wallets', 'ai', 'rules']);
let txRenderLimit = 50;
let merchantRenderLimit = 40;
let hasInitializedPeriod = false;
let pickerYear = String(new Date().getFullYear());
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const CHART_COLORS = ['#6c8cff', '#34d399', '#c084fc', '#fbbf24', '#f87171', '#38bdf8', '#fb923c', '#a3e635', '#f472b6', '#2dd4bf'];

function debounce(fn, ms = 150) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// =========================================================================
// IndexedDB Storage (handles 500MB+ seamlessly — avoids 5MB localStorage quota!)
// =========================================================================
const SpendDB = (() => {
  const DB_NAME = 'SpendLensDB';
  const STORE = 'kv';
  let dbPromise = null;
  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      } catch (e) { reject(e); }
    });
    return dbPromise;
  }
  async function get(key) {
    try {
      const db = await open();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const req = tx.objectStore(STORE).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } catch { return null; }
  }
  async function set(key, val) {
    const db = await open();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(val, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }
  return { get, set };
})();

function normalizeRulesList(rawRules) {
  const builtinById = new Map(SpendEngine.DEFAULT_RULES.map(r => [r.id, r]));
  const savedRules = (Array.isArray(rawRules) && rawRules.length ? rawRules : [...SpendEngine.DEFAULT_RULES])
    .filter(r => r && r.id !== 'r_food' && r.id !== 'r_travel')
    .map(r => builtinById.has(r.id) ? builtinById.get(r.id) : r);
  const savedIds = new Set(savedRules.map(r => r.id));
  const newBuiltins = SpendEngine.DEFAULT_RULES.filter(r => !savedIds.has(r.id));
  return [...newBuiltins, ...savedRules];
}

function normalizeWalletsList(rawWallets) {
  const list = Array.isArray(rawWallets) && rawWallets.length
    ? rawWallets.map(w => {
        const clean = { ...w };
        // Drop legacy period-dependent balanceOffset (replaced by period-proof anchorBalance + anchorTxIds)
        delete clean.balanceOffset;
        if ((clean.id === 'swiggy_money' || clean.id === 'zomato_credits') && clean.defaultCategory === 'FOOD & DRINKS') {
          clean.defaultCategory = 'ONLINE FOOD';
        }
        if (clean.id === 'uber_cash' && clean.defaultCategory === 'TRAVEL') {
          clean.defaultCategory = 'CAB / AUTO / COMMUTE';
        }
        return clean;
      })
    : SpendEngine.DEFAULT_WALLETS.map(w => ({ ...w }));
  if (!list.some(w => w.id === 'bigbasket_wallet')) {
    list.splice(1, 0, { id: 'bigbasket_wallet', name: 'BigBasket Wallet', mode: 'on_spend', defaultCategory: 'GROCERIES' });
  }
  if (!list.some(w => w.id === 'other_vouchers')) {
    list.push({ id: 'other_vouchers', name: 'Other Gift Cards (GyFTR)', mode: 'on_purchase', defaultCategory: 'SHOPPING' });
  }
  return list;
}

async function loadState() {
  try {
    let parsed = await SpendDB.get(STORAGE_KEY);
    if (!parsed) {
      const legacy = localStorage.getItem(STORAGE_KEY);
      if (legacy) {
        parsed = JSON.parse(legacy);
        // Migrate into IndexedDB right away
        SpendDB.set(STORAGE_KEY, parsed).catch(() => {});
      }
    }
    if (parsed) {
      state.ownerName = parsed.ownerName || '';
      state.rawTransactions = parsed.rawTransactions || [];
      state.rules = normalizeRulesList(parsed.rules);
      state.merchantMemory = parsed.merchantMemory || {};
      state.wallets = normalizeWalletsList(parsed.wallets);
      state.creditCards = parsed.creditCards || {};
      state.hiddenCards = Array.isArray(parsed.hiddenCards) ? parsed.hiddenCards : [];
      state.deletedTxIds = Array.isArray(parsed.deletedTxIds) ? parsed.deletedTxIds : [];
      state.syncSkippedLog = Array.isArray(parsed.syncSkippedLog) ? parsed.syncSkippedLog.slice(0, 20) : [];
      state.categoryColors = parsed.categoryColors || {};
      state.syncConfig = { url: DEFAULT_SYNC_URL, token: '', days: 14, autoSync: false, lastSyncedAt: '', ...(parsed.syncConfig || {}) };
      if (!state.syncConfig.url) state.syncConfig.url = DEFAULT_SYNC_URL;
    }
  } catch (e) {
    console.error('Failed to load state:', e);
  }
  if (!Array.isArray(state.syncSkippedLog)) state.syncSkippedLog = [];
  populateSyncConfigUI();
  renderSyncSkippedUI();
  reclassifyAndRender();
  if (state.syncConfig.autoSync && state.syncConfig.url && state.syncConfig.token) {
    const lastMs = Date.parse(state.syncConfig.lastSyncedAt || '') || 0;
    const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
    if (!lastMs || (Date.now() - lastMs) >= TWO_HOURS_MS) {
      setTimeout(() => runLiveGmailSync(true), 3000);
    }
  }
}

function saveState() {
  const payload = {
    ownerName: state.ownerName,
    rawTransactions: state.rawTransactions,
    rules: state.rules,
    merchantMemory: state.merchantMemory,
    wallets: state.wallets,
    creditCards: state.creditCards,
    hiddenCards: state.hiddenCards,
    deletedTxIds: state.deletedTxIds || [],
    syncSkippedLog: (state.syncSkippedLog || []).slice(0, 20),
    categoryColors: state.categoryColors,
    syncConfig: state.syncConfig
  };
  // Primary async storage: IndexedDB (no 5MB limit and never blocks the UI thread like localStorage JSON.stringify)
  return SpendDB.set(STORAGE_KEY, payload).catch((e) => {
    console.error('IndexedDB save failed:', e);
    showToast(`Storage warning: ${e?.message || e}`);
  });
}

function renderSyncSkippedUI() {
  const el = document.getElementById('syncSkippedList');
  if (!el) return;
  const list = state.syncSkippedLog || [];
  if (!list.length) {
    el.textContent = 'No skipped emails recorded yet.';
    return;
  }
  el.innerHTML = list.map(s =>
    `<div style="padding:4px 0;border-bottom:1px solid rgba(255,255,255,0.06);">` +
    `<strong style="color:var(--amber);">[${escapeHtml(s.reason)}]</strong> ${escapeHtml(s.subject || '(no subject)')} ` +
    `<span style="opacity:0.7;">(${escapeHtml((s.date || '').slice(0, 10))})</span></div>`
  ).join('');
}

function populateSyncConfigUI() {
  const urlEl = document.getElementById('syncUrlInput');
  if (!urlEl) return;
  urlEl.value = state.syncConfig.url || '';
  document.getElementById('syncTokenInput').value = state.syncConfig.token || '';
  document.getElementById('syncDaysSelect').value = String(state.syncConfig.days || 14);
  document.getElementById('autoSyncOnOpen').checked = !!state.syncConfig.autoSync;
  const badge = document.getElementById('syncStatusBadge');
  if (state.syncConfig.url && state.syncConfig.token) {
    badge.textContent = state.syncConfig.lastSyncedAt
      ? `Last synced: ${new Date(state.syncConfig.lastSyncedAt).toLocaleString()}`
      : 'Ready to sync';
    badge.className = 'kpi-badge badge-green';
  } else {
    badge.textContent = 'Not configured';
    badge.className = 'kpi-badge badge-muted';
  }
  const resumeBtn = document.getElementById('resumeSyncBtn');
  if (resumeBtn) {
    const ck = state.syncConfig.resumeBefore;
    if (ck && state.syncConfig.resumeRemainingDays > 0) {
      resumeBtn.style.display = 'inline-block';
      resumeBtn.textContent = `▶ Resume from ${ck}`;
    } else {
      resumeBtn.style.display = 'none';
    }
  }
}

let syncAbortFlag = false;
let isSyncing = false;
let syncLogs = [];

function addSyncLog(msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  const safeMsg = String(msg || '').replace(/token=[^&\s]+/gi, 'token=***');
  syncLogs.push(`[${ts}] ${safeMsg}`);
  if (syncLogs.length > 80) syncLogs = syncLogs.slice(-80);
  const pre = document.getElementById('syncLogPre');
  const cnt = document.getElementById('syncLogCount');
  if (pre) {
    pre.textContent = syncLogs.join('\n');
    pre.scrollTop = pre.scrollHeight;
  }
  if (cnt) cnt.textContent = String(syncLogs.length);
}

function formatGmailDate(d) {
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}

function findCardConfig(account) {
  if (!state.creditCards) return { key: account, cfg: {} };
  if (state.creditCards[account]) return { key: account, cfg: state.creditCards[account] };
  const last4 = (account || '').match(/(\d{4,5})\s*$/)?.[1];
  if (last4) {
    const matchKey = Object.keys(state.creditCards).find(k => (k.match(/(\d{4,5})\s*$/)?.[1] || '') === last4);
    if (matchKey) return { key: matchKey, cfg: state.creditCards[matchKey] };
  }
  const bankPrefix = (account || '').split(/\s+/)[0]?.toUpperCase();
  const tail2 = (account || '').match(/XX(\d{2})\s*$/i)?.[1];
  if (tail2) {
    const matchKey = Object.keys(state.creditCards).find(k => {
      const kLast4 = k.match(/(\d{4,5})\s*$/)?.[1] || '';
      return kLast4.endsWith(tail2) && (!bankPrefix || k.toUpperCase().startsWith(bankPrefix));
    });
    if (matchKey) return { key: matchKey, cfg: state.creditCards[matchKey] };
  }
  if (bankPrefix && !last4 && !tail2) {
    const bankMatches = Object.keys(state.creditCards).filter(k => k.toUpperCase().startsWith(bankPrefix + ' '));
    if (bankMatches.length === 1) return { key: bankMatches[0], cfg: state.creditCards[bankMatches[0]] };
  }
  return { key: account, cfg: {} };
}

function absorbCreditCardStatement(item) {
  const stmt = SpendEngine.parseCreditCardStatement(item);
  if (!stmt) return false;
  const { key, cfg: existing } = findCardConfig(stmt.account);
  if (!existing.lastStmtEmailDate || stmt.emailDate >= existing.lastStmtEmailDate) {
    state.creditCards[key] = {
      ...existing,
      stmtDay: existing.manualDates ? existing.stmtDay : (stmt.stmtDay || existing.stmtDay),
      dueDay: existing.manualDates ? existing.dueDay : (stmt.dueDay || existing.dueDay),
      lastStatementDue: stmt.lastStatementDue || existing.lastStatementDue || 0,
      lastDueDate: stmt.lastDueDate || existing.lastDueDate || '',
      lastStmtEmailDate: stmt.emailDate
    };
    addSyncLog(`CC STMT captured: ${key} -> dueDay=${state.creditCards[key].dueDay}, stmtDue=₹${state.creditCards[key].lastStatementDue}`);
  }
  return true;
}

async function runLiveGmailSync(silent = false, resume = false) {
  if (isSyncing) {
    if (!silent) showToast('A Gmail sync is already running — wait a moment or tap Stop Sync.');
    return;
  }
  const { url, token, days } = state.syncConfig;
  if (!url || !token) {
    switchTab('import');
    showToast('Paste your Apps Script Web App URL & Secret Token below to enable 1-click sync.');
    return;
  }
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/i.test(url.trim())) {
    showToast('Blocked: Sync URL must be an official https://script.google.com/macros/s/.../exec Web App URL.');
    return;
  }
  isSyncing = true;
  const btn = document.getElementById('syncGmailBtn');
  const saveBtn = document.getElementById('saveAndSyncBtn');
  const stopBtn = document.getElementById('stopSyncBtn');
  const resumeBtn = document.getElementById('resumeSyncBtn');
  const progBox = document.getElementById('syncProgressBox');
  const progText = document.getElementById('syncProgressText');
  const progPct = document.getElementById('syncProgressPct');
  const progBar = document.getElementById('syncProgressBar');

  const origText = btn.textContent;
  const totalDays = silent
    ? Math.min(days || 3, 3)
    : (resume && state.syncConfig.resumeRemainingDays > 0 ? state.syncConfig.resumeRemainingDays : (days || 14));
  syncAbortFlag = false;
  btn.textContent = '⏳ Syncing...';
  btn.disabled = true;
  if (saveBtn) saveBtn.disabled = true;
  if (stopBtn) stopBtn.style.display = totalDays > 35 ? 'inline-block' : 'none';
  if (resumeBtn) resumeBtn.style.display = 'none';
  if (progBox && !silent) progBox.style.display = 'block';

  // Build 30-day date chunks (newest -> oldest), starting from resume checkpoint if resuming!
  const chunks = [];
  const now = new Date();
  if (totalDays <= 35 && !resume) {
    chunks.push({ label: `Last ${totalDays} days`, params: { days: totalDays }, remainingAfter: 0, startStr: '' });
  } else {
    const CHUNK_DAYS = 30;
    let cursorEnd = (resume && state.syncConfig.resumeBefore)
      ? new Date(state.syncConfig.resumeBefore.replace(/\//g, '-') + 'T00:00:00')
      : new Date(now.getTime() + 86400000);
    if (isNaN(cursorEnd.getTime())) cursorEnd = new Date(now.getTime() + 86400000);
    let remaining = totalDays;
    while (remaining > 0) {
      const span = Math.min(CHUNK_DAYS, remaining);
      const cursorStart = new Date(cursorEnd.getTime() - span * 86400000);
      const startStr = formatGmailDate(cursorStart);
      const endStr = formatGmailDate(cursorEnd);
      remaining -= span;
      chunks.push({
        label: `${startStr} → ${endStr}`,
        params: { after: startStr, before: endStr },
        startStr,
        remainingAfter: remaining
      });
      cursorEnd = cursorStart;
    }
  }

  let totalAdded = 0;
  let totalSkipped = 0;
  let totalIgnored = 0;
  let wakeLock = null;
  try {
    if (!silent && navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen');
  } catch {}

  addSyncLog(`START sync: totalDays=${totalDays}, resume=${resume}, chunks=${chunks.length}, online=${navigator.onLine}, ua=${/Android/i.test(navigator.userAgent) ? 'Android' : 'Desktop'}`);

  try {
    for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
      if (syncAbortFlag) break;
      const chunk = chunks[cIdx];
      let pageToken = '';
      let pageNum = 0;

      do {
        if (syncAbortFlag) break;
        pageNum++;
        const pct = Math.round(((cIdx + 0.5) / chunks.length) * 100);
        if (progText) progText.textContent = `Chunk ${cIdx + 1}/${chunks.length} (${chunk.label}${pageNum > 1 ? `, p${pageNum}` : ''}) • +${totalAdded} new so far`;
        if (progPct) progPct.textContent = `${pct}%`;
        if (progBar) progBar.style.width = `${pct}%`;
        btn.textContent = chunks.length > 1 ? `⏳ ${cIdx + 1}/${chunks.length}` : '⏳ Syncing...';

        const q = new URLSearchParams({ token: token.trim(), ...chunk.params });
        if (pageToken) q.set('pageToken', pageToken);
        const sep = url.includes('?') ? '&' : '?';

        // Gentle auto-retry up to 4 times with 10s / 20s / 30s cooldown on Gmail quota or network blips
        let data = null;
        for (let attempt = 1; attempt <= 4; attempt++) {
          const t0 = Date.now();
          try {
            addSyncLog(`REQ c${cIdx + 1}/${chunks.length} p${pageNum} (${chunk.label}) try ${attempt}/4`);
            const resp = await fetch(`${url.trim()}${sep}${q.toString()}`);
            const ms = Date.now() - t0;
            const rawText = await resp.text();
            try {
              data = JSON.parse(rawText);
            } catch {
              const snippet = rawText.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
              throw new Error(`HTTP ${resp.status} non-JSON (${ms}ms): ${snippet}`);
            }
            addSyncLog(`RES HTTP ${resp.status} (${ms}ms): ok=${!!data.ok}, count=${data.count ?? 0}, hasNext=${!!data.nextPageToken}${data.error ? `, err=${data.error}` : ''}`);
            if (data.error && /quota|rate|limit/i.test(data.error) && attempt < 4) {
              throw new Error(data.error);
            }
            break;
          } catch (fetchErr) {
            const ms = Date.now() - t0;
            addSyncLog(`ERR try ${attempt}/4 (${ms}ms, online=${navigator.onLine}, vis=${document.visibilityState}): ${fetchErr.name}: ${fetchErr.message}`);
            if (attempt === 4 || syncAbortFlag) throw fetchErr;
            const waitSec = attempt * 10;
            if (progText) progText.textContent = `Gmail cooldown (${waitSec}s) — retry ${attempt + 1}/4 on chunk ${cIdx + 1}/${chunks.length}…`;
            await new Promise(r => setTimeout(r, waitSec * 1000));
          }
        }
        if (data.error) throw new Error(data.error);

        const items = Array.isArray(data.items) ? data.items : [];
        const parsed = [];
        const skippedBatch = [];
        let stmtUpdated = 0;
        for (const item of items) {
          if (absorbCreditCardStatement(item)) {
            stmtUpdated++;
            continue;
          }
          const p = SpendEngine.parseBankEmail(item);
          if (p) parsed.push(p);
          else {
            totalIgnored++;
            const reason = SpendEngine.explainBankEmailSkip ? SpendEngine.explainBankEmailSkip(item) : 'ignored';
            skippedBatch.push({ subject: String(item.subject || '').slice(0, 90), reason, date: item.date || '' });
          }
        }
        if (skippedBatch.length) {
          state.syncSkippedLog = [...skippedBatch, ...(state.syncSkippedLog || [])].slice(0, 20);
          renderSyncSkippedUI();
        }
        const res = mergeRawTransactions(parsed);
        totalAdded += res.added;
        totalSkipped += res.skipped;
        addSyncLog(`PARSED ${items.length} emails -> +${res.added} new, ${res.skipped} dup${stmtUpdated ? `, ${stmtUpdated} CC stmts` : ''}, ${items.length - parsed.length - stmtUpdated} ignored`);

        // Save progress after every page/chunk!
        state.syncConfig.lastSyncedAt = new Date().toISOString();
        if (res.added > 0 || stmtUpdated > 0) {
          saveState();
          reclassifyAndRender();
        }

        pageToken = data.nextPageToken || '';
        if (pageToken || cIdx < chunks.length - 1) {
          await new Promise(r => setTimeout(r, 3500));
        }
      } while (pageToken && pageNum < 10);

      // Save resume checkpoint once this 30-day chunk completes!
      if (!syncAbortFlag && chunks.length > 1) {
        if (chunk.remainingAfter > 0) {
          state.syncConfig.resumeBefore = chunk.startStr;
          state.syncConfig.resumeRemainingDays = chunk.remainingAfter;
        } else {
          state.syncConfig.resumeBefore = '';
          state.syncConfig.resumeRemainingDays = 0;
        }
        saveState();
      }
    }

    state.syncConfig.lastSyncedAt = new Date().toISOString();
    saveState();

    if (progPct) progPct.textContent = syncAbortFlag ? 'Paused' : '100%';
    if (progBar) progBar.style.width = syncAbortFlag ? progBar.style.width : '100%';
    if (progText) progText.textContent = syncAbortFlag
      ? `Paused • Saved +${totalAdded} new (tap Resume Sync anytime)`
      : `Complete! +${totalAdded} new • ${totalSkipped} already in app`;

    populateSyncConfigUI();
    if (totalAdded > 0) reclassifyAndRender();

    if (!silent || totalAdded > 0) {
      showToast(`${syncAbortFlag ? 'Sync paused' : 'Gmail Synced'}! +${totalAdded} new • ${totalSkipped} already in app${totalIgnored ? ` • ${totalIgnored} ignored` : ''}`);
    }
    if (totalAdded > 0) {
      const prefs = getNotifPrefs();
      if (prefs.enabled && prefs.sync) {
        sendLocalNotification('SpendLens Synced', `+${totalAdded} new transaction${totalAdded === 1 ? '' : 's'} pulled from Gmail.`);
      }
      scheduleAndCheckCardAlerts();
    }
  } catch (err) {
    populateSyncConfigUI();
    showToast(`Sync paused (${err.message}) — tap Resume Sync to continue!`);
    if (progText) progText.textContent = `Paused on error: ${err.message} (saved +${totalAdded} new — tap ▶ Resume Sync)`;
  } finally {
    isSyncing = false;
    try { if (wakeLock) await wakeLock.release(); } catch {}
    btn.textContent = origText;
    btn.disabled = false;
    if (saveBtn) saveBtn.disabled = false;
    if (stopBtn) stopBtn.style.display = 'none';
  }
}

function reclassifyAndRender() {
  state.transactions = SpendEngine.classifyAll(state.rawTransactions, {
    rules: state.rules,
    merchantMemory: state.merchantMemory,
    wallets: state.wallets,
    ownerName: state.ownerName
  });
  populateMonthFilter();
  renderAll();
}

function showToast(msg, action = null) {
  const el = document.getElementById('toast');
  if (action && action.label && typeof action.onClick === 'function') {
    el.innerHTML = `<span>${escapeHtml(msg)}</span><button class="btn btn-sm" type="button" id="toastActionBtn" style="padding:3px 9px;font-size:11.5px;color:var(--accent);border-color:var(--accent);">${escapeHtml(action.label)}</button>`;
    document.getElementById('toastActionBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      el.classList.remove('show');
      clearTimeout(showToast._t);
      action.onClick();
    });
  } else {
    el.textContent = msg;
  }
  el.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove('show'), action ? 6000 : 3200);
}

function getScrollTopPos() {
  if (document.body.classList.contains('mobile-view')) {
    return document.querySelector('.app-shell')?.scrollTop || 0;
  }
  return window.scrollY || 0;
}

function setScrollTopPos(y) {
  if (document.body.classList.contains('mobile-view')) {
    const sc = document.querySelector('.app-shell');
    if (sc) { sc.scrollTop = y; return; }
  }
  window.scrollTo({ top: y, behavior: 'instant' });
}

function captureNavSnapshot() {
  return {
    tab: activeTab,
    periodVal: document.getElementById('monthFilter')?.value || 'ALL',
    dateFrom: document.getElementById('dateFrom')?.value || '',
    dateTo: document.getElementById('dateTo')?.value || '',
    search: document.getElementById('searchInput')?.value || '',
    kind: document.getElementById('kindFilter')?.value || 'ALL',
    category: document.getElementById('categoryFilter')?.value || 'ALL',
    bank: document.getElementById('bankFilter')?.value || 'ALL',
    scrollY: getScrollTopPos()
  };
}

function updateBackBtnVisibility() {
  const btn = document.getElementById('navBackBtn');
  if (btn) btn.style.display = navHistory.length > 0 ? 'inline-flex' : 'none';
}

function pushNavHistory() {
  const snap = captureNavSnapshot();
  const prev = navHistory[navHistory.length - 1];
  if (prev && prev.tab === snap.tab && prev.periodVal === snap.periodVal &&
      prev.search === snap.search && prev.category === snap.category &&
      prev.bank === snap.bank && prev.kind === snap.kind) {
    return;
  }
  navHistory.push(snap);
  if (navHistory.length > 30) navHistory.shift();
  updateBackBtnVisibility();
  try { history.pushState({ spendLensNav: true }, ''); } catch (_) {}
}

function goBack(fromPopstate = false) {
  // 1. If any modal is open, close the topmost open modal first
  const openModals = [...document.querySelectorAll('.modal-backdrop.open')];
  if (openModals.length > 0) {
    openModals[openModals.length - 1].classList.remove('open');
    return;
  }
  // 2. Otherwise pop the last screen + filter snapshot
  const snap = navHistory.pop();
  updateBackBtnVisibility();
  if (!snap) return;

  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  setVal('dateFrom', snap.dateFrom);
  setVal('dateTo', snap.dateTo);
  setVal('monthFilter', snap.periodVal);
  const pLbl = document.getElementById('periodLabel');
  if (pLbl) pLbl.textContent = formatPeriodLabel(snap.periodVal);
  setVal('searchInput', snap.search);
  setVal('kindFilter', snap.kind);
  setVal('categoryFilter', snap.category);
  setVal('bankFilter', snap.bank);

  switchTab(snap.tab, { skipHistory: true });
  renderAll();
  setTimeout(() => setScrollTopPos(snap.scrollY || 0), 0);
}

function switchTab(tabName, opts = {}) {
  if (!opts.skipHistory && tabName !== activeTab) {
    pushNavHistory();
  }
  activeTab = tabName;
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('.bnav-btn').forEach(b => {
    const isSetup = (tabName === 'import' || tabName === 'rules') && b.dataset.group === 'setup';
    b.classList.toggle('active', b.dataset.tab === tabName || isSetup);
  });
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${tabName}`));
  renderActiveTabIfDirty();
  setScrollTopPos(0);
}

function stepMonth(delta) {
  const sel = document.getElementById('monthFilter');
  const months = [...new Set(state.transactions.map(t => t.date.slice(0, 7)))].sort(); // oldest -> newest
  if (!months.length) return;
  let idx = months.indexOf(sel.value);
  if (idx === -1) idx = months.length - 1;
  const nextIdx = Math.min(Math.max(idx + delta, 0), months.length - 1);
  setPeriodValue(months[nextIdx]);
}

function getScopedTransactions() {
  const period = document.getElementById('monthFilter').value;
  const customWrap = document.getElementById('customDateWrap');
  if (customWrap) customWrap.style.display = period === 'CUSTOM' ? 'flex' : 'none';

  if (period === 'ALL') return state.transactions;

  const today = new Date();
  const isoToday = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

  if (period === 'LAST_7D' || period === 'LAST_30D' || period === 'LAST_90D') {
    const days = period === 'LAST_7D' ? 7 : period === 'LAST_30D' ? 30 : 90;
    const cutoff = new Date(today.getTime() - days * 86400000);
    const isoCut = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, '0')}-${String(cutoff.getDate()).padStart(2, '0')}`;
    return state.transactions.filter(t => t.date >= isoCut && t.date <= isoToday);
  }

  if (period === 'THIS_FY') {
    const fyStartYear = today.getMonth() >= 3 ? today.getFullYear() : today.getFullYear() - 1;
    const fyStart = `${fyStartYear}-04-01`;
    const fyEnd = `${fyStartYear + 1}-03-31`;
    return state.transactions.filter(t => t.date >= fyStart && t.date <= fyEnd);
  }

  if (period === 'CUSTOM') {
    const from = document.getElementById('dateFrom').value;
    const to = document.getElementById('dateTo').value;
    return state.transactions.filter(t => (!from || t.date >= from) && (!to || t.date <= to));
  }

  // Specific YYYY-MM month
  return state.transactions.filter(t => t.date.startsWith(period));
}

function formatPeriodLabel(val) {
  if (val === 'ALL') return 'All Time';
  if (val === 'LAST_7D') return 'Last 7 Days';
  if (val === 'LAST_30D') return 'Last 30 Days';
  if (val === 'LAST_90D') return 'Last 3 Months';
  if (val === 'THIS_FY') return 'This FY';
  if (val === 'CUSTOM') {
    const f = document.getElementById('dateFrom').value || '…';
    const t = document.getElementById('dateTo').value || '…';
    return `${f.slice(5)} → ${t.slice(5)}`;
  }
  const m = val.match(/^(\d{4})-(\d{2})$/);
  if (m) return `${MONTH_NAMES[parseInt(m[2], 10) - 1]} ${m[1]}`;
  return val;
}

function setPeriodValue(val) {
  document.getElementById('monthFilter').value = val;
  document.getElementById('periodLabel').textContent = formatPeriodLabel(val);
  document.getElementById('periodModal').classList.remove('open');
  renderAll();
}

function renderPeriodSheet() {
  const curVal = document.getElementById('monthFilter').value;
  const availMonths = new Set(state.transactions.map(t => t.date.slice(0, 7)));
  const years = [...new Set([...availMonths].map(m => m.slice(0, 4)))].sort().reverse();
  const curYear = String(new Date().getFullYear());
  if (!years.length) years.push(curYear);
  if (!years.includes(pickerYear)) {
    pickerYear = /^\d{4}-\d{2}$/.test(curVal) && years.includes(curVal.slice(0, 4)) ? curVal.slice(0, 4) : years[0];
  }

  document.querySelectorAll('#periodPresets .preset-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.val === curVal);
  });

  document.getElementById('periodYearTabs').innerHTML = years.map(y => `
    <button class="year-tab ${y === pickerYear ? 'active' : ''}" onclick="selectPickerYear('${y}')">${y}</button>
  `).join('');

  document.getElementById('periodMonthGrid').innerHTML = MONTH_NAMES.map((name, idx) => {
    const ym = `${pickerYear}-${String(idx + 1).padStart(2, '0')}`;
    const hasData = availMonths.has(ym);
    const isActive = curVal === ym;
    return `<button class="month-cell ${hasData ? '' : 'empty'} ${isActive ? 'active' : ''}" onclick="setPeriodValue('${ym}')">${name}</button>`;
  }).join('');

  document.getElementById('sheetDateFrom').value = document.getElementById('dateFrom').value || '';
  document.getElementById('sheetDateTo').value = document.getElementById('dateTo').value || '';
}

function selectPickerYear(y) {
  pickerYear = y;
  renderPeriodSheet();
}

function populateMonthFilter() {
  const sel = document.getElementById('monthFilter');
  const prev = sel.value;
  const months = [...new Set(state.transactions.map(t => t.date.slice(0, 7)))].sort().reverse();
  const now = new Date();
  const curMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const quickVals = ['LAST_7D', 'LAST_30D', 'LAST_90D', 'THIS_FY', 'CUSTOM', 'ALL'];

  if (!hasInitializedPeriod && months.length > 0) {
    sel.value = months.includes(curMonth) ? curMonth : months[0];
    hasInitializedPeriod = true;
  } else if (!months.includes(prev) && !quickVals.includes(prev)) {
    sel.value = months.length > 0 ? (months.includes(curMonth) ? curMonth : months[0]) : 'ALL';
  }
  const lbl = document.getElementById('periodLabel');
  if (lbl) lbl.textContent = formatPeriodLabel(sel.value);
}

function renderAll() {
  lastScoped = getScopedTransactions();
  lastAnalytics = SpendEngine.computeAnalytics(lastScoped, state.wallets, state.transactions);
  txRenderLimit = 50;
  merchantRenderLimit = 40;
  document.getElementById('txCountBadge').textContent = lastScoped.length ? `(${lastScoped.length})` : '';
  dirtyTabs = new Set(['overview', 'breakdown', 'transactions', 'wallets', 'ai', 'rules']);
  renderActiveTabIfDirty();
}

function renderActiveTabIfDirty() {
  if (!dirtyTabs.has(activeTab) || !lastAnalytics) return;
  dirtyTabs.delete(activeTab);
  if (activeTab === 'overview') renderOverview(lastScoped, lastAnalytics);
  else if (activeTab === 'breakdown') renderBreakdown(lastAnalytics);
  else if (activeTab === 'transactions') renderTransactions(lastScoped);
  else if (activeTab === 'wallets') renderWallets(lastAnalytics);
  else if (activeTab === 'ai') renderAiTab();
  else if (activeTab === 'rules') renderRulesAndMemory();
}

// =========================================================================
// Overview Rendering
// =========================================================================
function renderOverview(scoped, a) {
  const empty = document.getElementById('overviewEmpty');
  const content = document.getElementById('overviewContent');
  if (scoped.length === 0) {
    empty.style.display = 'block';
    content.style.display = 'none';
    return;
  }
  empty.style.display = 'none';
  content.style.display = 'block';

  const fmt = SpendEngine.fmtINR;

  // Urgent Credit Card Due-Date Reminder Banner (shows ONLY for generated, unpaid statements due within 7 days)
  const ccSummaries = computeCreditCardSummaries(scoped);
  const dueSoon = ccSummaries.filter(c => c.hasGeneratedUnpaidBill && c.daysUntilDue !== null && c.daysUntilDue <= 7);
  const bannerBox = document.getElementById('dueBannerBox');
  if (bannerBox) {
    if (dueSoon.length > 0) {
      const top = dueSoon[0];
      const urgent = top.daysUntilDue <= 2;
      const whenTxt = top.daysUntilDue === 0 ? 'TODAY' : top.daysUntilDue === 1 ? 'TOMORROW' : `in ${top.daysUntilDue} days`;
      const dueDisplayAmt = top.lastStatementDue > 0 ? top.lastStatementDue : top.billedSpend;
      bannerBox.style.display = 'block';
      bannerBox.innerHTML = `
        <div class="due-banner ${urgent ? 'urgent' : ''}" onclick="switchTab('wallets')">
          <span><strong>⏰ ${escapeHtml(top.hasNickname ? top.nickname : top.account)}</strong> bill due <strong>${whenTxt}</strong> (${fmt(dueDisplayAmt)} ${top.lastStatementDue > 0 ? 'due' : 'billed'})${dueSoon.length > 1 ? ` +${dueSoon.length - 1} more` : ''}</span>
          <span style="display:flex;gap:6px;align-items:center;white-space:nowrap;">
            <button class="cc-edit-btn" type="button" style="color:var(--green);border-color:rgba(16,185,129,.45);background:rgba(16,185,129,.12);" onclick="event.stopPropagation(); markCardPaid('${escapeJs(top.account)}','${escapeJs(top.cycleKey)}')">✓ Paid</button>
            <span style="font-weight:700;">View →</span>
          </span>
        </div>
      `;
    } else {
      bannerBox.style.display = 'none';
    }
  }

  // 1. Monarch-style Cash Flow Split Card
  const periodLbl = document.getElementById('periodLabel')?.textContent || 'Current Period';
  const totalFlow = a.netPersonalSpend + a.totalIncome;
  const spendPct = totalFlow > 0 ? Math.min(Math.max((a.netPersonalSpend / totalFlow) * 100, a.netPersonalSpend > 0 ? 4 : 0), 100) : 0;
  const savePct = a.totalIncome > 0 ? Math.round(((a.totalIncome - a.netPersonalSpend) / a.totalIncome) * 100) : null;
  const savePill = savePct !== null
    ? `<span class="kpi-badge ${savePct >= 20 ? 'badge-green' : savePct >= 0 ? 'badge-amber' : 'badge-red'}" style="margin:0;">${savePct >= 0 ? `${savePct}% Saved` : `${Math.abs(savePct)}% Over`}</span>`
    : `<span class="kpi-badge badge-muted" style="margin:0;">${a.spendCount} spends</span>`;

  document.getElementById('kpiGrid').innerHTML = `
    <div class="cf-hero">
      <div class="cf-top">
        <span class="cf-title">Cash Flow • ${escapeHtml(periodLbl)}</span>
        ${savePill}
      </div>
      <div class="cf-split-bar">
        <div style="width:${spendPct.toFixed(1)}%;background:var(--accent);"></div>
        <div style="width:${(100 - spendPct).toFixed(1)}%;background:var(--green);"></div>
      </div>
      <div class="cf-nums">
        <div class="cf-col" onclick="switchTab('transactions')">
          <div class="cf-lbl"><span style="width:7px;height:7px;border-radius:50%;background:var(--accent);display:inline-block;"></span>Spent</div>
          <div class="cf-val">${fmt(a.netPersonalSpend)}</div>
          <div class="cf-sub">${a.totalReimbursements > 0 ? `Gross ${fmt(a.totalSpend)} • -${fmt(a.totalReimbursements)} split` : `${a.spendCount} spends`}</div>
        </div>
        <div class="cf-col" style="text-align:right;" onclick="switchTab('transactions')">
          <div class="cf-lbl" style="justify-content:flex-end;">Earned<span style="width:7px;height:7px;border-radius:50%;background:var(--green);display:inline-block;"></span></div>
          <div class="cf-val" style="color:var(--green);">${fmt(a.totalIncome)}</div>
          <div class="cf-sub">Net <span style="color:${a.netSavings >= 0 ? 'var(--green)' : 'var(--red)'};font-weight:600;">${fmt(a.netSavings)}</span></div>
        </div>
      </div>
    </div>
  `;

  // 2. Compact Mini Widgets (Unpaid CC Bill ONLY if statement generated & unpaid, else Top Milestone; + Top Wallet)
  const unpaidBillCard = [...ccSummaries]
    .filter(c => c.hasGeneratedUnpaidBill)
    .sort((x, y) => (x.daysUntilDue ?? 999) - (y.daysUntilDue ?? 999))[0];
  const topMsCard = [...ccSummaries]
    .filter(c => c.milestoneTargets?.length > 0)
    .sort((x, y) => y.milestonePct - x.milestonePct)[0];
  const walletCandidates = (a.walletLedger || []).filter(w => w.id !== 'other_vouchers');
  const topWallet = [...walletCandidates].sort((x, y) => (y.loaded + y.spent + Math.max(y.liveBalance || 0, 0)) - (x.loaded + x.spent + Math.max(x.liveBalance || 0, 0)))[0]
    || (a.walletLedger || [])[0];
  const topWalletBal = topWallet ? (Number.isFinite(topWallet.liveBalance) ? topWallet.liveBalance : topWallet.remaining) : 0;
  const widgetsEl = document.getElementById('homeWidgetsRow');
  if (widgetsEl) {
    const leftWidget = unpaidBillCard
      ? `<div class="home-widget" onclick="switchTab('wallets')">
           <div class="hw-kicker" style="display:flex;justify-content:space-between;align-items:center;gap:4px;">
             <span>⏰ Unpaid CC Bill</span>
             <button class="cc-edit-btn" type="button" style="padding:1px 6px;font-size:10.5px;color:var(--green);" onclick="event.stopPropagation(); markCardPaid('${escapeJs(unpaidBillCard.account)}','${escapeJs(unpaidBillCard.cycleKey)}')">✓ Paid</button>
           </div>
           <div class="hw-main">${escapeHtml(unpaidBillCard.nickname)}</div>
           <div class="hw-sub" style="color:${unpaidBillCard.daysUntilDue <= 5 ? 'var(--amber)' : 'var(--muted)'};">
             Due in ${unpaidBillCard.daysUntilDue}d • ${fmt(unpaidBillCard.billedSpend)}
           </div>
         </div>`
      : topMsCard
        ? `<div class="home-widget" onclick="ccViewMode='milestones'; switchTab('wallets')">
             <div class="hw-kicker">🎯 Top Milestone</div>
             <div class="hw-main">${escapeHtml(topMsCard.nickname)}</div>
             <div class="hw-sub" style="color:${topMsCard.allMilestonesHit ? 'var(--green)' : 'var(--muted)'};">
               ${topMsCard.allMilestonesHit ? 'All milestones hit ✓' : `${fmtShortINR(topMsCard.milestoneRemaining)} to ${fmtShortINR(topMsCard.nextMilestoneTarget)}`}
             </div>
           </div>`
        : '';

    widgetsEl.style.gridTemplateColumns = leftWidget ? '1fr 1fr' : '1fr';
    widgetsEl.innerHTML = `
      ${leftWidget}
      <div class="home-widget" onclick="switchTab('wallets')">
        <div class="hw-kicker" style="display:flex;justify-content:space-between;align-items:center;gap:4px;">
          <span>🎁 ${topWallet ? escapeHtml(topWallet.name) : 'Wallets'}</span>
          ${topWallet ? `<button class="cc-edit-btn" type="button" style="padding:1px 6px;font-size:10.5px;" onclick="event.stopPropagation(); calibrateWalletBalance('${escapeJs(topWallet.id)}', ${Math.round(topWalletBal)}, 'set')">✏️ Set</button>` : ''}
        </div>
        <div class="hw-main">${topWallet ? `${fmt(Math.max(topWalletBal, 0))} left` : '—'}</div>
        <div class="hw-sub">${topWallet ? `${fmt(topWallet.spent)} spent • ${fmt(topWallet.loaded)} loaded` : 'Gift card ledger'}</div>
      </div>
    `;
  }

  // 3. Compact CRED-style Mini Credit Card Strip (smaller horizontal gradient cards)
  const activeCards = [...ccSummaries].filter(c => c.billedSpend > 0 || c.milestoneTargets?.length > 0).sort((x, y) => y.billedSpend - x.billedSpend).slice(0, 6);
  const ccStripEl = document.getElementById('homeCcStrip');
  if (ccStripEl) {
    if (activeCards.length > 0) {
      ccStripEl.style.display = 'flex';
      ccStripEl.innerHTML = activeCards.map(c => {
        const hasMs = c.milestoneTargets && c.milestoneTargets.length > 0;
        const pct = hasMs ? c.milestonePct : (c.limit > 0 ? Math.min((c.billedSpend / c.limit) * 100, 100) : 0);
        const subTxt = hasMs
          ? (c.allMilestonesHit ? '🎯 Milestone hit' : `${fmtShortINR(c.milestoneRemaining)} to ${fmtShortINR(c.nextMilestoneTarget)}`)
          : (c.hasGeneratedUnpaidBill ? `Due ${ordinal(c.dueDay)}` : `•••• ${c.last4}`);
        return `
          <div class="mini-cc-tile" style="background:${c.brand.grad};" onclick="filterByCard('${escapeJs(c.last4)}','${escapeJs(c.cycleFrom)}','${escapeJs(c.cycleTo)}')">
            <div class="mini-cc-name">${escapeHtml(c.nickname)}</div>
            <div class="mini-cc-amt">${fmt(c.billedSpend)}</div>
            <div class="mini-cc-sub">${escapeHtml(subTxt)}</div>
            ${pct > 0 ? `<div class="mini-cc-bar"><div style="width:${Math.max(pct, 5).toFixed(0)}%;"></div></div>` : ''}
          </div>
        `;
      }).join('');
    } else {
      ccStripEl.style.display = 'none';
    }
  }

  // 4. Day-Grouped Icon Recent Transactions (Last 6)
  const recent6 = scoped
    .filter(t => !t.duplicateOf && (t.countsAsSpend || t.kind === 'reimbursement' || t.kind === 'income'))
    .sort((x, y) => y.timestamp.localeCompare(x.timestamp))
    .slice(0, 6);

  let lastDay = '';
  document.getElementById('recentTxList').innerHTML = recent6.map(t => {
    const cColor = getCategoryColor(t.category);
    const dayHdr = t.date !== lastDay ? `<div class="tx-day-hdr">${escapeHtml(formatDayHeading(t.date))}</div>` : '';
    lastDay = t.date;
    return `
      ${dayHdr}
      <div class="mini-tx" onclick="openEditModal('${t.id}')">
        <div class="tx-ico-badge" style="background:${cColor}1f;color:${cColor};">${getCategoryIcon(t.category)}</div>
        <div class="mini-tx-left">
          <div class="mini-tx-name">${escapeHtml(t.place)}</div>
          <div class="mini-tx-meta">
            <span style="color:${cColor};font-weight:600;">${escapeHtml(t.category)}</span>
            <span>•</span>
            <span>${escapeHtml(t.timeDisplay)}</span>
          </div>
          ${t.swiggyItems ? `<div class="mini-tx-items">🛍️ ${escapeHtml(t.swiggyItems)}</div>` : ''}
        </div>
        <div class="mini-tx-amt ${t.drcr === 'CR' ? 'amt-cr' : ''}">
          ${t.drcr === 'CR' ? '+' : ''}${fmt(t.amount)}
        </div>
      </div>
    `;
  }).join('') || '<p style="color:var(--muted);font-size:12.5px;">No transactions in this period.</p>';

  // Populate Insights Modal (1-tap away!)
  const topCat = a.byCategory[0];
  const topMerch = a.allMerchants[0];
  const freqMerch = a.mostFrequentMerchant;
  const bigTx = a.biggestTx;
  document.getElementById('highlightGrid').innerHTML = `
    <div class="highlight-card" onclick="closeInsights(); ${topCat ? `openCategoryInBreakdown('${escapeJs(topCat.category)}')` : ''}">
      <div class="hl-kicker">Top Category</div>
      <div class="hl-main">${topCat ? escapeHtml(topCat.category) : '—'}</div>
      <div class="hl-sub">${topCat ? `${fmt(topCat.amount)} (${topCat.pct.toFixed(1)}%)` : 'No data'}</div>
    </div>
    <div class="highlight-card" onclick="closeInsights(); ${topMerch ? `filterByMerchant('${escapeJs(topMerch.merchant)}')` : ''}">
      <div class="hl-kicker">Top Merchant</div>
      <div class="hl-main">${topMerch ? escapeHtml(topMerch.merchant) : '—'}</div>
      <div class="hl-sub">${topMerch ? `${fmt(topMerch.amount)} (${topMerch.count}x)` : 'No data'}</div>
    </div>
    <div class="highlight-card" onclick="closeInsights(); ${freqMerch ? `filterByMerchant('${escapeJs(freqMerch.merchant)}')` : ''}">
      <div class="hl-kicker">Most Frequent</div>
      <div class="hl-main">${freqMerch ? escapeHtml(freqMerch.merchant) : '—'}</div>
      <div class="hl-sub">${freqMerch ? `${freqMerch.count}x • ${fmt(freqMerch.amount)}` : 'No data'}</div>
    </div>
    <div class="highlight-card" onclick="closeInsights(); ${bigTx ? `filterByMerchant('${escapeJs(bigTx.merchantKey)}')` : ''}">
      <div class="hl-kicker">Biggest Spend</div>
      <div class="hl-main">${bigTx ? escapeHtml(bigTx.place) : '—'}</div>
      <div class="hl-sub">${bigTx ? `${fmt(bigTx.amount)} on ${bigTx.date}` : 'No data'}</div>
    </div>
  `;

  // Merge live Credit Card milestone & due-date nudges into Insights
  const ccRecs = [];
  for (const c of ccSummaries) {
    const label = c.hasNickname ? c.nickname : c.account;
    if (c.hasGeneratedUnpaidBill && c.daysUntilDue !== null && c.daysUntilDue <= 7) {
      ccRecs.push({
        type: 'warn',
        action: 'wallets',
        title: `${label} bill due ${c.daysUntilDue === 0 ? 'TODAY' : c.daysUntilDue === 1 ? 'TOMORROW' : `in ${c.daysUntilDue}d`} (${ordinal(c.dueDay)})`,
        detail: `Current cycle billed: ${fmt(c.billedSpend)}${c.lastStatementDue > 0 ? ` • Statement due: ${fmt(c.lastStatementDue)}` : ''}.`
      });
    }
    if (c.milestoneTarget > 0) {
      if (c.milestoneRemaining === 0) {
        ccRecs.push({
          type: 'fix',
          action: 'wallets',
          title: `🎯 ${label} hit ${fmt(c.milestoneTarget)} ${c.milestoneShortTag} milestone!`,
          detail: `Spent ${fmt(c.milestoneSpend)} in ${c.milestoneLabel}.`
        });
      } else if (c.milestonePct >= 60) {
        ccRecs.push({
          type: 'insight',
          action: 'wallets',
          title: `${label} is ${Math.round(c.milestonePct)}% toward ${fmt(c.milestoneTarget)} milestone`,
          detail: `${fmt(c.milestoneRemaining)} left to hit your ${c.milestoneShortTag} target (${c.milestoneLabel}).`
        });
      }
    }
  }
  const allRecs = [...ccRecs, ...(a.recommendations || [])];

  document.getElementById('recCountBadge').textContent = String(allRecs.length);
  document.getElementById('recList').innerHTML = allRecs.length
    ? allRecs.map(r => {
        const clickAttr = (r.action === 'uncat' || r.action === 'unsure')
          ? `style="cursor:pointer;" onclick="closeInsights(); filterByUnsure()"`
          : r.action === 'wallets'
            ? `style="cursor:pointer;" onclick="closeInsights(); switchTab('wallets')"`
            : '';
        return `
          <div class="rec-item ${r.type}" ${clickAttr}>
            <div class="rec-title">${escapeHtml(r.title)}</div>
            <div class="rec-detail">${escapeHtml(r.detail)}</div>
          </div>
        `;
      }).join('')
    : '<p style="font-size:13px;color:var(--muted);">Everything looks clean! No anomalies detected.</p>';

  document.getElementById('insightsExtraStats').textContent =
    `Sub-₹500: ${fmt(a.sub500Total)} (${a.sub500Count} txns) • Excluded CC Bills: ${fmt(a.totalExcludedCC)} • Transfers: ${fmt(a.totalExcludedTransfers)}`;

  // 5. Monarch-style Compact Mini Donut + Top 5 Categories on Home
  const topCats = a.byCategory.slice(0, 5);
  if (topCats.length > 0 && a.totalSpend > 0) {
    const r = 30;
    const circ = 2 * Math.PI * r;
    let off = 0;
    const slices = a.byCategory.map(c => {
      const dash = (c.amount / a.totalSpend) * circ;
      const el = `<circle cx="44" cy="44" r="${r}" fill="none" stroke="${getCategoryColor(c.category)}" stroke-width="12" stroke-dasharray="${dash.toFixed(1)} ${(circ - dash).toFixed(1)}" stroke-dashoffset="${(-off).toFixed(1)}"></circle>`;
      off += dash;
      return el;
    }).join('');
    document.getElementById('categoryBars').innerHTML = `
      <div class="home-donut-wrap">
        <svg viewBox="0 0 88 88" width="88" height="88" style="transform:rotate(-90deg);flex-shrink:0;cursor:pointer;" onclick="switchTab('breakdown')">
          <circle cx="44" cy="44" r="${r}" fill="none" stroke="var(--surface-2)" stroke-width="12"></circle>
          ${slices}
        </svg>
        <div class="home-donut-legend">
          ${topCats.map(c => `
            <div class="home-cat-row" onclick="filterByCategory('${escapeJs(c.category)}')">
              <span class="home-cat-left">
                <span style="width:8px;height:8px;border-radius:50%;background:${getCategoryColor(c.category)};flex-shrink:0;"></span>
                <span class="home-cat-name">${escapeHtml(c.category)}</span>
              </span>
              <span style="white-space:nowrap;color:var(--muted);"><strong style="color:var(--text);">${fmt(c.amount)}</strong> (${c.pct.toFixed(0)}%)</span>
            </div>
          `).join('')}
        </div>
      </div>
    `;
  } else {
    document.getElementById('categoryBars').innerHTML = '<p style="color:var(--muted);font-size:13px;">No spend data.</p>';
  }
}

function closeInsights() {
  document.getElementById('insightsModal').classList.remove('open');
}

function filterByUnsure() {
  pushNavHistory();
  document.getElementById('searchInput').value = '';
  document.getElementById('categoryFilter').value = 'ALL';
  document.getElementById('bankFilter').value = 'ALL';
  document.getElementById('kindFilter').value = 'UNSURE';
  document.querySelectorAll('#quickChips .chip').forEach(c => c.classList.toggle('active', c.dataset.chip === 'UNSURE'));
  switchTab('transactions', { skipHistory: true });
  renderTransactions(getScopedTransactions());
}

function filterByCategory(cat) {
  pushNavHistory();
  document.getElementById('categoryFilter').value = cat;
  document.getElementById('kindFilter').value = 'SPEND';
  switchTab('transactions', { skipHistory: true });
  renderTransactions(getScopedTransactions());
}

function filterByBank(bank) {
  pushNavHistory();
  document.getElementById('bankFilter').value = bank;
  document.getElementById('kindFilter').value = 'SPEND';
  switchTab('transactions', { skipHistory: true });
  renderTransactions(getScopedTransactions());
}

function filterByMerchant(merchant) {
  pushNavHistory();
  document.getElementById('searchInput').value = merchant;
  document.getElementById('kindFilter').value = 'SPEND';
  document.getElementById('categoryFilter').value = 'ALL';
  document.getElementById('bankFilter').value = 'ALL';
  switchTab('transactions', { skipHistory: true });
  renderTransactions(getScopedTransactions());
}

function filterByDay(dateStr) {
  pushNavHistory();
  document.getElementById('searchInput').value = '';
  document.getElementById('kindFilter').value = 'SPEND';
  document.getElementById('categoryFilter').value = 'ALL';
  document.getElementById('bankFilter').value = 'ALL';
  switchTab('transactions', { skipHistory: true });
  // Put date into search? Search checks place/account/category/note, so let's also allow date in search!
  document.getElementById('searchInput').value = dateStr;
  renderTransactions(getScopedTransactions());
}

function openCategoryInBreakdown(cat) {
  pushNavHistory();
  selectedDrilldownCategory = cat;
  switchTab('breakdown', { skipHistory: true });
  if (lastAnalytics) renderBreakdown(lastAnalytics);
}

// =========================================================================
// Breakdown & Merchants Tab Rendering
// =========================================================================
function renderBreakdown(a) {
  const fmt = SpendEngine.fmtINR;
  const cats = a.byCategory || [];

  // Default drilldown to top category
  if (!selectedDrilldownCategory || !a.categoryDetails[selectedDrilldownCategory]) {
    selectedDrilldownCategory = cats[0]?.category || null;
  }

  // 1. SVG Donut Chart
  const r = 74;
  const c = 2 * Math.PI * r;
  let offset = 0;
  const circles = cats.map((item) => {
    const frac = a.totalSpend ? item.amount / a.totalSpend : 0;
    const dash = Math.max(frac * c, 0);
    const color = getCategoryColor(item.category);
    const active = item.category === selectedDrilldownCategory;
    const el = `<circle cx="105" cy="105" r="${r}" fill="none" stroke="${color}" stroke-width="${active ? 30 : 24}"
      stroke-dasharray="${dash} ${c - dash}" stroke-dashoffset="${-offset}"
      style="cursor:pointer;transition:stroke-width 0.15s;" onclick="selectDrilldown('${escapeJs(item.category)}')"></circle>`;
    offset += dash;
    return el;
  }).join('');

  document.getElementById('donutChartBox').innerHTML = `
    <svg viewBox="0 0 210 210" width="210" height="210" style="transform:rotate(-90deg);">
      <circle cx="105" cy="105" r="${r}" fill="none" stroke="var(--surface-2)" stroke-width="24"></circle>
      ${circles}
    </svg>
    <div class="donut-center">
      <span class="donut-center-lbl">Total Spend</span>
      <span class="donut-center-val">${fmt(a.totalSpend)}</span>
    </div>
  `;

  document.getElementById('donutLegend').innerHTML = cats.map((item) => `
    <div class="legend-row ${item.category === selectedDrilldownCategory ? 'active' : ''}" onclick="selectDrilldown('${escapeJs(item.category)}')">
      <div class="legend-left">
        <span class="legend-dot" style="background:${getCategoryColor(item.category)};"></span>
        <span class="legend-name">${escapeHtml(item.category)}</span>
      </div>
      <span style="white-space:nowrap;color:var(--muted);">${fmt(item.amount)} (${item.pct.toFixed(1)}%)</span>
    </div>
  `).join('') || '<p style="color:var(--muted);font-size:13px;">No spend data yet.</p>';

  // 2. Category Drilldown Panel (defaults to showing ALL transactions in that category!)
  const ddTitle = document.getElementById('drilldownTitle');
  const ddBtn = document.getElementById('drilldownViewTxBtn');
  const ddBody = document.getElementById('drilldownBody');
  if (selectedDrilldownCategory && a.categoryDetails[selectedDrilldownCategory]) {
    const det = a.categoryDetails[selectedDrilldownCategory];
    const catColor = getCategoryColor(selectedDrilldownCategory);
    ddTitle.textContent = `${selectedDrilldownCategory} — ${fmt(det.total)} (${det.count})`;
    ddBtn.style.display = 'inline-block';
    ddBtn.textContent = 'Open in Spends →';
    ddBtn.onclick = () => filterByCategory(selectedDrilldownCategory);

    const mList = Object.values(det.merchants).sort((x, y) => y.amount - x.amount);
    const maxM = mList[0]?.amount || 1;
    const catTxs = (lastScoped || [])
      .filter(t => !t.duplicateOf && t.countsAsSpend && t.category === selectedDrilldownCategory)
      .sort((x, y) => y.timestamp.localeCompare(x.timestamp));

    const bankChips = Object.entries(det.banks)
      .sort((x, y) => y[1] - x[1])
      .map(([b, amt]) => `<span class="kpi-badge badge-muted" style="margin-right:5px;">${escapeHtml(b)}: ${fmt(amt)}</span>`)
      .join('');

    const toggleHtml = `
      <div class="cc-mode-pills" style="margin-bottom:10px;">
        <button class="cc-pill ${drilldownViewMode === 'tx' ? 'active' : ''}" onclick="setDrilldownMode('tx')">Transactions (${catTxs.length})</button>
        <button class="cc-pill ${drilldownViewMode === 'merchants' ? 'active' : ''}" onclick="setDrilldownMode('merchants')">By Merchant (${mList.length})</button>
      </div>
    `;

    const contentHtml = drilldownViewMode === 'tx'
      ? `<div class="mini-tx-list" style="max-height:420px;overflow-y:auto;padding-right:2px;">
          ${catTxs.map(t => `
            <div class="mini-tx" style="border-left:3.5px solid ${catColor};padding-left:10px;" onclick="openEditModal('${t.id}')">
              <div class="mini-tx-left">
                <div class="mini-tx-name">${escapeHtml(t.place)}</div>
                <div class="mini-tx-meta">
                  <span>${t.date.slice(5)} ${escapeHtml(t.timeDisplay)}</span>
                  <span>•</span>
                  <span>${escapeHtml(t.account)}</span>
                </div>
                ${t.swiggyItems ? `<div class="mini-tx-items">🛍️ ${escapeHtml(t.swiggyItems)}</div>` : ''}
              </div>
              <div class="mini-tx-amt">${fmt(t.amount)}</div>
            </div>
          `).join('') || '<p style="color:var(--muted);font-size:12.5px;">No transactions in this category.</p>'}
        </div>`
      : `<div class="bar-list">
          ${mList.slice(0, 12).map(m => `
            <div class="bar-item" onclick="filterByMerchant('${escapeJs(m.merchant)}')">
              <div class="bar-row">
                <span class="bar-label">${escapeHtml(m.merchant)} <span style="color:var(--muted);font-weight:400;">(${m.count}x)</span></span>
                <span class="bar-val">${fmt(m.amount)}</span>
              </div>
              <div class="bar-track">
                <div class="bar-fill" style="width:${(m.amount / maxM) * 100}%;background:${catColor};"></div>
              </div>
            </div>
          `).join('')}
        </div>`;

    ddBody.innerHTML = `
      <div style="margin-bottom:10px;">${bankChips}</div>
      ${toggleHtml}
      ${contentHtml}
    `;
  } else {
    ddTitle.textContent = 'Category Drilldown';
    ddBtn.style.display = 'none';
    ddBody.innerHTML = 'Tap any category above to see all its transactions.';
  }

  // 3. Daily Spend Timeline
  const days = a.byDay || [];
  const maxDay = Math.max(...days.map(d => d.amount), 1);
  document.getElementById('dailyChart').innerHTML = days.map(d => {
    const pct = Math.max((d.amount / maxDay) * 100, 4);
    const shortAmt = d.amount >= 1000 ? `${(d.amount / 1000).toFixed(1)}k` : Math.round(d.amount);
    return `
      <div class="day-col" title="${d.date}: ${fmt(d.amount)}" onclick="filterByDay('${d.date}')">
        <span class="day-amt">${shortAmt}</span>
        <div class="day-bar" style="height:${pct * 0.72}%;"></div>
        <span class="day-lbl">${d.date.slice(5)}</span>
      </div>
    `;
  }).join('') || '<p style="color:var(--muted);font-size:13px;">No daily data yet.</p>';

  // 4. Where Each Bank / Card Is Used Most
  document.getElementById('bankUsageGrid').innerHTML = (a.bankTopCategories || []).map(b => `
    <div class="bank-usage-card">
      <div class="bank-usage-head">
        <span>${escapeHtml(b.bank)}</span>
        <span style="color:var(--accent);">${fmt(b.total)}</span>
      </div>
      ${b.topCats.map(c => `
        <div class="bank-cat-line">
          <span>${escapeHtml(c.category)}</span>
          <span>${fmt(c.amount)} (${Math.round(c.pct)}%)</span>
        </div>
      `).join('')}
    </div>
  `).join('') || '<p style="color:var(--muted);font-size:13px;">No bank breakdown yet.</p>';

  // 5. All Merchants Leaderboard
  const mCatSel = document.getElementById('merchantCatFilter');
  const prevMCat = mCatSel.value;
  mCatSel.innerHTML = '<option value="ALL">All Categories</option>' +
    cats.map(c => `<option value="${escapeHtml(c.category)}">${escapeHtml(c.category)}</option>`).join('');
  if (cats.some(c => c.category === prevMCat)) mCatSel.value = prevMCat;

  renderMerchantsLeaderboard();
}

function setDrilldownMode(mode) {
  drilldownViewMode = mode;
  if (lastAnalytics) renderBreakdown(lastAnalytics);
}

function selectDrilldown(cat) {
  selectedDrilldownCategory = cat;
  drilldownViewMode = 'tx';
  if (lastAnalytics) renderBreakdown(lastAnalytics);
  const ddCard = document.getElementById('drilldownTitle')?.closest('.card');
  if (ddCard && document.body.classList.contains('mobile-view')) {
    ddCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

function renderMerchantsLeaderboard() {
  if (!lastAnalytics) return;
  const fmt = SpendEngine.fmtINR;
  const q = (document.getElementById('merchantSearch')?.value || '').trim().toLowerCase();
  const catF = document.getElementById('merchantCatFilter')?.value || 'ALL';
  const sortBy = document.getElementById('merchantSort')?.value || 'amount';

  const list = [...(lastAnalytics.allMerchants || [])]
    .filter(m => {
      if (catF !== 'ALL' && m.category !== catF) return false;
      if (q && !`${m.merchant} ${m.category} ${m.banks.join(' ')}`.toLowerCase().includes(q)) return false;
      return true;
    })
    .sort((a, b) => (b[sortBy] || 0) - (a[sortBy] || 0));

  const visible = list.slice(0, merchantRenderLimit);
  const moreRow = list.length > merchantRenderLimit
    ? `<tr><td colspan="7" style="text-align:center;padding:12px;"><button class="btn btn-sm" onclick="merchantRenderLimit += 50; renderMerchantsLeaderboard();">Show more (${visible.length} of ${list.length})</button></td></tr>`
    : '';

  document.getElementById('allMerchantsBody').innerHTML = visible.map(m => `
    <tr style="cursor:pointer;" onclick="filterByMerchant('${escapeJs(m.merchant)}')">
      <td class="mob-primary">
        <div class="mob-row1">
          <strong class="mob-merchant">${escapeHtml(m.merchant)}</strong>
          <span class="mob-amt">${fmt(m.amount)}</span>
        </div>
        <div class="mob-row2">
          <span>${m.count} visits • avg ${fmt(m.avg)} • ${m.pct.toFixed(1)}%</span>
          ${catBadgeHtml(m.category)}
        </div>
      </td>
      <td class="desk-only">${catBadgeHtml(m.category)}</td>
      <td class="desk-only" style="font-size:12px;color:var(--muted);">${escapeHtml(m.banks.join(', '))}</td>
      <td class="desk-only">${m.count}</td>
      <td class="desk-only amt">${fmt(m.avg)}</td>
      <td class="desk-only amt">${fmt(m.amount)}</td>
      <td class="desk-only amt" style="color:var(--muted);">${m.pct.toFixed(1)}%</td>
    </tr>
  `).join('') + moreRow || '<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:20px;">No merchants match.</td></tr>';
}

// =========================================================================
// Transactions Table Rendering
// =========================================================================
let bulkMode = false;
const bulkSelectedIds = new Set();

function updateBulkBarUI() {
  const bar = document.getElementById('bulkActionBar');
  const lbl = document.getElementById('bulkCountLabel');
  const btn = document.getElementById('bulkToggleBtn');
  if (btn) btn.classList.toggle('active', bulkMode);
  if (!bar) return;
  bar.style.display = bulkMode ? 'block' : 'none';
  if (lbl) lbl.textContent = `${bulkSelectedIds.size} selected`;
  const catSel = document.getElementById('bulkCategorySelect');
  if (catSel && !catSel.options.length) {
    catSel.innerHTML = SpendEngine.DEFAULT_CATEGORIES.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  }
}

function toggleBulkMode(forceVal) {
  bulkMode = typeof forceVal === 'boolean' ? forceVal : !bulkMode;
  if (!bulkMode) bulkSelectedIds.clear();
  updateBulkBarUI();
  renderTransactions(lastScoped);
}

function toggleTxSelect(txId) {
  if (bulkSelectedIds.has(txId)) bulkSelectedIds.delete(txId);
  else bulkSelectedIds.add(txId);
  updateBulkBarUI();
  renderTransactions(lastScoped);
}

function bulkDeleteSelected() {
  if (!bulkSelectedIds.size) return showToast('Select at least 1 transaction.');
  const count = bulkSelectedIds.size;
  if (!confirm(`Remove ${count} selected transaction(s)?\n\nThey won't return on future syncs.`)) return;
  const ids = [...bulkSelectedIds];
  const idSet = new Set(ids);
  state.rawTransactions = state.rawTransactions.filter(t => !idSet.has(t.id));
  state.transactions = state.transactions.filter(t => !idSet.has(t.id));
  if (!Array.isArray(state.deletedTxIds)) state.deletedTxIds = [];
  for (const id of ids) {
    if (!state.deletedTxIds.includes(id)) state.deletedTxIds.push(id);
  }
  bulkSelectedIds.clear();
  bulkMode = false;
  updateBulkBarUI();
  renderAll();
  setTimeout(() => saveState(), 0);
  showToast(`Removed ${count} transaction(s) ✓`);
}

function bulkExcludeSelected() {
  if (!bulkSelectedIds.size) return showToast('Select at least 1 transaction.');
  const count = bulkSelectedIds.size;
  for (const raw of state.rawTransactions) {
    if (bulkSelectedIds.has(raw.id)) {
      raw.kind = 'excluded';
      raw.manualOverride = true;
      raw.kindReason = 'Excluded by user (bulk)';
    }
  }
  bulkSelectedIds.clear();
  bulkMode = false;
  updateBulkBarUI();
  reclassifyAndRender();
  setTimeout(() => saveState(), 0);
  showToast(`Excluded ${count} transaction(s) ✓`);
}

function bulkCategorizeSelected() {
  if (!bulkSelectedIds.size) return showToast('Select at least 1 transaction.');
  const cat = document.getElementById('bulkCategorySelect')?.value;
  if (!cat) return;
  const count = bulkSelectedIds.size;
  for (const raw of state.rawTransactions) {
    if (bulkSelectedIds.has(raw.id)) {
      raw.category = cat;
      raw.manualOverride = true;
    }
  }
  bulkSelectedIds.clear();
  bulkMode = false;
  updateBulkBarUI();
  reclassifyAndRender();
  setTimeout(() => saveState(), 0);
  showToast(`Updated ${count} transaction(s) to ${cat} ✓`);
}

function renderTransactions(scoped) {
  // Update dynamic filter dropdowns
  const catSel = document.getElementById('categoryFilter');
  const bankSel = document.getElementById('bankFilter');
  const prevCat = catSel.value;
  const prevBank = bankSel.value;

  const cats = [...new Set(scoped.map(t => t.category))].sort();
  const banks = [...new Set(scoped.map(t => t.bank))].sort();
  catSel.innerHTML = '<option value="ALL">All Categories</option>' + cats.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  bankSel.innerHTML = '<option value="ALL">All Banks / Wallets</option>' + banks.map(b => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`).join('');
  if (cats.includes(prevCat)) catSel.value = prevCat;
  if (banks.includes(prevBank)) bankSel.value = prevBank;

  const q = document.getElementById('searchInput').value.trim().toLowerCase();
  const kindF = document.getElementById('kindFilter').value;
  const catF = catSel.value;
  const bankF = bankSel.value;
  const sourceF = document.getElementById('sourceFilter').value;
  const amtF = document.getElementById('amountFilter').value;
  const sortF = document.getElementById('txSort').value;

  const unsureCount = scoped.filter(t => !t.duplicateOf && t.countsAsSpend && (t.needsReview || t.category === 'UNCATEGORIZED')).length;
  const unsureBtn = document.getElementById('unsureChipBtn');
  if (unsureBtn) unsureBtn.textContent = unsureCount > 0 ? `🤔 Unsure (${unsureCount})` : '🤔 Unsure';

  const filtered = scoped.filter(t => {
    // Hide merged duplicates from All / Real Spends / Excluded — only show them under Flagged / Duplicates
    if (t.duplicateOf && kindF !== 'DUPS') return false;
    if (kindF === 'SPEND' && !t.countsAsSpend) return false;
    if (kindF === 'UNSURE' && !(t.countsAsSpend && !t.duplicateOf && (t.needsReview || t.category === 'UNCATEGORIZED'))) return false;
    if (kindF === 'EXCLUDED' && t.countsAsSpend) return false;
    if (kindF === 'DUPS' && !(t.duplicateOf || t.flags.length > 0)) return false;
    if (!['ALL', 'SPEND', 'UNSURE', 'EXCLUDED', 'DUPS'].includes(kindF) && t.kind !== kindF) return false;
    if (catF !== 'ALL' && t.category !== catF) return false;
    if (bankF !== 'ALL' && t.bank !== bankF) return false;
    if (sourceF !== 'ALL' && !t.sources.includes(sourceF)) return false;
    if (amtF === 'UNDER_500' && t.amount >= 500) return false;
    if (amtF === '500_2000' && (t.amount < 500 || t.amount > 2000)) return false;
    if (amtF === '2000_10000' && (t.amount < 2000 || t.amount > 10000)) return false;
    if (amtF === 'OVER_10000' && t.amount <= 10000) return false;
    if (q) {
      const hay = `${t.date} ${t.place} ${t.account} ${t.category} ${t.note} ${t.kindReason} ${t.swiggyItems || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }).sort((a, b) => {
    if (sortF === 'DATE_ASC') return a.timestamp.localeCompare(b.timestamp);
    if (sortF === 'AMT_DESC') return b.amount - a.amount;
    if (sortF === 'AMT_ASC') return a.amount - b.amount;
    return b.timestamp.localeCompare(a.timestamp);
  });

  const visibleTx = filtered.slice(0, txRenderLimit);
  const moreTxRow = filtered.length > txRenderLimit
    ? `<tr><td colspan="7" style="text-align:center;padding:12px;"><button class="btn" onclick="txRenderLimit += 50; renderTransactions(lastScoped);">Load 50 more (showing ${visibleTx.length} of ${filtered.length})</button></td></tr>`
    : '';

  const tbody = document.getElementById('txTableBody');
  tbody.innerHTML = visibleTx.map(t => {
    const statusBadge = getStatusBadge(t);
    const flagsHtml = t.flags.map(f => `<span class="kpi-badge badge-amber" style="margin-left:4px;">${escapeHtml(f)}</span>`).join('');
    const srcBadge = t.sources.includes('gmail')
      ? `<span class="kpi-badge badge-purple" style="margin-left:4px;">Gmail</span>`
      : '';
    const hasItems = Boolean(t.swiggyItems || /^Items/i.test(t.note || ''));
    const subNote = t.swiggyItems ? `🛍️ ${t.swiggyItems}` : (t.kindReason || t.note || '');
    const amtFormatted = `${t.drcr === 'CR' ? '+' : ''}${SpendEngine.fmtINR(t.amount)}`;
    const cColor = getCategoryColor(t.category);
    const isSel = bulkSelectedIds.has(t.id);
    const rowClick = bulkMode
      ? `toggleTxSelect('${t.id}')`
      : `if(document.body.classList.contains('mobile-view')) openEditModal('${t.id}')`;
    const checkHtml = bulkMode
      ? `<input type="checkbox" ${isSel ? 'checked' : ''} style="margin-right:6px;accent-color:var(--accent);" onclick="event.stopPropagation(); toggleTxSelect('${t.id}')" />`
      : '';
    return `
      <tr class="${t.countsAsSpend ? '' : 'excluded-row'} tx-row" style="border-left:4px solid ${isSel ? 'var(--accent)' : cColor};${isSel ? 'background:rgba(108,140,255,0.12);' : ''}" onclick="${rowClick}">
        <td class="desk-only" style="white-space:nowrap;border-left:3.5px solid ${cColor};">
          <div>${checkHtml}${t.date}</div>
          <div style="font-size:11px;color:var(--muted);">${escapeHtml(t.timeDisplay)}</div>
        </td>
        <td class="mob-primary">
          <div class="mob-row1">
            <div class="mob-merchant">${checkHtml}<strong>${escapeHtml(t.place)}</strong></div>
            <span class="mob-amt ${t.drcr === 'CR' ? 'amt-cr' : ''}">${amtFormatted}</span>
          </div>
          <div class="mob-row2">
            <span class="mob-meta">${t.date.slice(5)} ${escapeHtml(t.timeDisplay)}</span>
            ${catBadgeHtml(t.category)}
          </div>
          ${subNote ? `<div class="mob-note ${hasItems ? 'has-items' : ''}">${escapeHtml(subNote)}</div>` : ''}
        </td>
        <td class="desk-only">${escapeHtml(t.account)}</td>
        <td class="desk-only">${catBadgeHtml(t.category)}</td>
        <td class="desk-only">${statusBadge}</td>
        <td class="desk-only amt ${t.drcr === 'CR' ? 'amt-cr' : ''}">${amtFormatted}</td>
        <td class="desk-only">
          <button class="btn btn-sm" onclick="event.stopPropagation(); openEditModal('${t.id}')">Edit</button>
        </td>
      </tr>
    `;
  }).join('') + moreTxRow || '<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:24px;">No matching transactions.</td></tr>';
}

function getStatusBadge(t) {
  if (t.duplicateOf) return '<span class="kpi-badge badge-amber">Duplicate</span>';
  switch (t.kind) {
    case 'expense': return '<span class="kpi-badge badge-green">Spend</span>';
    case 'wallet_spend': return t.countsAsSpend
      ? '<span class="kpi-badge badge-green">Wallet Spend</span>'
      : '<span class="kpi-badge badge-muted">Wallet Drawdown</span>';
    case 'wallet_topup': return t.countsAsSpend
      ? '<span class="kpi-badge badge-green">Voucher Spend</span>'
      : '<span class="kpi-badge badge-purple">Wallet Top-up</span>';
    case 'wallet_credit_mirror': return '<span class="kpi-badge badge-muted">Wallet Mirror</span>';
    case 'cc_bill': return '<span class="kpi-badge badge-amber">CC Bill (Excl)</span>';
    case 'transfer': return '<span class="kpi-badge badge-muted">Transfer (Excl)</span>';
    case 'refund': return '<span class="kpi-badge badge-green">Refund</span>';
    case 'reimbursement': return '<span class="kpi-badge badge-green">Splitwise Back (-Spend)</span>';
    case 'income': return '<span class="kpi-badge badge-green">Income</span>';
    case 'verification': return '<span class="kpi-badge badge-muted">Check (Excl)</span>';
    default: return `<span class="kpi-badge badge-muted">${escapeHtml(t.kind)}</span>`;
  }
}

// =========================================================================
// Wallets & Gift Cards Tab
// =========================================================================
// =========================================================================
// Credit Cards & Due Dates Helper + Wallets & Family Tab
// =========================================================================
function daysUntilDayOfMonth(day) {
  if (!day || day < 1 || day > 31) return null;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let target = new Date(now.getFullYear(), now.getMonth(), Math.min(day, 28));
  // Clamp to actual month end if day is 29-31
  const lastDayThisMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  target = new Date(now.getFullYear(), now.getMonth(), Math.min(day, lastDayThisMonth));
  if (target < today) {
    const lastDayNextMonth = new Date(now.getFullYear(), now.getMonth() + 2, 0).getDate();
    target = new Date(now.getFullYear(), now.getMonth() + 1, Math.min(day, lastDayNextMonth));
  }
  return Math.round((target - today) / 86400000);
}

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function isRealCreditCardAccount(acct) {
  if (!acct) return false;
  if (!/credit/i.test(acct)) return false;
  if (/debit|fastag|wallet|swiggy|upi|savings/i.test(acct)) return false;
  // Require a 4- or 5-digit card suffix (5 digits for AmEx) so generic strings don't clutter the list
  return /(?:^|[^0-9])\d{4,5}\s*$/.test(acct);
}

function getCardBrandMeta(account) {
  const s = (account || '').toUpperCase();
  const last4 = account?.match(/(\d{4,5})\s*$/)?.[1] || '••••';
  if (s.includes('HDFC')) return { bank: 'HDFC Bank', last4, color: '#2563eb', grad: 'linear-gradient(135deg,#2563eb,#1d4ed8)' };
  if (s.includes('ICICI')) return { bank: 'ICICI Bank', last4, color: '#f59e0b', grad: 'linear-gradient(135deg,#f59e0b,#d97706)' };
  if (s.includes('BOB')) return { bank: 'BOBCARD', last4, color: '#10b981', grad: 'linear-gradient(135deg,#10b981,#059669)' };
  if (s.includes('HSBC')) return { bank: 'HSBC India', last4, color: '#ef4444', grad: 'linear-gradient(135deg,#f43f5e,#dc2626)' };
  if (s.includes('SBI')) return { bank: 'SBI Card', last4, color: '#3b82f6', grad: 'linear-gradient(135deg,#3b82f6,#1e40af)' };
  if (s.includes('AXIS')) return { bank: 'Axis Bank', last4, color: '#db2777', grad: 'linear-gradient(135deg,#db2777,#9d174d)' };
  if (s.includes('IDFC')) return { bank: 'IDFC FIRST Bank', last4, color: '#8b5cf6', grad: 'linear-gradient(135deg,#8b5cf6,#6d28d9)' };
  if (s.includes('AU')) return { bank: 'AU Bank', last4, color: '#a855f7', grad: 'linear-gradient(135deg,#a855f7,#7e22ce)' };
  if (s.includes('DCB')) return { bank: 'DCB Bank', last4, color: '#06b6d4', grad: 'linear-gradient(135deg,#06b6d4,#0e7490)' };
  if (s.includes('AMEX')) return { bank: 'American Express', last4, color: '#0ea5e9', grad: 'linear-gradient(135deg,#0ea5e9,#0369a1)' };
  const bankWord = (account || 'Credit Card').replace(/\bcredit\b/i, '').replace(/\d{4}\s*$/, '').trim() || 'Credit Card';
  return { bank: bankWord, last4, color: '#6c8cff', grad: 'linear-gradient(135deg,#6c8cff,#4f46e5)' };
}

function toIsoDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function shortDateLabel(d) {
  return `${d.getDate()} ${MONTH_NAMES[d.getMonth()]}`;
}

function getBillingCycleRange(stmtDay, offset = 0) {
  return SpendEngine.getBillingCycleRange(stmtDay, offset);
}

function getMilestoneRange(period, annivMonth = 1, stmtDay = null, offset = 0) {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth(); // 0-indexed
  if (period === 'monthly') {
    const cyc = getBillingCycleRange(stmtDay, offset);
    if (cyc) return { ...cyc, shortTag: 'Cycle' };
    const s = new Date(y, m + offset, 1);
    const e = new Date(y, m + offset + 1, 0);
    return { from: toIsoDate(s), to: toIsoDate(e), label: `${MONTH_NAMES[s.getMonth()]} ${s.getFullYear()}`, shortTag: 'Monthly' };
  }
  if (period === 'quarterly') {
    const qStartM = Math.floor(m / 3) * 3 + offset * 3;
    const s = new Date(y, qStartM, 1);
    const e = new Date(y, qStartM + 3, 0);
    const qNum = Math.floor(s.getMonth() / 3) + 1;
    return { from: toIsoDate(s), to: toIsoDate(e), label: `Q${qNum} ${s.getFullYear()}`, shortTag: 'Quarterly' };
  }
  if (period === 'annual_fy') {
    const fyStartY = (m >= 3 ? y : y - 1) + offset;
    const s = new Date(fyStartY, 3, 1);
    const e = new Date(fyStartY + 1, 2, 31);
    return { from: toIsoDate(s), to: toIsoDate(e), label: `FY ${fyStartY}–${String(fyStartY + 1).slice(2)}`, shortTag: 'FY Annual' };
  }
  // annual_card (default): 12 months starting on 1st of anniversary month
  const startM = Math.max(0, Math.min(11, (parseInt(annivMonth, 10) || 1) - 1));
  const startY = (m >= startM ? y : y - 1) + offset;
  const s = new Date(startY, startM, 1);
  const e = new Date(startY + 1, startM, 0);
  return { from: toIsoDate(s), to: toIsoDate(e), label: `${MONTH_NAMES[startM]} ${startY} – ${MONTH_NAMES[e.getMonth()]} ${e.getFullYear()}`, shortTag: 'Annual' };
}

function filterByCard(last4OrAcct, fromDate = '', toDate = '') {
  pushNavHistory();
  document.getElementById('searchInput').value = last4OrAcct;
  document.getElementById('kindFilter').value = 'ALL';
  document.getElementById('categoryFilter').value = 'ALL';
  document.getElementById('bankFilter').value = 'ALL';
  if (fromDate && toDate) {
    document.getElementById('dateFrom').value = fromDate;
    document.getElementById('dateTo').value = toDate;
    document.getElementById('monthFilter').value = 'CUSTOM';
    document.getElementById('periodLabel').textContent = formatPeriodLabel('CUSTOM');
  }
  switchTab('transactions', { skipHistory: true });
  renderAll();
}

function computeCreditCardSummaries(scopedTx, offset = 0) {
  const hiddenSet = new Set(state.hiddenCards || []);
  const NON_CC_RE = /debit|fastag|wallet|swiggy|upi|savings|current|atm/i;
  const debitOnlyLast4 = new Set();
  const realCreditLast4 = new Set();
  for (const t of state.transactions || []) {
    const acct = String(t.account || '');
    const l4 = acct.match(/(\d{4,5})\s*$/)?.[1];
    if (!l4) continue;
    if (isRealCreditCardAccount(acct)) realCreditLast4.add(l4);
    else if (NON_CC_RE.test(acct)) debitOnlyLast4.add(l4);
  }
  const byLast4 = new Map();
  // Auto-discover only genuine credit cards with 4- or 5-digit suffixes
  for (const t of state.transactions || []) {
    if (!isRealCreditCardAccount(t.account)) continue;
    const last4 = t.account.match(/(\d{4,5})\s*$/)?.[1];
    if (!last4 || hiddenSet.has(last4)) continue;
    if (!byLast4.has(last4)) byLast4.set(last4, t.account);
  }
  for (const k of Object.keys(state.creditCards || {})) {
    if (NON_CC_RE.test(k)) continue;
    const last4 = k.match(/(\d{4,5})\s*$/)?.[1] || k;
    if (hiddenSet.has(last4)) continue;
    // Skip if this last4 only ever appeared as a debit/savings account and isn't explicitly a credit card
    if (debitOnlyLast4.has(last4) && !realCreditLast4.has(last4) && !/credit/i.test(k)) continue;
    if (!byLast4.has(last4)) byLast4.set(last4, k);
  }

  const activeAll = (state.transactions || []).filter(t => !t.duplicateOf);
  const activeScoped = (scopedTx || []).filter(t => !t.duplicateOf);

  const sumNetBilled = (txList) => {
    const dr = txList.filter(t => t.drcr === 'DR' && t.kind !== 'verification' && t.kind !== 'excluded').reduce((s, t) => s + t.amount, 0);
    const ref = txList.filter(t => t.kind === 'refund').reduce((s, t) => s + t.amount, 0);
    return Math.max(dr - ref, 0);
  };

  return [...byLast4.entries()].map(([last4, account]) => {
    const { cfg } = findCardConfig(account);
    const brand = getCardBrandMeta(account);
    const bankPrefix = (account || '').split(/\s+/)[0]?.toUpperCase() || '';
    const matchesCard = (t) => {
      if (t.account === account) return true;
      const acct = String(t.account || '');
      if (!acct.endsWith(last4)) return false;
      if (isRealCreditCardAccount(acct)) return true;
      if (/debit|fastag|wallet|swiggy|upi|savings/i.test(acct)) return false;
      return !!(bankPrefix && (acct.toUpperCase().startsWith(bankPrefix) || String(t.bank || '').toUpperCase() === bankPrefix));
    };

    const allCardTx = activeAll.filter(matchesCard);
    const scopedCardTx = activeScoped.filter(matchesCard);

    // Billing cycle spend: if Statement Day is configured, compute exact cycle spend (supports offset = -1, -2...)!
    const cycleRange = getBillingCycleRange(cfg.stmtDay, offset);
    const cycleTx = cycleRange
      ? allCardTx.filter(t => t.date >= cycleRange.from && t.date <= cycleRange.to)
      : scopedCardTx;

    const billedSpend = sumNetBilled(cycleTx);
    const paidAmount = cycleTx
      .filter(t => t.drcr === 'CR' && t.kind === 'cc_bill')
      .reduce((s, t) => s + t.amount, 0);
    const txCount = cycleTx.filter(t => t.drcr === 'DR' && t.kind !== 'verification').length;

    // All-time spend + distinct billing months (statement count)
    const allTimeSpend = sumNetBilled(allCardTx);
    const stmtMonths = new Set(
      allCardTx.filter(t => t.drcr === 'DR' && t.kind !== 'verification' && t.date).map(t => t.date.slice(0, 7))
    );

    // Spend-based milestone progress (supports single or multiple tiers, e.g. [400000, 500000, 750000])
    const milestonePeriod = cfg.milestonePeriod || 'annual_card';
    const annivMonth = cfg.anniversaryMonth || 1;
    const msRange = getMilestoneRange(milestonePeriod, annivMonth, cfg.stmtDay, offset);
    const msTx = allCardTx.filter(t => t.date >= msRange.from && t.date <= msRange.to);
    const milestoneSpend = sumNetBilled(msTx);
    const milestoneTxCount = msTx.filter(t => t.drcr === 'DR' && t.kind !== 'verification').length;
    const milestoneTargets = parseMilestoneTargets(cfg);
    const maxMilestoneTarget = milestoneTargets.length ? milestoneTargets[milestoneTargets.length - 1] : 0;
    const completedTiers = milestoneTargets.filter(t => milestoneSpend >= t).length;
    const nextMilestoneTarget = milestoneTargets.find(t => milestoneSpend < t) || maxMilestoneTarget;
    const milestoneTarget = nextMilestoneTarget;
    const milestonePct = maxMilestoneTarget > 0 ? Math.min((milestoneSpend / maxMilestoneTarget) * 100, 100) : 0;
    const nextTierPct = nextMilestoneTarget > 0 ? Math.min((milestoneSpend / nextMilestoneTarget) * 100, 100) : 0;
    const milestoneRemaining = nextMilestoneTarget > 0 ? Math.max(nextMilestoneTarget - milestoneSpend, 0) : 0;
    const allMilestonesHit = milestoneTargets.length > 0 && completedTiers === milestoneTargets.length;

    // Optional 2nd milestone (e.g. Quarterly ₹1.5L on Regalia Gold, or Monthly ₹10k on HSBC Live+)
    const subMilestoneTarget = Number(cfg.subMilestoneTarget) || 0;
    const subMilestonePeriod = cfg.subMilestonePeriod || 'quarterly';
    let subMilestone = null;
    if (subMilestoneTarget > 0) {
      const subRange = getMilestoneRange(subMilestonePeriod, annivMonth, cfg.stmtDay, offset);
      const subTx = allCardTx.filter(t => t.date >= subRange.from && t.date <= subRange.to);
      const subSpend = sumNetBilled(subTx);
      const subPct = Math.min((subSpend / subMilestoneTarget) * 100, 100);
      subMilestone = {
        spend: subSpend,
        target: subMilestoneTarget,
        pct: subPct,
        remaining: Math.max(subMilestoneTarget - subSpend, 0),
        hit: subSpend >= subMilestoneTarget,
        label: subRange.label,
        shortTag: subRange.shortTag
      };
    }

    const daysUntilDue = daysUntilDayOfMonth(cfg.dueDay);
    // Determine if a statement has actually generated (either captured statement email OR inside stmtDay..dueDay window)
    const todayDay = new Date().getDate();
    let inPostStmtWindow = false;
    if (cfg.stmtDay && cfg.dueDay) {
      inPostStmtWindow = cfg.stmtDay <= cfg.dueDay
        ? (todayDay >= cfg.stmtDay && todayDay <= cfg.dueDay)
        : (todayDay >= cfg.stmtDay || todayDay <= cfg.dueDay);
    }
    const hasRecentStmtEmail = !!(
      (cfg.lastStmtEmailDate && ((Date.now() - Date.parse(cfg.lastStmtEmailDate)) / 86400000) <= 32) ||
      ((cfg.lastStatementDue || 0) > 0 && !cfg.lastStmtEmailDate)
    );
    const statementGenerated = hasRecentStmtEmail || inPostStmtWindow;
    // The bill being paid during the post-statement window (stmtDay..dueDay) belongs to the PREVIOUS closed cycle!
    const billCycleRange = (cfg.stmtDay && offset === 0 && inPostStmtWindow)
      ? getBillingCycleRange(cfg.stmtDay, -1)
      : cycleRange;
    const billCycleTx = billCycleRange
      ? allCardTx.filter(t => t.date >= billCycleRange.from && t.date <= billCycleRange.to)
      : cycleTx;
    const billCycleSpend = sumNetBilled(billCycleTx);
    const payWin = billCycleRange ? SpendEngine.getBillPaymentWindow(billCycleRange, cfg.dueDay) : null;
    const billPaidAmount = payWin
      ? allCardTx
          .filter(t => t.drcr === 'CR' && t.kind === 'cc_bill' && t.date >= payWin.from && t.date <= payWin.to)
          .reduce((s, t) => s + t.amount, 0)
      : paidAmount;
    const effectivePaidAmount = Math.max(billPaidAmount, paidAmount);
    const billCycleKey = billCycleRange ? billCycleRange.from : (cycleRange ? cycleRange.from : new Date().toISOString().slice(0, 7));
    const billCycleLabel = billCycleRange
      ? billCycleRange.label
      : (cycleRange ? cycleRange.label : (document.getElementById('periodLabel')?.textContent || 'Current Period'));
    const cycleKey = billCycleKey;
    const markedPaidThisCycle = cfg.markedPaidCycle === billCycleKey;
    const markedUnpaidThisCycle = cfg.markedUnpaidCycle === billCycleKey;
    const isPaid = markedPaidThisCycle || (!markedUnpaidThisCycle && effectivePaidAmount > 0);
    const hasGeneratedUnpaidBill = !!(cfg.dueDay && statementGenerated && !isPaid && (billCycleSpend > 0 || billedSpend > 0 || (cfg.lastStatementDue || 0) > 0));

    return {
      account,
      nickname: cfg.nickname || brand.bank + ' Card',
      hasNickname: !!cfg.nickname,
      brand,
      last4,
      stmtDay: cfg.stmtDay || null,
      dueDay: cfg.dueDay || null,
      limit: cfg.limit || 0,
      lastStatementDue: cfg.lastStatementDue || 0,
      lastDueDate: cfg.lastDueDate || '',
      cycleKey,
      billCycleKey,
      billCycleLabel,
      billCycleSpend,
      statementGenerated,
      hasGeneratedUnpaidBill,
      cycleLabel: cycleRange ? cycleRange.label : (document.getElementById('periodLabel')?.textContent || 'Selected Period'),
      cycleFrom: cycleRange ? cycleRange.from : '',
      cycleTo: cycleRange ? cycleRange.to : '',
      billedSpend,
      allTimeSpend,
      stmtCount: stmtMonths.size,
      milestoneSpend,
      milestoneTxCount,
      milestoneTarget,
      milestoneTargets,
      maxMilestoneTarget,
      nextMilestoneTarget,
      completedTiers,
      allMilestonesHit,
      subMilestone,
      milestonePeriod,
      milestoneLabel: msRange.label,
      milestoneFrom: msRange.from,
      milestoneTo: msRange.to,
      milestoneShortTag: msRange.shortTag,
      milestonePct,
      nextTierPct,
      milestoneRemaining,
      paidAmount,
      paidThisPeriod: isPaid,
      markedPaidThisCycle,
      txCount,
      daysUntilDue
    };
  });
}

async function syncCardPaidToCalendar(accountKey, action, label) {
  const { url, token } = state.syncConfig || {};
  const last4 = (accountKey || '').match(/(\d{4,5})\s*$/)?.[1];
  if (!url || !token || !last4) {
    showToast(`${label} saved locally (add Sync URL/Token to sync Calendar)`);
    return;
  }
  try {
    const sep = url.includes('?') ? '&' : '?';
    const reqUrl = `${url}${sep}action=${encodeURIComponent(action)}&last4=${encodeURIComponent(last4)}&token=${encodeURIComponent(token)}`;
    const resp = await fetch(reqUrl, { method: 'GET' });
    const data = await resp.json();
    if (data && data.ok) {
      if (action === 'mark_paid') {
        const n = Number(data.removed) || 0;
        showToast(`${label} ✓${n > 0 ? ` — cleared ${n} Calendar reminder${n === 1 ? '' : 's'}` : ' — Calendar synced'}`);
      } else {
        showToast(`${label} — Calendar reminders re-enabled`);
      }
    } else {
      showToast(`${label} locally — Calendar error: ${data?.error || 'redeploy gmail_sync.gs'}`);
    }
  } catch (e) {
    showToast(`${label} locally — couldn't reach Calendar script`);
  }
}

function markCardPaid(accountKey, cycleKey, cycleLabel = '') {
  const { key, cfg } = findCardConfig(accountKey);
  const next = { ...cfg, markedPaidCycle: cycleKey };
  delete next.markedUnpaidCycle;
  state.creditCards[key] = next;
  saveState();
  renderAll();
  scheduleAndCheckCardAlerts();
  const lbl = cycleLabel ? ` (${cycleLabel})` : '';
  syncCardPaidToCalendar(key, 'mark_paid', `Marked ${cfg.nickname || accountKey} Paid${lbl}`);
}

function unmarkCardPaid(accountKey, cycleKey = '', cycleLabel = '') {
  const { key, cfg } = findCardConfig(accountKey);
  const next = { ...cfg };
  delete next.markedPaidCycle;
  if (cycleKey) next.markedUnpaidCycle = cycleKey;
  state.creditCards[key] = next;
  saveState();
  renderAll();
  scheduleAndCheckCardAlerts();
  const lbl = cycleLabel ? ` (${cycleLabel})` : '';
  syncCardPaidToCalendar(key, 'unmark_paid', `Marked ${cfg.nickname || accountKey} Not Paid${lbl}`);
}

function hideCardFromSection(accountKey) {
  const last4 = String(accountKey || '').match(/(\d{4,5})\s*$/)?.[1] || String(accountKey || '');
  if (!last4) return;
  if (!confirm(`Hide card •••• ${last4} from Credit Cards?\n\nIts transactions will stay safe in Spends.`)) return;
  if (!Array.isArray(state.hiddenCards)) state.hiddenCards = [];
  if (!state.hiddenCards.includes(last4)) state.hiddenCards.push(last4);
  for (const k of Object.keys(state.creditCards || {})) {
    if (k === accountKey || (k.match(/(\d{4,5})\s*$/)?.[1] || '') === last4) {
      delete state.creditCards[k];
    }
  }
  renderAll();
  setTimeout(() => saveState(), 0);
  showToast(`Hidden •••• ${last4} from Cards ✓`);
}

function restoreHiddenCards() {
  const n = (state.hiddenCards || []).length;
  if (!n) return showToast('No hidden cards.');
  state.hiddenCards = [];
  renderAll();
  setTimeout(() => saveState(), 0);
  showToast(`Restored ${n} hidden card${n === 1 ? '' : 's'} ✓`);
}

function openCardModal(accountKey = '') {
  editingCardKey = accountKey || null;
  const { cfg } = accountKey ? findCardConfig(accountKey) : { cfg: {} };
  document.getElementById('cardModalTitle').textContent = accountKey ? `Edit ${cfg.nickname || accountKey}` : 'Add Credit Card';
  const acctInput = document.getElementById('cardAccountInput');
  acctInput.value = accountKey || '';
  acctInput.readOnly = !!accountKey;
  document.getElementById('cardNicknameInput').value = cfg.nickname || '';
  document.getElementById('cardStmtDayInput').value = cfg.stmtDay || '';
  document.getElementById('cardDueDayInput').value = cfg.dueDay || '';
  document.getElementById('cardLimitInput').value = cfg.limit || '';
  const stmtDueEl = document.getElementById('cardStmtDueInput');
  if (stmtDueEl) stmtDueEl.value = cfg.lastStatementDue || '';
  const existingTargets = parseMilestoneTargets(cfg);
  document.getElementById('cardPresetSelect').value = cfg.presetId || '';
  document.getElementById('cardMilestoneTargetInput').value = existingTargets.length ? existingTargets.join(', ') : '';
  document.getElementById('cardMilestonePeriodInput').value = cfg.milestonePeriod || 'annual_card';
  document.getElementById('cardSubMilestoneTargetInput').value = cfg.subMilestoneTarget || '';
  document.getElementById('cardSubMilestonePeriodInput').value = cfg.subMilestonePeriod || 'quarterly';
  document.getElementById('cardAnnivMonthInput').value = String(cfg.anniversaryMonth || 1);
  document.getElementById('cardDeleteBtn').style.display = accountKey ? 'inline-block' : 'none';
  document.getElementById('cardModal').classList.add('open');
}

async function scanDeviceBankSms() {
  const plugin = window.Capacitor?.Plugins?.SmsReader;
  if (!plugin || typeof plugin.readBankSms !== 'function') {
    showToast('SMS scanning works inside the latest SpendLens.apk on Android (reinstall once to grant READ_SMS).');
    return;
  }
  const btn = document.getElementById('scanSmsCardsBtn');
  const orig = btn ? btn.textContent : '';
  if (btn) { btn.textContent = '⏳ Scanning…'; btn.disabled = true; }

  try {
    const res = await plugin.readBankSms({ days: 45 });
    const msgs = Array.isArray(res?.messages) ? res.messages : [];
    let stmtsFound = 0;
    const parsedTx = [];
    for (const m of msgs) {
      if (absorbCreditCardStatement(m)) {
        stmtsFound++;
        continue;
      }
      const tx = SpendEngine.parseBankEmail(m);
      if (tx) {
        tx.source = 'sms';
        tx.sources = ['sms'];
        parsedTx.push(tx);
      }
    }
    const merged = mergeRawTransactions(parsedTx);
    saveState();
    reclassifyAndRender();
    showToast(`Scanned ${msgs.length} bank SMS • ${stmtsFound} CC due dates • +${merged.added} new txns`);
  } catch (err) {
    showToast(`SMS scan error: ${err.message || err}`);
  } finally {
    if (btn) { btn.textContent = orig; btn.disabled = false; }
  }
}

function renderWallets(a) {
  const fmt = SpendEngine.fmtINR;

  // Sync active pill button & Prev/Next stepper
  document.querySelectorAll('#ccModePills .cc-pill').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.ccMode === ccViewMode);
  });
  const stepperEl = document.getElementById('ccStepper');
  if (stepperEl) {
    stepperEl.style.display = ccViewMode === 'all_time' ? 'none' : 'flex';
    const unit = ccViewMode === 'milestones' ? 'Period' : 'Cycle';
    document.getElementById('ccStepLabel').textContent =
      ccPeriodOffset === 0 ? `Current ${unit}` : ccPeriodOffset === -1 ? `Previous ${unit}` : `${Math.abs(ccPeriodOffset)} ${unit}s Ago`;
    document.getElementById('ccNextBtn').disabled = ccPeriodOffset >= 0;
  }

  // 1. Render Sleek Spend-Based Credit Cards (Cycle / Milestones / All Time)
  const cards = computeCreditCardSummaries(lastScoped, ccPeriodOffset);
  if (ccViewMode === 'all_time') {
    cards.sort((x, y) => y.allTimeSpend - x.allTimeSpend);
  } else if (ccViewMode === 'milestones') {
    cards.sort((x, y) => (y.milestoneTarget > 0 ? 1 : 0) - (x.milestoneTarget > 0 ? 1 : 0) || y.milestonePct - x.milestonePct || y.milestoneSpend - x.milestoneSpend);
  } else {
    cards.sort((x, y) => y.billedSpend - x.billedSpend || (x.daysUntilDue ?? 999) - (y.daysUntilDue ?? 999));
  }

  const maxAllTime = Math.max(...cards.map(c => c.allTimeSpend), 1);
  const maxCycle = Math.max(...cards.map(c => c.billedSpend), 1);

  document.getElementById('creditCardsGrid').innerHTML = cards.map(c => {
    let rightAmt = fmt(c.billedSpend);
    let rightMeta = `${c.txCount} txn${c.txCount === 1 ? '' : 's'}`;
    let barPct = Math.max((c.billedSpend / maxCycle) * 100, c.billedSpend > 0 ? 3 : 0);
    let barColor = c.brand.color;
    let footLeft = '';

    let clickFrom = '';
    let clickTo = '';
    let tierTicksHtml = '';
    let tierChipsHtml = '';
    let subMsHtml = '';

    if (ccViewMode === 'all_time') {
      rightAmt = fmt(c.allTimeSpend);
      rightMeta = `${c.stmtCount} stmt(s)`;
      barPct = Math.max((c.allTimeSpend / maxAllTime) * 100, c.allTimeSpend > 0 ? 3 : 0);
      footLeft = c.dueDay ? `Due ${ordinal(c.dueDay)}${c.stmtDay ? ` • Bill ${ordinal(c.stmtDay)}` : ''}` : 'Tap ⚙️ to set name, dates or milestone';
    } else if (ccViewMode === 'milestones') {
      rightAmt = fmt(c.milestoneSpend);
      clickFrom = c.milestoneFrom;
      clickTo = c.milestoneTo;
      if (c.milestoneTargets.length > 0) {
        const hasMulti = c.milestoneTargets.length > 1;
        rightMeta = hasMulti
          ? `${c.completedTiers}/${c.milestoneTargets.length} hit • ${Math.round(c.milestonePct)}% of ${fmtShortINR(c.maxMilestoneTarget)}`
          : `${Math.round(c.milestonePct)}% of ${fmt(c.maxMilestoneTarget)} (${c.milestoneTxCount})`;
        barPct = Math.max(c.milestonePct, c.milestoneSpend > 0 ? 3 : 0);

        if (hasMulti) {
          tierTicksHtml = c.milestoneTargets.slice(0, -1).map(t => {
            const leftPct = Math.min(Math.max((t / c.maxMilestoneTarget) * 100, 2), 98);
            return `<span class="cc-tier-tick" style="left:${leftPct.toFixed(1)}%;"></span>`;
          }).join('');
          tierChipsHtml = `<div class="cc-tier-chips">${c.milestoneTargets.map(t => {
            const hit = c.milestoneSpend >= t;
            const isNext = !hit && t === c.nextMilestoneTarget;
            return `<span class="cc-tier-chip ${hit ? 'hit' : isNext ? 'next' : ''}">${hit ? '✓ ' : ''}${fmtShortINR(t)}</span>`;
          }).join('')}</div>`;
        }

        if (c.allMilestonesHit) {
          barColor = 'var(--green)';
          footLeft = `<span style="color:var(--green);font-weight:600;">🎯 ${hasMulti ? `All ${c.milestoneTargets.length} milestones hit!` : 'Target hit!'}</span> • ${escapeHtml(c.milestoneLabel)}`;
        } else {
          const nextLbl = hasMulti ? ` to ${fmtShortINR(c.nextMilestoneTarget)}` : '';
          footLeft = `${fmt(c.milestoneRemaining)} left${nextLbl} • ${escapeHtml(c.milestoneLabel)}`;
        }
      } else {
        rightMeta = `${c.milestoneTxCount} txn(s) • ${c.milestoneShortTag}`;
        barPct = c.milestoneSpend > 0 ? 6 : 0;
        footLeft = `${escapeHtml(c.milestoneLabel)} • Tap ⚙️ to set target(s)`;
      }
      if (c.subMilestone) {
        const sm = c.subMilestone;
        subMsHtml = `
          <div class="cc-sub-ms">
            <div class="cc-sub-ms-row">
              <span>${escapeHtml(sm.label)} (${escapeHtml(sm.shortTag)})</span>
              <span style="color:${sm.hit ? 'var(--green)' : 'var(--text)'};font-weight:600;">
                ${sm.hit ? '✓ ' : ''}${fmt(sm.spend)} / ${fmtShortINR(sm.target)} (${Math.round(sm.pct)}%)
              </span>
            </div>
            <div class="cc-bar-track" style="height:4px;">
              <div class="cc-bar-fill" style="width:${Math.max(sm.pct, sm.spend > 0 ? 3 : 0).toFixed(1)}%;background:${sm.hit ? 'var(--green)' : c.brand.color};"></div>
            </div>
          </div>
        `;
      }
    } else {
      // Billing Cycle mode
      rightAmt = fmt(c.billedSpend);
      clickFrom = c.cycleFrom;
      clickTo = c.cycleTo;
      if (c.limit > 0) {
        barPct = Math.min((c.billedSpend / c.limit) * 100, 100);
        if (c.billedSpend > c.limit) barColor = 'var(--red)';
        rightMeta = `${Math.round((c.billedSpend / c.limit) * 100)}% of ${fmt(c.limit)}`;
      } else {
        rightMeta = c.stmtDay ? c.cycleLabel : `${c.txCount} txn(s)`;
      }
      const restoreBtn = document.getElementById('restoreHiddenCardsBtn');
      if (restoreBtn) {
        const hn = (state.hiddenCards || []).length;
        restoreBtn.style.display = hn > 0 ? 'inline-flex' : 'none';
        restoreBtn.textContent = `👁️ Restore (${hn})`;
      }
      const billTag = c.billCycleLabel && c.billCycleLabel !== c.cycleLabel ? ` for ${escapeHtml(c.billCycleLabel)}` : ` for ${escapeHtml(c.cycleLabel)}`;
      const stmtDiff = (c.lastStatementDue > 0 && c.billCycleSpend > 0) ? Math.round(c.lastStatementDue - c.billCycleSpend) : 0;
      const stmtDiffHtml = (!c.paidThisPeriod && Math.abs(stmtDiff) > 10)
        ? ` • <span style="color:var(--amber);font-weight:600;" title="Parsed cycle spend ${fmt(c.billCycleSpend)} vs statement due ${fmt(c.lastStatementDue)}">⚠️ ${fmt(Math.abs(stmtDiff))} diff vs stmt</span>`
        : '';
      const paidStmtNote = (c.paidThisPeriod && c.lastStatementDue > 0)
        ? ` <span style="opacity:0.65;">(Last stmt ${fmt(c.lastStatementDue)} paid)</span>`
        : '';
      if (ccPeriodOffset < 0) {
        footLeft = `${escapeHtml(c.cycleLabel)} • ${c.txCount} txn(s)${c.paidThisPeriod ? ` • <span style="color:var(--green);font-weight:600;">Paid${billTag} ✓</span>` : ''}`;
      } else if (c.paidThisPeriod) {
        footLeft = `<span style="color:var(--green);font-weight:600;">Paid${billTag} ✓</span>${paidStmtNote}${c.billCycleLabel !== c.cycleLabel ? ` • Now: ${escapeHtml(c.cycleLabel)}` : ''}`;
      } else if (c.hasGeneratedUnpaidBill) {
        const forLbl = c.billCycleLabel ? ` • Bill: ${escapeHtml(c.billCycleLabel)}` : '';
        if (c.daysUntilDue <= 2) {
          footLeft = `<span style="color:var(--red);font-weight:600;">Due ${c.daysUntilDue === 0 ? 'TODAY' : c.daysUntilDue === 1 ? 'TOMORROW' : `in ${c.daysUntilDue}d`} (${ordinal(c.dueDay)})</span>${forLbl}${stmtDiffHtml}`;
        } else if (c.daysUntilDue <= 5) {
          footLeft = `<span style="color:var(--amber);font-weight:600;">Due in ${c.daysUntilDue}d (${ordinal(c.dueDay)})</span>${forLbl}${stmtDiffHtml}`;
        } else {
          footLeft = `Due ${ordinal(c.dueDay)} (in ${c.daysUntilDue}d)${c.lastStatementDue > 0 ? ` • Stmt ${fmt(c.lastStatementDue)}` : ''}${forLbl}${stmtDiffHtml}`;
        }
      } else {
        footLeft = `${escapeHtml(c.cycleLabel)}${c.stmtDay ? ` • Bill gen ${ordinal(c.stmtDay)}` : ''}`;
      }
    }

    return `
      <div class="cc-row" onclick="filterByCard('${escapeJs(c.last4)}','${escapeJs(clickFrom)}','${escapeJs(clickTo)}')">
        <div class="cc-row-top">
          <div class="cc-chip" style="background:${c.brand.grad};"></div>
          <div class="cc-info">
            <div class="cc-name">${escapeHtml(c.nickname)}</div>
            <div class="cc-sub">
              <span>${escapeHtml(c.brand.bank)}</span>
              <span>•••• ${escapeHtml(c.last4)}</span>
            </div>
          </div>
          <div class="cc-right">
            <div class="cc-amt">${rightAmt}</div>
            <div class="cc-meta">${escapeHtml(rightMeta)}</div>
          </div>
        </div>
        <div class="cc-bar-track">
          <div class="cc-bar-fill" style="width:${barPct.toFixed(1)}%;background:${barColor};"></div>
          ${tierTicksHtml}
        </div>
        ${tierChipsHtml}
        ${subMsHtml}
        <div class="cc-row-foot">
          <span>${footLeft}</span>
          <div style="display:flex;gap:5px;align-items:center;">
            ${c.paidThisPeriod
              ? `<button class="cc-edit-btn" type="button" title="Paid for ${escapeHtml(c.billCycleLabel)} — tap to mark Not Paid" style="color:var(--green);border-color:rgba(16,185,129,.45);background:rgba(16,185,129,.12);" onclick="event.stopPropagation(); unmarkCardPaid('${escapeJs(c.account)}','${escapeJs(c.billCycleKey)}','${escapeJs(c.billCycleLabel)}')">✓ Paid</button>`
              : `<button class="cc-edit-btn" type="button" title="Tap to mark Paid for ${escapeHtml(c.billCycleLabel)} & clear Calendar" style="color:var(--amber);border-color:rgba(251,191,36,.45);" onclick="event.stopPropagation(); markCardPaid('${escapeJs(c.account)}','${escapeJs(c.billCycleKey)}','${escapeJs(c.billCycleLabel)}')">☐ Not Paid</button>`}
            <button class="cc-edit-btn" type="button" onclick="event.stopPropagation(); openCardModal('${escapeJs(c.account)}')">⚙️ ${c.hasNickname || c.dueDay || c.milestoneTarget ? 'Edit' : 'Setup'}</button>
            <button class="cc-edit-btn" type="button" title="Hide this card from Cards section" style="color:var(--muted);" onclick="event.stopPropagation(); hideCardFromSection('${escapeJs(c.account)}')">🙈</button>
          </div>
        </div>
      </div>
    `;
  }).join('') || '<div class="card" style="color:var(--muted);font-size:13px;">No credit cards detected yet. Tap + Add Card to track due dates & milestones.</div>';

  // 1b. Render Regalia Gold GyFTR / SmartBuy Monthly Voucher Cap Tracker
  renderGyftrTracker();

  // 2. Render Wallets & Gift Cards (hide empty Other Gift Cards placeholder when ₹0 loaded & ₹0 spent)
  const visibleWallets = a.walletLedger.filter(w => w.id !== 'other_vouchers' || w.loaded > 0 || w.spent > 0);
  document.getElementById('walletGrid').innerHTML = visibleWallets.map(w => {
    const liveBal = Number.isFinite(w.liveBalance) ? w.liveBalance : w.remaining;
    const cats = Object.entries(w.catBreakdown)
      .sort((x, y) => y[1] - x[1])
      .map(([c, amt]) => `<span class="kpi-badge badge-muted" style="margin-right:4px;">${escapeHtml(c)}: ${fmt(amt)}</span>`)
      .join('') || '<span style="font-size:12px;color:var(--muted);">No wallet debits in this period</span>';

    const anchorNote = w.isAnchored
      ? `<div style="font-size:11px;color:var(--muted);margin:-2px 0 8px;">📌 Base ${fmt(Number(w.anchorBalance) || 0)} (${escapeHtml(w.anchorDate || 'today')}) • +${fmt(w.postAnchorLoaded || 0)} loaded • −${fmt(w.postAnchorSpent || 0)} spent since</div>`
      : '';

    return `
      <div class="card wallet-card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
          <strong>${escapeHtml(w.name)}</strong>
          <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;">
            <button class="btn btn-sm" type="button" onclick="calibrateWalletBalance('${escapeJs(w.id)}', ${Math.round(liveBal)}, 'set')">✏️ Set Balance</button>
            <button class="btn btn-sm" type="button" title="Add money / voucher load to ${escapeHtml(w.name)}" onclick="calibrateWalletBalance('${escapeJs(w.id)}', ${Math.round(liveBal)}, 'load')">+ Load</button>
            <button class="btn btn-sm" type="button" title="Subtract spend from ${escapeHtml(w.name)}" onclick="calibrateWalletBalance('${escapeJs(w.id)}', ${Math.round(liveBal)}, 'spend')">− Spend</button>
            <select class="input" style="font-size:11.5px;padding:4px 7px;" onchange="setWalletMode('${w.id}', this.value)">
              <option value="on_spend" ${w.mode === 'on_spend' ? 'selected' : ''}>Count on actual spend</option>
              <option value="on_purchase" ${w.mode === 'on_purchase' ? 'selected' : ''}>Count on voucher purchase</option>
            </select>
          </div>
        </div>
        <div class="wallet-stats">
          <div style="cursor:pointer;" onclick="filterByBank('${escapeJs(w.name)}')">
            <div class="wallet-stat-lbl">Loaded (${w.topupCount})</div>
            <div class="wallet-stat-val" style="color:var(--purple);">${fmt(w.loaded)}</div>
          </div>
          <div style="cursor:pointer;" onclick="filterByBank('${escapeJs(w.name)}')">
            <div class="wallet-stat-lbl">Spent (${w.spendCount})</div>
            <div class="wallet-stat-val" style="color:var(--accent);">${fmt(w.spent)}</div>
          </div>
          <div style="cursor:pointer;" onclick="calibrateWalletBalance('${escapeJs(w.id)}', ${Math.round(liveBal)}, 'set')" title="Tap to set exact current balance">
            <div class="wallet-stat-lbl">${w.isAnchored ? 'Current Bal ✓' : 'Current Bal ✏️'}</div>
            <div class="wallet-stat-val" style="color:${liveBal >= 0 ? 'var(--green)' : 'var(--amber)'};">${fmt(liveBal)}</div>
          </div>
        </div>
        ${anchorNote}
        <div>
          <div style="font-size:11.5px;color:var(--muted);margin-bottom:4px;">Actual spend categories:</div>
          <div>${cats}</div>
        </div>
      </div>
    `;
  }).join('');

  // Render Family & Splitwise Ledger
  const totalSent = (a.familyLedger || []).reduce((s, f) => s + f.sent, 0);
  const totalRecv = (a.familyLedger || []).reduce((s, f) => s + f.received, 0);
  const netFam = totalSent - totalRecv;
  document.getElementById('familyNetBadge').textContent =
    netFam >= 0 ? `Net Out: ${fmt(netFam)}` : `Net Reimbursed: ${fmt(Math.abs(netFam))}`;

  document.getElementById('familyGrid').innerHTML = (a.familyLedger || []).map(f => `
    <div class="card wallet-card">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <strong>${escapeHtml(f.person)}</strong>
        <button class="btn btn-sm" onclick="filterByCategory('FAMILY & SPLITWISE')">View Txns</button>
      </div>
      <div class="wallet-stats">
        <div>
          <div class="wallet-stat-lbl">You Sent (${f.sentCount})</div>
          <div class="wallet-stat-val" style="color:var(--accent);">${fmt(f.sent)}</div>
        </div>
        <div>
          <div class="wallet-stat-lbl">Received (${f.recvCount})</div>
          <div class="wallet-stat-val" style="color:var(--green);">${fmt(f.received)}</div>
        </div>
        <div>
          <div class="wallet-stat-lbl">Net</div>
          <div class="wallet-stat-val" style="color:${f.net > 0 ? 'var(--amber)' : 'var(--green)'};">${f.net >= 0 ? '+' : '-'}${fmt(Math.abs(f.net))}</div>
        </div>
      </div>
    </div>
  `).join('') || '<div class="card" style="color:var(--muted);font-size:13px;">No Family / Splitwise transactions in this period yet.</div>';
}

function setWalletMode(walletId, mode) {
  const w = state.wallets.find(x => x.id === walletId);
  if (w) {
    w.mode = mode;
    saveState();
    reclassifyAndRender();
    showToast(`Updated ${w.name} tracking mode.`);
  }
}

let calibratingWallet = null;

function calibrateWalletBalance(walletId, currentLiveBal, actionMode = 'set') {
  const w = state.wallets.find(x => x.id === walletId);
  if (!w) return;
  calibratingWallet = { id: walletId, mode: actionMode, currentLiveBal: Number(currentLiveBal) || 0 };
  const titleEl = document.getElementById('walletBalModalTitle');
  const subEl = document.getElementById('walletBalModalSub');
  const inp = document.getElementById('walletBalInput');
  const resetBtn = document.getElementById('walletBalResetBtn');
  const saveBtn = document.getElementById('walletBalSaveBtn');
  const lbl = inp?.previousElementSibling;

  if (actionMode === 'load') {
    titleEl.textContent = `+ Add Load to ${w.name}`;
    subEl.textContent = `Current balance: ${SpendEngine.fmtINR(currentLiveBal)}. Enter voucher / top-up amount added to ${w.name}:`;
    if (lbl) lbl.textContent = 'Top-up Amount (₹)';
    inp.value = '';
    inp.placeholder = 'e.g. 2000';
    if (resetBtn) resetBtn.style.display = 'none';
    if (saveBtn) saveBtn.textContent = '+ Add Load';
  } else if (actionMode === 'spend') {
    titleEl.textContent = `− Log Spend from ${w.name}`;
    subEl.textContent = `Current balance: ${SpendEngine.fmtINR(currentLiveBal)}. Enter amount spent from ${w.name}:`;
    if (lbl) lbl.textContent = 'Spent Amount (₹)';
    inp.value = '';
    inp.placeholder = 'e.g. 240';
    if (resetBtn) resetBtn.style.display = 'none';
    if (saveBtn) saveBtn.textContent = '− Log Spend';
  } else {
    titleEl.textContent = `✏️ ${w.name} Balance`;
    subEl.textContent =
      `Enter your exact balance in ${w.name} right now (e.g. 563) — SpendLens will lock this in and auto-track future loads & spends:`;
    if (lbl) lbl.textContent = 'Actual Current Balance (₹)';
    inp.value = String(Math.max(0, Math.round(currentLiveBal)));
    inp.placeholder = 'e.g. 563';
    if (resetBtn) resetBtn.style.display = 'inline-block';
    if (saveBtn) saveBtn.textContent = 'Save Balance';
  }
  document.getElementById('walletBalModal').classList.add('open');
  setTimeout(() => { inp.focus(); if (actionMode === 'set') inp.select?.(); }, 50);
}

function getGyftrCaps() {
  try {
    return {
      voucherCap: 28125, // Regalia Gold 5X GyFTR cap: 3,000 bonus RP/mo (16 bonus RP per ₹150)
      smartbuyCap: 37500, // Regalia Gold overall SmartBuy cap: 4,000 bonus RP/mo
      amazonPayCap: 10000, // GyFTR monthly Amazon Pay voucher cap
      ...(JSON.parse(localStorage.getItem('spendlens_gyftr_caps') || '{}'))
    };
  } catch {
    return { voucherCap: 28125, smartbuyCap: 37500, amazonPayCap: 10000 };
  }
}

function renderGyftrTracker() {
  const box = document.getElementById('gyftrTrackerBody');
  if (!box) return;
  const fmt = SpendEngine.fmtINR;
  const caps = getGyftrCaps();

  // Always track current calendar month (HDFC SmartBuy / GyFTR caps reset on the 1st of every month!)
  const now = new Date();
  const curYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const curMonthLabel = `${MONTH_NAMES[now.getMonth()]} ${now.getFullYear()}`;

  const monthTx = (state.transactions || []).filter(t => !t.duplicateOf && t.drcr === 'DR' && t.date && t.date.slice(0, 7) === curYm);
  const isVoucherTx = (t) =>
    t.kind === 'wallet_topup' ||
    /GYFTR|SMARTBUY|WOOHOO|ISHOP|PARK\+|MAXIMIZE/i.test(`${t.place || ''} ${t.note || ''}`);

  // Identify Regalia Gold card (nickname contains Regalia, or HDFC credit card)
  const isRegaliaCard = (t) => {
    const acct = t.account || '';
    const { cfg } = findCardConfig(acct);
    if (cfg?.nickname && /regalia/i.test(cfg.nickname)) return true;
    // If no card is nicknamed Regalia yet, treat any HDFC credit card as Regalia
    const anyNickRegalia = Object.values(state.creditCards || {}).some(c => /regalia/i.test(c?.nickname || ''));
    return !anyNickRegalia && /hdfc/i.test(acct) && /credit/i.test(acct);
  };

  const voucherTxs = monthTx.filter(isVoucherTx);
  const regaliaVouchers = voucherTxs.filter(isRegaliaCard);

  const regaliaVoucherTotal = regaliaVouchers.reduce((s, t) => s + t.amount, 0);
  const regaliaLeft = Math.max(caps.voucherCap - regaliaVoucherTotal, 0);
  const regaliaPct = Math.min((regaliaVoucherTotal / Math.max(caps.voucherCap, 1)) * 100, 100);
  const bonusRpEarned = Math.min(Math.floor(regaliaVoucherTotal / 150) * 16, 3000);

  // Per-brand breakdown on Regalia Gold + across all cards
  const brandTotals = {};
  const cardTotals = {};
  for (const t of voucherTxs) {
    let brand = 'Other GyFTR';
    const hay = `${t.walletId || ''} ${t.place || ''} ${t.note || ''} ${(t.flags || []).join(' ')}`.toUpperCase();
    if (hay.includes('AMAZON_PAY') || hay.includes('AMAZON PAY')) brand = 'Amazon Pay';
    else if (hay.includes('SWIGGY')) brand = 'Swiggy Money';
    else if (hay.includes('BIGBASKET') || hay.includes('BIG BASKET')) brand = 'BigBasket';
    else if (hay.includes('ZOMATO')) brand = 'Zomato';
    else if (hay.includes('UBER')) brand = 'Uber';
    else if (hay.includes('FLIPKART')) brand = 'Flipkart';
    else if (hay.includes('MYNTRA')) brand = 'Myntra';
    else if (hay.includes('BLINKIT')) brand = 'Blinkit';

    brandTotals[brand] = (brandTotals[brand] || 0) + t.amount;
    const { cfg } = findCardConfig(t.account || '');
    const cardLabel = cfg?.nickname || t.account || 'Other';
    cardTotals[cardLabel] = (cardTotals[cardLabel] || 0) + t.amount;
  }

  const amzPayTotal = brandTotals['Amazon Pay'] || 0;
  const amzPayLeft = Math.max(caps.amazonPayCap - amzPayTotal, 0);
  const amzPayPct = Math.min((amzPayTotal / Math.max(caps.amazonPayCap, 1)) * 100, 100);

  const barCol = (pct) => pct >= 100 ? 'var(--red)' : pct >= 80 ? 'var(--amber)' : 'var(--accent)';

  const brandChips = Object.entries(brandTotals)
    .sort((x, y) => y[1] - x[1])
    .map(([b, amt]) => `<span class="kpi-badge badge-purple" style="margin-right:4px;">${escapeHtml(b)}: ${fmt(amt)}</span>`)
    .join('') || '<span style="font-size:11.5px;color:var(--muted);">No gift card purchases detected this month yet.</span>';

  const cardChips = Object.entries(cardTotals)
    .sort((x, y) => y[1] - x[1])
    .map(([c, amt]) => `<span class="kpi-badge badge-muted" style="margin-right:4px;">💳 ${escapeHtml(c)}: ${fmt(amt)}</span>`)
    .join('');

  box.innerHTML = `
    <div style="font-size:11.5px;color:var(--muted);margin-bottom:8px;">
      Calendar month: <strong>${escapeHtml(curMonthLabel)}</strong> (resets 1st of month) • Est. 5X Bonus: <strong>${bonusRpEarned.toLocaleString('en-IN')} / 3,000 RP</strong>
    </div>
    <div style="display:flex;flex-direction:column;gap:9px;">
      <div>
        <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:3px;">
          <span><strong>Regalia Gold 5X GyFTR Cap</strong></span>
          <span><strong>${fmt(regaliaVoucherTotal)}</strong> / ${fmt(caps.voucherCap)}</span>
        </div>
        <div class="cc-bar-track" style="height:6px;">
          <div class="cc-bar-fill" style="width:${Math.max(regaliaPct, regaliaVoucherTotal > 0 ? 3 : 0).toFixed(1)}%;background:${barCol(regaliaPct)};"></div>
        </div>
        <div style="font-size:11px;color:${regaliaLeft === 0 ? 'var(--red)' : 'var(--muted)'};margin-top:2px;">
          ${regaliaLeft === 0 ? '⚠️ 5X bonus cap reached — extra vouchers earn 1X base only' : `${fmt(regaliaLeft)} more eligible for 5X RPs this month (overall SmartBuy cap: ${fmt(caps.smartbuyCap)})`}
        </div>
      </div>

      <div>
        <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:3px;">
          <span><strong>Amazon Pay Monthly Limit</strong></span>
          <span><strong>${fmt(amzPayTotal)}</strong> / ${fmt(caps.amazonPayCap)}</span>
        </div>
        <div class="cc-bar-track" style="height:6px;">
          <div class="cc-bar-fill" style="width:${Math.max(amzPayPct, amzPayTotal > 0 ? 3 : 0).toFixed(1)}%;background:${barCol(amzPayPct)};"></div>
        </div>
        <div style="font-size:11px;color:var(--muted);margin-top:2px;">
          ${amzPayLeft === 0 ? '⚠️ ₹10k Amazon Pay monthly limit reached' : `${fmt(amzPayLeft)} left in Amazon Pay vouchers this month`}
        </div>
      </div>

      <div style="padding-top:4px;border-top:1px solid var(--border);">
        <div style="font-size:11px;color:var(--muted);margin-bottom:4px;">Gift cards bought this month (by brand &amp; card):</div>
        <div>${brandChips}</div>
        ${cardChips ? `<div style="margin-top:4px;">${cardChips}</div>` : ''}
      </div>
    </div>
  `;
}

// =========================================================================
// Rules & Merchant Memory Tab
// =========================================================================
function renderRulesAndMemory() {
  document.getElementById('rulesTableBody').innerHTML = state.rules.map(r => `
    <tr>
      <td><strong>${escapeHtml(r.name)}</strong></td>
      <td><code>${escapeHtml(r.pattern)}</code></td>
      <td>${catBadgeHtml(r.category)} <span style="font-size:11px;color:var(--muted);">(${escapeHtml(r.actionKind)})</span></td>
      <td><button class="btn btn-sm btn-danger" onclick="deleteRule('${r.id}')">×</button></td>
    </tr>
  `).join('');

  const memEntries = Object.entries(state.merchantMemory);
  document.getElementById('memoryTableBody').innerHTML = memEntries.length
    ? memEntries.map(([k, v]) => {
        const renamed = v.displayName && v.displayName.toUpperCase() !== k.toUpperCase()
          ? ` <span style="color:var(--accent);font-weight:600;">→ ${escapeHtml(v.displayName)}</span>`
          : '';
        return `
        <tr>
          <td><strong>${escapeHtml(k)}</strong>${renamed}</td>
          <td>${catBadgeHtml(v.category)} <span style="font-size:11px;color:var(--muted);">(${escapeHtml(v.kind)})</span></td>
          <td><button class="btn btn-sm btn-danger" onclick="deleteMemory('${escapeJs(k)}')">×</button></td>
        </tr>
      `;
      }).join('')
    : '<tr><td colspan="3" style="text-align:center;color:var(--muted);padding:18px;">No merchant overrides yet. Tap any transaction to rename or categorize it and check "Remember for this merchant".</td></tr>';
}

function deleteRule(id) {
  state.rules = state.rules.filter(r => r.id !== id);
  saveState();
  reclassifyAndRender();
  showToast('Rule removed and transactions re-evaluated.');
}

function deleteMemory(key) {
  delete state.merchantMemory[key];
  saveState();
  reclassifyAndRender();
  showToast(`Removed merchant memory for ${key}.`);
}

// =========================================================================
// Edit Transaction Modal
// =========================================================================
function populateAccountDatalist() {
  const dl = document.getElementById('accountDatalist');
  if (!dl) return;
  const accts = new Set(['Cash', 'UPI', 'Swiggy Money', 'Amazon Pay', 'BigBasket Wallet']);
  for (const k of Object.keys(state.creditCards || {})) accts.add(k);
  for (const t of state.transactions || []) {
    if (t.account) accts.add(t.account);
  }
  dl.innerHTML = [...accts].sort().map(a => `<option value="${escapeHtml(a)}"></option>`).join('');
}

function updateEditExcludeBtnUI() {
  const btn = document.getElementById('editExcludeToggleBtn');
  const kind = document.getElementById('editKind')?.value;
  if (!btn) return;
  if (kind === 'excluded') {
    btn.textContent = '✓ Re-include';
    btn.style.color = 'var(--green)';
    btn.style.borderColor = 'rgba(16,185,129,.45)';
  } else {
    btn.textContent = '🚫 Exclude';
    btn.style.color = 'var(--amber)';
    btn.style.borderColor = 'rgba(251,191,36,.45)';
  }
}

function toggleEditExclude() {
  const kindSel = document.getElementById('editKind');
  if (!kindSel) return;
  kindSel.value = kindSel.value === 'excluded' ? 'expense' : 'excluded';
  updateEditExcludeBtnUI();
}

function splitEditAmount(divisor) {
  const raw = state.rawTransactions.find(t => t.id === editingTxId);
  const amtInp = document.getElementById('editAmountInput');
  if (!raw || !amtInp) return;
  const baseAmt = Number(raw.origAmount) > 0 ? Number(raw.origAmount) : Number(raw.amount) || parseFloat(amtInp.value) || 0;
  if (baseAmt <= 0) return;
  const nextAmt = divisor === 1 ? baseAmt : Math.round((baseAmt / divisor) * 100) / 100;
  amtInp.value = String(nextAmt);
  const noteInp = document.getElementById('editNote');
  if (noteInp) {
    const cleaned = (noteInp.value || '').replace(/\s*•?\s*Split 1\/\d+ of ₹[\d,.]+/i, '').trim();
    noteInp.value = divisor === 1
      ? cleaned
      : (cleaned ? `${cleaned} • Split 1/${divisor} of ${SpendEngine.fmtINR(baseAmt)}` : `Split 1/${divisor} of ${SpendEngine.fmtINR(baseAmt)}`);
  }
  const resetBtn = document.getElementById('editSplitResetBtn');
  if (resetBtn) resetBtn.style.display = divisor === 1 ? 'none' : 'inline-flex';
}

function openAddSpendModal() {
  populateAccountDatalist();
  const now = new Date();
  const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const nowTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  document.getElementById('addSpendAmount').value = '';
  document.getElementById('addSpendDate').value = todayIso;
  const timeEl = document.getElementById('addSpendTime');
  if (timeEl) timeEl.value = nowTime;
  document.getElementById('addSpendMerchant').value = '';
  document.getElementById('addSpendAccount').value = 'Cash';
  document.getElementById('addSpendNote').value = '';
  const catSel = document.getElementById('addSpendCategory');
  catSel.innerHTML = SpendEngine.DEFAULT_CATEGORIES.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  document.getElementById('addSpendModal').classList.add('open');
  setTimeout(() => document.getElementById('addSpendAmount')?.focus(), 50);
}

function saveManualSpend() {
  const amount = Math.round((parseFloat(document.getElementById('addSpendAmount').value) || 0) * 100) / 100;
  const now = new Date();
  const fallbackDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const fallbackTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const date = document.getElementById('addSpendDate').value || fallbackDate;
  const timeRaw = (document.getElementById('addSpendTime')?.value || '').trim();
  const time24 = /^\d{2}:\d{2}/.test(timeRaw) ? timeRaw.slice(0, 5) : fallbackTime;
  const place = (document.getElementById('addSpendMerchant').value || '').trim();
  const category = document.getElementById('addSpendCategory').value || 'OTHER';
  const account = (document.getElementById('addSpendAccount').value || '').trim() || 'Cash';
  const note = (document.getElementById('addSpendNote').value || '').trim();

  if (amount <= 0) return showToast('Enter a valid amount.');
  if (!place) return showToast('Enter a merchant or description.');

  const acctUpper = account.toUpperCase();
  const bankGuess = acctUpper.includes('HDFC') ? 'HDFC'
    : acctUpper.includes('ICICI') ? 'ICICI'
    : acctUpper.includes('SBI') ? 'SBI'
    : acctUpper.includes('AXIS') ? 'Axis'
    : acctUpper.includes('DCB') ? 'DCB'
    : acctUpper.includes('BOB') ? 'BoB'
    : acctUpper.includes('HSBC') ? 'HSBC'
    : acctUpper.includes('AU') ? 'AU'
    : (account.split(/\s+/)[0] || 'Manual');
  const id = `man_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const walletId = /swiggy money/i.test(account) ? 'swiggy_money' : /amazon pay/i.test(account) && !/credit/i.test(account) ? 'amazon_pay' : /bigbasket/i.test(account) ? 'bigbasket_wallet' : null;
  const tx = {
    id,
    source: 'manual',
    sources: ['manual'],
    date,
    time: time24,
    timeDisplay: time24,
    timestamp: `${date}T${time24}:00`,
    place,
    customPlace: place,
    origPlace: place,
    merchantKey: place.toUpperCase(),
    amount,
    drcr: 'DR',
    account,
    bank: bankGuess,
    walletId,
    category,
    kind: walletId ? 'wallet_spend' : 'expense',
    kindReason: 'Added manually',
    tags: '#Manual',
    note,
    manualOverride: true,
    duplicateOf: null,
    flags: []
  };

  state.rawTransactions.push(tx);
  document.getElementById('addSpendModal').classList.remove('open');
  reclassifyAndRender();
  setTimeout(() => saveState(), 0);
  showToast(`Added ${place} (${SpendEngine.fmtINR(amount)}) ✓`);
}

function openEditModal(txId) {
  const tx = state.transactions.find(t => t.id === txId);
  if (!tx) return;
  const raw = state.rawTransactions.find(t => t.id === txId);
  editingTxId = txId;
  populateAccountDatalist();

  document.getElementById('editModalTitle').textContent = 'Edit Transaction';
  document.getElementById('editModalSub').textContent = `${tx.date} ${tx.timeDisplay} • ${tx.account} • ${SpendEngine.fmtINR(tx.amount)} (${tx.drcr})`;
  const detEl = document.getElementById('editModalDetails');
  const extraInfo = [tx.kindReason, tx.sources.join(' + '), ...(tx.flags || [])].filter(Boolean).join(' • ');
  if (extraInfo) {
    detEl.textContent = extraInfo;
    detEl.style.display = 'block';
  } else {
    detEl.style.display = 'none';
  }

  const merchInp = document.getElementById('editMerchantInput');
  if (merchInp) merchInp.value = tx.place || '';
  const amtInp = document.getElementById('editAmountInput');
  if (amtInp) amtInp.value = tx.amount;
  const acctInp = document.getElementById('editAccountInput');
  if (acctInp) acctInp.value = tx.account || '';
  const dateInp = document.getElementById('editDateInput');
  if (dateInp) dateInp.value = tx.date || '';
  const timeInp = document.getElementById('editTimeInput');
  if (timeInp) timeInp.value = /^\d{2}:\d{2}/.test(tx.time || '') ? tx.time.slice(0, 5) : '00:00';
  const resetBtn = document.getElementById('editSplitResetBtn');
  if (resetBtn) resetBtn.style.display = (raw && Number(raw.origAmount) > 0 && Number(raw.origAmount) !== Number(tx.amount)) ? 'inline-flex' : 'none';

  const origHint = document.getElementById('editOrigMerchantHint');
  const rawBankPlace = (tx._rawPlace || '').trim();
  if (origHint) {
    if (rawBankPlace && rawBankPlace.toUpperCase() !== (tx.place || '').trim().toUpperCase()) {
      origHint.textContent = `Original bank text: ${rawBankPlace}`;
      origHint.style.display = 'block';
    } else {
      origHint.style.display = 'none';
    }
  }

  const catSel = document.getElementById('editCategory');
  const allCats = [...new Set([...SpendEngine.DEFAULT_CATEGORIES, tx.category, 'CC BILL PAYMENT', 'TRANSFER', 'WALLET TOP-UP', 'REFUND', 'SALARY'])];
  catSel.innerHTML = allCats.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  catSel.value = tx.category;

  const walletSel = document.getElementById('editWalletId');
  walletSel.innerHTML = state.wallets.map(w => `<option value="${w.id}">${escapeHtml(w.name)}</option>`).join('');
  if (tx.walletId) walletSel.value = tx.walletId;

  document.getElementById('editKind').value = tx.kind;
  document.getElementById('editNote').value = tx.note || '';

  // Don't auto-remember multi-category or generic fallback merchants unless user explicitly checks it
  const mk = (tx._rawMerchantKey || tx.merchantKey || '').trim();
  const isGenericOrMulti =
    !!tx._wasGenericAlert ||
    /^(SWIGGY|SWIGGY INSTAMART|AMAZON|AMAZON\.IN|AMAZON PAY|FLIPKART|PAYTM|GPAY|PHONEPE|UPI|GYFTR)$/i.test((tx.merchantKey || '').trim()) ||
    /\b(?:UPI PAYMENT|UPI RECEIVED|CARD SPEND|BANK TRANSFER|ACCOUNT TRANSFER|ACCOUNT CREDIT)\b/i.test(tx.place || '');
  document.getElementById('editRemember').checked = !isGenericOrMulti;
  const remLbl = document.getElementById('editRememberLabel');
  if (remLbl) {
    remLbl.innerHTML = isGenericOrMulti
      ? `<strong>Apply to all "${escapeHtml(tx.place)}" transactions</strong> (leave unchecked to update only this transaction)`
      : `<strong>Remember for this merchant</strong> (apply name &amp; category to all matching transactions)`;
  }
  toggleWalletRow();
  updateEditExcludeBtnUI();

  document.getElementById('editModal').classList.add('open');
}

function toggleWalletRow() {
  const k = document.getElementById('editKind').value;
  document.getElementById('editWalletRow').style.display = (k === 'wallet_topup' || k === 'wallet_spend') ? 'block' : 'none';
  updateEditExcludeBtnUI();
}

function saveEditModal() {
  const raw = state.rawTransactions.find(t => t.id === editingTxId);
  const classifiedTx = state.transactions.find(t => t.id === editingTxId);
  if (!raw) return;

  const newPlaceRaw = (document.getElementById('editMerchantInput')?.value || '').trim();
  const newAmt = Math.round((parseFloat(document.getElementById('editAmountInput')?.value) || 0) * 100) / 100;
  const newAcct = (document.getElementById('editAccountInput')?.value || '').trim();
  const newDate = (document.getElementById('editDateInput')?.value || '').trim();
  const newTimeRaw = (document.getElementById('editTimeInput')?.value || '').trim();
  const kind = document.getElementById('editKind').value;
  const category = document.getElementById('editCategory').value;
  const note = document.getElementById('editNote').value.trim();
  const remember = document.getElementById('editRemember').checked;
  const walletId = (kind === 'wallet_topup' || kind === 'wallet_spend') ? document.getElementById('editWalletId').value : null;

  // Preserve original raw bank text & amount before first custom edit
  if (!raw.origPlace) raw.origPlace = raw.place || '';
  if (!raw.origMerchantKey) raw.origMerchantKey = (classifiedTx?._rawMerchantKey || raw.merchantKey || raw.origPlace || '').toUpperCase().trim();
  if (newAmt > 0 && newAmt !== raw.amount) {
    if (!raw.origAmount) raw.origAmount = raw.amount;
    raw.amount = newAmt;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(newDate)) {
    raw.date = newDate;
  }
  if (/^\d{2}:\d{2}/.test(newTimeRaw)) {
    const t24 = newTimeRaw.slice(0, 5);
    raw.time = t24;
    raw.timeDisplay = t24;
  }
  if (raw.date) {
    raw.timestamp = `${raw.date}T${raw.time || '00:00'}:00`;
  }
  if (newAcct && newAcct !== raw.account) {
    raw.account = newAcct;
    const acctUpper = newAcct.toUpperCase();
    if (acctUpper.includes('HDFC')) raw.bank = 'HDFC';
    else if (acctUpper.includes('ICICI')) raw.bank = 'ICICI';
    else if (acctUpper.includes('SBI')) raw.bank = 'SBI';
    else if (acctUpper.includes('AXIS')) raw.bank = 'Axis';
    else if (acctUpper.includes('DCB')) raw.bank = 'DCB';
    else if (acctUpper.includes('BOB')) raw.bank = 'BoB';
    else if (acctUpper.includes('HSBC')) raw.bank = 'HSBC';
    else if (acctUpper.includes('AU')) raw.bank = 'AU';
    else raw.bank = newAcct.split(/\s+/)[0] || raw.bank;
  }

  const finalPlace = newPlaceRaw || raw.place;
  const placeChanged = finalPlace !== (classifiedTx?.place || raw.place);

  if (placeChanged || raw.customPlace) {
    raw.customPlace = finalPlace;
    raw.place = finalPlace;
    raw.merchantKey = finalPlace.toUpperCase();
  }

  raw.kind = kind;
  raw.category = category;
  raw.note = note;
  raw.walletId = walletId;
  raw.manualOverride = true;
  raw.kindReason = kind === 'excluded' ? 'Excluded by user' : 'Manually updated';

  if (remember) {
    const origKey = raw.origMerchantKey;
    const cleanedKey = classifiedTx ? SpendEngine.cleanMerchantDisplayName(raw.origPlace) : '';
    const memEntry = {
      kind,
      category,
      walletId,
      ...(finalPlace ? { displayName: finalPlace } : {})
    };
    if (origKey) state.merchantMemory[origKey] = memEntry;
    if (cleanedKey && cleanedKey !== origKey) state.merchantMemory[cleanedKey] = memEntry;
  }

  document.getElementById('editModal').classList.remove('open');
  saveState();
  reclassifyAndRender();
  showToast(remember ? `Saved & remembered "${finalPlace}" (${category}) ✓` : `Updated "${finalPlace}" ✓`);
}

// =========================================================================
// File Import & Email Parsing
// =========================================================================
function handleFiles(files) {
  let importedCount = 0;
  let skippedDups = 0;
  let ignoredEmails = 0;
  const promises = [...files].map(file => new Promise(resolve => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const text = reader.result;
        if (file.name.toLowerCase().endsWith('.csv')) {
          const amzOrders = SpendEngine.parseAmazonOrderCSV ? SpendEngine.parseAmazonOrderCSV(text) : null;
          if (amzOrders && amzOrders.length > 0) {
            const res = mergeRawTransactions(amzOrders);
            importedCount += res.added;
            skippedDups += res.skipped;
          } else {
            const { ownerName, transactions } = SpendEngine.parseAxioCSV(text);
            if (ownerName && !state.ownerName) state.ownerName = ownerName;
            const res = mergeRawTransactions(transactions);
            importedCount += res.added;
            skippedDups += res.skipped;
          }
        } else if (file.name.toLowerCase().endsWith('.json') || file.name.toLowerCase().endsWith('.txt')) {
          const data = JSON.parse(text);
          if (data.rawTransactions) {
            state.ownerName = data.ownerName || state.ownerName;
            state.rules = normalizeRulesList(data.rules || state.rules);
            state.merchantMemory = { ...state.merchantMemory, ...(data.merchantMemory || {}) };
            state.wallets = normalizeWalletsList(data.wallets || state.wallets);
            if (data.creditCards) state.creditCards = data.creditCards;
            if (Array.isArray(data.hiddenCards)) state.hiddenCards = data.hiddenCards;
            if (data.categoryColors) state.categoryColors = data.categoryColors;
            const res = mergeRawTransactions(data.rawTransactions);
            importedCount += res.added;
            skippedDups += res.skipped;
          } else if (Array.isArray(data)) {
            const parsed = [];
            for (const item of data) {
              if (item.order_id && (item.order_total !== undefined || item.net_total !== undefined)) {
                const sw = SpendEngine.parseSwiggyWebOrder(item);
                if (sw) parsed.push(sw);
                else ignoredEmails++;
              } else if (item.amount) {
                parsed.push(item);
              } else if (absorbCreditCardStatement(item)) {
                // captured CC statement due date metadata
              } else {
                const p = SpendEngine.parseBankEmail(item);
                if (p) parsed.push(p);
                else ignoredEmails++;
              }
            }
            const res = mergeRawTransactions(parsed);
            importedCount += res.added;
            skippedDups += res.skipped;
          }
        }
      } catch (err) {
        showToast(`Import error (${file.name}): ${err.message}`);
      }
      resolve();
    };
    reader.readAsText(file);
  }));

  Promise.all(promises).then(() => {
    saveState();
    reclassifyAndRender();
    switchTab('overview');
    const parts = [`Added ${importedCount} new`];
    if (skippedDups) parts.push(`${skippedDups} duplicates skipped`);
    if (ignoredEmails) parts.push(`${ignoredEmails} non-tx emails ignored`);
    showToast(parts.join(' • '));
  });
}

function mergeRawTransactions(incoming) {
  const existingIds = new Set(state.rawTransactions.map(t => t.id));
  const deletedIds = new Set(state.deletedTxIds || []);
  let added = 0;
  let skipped = 0;
  for (const tx of incoming) {
    if (!existingIds.has(tx.id) && !deletedIds.has(tx.id)) {
      state.rawTransactions.push(tx);
      existingIds.add(tx.id);
      added++;
    } else {
      skipped++;
    }
  }
  return { added, skipped };
}

function deleteEditingTransaction() {
  if (!editingTxId) return;
  const targetId = editingTxId;
  const rawTx = state.rawTransactions.find(t => t.id === targetId);
  const tx = state.transactions.find(t => t.id === targetId) || rawTx;
  const label = tx ? `${tx.place || 'Transaction'} (${SpendEngine.fmtINR(tx.amount || 0)})` : 'this transaction';
  if (!confirm(`Remove ${label}?\n\nIt won't come back on future Gmail syncs.`)) return;

  const rawBackup = rawTx ? { ...rawTx } : null;
  state.rawTransactions = state.rawTransactions.filter(t => t.id !== targetId);
  state.transactions = state.transactions.filter(t => t.id !== targetId);
  if (!Array.isArray(state.deletedTxIds)) state.deletedTxIds = [];
  if (!state.deletedTxIds.includes(targetId)) state.deletedTxIds.push(targetId);
  editingTxId = null;

  document.getElementById('editModal').classList.remove('open');
  renderAll();
  setTimeout(() => saveState(), 0);

  showToast(`Removed ${label}`, rawBackup ? {
    label: '↩ Undo',
    onClick: () => {
      state.deletedTxIds = (state.deletedTxIds || []).filter(id => id !== targetId);
      if (!state.rawTransactions.some(t => t.id === targetId)) {
        state.rawTransactions.push(rawBackup);
      }
      reclassifyAndRender();
      renderAll();
      setTimeout(() => saveState(), 0);
      showToast(`Restored ${label} ✓`);
    }
  } : null);
}

// =========================================================================
// Mobile / Desktop View Mode Toggle (auto-detects phone width, overridable)
// =========================================================================
const VIEW_MODE_KEY = 'spendlens_view_mode';

function applyViewMode(mode) {
  const isMobile = mode === 'mobile' || (mode === 'auto' && window.innerWidth < 768);
  document.body.classList.toggle('mobile-view', isMobile);
  const btn = document.getElementById('viewModeBtn');
  if (btn) {
    btn.textContent = isMobile ? '💻 Desktop' : '📱 Mobile';
    btn.title = isMobile ? 'Switch to Desktop Table View' : 'Switch to Mobile Card View';
  }
}

function initViewMode() {
  const saved = localStorage.getItem(VIEW_MODE_KEY) || 'auto';
  applyViewMode(saved);
  window.addEventListener('resize', () => {
    if ((localStorage.getItem(VIEW_MODE_KEY) || 'auto') === 'auto') applyViewMode('auto');
  });
  document.getElementById('viewModeBtn').addEventListener('click', () => {
    const currentlyMobile = document.body.classList.contains('mobile-view');
    const next = currentlyMobile ? 'desktop' : 'mobile';
    localStorage.setItem(VIEW_MODE_KEY, next);
    applyViewMode(next);
    showToast(next === 'mobile' ? 'Switched to Mobile Card View' : 'Switched to Desktop Table View');
  });
}

const THEME_KEY = 'spendlens_theme';
const THEME_META_COLORS = {
  indigo: '#0f1117',
  emerald: '#0b1311',
  amoled: '#000000',
  gold: '#12100e',
  light: '#f3f5f9',
  mint: '#f1f7f5',
  retro98: '#008080'
};

function applyTheme(themeId) {
  const id = THEME_META_COLORS[themeId] ? themeId : 'indigo';
  if (id === 'indigo') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', id);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_META_COLORS[id]);
  document.querySelectorAll('#themeGrid .theme-swatch').forEach(b => {
    b.classList.toggle('active', b.dataset.themeId === id);
  });
}

function initTheme() {
  const saved = localStorage.getItem(THEME_KEY) || 'indigo';
  applyTheme(saved);
  document.querySelectorAll('#themeGrid .theme-swatch').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.themeId;
      localStorage.setItem(THEME_KEY, id);
      applyTheme(id);
      showToast(`Theme: ${btn.textContent.trim()}`);
    });
  });
}

// =========================================================================
// Event Wiring
// =========================================================================
document.addEventListener('DOMContentLoaded', () => {
  initTheme();
  initViewMode();
  document.querySelectorAll('.tab-btn, .bnav-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  document.getElementById('prevMonthBtn').addEventListener('click', () => stepMonth(-1));
  document.getElementById('nextMonthBtn').addEventListener('click', () => stepMonth(1));
  document.getElementById('openInsightsBtn').addEventListener('click', () => {
    document.getElementById('insightsModal').classList.add('open');
  });
  document.getElementById('insightsCloseBtn').addEventListener('click', closeInsights);
  document.getElementById('insightsModal').addEventListener('click', (e) => {
    if (e.target.id === 'insightsModal') closeInsights();
  });
  document.getElementById('periodPickerBtn').addEventListener('click', () => {
    renderPeriodSheet();
    document.getElementById('periodModal').classList.add('open');
  });
  document.getElementById('periodCloseBtn').addEventListener('click', () => {
    document.getElementById('periodModal').classList.remove('open');
  });
  document.getElementById('periodModal').addEventListener('click', (e) => {
    if (e.target.id === 'periodModal') document.getElementById('periodModal').classList.remove('open');
  });
  document.querySelectorAll('#periodPresets .preset-btn').forEach(b => {
    b.addEventListener('click', () => {
      if (b.dataset.val === 'THIS_MONTH') {
        const now = new Date();
        setPeriodValue(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`);
      } else {
        setPeriodValue(b.dataset.val);
      }
    });
  });
  document.getElementById('applyCustomRangeBtn').addEventListener('click', () => {
    document.getElementById('dateFrom').value = document.getElementById('sheetDateFrom').value;
    document.getElementById('dateTo').value = document.getElementById('sheetDateTo').value;
    setPeriodValue('CUSTOM');
  });

  // Collapsible filter drawer & quick chips on Transactions
  document.getElementById('toggleFiltersBtn').addEventListener('click', () => {
    document.getElementById('txFilterDrawer').classList.toggle('open');
  });
  document.querySelectorAll('#quickChips .chip').forEach(chip => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#quickChips .chip').forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      const mode = chip.dataset.chip;
      document.getElementById('kindFilter').value = mode === 'UNDER_500' ? 'SPEND' : mode;
      document.getElementById('amountFilter').value = mode === 'UNDER_500' ? 'UNDER_500' : 'ALL';
      renderTransactions(getScopedTransactions());
    });
  });

  document.getElementById('syncGmailBtn').addEventListener('click', () => runLiveGmailSync(false, false));
  document.getElementById('resumeSyncBtn').addEventListener('click', () => runLiveGmailSync(false, true));
  document.getElementById('copySyncLogBtn').addEventListener('click', () => {
    const text = syncLogs.join('\n') || 'No sync logs yet.';
    navigator.clipboard?.writeText(text).then(() => showToast('Sync log copied (token redacted)!')).catch(() => showToast('Select & copy from the box below.'));
  });
  document.getElementById('clearSyncLogBtn').addEventListener('click', () => {
    syncLogs = [];
    document.getElementById('syncLogPre').textContent = '';
    document.getElementById('syncLogCount').textContent = '0';
  });
  document.getElementById('stopSyncBtn').addEventListener('click', () => {
    syncAbortFlag = true;
    showToast('Pausing after current chunk…');
  });
  document.getElementById('saveAndSyncBtn').addEventListener('click', () => {
    state.syncConfig.url = document.getElementById('syncUrlInput').value.trim();
    state.syncConfig.token = document.getElementById('syncTokenInput').value.trim();
    state.syncConfig.days = parseInt(document.getElementById('syncDaysSelect').value, 10) || 14;
    state.syncConfig.autoSync = document.getElementById('autoSyncOnOpen').checked;
    state.syncConfig.resumeBefore = '';
    state.syncConfig.resumeRemainingDays = 0;
    saveState();
    populateSyncConfigUI();
    runLiveGmailSync(false, false);
  });
  document.getElementById('quickImportBtn').addEventListener('click', () => switchTab('import'));
  document.getElementById('monthFilter').addEventListener('change', renderAll);
  document.getElementById('dateFrom').addEventListener('change', renderAll);
  document.getElementById('dateTo').addEventListener('change', renderAll);

  const debouncedTxRender = debounce(() => { txRenderLimit = 50; renderTransactions(lastScoped); }, 150);
  document.getElementById('searchInput').addEventListener('input', debouncedTxRender);
  ['kindFilter', 'categoryFilter', 'bankFilter', 'sourceFilter', 'amountFilter', 'txSort'].forEach(id => {
    document.getElementById(id).addEventListener('change', () => { txRenderLimit = 50; renderTransactions(lastScoped); });
  });

  document.getElementById('resetTxFiltersBtn').addEventListener('click', () => {
    document.getElementById('searchInput').value = '';
    document.getElementById('kindFilter').value = 'ALL';
    document.getElementById('categoryFilter').value = 'ALL';
    document.getElementById('bankFilter').value = 'ALL';
    document.getElementById('sourceFilter').value = 'ALL';
    document.getElementById('amountFilter').value = 'ALL';
    document.getElementById('txSort').value = 'DATE_DESC';
    txRenderLimit = 50;
    renderTransactions(lastScoped);
  });

  const debouncedMerchRender = debounce(() => { merchantRenderLimit = 40; renderMerchantsLeaderboard(); }, 150);
  document.getElementById('merchantSearch').addEventListener('input', debouncedMerchRender);
  ['merchantCatFilter', 'merchantSort'].forEach(id => {
    document.getElementById(id).addEventListener('change', () => { merchantRenderLimit = 40; renderMerchantsLeaderboard(); });
  });

  // Edit modal
  document.getElementById('editKind').addEventListener('change', toggleWalletRow);
  document.getElementById('editCancelBtn').addEventListener('click', () => document.getElementById('editModal').classList.remove('open'));
  document.getElementById('editSaveBtn').addEventListener('click', saveEditModal);

  // Add Rule modal
  const ruleCat = document.getElementById('ruleCategory');
  ruleCat.innerHTML = [...SpendEngine.DEFAULT_CATEGORIES, 'CC BILL PAYMENT', 'TRANSFER', 'WALLET TOP-UP'].map(c => `<option value="${c}">${c}</option>`).join('');
  document.getElementById('addRuleBtn').addEventListener('click', () => document.getElementById('ruleModal').classList.add('open'));
  document.getElementById('ruleCancelBtn').addEventListener('click', () => document.getElementById('ruleModal').classList.remove('open'));
  document.getElementById('ruleSaveBtn').addEventListener('click', () => {
    const name = document.getElementById('ruleName').value.trim();
    const pattern = document.getElementById('rulePattern').value.trim();
    if (!name || !pattern) return showToast('Enter both a rule name and pattern.');
    state.rules.unshift({
      id: 'r_' + Date.now(),
      name,
      matchField: document.getElementById('ruleField').value,
      pattern,
      isRegex: document.getElementById('ruleIsRegex').checked,
      actionKind: document.getElementById('ruleKind').value,
      category: document.getElementById('ruleCategory').value,
      priority: 95
    });
    document.getElementById('ruleModal').classList.remove('open');
    document.getElementById('ruleName').value = '';
    document.getElementById('rulePattern').value = '';
    saveState();
    reclassifyAndRender();
    showToast('Rule added and applied!');
  });

  // Credit Card Mode Switcher (Cycle / Milestones / All Time) + Prev/Next Stepper
  document.getElementById('ccModePills')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.cc-pill');
    if (!btn) return;
    ccViewMode = btn.dataset.ccMode || 'cycle';
    ccPeriodOffset = 0;
    localStorage.setItem('spendlens_cc_mode', ccViewMode);
    if (lastAnalytics) renderWallets(lastAnalytics);
  });
  document.getElementById('ccPrevBtn')?.addEventListener('click', () => {
    ccPeriodOffset -= 1;
    if (lastAnalytics) renderWallets(lastAnalytics);
  });
  document.getElementById('ccNextBtn')?.addEventListener('click', () => {
    if (ccPeriodOffset < 0) ccPeriodOffset += 1;
    if (lastAnalytics) renderWallets(lastAnalytics);
  });

  // Credit Card Due-Date & Milestone Modal + Known Card Preset auto-fill
  document.getElementById('cardPresetSelect')?.addEventListener('change', (e) => {
    const p = CARD_PRESETS[e.target.value];
    if (!p) return;
    const nickEl = document.getElementById('cardNicknameInput');
    if (nickEl && (!nickEl.value.trim() || p.name !== 'Lifetime Free')) nickEl.value = p.name || nickEl.value;
    document.getElementById('cardMilestoneTargetInput').value = (p.targets || []).join(', ');
    document.getElementById('cardMilestonePeriodInput').value = p.period || 'annual_card';
    document.getElementById('cardSubMilestoneTargetInput').value = p.subTarget || '';
    document.getElementById('cardSubMilestonePeriodInput').value = p.subPeriod || 'quarterly';
    showToast(`Applied ${p.name} milestone tiers — set your Renewal Month and Save!`);
  });
  document.getElementById('addCardBtn').addEventListener('click', () => openCardModal(''));
  document.getElementById('cardCancelBtn').addEventListener('click', () => document.getElementById('cardModal').classList.remove('open'));
  document.getElementById('cardSaveBtn').addEventListener('click', () => {
    const acct = document.getElementById('cardAccountInput').value.trim();
    if (!acct) return showToast('Enter the credit card name (e.g. HDFC credit 6621).');
    const nickname = document.getElementById('cardNicknameInput').value.trim();
    const stmtDay = parseInt(document.getElementById('cardStmtDayInput').value, 10) || null;
    const dueDay = parseInt(document.getElementById('cardDueDayInput').value, 10) || null;
    const limit = parseFloat(document.getElementById('cardLimitInput').value) || 0;
    const manualStmtDueRaw = document.getElementById('cardStmtDueInput')?.value ?? '';
    const lastStatementDue = manualStmtDueRaw === '' ? 0 : (Math.round((parseFloat(manualStmtDueRaw) || 0) * 100) / 100);
    const rawTargetsStr = document.getElementById('cardMilestoneTargetInput').value || '';
    const milestoneTargets = parseMilestoneTargetsStr(rawTargetsStr);
    const milestoneTarget = milestoneTargets[0] || 0;
    const milestonePeriod = document.getElementById('cardMilestonePeriodInput').value || 'annual_card';
    const subMilestoneTarget = parseFloat(document.getElementById('cardSubMilestoneTargetInput').value) || 0;
    const subMilestonePeriod = document.getElementById('cardSubMilestonePeriodInput').value || 'quarterly';
    const presetId = document.getElementById('cardPresetSelect')?.value || '';
    const anniversaryMonth = parseInt(document.getElementById('cardAnnivMonthInput').value, 10) || 1;
    const { key: existingKey, cfg: existingCfg } = findCardConfig(acct);
    const last4 = acct.match(/(\d{4,5})\s*$/)?.[1];
    // Clean up any duplicate key with the same last-4/5 digits so settings never split
    if (last4) {
      for (const k of Object.keys(state.creditCards || {})) {
        if (k !== acct && (k.match(/(\d{4,5})\s*$/)?.[1] || '') === last4) {
          delete state.creditCards[k];
        }
      }
      state.hiddenCards = (state.hiddenCards || []).filter(x => x !== last4);
    }
    state.creditCards[acct] = {
      ...existingCfg,
      nickname,
      presetId,
      stmtDay,
      dueDay,
      limit,
      lastStatementDue,
      ...(lastStatementDue > 0 && !existingCfg.lastStmtEmailDate ? { lastStmtEmailDate: new Date().toISOString() } : {}),
      milestoneTarget,
      milestoneTargets,
      milestonePeriod,
      subMilestoneTarget,
      subMilestonePeriod,
      anniversaryMonth,
      manualDates: true
    };
    document.getElementById('cardModal').classList.remove('open');
    saveState();
    renderAll();
    scheduleAndCheckCardAlerts();
    showToast(`Saved settings for ${nickname || acct}!`);
  });
  document.getElementById('cardDeleteBtn').addEventListener('click', () => {
    if (editingCardKey) {
      const last4 = editingCardKey.match(/(\d{4,5})\s*$/)?.[1] || editingCardKey;
      for (const k of Object.keys(state.creditCards || {})) {
        if (k === editingCardKey || (last4 && (k.match(/(\d{4,5})\s*$/)?.[1] || '') === last4)) {
          delete state.creditCards[k];
        }
      }
      if (!state.hiddenCards.includes(last4)) state.hiddenCards.push(last4);
      document.getElementById('cardModal').classList.remove('open');
      saveState();
      renderAll();
      showToast(`Hid ${editingCardKey} from Credit Cards list.`);
    }
  });

  // Add Wallet
  document.getElementById('addWalletBtn').addEventListener('click', () => {
    const name = prompt('Wallet / Gift Card name (e.g. Flipkart Gift Card, Myntra Credit):');
    if (!name || !name.trim()) return;
    const id = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
    state.wallets.push({ id, name: name.trim(), mode: 'on_spend', defaultCategory: 'SHOPPING' });
    saveState();
    reclassifyAndRender();
    showToast(`Added wallet: ${name.trim()}`);
  });

  // Add Family / Splitwise Person
  document.getElementById('addFamilyBtn').addEventListener('click', () => {
    const person = prompt('Person name (e.g. Tom, Selvee, Nirnay):');
    if (!person || !person.trim()) return;
    const keywords = prompt(`Keywords or UPI IDs to match for ${person.trim()} (separate multiple with |, e.g. THOMAS|98-2@OKAXIS):`, person.trim().toUpperCase());
    if (!keywords || !keywords.trim()) return;
    state.rules.unshift({
      id: 'r_family_' + Date.now(),
      name: `Family: ${person.trim()}`,
      matchField: 'place',
      pattern: keywords.trim(),
      isRegex: true,
      actionKind: 'expense',
      category: 'FAMILY & SPLITWISE',
      familyMember: person.trim(),
      priority: 97
    });
    saveState();
    reclassifyAndRender();
    showToast(`Added ${person.trim()} to Family & Splitwise!`);
  });

  // Dropzone
  const dz = document.getElementById('fileDropzone');
  const fi = document.getElementById('fileInput');
  dz.addEventListener('click', () => fi.click());
  fi.addEventListener('change', e => { if (e.target.files.length) handleFiles(e.target.files); fi.value = ''; });
  dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', e => {
    e.preventDefault();
    dz.classList.remove('dragover');
    if (e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
  });

  // Paste Email Parser
  document.getElementById('parseEmailBtn').addEventListener('click', () => {
    const tx = SpendEngine.parseBankEmail({
      from: document.getElementById('emailFromInput').value,
      subject: document.getElementById('emailSubjectInput').value,
      body: document.getElementById('emailBodyInput').value,
      date: new Date().toISOString()
    });
    if (!tx) return showToast('Could not find an INR/Rs. amount in that email text.');
    mergeRawTransactions([tx]);
    saveState();
    reclassifyAndRender();
    document.getElementById('emailBodyInput').value = '';
    showToast(`Added ${SpendEngine.fmtINR(tx.amount)} (${tx.place}) from email!`);
  });

  // Category Colors Modal + In-app Back button + Android hardware Back support
  document.getElementById('catColorsCloseBtn')?.addEventListener('click', () => document.getElementById('catColorsModal').classList.remove('open'));
  document.getElementById('catColorsDoneBtn')?.addEventListener('click', () => document.getElementById('catColorsModal').classList.remove('open'));
  document.getElementById('catColorsResetBtn')?.addEventListener('click', resetCategoryColors);
  document.getElementById('navBackBtn')?.addEventListener('click', () => goBack(false));
  window.addEventListener('popstate', () => goBack(true));

  const buildSafeBackupJson = () => {
    const safeBackup = {
      ownerName: state.ownerName,
      rawTransactions: state.rawTransactions,
      rules: state.rules,
      merchantMemory: state.merchantMemory,
      wallets: state.wallets,
      creditCards: state.creditCards,
      hiddenCards: state.hiddenCards,
      deletedTxIds: state.deletedTxIds || [],
      categoryColors: state.categoryColors
    };
    const jsonStr = JSON.stringify(safeBackup); // compact JSON saves ~50% size
    const kb = Math.max(1, Math.round(jsonStr.length / 1024));
    const fileName = `spendlens_backup_${new Date().toISOString().slice(0, 10)}.json`;
    return { jsonStr, kb, fileName };
  };

  // Backup (strips secret sync token; supports Capacitor native Filesystem+Share, Web Share, minified clipboard, and desktop download!)
  document.getElementById('exportBackupBtn').addEventListener('click', async () => {
    const { jsonStr, kb, fileName } = buildSafeBackupJson();

    if (state.rawTransactions.length === 0 && Object.keys(state.creditCards || {}).length === 0) {
      showToast('Nothing to export yet!');
      return;
    }

    // 1. Native Android APK (Capacitor Filesystem + Share — works for multi-MB files!)
    const capFs = window.Capacitor?.Plugins?.Filesystem;
    const capShare = window.Capacitor?.Plugins?.Share;
    if (capFs && capShare) {
      try {
        showToast(`Preparing ${fileName} (${kb} KB)…`);
        const written = await capFs.writeFile({
          path: fileName,
          data: jsonStr,
          directory: 'CACHE',
          encoding: 'utf8'
        });
        await capShare.share({
          title: 'SpendLens Full Backup',
          text: `SpendLens backup (${state.rawTransactions.length} txns, ${kb} KB)`,
          url: written.uri,
          dialogTitle: 'Save or Share SpendLens Backup'
        });
        return;
      } catch (e) {
        if (e && /cancel/i.test(String(e.message || e))) return;
        console.warn('Capacitor file share err:', e);
      }
    }

    // 2. Mobile browser Web Share API (text/plain avoids 0-byte bug)
    const isMobileUA = /Android|iPhone|iPad/i.test(navigator.userAgent);
    if (isMobileUA) {
      try {
        const file = new File([jsonStr], fileName, { type: 'text/plain' });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          showToast(`Sharing ${state.rawTransactions.length} txns (${kb} KB)…`);
          await navigator.share({ title: 'SpendLens Backup', text: `SpendLens backup (${state.rawTransactions.length} txns)`, files: [file] });
          return;
        }
      } catch (e) {
        if (e && e.name === 'AbortError') return;
      }
    }

    // 3. Android WebView fallback (old APK without Filesystem plugin)
    if (isMobileUA && window.Capacitor) {
      if (kb <= 350) {
        try {
          await navigator.clipboard.writeText(jsonStr);
          showToast(`Copied full backup (${kb} KB) to clipboard! Save in Notes/Keep, then tap Paste Backup after reinstalling.`);
          return;
        } catch {}
      }
      showToast(`Backup is ${kb} KB (too large for APK WebView). Tap "☁️ Save Backup to Drive" to save the full JSON!`);
      return;
    }

    // 4. Desktop & standard mobile browsers: direct file download
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    showToast(`Downloaded ${state.rawTransactions.length} txns (${kb} KB)!`);
  });

  // 1-Tap Save Full Backup to Google Drive via Apps Script (works for multi-MB backups on any Android APK!)
  document.getElementById('saveBackupToDriveBtn')?.addEventListener('click', async () => {
    const syncUrl = (state.syncConfig?.url || '').trim();
    const syncToken = (state.syncConfig?.token || '').trim();
    if (!syncUrl || !syncToken) {
      showToast('Set your Gmail Sync URL & Token in Setup first.');
      return;
    }
    if (state.rawTransactions.length === 0 && Object.keys(state.creditCards || {}).length === 0) {
      showToast('Nothing to export yet!');
      return;
    }
    const btn = document.getElementById('saveBackupToDriveBtn');
    const origText = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '☁️ Saving…';
    }
    try {
      const { jsonStr, kb, fileName } = buildSafeBackupJson();
      showToast(`Uploading ${fileName} (${kb} KB) to Google Drive…`);
      // Use text/plain to keep this a CORS simple request (no OPTIONS preflight on Apps Script)
      const res = await fetch(syncUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          token: syncToken,
          action: 'save_backup',
          fileName,
          content: jsonStr
        })
      });
      const text = await res.text();
      let data = {};
      try { data = JSON.parse(text); } catch {
        throw new Error('Apps Script needs the v96 doPost update & redeploy.');
      }
      if (!data || !data.ok) {
        throw new Error(data?.error || 'Drive save failed — redeploy Apps Script with v96.');
      }
      showToast(`Saved ${data.fileName || fileName} (${data.kb || kb} KB) to Google Drive → SpendLens Backups!`);
    } catch (err) {
      showToast(`Drive backup error: ${err?.message || err}`);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = origText || '☁️ Save Backup to Drive';
      }
    }
  });

  // Lightweight Settings + Cards + Rules + Colors Backup (always < 20 KB — works on ANY Android WebView!)
  document.getElementById('copySettingsBackupBtn')?.addEventListener('click', async () => {
    const settingsOnly = {
      _spendlensSettingsOnly: true,
      ownerName: state.ownerName,
      rules: state.rules,
      merchantMemory: state.merchantMemory,
      wallets: state.wallets,
      creditCards: state.creditCards,
      hiddenCards: state.hiddenCards,
      categoryColors: state.categoryColors
    };
    const str = JSON.stringify(settingsOnly);
    const kb = Math.max(1, Math.round(str.length / 1024));
    try {
      await navigator.clipboard.writeText(str);
      showToast(`Copied Cards, Milestones, Colors & Rules (${kb} KB)! Save in Notes, then tap "📥 Paste Backup" after reinstalling.`);
    } catch {
      prompt('Copy this settings backup JSON:', str);
    }
  });

  // 1-Tap Paste Backup Modal (handles multi-KB pastes cleanly on Android WebView!)
  const restoreBackupJsonString = (raw) => {
    const txt = (raw || '').trim();
    if (!txt) return showToast('Paste your backup JSON first.');
    try {
      const data = JSON.parse(txt);
      if (data.ownerName) state.ownerName = data.ownerName;
      if (Array.isArray(data.rules) && data.rules.length) state.rules = normalizeRulesList(data.rules);
      if (data.merchantMemory) state.merchantMemory = { ...state.merchantMemory, ...data.merchantMemory };
      if (Array.isArray(data.wallets) && data.wallets.length) state.wallets = normalizeWalletsList(data.wallets);
      if (data.creditCards) state.creditCards = { ...state.creditCards, ...data.creditCards };
      if (Array.isArray(data.hiddenCards)) state.hiddenCards = data.hiddenCards;
      if (data.categoryColors) state.categoryColors = { ...state.categoryColors, ...data.categoryColors };
      let added = 0;
      if (Array.isArray(data.rawTransactions) && data.rawTransactions.length) {
        const res = mergeRawTransactions(data.rawTransactions);
        added = res.added;
      }
      document.getElementById('pasteBackupModal').classList.remove('open');
      document.getElementById('pasteBackupTextarea').value = '';
      saveState();
      reclassifyAndRender();
      scheduleAndCheckCardAlerts();
      showToast(added > 0 ? `Restored backup (+${added} txns, cards & rules)!` : 'Restored Cards, Milestones, Colors & Rules ✓');
    } catch (err) {
      showToast(`Invalid backup JSON: ${err.message || err}`);
    }
  };

  document.getElementById('pasteBackupBtn')?.addEventListener('click', async () => {
    const ta = document.getElementById('pasteBackupTextarea');
    ta.value = '';
    try {
      const clip = await navigator.clipboard.readText();
      if (clip && clip.trim().startsWith('{')) ta.value = clip.trim();
    } catch {}
    document.getElementById('pasteBackupModal').classList.add('open');
    setTimeout(() => ta.focus(), 50);
  });
  document.getElementById('pasteBackupCloseBtn')?.addEventListener('click', () => document.getElementById('pasteBackupModal').classList.remove('open'));
  document.getElementById('pasteBackupCancelBtn')?.addEventListener('click', () => document.getElementById('pasteBackupModal').classList.remove('open'));
  document.getElementById('pasteBackupConfirmBtn')?.addEventListener('click', () => {
    restoreBackupJsonString(document.getElementById('pasteBackupTextarea').value);
  });

  document.getElementById('reclassifyAllBtn').addEventListener('click', () => {
    reclassifyAndRender();
    showToast('Re-ran all rules & deduplication.');
  });

  document.getElementById('forceUpdateAppBtn')?.addEventListener('click', async () => {
    showToast('Saving data & pulling latest SpendLens…');
    try { await saveState(); } catch (_) {}
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.unregister()));
      }
    } catch (_) {}
    location.replace(location.pathname + '?v=' + Date.now());
  });

  document.getElementById('clearDataBtn').addEventListener('click', () => {
    if (!confirm('Clear all imported transactions? (Your custom rules & merchant memory will be kept.)')) return;
    state.rawTransactions = [];
    saveState();
    reclassifyAndRender();
    showToast('Transactions cleared.');
  });

  // AI Export & Prompt Tab (100% Zero-Cloud)
  document.getElementById('openAiAuditBtn')?.addEventListener('click', () => {
    closeInsights();
    switchTab('ai');
  });
  document.getElementById('aiScopeSelect')?.addEventListener('change', (e) => {
    localStorage.setItem('spendlens_ai_scope', e.target.value);
    renderAiTab();
  });
  document.getElementById('aiContextInput')?.addEventListener('input', debounce(() => {
    localStorage.setItem('spendlens_ai_context', document.getElementById('aiContextInput').value.trim());
    renderAiTab();
  }, 250));
  document.getElementById('aiOutlierInput')?.addEventListener('input', debounce(() => {
    localStorage.setItem('spendlens_ai_outlier', document.getElementById('aiOutlierInput').value || '25000');
    renderAiTab();
  }, 250));
  document.getElementById('aiIncludeTxList')?.addEventListener('change', renderAiTab);
  document.getElementById('downloadAiJsonBtn')?.addEventListener('click', downloadAiJsonExport);
  document.getElementById('copyAiPromptBtn')?.addEventListener('click', copyAiPowerPrompt);
  document.getElementById('copyAiInlineBtn')?.addEventListener('click', copyAiInlineAllInOne);

  // Clean up any legacy Gemini API key if previously stored
  localStorage.removeItem('spendlens_gemini_key');
  localStorage.removeItem('spendlens_ai_chat');

  // Wallet Balance Calibration Modal
  const closeWalBal = () => document.getElementById('walletBalModal').classList.remove('open');
  document.getElementById('walletBalCloseBtn')?.addEventListener('click', closeWalBal);
  document.getElementById('walletBalCancelBtn')?.addEventListener('click', closeWalBal);
  document.getElementById('walletBalResetBtn')?.addEventListener('click', () => {
    if (!calibratingWallet) return;
    const w = state.wallets.find(x => x.id === calibratingWallet.id);
    if (w) {
      delete w.anchorBalance;
      delete w.anchorDate;
      delete w.anchorTimestamp;
      delete w.anchorTxIds;
      delete w.balanceOffset;
    }
    closeWalBal();
    saveState();
    renderAll();
    showToast(`Reset ${w?.name || 'wallet'} to auto balance.`);
  });
  document.getElementById('walletBalSaveBtn')?.addEventListener('click', () => {
    if (!calibratingWallet) return;
    const w = state.wallets.find(x => x.id === calibratingWallet.id);
    const val = parseFloat(document.getElementById('walletBalInput').value);
    if (!w || !Number.isFinite(val) || val < 0) return showToast('Enter a valid rupee amount.');

    const now = new Date();
    const todayIso = toIsoDate(now);
    const time24 = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const nowTs = `${todayIso}T${time24}:${String(now.getSeconds()).padStart(2, '0')}`;
    const mode = calibratingWallet.mode || 'set';

    if (mode === 'load' || mode === 'spend') {
      if (val <= 0) return showToast('Enter an amount greater than ₹0.');
      const isLoad = mode === 'load';
      const manualTx = {
        id: `mw_${Date.now().toString(36)}`,
        source: 'manual',
        sources: ['manual'],
        date: todayIso,
        time: time24,
        timeDisplay: time24,
        timestamp: nowTs,
        place: isLoad ? `${w.name.toUpperCase()} — TOP-UP` : `${w.name.toUpperCase()} — SPEND`,
        merchantKey: isLoad ? `${w.name.toUpperCase()} — TOP-UP` : w.name.toUpperCase(),
        amount: Math.round(val * 100) / 100,
        drcr: 'DR',
        account: w.name,
        bank: w.name,
        walletId: w.id,
        axioExpense: '',
        axioIncome: '',
        axioCategory: '',
        category: isLoad ? 'WALLET TOP-UP' : (w.defaultCategory || 'ONLINE FOOD'),
        kind: isLoad ? 'wallet_topup' : 'wallet_spend',
        kindReason: `Manual ${w.name} ${isLoad ? 'top-up' : 'spend'}`,
        tags: '#ManualWallet',
        note: `Manual ${w.name} ${isLoad ? 'load' : 'spend'}`,
        manualOverride: true,
        duplicateOf: null,
        flags: ['Manual entry']
      };
      state.rawTransactions.push(manualTx);
      closeWalBal();
      saveState();
      reclassifyAndRender();
      showToast(`${isLoad ? 'Added' : 'Logged'} ${SpendEngine.fmtINR(val)} ${isLoad ? 'to' : 'from'} ${w.name} ✓`);
      return;
    }

    // 'set' mode: Lock exact current balance right now; any future loads/spends adjust from here automatically!
    const existingWalletTxs = (state.transactions || [])
      .filter(t => !t.duplicateOf && t.walletId === w.id && (t.kind === 'wallet_topup' || t.kind === 'wallet_spend'));
    let maxExistingTs = nowTs;
    for (const t of existingWalletTxs) {
      if ((t.timestamp || '') > maxExistingTs) maxExistingTs = t.timestamp;
    }
    w.anchorBalance = Math.round(val * 100) / 100;
    w.anchorDate = todayIso;
    w.anchorTimestamp = maxExistingTs;
    w.anchorTxIds = existingWalletTxs.map(t => t.id);
    delete w.balanceOffset;
    closeWalBal();
    saveState();
    renderAll();
    showToast(`Locked ${w.name} balance to ${SpendEngine.fmtINR(val)} — tracking live from now ✓`);
  });

  // Edit Regalia Gold GyFTR / SmartBuy Caps
  document.getElementById('editGyftrCapsBtn')?.addEventListener('click', () => {
    const cur = getGyftrCaps();
    const vCap = prompt('Regalia Gold Monthly GyFTR 5X Cap (₹) — default 28125 (3,000 bonus RP):', String(cur.voucherCap));
    if (vCap === null) return;
    const aCap = prompt('Monthly Amazon Pay Voucher Cap (₹) — default 10000:', String(cur.amazonPayCap));
    if (aCap === null) return;
    const updated = {
      voucherCap: Math.max(parseFloat(vCap) || 28125, 1000),
      smartbuyCap: cur.smartbuyCap || 37500,
      amazonPayCap: Math.max(parseFloat(aCap) || 10000, 1000)
    };
    localStorage.setItem('spendlens_gyftr_caps', JSON.stringify(updated));
    renderGyftrTracker();
    showToast('Updated Regalia Gold GyFTR caps ✓');
  });

  // Local System Tray Notifications
  initNotificationsUI();

  loadState();
  setTimeout(() => scheduleAndCheckCardAlerts(), 1200);
});

// =========================================================================
// Known Indian Credit Card Milestone Presets & Multi-Milestone Helpers
// =========================================================================
const CARD_PRESETS = {
  regalia_gold: { name: 'Regalia Gold', targets: [400000, 500000, 750000], period: 'annual_card', subTarget: 150000, subPeriod: 'quarterly' },
  tata_neu_inf: { name: 'Tata Neu Infinity', targets: [300000], period: 'annual_card', subTarget: 0, subPeriod: 'quarterly' },
  dcb_metal: { name: 'Diners Club Black Metal', targets: [800000], period: 'annual_card', subTarget: 400000, subPeriod: 'quarterly' },
  infinia: { name: 'Infinia', targets: [1000000], period: 'annual_card', subTarget: 0, subPeriod: 'quarterly' },
  millennia: { name: 'Millennia', targets: [100000], period: 'annual_card', subTarget: 100000, subPeriod: 'quarterly' },
  sbi_cashback: { name: 'SBI Cashback', targets: [200000], period: 'annual_card', subTarget: 100000, subPeriod: 'monthly' },
  hsbc_live_plus: { name: 'HSBC Live+', targets: [200000], period: 'annual_card', subTarget: 12000, subPeriod: 'monthly' },
  hsbc_travel_one: { name: 'HSBC TravelOne', targets: [800000, 1200000], period: 'annual_card', subTarget: 0, subPeriod: 'quarterly' },
  axis_atlas: { name: 'Axis Atlas', targets: [300000, 750000, 1500000], period: 'annual_card', subTarget: 0, subPeriod: 'quarterly' },
  axis_airtel: { name: 'Axis Airtel', targets: [200000], period: 'annual_card', subTarget: 0, subPeriod: 'quarterly' },
  amex_plat_travel: { name: 'AmEx Platinum Travel', targets: [190000, 400000], period: 'annual_card', subTarget: 0, subPeriod: 'quarterly' },
  amex_mrcc: { name: 'AmEx MRCC', targets: [150000], period: 'annual_card', subTarget: 20000, subPeriod: 'monthly' },
  bob_eterna: { name: 'BOBCARD Eterna', targets: [250000], period: 'annual_card', subTarget: 0, subPeriod: 'quarterly' },
  icici_sapphiro: { name: 'ICICI Sapphiro', targets: [600000], period: 'annual_card', subTarget: 0, subPeriod: 'quarterly' },
  ltf: { name: '', targets: [], period: 'annual_card', subTarget: 0, subPeriod: 'quarterly' }
};

function parseMilestoneTargetsStr(str) {
  return [...new Set(
    String(str || '')
      .split(/[,;\s]+/)
      .map(s => parseFloat(s.replace(/[₹,]/g, '').trim()))
      .filter(n => Number.isFinite(n) && n > 0)
  )].sort((a, b) => a - b);
}

function parseMilestoneTargets(cfg) {
  if (!cfg) return [];
  if (Array.isArray(cfg.milestoneTargets) && cfg.milestoneTargets.length) {
    return [...new Set(cfg.milestoneTargets.map(Number).filter(n => Number.isFinite(n) && n > 0))].sort((a, b) => a - b);
  }
  if (cfg.milestoneTarget && Number(cfg.milestoneTarget) > 0) return [Number(cfg.milestoneTarget)];
  return [];
}

function fmtShortINR(n) {
  if (n >= 100000) {
    const l = n / 100000;
    return `₹${Number.isInteger(l) ? l : l.toFixed(1).replace(/\.0$/, '')}L`;
  }
  if (n >= 1000) {
    const k = n / 1000;
    return `₹${Number.isInteger(k) ? k : k.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return SpendEngine.fmtINR(n);
}

// =========================================================================
// Local System Tray Notifications (Android Capacitor + Desktop Web API)
// =========================================================================
const NOTIF_PREFS_KEY = 'spendlens_notif_prefs';
const NOTIF_FIRED_KEY = 'spendlens_notif_fired';

function getNotifPrefs() {
  try {
    return { enabled: false, due: true, milestone: true, sync: true, ...(JSON.parse(localStorage.getItem(NOTIF_PREFS_KEY) || '{}')) };
  } catch {
    return { enabled: false, due: true, milestone: true, sync: true };
  }
}

function saveNotifPrefs(prefs) {
  localStorage.setItem(NOTIF_PREFS_KEY, JSON.stringify(prefs));
  updateNotifBadgeUI();
}

function updateNotifBadgeUI() {
  const prefs = getNotifPrefs();
  const badge = document.getElementById('notifStatusBadge');
  const btn = document.getElementById('enableNotifBtn');
  if (badge) {
    badge.textContent = prefs.enabled ? 'Active ✓' : 'Off';
    badge.className = prefs.enabled ? 'kpi-badge badge-green' : 'kpi-badge badge-muted';
  }
  if (btn) btn.textContent = prefs.enabled ? '🔕 Pause Notifications' : '🔔 Enable Notifications';
  const dueEl = document.getElementById('notifDueCheck');
  const msEl = document.getElementById('notifMilestoneCheck');
  const syEl = document.getElementById('notifSyncCheck');
  if (dueEl) dueEl.checked = prefs.due !== false;
  if (msEl) msEl.checked = prefs.milestone !== false;
  if (syEl) syEl.checked = prefs.sync !== false;
}

async function requestNotifPermission() {
  const capNotif = window.Capacitor?.Plugins?.LocalNotifications;
  if (capNotif) {
    try {
      const perm = await capNotif.requestPermissions();
      return perm?.display === 'granted';
    } catch { return false; }
  }
  if ('Notification' in window) {
    if (Notification.permission === 'granted') return true;
    const res = await Notification.requestPermission();
    return res === 'granted';
  }
  return false;
}

async function sendLocalNotification(title, body, id = Math.floor(1000 + Math.random() * 9000)) {
  const capNotif = window.Capacitor?.Plugins?.LocalNotifications;
  if (capNotif) {
    try {
      await capNotif.schedule({
        notifications: [{
          id,
          title,
          body,
          schedule: { at: new Date(Date.now() + 800) },
          smallIcon: 'ic_launcher'
        }]
      });
      return true;
    } catch (e) { console.warn('Capacitor notify err:', e); }
  }
  if ('Notification' in window && Notification.permission === 'granted') {
    try {
      if (navigator.serviceWorker?.ready) {
        const reg = await navigator.serviceWorker.ready;
        if (reg.showNotification) {
          await reg.showNotification(title, { body, icon: './icon-192.png', badge: './icon-192.png' });
          return true;
        }
      }
      new Notification(title, { body, icon: './icon-192.png' });
      return true;
    } catch (e) { console.warn('Web notify err:', e); }
  }
  return false;
}

async function scheduleAndCheckCardAlerts() {
  const prefs = getNotifPrefs();
  if (!prefs.enabled) return;
  const cards = computeCreditCardSummaries(lastScoped || [], 0);
  const fmt = SpendEngine.fmtINR;

  // 1. Schedule 7-day daily 9:30 AM CC due-date countdowns on Android APK
  const capNotif = window.Capacitor?.Plugins?.LocalNotifications;
  if (capNotif && prefs.due) {
    try {
      const pending = await capNotif.getPending();
      const oldDueIds = (pending?.notifications || []).filter(n => n.id >= 2000 && n.id < 3000).map(n => ({ id: n.id }));
      if (oldDueIds.length) await capNotif.cancel({ notifications: oldDueIds });

      const toSchedule = [];
      let nextId = 2000;
      const now = new Date();
      for (const c of cards) {
        if (!c.hasGeneratedUnpaidBill || c.daysUntilDue === null) continue;
        const label = c.hasNickname ? c.nickname : c.account;
        for (let d = 7; d >= 0; d--) {
          const offsetDays = c.daysUntilDue - d;
          if (offsetDays < 0) continue;
          const fireAt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays, 9, 30, 0);
          if (fireAt <= now) continue;
          const when = d === 0 ? 'DUE TODAY' : d === 1 ? 'due TOMORROW' : `due in ${d} days`;
          toSchedule.push({
            id: nextId++,
            title: `⏰ ${label} bill ${when}`,
            body: `Due on ${ordinal(c.dueDay)} • ${fmt(c.billedSpend)} billed this cycle.`,
            schedule: { at: fireAt }
          });
          if (nextId >= 2990) break;
        }
      }
      if (toSchedule.length) await capNotif.schedule({ notifications: toSchedule });
    } catch (e) { console.warn('Schedule CC notifs err:', e); }
  }

  // 2. One-time milestone hit & monthly budget cap alerts (deduped in localStorage)
  if (prefs.milestone) {
    let fired = {};
    try { fired = JSON.parse(localStorage.getItem(NOTIF_FIRED_KEY) || '{}') || {}; } catch { fired = {}; }
    let changed = false;
    for (const c of cards) {
      const label = c.hasNickname ? c.nickname : c.account;
      for (const tier of (c.milestoneTargets || [])) {
        if (c.milestoneSpend >= tier) {
          const fk = `ms_${c.last4}_${tier}_${c.milestoneFrom}`;
          if (!fired[fk]) {
            fired[fk] = true;
            changed = true;
            sendLocalNotification(`🎯 ${label} milestone hit!`, `Crossed ${fmt(tier)} (${fmt(c.milestoneSpend)} spent in ${c.milestoneLabel}).`);
          }
        }
      }
      if (c.limit > 0 && c.billedSpend >= c.limit) {
        const fk = `cap_${c.last4}_${c.cycleFrom || new Date().toISOString().slice(0, 7)}`;
        if (!fired[fk]) {
          fired[fk] = true;
          changed = true;
          sendLocalNotification(`⚠️ ${label} budget cap reached`, `Billed ${fmt(c.billedSpend)} vs your ${fmt(c.limit)} cycle limit.`);
        }
      }
    }
    if (changed) localStorage.setItem(NOTIF_FIRED_KEY, JSON.stringify(fired));
  }
}

function initNotificationsUI() {
  updateNotifBadgeUI();
  document.getElementById('enableNotifBtn')?.addEventListener('click', async () => {
    const prefs = getNotifPrefs();
    if (prefs.enabled) {
      saveNotifPrefs({ ...prefs, enabled: false });
      showToast('Notifications paused.');
      return;
    }
    const granted = await requestNotifPermission();
    if (!granted) {
      showToast('Notification permission denied — allow it in browser/Android app settings.');
      return;
    }
    saveNotifPrefs({ ...prefs, enabled: true });
    await scheduleAndCheckCardAlerts();
    showToast('Notifications enabled & CC due alerts scheduled ✓');
  });
  document.getElementById('testNotifBtn')?.addEventListener('click', async () => {
    const granted = await requestNotifPermission();
    if (!granted) return showToast('Allow notification permission first!');
    const ok = await sendLocalNotification('SpendLens Test Alert', 'System tray notifications are working cleanly! 🔔');
    showToast(ok ? 'Sent test notification to your tray!' : 'Could not send notification in this browser.');
  });
  for (const [id, key] of [['notifDueCheck', 'due'], ['notifMilestoneCheck', 'milestone'], ['notifSyncCheck', 'sync']]) {
    document.getElementById(id)?.addEventListener('change', (e) => {
      const prefs = getNotifPrefs();
      prefs[key] = e.target.checked;
      saveNotifPrefs(prefs);
      if (prefs.enabled) scheduleAndCheckCardAlerts();
    });
  }
}

// =========================================================================
// Zero-Cloud AI Export (Structured Anonymized JSON + Power Prompt)
// =========================================================================
function sanitizeLabelForAi(str) {
  return String(str || '')
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+/g, '[UPI]')
    .replace(/\b\d{4,}\b/g, 'XXXX')
    .replace(/\s+/g, ' ')
    .trim();
}

function getAiScopedTransactions() {
  const scope = document.getElementById('aiScopeSelect')?.value || localStorage.getItem('spendlens_ai_scope') || 'LAST_12M';
  const all = state.transactions || [];
  const now = new Date();
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  if (scope === 'CURRENT') {
    const lbl = document.getElementById('periodLabel')?.textContent || 'Selected Period';
    return { txs: lastScoped || [], label: lbl, slug: lbl.toLowerCase().replace(/[^a-z0-9]+/g, '-') };
  }
  if (scope === 'ALL') {
    return { txs: all, label: 'All Time', slug: 'all-time' };
  }
  if (scope === 'THIS_FY') {
    const fyStartY = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    const from = `${fyStartY}-04-01`;
    return { txs: all.filter(t => t.date >= from), label: `FY ${fyStartY}–${String(fyStartY + 1).slice(2)}`, slug: `fy-${fyStartY}` };
  }
  const monthsBack = scope === 'LAST_3M' ? 3 : scope === 'LAST_6M' ? 6 : 12;
  const start = new Date(now.getFullYear(), now.getMonth() - monthsBack, now.getDate());
  const from = iso(start);
  const label = scope === 'LAST_3M' ? 'Last 3 Months' : scope === 'LAST_6M' ? 'Last 6 Months' : 'Last 12 Months';
  const slug = scope === 'LAST_3M' ? 'last-3m' : scope === 'LAST_6M' ? 'last-6m' : 'last-12m';
  return { txs: all.filter(t => t.date >= from), label, slug };
}

function buildAiExportData(includeTransactions = true) {
  const { txs: aiScoped, label: periodLbl, slug } = getAiScopedTransactions();
  const contextNote = (document.getElementById('aiContextInput')?.value || localStorage.getItem('spendlens_ai_context') || '').trim();
  const outlierThreshold = Math.max(parseFloat(document.getElementById('aiOutlierInput')?.value ?? localStorage.getItem('spendlens_ai_outlier') ?? 25000) || 0, 0);

  const active = (aiScoped || []).filter(t => !t.duplicateOf);
  const spends = active.filter(t => t.countsAsSpend);
  const a = SpendEngine.computeAnalytics(aiScoped, state.wallets, state.transactions);

  const isOneOff = (t) => outlierThreshold > 0 && t.amount > outlierThreshold;
  const recurringSpends = spends.filter(t => !isOneOff(t));
  const oneOffSpends = spends.filter(t => isOneOff(t));
  const recTotal = Math.round(recurringSpends.reduce((s, t) => s + t.amount, 0));
  const oneOffTotal = Math.round(oneOffSpends.reduce((s, t) => s + t.amount, 0));

  // Weekend vs weekday daily avg (recurring only, so one-offs don't skew)
  const dayRecMap = {};
  for (const t of recurringSpends) {
    if (t.date) dayRecMap[t.date] = (dayRecMap[t.date] || 0) + t.amount;
  }
  let wkndSum = 0, wkndDays = 0, wkdySum = 0, wkdyDays = 0;
  for (const [d, amt] of Object.entries(dayRecMap)) {
    const dow = new Date(d + 'T00:00:00').getDay();
    if (dow === 0 || dow === 6) { wkndSum += amt; wkndDays++; }
    else { wkdySum += amt; wkdyDays++; }
  }

  // Monthly trend with recurring vs one-off and top 3 categories per month
  const byMonth = {};
  for (const t of spends) {
    const ym = (t.date || '').slice(0, 7);
    if (!ym) continue;
    if (!byMonth[ym]) byMonth[ym] = { month: ym, recurring_inr: 0, one_off_inr: 0, total_inr: 0, tx_count: 0, _cats: {} };
    const m = byMonth[ym];
    if (isOneOff(t)) m.one_off_inr += t.amount;
    else m.recurring_inr += t.amount;
    m.total_inr += t.amount;
    m.tx_count++;
    m._cats[t.category] = (m._cats[t.category] || 0) + t.amount;
  }
  const monthly_trend = Object.values(byMonth)
    .sort((x, y) => x.month.localeCompare(y.month))
    .map(m => ({
      month: m.month,
      recurring_inr: Math.round(m.recurring_inr),
      one_off_inr: Math.round(m.one_off_inr),
      total_inr: Math.round(m.total_inr),
      tx_count: m.tx_count,
      top_categories: Object.entries(m._cats).sort((x, y) => y[1] - x[1]).slice(0, 4).map(([c, v]) => ({ category: c, inr: Math.round(v) }))
    }));

  // Categories breakdown
  const catMap = {};
  for (const t of spends) {
    const c = t.category || 'UNCATEGORIZED';
    if (!catMap[c]) catMap[c] = { category: c, recurring_inr: 0, one_off_inr: 0, total_inr: 0, tx_count: 0 };
    if (isOneOff(t)) catMap[c].one_off_inr += t.amount;
    else catMap[c].recurring_inr += t.amount;
    catMap[c].total_inr += t.amount;
    catMap[c].tx_count++;
  }
  const categories = Object.values(catMap)
    .sort((x, y) => y.total_inr - x.total_inr)
    .map(c => ({
      ...c,
      recurring_inr: Math.round(c.recurring_inr),
      one_off_inr: Math.round(c.one_off_inr),
      total_inr: Math.round(c.total_inr),
      share_pct: a.totalSpend ? Number(((c.total_inr / a.totalSpend) * 100).toFixed(1)) : 0
    }));

  // Top 40 recurring merchants
  const mMap = {};
  for (const t of recurringSpends) {
    const k = sanitizeLabelForAi(t.merchantKey || t.place);
    if (!mMap[k]) mMap[k] = { merchant: k, category: t.category, total_inr: 0, visits: 0 };
    mMap[k].total_inr += t.amount;
    mMap[k].visits++;
  }
  const top_recurring_merchants = Object.values(mMap)
    .sort((x, y) => y.total_inr - x.total_inr)
    .slice(0, 40)
    .map(m => ({ ...m, total_inr: Math.round(m.total_inr), avg_ticket_inr: Math.round(m.total_inr / m.visits) }));

  // One-off major spends
  const one_off_major_spends = oneOffSpends
    .sort((x, y) => y.amount - x.amount)
    .map(t => ({ date: t.date, merchant: sanitizeLabelForAi(t.place), category: t.category, amount_inr: Math.round(t.amount) }));

  // Separate itemized breakdown for Online Groceries, Online Food Delivery, and Online Shopping (Amazon, Meesho, etc.)
  const extractItems = (t) => {
    const rawItems = t.swiggyItems || (t.tags === '#SwiggyReceipt' || t.tags === '#ShoppingReceipt' || /^Items/i.test(t.note || '') ? t.note : '');
    if (!rawItems) return [];
    const cleaned = rawItems.replace(/^Swiggy.*?:\s*/i, '').replace(/^Items(?:\s*\(split order\))?:\s*/i, '');
    return cleaned.split(/,\s*/)
      .map(part => sanitizeLabelForAi(part.replace(/^\d+\s*x\s*/i, '')).slice(0, 72))
      .filter(item => item && item.length >= 3 && !/wallet|receipt|swiggy money|verified via/i.test(item));
  };

  const groceryItemCounts = {};
  const foodItemCounts = {};
  const shoppingItemCounts = {};
  const itemizedGroceryOrders = [];
  const itemizedFoodOrders = [];
  const itemizedShoppingOrders = [];

  for (const t of spends) {
    const items = extractItems(t);
    if (!items.length) continue;
    const isGrocery = t.category === 'GROCERIES' || /INSTAMART|BIGBASKET|BLINKIT|ZEPTO/i.test(t.place || '');
    const isShopping = !isGrocery && (t.category === 'SHOPPING' || /AMAZON|MEESHO|FLIPKART|MYNTRA|NYKAA/i.test(t.place || ''));
    const orderEntry = { date: t.date, merchant: sanitizeLabelForAi(t.place), amount_inr: Math.round(t.amount), items };
    if (isGrocery) {
      itemizedGroceryOrders.push(orderEntry);
      for (const it of items) groceryItemCounts[it] = (groceryItemCounts[it] || 0) + 1;
    } else if (isShopping) {
      itemizedShoppingOrders.push(orderEntry);
      for (const it of items) shoppingItemCounts[it] = (shoppingItemCounts[it] || 0) + 1;
    } else {
      itemizedFoodOrders.push(orderEntry);
      for (const it of items) foodItemCounts[it] = (foodItemCounts[it] || 0) + 1;
    }
  }

  const grocery_items_analysis = {
    itemized_orders_count: itemizedGroceryOrders.length,
    coverage_note: 'Item-level details come from Swiggy Instamart, BigBasket, Blinkit, and Zepto order receipt emails.',
    top_grocery_items: Object.entries(groceryItemCounts).sort((x, y) => y[1] - x[1]).slice(0, 50).map(([item, count]) => ({ item, count })),
    recent_itemized_orders: itemizedGroceryOrders.sort((x, y) => y.date.localeCompare(x.date)).slice(0, 60)
  };

  const food_delivery_items_analysis = {
    itemized_orders_count: itemizedFoodOrders.length,
    top_dishes: Object.entries(foodItemCounts).sort((x, y) => y[1] - x[1]).slice(0, 50).map(([dish, count]) => ({ dish, count })),
    recent_itemized_orders: itemizedFoodOrders.sort((x, y) => y.date.localeCompare(x.date)).slice(0, 60)
  };

  const shopping_items_analysis = {
    itemized_orders_count: itemizedShoppingOrders.length,
    coverage_note: 'Item-level details come from Amazon.in, Meesho, Flipkart, Myntra, Nykaa order confirmation emails or Amazon Order History CSV.',
    top_shopping_items: Object.entries(shoppingItemCounts).sort((x, y) => y[1] - x[1]).slice(0, 50).map(([item, count]) => ({ item, count })),
    itemized_purchases: itemizedShoppingOrders.sort((x, y) => y.amount_inr - x.amount_inr || y.date.localeCompare(x.date)).slice(0, 80)
  };

  // Credit cards (anonymized: nickname + bank + milestone progress, NO card digits)
  const ccSummaries = computeCreditCardSummaries(aiScoped, 0);
  const credit_cards = ccSummaries.map(c => ({
    card_name: c.hasNickname ? c.nickname : c.brand.bank + ' Card',
    bank: c.brand.bank,
    current_cycle_inr: Math.round(c.billedSpend),
    milestone_spend_inr: Math.round(c.milestoneSpend),
    milestone_target_inr: Math.round(c.milestoneTarget || 0),
    milestone_period: c.milestoneTarget > 0 ? c.milestoneLabel : null
  }));

  const payload = {
    meta: {
      app: 'SpendLens',
      currency: 'INR',
      period: periodLbl,
      exported_at: new Date().toISOString().slice(0, 10),
      user_life_events_context: contextNote || null,
      one_off_outlier_threshold_inr: outlierThreshold,
      privacy_note: 'Anonymized export: card digits, account numbers, UPI handles, and raw emails stripped.'
    },
    summary: {
      total_gross_spend_inr: Math.round(a.totalSpend),
      splitwise_family_reimbursements_inr: Math.round(a.totalReimbursements),
      net_personal_spend_inr: Math.round(a.netPersonalSpend),
      recurring_lifestyle_spend_inr: recTotal,
      recurring_tx_count: recurringSpends.length,
      one_off_major_spend_inr: oneOffTotal,
      one_off_tx_count: oneOffSpends.length,
      avg_monthly_recurring_inr: monthly_trend.length ? Math.round(recTotal / monthly_trend.length) : recTotal,
      income_recorded_inr: Math.round(a.totalIncome),
      sub_500_micro_spend_inr: Math.round(a.sub500Total),
      sub_500_tx_count: a.sub500Count,
      avg_weekday_recurring_spend_inr: wkdyDays ? Math.round(wkdySum / wkdyDays) : 0,
      avg_weekend_recurring_spend_inr: wkndDays ? Math.round(wkndSum / wkndDays) : 0
    },
    monthly_trend,
    categories,
    top_recurring_merchants,
    one_off_major_spends,
    grocery_items_analysis,
    food_delivery_items_analysis,
    shopping_items_analysis,
    credit_cards
  };

  if (includeTransactions) {
    payload.transactions = spends
      .sort((x, y) => y.timestamp.localeCompare(x.timestamp))
      .map(t => {
        const row = {
          date: t.date,
          merchant: sanitizeLabelForAi(t.place),
          category: t.category,
          amount_inr: Math.round(t.amount),
          payment_via: t.bank || 'Other',
          is_one_off: isOneOff(t)
        };
        const items = extractItems(t);
        if (items.length) row.items = items;
        return row;
      });
  }

  return { payload, slug, periodLbl, recTotal, oneOffTotal, recurringCount: recurringSpends.length, oneOffCount: oneOffSpends.length };
}

function buildPowerPromptText(periodLbl, contextNote, outlierThreshold) {
  const fmt = SpendEngine.fmtINR;
  return `I've attached my anonymized SpendLens personal finance JSON for **${periodLbl}** (all amounts in INR ₹).

**My Context / Life Events:**
${contextNote || 'No special life events noted — treat spikes above the threshold as potential one-offs and verify with me.'}

**How the JSON is structured:**
- \`summary\`: Overall recurring vs one-off totals (threshold: ${outlierThreshold > 0 ? fmt(outlierThreshold) : 'none'}), reimbursements, micro-spends (<₹500), and weekday vs weekend averages.
- \`monthly_trend\`: Month-by-month recurring vs one-off spend + top categories.
- \`categories\`, \`top_recurring_merchants\`, \`one_off_major_spends\`, \`shopping_items_analysis\` (per-item Amazon, Meesho & online retail purchases), \`grocery_items_analysis\` (per-item Instamart/BigBasket/Blinkit/Zepto grocery orders), \`food_delivery_items_analysis\` (per-dish Swiggy/Zomato orders), \`credit_cards\`, and \`transactions\`.

**Please analyze this deeply and start a conversation with me:**
1. **True Monthly Lifestyle Baseline**: Separate my normal recurring monthly burn from major one-off life events (like wedding / house renovation). What is my real monthly baseline?
2. **Top 5 Money Leaks & Shopping Overspend**: Audit \`shopping_items_analysis\` (Amazon, Meesho, etc.) alongside my top merchants to flag exact products, impulse buys, or sub-categories where I'm overspending — be blunt, not generic.
3. **Food Delivery vs Groceries & Item Patterns**: Analyze Online Food vs Dining Out vs Groceries (and any repeated Swiggy/Instamart/BigBasket items).
4. **Behavioral Patterns**: Spot weekend spikes, sub-₹500 micro-spend creep, subscription/recurring leaks, and any categories trending up over time.
5. **Credit Card & Reward Optimization**: Based on my spend categories and \`credit_cards\` milestones, am I routing spends to the right cards or close to any fee-waiver/milestone targets?
6. **Interactive Follow-Up**: End with 3 sharp clarifying questions so we can build a realistic next-month budget together.`;
}

function renderAiTab() {
  const scopeSel = document.getElementById('aiScopeSelect');
  const savedScope = localStorage.getItem('spendlens_ai_scope');
  if (scopeSel && savedScope && [...scopeSel.options].some(o => o.value === savedScope)) {
    scopeSel.value = savedScope;
  }
  const ctxEl = document.getElementById('aiContextInput');
  if (ctxEl && !ctxEl.dataset.init) {
    ctxEl.value = localStorage.getItem('spendlens_ai_context') || '';
    ctxEl.dataset.init = '1';
  }
  const outEl = document.getElementById('aiOutlierInput');
  if (outEl && !outEl.dataset.init) {
    outEl.value = localStorage.getItem('spendlens_ai_outlier') || '25000';
    outEl.dataset.init = '1';
  }

  const includeTx = document.getElementById('aiIncludeTxList')?.checked ?? true;
  const { payload, periodLbl, recTotal, oneOffTotal, recurringCount, oneOffCount } = buildAiExportData(includeTx);
  const fmt = SpendEngine.fmtINR;
  const kb = Math.max(1, Math.round(JSON.stringify(payload).length / 1024));

  const statsEl = document.getElementById('aiExportStats');
  if (statsEl) {
    statsEl.innerHTML = `<strong>${escapeHtml(periodLbl)}</strong>: ${recurringCount} recurring spends (${fmt(recTotal)}) • ${oneOffCount} one-offs (${fmt(oneOffTotal)}) • JSON size ~<strong>${kb} KB</strong>`;
  }
  const prevEl = document.getElementById('aiPromptPreview');
  if (prevEl) {
    prevEl.textContent = buildPowerPromptText(periodLbl, payload.meta.user_life_events_context, payload.meta.one_off_outlier_threshold_inr);
  }
}

async function downloadAiJsonExport() {
  const includeTx = document.getElementById('aiIncludeTxList')?.checked ?? true;
  const { payload, slug } = buildAiExportData(includeTx);
  const jsonStr = JSON.stringify(payload, null, 2);
  const kb = Math.max(1, Math.round(jsonStr.length / 1024));
  const fileName = `spendlens-ai-${slug}-${new Date().toISOString().slice(0, 10)}.json`;

  const isMobileShare = /Android|iPhone|iPad/i.test(navigator.userAgent);
  if (isMobileShare && navigator.share && typeof File !== 'undefined') {
    try {
      const file = new File([jsonStr], fileName, { type: 'text/plain' });
      if (!navigator.canShare || navigator.canShare({ files: [file] })) {
        await navigator.share({ title: 'SpendLens AI Export', files: [file] });
        showToast(`Shared ${fileName} (${kb} KB)!`);
        return;
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }

  const blob = new Blob([jsonStr], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  showToast(`Downloaded ${fileName} (${kb} KB)! Attach it in your AI chat.`);
}

async function copyAiPowerPrompt() {
  const { payload, periodLbl } = buildAiExportData(false);
  const prompt = buildPowerPromptText(periodLbl, payload.meta.user_life_events_context, payload.meta.one_off_outlier_threshold_inr);
  try {
    await navigator.clipboard.writeText(prompt);
    showToast('Copied Power Prompt! Paste it alongside your JSON file.');
  } catch {
    showToast('Could not access clipboard — expand Preview Power Prompt to copy.');
  }
}

async function copyAiInlineAllInOne() {
  const { payload, periodLbl } = buildAiExportData(false); // compact summary without raw tx array so it fits any paste box cleanly
  const prompt = buildPowerPromptText(periodLbl, payload.meta.user_life_events_context, payload.meta.one_off_outlier_threshold_inr)
    + `\n\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``;
  try {
    await navigator.clipboard.writeText(prompt);
    showToast('Copied Prompt + Compact JSON! Paste directly into any AI chat.');
  } catch {
    showToast('Clipboard blocked — use Download JSON instead.');
  }
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}
function escapeJs(str) {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\r\n]+/g, ' ');
}
