const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const html = read('index.html');
const css = read('styles.css');
const appJs = read('app.js');
const engineJs = read('engine.js');
const swJs = read('sw.js');
const gs = read('gmail_sync.gs');

describe('Code Syntax & Cache Version Integrity', () => {
  it('all JS and Apps Script files parse without syntax errors', () => {
    for (const [name, src] of [['engine.js', engineJs], ['app.js', appJs], ['sw.js', swJs], ['gmail_sync.gs', gs]]) {
      assert.doesNotThrow(() => new Function(src), `Syntax error in ${name}`);
    }
  });

  it('index.html ?v=XX query params match sw.js CACHE_NAME version', () => {
    const swMatch = swJs.match(/CACHE_NAME\s*=\s*['"]spendlens-v(\d+)['"]/);
    assert.ok(swMatch, 'CACHE_NAME not found in sw.js');
    const swVer = swMatch[1];

    const refs = [...html.matchAll(/(styles\.css|engine\.js|app\.js)\?v=(\d+)/g)];
    assert.equal(refs.length, 3, 'Expected 3 versioned asset refs in index.html');
    for (const [, file, ver] of refs) {
      assert.equal(ver, swVer, `${file}?v=${ver} does not match sw.js spendlens-v${swVer}`);
    }
  });
});

describe('UI DOM & Inline Handler Contract', () => {
  it('has all 6 bottom nav tabs and matching tab panels', () => {
    const requiredTabs = ['overview', 'breakdown', 'transactions', 'wallets', 'ai', 'import'];
    for (const tab of requiredTabs) {
      assert.match(html, new RegExp(`class="bnav-btn[^"]*"[^>]*data-tab="${tab}"`), `Missing bottom nav button for ${tab}`);
      assert.match(html, new RegExp(`id="tab-${tab}"`), `Missing tab panel #tab-${tab}`);
    }
  });

  it('has all core DOM IDs rendered by app.js', () => {
    const coreIds = [
      'kpiGrid', 'dueBannerBox', 'homeWidgetsRow', 'homeCcStrip',
      'creditCardsGrid', 'walletGrid', 'bottomNav', 'toast',
      'syncGmailBtn', 'monthFilter', 'periodLabel', 'cardModalTitle', 'cardStmtDueInput',
      'editDeleteBtn', 'editAmountInput', 'editAccountInput', 'editDateInput', 'editTimeInput', 'editExcludeToggleBtn',
      'addSpendBtn', 'addSpendModal', 'addSpendAmount', 'addSpendDate', 'addSpendTime', 'addSpendMerchant',
      'bulkToggleBtn', 'bulkActionBar', 'restoreHiddenCardsBtn', 'syncSkippedList'
    ];
    for (const id of coreIds) {
      assert.match(html, new RegExp(`id="${id}"`), `Missing DOM element #${id} in index.html`);
    }
  });

  it('every onclick handler function in index.html exists in app.js', () => {
    const fnNames = new Set();
    for (const m of html.matchAll(/onclick="([^"]+)"/g)) {
      for (const call of m[1].matchAll(/(?<!\.)\b([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/g)) {
        const name = call[1];
        if (!['event', 'document', 'window', 'confirm', 'alert', 'open', 'close'].includes(name)) {
          fnNames.add(name);
        }
      }
    }
    assert.ok(fnNames.size > 0, 'Expected onclick handlers in index.html');
    for (const fn of fnNames) {
      assert.match(appJs, new RegExp(`function\\s+${fn}\\s*\\(`), `onclick handler ${fn}() not defined in app.js`);
    }
  });
});

describe('Mobile Layout & Bottom Nav Guardrails', () => {
  it('index.html viewport locks pinch-zoom and enables viewport-fit=cover', () => {
    assert.match(html, /viewport-fit=cover/);
    assert.match(html, /user-scalable=no/);
  });

  it('styles.css prevents horizontal drift and locks mobile flex viewport + safe-area bottom nav', () => {
    assert.match(css, /html\s*\{[^}]*overflow-x:\s*(clip|hidden)/s);
    assert.match(css, /body\s*\{[^}]*overflow-x:\s*(clip|hidden)/s);
    assert.match(css, /body\.mobile-view\s*\{[^}]*height:\s*100dvh[^}]*display:\s*flex/s);
    assert.match(css, /body\.mobile-view\s+\.bottom-nav\s*\{[^}]*repeat\(6,\s*minmax\(0,\s*1fr\)\)[^}]*safe-area-inset-bottom/s);
    assert.match(css, /\.home-widget\s*\{[^}]*min-width:\s*0/s);
  });
});

describe('CC Paid/Not Paid & Gmail Apps Script Contract', () => {
  it('app.js renders dedicated Paid / Not Paid toggle and syncs to Calendar', () => {
    assert.match(appJs, /function\s+markCardPaid\s*\(/);
    assert.match(appJs, /function\s+unmarkCardPaid\s*\(/);
    assert.match(appJs, /function\s+syncCardPaidToCalendar\s*\(/);
    assert.match(appJs, /☐ Not Paid/);
    assert.match(appJs, /✓ Paid/);
  });

  it('gmail_sync.gs supports mark_paid/unmark_paid, BoB/CRED payments, and HSBC e-statements', () => {
    assert.match(gs, /action === 'mark_paid'/);
    assert.match(gs, /action === 'unmark_paid'/);
    assert.match(gs, /clearCalendarRemindersForCard/);
    assert.match(gs, /isCardTagMatch/);
    assert.match(gs, /isManualPaidForCard/);
    assert.match(gs, /cleanupPastCalendarReminders/);
    assert.match(gs, /bobfinancial/);
    assert.match(gs, /bankofbaroda/);
    assert.match(gs, /cred\.club/);
    assert.match(gs, /e-statement/i);
    assert.match(gs, /amazon\.in/);
    assert.match(gs, /meesho\.com/);
    assert.match(gs, /dominos\.co\.in/);
  });

  it('privacy guardrail: no personal tokens or CSV/backup files committed in repo root', () => {
    assert.match(gs, /const\s+SYNC_TOKEN\s*=\s*'CHANGE_ME_TO_YOUR_SECRET'/, 'Real SYNC_TOKEN must never be committed!');
    const rootFiles = fs.readdirSync(ROOT);
    const forbidden = rootFiles.filter(f => /\.(csv)$/i.test(f) || /^spendlens_backup_|^gmail_spends_|^swiggy_orders_/i.test(f));
    assert.deepEqual(forbidden, [], `Personal data files found in repo root: ${forbidden.join(', ')}`);
  });

  it('performance guardrail: saveState uses async IndexedDB only, deletedTxIds persisted, sw.js is stale-while-revalidate, and no recomputeAll()', () => {
    assert.match(appJs, /deletedTxIds:\s*state\.deletedTxIds/);
    assert.match(appJs, /TWO_HOURS_MS/);
    assert.doesNotMatch(appJs, /localStorage\.setItem\(STORAGE_KEY/);
    assert.doesNotMatch(appJs, /\brecomputeAll\s*\(/);
    assert.match(swJs, /return cached \|\| networkFetch/);
  });

  it('card section guardrail: excludes debit/savings/wallet/upi/fastag cards, has HSBC TravelOne preset, and 1-tap Hide', () => {
    assert.match(appJs, /const NON_CC_RE = \/debit\|fastag\|wallet\|swiggy\|upi\|savings\|current\|atm\/i/);
    assert.match(appJs, /if \(NON_CC_RE\.test\(k\)\) continue;/);
    assert.match(appJs, /hsbc_travel_one:\s*\{[^}]*800000,\s*1200000/);
    assert.match(html, /value="hsbc_travel_one"/);
    assert.match(appJs, /function\s+hideCardFromSection\s*\(/);
    assert.match(appJs, /billCycleLabel/);
    assert.match(gs, /reversal OR reversed OR refund/);
  });

  it('v96: supports 1-tap Save Backup to Google Drive via Apps Script doPost', () => {
    assert.match(html, /id="saveBackupToDriveBtn"/);
    assert.match(appJs, /saveBackupToDriveBtn/);
    assert.match(appJs, /action:\s*'save_backup'/);
    assert.match(gs, /function\s+doPost\s*\(/);
    assert.match(gs, /action === 'save_backup'/);
    assert.match(gs, /DriveApp/);
  });
});
