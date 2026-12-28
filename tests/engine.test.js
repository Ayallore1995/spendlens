const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const engineSrc = fs.readFileSync(path.join(ROOT, 'engine.js'), 'utf8');
const SpendEngine = new Function(engineSrc + '\nreturn SpendEngine;')();

describe('SpendEngine — Bank Email Parsing', () => {
  it('parses DCB non-comma amounts without 3-digit truncation', () => {
    const cases = [
      { body: 'Your DCB Bank A/c XX1234 is debited by INR 1500.00 on 20-Dec-2026 at AMAZON PAY.', expected: 1500 },
      { body: 'Your DCB Bank A/c XX1234 is debited for Rs.12345.50 towards SWIGGY.', expected: 12345.5 },
      { body: 'INR 4500 has been debited from your DCB Bank account ending 1234 at ZOMATO.', expected: 4500 },
      { body: 'Your DCB Bank A/c XX1234 is debited by Rs. 1,23,456.78 at MAKE MY TRIP.', expected: 123456.78 },
      { body: 'Your DCB Bank A/c XX1234 is debited by INR 850 at UBER.', expected: 850 }
    ];
    for (const c of cases) {
      const tx = SpendEngine.parseBankEmail({
        subject: 'DCB Bank Transaction Alert',
        from: 'alerts@dcbbank.com',
        date: '2026-12-20T10:30:00Z',
        body: c.body
      });
      assert.ok(tx, `Expected transaction for: ${c.body}`);
      assert.equal(tx.bank, 'DCB');
      assert.equal(tx.amount, c.expected);
      assert.equal(tx.drcr, 'DR');
    }
  });

  it('parses HDFC credit card spend and identifies card account', () => {
    const tx = SpendEngine.parseBankEmail({
      subject: 'Alert: Update on your HDFC Bank Credit Card',
      from: 'alerts@hdfcbank.net',
      date: '2026-12-19T14:15:00Z',
      body: 'Dear Cardmember, Rs 2,499.00 has been spent on your HDFC Bank Credit Card ending 8821 at SWIGGY on 19-12-2026.'
    });
    assert.ok(tx);
    assert.equal(tx.bank, 'HDFC');
    assert.equal(tx.amount, 2499);
    assert.equal(tx.drcr, 'DR');
    assert.match(tx.account, /HDFC credit 8821/i);
  });

  it('parses HDFC "Thank you for using your Credit Card ... for Rs. 3,300.00" alert', () => {
    const tx = SpendEngine.parseBankEmail({
      subject: 'Alert: Update on your HDFC Bank Credit Card',
      from: 'alerts@hdfcbank.net',
      date: '2026-12-23T14:00:00Z',
      body: 'Dear Cardmember, Thank you for using your HDFC Bank Credit Card ending 6621 for Rs. 3,300.00 at TEST MERCHANT on 23-12-2026.'
    });
    assert.ok(tx);
    assert.equal(tx.bank, 'HDFC');
    assert.equal(tx.amount, 3300);
    assert.equal(tx.drcr, 'DR');
    assert.match(tx.account, /HDFC credit 6621/i);
  });

  it('parses HDFC ₹6,000 credit card reversal even when body mentions "purchase" and classifies as refund', () => {
    const tx = SpendEngine.parseBankEmail({
      subject: 'Alert: Transaction Reversal on your HDFC Bank Credit Card',
      from: 'alerts@hdfcbank.net',
      date: '2026-12-24T09:00:00Z',
      body: 'Dear Cardmember, Your purchase of Rs. 6,000.00 on HDFC Bank Credit Card ending 6621 at TEST STORE has been reversed.'
    });
    assert.ok(tx);
    assert.equal(tx.bank, 'HDFC');
    assert.equal(tx.amount, 6000);
    assert.equal(tx.drcr, 'CR');
    const [cls] = SpendEngine.classifyAll([tx], SpendEngine.DEFAULT_RULES);
    assert.equal(cls.kind, 'refund');
    assert.equal(cls.category, 'REFUND');
    assert.equal(cls.countsAsSpend, false);
  });

  it("parses direct Domino's order receipt email and categorizes DOMINO'S as RESTAURANTS & DINING", () => {
    const tx = SpendEngine.parseBankEmail({
      subject: "Your Domino's Pizza Order Confirmation",
      from: 'orders@dominos.co.in',
      date: '2026-12-26T15:30:00Z',
      body: "Thank you for ordering from Domino's! Grand Total: Rs. 548.00"
    });
    assert.ok(tx);
    assert.equal(tx.amount, 548);
    assert.equal(tx.drcr, 'DR');
    const [cls] = SpendEngine.classifyAll([tx], SpendEngine.DEFAULT_RULES);
    assert.equal(cls.category, 'RESTAURANTS & DINING');
  });

  it('parses a threaded/reply HDFC ₹3,300 email using its own amount rather than a quoted earlier transaction', () => {
    const tx = SpendEngine.parseBankEmail({
      subject: 'Re: Alert: Update on your HDFC Bank Credit Card',
      from: 'alerts@hdfcbank.net',
      date: '2026-12-23T18:10:00Z',
      body: 'Dear Cardmember, Rs. 3,300.00 has been spent on your HDFC Bank Credit Card ending 6621 at TEST MERCHANT on 23-12-2026.\n\nOn Wed, Dec 23, 2026 at 10:00 AM HDFC Bank wrote:\n> Dear Cardmember, Rs. 1,200.00 has been spent on your HDFC Bank Credit Card ending 6621 at EARLIER STORE.'
    });
    assert.ok(tx);
    assert.equal(tx.bank, 'HDFC');
    assert.equal(tx.amount, 3300);
    assert.equal(tx.drcr, 'DR');
  });

  it('parses HSBC credit card spend', () => {
    const tx = SpendEngine.parseBankEmail({
      subject: 'HSBC Credit Card Transaction Alert',
      from: 'alerts@hsbc.co.in',
      date: '2026-12-18T11:00:00Z',
      body: 'INR 3,250.00 was spent on your HSBC Credit Card ending 4321 at BIGBASKET on 18/12/26.'
    });
    assert.ok(tx);
    assert.equal(tx.bank, 'HSBC');
    assert.equal(tx.amount, 3250);
    assert.match(tx.account, /HSBC credit 4321/i);
  });

  it('rejects OTPs, promos, failed payments, and credit card statements as transactions', () => {
    const junk = [
      { subject: 'Your OTP is 482910', from: 'alerts@hdfcbank.net', body: 'Use OTP 482910 for Rs. 5000 transaction.' },
      { subject: 'Transaction Failed', from: 'alerts@dcbbank.com', body: 'Your payment of INR 1500.00 has failed.' },
      { subject: 'Your Monthly Credit Card Statement', from: 'statements@bobfinancial.com', body: 'Total Amount Due Rs. 14,500.00 Due Date 05 Jan 2027.' },
      { subject: 'Celebrate bigger this festive season with Flipkart Axis Bank Credit Card', from: 'alerts@axisbank.com', body: 'Spend Rs. 54,961 and get cashback!' }
    ];
    for (const j of junk) {
      const tx = SpendEngine.parseBankEmail({ ...j, date: '2026-12-20T09:00:00Z' });
      assert.equal(tx, null, `Should reject non-transaction email: ${j.subject}`);
    }
  });

  it('auto-silences legacy already-imported Axis festive promo rows during classifyAll', () => {
    const legacyPromo = {
      id: 'gm_promo1', source: 'gmail', sources: ['gmail'], date: '2026-11-30', time: '13:08',
      place: 'CELEBRATE BIGGER THIS FESTIVE SEASON WITH FL', merchantKey: 'CELEBRATE BIGGER THIS FESTIVE SEASON WITH FL',
      amount: 48111, drcr: 'DR', account: 'Axis credit 0533', bank: 'Axis', note: 'Axis promo', flags: [], duplicateOf: null
    };
    const res = SpendEngine.classifyAll([legacyPromo], SpendEngine.DEFAULT_RULES);
    assert.equal(res[0].countsAsSpend, false);
    assert.equal(res[0].kind, 'verification');
  });
});

describe('SpendEngine — Credit Card Statement Parsing', () => {
  it('parses BoB statement with due date and total amount due', () => {
    const stmt = SpendEngine.parseCreditCardStatement({
      subject: 'Your BOBCARD Statement for Dec 2026',
      from: 'statements@bobfinancial.com',
      date: '2026-12-10T08:00:00Z',
      body: 'Dear Customer, Your BOBCARD ending 9012 statement is ready. Statement Date: 10 Dec 2026. Payment Due Date: 30 Dec 2026. Total Amount Due: Rs. 14520.00.'
    });
    assert.ok(stmt);
    assert.equal(stmt.account, 'BOB credit 9012');
    assert.equal(stmt.dueDay, 30);
    assert.equal(stmt.stmtDay, 10);
    assert.equal(stmt.lastStatementDue, 14520);
  });

  it('parses Axis statement with masked 4-digit (********0533) and 2-digit (XX53) card numbers', () => {
    const stmt4 = SpendEngine.parseCreditCardStatement({
      subject: 'Your Axis Bank Credit Card Statement',
      from: 'cc.statements@axisbank.com',
      date: '2026-12-15T08:00:00Z',
      body: 'Card No. 4514********0533. Statement Date: 15-Dec-2026. Payment Due Date: 04-Jan-2027. Total Amount Due: INR 18,450.00.'
    });
    assert.ok(stmt4);
    assert.equal(stmt4.account, 'Axis credit 0533');
    assert.equal(stmt4.dueDay, 4);
    assert.equal(stmt4.lastStatementDue, 18450);

    const stmt2 = SpendEngine.parseCreditCardStatement({
      subject: 'Axis Bank Credit Card Statement for Card XX53',
      from: 'cc.statements@axisbank.com',
      date: '2026-12-15T08:00:00Z',
      body: 'Your Axis Bank Credit Card ending XX53 statement is generated. Due Date: 04 Jan 2027. Total Amount Due: Rs. 18450.'
    });
    assert.ok(stmt2);
    assert.equal(stmt2.account, 'Axis credit XX53');
    assert.equal(stmt2.dueDay, 4);
    assert.equal(stmt2.lastStatementDue, 18450);
  });

  it('does not hang on long ASCII divider lines (no catastrophic regex backtracking)', () => {
    const t0 = performance.now();
    const res1 = SpendEngine.parseCreditCardStatement({
      subject: 'Your Axis Bank Credit Card Statement',
      from: 'cc.statements@axisbank.com',
      date: '2026-12-15T08:00:00Z',
      body: 'Your statement for card ' + '*'.repeat(100) + ' no digits here ' + 'x'.repeat(100) + ' Due Date: 04 Jan 2027'
    });
    const elapsed = performance.now() - t0;
    assert.equal(res1, null);
    assert.ok(elapsed < 50, `parseCreditCardStatement took too long: ${elapsed.toFixed(1)}ms`);
  });

  it('parses HSBC PDF-only e-statement / bill-generated notice without due date or amount', () => {
    const stmt = SpendEngine.parseCreditCardStatement({
      subject: 'Your HSBC Credit Card e-statement is ready',
      from: 'hsbc@hsbc.co.in',
      date: '2026-12-20T09:00:00Z',
      body: 'Dear Customer, Your HSBC Credit Card bill has been generated for card ending 4321. Please check the attached PDF.'
    });
    assert.ok(stmt);
    assert.equal(stmt.account, 'HSBC credit 4321');
    assert.equal(stmt.stmtDay, 20);
    assert.equal(stmt.dueDay, null);
    assert.equal(stmt.lastStatementDue, 0);
  });
});

describe('SpendEngine — Deduplication & Legacy Healing', () => {
  it('auto-heals legacy pre-v70 3-digit truncated DCB entry when full-amount entry exists', () => {
    const oldTx = {
      id: 'gm_old', source: 'gmail', sources: ['gmail'], date: '2026-12-20', time: '14:22',
      place: 'AMAZON', merchantKey: 'AMAZON', amount: 150, drcr: 'DR',
      account: 'DCB 1234', bank: 'DCB', note: 'DCB Bank Transaction Alert', flags: [], duplicateOf: null
    };
    const newTx = {
      id: 'gm_new', source: 'gmail', sources: ['gmail'], date: '2026-12-20', time: '14:22',
      place: 'AMAZON', merchantKey: 'AMAZON', amount: 1500, drcr: 'DR',
      account: 'DCB 1234', bank: 'DCB', note: 'DCB Bank Transaction Alert', flags: [], duplicateOf: null
    };
    const res = SpendEngine.classifyAll([oldTx, newTx], []);
    assert.equal(res.find(t => t.id === 'gm_old').duplicateOf, 'gm_new');
    assert.equal(res.find(t => t.id === 'gm_new').duplicateOf, null);
  });

  it('deduplicates matching Axio CSV + Gmail transactions so spend is never double-counted', () => {
    const axioTx = {
      id: 'ax_1', source: 'axio', sources: ['axio'], date: '2026-12-19', time: '19:45',
      place: 'SWIGGY', merchantKey: 'SWIGGY', amount: 642, drcr: 'DR',
      account: 'HDFC credit 8821', bank: 'HDFC', note: '', flags: [], duplicateOf: null
    };
    const gmailTx = {
      id: 'gm_1', source: 'gmail', sources: ['gmail'], date: '2026-12-19', time: '19:45',
      place: 'SWIGGY', merchantKey: 'SWIGGY', amount: 642, drcr: 'DR',
      account: 'HDFC credit 8821', bank: 'HDFC', note: 'HDFC Alert', flags: [], duplicateOf: null
    };
    const res = SpendEngine.classifyAll([axioTx, gmailTx], []);
    const active = res.filter(t => !t.duplicateOf);
    assert.equal(active.length, 1);
    assert.equal(active[0].amount, 642);
  });

  it('deduplicates duplicate ICICI credit card alerts for the same ₹2,000 transaction within a few minutes', () => {
    const icici1 = {
      id: 'gm_ic1', source: 'gmail', sources: ['gmail'], date: '2026-12-20', time: '16:10',
      place: 'ICICI CARD SPEND', merchantKey: 'ICICI CARD SPEND', amount: 2000, drcr: 'DR',
      account: 'ICICI 4001', bank: 'ICICI', note: 'Transaction Alert', flags: [], duplicateOf: null
    };
    const icici2 = {
      id: 'gm_ic2', source: 'gmail', sources: ['gmail'], date: '2026-12-20', time: '16:12',
      place: 'AMAZON PAY', merchantKey: 'AMAZON PAY', amount: 2000, drcr: 'DR',
      account: 'ICICI credit 4001', bank: 'ICICI', note: 'ICICI Credit Card Alert', flags: [], duplicateOf: null
    };
    const res = SpendEngine.classifyAll([icici1, icici2], SpendEngine.DEFAULT_RULES);
    const active = res.filter(t => !t.duplicateOf);
    assert.equal(active.length, 1);
    assert.equal(active[0].amount, 2000);
    assert.match(active[0].account, /ICICI credit 4001/i);
  });

  it('deduplicates ICICI credit card ₹2,000 charge + Amazon Pay FASTag confirmation email and categorizes as FUEL & CAR', () => {
    const iciciCard = {
      id: 'gm_ic_amz', source: 'gmail', sources: ['gmail'], date: '2026-12-20', time: '11:05',
      place: 'AMAZON PAY', merchantKey: 'AMAZON PAY', amount: 2000, drcr: 'DR',
      account: 'ICICI credit 4001', bank: 'ICICI', note: 'ICICI Bank Credit Card Alert', flags: [], duplicateOf: null
    };
    const amzFastag = {
      id: 'gm_amz_ft', source: 'gmail', sources: ['gmail'], date: '2026-12-20', time: '11:06',
      place: 'AMAZON PAY FASTAG', merchantKey: 'AMAZON PAY FASTAG', amount: 2000, drcr: 'DR',
      account: 'Amazon Pay', bank: 'Amazon Pay', walletId: 'amazon_pay',
      note: 'Your Amazon Pay FASTag recharge of Rs. 2000 is successful', flags: [], duplicateOf: null
    };
    const res = SpendEngine.classifyAll([amzFastag, iciciCard], SpendEngine.DEFAULT_RULES);
    const active = res.filter(t => !t.duplicateOf);
    assert.equal(active.length, 1);
    assert.equal(active[0].id, 'gm_ic_amz');
    assert.equal(active[0].amount, 2000);
    assert.equal(active[0].category, 'FUEL & CAR');
    assert.match(active[0].place, /FASTAG/i);
  });
});

describe('SpendEngine — Axio CSV & Analytics / Wallet Ledger', () => {
  it('parses Axio CSV rows and computes net personal spend accurately', () => {
    const csv = [
      'DATE,TIME,PLACE,AMOUNT,DR/CR,ACCOUNT,EXPENSE,INCOME,CATEGORY,TAGS,NOTE',
      '2026-12-18,09:30 AM,SWIGGY INSTAMART,780.00,DR,HDFC credit 8821,Yes,No,GROCERIES,,',
      '2026-12-18,06:00 PM,SALARY CREDIT,50000.00,CR,HDFC 1122,No,Yes,INCOME,,',
      '2026-12-19,10:00 AM,CRED CLUB,12000.00,DR,HDFC 1122,No,No,BILL PAYMENT,,'
    ].join('\n');
    const parsed = SpendEngine.parseAxioCSV(csv);
    assert.equal(parsed.transactions.length, 3);
    const classified = SpendEngine.classifyAll(parsed.transactions, SpendEngine.DEFAULT_RULES);
    const analytics = SpendEngine.computeAnalytics(classified, SpendEngine.DEFAULT_WALLETS);
    assert.equal(analytics.netPersonalSpend, 780);
    assert.equal(analytics.totalIncome, 50000);
  });

  it('respects manual wallet balance anchor and tracks post-anchor spends', () => {
    const txs = SpendEngine.classifyAll([
      {
        id: 'w1', source: 'gmail', sources: ['gmail'], date: '2026-12-18', time: '12:00',
        place: 'SWIGGY — MEGHANA FOODS', merchantKey: 'SWIGGY', amount: 200, drcr: 'DR',
        account: 'Swiggy Money', bank: 'Swiggy Money', walletId: 'swiggy_money',
        kind: 'wallet_spend', category: 'ONLINE FOOD', flags: [], duplicateOf: null
      },
      {
        id: 'w2', source: 'gmail', sources: ['gmail'], date: '2026-12-20', time: '13:00',
        place: 'SWIGGY INSTAMART', merchantKey: 'SWIGGY INSTAMART', amount: 150, drcr: 'DR',
        account: 'Swiggy Money', bank: 'Swiggy Money', walletId: 'swiggy_money',
        kind: 'wallet_spend', category: 'GROCERIES', flags: [], duplicateOf: null
      }
    ], []);
    const wallets = SpendEngine.DEFAULT_WALLETS.map(w =>
      w.id === 'swiggy_money' ? { ...w, mode: 'on_spend', anchorBalance: 500, anchorDate: '2026-12-19' } : w
    );
    const analytics = SpendEngine.computeAnalytics(txs, wallets);
    const swiggy = analytics.walletLedger.find(w => w.id === 'swiggy_money');
    assert.ok(swiggy);
    assert.equal(swiggy.isAnchored, true);
    assert.equal(swiggy.liveBalance, 350);
  });
});

describe('SpendEngine — Shared Helpers & Billing-Cycle Math', () => {
  it('computes exact billing cycle range before and after statement day', () => {
    // On Dec 26 with stmtDay 15 -> current unbilled is Dec 16 – Jan 15, previous closed bill is Nov 16 – Dec 15
    const now = new Date(2026, 11, 26); // Dec 26, 2026
    const cur = SpendEngine.getBillingCycleRange(15, 0, now);
    const prev = SpendEngine.getBillingCycleRange(15, -1, now);
    assert.equal(cur.from, '2026-12-16');
    assert.equal(cur.to, '2027-01-15');
    assert.equal(prev.from, '2026-11-16');
    assert.equal(prev.to, '2026-12-15');
    assert.equal(prev.label, '16 Nov – 15 Dec');
  });

  it('computes payment window covering post-statement payments', () => {
    const billCycle = { from: '2026-11-16', to: '2026-12-15', label: '16 Nov – 15 Dec' };
    const win = SpendEngine.getBillPaymentWindow(billCycle, 4);
    assert.equal(win.from, '2026-12-16');
    assert.equal(win.to, '2027-01-10');
  });

  it('centralized detectBankFromEmail & extractCardSuffix handle masks linearly', () => {
    assert.equal(SpendEngine.detectBankFromEmail('alerts@hdfcbank.net', ''), 'HDFC');
    assert.equal(SpendEngine.detectBankFromEmail('statements@bobfinancial.com', ''), 'BOB');
    assert.deepEqual(SpendEngine.extractCardSuffix('Card No. 4514********0533'), { digits: '0533', isTwoDigit: false });
    assert.deepEqual(SpendEngine.extractCardSuffix('Ending XX53'), { digits: '53', isTwoDigit: true });
    assert.equal(SpendEngine.extractCardSuffix('card ' + '*'.repeat(100) + ' none'), null);
  });

  it('explainBankEmailSkip returns clear diagnostic reasons', () => {
    assert.equal(SpendEngine.explainBankEmailSkip({ subject: 'Your OTP is 1234', from: 'alerts@hdfcbank.net', body: '' }), 'statement/promo subject');
    assert.equal(SpendEngine.explainBankEmailSkip({ subject: 'Hello', from: 'offers@axisbank.com', body: '' }), 'promo sender');
    assert.equal(SpendEngine.explainBankEmailSkip({ subject: 'Alert', from: 'alerts@hdfcbank.net', body: 'Welcome to HDFC' }), 'no transaction verb');
    assert.equal(SpendEngine.explainBankEmailSkip({ subject: 'Alert', from: 'alerts@hdfcbank.net', body: 'Your card was debited.' }), 'no rupee amount');
  });

  it('v93: captures real HDFC payment alert despite EMI/e-statement footer and ignores fake statement', () => {
    const email = {
      subject: 'A payment was made using your Credit Card',
      from: 'alerts@hdfcbank.net',
      date: '2026-12-23T14:20:00+05:30',
      body: 'Dear Card Member, Thank you for using your HDFC Bank Credit Card ending 6621 for Rs. 3,300.00 at SWIGGY on 23-12-2026. This transaction is eligible for conversion to EMI. View your e-statement in NetBanking.'
    };
    assert.equal(SpendEngine.parseCreditCardStatement(email), null);
    const tx = SpendEngine.parseBankEmail(email);
    assert.ok(tx, 'Expected HDFC ₹3,300 payment alert to be parsed');
    assert.equal(tx.bank, 'HDFC');
    assert.equal(tx.amount, 3300);
    assert.equal(tx.drcr, 'DR');
  });

  it('v93: still rejects genuine failed/declined card payment alerts', () => {
    const failed = {
      subject: 'A payment was made using your Credit Card',
      from: 'alerts@hdfcbank.net',
      date: '2026-12-23T14:20:00+05:30',
      body: 'Your transaction of Rs. 3,300.00 on HDFC Bank Credit Card ending 6621 has failed.'
    };
    assert.equal(SpendEngine.parseBankEmail(failed), null);
  });

  it('v94: maps Axio COMMON FOOD to COMMON FOOD and lets it override matching Gmail ONLINE FOOD entries', () => {
    assert.equal(SpendEngine.normalizeCategory('Common Food'), 'COMMON FOOD');
    const gmailTx = {
      id: 'g_sw_1', source: 'gmail', sources: ['gmail'],
      date: '2026-12-26', time: '20:00', timeDisplay: '20:00',
      timestamp: '2026-12-26T20:00:00',
      place: 'SWIGGY', merchantKey: 'SWIGGY',
      amount: 450, drcr: 'DR',
      account: 'HDFC credit 6621', bank: 'HDFC',
      axioCategory: '', category: 'ONLINE FOOD', kind: 'expense', flags: []
    };
    const axioTx = {
      id: 'a_cf_1', source: 'axio', sources: ['axio'],
      date: '2026-12-26', time: '20:01', timeDisplay: '20:01',
      timestamp: '2026-12-26T20:01:00',
      place: 'SWIGGY', merchantKey: 'SWIGGY',
      amount: 450, drcr: 'DR',
      account: 'HDFC credit 6621', bank: 'HDFC',
      axioCategory: 'Common Food', category: 'COMMON FOOD', kind: 'expense', flags: []
    };
    const out = SpendEngine.classifyAll([gmailTx, axioTx], SpendEngine.DEFAULT_RULES);
    const active = out.filter(t => !t.duplicateOf);
    assert.equal(active.length, 1);
    assert.equal(active[0].category, 'COMMON FOOD');
    assert.equal(active[0].axioCategory, 'Common Food');
  });

  it('v95: classifies Instamart receipts from noreply@swiggy.in as GROCERIES without misclassifying Swiggy Food promos', () => {
    const imReceipt = SpendEngine.parseBankEmail({
      subject: 'Your order was delivered!',
      from: 'noreply@swiggy.in',
      date: '2026-12-28T10:00:00+05:30',
      body: 'Order Items 1 x Amul Milk ₹34 Order Summary Grand Total: ₹34'
    });
    assert.ok(imReceipt);
    assert.equal(imReceipt.swiggyType, 'instamart');
    assert.equal(imReceipt.place, 'SWIGGY INSTAMART');
    assert.equal(imReceipt.category, 'GROCERIES');

    const imBodyMention = SpendEngine.parseBankEmail({
      subject: 'Order delivered successfully',
      from: 'noreply@swiggy.in',
      date: '2026-12-28T10:05:00+05:30',
      body: 'Thank you for ordering from Swiggy&nbsp;Instamart! Total Paid: ₹520'
    });
    assert.ok(imBodyMention);
    assert.equal(imBodyMention.swiggyType, 'instamart');
    assert.equal(imBodyMention.category, 'GROCERIES');

    const foodWithPromo = SpendEngine.parseBankEmail({
      subject: 'Your Swiggy order was delivered',
      from: 'noreply@swiggy.in',
      date: '2026-12-28T12:00:00+05:30',
      body: 'ORDER JOURNEY Meghana Foods 123 MG Road BILL DETAILS Biryani x1 ₹350 Paid Via Credit/Debit card ₹350 Try Instamart for groceries in 10 mins!'
    });
    assert.ok(foodWithPromo);
    assert.equal(foodWithPromo.swiggyType, 'food');
    assert.equal(foodWithPromo.category, 'ONLINE FOOD');
  });
});
