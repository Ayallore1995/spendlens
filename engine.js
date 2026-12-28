/* ==========================================================================
   SpendLens — Local Personal Spend Engine
   Handles:
     - Axio CSV report parsing (exact Axio export format)
     - Indian bank email alert parsing (HDFC, ICICI, SBI, Axis, DCB, BoB, AU, HSBC + Amazon Pay / Swiggy Money)
     - Credit card bill payment pair detection (PayZapp / CRED / Bank CC Bill)
     - Self-transfer & refund exclusion
     - Wallet & Gift Card Ledger (GyFTR, SmartBuy, iShop, Swiggy Money, Amazon Pay)
     - Custom rules & merchant memory
     - Duplicate detection (Axio + Gmail merges & same-minute duplicate flags)
     - Actionable recommendations
   ========================================================================== */

const SpendEngine = (() => {
  const DEFAULT_CATEGORIES = [
    'GROCERIES',
    'ONLINE FOOD',
    'COMMON FOOD',
    'RESTAURANTS & DINING',
    'FAMILY & SPLITWISE',
    'SHOPPING',
    'CAB / AUTO / COMMUTE',
    'FUEL & CAR',
    'PLANE / BUS / TRAIN',
    'HOTELS & STAYS',
    'HEALTH',
    'HOUSE BILLS',
    'BILLS & UTILITIES',
    'ENTERTAINMENT',
    'HOBBY',
    'SUBSCRIPTIONS',
    'PERSONAL CARE',
    'CASH / ATM',
    'EDUCATION',
    'GIFTS',
    'UNCATEGORIZED'
  ];

  // Transaction kinds:
  // 'expense'        -> counts toward real monthly spend
  // 'income'         -> salary / income
  // 'cc_bill'        -> credit card bill payment (excluded from spend)
  // 'transfer'       -> self-transfer / peer transfer (excluded from spend)
  // 'refund'         -> merchant refund / reversal (offsets or excluded)
  // 'wallet_topup'   -> gift card / wallet load (adds to wallet balance; excluded if wallet mode = 'on_spend')
  // 'wallet_spend'   -> debit from a wallet (counts as expense if wallet mode = 'on_spend', excluded if 'on_purchase')
  // 'verification'   -> ₹0-₹2 card/mandate verification probe (excluded)

  const DEFAULT_WALLETS = [
    { id: 'swiggy_money', name: 'Swiggy Money', mode: 'on_spend', defaultCategory: 'ONLINE FOOD' },
    { id: 'bigbasket_wallet', name: 'BigBasket Wallet', mode: 'on_spend', defaultCategory: 'GROCERIES' },
    { id: 'amazon_pay', name: 'Amazon Pay', mode: 'on_spend', defaultCategory: 'SHOPPING' },
    { id: 'zomato_credits', name: 'Zomato Credits', mode: 'on_purchase', defaultCategory: 'ONLINE FOOD' },
    { id: 'uber_cash', name: 'Uber Cash', mode: 'on_purchase', defaultCategory: 'CAB / AUTO / COMMUTE' },
    { id: 'other_vouchers', name: 'Other Gift Cards (GyFTR)', mode: 'on_purchase', defaultCategory: 'SHOPPING' }
  ];

  const DEFAULT_RULES = [
    // PayZapp / CRED / CC Bill Payments (covers all 8 banks' PZ* billpay codes)
    { id: 'r_pz_cc', name: 'PayZapp CC Bill Payment', matchField: 'place', pattern: '^PZ[A-Z0-9\\s]*?(CC|CREDIT|BILL|HDFC|ICICI|AXIS|SBI|HSBC|BOB|AU)', isRegex: true, actionKind: 'cc_bill', category: 'CC BILL PAYMENT', priority: 100 },
    { id: 'r_bank_notice', name: 'Bank Policy / Info Notice (Exclude)', matchField: 'place', pattern: 'IMPORTANT INFORMATION|IMPORTANT UPDATE|IMPORTANT NOTICE|REVISION IN|TERMS AND CONDITIONS|SCHEDULE OF CHARGES|LOUNGE ACCESS|MILESTONE BENEFIT', isRegex: true, actionKind: 'verification', category: 'BANK NOTICE', priority: 100 },
    { id: 'r_cc_bill_txt', name: 'Credit Card Bill Payment', matchField: 'place', pattern: 'CREDIT CARD BILL PAYMENT|CRED CLUB|CHEQ|CC BILL', isRegex: true, actionKind: 'cc_bill', category: 'CC BILL PAYMENT', priority: 99 },

    // Gift card / voucher portals -> Wallet Top-up (routes to other_vouchers until GyFTR email identifies Swiggy/Amazon/etc.)
    { id: 'r_gyftr', name: 'GyFTR Voucher Purchase', matchField: 'place', pattern: 'GYFTR|SMARTBUY|ISHOP|WOOHOO|MAXIMIZE|PARK\\+', isRegex: true, actionKind: 'wallet_topup', walletId: 'other_vouchers', category: 'WALLET TOP-UP', priority: 95 },

    // Groceries (Instamart, BigBasket, Blinkit, Fresh2Home, Nandini + offline groceries)
    { id: 'r_instamart', name: 'Swiggy Instamart', matchField: 'place', pattern: 'INSTAMART', isRegex: true, actionKind: 'expense', category: 'GROCERIES', priority: 90 },
    { id: 'r_groceries', name: 'Groceries Merchants', matchField: 'place', pattern: 'BIGBASKET|BB NOW|INNOVATIVE RETAIL|BLINKIT|ZEPTO|FRESH2HOME|FRESHTOHOME|FRESH WORLD|NANDINI|DMART|MILKBASKET|LICIOUS|SUPERMARKET|SUPER MARKET|SPENCERS|MYVEGGYSHOP|KIRANA', isRegex: true, actionKind: 'expense', category: 'GROCERIES', priority: 85 },

    // Online Food Delivery (Swiggy delivery, Zomato, etc.)
    { id: 'r_online_food', name: 'Online Food Delivery', matchField: 'place', pattern: 'ZOMATO|SWIGGY|EATCLUB|BOX8|FAASOS|BEHROUZ|MAGICPIN', isRegex: true, actionKind: 'expense', category: 'ONLINE FOOD', priority: 82 },

    // Restaurants, Cafes, Bakeries & Bars (eating out)
    { id: 'r_dining', name: 'Restaurants & Dining', matchField: 'place', pattern: "POPEYES|EVERSUB|SUBWAY|STARBUCKS|THIRD WAVE|COFFEE|CAFFEINE|BAR |BAAR|PUB|CAFE|RESTAURANT|KITCHEN|BAKERY|CAKE MANE|MILKBAR|DOMINO'?S|JUBILANTFOOD|MCDONALDS|KFC|BURGER|PIZZA|PIZZERIA|BIRYANI|DARSHINI|UDUPI|HALDIRAM|PURANI DILLI|PERCH|HMS HOST|FOODS AND HOSPITA|PANI PURI|HOSPITALITY", isRegex: true, actionKind: 'expense', category: 'RESTAURANTS & DINING', priority: 80 },

    // Tolls, Fuel & Car (fixes Axio marking FASTag as EXPENSE=No and Filling stations as UNKNOWN)
    { id: 'r_fastag', name: 'FASTag & Tolls', matchField: 'place', pattern: 'TOLLPLAZA|TOLL|FASTAG|NHAI|IHMCL|NETC|ELECTRONICCITYPHASE', isRegex: true, actionKind: 'expense', category: 'FUEL & CAR', priority: 88 },
    { id: 'r_fuel', name: 'Fuel, Car Service & Auto', matchField: 'place', pattern: 'PETROL|DIESEL|FUEL|FILLING|CNG|SHRESHTHA|HPCL|BPCL|IOCL|INDIAN OIL|BHARAT PETROLEUM|HINDUSTAN PETROLEUM|SHELL|NAYARA|JIO-BP|CAR WASH|CAR SERVICE|AUTO CARE|SERVICE CENTER|TYRE|TIRE|PARKING|MECHANIC|GOMECHANIC|MARUTI|HYUNDAI|TATA MOTORS|HONDA CARS|TOYOTA|MAHINDRA|KIA|SKODA|VOLKSWAGEN|SPINNY|CARS24|MOTOR INSURANCE', isRegex: true, actionKind: 'expense', category: 'FUEL & CAR', priority: 86 },
    { id: 'r_hotels', name: 'Hotels & Stays (MMT, Airbnb, Resorts)', matchField: 'place', pattern: 'MAKEMYTRIP|MMT|AIRBNB|AGODA|BOOKING\\.COM|OYO|TREEBO|MARRIOTT|HYATT|TAJ |ITC HOTEL|NOVOTEL|RADISSON|IBIS|RESORT|STAYVISTA|HOSTELWORLD', isRegex: true, actionKind: 'expense', category: 'HOTELS & STAYS', priority: 85 },
    { id: 'r_intercity_travel', name: 'Planes, Buses & Trains', matchField: 'place', pattern: 'INDIGO|AIR INDIA|VISTARA|AKASA|SPICEJET|AIRLINES|REDBUS|ABHIBUS|IRCTC|RAILWAY|GOIBIBO|CLEARTRIP|IXIGO|EASEMYTRIP|YATRA|KSRTC|VRL', isRegex: true, actionKind: 'expense', category: 'PLANE / BUS / TRAIN', priority: 84 },
    { id: 'r_commute', name: 'Cabs, Autos & Metro', matchField: 'place', pattern: 'UBER|OLA|RAPIDO|NAMMA YATRI|BLUSMART|BMRCL|BMTC|METRO', isRegex: true, actionKind: 'expense', category: 'CAB / AUTO / COMMUTE', priority: 80 },

    // Health
    { id: 'r_health', name: 'Health & Clinics', matchField: 'place', pattern: 'HEALTH SYS|HOSPITAL|PHARMACY|PHARMA|APOLLO|1MG|PHARMEASY|MEDPLUS|NETMEDS|PRACTO|CLINIC|DIAGNOSTIC', isRegex: true, actionKind: 'expense', category: 'HEALTH', priority: 80 },

    // Entertainment
    { id: 'r_entertainment', name: 'Movies & Entertainment', matchField: 'place', pattern: 'PVR|INOX|BOOKMYSHOW|DISTRICT MOVIE|CINEPOLIS|NETFLIX|SPOTIFY|HOTSTAR|PRIME VIDEO', isRegex: true, actionKind: 'expense', category: 'ENTERTAINMENT', priority: 80 },

    // Personal Care & Home Services
    { id: 'r_personal_care', name: 'Salons & Personal Care', matchField: 'place', pattern: 'SALON|BARBER|SPA ', isRegex: true, actionKind: 'expense', category: 'PERSONAL CARE', priority: 80 },
    { id: 'r_home_services', name: 'Home Services', matchField: 'place', pattern: 'URBANCLAP|URBAN COMPANY', isRegex: true, actionKind: 'expense', category: 'HOUSE BILLS', priority: 80 },

    // ATM Cash Withdrawals
    { id: 'r_atm', name: 'ATM Cash Withdrawal', matchField: 'place', pattern: '^ATM$', isRegex: true, actionKind: 'expense', category: 'CASH / ATM', priority: 80 },

    // Bills & Utilities
    { id: 'r_bills', name: 'Telecom & Utilities', matchField: 'place', pattern: 'AIRTEL|JIO|BESCOM|BWSSB|ACT FIBERNET|ELECTRICITY|BROADBAND|GAS BILL|POSTPAID', isRegex: true, actionKind: 'expense', category: 'BILLS & UTILITIES', priority: 80 },

    // HSBC Credit Card default (used primarily for Groceries/Instamart, Utilities, and Swiggy)
    // Priority 76 sits below Instamart (90), Groceries (85), Online Food (82), Dining (80), Bills (80) — and above Shopping (75)
    { id: 'r_hsbc_default', name: 'HSBC Card Default (Groceries)', matchField: 'account', pattern: 'HSBC', isRegex: false, actionKind: 'expense', category: 'GROCERIES', priority: 76 },

    // Shopping
    { id: 'r_shopping', name: 'Online & Retail Shopping', matchField: 'place', pattern: 'UNIQLO|NYKAA|FSN ECOMMERCE|MEESHO|MYNTRA|FLIPKART|AJIO|DECATHLON|ZARA|H&M|AMAZON(?! PAY)|ASSPL|BOOKWORM|BLOSSOM BOOK|BHIMA GOLD|KUSHAL S RETAIL', isRegex: true, actionKind: 'expense', category: 'SHOPPING', priority: 75 },

    // Hobby
    { id: 'r_hobby', name: 'Hobby & Specialty', matchField: 'place', pattern: 'FRACTION 9|STEAM|PLAYSTATION|KINDLE', isRegex: true, actionKind: 'expense', category: 'HOBBY', priority: 75 }
  ];

  // Normalize Axio's inconsistent category labels into clean canonical names
  function normalizeCategory(rawCat) {
    if (!rawCat) return 'UNCATEGORIZED';
    const c = rawCat.trim().toUpperCase();
    const map = {
      'SWIGGY/ZOMATO': 'ONLINE FOOD',
      'COMMON FOOD': 'COMMON FOOD',
      'ONLINE FOOD': 'ONLINE FOOD',
      'FOOD & DRINKS': 'RESTAURANTS & DINING',
      'FOOD': 'RESTAURANTS & DINING',
      'RESTAURANTS & DINING': 'RESTAURANTS & DINING',
      'GROCERIES': 'GROCERIES',
      'SHOPPING': 'SHOPPING',
      'PLANE/TRAIN/SHIP/BUS': 'PLANE / BUS / TRAIN',
      'PLANE / BUS / TRAIN': 'PLANE / BUS / TRAIN',
      'TRAVEL': 'CAB / AUTO / COMMUTE',
      'CAB / AUTO / COMMUTE': 'CAB / AUTO / COMMUTE',
      'CAR': 'FUEL & CAR',
      'FUEL': 'FUEL & CAR',
      'FUEL & CAR': 'FUEL & CAR',
      'HEALTH': 'HEALTH',
      'HOUSE BILLS': 'HOUSE BILLS',
      'BILLS': 'BILLS & UTILITIES',
      'BILLS & UTILITIES': 'BILLS & UTILITIES',
      'ENTERTAINMENT': 'ENTERTAINMENT',
      'HOBBY': 'HOBBY',
      'UNKNOWN': 'UNCATEGORIZED',
      'OTHER': 'UNCATEGORIZED',
      'OTHERS': 'UNCATEGORIZED',
      'MISCELLANEOUS': 'UNCATEGORIZED',
      'SALARY': 'SALARY',
      'CREDIT': 'INCOME / CREDIT',
      'REWARDS': 'REWARDS',
      'TRANSFER': 'TRANSFER',
      'ACCOUNT TRANSFER': 'TRANSFER',
      'REFUND': 'REFUND',
      'BILL PAYMENT': 'CC BILL PAYMENT',
      'RECHARGE': 'WALLET TOP-UP'
    };
    return map[c] || c;
  }

  function parseAmount(val) {
    if (typeof val === 'number') return val;
    if (!val) return 0;
    const cleaned = String(val).replace(/[₹,\s"']/g, '');
    const n = parseFloat(cleaned);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  }

  function parseTimeTo24h(timeStr) {
    if (!timeStr) return '00:00';
    const m = String(timeStr).trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
    if (!m) return '00:00';
    let h = parseInt(m[1], 10);
    const min = m[2];
    const ampm = m[3] ? m[3].toUpperCase() : null;
    if (ampm === 'PM' && h < 12) h += 12;
    if (ampm === 'AM' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${min}`;
  }

  // RFC-4180 CSV parser (handles quoted fields with commas)
  function parseCSVText(text) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          row.push(field);
          field = '';
        } else if (ch === '\r') {
          // ignore
        } else if (ch === '\n') {
          row.push(field);
          rows.push(row);
          row = [];
          field = '';
        } else {
          field += ch;
        }
      }
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    return rows;
  }

  function makeId(prefix, parts) {
    const str = parts.join('|');
    let hash = 2166136261;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return `${prefix}_${(hash >>> 0).toString(36)}`;
  }

  function detectBankFromAccount(account) {
    const a = (account || '').toUpperCase();
    if (a.includes('HDFC')) return 'HDFC';
    if (a.includes('ICICI')) return 'ICICI';
    if (a.includes('SBI')) return 'SBI';
    if (a.includes('AXIS')) return 'Axis';
    if (a.includes('DCB')) return 'DCB';
    if (a.includes('BOB') || a.includes('BARODA')) return 'BoB';
    if (/\bAU\b/.test(a)) return 'AU';
    if (a.includes('HSBC')) return 'HSBC';
    if (a.includes('AMEX') || a.includes('AMERICAN EXPRESS')) return 'AmEx';
    if (a.includes('IDFC')) return 'IDFC';
    if (a.includes('KOTAK')) return 'Kotak';
    if (a.includes('INDUSIND')) return 'IndusInd';
    if (a.includes('SWIGGY MONEY')) return 'Swiggy Money';
    if (a.includes('BIGBASKET WALLET')) return 'BigBasket Wallet';
    if (a.includes('AMAZON PAY')) return 'Amazon Pay';
    return account || 'Other';
  }

  function detectWalletFromAccount(account) {
    const a = (account || '').toUpperCase();
    if (a.includes('SWIGGY MONEY')) return 'swiggy_money';
    if (a.includes('AMAZON PAY')) return 'amazon_pay';
    if (a.includes('ZOMATO')) return 'zomato_credits';
    if (a.includes('UBER')) return 'uber_cash';
    return null;
  }

  // Parse Axio CSV report
  function parseAxioCSV(csvText) {
    const rows = parseCSVText(csvText);
    let headerIdx = -1;
    let ownerName = '';

    for (let i = 0; i < Math.min(rows.length, 20); i++) {
      const r = rows[i].map(c => (c || '').trim());
      if (r[0].toUpperCase() === 'NAME' && r[1]) {
        ownerName = r[1].trim();
      }
      if (r.includes('DATE') && r.includes('AMOUNT') && (r.includes('PLACE') || r.includes('ACCOUNT'))) {
        headerIdx = i;
        break;
      }
    }

    if (headerIdx === -1) {
      throw new Error('Could not find Axio CSV header row (DATE, TIME, PLACE, AMOUNT, DR/CR, ACCOUNT).');
    }

    const headers = rows[headerIdx].map(h => h.trim().toUpperCase());
    const idx = (name) => headers.indexOf(name);
    const transactions = [];
    const seenKeys = {};

    for (let i = headerIdx + 1; i < rows.length; i++) {
      const r = rows[i];
      if (!r || r.length < 5) continue;
      const date = (r[idx('DATE')] || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue; // skips blank & footer rows

      const timeRaw = (r[idx('TIME')] || '').trim();
      const time24 = parseTimeTo24h(timeRaw);
      const place = (r[idx('PLACE')] || '').trim();
      const amount = parseAmount(r[idx('AMOUNT')]);
      const drcr = (r[idx('DR/CR')] || 'DR').trim().toUpperCase();
      const account = (r[idx('ACCOUNT')] || '').replace(/\s+/g, ' ').trim();
      const axioExpense = (r[idx('EXPENSE')] || '').trim();
      const axioIncome = (r[idx('INCOME')] || '').trim();
      const axioCategory = (r[idx('CATEGORY')] || '').trim();
      const tags = (r[idx('TAGS')] || '').trim();
      const note = (r[idx('NOTE')] || '').trim();

      const dedupKey = `${date}|${time24}|${place}|${amount}|${drcr}|${account}`;
      const occ = seenKeys[dedupKey] || 0;
      seenKeys[dedupKey] = occ + 1;

      const tx = {
        id: makeId('ax', [date, time24, place, amount, drcr, account, occ]),
        source: 'axio',
        sources: ['axio'],
        date,
        time: time24,
        timeDisplay: timeRaw || time24,
        timestamp: `${date}T${time24}:00`,
        place,
        merchantKey: normalizeMerchantKey(place),
        amount,
        drcr,
        account,
        bank: detectBankFromAccount(account),
        walletId: detectWalletFromAccount(account),
        axioExpense,
        axioIncome,
        axioCategory,
        category: normalizeCategory(axioCategory),
        kind: 'expense',
        kindReason: '',
        tags,
        note,
        manualOverride: false,
        duplicateOf: null,
        flags: []
      };

      transactions.push(tx);
    }

    return { ownerName, transactions };
  }

  // =========================================================================
  // Financial Entity / Merchant NER & Canonical Display Name Cleaner
  //   - Strips payment-gateway prefixes (RAZ*, PAY*, PHP*, PAYU*, ING*, POS, etc.)
  //   - Splits concatenated CamelCase / gateway tokens (RAZTrinityChristmas -> TRINITY CHRISTMAS)
  //   - Maps noisy corporate legal billing names to clean consumer brands (FSN ECOMMERCE -> NYKAA, etc.)
  //   - Detects & blocks generic alert subject lines ("Transaction Alert...", "A payment was made...", etc.)
  //   - Multi-pass contextual NER slot + Gazetteer extractor for Indian bank emails
  // =========================================================================
  const GENERIC_ALERT_RE = /(?:transaction\s+alert|payment\s+alert|a\s+payment\s+was\s+made|you\s+have\s+done\s+a\s+upi\s+txn|view:\s*account\s+update|(?:inr|rs\.?|₹)\s*[\d.,]+\s*(?:was\s+)?(?:spent|debited|paid)\s+on\s+(?:your\s+)?(?:credit\s+|debit\s+)?card|debited\s+via\s+(?:credit|debit)\s+card|(?:imps|neft|rtgs)\s+transaction\s+through|debit\s+intimation|credit\s+intimation|account\s+alert|card\s+alert|^debit$|^credit$|^transaction\s+success$|^alert$|^intimation$|^dear\s+(?:customer|cardholder))/i;

  const PROMO_OR_SPAM_PLACE_RE = /(?:is\s+ready\s+to\s+be\s+credited|one\s+tap\s*=.*cashback|exclusive\s+invite|travel\s+with\s+crew|life\s+cover|get\s+up\s*to\s+rs|lowered\s+rate|dear\s+millennia\s+cardholder|tap\s+your\s+way\s+to\s+savings|up\s*to\s+rs\.?\s*\d+\s+vouchers|exclusive\s+voucher\s+for|important\s+information|important\s+update|important\s+notice|celebrate\s+bigger|festive\s+season|festive\s+offer|limited\s+period\s+offer|instant\s+discount|no\s+cost\s+emi|convert\s+to\s+emi|special\s+offer)/i;

  // Ordered brand canonicalization rules (corporate / truncated billing descriptors -> clean brand)
  const BRAND_CANONICAL_MAP = [
    [/^(?:SWIGGY\s*INSTAMART.*|INSTAMART.*)$/i, 'SWIGGY INSTAMART'],
    [/^(?:SWIGGY\s+—\s+.+)$/i, null], // preserve "SWIGGY — RESTAURANT"
    [/^(?:ZOMATO\s+—\s+.+)$/i, null], // preserve "ZOMATO — RESTAURANT"
    [/^(?:GYFTR\s+—\s+.+)$/i, null], // preserve "GYFTR — BRAND"
    [/^(?:BUNDL\s*TECHNOLOG.*|SWIGGY\s*(?:LIMITED|LTD|PVT.*|PRIVATE.*|FOOD.*|E\s*COM.*)|(?:RAZORPAY|CASHFREE|PAYU)\*SW(?:IGGY)?.*)$/i, 'SWIGGY'],
    [/^(?:ETERNAL\s*LIMITED.*|ZOMATO\s*(?:LIMITED|LTD|PVT.*|PRIVATE.*|MEDIA.*|INDIA.*))$/i, 'ZOMATO'],
    [/^(?:INNOVATIVE\s*RETAIL.*|BIG\s*BASKET.*|BB\s*NOW.*)$/i, 'BIGBASKET'],
    [/^(?:BLINK\s*COMMERCE.*|GROFERS.*|BLINKIT.*)$/i, 'BLINKIT'],
    [/^(?:KIRANA\s*KART.*|ZEPTO.*)$/i, 'ZEPTO'],
    [/^(?:FSN\s*ECOMMERCE.*|NYKAA.*)$/i, 'NYKAA'],
    [/^(?:MEESHO\s*TECHNOLOG.*|FASHNEAR\s*TECHNOLOG.*)$/i, 'MEESHO'],
    [/^(?:AMAZON\s*PAY\s*INDIA.*|AMAZONPAYINDIA.*|AMAZON\s*PAY\s*IN\s+[A-Z])$/i, 'AMAZON PAY'],
    [/^(?:ASSPL\b.*|AMAZON\s*SELLER\s*SERVICES.*|AMAZON\s*RETAIL\s*INDIA.*|AMAZON\s*INDIA.*|AMAZONIN)$/i, 'AMAZON'],
    [/^(?:FRESH\s*TO\s*HOME.*|FRESH2HOME.*)$/i, 'FRESHTOHOME'],
    [/^(?:FLIPKART\s*INTERNET.*|FLIPKART\s*INDIA.*)$/i, 'FLIPKART'],
    [/^(?:MYNTRA\s*DESIGNS.*|MYNTRA\s*JABONG.*)$/i, 'MYNTRA'],
    [/^(?:ING\s*\*?\s*IKEA.*|IKEA\s*INDIA.*)$/i, 'IKEA'],
    [/^(?:UNIQLO\s*INDIA.*)$/i, 'UNIQLO'],
    [/^(?:DECATHLON\s*SPORTS.*)$/i, 'DECATHLON'],
    [/^(?:URBAN\s*CLAP.*|URBAN\s*COMPANY.*|URBANPANY.*)$/i, 'URBAN COMPANY'],
    [/^(?:ROPPEN\s*TRANSPORTATION.*)$/i, 'RAPIDO'],
    [/^(?:UBER\s*INDIA.*)$/i, 'UBER'],
    [/^(?:ANI\s*TECHNOLOGIES.*)$/i, 'OLA'],
    [/^(?:BLU[\s\-]*SMART\s*MOBILITY.*)$/i, 'BLUSMART'],
    [/^(?:REDBUS\s*INDIA.*|IBIBO\s*GROUP.*)$/i, 'REDBUS'],
    [/^(?:MAKEMYTRIP\s*INDIA.*)$/i, 'MAKEMYTRIP'],
    [/^(?:INTERGLOBE\s*AVIATION.*|INDIGO\s*AIRLINES.*)$/i, 'INDIGO AIRLINES'],
    [/^(?:INDIAN\s*RAILWAY\s*CATERING.*|IRCTC\b.*)$/i, 'IRCTC'],
    [/^(?:EATCLUB\s*BRANDS.*)$/i, 'EATCLUB'],
    [/^(?:JUBILANT\s*FOODWORKS.*|JUBILANTFOOD.*)$/i, "DOMINO'S"],
    [/^(?:HARDCASTLE\s*RESTAURANTS.*)$/i, "MCDONALD'S"],
    [/^(?:TATA\s*STARBUCKS.*)$/i, 'STARBUCKS'],
    [/^(?:TATA\s*1MG.*)$/i, 'TATA 1MG'],
    [/^(?:APOLLO\s*PHARMAC.*)$/i, 'APOLLO PHARMACY'],
    [/^(?:DELIGHTFUL\s*GOURMET.*|LICIOUS.*)$/i, 'LICIOUS'],
    [/^(?:GOOGLE\s*INDIA\s*DIGITAL.*)$/i, 'GOOGLE PLAY / PAY'],
    [/^(?:ANTHROPIC\s*\*?\s*CLAUDE.*)$/i, 'ANTHROPIC CLAUDE'],
    [/^(?:ZERODHA\s*BROKING.*)$/i, 'ZERODHA'],
    [/^(?:NEXTBILLION\s*TECHNOLOGY.*)$/i, 'GROWW'],
    [/^(?:BHARTI\s*AIRTEL.*|AIRTEL\s+IN)$/i, 'AIRTEL'],
    [/^(?:RELIANCE\s*JIO\s*INFOCOMM.*)$/i, 'JIO'],
    [/^(?:ATRIA\s*CONVERGENCE.*)$/i, 'ACT FIBERNET'],
    [/^(?:SBI\s*CARDS\s*AND\s*PAYMENT.*|POS\s+REF\s+\S+\s+PZCREDIT\S*)$/i, 'CREDIT CARD BILL PAYMENT'],
    [/^(?:YOUR\s+CASHBACK\s+OF\s+.*IS\s+HERE!?)$/i, 'AMAZON PAY CASHBACK']
  ];

  // Gazetteer of well-known Indian merchants for body-level NER fallback when bank template omits prepositions
  const MERCHANT_GAZETTEER = [
    ['SWIGGY INSTAMART', /swiggy\s*instamart/i],
    ['SWIGGY', /\b(?:swiggy|bundl\s*technologies)\b/i],
    ['ZOMATO', /\b(?:zomato|eternal\s*limited)\b/i],
    ['BIGBASKET', /\b(?:big\s*basket|innovative\s*retail|bb\s*now)\b/i],
    ['BLINKIT', /\b(?:blinkit|grofers|blink\s*commerce)\b/i],
    ['ZEPTO', /\b(?:zepto|kirana\s*kart)\b/i],
    ['AMAZON.IN', /\bpaid\s+on\s+amazon\.in\b/i],
    ['AMAZON PAY', /\bamazon\s*pay\s*india\b/i],
    ['NYKAA', /\b(?:nykaa|fsn\s*ecommerce)\b/i],
    ['MEESHO', /\bmeesho\b/i],
    ['FLIPKART', /\bflipkart\b/i],
    ['MYNTRA', /\bmyntra\b/i],
    ['IKEA', /\bikea\s*india\b/i],
    ['UNIQLO', /\buniqlo\b/i],
    ['DECATHLON', /\bdecathlon\b/i],
    ['MAKEMYTRIP', /\bmakemytrip\b/i],
    ['REDBUS', /\bredbus\b/i],
    ['INDIGO AIRLINES', /\b(?:indigo\s*airlines|interglobe\s*aviation)\b/i],
    ['AIR INDIA', /\bair\s*india\b/i],
    ['IRCTC', /\birctc\b/i],
    ['AIRBNB', /\bairbnb\b/i],
    ['UBER', /\buber\s*india|\buber\s*trip\b/i],
    ['OLA', /\bola\s*cabs|\bani\s*technologies\b/i],
    ['RAPIDO', /\b(?:rapido|roppen\s*transportation)\b/i],
    ['BLUSMART', /\bblu[\s\-]*smart\b/i],
    ['URBAN COMPANY', /\b(?:urban\s*company|urban\s*clap)\b/i],
    ['BOOKMYSHOW', /\bbookmyshow\b/i],
    ['NETFLIX', /\bnetflix\b/i],
    ['SPOTIFY', /\bspotify\b/i],
    ['ANTHROPIC CLAUDE', /\banthropic\b/i],
    ['ZERODHA', /\bzerodha\b/i],
    ['GYFTR', /\b(?:gyftr|smartbuy\s*voyager)\b/i],
    ['APOLLO PHARMACY', /\bapollo\s*pharmacy\b/i],
    ['TATA 1MG', /\b1mg\b/i],
    ['STARBUCKS', /\bstarbucks\b/i],
    ['AIRTEL', /\bairtel\b/i],
    ['ACT FIBERNET', /\bact\s*fibernet\b/i],
    ['BESCOM', /\bbescom\b/i]
  ];

  function isGenericAlertPlace(str) {
    const s = String(str || '').replace(/^[^\w₹]+/, '').trim();
    if (!s) return true;
    return GENERIC_ALERT_RE.test(s);
  }

  function formatFallbackBankPlace(rawPlace, bank, account, drcr, note) {
    const hay = `${rawPlace || ''} ${note || ''} ${account || ''}`;
    const b = (bank && bank !== 'Bank Email' ? bank : detectBankFromAccount(account) || 'BANK').toUpperCase();
    if (drcr === 'CR' && /(?:credit\s+card\s+payment|credited\s+to\s+your\s+card)/i.test(hay)) {
      return 'CREDIT CARD BILL PAYMENT';
    }
    if (/(?:imps|neft|rtgs)/i.test(hay)) return `${b} BANK TRANSFER`;
    if (/upi/i.test(hay)) return drcr === 'CR' ? `${b} UPI RECEIVED` : `${b} UPI PAYMENT`;
    if (/account\s+update/i.test(hay)) return drcr === 'CR' ? `${b} ACCOUNT CREDIT` : `${b} ACCOUNT TRANSFER`;
    if (/card|spent\s+on|payment\s+was\s+made/i.test(hay)) return `${b} CARD SPEND`;
    return `${b} ${drcr === 'CR' ? 'CREDIT' : 'PAYMENT'}`;
  }

  function cleanMerchantDisplayName(raw) {
    if (!raw) return '';
    let s = String(raw)
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    // Preserve structured SpendLens compound labels ("SWIGGY — PLAN B", "GYFTR — AMAZON PAY", etc.)
    if (/^(?:SWIGGY|ZOMATO|GYFTR)\s+—\s+/i.test(s)) {
      return s.toUpperCase();
    }

    // Strip leading payment-gateway / aggregator prefixes (RAZ*, PAY*, PHP*, PAYU*, ING*, IBL*, POS*, etc.)
    s = s.replace(/^(?:RAZORPAY|CASHFREE|CCAVENUE|BILLDESK|PHONEPE|PAYTM|PAYU|GOOGLEPAY|BHARATPE|PINELABS|RAZ|PAY|PHP|POS|ECOM|MPS|BIL|SPS|INB|ING|IBL|CC|UPI)\s*\*\s*/i, '');

    // Split gateway prefix glued onto CamelCase merchant without '*' (e.g. "RAZTrinityChristmas" -> "Trinity Christmas")
    const gluedGw = s.match(/^(?:RAZ|PAY|PHP|ING)([A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+)$/);
    if (gluedGw) {
      s = gluedGw[1].replace(/([a-z])([A-Z])/g, '$1 $2');
    } else if (/^[A-Z][a-z]+(?:[A-Z][a-z]+){1,5}$/.test(s)) {
      // Pure CamelCase merchant token -> split words cleanly
      s = s.replace(/([a-z])([A-Z])/g, '$1 $2');
    }

    // Strip trailing punctuation & noise markers
    s = s.replace(/[.,:;#*\/\-]+$/, '').replace(/\s+/g, ' ').trim();
    const upper = s.toUpperCase();

    // Check brand canonicalization map first
    for (const [re, target] of BRAND_CANONICAL_MAP) {
      if (re.test(upper)) {
        return target === null ? upper : target;
      }
    }

    // Strip truncated Indian corporate legal suffixes ("PRIVATE LIMITED", "PVT LTD", "INDIA PRIVA", "PRIVATE L", etc.)
    let cleaned = upper
      .replace(/\b(?:INDIA\s+)?(?:PRIVATE\s+LIMITED|PVT\.?\s*LTD\.?|PRIVATE\s+LTD\.?|PRIVATE\s+LIMITE[D]?|PRIVATE\s+L|PVT\.?\s+L|PRIVA(?:TE)?)\s*$/i, '')
      .replace(/\b(?:TECHNOLOGIES|TECHNOLOGY|VENTURES|ENTERPRISES|SOLUTIONS|SERVICES|RETAIL)\s+(?:INDIA\s+)?(?:PRIVATE|PVT)\s*$/i, '')
      .replace(/\s+(?:PVT|PRIVATE|LIMITED|LTD)\s*$/i, '')
      .replace(/[.,:;#*\/\-]+$/, '')
      .replace(/\s+/g, ' ')
      .trim();

    // Re-check canonical map after suffix stripping (e.g. "REDBUS INDIA PRIVATE L" -> "REDBUS INDIA" -> "REDBUS")
    for (const [re, target] of BRAND_CANONICAL_MAP) {
      if (re.test(cleaned)) {
        return target === null ? cleaned : target;
      }
    }

    return cleaned.length >= 2 ? cleaned : upper;
  }

  function normalizeMerchantKey(place) {
    return cleanMerchantDisplayName(place);
  }

  // Multi-layer contextual NER / slot-filling entity extractor for Indian bank & wallet emails
  function extractMerchantEntityNER({ subject = '', body = '', from = '', bank = '', drcr = 'DR' }) {
    const cleanBody = String(body || '')
      .replace(/&#8377;|&#x20b9;/gi, '₹')
      .replace(/&amp;/gi, '&')
      .replace(/&gt;/gi, '>')
      .replace(/&lt;/gi, '<')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const cleanSubj = String(subject || '').replace(/\s+/g, ' ').trim();

    // Strip bank boilerplate footers before running entity extraction so we never grab "Safe Banking Tip" or URLs
    const coreText = cleanBody.replace(/\s*(?:To check your available|Available\s+limit|Avl\s+Lmt|Trxn\.?\s+not\s+done|If\s+you\s+(?:have\s+not|did\s+not)|Please\s+call\s+on|Safe\s+Banking\s+Tip|Reach\s+Us\s+at|Warm\s+Regards|Need\s+Help\?|Terms\s+and\s+Conditions)[\s\S]*$/i, '').trim();

    const STOP_ENTITIES = /^(?:YOUR|THE|ACCOUNT|A\/C|CARD|CREDIT\s*CARD|DEBIT\s*CARD|INR|RS|HTTPS?|CLICK\s*HERE|CUSTOMER|CARDHOLDER|UNTITLED\s*DOCUMENT|BANK|ONLINE\s*BANKING|IMOBILE|NET\s*BANKING|\*+|X+\d*)$/i;
    const finalize = (cand) => {
      if (!cand) return '';
      const trimmed = String(cand)
        .replace(/\s*\(VPA[:\s][^)]*\)/gi, '')
        .replace(/\s+on\s+\d{1,2}[\s\/.\-][A-Za-z0-9\/.\-,\s]*$/i, '')
        .replace(/\s+at\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]m)?.*$/i, '')
        .replace(/[.,:;!]+$/, '')
        .trim();
      if (!trimmed || trimmed.length < 2 || /^\d+$/.test(trimmed) || /^[*xX\d\s\-]+$/.test(trimmed)) return '';
      if (STOP_ENTITIES.test(trimmed) || isGenericAlertPlace(trimmed)) return '';
      return cleanMerchantDisplayName(trimmed);
    };

    // Layer 0: Credit Card Bill Payment Credit ("Payment of Rs.2,399.00 was credited to your Card xx0652")
    if (drcr === 'CR' && /(?:payment\s+of\s+(?:rs\.?|inr|₹)?\s*[\d,.]+\s+(?:was|has\s+been)\s+credited\s+to\s+your\s+.*card|credited\s+towards\s+your\s+credit\s+card)/i.test(coreText)) {
      return 'CREDIT CARD BILL PAYMENT';
    }

    // Layer 1: Structured Key-Value & Explicit Named Slots (highest precision)
    const slotPatterns = [
      // HDFC UPI VPA with parenthesized name: "towards VPA ***@okaxis (THOMAS MATHEW AYALLORE)"
      /towards\s+VPA\s+\S+\s*\(([^)]{2,60})\)/i,
      // HDFC NetBanking payee: "for a Transfer to payee Long story short photography via HDFC Bank"
      /Transfer\s+to\s+payee\s+(.{2,60}?)\s+via\b/i,
      // Inbound UPI Sender: "Sender: NIRNAY NIKHIL WANKHEDE (VPA: ...)"
      /\bSender\s*[:\-]\s*([^(\n]{2,55}?)(?=\s*\(VPA|\s+[bc]\.\s|\s+UPI\s+Ref|\s+on\s+\d|$)/i,
      // YONO SBI / NEFT / IMPS table: "Beneficiary Name Abarham Mathew Ayallore Beneficiary Account"
      /\bBeneficiary\s+Name\s*[:\-]?\s*([A-Za-z0-9 .&'()\/\-]{2,55}?)(?=\s+(?:Beneficiary\s+Account|Account\s+No|IFSC|Bank|Amount|Date|Transaction|Reference|Remarks|$))/i,
      // ICICI / Axis "Info: MERCHANT." or "Merchant Name: MERCHANT"
      /\b(?:Merchant(?:\s+Name)?|Payee(?:\s+Name)?|Biller(?:\s+Name)?|Store(?:\s+Name)?)\s*[:\-]\s*([A-Za-z0-9*+, .&'()\/\-]{2,55}?)(?=\s+(?:on\s+\d|Amount|Date|Card|Account|Ref|Txn|UTR|\.|$))/i,
      /\bInfo\s*[:\-]\s*(?:UPI\/(?:(?:DR|CR|P2M|P2A|P2P)\/)?(?:\d{8,16}\/)?)?([A-Za-z0-9*+, .&'()\/\-]{2,55}?)(?:\/|\.\s|\.$|\s+on\s+\d|$)/i,
      // NPCI UPI slash narration: "UPI/P2M/634512345678/MERCHANT NAME/..."
      /\bUPI\/(?:(?:DR|CR|P2M|P2A|P2P)\/)?(?:\d{8,16}\/)?([A-Za-z][A-Za-z0-9._*&' \-]{1,48}?)(?:\/|\s+on\b|\.|,|$)/i,
      // NPCI UPI dash narration: "UPI-MERCHANT NAME-vpa@bank"
      /\bUPI-([A-Za-z][A-Za-z0-9._*&' \-]{1,48}?)-[A-Za-z0-9@._\-]+/i
    ];
    for (const pat of slotPatterns) {
      const m = coreText.match(pat);
      const hit = m && finalize(m[1]);
      if (hit) return hit;
    }

    // Layer 2: Amazon Pay & Subject-level structured patterns
    const subjPatterns = [
      /(?:payment(?:\s+of\s+[^t]+)?\s+to|paid\s+to)\s+([A-Za-z0-9*+,._&' \-]{2,48}?)(?:\s+was\s+successful|\s+is\s+approved|\s+succeeded|$)/i,
      /was\s+paid\s+on\s+(Amazon\.in|[A-Za-z0-9._&' \-]{2,40})/i
    ];
    for (const pat of subjPatterns) {
      const m = cleanSubj.match(pat);
      const hit = m && finalize(m[1]);
      if (hit) return hit;
    }
    if (/amazonpay/i.test(from) && /amazon\s+pay\s+balance/i.test(coreText) && /amazon\.in/i.test(cleanSubj + ' ' + coreText)) {
      return 'AMAZON.IN';
    }
    if (/amazonpay/i.test(from) && /cashback\s+of/i.test(cleanSubj)) {
      return 'AMAZON PAY CASHBACK';
    }

    // Layer 3: Prepositional Syntactic Span Extraction around Card/Account transaction clauses
    // Covers HDFC ("towards X on 15 Dec"), HSBC ("at X on 13/12/26."), SBI ("at X on 14/12/26.."), Axis ("at X on ..."), AU ("at X on 09-10-2026")
    const prepPatterns = [
      /(?:ending(?:\s+in|\s+with)?\s*(?:xx+|\*+)?\d{3,5}|(?:xx+|\*{2,})\d{3,5}|transaction\s+of\s+(?:INR|Rs\.?|₹)\s*[\d,.]+|spent\s+on\s+your\s+[^.]{3,45}?)\s+(?:towards|at|for|to)\s+([A-Za-z0-9*+,#@._&'()\/\- ]{2,60}?)(?=\s+on\s+(?:\d{1,2}|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b|\s+via\b|\s+ref\b|\.\.|\.\s|\.$|$)/i,
      /\b(?:towards|used\s+at|spent\s+at|paid\s+to|transferred\s+to|to\s+beneficiary)\s+([A-Za-z0-9*+,#@._&'()\/\- ]{2,55}?)(?=\s+on\s+(?:\d{1,2}|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b|\s+via\b|\s+ref\b|\.\.|\.\s|\.$|$)/i,
      /\bat\s+([A-Za-z0-9*+,#@._&'()\/\- ]{2,55}?)\s+on\s+(?:\d{1,2}[\s\/\-.]|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2})/i,
      /towards\s+VPA\s+([A-Za-z0-9._\-]+@[A-Za-z0-9]+)/i
    ];
    for (const pat of prepPatterns) {
      const m = coreText.match(pat);
      const hit = m && finalize(m[1]);
      if (hit) return hit;
    }

    // Layer 4: Gazetteer / Brand Dictionary Scan over core transaction sentence
    for (const [canonical, re] of MERCHANT_GAZETTEER) {
      if (re.test(coreText)) return canonical;
    }

    // Layer 5: Clean channel-specific fallback (NEVER output raw "Transaction Alert" / "A payment was made..." subject lines!)
    if (!isGenericAlertPlace(cleanSubj) && !PROMO_OR_SPAM_PLACE_RE.test(cleanSubj)) {
      const subjCand = finalize(cleanSubj.slice(0, 44));
      if (subjCand) return subjCand;
    }
    return formatFallbackBankPlace(cleanSubj, bank, coreText, drcr, cleanBody.slice(0, 140));
  }

  // =========================================================================
  // Indian Bank Email Parser (for Gmail sync JSON or pasted .eml / text)
  // Supports: HDFC, ICICI, SBI, Axis, DCB, BoB, AU, HSBC, Amazon Pay, Swiggy Money
  // =========================================================================
  function parseBankEmail({ subject = '', from = '', date = '', body = '' }) {
    // Strip quoted email thread history on replies so we parse THIS message's amount/merchant, not the earlier quoted one
    let cleanMsgBody = String(body || '').replace(/\r/g, ' ');
    const quoteSplit = cleanMsgBody.split(/(?:\n\s*On\s+.{5,120}\s+wrote:\s*|\n\s*-{3,}\s*Original Message\s*-{3,}|\n\s*-{3,}\s*Forwarded message\s*-{3,}|\n\s*From:\s+[^\n]+\s+Sent:\s+)/i);
    if (quoteSplit.length > 1 && quoteSplit[0].trim().length >= 20) {
      cleanMsgBody = quoteSplit[0];
    }
    const fullText = `${subject}\n${cleanMsgBody}`;
    const lower = fullText.toLowerCase();
    const subjLower = subject.toLowerCase();
    const fromLower = from.toLowerCase();

    // 1. Reject marketing / promotional sender domains immediately
    if (/(mailers\.|offers\.|marketing\.|newsletter|promo@|promotions@|custcomm\.|connect\.|information@)/i.test(fromLower)) {
      return null;
    }

    // 2. Reject failed payments, low-balance reminders, OTP, statements, loans, limits, offers, policy notices
    if (/(otp|one time password|verification code|statement|e-statement|newsletter|pre-approved|loan|smartemi|credit limit|limit increase|minimum amount due|total amount due|bill is generated|bill due|payment due|payment reminder|reward points|cashback offer|wishlist savings|offers for|kyc|auto-pay mandate|e-mandate|standing instruction|login alert|password|important information|important update|important notice|revision in|changes to|terms and conditions|most important terms|mitc|schedule of charges|lounge access|milestone benefit|welcome benefit|feature update|exclusive invite|travel with crew|life cover|lowered rate|is ready to be credited|one tap\s*=|celebrate bigger|festive season|festive offer|limited period offer|instant discount|no cost emi|convert to emi|special offer)/i.test(subjLower)) {
      return null;
    }
    const isRealAlertSubject = /(a payment was made|transaction alert|debit alert|credit card alert|spend alert|alert\s*:\s*update on your|txn alert)/i.test(subjLower);
    const hardFailRe = /(has failed|payment failed|transaction failed|declined)/i;
    const promoBodyRe = /(pre-approved loan|personal loan up to|loan on credit card|credit limit enhancement|minimum amount due|total amount due|statement for the period|download your statement|is below inr|eligible for conversion|eligible loan amount|is ready to be credited to your)/i;
    if (hardFailRe.test(lower) || (!isRealAlertSubject && promoBodyRe.test(lower))) {
      return null;
    }

    // 2a. GyFTR / SmartBuy / Woohoo Voucher Delivery Emails (identifies exact brand: Amazon Pay vs Swiggy Money vs BigBasket vs Zomato etc.)
    if (/(gyftr|woohoo|pinelabs|qwikcilver)/i.test(fromLower) && /(voucher|gift\s*card|e-gift|swiggy|amazon\s*pay|zomato|uber|bigbasket|myntra|flipkart)/i.test(lower)) {
      // Strip "up to Rs. 50,000" / "maximum balance Rs. 50,000" T&C lines before extracting denomination!
      const cleanFull = fullText
        .replace(/&#8377;|&#x20b9;/gi, '₹')
        .replace(/(?:maximum|max|up\s*to|limit\s*of|hold|load)[^.\n]{0,50}?(?:INR|Rs\.?|₹)\s*[0-9,]+/gi, ' ');
      const amtM = cleanFull.match(/(?:worth|value|denomination|face\s*value|voucher\s*(?:of|amount)|amount\s*paid|order\s*amount)\s*[:\-]?\s*(?:INR|Rs\.?|₹)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i)
        || cleanFull.match(/(?:INR|Rs\.?|₹)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i);
      const amount = amtM ? parseAmount(amtM[1]) : 0;
      if (amount >= 50 && amount <= 25000) {
        let targetWallet = null;
        let brandLabel = 'VOUCHER';
        if (/amazon\s*pay/i.test(cleanFull)) { targetWallet = 'amazon_pay'; brandLabel = 'AMAZON PAY'; }
        else if (/swiggy/i.test(cleanFull)) { targetWallet = 'swiggy_money'; brandLabel = 'SWIGGY MONEY'; }
        else if (/big\s*basket|bb\s*wallet/i.test(cleanFull)) { targetWallet = 'bigbasket_wallet'; brandLabel = 'BIGBASKET'; }
        else if (/zomato/i.test(cleanFull)) { targetWallet = 'zomato_credits'; brandLabel = 'ZOMATO'; }
        else if (/uber/i.test(cleanFull)) { targetWallet = 'uber_cash'; brandLabel = 'UBER'; }
        else {
          const bM = cleanFull.match(/(?:your|for)\s+([A-Za-z0-9 &]{2,24}?)\s+(?:gift\s*card|e-gift|voucher)/i);
          if (bM && bM[1]) brandLabel = bM[1].trim().toUpperCase();
        }
        let isoDate = new Date().toISOString().slice(0, 10);
        let time24 = '00:00';
        if (date) {
          const d = new Date(date);
          if (!isNaN(d.getTime())) {
            isoDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            time24 = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
          }
        }
        return {
          id: makeId('gf', [isoDate, time24, brandLabel, amount]),
          source: 'gmail',
          sources: ['gmail'],
          isGyftrVoucher: true,
          gyftrBrand: brandLabel,
          gyftrWalletId: targetWallet,
          date: isoDate,
          time: time24,
          timeDisplay: time24,
          timestamp: `${isoDate}T${time24}:00`,
          place: `GYFTR — ${brandLabel}`,
          merchantKey: `GYFTR — ${brandLabel}`,
          amount,
          drcr: 'DR',
          account: 'GyFTR Voucher Email',
          bank: 'GyFTR',
          walletId: targetWallet,
          axioExpense: '',
          axioIncome: '',
          axioCategory: '',
          category: 'WALLET TOP-UP',
          kind: 'wallet_topup',
          kindReason: `GyFTR voucher email (${brandLabel})`,
          tags: '#GyFTRVoucher',
          note: `Voucher: ${brandLabel}`,
          manualOverride: false,
          duplicateOf: null,
          flags: [`Voucher: ${brandLabel}`]
        };
      }
    }

    // 2b. Swiggy & Instamart Order Receipts (noreply@swiggy.in vs noreply@instamart.in)
    if (/(swiggy|instamart)/i.test(fromLower) && /(order|instamart|delivered|summary|invoice|receipt)/i.test(lower) &&
        !/(swiggy money.*credited|gift card|voucher|offer|coupon|unsubscribe.*promo)/i.test(subjLower)) {
      const cleanFull = fullText
        .replace(/&#8377;|&#x20b9;/gi, '₹')
        .replace(/&nbsp;|\u00a0/gi, ' ');
      const hasFoodTemplate = /order\s+journey|bill\s+details|restaurant\s+packaging|delivery\s+from\s+restaurant/i.test(cleanFull);
      const hasInstamartTemplate = /order\s+items\s+[\s\S]{3,800}?\s+order\s+summary/i.test(cleanFull)
        || /swiggy\s+instamart|your\s+instamart\s+order|instamart\s+(?:order|summary|invoice|receipt|delivered|delivery|store|dark\s*store)|delivered\s+(?:from|by|via)\s+(?:swiggy\s+)?instamart|ordered\s+(?:from|on|via)\s+(?:swiggy\s+)?instamart/i.test(cleanFull);
      const isInstamart = /instamart/i.test(fromLower)
        || /instamart/i.test(subjLower)
        || hasInstamartTemplate
        || (!hasFoodTemplate && /\binstamart\b/i.test(cleanFull));
      const NUM = '([0-9][0-9,]*(?:\\.[0-9]{1,2})?)';
      const CUR = '(?:INR|Rs\\.?|₹)';

      let amount = 0;
      let paidWithSwiggyMoney = false;
      // Swiggy Food emails write: "Paid Via Swiggy Money ₹485" or "Paid Via Credit/Debit card ₹1807" (can have split payments)
      const paidViaRe = new RegExp(`Paid\\s+Via\\s+([A-Za-z0-9\\/ &+\\-]{1,35}?)\\s*${CUR}\\s*${NUM}`, 'gi');
      let pvMatch;
      let paidViaSum = 0;
      while ((pvMatch = paidViaRe.exec(cleanFull)) !== null) {
        if (/swiggy\s*money/i.test(pvMatch[1])) paidWithSwiggyMoney = true;
        paidViaSum += parseAmount(pvMatch[2]);
      }

      if (paidViaSum > 0) {
        amount = Math.round(paidViaSum * 100) / 100;
      } else {
        const totalPatterns = [
          new RegExp(`(?:grand total|order total|bill total|total paid|amount paid|to pay|final bill)\\s*[:\\-]?\\s*${CUR}\\s*${NUM}`, 'i'),
          new RegExp(`${CUR}\\s*${NUM}\\s*(?:paid|debited)`, 'i')
        ];
        for (const pat of totalPatterns) {
          const m = cleanFull.match(pat);
          if (m && m[1]) { amount = parseAmount(m[1]); break; }
        }
      }

      if (amount > 0) {
        let restaurant = '';
        let itemsSummary = '';

        if (!isInstamart) {
          // Extract restaurant after "ORDER JOURNEY <Restaurant Name> <Address...>"
          const ojMatch = cleanFull.match(/ORDER\s+JOURNEY\s+([A-Za-z0-9&'’.,() -]{2,48}?)(?=\s+(?:Shop\s*No|No\.?\s*[\d#-]|#\s*\d|\d{1,5}\s*[,A-Za-z\/\-]|Ground|First|Second|1st|2nd|3rd|Floor|Plot|Survey|Municipal|Muncipal|Old\s+Ward|Building|Bldg|Near|Opp|Next\s+To|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b)/i);
          if (ojMatch && ojMatch[1]) {
            restaurant = ojMatch[1].trim().replace(/[.,:;\-#]+$/, '').trim();
          } else {
            const restMatch = cleanFull.match(/(?:ordered from|order from|restaurant\s*[:\-])\s*([A-Za-z0-9&'., -]{2,42}?)(?:\s+has been|\s+was|\s+is|\s+on|\n|\r|$)/i);
            if (restMatch && restMatch[1]) restaurant = restMatch[1].trim().replace(/[.,:;]+$/, '');
          }

          // Extract food items between "BILL DETAILS" and Packaging/Platform/Delivery/Taxes/Paid Via
          const billBlock = cleanFull.match(/BILL\s+DETAILS\s+([\s\S]{3,400}?)(?:Restaurant\s+Packaging|Platform\s+fee|Delivery\s+Fee|Taxes|Paid\s+Via)/i);
          if (billBlock && billBlock[1]) {
            const foodItems = [...billBlock[1].matchAll(/([A-Za-z0-9&'’()., -]{2,45}?)\s+x\d+\s*₹/g)]
              .map(m => m[1].replace(/₹[0-9.,]+/g, '').trim())
              .filter(Boolean);
            if (foodItems.length) itemsSummary = foodItems.slice(0, 3).join(', ');
          }
        } else {
          // Extract Instamart items between "Order Items" and "Order Summary"
          const imBlock = cleanFull.match(/Order\s+Items\s+([\s\S]{3,600}?)\s+Order\s+Summary/i);
          if (imBlock && imBlock[1]) {
            const imItems = [...imBlock[1].matchAll(/\d+\s*x\s*([^₹]{2,45}?)\s*₹/g)]
              .map(m => m[1].trim().replace(/,.*$/, ''))
              .filter(Boolean);
            if (imItems.length) itemsSummary = imItems.slice(0, 4).join(', ');
          }
        }

        let isoDate = new Date().toISOString().slice(0, 10);
        let time24 = '00:00';
        if (date) {
          const d = new Date(date);
          if (!isNaN(d.getTime())) {
            isoDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            time24 = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
          }
        }
        const place = isInstamart ? 'SWIGGY INSTAMART' : (restaurant ? `SWIGGY — ${restaurant.toUpperCase()}` : 'SWIGGY');
        const noteText = itemsSummary
          ? `Items: ${itemsSummary}`
          : (isInstamart ? 'Swiggy Instamart receipt' : (restaurant ? `Restaurant: ${restaurant}` : subject.slice(0, 80)));

        return {
          id: makeId('sw', [isoDate, time24, place, amount]),
          source: 'gmail',
          sources: ['gmail'],
          isSwiggyReceipt: true,
          swiggyType: isInstamart ? 'instamart' : 'food',
          swiggyPaidViaWallet: paidWithSwiggyMoney,
          swiggyRestaurant: restaurant,
          swiggyItems: itemsSummary,
          date: isoDate,
          time: time24,
          timeDisplay: time24,
          timestamp: `${isoDate}T${time24}:00`,
          place,
          merchantKey: isInstamart ? 'SWIGGY INSTAMART' : (restaurant ? `SWIGGY — ${restaurant.toUpperCase()}` : 'SWIGGY'),
          amount,
          drcr: 'DR',
          account: isInstamart ? 'Swiggy Instamart' : (paidWithSwiggyMoney ? 'Swiggy Money' : 'Swiggy Food'),
          bank: (isInstamart || paidWithSwiggyMoney) ? 'Swiggy Money' : 'Swiggy',
          walletId: (isInstamart || paidWithSwiggyMoney) ? 'swiggy_money' : null,
          axioExpense: '',
          axioIncome: '',
          axioCategory: '',
          category: isInstamart ? 'GROCERIES' : 'ONLINE FOOD',
          kind: (isInstamart || paidWithSwiggyMoney) ? 'wallet_spend' : 'expense',
          kindReason: noteText,
          tags: '#SwiggyReceipt',
          note: noteText,
          manualOverride: false,
          duplicateOf: null,
          flags: [isInstamart ? 'Receipt: Instamart' : 'Receipt: Food']
        };
      }
    }

    // 2c. Grocery & Food Order Receipts (BigBasket, Blinkit, Zepto, Zomato, Domino's)
    if (/(bigbasket\.com|blinkit\.com|grofers\.com|zeptonow\.com|zepto\.com|zomato\.com|dominos\.co\.in|jubilantfoodworks\.com)/i.test(fromLower) &&
        /(order|delivered|invoice|summary|receipt|bill\s*details|your\s*order)/i.test(lower) &&
        !/(offer|coupon|cashback|win|promo|newsletter|sale|deals|free\s*delivery|rate\s*your|feedback|review)/i.test(subjLower)) {
      const cleanFull = fullText.replace(/&#8377;|&#x20b9;/gi, '₹');
      const isZomato = /zomato\.com/i.test(fromLower);
      const isDominos = /dominos\.co\.in|jubilantfoodworks\.com/i.test(fromLower);
      const isBigBasket = /bigbasket\.com/i.test(fromLower);
      const isBlinkit = /blinkit\.com|grofers\.com/i.test(fromLower);
      const appName = isZomato ? 'ZOMATO' : isDominos ? "DOMINO'S" : isBigBasket ? 'BIGBASKET' : isBlinkit ? 'BLINKIT' : 'ZEPTO';
      const appLabel = isZomato ? 'Zomato' : isDominos ? "Domino's" : isBigBasket ? 'BigBasket' : isBlinkit ? 'Blinkit' : 'Zepto';
      const orderCategory = isZomato ? 'ONLINE FOOD' : isDominos ? 'RESTAURANTS & DINING' : 'GROCERIES';

      const NUM = '([0-9][0-9,]*(?:\\.[0-9]{1,2})?)';
      const CUR = '(?:INR|Rs\\.?|₹)';
      const totM = cleanFull.match(new RegExp(`(?:Grand\\s*Total|Order\\s*Total|Total\\s*Paid|Net\\s*Payable|Amount\\s*Paid|Bill\\s*Total|Final\\s*Amount|Total\\s*Bill)\\s*[:\\-]?\\s*${CUR}?\\s*${NUM}`, 'i'))
        || cleanFull.match(new RegExp(`${CUR}\\s*${NUM}`, 'i'));
      const amount = totM ? parseAmount(totM[1]) : 0;

      if (amount > 0) {
        let restaurant = '';
        if (isZomato) {
          const rM = cleanFull.match(/(?:order\s+from|delivered\s+from|ordered\s+from|restaurant\s*[:\-])\s*([A-Za-z0-9 &'.\-]{2,45}?)(?:\s*(?:on|at|was|has|is|order|#|\||,|\n|$))/i);
          if (rM && rM[1]) restaurant = rM[1].trim();
        }

        // Extract item names from common invoice layouts (e.g. "2 x Amul Milk", "1x Paneer", "Amul Butter 500g ₹280")
        const rawItems = [];
        const skipItemRe = /^(?:total|grand total|sub ?total|item total|bill total|delivery|handling|packaging|gst|tax|taxes|discount|coupon|saving|tip|platform fee|small cart|rain fee|surge|round off|paid|payment|order|invoice|summary|qty|quantity|price|amount|rate|mrp)/i;
        const itemRe1 = /\b(\d+)\s*[xX×]\s*([A-Za-z][A-Za-z0-9 &'.\-()\/]{2,55}?)(?=\s*(?:₹|Rs\.?|INR|\d+\.\d{2}|\n|,|\||$))/g;
        let im;
        while ((im = itemRe1.exec(cleanFull)) !== null && rawItems.length < 15) {
          const name = im[2].trim().replace(/\s+/g, ' ');
          if (name.length >= 3 && !skipItemRe.test(name) && !rawItems.some(x => x.toLowerCase().includes(name.toLowerCase()))) {
            rawItems.push(`${im[1]}x ${name}`);
          }
        }
        if (rawItems.length === 0) {
          const itemRe2 = /([A-Za-z][A-Za-z0-9 &'.\-()]{2,48}?)\s*(?:(?:\d+\s*(?:g|gm|gms|kg|ml|l|ltr|pc|pcs|pack|units?)\b)|(?:\(Qty[:\s]*\d+\)))?\s*(?:₹|Rs\.?)\s*[0-9]+(?:\.[0-9]{1,2})?/gi;
          while ((im = itemRe2.exec(cleanFull)) !== null && rawItems.length < 15) {
            const name = im[1].trim().replace(/\s+/g, ' ');
            if (name.length >= 3 && !skipItemRe.test(name) && !rawItems.some(x => x.toLowerCase() === name.toLowerCase())) {
              rawItems.push(name);
            }
          }
        }

        const itemsSummary = rawItems.join(', ');
        let isoDate = new Date().toISOString().slice(0, 10);
        let time24 = '12:00';
        if (date) {
          const d = new Date(date);
          if (!isNaN(d.getTime())) {
            isoDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            time24 = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
          }
        }
        const place = isZomato && restaurant ? `ZOMATO — ${restaurant.toUpperCase()}` : appName;
        const noteText = itemsSummary ? `Items: ${itemsSummary}` : (restaurant ? `Restaurant: ${restaurant}` : `${appLabel} order receipt`);

        const paidWithBBWallet = isBigBasket && /bb\s*wallet|big\s*basket\s*wallet|wallet\s*balance/i.test(cleanFull);
        return {
          id: makeId('ord', [appName, isoDate, time24, place, amount]),
          source: 'gmail',
          sources: ['gmail'],
          isOrderReceipt: true,
          orderApp: appName,
          orderAppLabel: appLabel,
          orderCategory,
          orderRestaurant: restaurant,
          paidWithBBWallet,
          swiggyItems: itemsSummary,
          date: isoDate,
          time: time24,
          timeDisplay: time24,
          timestamp: `${isoDate}T${time24}:00`,
          place,
          merchantKey: place,
          amount,
          drcr: 'DR',
          account: paidWithBBWallet ? 'BigBasket Wallet' : `${appLabel} Order`,
          bank: paidWithBBWallet ? 'BigBasket Wallet' : appLabel,
          walletId: paidWithBBWallet ? 'bigbasket_wallet' : null,
          axioExpense: '',
          axioIncome: '',
          axioCategory: '',
          category: orderCategory,
          kind: paidWithBBWallet ? 'wallet_spend' : 'expense',
          kindReason: noteText,
          tags: '#OrderReceipt',
          note: noteText,
          manualOverride: false,
          duplicateOf: null,
          flags: [`Receipt: ${appLabel}`]
        };
      }
    }

    // 2d. Online Shopping Order Receipts (Amazon.in, Meesho, Flipkart, Myntra, Nykaa)
    //     Extracts exact product names to enrich card / UPI / Amazon Pay debits (never double-counts spend!)
    if (/(?:^|@|\.)(amazon\.in|meesho\.com|flipkart\.com|myntra\.com|nykaa\.com)\b/i.test(fromLower) &&
        !/amazonpay\.in|store-news|marketing|promo|newsletter/i.test(fromLower) &&
        !/(shipped|dispatched|out\s+for\s+delivery|arriving|has\s+been\s+delivered|was\s+delivered|cancelled|refund|return|wishlist|price\s+drop|rate\s+your|review|feedback|offer|sale|deals)/i.test(subjLower) &&
        /(your\s+amazon\.in\s+order|ordered\s*:|order\s+confirmed|order\s+total|order\s+has\s+been\s+placed|order\s+summary|tax\s+invoice|thank\s+you\s+for\s+(?:your\s+)?(?:order|shopping))/i.test(lower)) {
      const cleanFull = fullText.replace(/&#8377;|&#x20b9;/gi, '₹').replace(/&quot;/gi, '"').replace(/&amp;/gi, '&');
      const isAmazon = /amazon\.in/i.test(fromLower);
      const isMeesho = /meesho\.com/i.test(fromLower);
      const isFlipkart = /flipkart\.com/i.test(fromLower);
      const isMyntra = /myntra\.com/i.test(fromLower);
      const appName = isAmazon ? 'AMAZON' : isMeesho ? 'MEESHO' : isFlipkart ? 'FLIPKART' : isMyntra ? 'MYNTRA' : 'NYKAA';
      const appLabel = isAmazon ? 'Amazon' : isMeesho ? 'Meesho' : isFlipkart ? 'Flipkart' : isMyntra ? 'Myntra' : 'Nykaa';

      const NUM = '([0-9][0-9,]*(?:\\.[0-9]{1,2})?)';
      const CUR = '(?:INR|Rs\\.?|₹)';
      const totM = cleanFull.match(new RegExp(`(?:Order\\s*Total|Grand\\s*Total|Total\\s*Payable|Amount\\s*Paid|Total\\s*Amount|Total\\s+for\\s+this\\s+Order|Final\\s*Amount|Net\\s*Payable)\\s*[:\\-]?\\s*${CUR}?\\s*${NUM}`, 'i'))
        || cleanFull.match(new RegExp(`${CUR}\\s*${NUM}`, 'i'));
      const amount = totM ? parseAmount(totM[1]) : 0;

      const items = [];
      const skipNoiseRe = /^(?:order|order details|order summary|order total|grand total|item subtotal|subtotal|shipping|delivery|free delivery|arriving|guaranteed|track package|view or manage|hello|hi |dear |thank you|billing|payment|total|tax|gst|discount|promotion|sold by|qty|quantity)/i;
      const pushCleanItem = (rawName, qty = '') => {
        let s = String(rawName || '')
          .replace(/\s+/g, ' ')
          .replace(/^(?:Order\s+Details|Arriving\s+[A-Za-z0-9, ]+?|Delivery\s+Estimate[^:]*:|Package\s+\d+\s*:?)\s*/i, '')
          .replace(/^[\s*•\-:|]+|[\s*•\-:|.,]+$/g, '')
          .replace(/^\d+\s+of\s*:\s*/i, '')
          .trim();
        if (s.length < 3 || skipNoiseRe.test(s) || /^https?:/i.test(s)) return;
        if (s.length > 72) s = s.slice(0, 69).trim() + '…';
        if (!items.some(x => x.toLowerCase().includes(s.slice(0, 22).toLowerCase()))) {
          items.push(qty && Number(qty) > 1 ? `${qty}x ${s}` : s);
        }
      };

      if (isAmazon) {
        // 1) Subject quoted item: 'Your Amazon.in order of "Philips Garment Steamer..." and 2 more items'
        const subjItem = subject.match(/(?:your\s+amazon\.in\s+order(?:\s+#[0-9\-]+)?\s+of|ordered\s*:)\s*["“']([^"”']{3,120})["”'](?:\s+and\s+(\d+)\s+more\s+items?)?/i);
        if (subjItem && subjItem[1]) pushCleanItem(subjItem[1]);

        // 2) Body "<Item Title> Sold by:" blocks (standard across multi-item auto-confirm@amazon.in emails)
        const soldByRe = /(?:(\d+)\s+of\s*:\s*|\*\s*)?([A-Za-z0-9][^*\n₹]{3,110}?)\s+Sold\s+by\s*:/gi;
        let sm;
        while ((sm = soldByRe.exec(cleanFull)) !== null && items.length < 10) {
          // Take the trailing product phrase if earlier sentence fragments got attached
          const seg = sm[2].split(/(?:Guaranteed\s+delivery|Delivery\s+date|Arriving\s+(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Tomorrow|Today)|Order\s+#[0-9\-]+)/i).pop();
          pushCleanItem(seg, sm[1] || '');
        }
      } else {
        // Meesho / Flipkart / Myntra / Nykaa subject & body patterns
        const subjItem = subject.match(/(?:order\s+(?:for|of|confirmed\s*[:\-]))\s*["“']?([^"”'\n|]{3,90}?)["”']?(?:\s+(?:is|has|confirmed)|$)/i);
        if (subjItem && subjItem[1]) pushCleanItem(subjItem[1]);

        const prodLblRe = /(?:Product(?:\s*Name)?|Item(?:\s*Name)?)\s*[:\-]\s*([A-Za-z0-9][^₹\n|]{3,85}?)(?=\s+(?:Size|Qty|Quantity|Color|Colour|Price|Amount|Seller|Sold\s+by|Rs\.?|INR|₹|\n|$))/gi;
        let pm;
        while ((pm = prodLblRe.exec(cleanFull)) !== null && items.length < 10) {
          pushCleanItem(pm[1]);
        }
        if (items.length === 0) {
          const sizeQtyRe = /([A-Za-z][A-Za-z0-9 &'.\-()\/]{3,75}?)\s+(?:Size\s*[:\-]\s*[A-Za-z0-9 ]{1,12}|Qty\s*[:\-]\s*(\d+))/gi;
          while ((pm = sizeQtyRe.exec(cleanFull)) !== null && items.length < 10) {
            pushCleanItem(pm[1], pm[2] || '');
          }
        }
      }

      // Generic "2 x Product Name" fallback across all shopping stores
      if (items.length === 0) {
        const xRe = /\b(\d+)\s*[xX×]\s*([A-Za-z][A-Za-z0-9 &'.\-()\/]{3,75}?)(?=\s*(?:₹|Rs\.?|INR|\d+\.\d{2}|\n|\||$))/g;
        let xm;
        while ((xm = xRe.exec(cleanFull)) !== null && items.length < 10) {
          pushCleanItem(xm[2], xm[1]);
        }
      }

      if (amount > 0 && items.length > 0) {
        let isoDate = new Date().toISOString().slice(0, 10);
        let time24 = '12:00';
        if (date) {
          const d = new Date(date);
          if (!isNaN(d.getTime())) {
            isoDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            time24 = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
          }
        }
        const itemsSummary = items.join(', ');
        const noteText = `Items: ${itemsSummary}`;
        return {
          id: makeId('shp', [appName, isoDate, time24, amount, itemsSummary.slice(0, 40)]),
          source: 'gmail',
          sources: ['gmail'],
          isShoppingReceipt: true,
          shoppingApp: appName,
          shoppingAppLabel: appLabel,
          swiggyItems: itemsSummary,
          date: isoDate,
          time: time24,
          timeDisplay: time24,
          timestamp: `${isoDate}T${time24}:00`,
          place: appName,
          merchantKey: appName,
          amount,
          drcr: 'DR',
          account: `${appLabel} Order Receipt`,
          bank: appLabel,
          walletId: null,
          axioExpense: '',
          axioIncome: '',
          axioCategory: '',
          category: 'SHOPPING',
          kind: 'expense',
          kindReason: noteText,
          tags: '#ShoppingReceipt',
          note: noteText,
          manualOverride: false,
          duplicateOf: null,
          flags: [`Receipt: ${appLabel}`]
        };
      }
    }

    // 3. Must contain a real transaction action word
    const hasTxVerb = /(debited|debit intimation|credit intimation|spent|paid|deducted|used at|used for a transaction|for using|charged|has been made|purchase of|transaction of|txn of|credited|received|refund(?:ed| of)?|revers(?:ed|al)|payment of|withdrawn|is approved)/i.test(lower);
    if (!hasTxVerb) return null;

    // 4. Extract amount directly next to a transaction verb (avoids grabbing Available Limit / Balance!)
    const NUM = '([0-9]{1,3}(?:,[0-9]{2,3})+(?:\\.[0-9]{1,2})?|[0-9]+(?:\\.[0-9]{1,2})?)';
    const CUR = '(?:INR|Rs\\.?|₹)';
    const verbAmountPatterns = [
      new RegExp(`(?:debited|spent|paid|deducted|credited|received|withdrawn|charged|refund(?:ed)?|revers(?:ed|al)|transaction|txn|purchase|payment)\\s+(?:by|for|of|with)?\\s*${CUR}\\s*${NUM}`, 'i'),
      new RegExp(`(?:using\\s+(?:your\\s+)?[a-z0-9\\s*]{2,45}?)\\s+for\\s+${CUR}\\s*${NUM}`, 'i'),
      new RegExp(`${CUR}\\s*${NUM}\\s*(?:has been|was|is)?\\s*(?:successfully\\s+)?(?:debited|spent|paid|deducted|credited|received|withdrawn|used|transferred|charged|reversed|refunded)`, 'i'),
      new RegExp(`(?:amount|total paid|order total)\\s*[:\\-]?\\s*${CUR}\\s*${NUM}`, 'i')
    ];

    let amtStr = null;
    for (const pat of verbAmountPatterns) {
      const m = fullText.match(pat);
      if (m && m[1]) {
        amtStr = m[1];
        break;
      }
    }
    if (!amtStr) {
      const subjAmt = subject.match(new RegExp(`${CUR}\\s*${NUM}`, 'i'));
      if (subjAmt && subjAmt[1]) amtStr = subjAmt[1];
    }
    if (!amtStr) return null;

    const amount = parseAmount(amtStr);
    if (amount <= 0) return null;

    // 5. Determine DR / CR (explicit reversal/refund always wins over 'purchase'/'spent' wording!)
    let drcr = 'DR';
    const isExplicitReversal = /\b(?:reversed|reversal|refund(?:ed)?|cashback\s+credited)\b/i.test(lower);
    if (isExplicitReversal ||
        (/(credited|received|added to your|deposited)/i.test(lower) &&
         !/(debited|spent|paid|deducted|used at|used for a transaction|purchase|withdrawn|is approved)/i.test(lower))) {
      drcr = 'CR';
    }

    // 6. Identify Bank / Wallet
    let bank = 'Bank Email';
    let walletId = null;
    if (/hdfc/i.test(fromLower) || /hdfc bank/i.test(lower)) bank = 'HDFC';
    else if (/icici/i.test(fromLower) || /icici bank/i.test(lower)) bank = 'ICICI';
    else if (/sbi|sbicard/i.test(fromLower) || /state bank|sbi card/i.test(lower)) bank = 'SBI';
    else if (/axis/i.test(fromLower) || /axis bank/i.test(lower)) bank = 'Axis';
    else if (/dcb/i.test(fromLower) || /dcb bank/i.test(lower)) bank = 'DCB';
    else if (/bankofbaroda|bobfinancial|bobcard/i.test(fromLower) || /bank of baroda|bob card|bobcard/i.test(lower)) bank = 'BoB';
    else if (/aubank|au\.bank\.in/i.test(fromLower) || /au small finance|au bank/i.test(lower)) bank = 'AU';
    else if (/hsbc/i.test(fromLower) || /hsbc/i.test(lower)) bank = 'HSBC';
    else if (/amazonpay/i.test(fromLower) || /amazon pay/i.test(lower)) { bank = 'Amazon Pay'; walletId = 'amazon_pay'; }
    else if (/swiggy/i.test(fromLower) && /swiggy money/i.test(lower)) { bank = 'Swiggy Money'; walletId = 'swiggy_money'; }

    // 7. Extract account/card last 4 digits (NOTE: use /\bdebit\s+card\b/ so "debited" never mislabels a credit card as debit!)
    const acctMatch = fullText.match(/(?:a\/c|account|card|ending(?:\s+in|\s+with)?|xx+|x{2,}|\*\*)\s*(?:no\.?\s*)?(?:xx+|x+|\*)?(\d{4})/i);
    const last4 = acctMatch ? acctMatch[1] : '';
    const isDebitCard = /\b(?:debit\s+card|atm\s+card|debit-?cum-?atm|dc\s+ending|a\/c\s+debited|savings\s+(?:a\/c|account))\b/i.test(lower);
    const isCreditCard = !isDebitCard && (
      /\bcredit\s+card\b/i.test(lower) ||
      /\b(?:amazon\s+pay\s+icici|sapphiro|coral|rubyx|emeralde|regalia|millennia|infinia|diners|bobcard|sbi\s+card|hsbc\s+live|travelone)\b/i.test(lower)
    );
    const account = walletId
      ? bank
      : `${bank}${isDebitCard ? ' debit' : isCreditCard ? ' credit' : ''}${last4 ? ' ' + last4 : ''}`.trim();

    // 8. Multi-layer NER / Contextual Entity Extraction (never outputs "Transaction Alert" / "A payment was made..."!)
    let place = extractMerchantEntityNER({ subject, body, from: fromLower, bank, drcr });
    if (/fastag/i.test(lower) && !/fastag/i.test(place)) {
      place = /amazon/i.test(fromLower) || /amazon/i.test(place) ? 'AMAZON PAY FASTAG' : `${place} FASTAG`;
    }

    // 9. Parse date in local timezone
    let isoDate = new Date().toISOString().slice(0, 10);
    let time24 = '00:00';
    if (date) {
      const d = new Date(date);
      if (!isNaN(d.getTime())) {
        isoDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        time24 = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      }
    }

    return {
      id: makeId('gm', [isoDate, time24, place, amount, drcr, account]),
      source: 'gmail',
      sources: ['gmail'],
      date: isoDate,
      time: time24,
      timeDisplay: time24,
      timestamp: `${isoDate}T${time24}:00`,
      place,
      merchantKey: normalizeMerchantKey(place),
      amount,
      drcr,
      account,
      bank,
      walletId,
      axioExpense: '',
      axioIncome: '',
      axioCategory: '',
      category: 'UNCATEGORIZED',
      kind: drcr === 'CR' ? 'income' : 'expense',
      kindReason: `${bank} email`,
      tags: amount < 500 ? '#Sub500Email' : '#Email',
      note: subject.slice(0, 100),
      manualOverride: false,
      duplicateOf: null,
      flags: []
    };
  }

  // =========================================================================
  // Classification, CC-Bill Pairing, Transfer Pairing, Wallet Ledger & Dedupe
  // =========================================================================
  function classifyAll(transactions, { rules = DEFAULT_RULES, merchantMemory = {}, wallets = DEFAULT_WALLETS, ownerName = '' } = {}) {
    // Pre-compile regexes ONCE (avoids 30,000+ RegExp allocations on multi-year histories)
    const sortedRules = [...rules]
      .sort((a, b) => (b.priority || 0) - (a.priority || 0))
      .map(r => {
        let compiled = null;
        if (r.isRegex) {
          try { compiled = new RegExp(r.pattern, 'i'); } catch { compiled = null; }
        }
        return { ...r, _re: compiled, _patUpper: (r.pattern || '').toUpperCase() };
      });
    const familyRules = sortedRules.filter(r => r.familyMember && r._re);
    const walletMap = Object.fromEntries(wallets.map(w => [w.id, w]));
    const ownerTokens = ownerName
      .toUpperCase()
      .split(/\s+/)
      .filter(t => t.length >= 3);

    // Discover known credit card last-4 suffixes across the dataset so legacy Gmail "HDFC debit 6621" rows heal automatically
    const knownCreditLast4s = new Set();
    let maxAxioDate = '';
    for (const rawTx of transactions) {
      if (rawTx.source === 'axio' && rawTx.date && rawTx.date > maxAxioDate) {
        maxAxioDate = rawTx.date;
      }
      const a = rawTx.account || '';
      if (/\bcredit\b/i.test(a) && !/\bdebit\b/i.test(a)) {
        const m4 = a.match(/(\d{4,5})\s*$/);
        if (m4) knownCreditLast4s.add(m4[1]);
      }
    }

    // Clone, normalize bank/account/merchant display names, & precompute integer day number ONCE
    const list = transactions.map(t => {
      let account = t.account || '';
      let bank = (!t.walletId && account) ? detectBankFromAccount(account) : (t.bank || detectBankFromAccount(account));

      // Heal legacy Gmail bug where "debited from your Credit Card ending 6621" was labeled "HDFC debit 6621"
      if (t.source === 'gmail' && /\bdebit\s+(\d{4,5})\s*$/i.test(account)) {
        const m4 = account.match(/(\d{4,5})\s*$/);
        if (m4 && (knownCreditLast4s.has(m4[1]) || /credit\s+card/i.test(`${t.place || ''} ${t.note || ''}`))) {
          account = account.replace(/\bdebit\s+(\d{4,5})\s*$/i, 'credit $1');
        }
      }

      const rawPlace = t.origPlace || t.place || '';
      const rawMerchantKey = (t.origMerchantKey || t.merchantKey || rawPlace).toUpperCase().trim();
      const hasCustomPlace = !!(t.customPlace && String(t.customPlace).trim());
      const wasGenericAlert = !hasCustomPlace && !t.manualOverride && !t.isSwiggyReceipt && !t.isOrderReceipt && !t.isGyftrVoucher && isGenericAlertPlace(rawPlace);
      const isPromoSpam = !hasCustomPlace && !t.manualOverride && PROMO_OR_SPAM_PLACE_RE.test(`${rawPlace} ${t.note || ''}`);

      let place = hasCustomPlace ? String(t.customPlace).trim() : (t.place || '');
      if (!hasCustomPlace && !t.manualOverride && !t.isSwiggyReceipt && !t.isOrderReceipt && !t.isGyftrVoucher && !isPromoSpam) {
        place = wasGenericAlert
          ? formatFallbackBankPlace(rawPlace, bank, account, t.drcr, t.note)
          : cleanMerchantDisplayName(rawPlace);
      }
      let merchantKey = hasCustomPlace
        ? place.toUpperCase()
        : (cleanMerchantDisplayName(place) || rawMerchantKey);

      // Apply user-remembered custom merchant display name (from "Remember for this merchant" rename!)
      const remembered = !hasCustomPlace && (merchantMemory[rawMerchantKey] || merchantMemory[merchantKey]);
      if (remembered && remembered.displayName) {
        place = remembered.displayName;
        merchantKey = remembered.displayName.toUpperCase();
      }

      return {
        ...t,
        account,
        bank,
        place,
        merchantKey,
        _rawPlace: rawPlace,
        _rawMerchantKey: rawMerchantKey,
        _wasGenericAlert: wasGenericAlert,
        _isPromoSpam: isPromoSpam,
        _dayNum: t.date ? Math.floor(Date.parse(t.date + 'T00:00:00Z') / 86400000) : 0,
        flags: [],
        duplicateOf: null
      };
    });

    // Pass 1: Individual transaction classification
    for (const tx of list) {
      if (tx.manualOverride) continue;

      const placeUpper = (tx.place || '').toUpperCase();
      const acctUpper = (tx.account || '').toUpperCase();
      const axioCatUpper = (tx.axioCategory || '').toUpperCase();

      // 1a0. Auto-exclude legacy imported promotional / pre-approved loan / policy notice emails
      if (tx._isPromoSpam) {
        tx.kind = 'verification';
        tx.walletId = null;
        tx.category = 'BANK NOTICE';
        tx.kindReason = 'Promotional / bank notice email (excluded)';
        continue;
      }

      // 1a. Tiny card/mandate verification probes (₹0 - ₹2)
      if (tx.amount <= 2 && (tx._wasGenericAlert || /(GOOGLE\s*PLAY|ZOMATO|SWIGGY|RAZORPAY|CRED|AMAZON|NETFLIX|SPOTIFY|CARD\s*SPEND)/i.test(placeUpper))) {
        tx.kind = 'verification';
        tx.category = 'VERIFICATION';
        tx.kindReason = '₹0–₹2 card/mandate check';
        continue;
      }

      // 1b. Refunds, Cashback & UPI/Card reversals (check both place and note/subject!)
      const refHay = `${placeUpper} ${(tx.note || '').toUpperCase()}`;
      if (tx.drcr === 'CR' && (axioCatUpper === 'REFUND' || /REFUND|REVERSAL|REVERSED|^REV-UPI|AMAZON PAY CASHBACK|^CASHBACK$/i.test(refHay))) {
        tx.kind = 'refund';
        tx.walletId = null;
        tx.category = 'REFUND';
        tx.kindReason = 'Merchant refund / reversal';
        continue;
      }

      // 1b2. FASTag recharge credits (wallet mirror, excluded)
      if (tx.drcr === 'CR' && /FASTAG RECHARGE/i.test(placeUpper)) {
        tx.kind = 'transfer';
        tx.category = 'TRANSFER';
        tx.kindReason = 'FASTag recharge credit';
        continue;
      }

      // 1c. Wallet account credits (e.g. Swiggy Money +2,000 CR)
      if (tx.walletId && tx.drcr === 'CR') {
        tx.kind = 'wallet_credit_mirror';
        tx.category = 'WALLET TOP-UP';
        tx.kindReason = `Wallet load mirror (${walletMap[tx.walletId]?.name || tx.walletId})`;
        continue;
      }

      // 1d. Wallet account debits (e.g. Swiggy Money, Amazon Pay, or standalone Swiggy/Instamart receipts)
      if (tx.walletId && tx.drcr === 'DR') {
        const w = walletMap[tx.walletId];
        tx.kind = 'wallet_spend';
        if (tx.isSwiggyReceipt) {
          tx.category = tx.swiggyType === 'instamart' ? 'GROCERIES' : 'ONLINE FOOD';
          tx.flags.push(tx.swiggyType === 'instamart' ? 'Receipt: Instamart' : 'Receipt: Food');
          continue;
        }
        tx.category = normalizeCategory(tx.axioCategory);
        tx.kindReason = w?.mode === 'on_spend'
          ? `Counted on wallet spend (${w.name})`
          : `Excluded (counted when ${w?.name || 'wallet'} voucher bought)`;
        // Leave UNCATEGORIZED for now so merchant memory & rules (Blinkit, 1mg, Instamart, Bills) can classify it below!
      }

      // 1e. Salary / Income / Family Splitwise Reimbursements (CR)
      if (tx.drcr === 'CR') {
        const memCr = merchantMemory[tx.merchantKey] || merchantMemory[tx._rawMerchantKey];
        if (memCr) {
          tx.kind = memCr.kind || 'reimbursement';
          tx.category = memCr.category || 'FAMILY & SPLITWISE';
          tx.kindReason = 'Merchant memory rule';
          continue;
        }
        // Check if inbound CR is from a Family / Splitwise member (reimbursement!)
        const famRule = familyRules.find(r => r._re.test(placeUpper) || r._re.test(tx._rawMerchantKey || ''));
        if (famRule) {
          tx.kind = 'reimbursement';
          tx.category = 'FAMILY & SPLITWISE';
          tx.familyMember = famRule.familyMember;
          tx.kindReason = `Splitwise / Family reimbursement from ${famRule.familyMember}`;
          continue;
        }
        if (axioCatUpper === 'SALARY' || tx.axioIncome === 'Yes') {
          tx.kind = 'income';
          tx.category = 'SALARY';
          tx.kindReason = 'Salary / Income';
        } else if (axioCatUpper === 'BILL PAYMENT' || /CREDIT CARD BILL PAYMENT/i.test(placeUpper)) {
          tx.kind = 'cc_bill';
          tx.category = 'CC BILL PAYMENT';
          tx.kindReason = 'CC bill payment received';
        } else {
          tx.kind = 'transfer';
          tx.category = 'TRANSFER / CREDIT';
          tx.kindReason = 'Inbound credit / transfer (non-salary)';
        }
        continue;
      }

      // 1f. Merchant Memory (user-taught overrides — checks both cleaned and legacy raw key)
      const mem = merchantMemory[tx.merchantKey] || merchantMemory[tx._rawMerchantKey];
      if (mem) {
        tx.kind = mem.kind || (tx.walletId ? 'wallet_spend' : 'expense');
        tx.category = mem.category || tx.category;
        if (mem.walletId) tx.walletId = mem.walletId;
        tx.kindReason = 'Merchant memory rule';
        continue;
      }

      // 1g. Custom & Built-in Rules
      // Combo rule: HSBC Credit Card + Amazon / Amazon Pay -> Bills & Utilities (Electricity, Water, etc.)
      if (!tx.walletId && /HSBC/i.test(acctUpper) && /AMAZON/i.test(placeUpper)) {
        tx.kind = 'expense';
        tx.category = 'BILLS & UTILITIES';
        tx.kindReason = 'Rule: HSBC + Amazon (Utilities)';
        continue;
      }

      // Preserve offline Axio GROCERIES / COMMON FOOD unless overridden by a higher-priority non-expense rule (like CC bill/wallet top-up)
      const isAxioGroceries = tx.source === 'axio' && axioCatUpper === 'GROCERIES';
      const isAxioCommonFood = tx.source === 'axio' && normalizeCategory(tx.axioCategory) === 'COMMON FOOD';
      let matchedRule = null;
      for (const rule of sortedRules) {
        const hay = rule.matchField === 'account' ? acctUpper : placeUpper;
        const hit = rule.isRegex ? (rule._re ? rule._re.test(hay) : false) : hay.includes(rule._patUpper);
        if (hit) {
          matchedRule = rule;
          break;
        }
      }

      if (matchedRule) {
        if (!tx.walletId) {
          tx.kind = matchedRule.actionKind || 'expense';
          const keepAxioBill = matchedRule.id === 'r_hsbc_default' && (axioCatUpper === 'HOUSE BILLS' || axioCatUpper === 'BILLS');
          tx.category = (isAxioCommonFood && tx.kind === 'expense')
            ? 'COMMON FOOD'
            : (isAxioGroceries && tx.kind === 'expense')
              ? 'GROCERIES'
              : keepAxioBill
                ? normalizeCategory(tx.axioCategory)
                : (matchedRule.category || tx.category);
          if (matchedRule.familyMember) tx.familyMember = matchedRule.familyMember;
          if (matchedRule.walletId && matchedRule.actionKind === 'wallet_topup') {
            tx.walletId = matchedRule.walletId;
          }
          tx.kindReason = `Rule: ${matchedRule.name}`;
        } else if (tx.category === 'UNCATEGORIZED' || (tx.walletId === 'swiggy_money' && tx.category === 'RESTAURANTS & DINING')) {
          // For Swiggy Money, preserve GROCERIES (Instamart) but route generic Swiggy food spends to ONLINE FOOD
          tx.category = matchedRule.category || tx.category;
        }
        continue;
      }

      // 1h. Transfers / Net Banking / IMPS / NEFT / Owner Self-transfers
      if (axioCatUpper === 'TRANSFER' || /NET BANKING|\bBANK TRANSFER\b|\bACCOUNT TRANSFER\b|IMPS TRANSACTION|NEFT TRANSACTION|RTGS TRANSACTION/i.test(`${placeUpper} ${tx._rawPlace || ''}`)) {
        tx.kind = 'transfer';
        tx.category = 'TRANSFER';
        tx.kindReason = 'Bank / IMPS / NEFT transfer';
        continue;
      }
      if (ownerTokens.length > 0 && ownerTokens.some(tok => placeUpper.includes(tok))) {
        tx.kind = 'transfer';
        tx.category = 'TRANSFER';
        tx.kindReason = 'Self-transfer';
        continue;
      }

      // 1i. Default debit handling + semi-smart categorization + Unsure/Review flagging
      if (!tx.walletId) {
        tx.kind = 'expense';
        tx.category = normalizeCategory(tx.axioCategory);
        const isLikelyUpi = !/credit/i.test(tx.account) && (
          /upi|@/i.test(`${tx.place} ${tx.note} ${tx.account}`) ||
          !/debit card/i.test(tx.account)
        );
        const hayAll = `${placeUpper} ${(tx.note || '').toUpperCase()}`;

        // Exact ₹2,000 multiple via Amazon / GPay -> likely FASTag recharge (flagged for quick confirm)
        if (tx.category === 'UNCATEGORIZED' && tx.amount > 0 && tx.amount % 2000 === 0 && tx.amount <= 6000 &&
            /(AMAZON|GPAY|GOOGLE PAY|FASTAG)/i.test(hayAll)) {
          tx.category = 'FUEL & CAR';
          tx.needsReview = true;
          tx.kindReason = 'Guessed: ₹2k FASTag chunk (tap to confirm)';
          tx.flags.push('Unsure — confirm');
        } else if (tx.category === 'UNCATEGORIZED') {
          // Semi-smart keyword heuristics (marked needsReview so user can confirm/remember in 1 tap!)
          let guessed = null;
          if (/(MEDICAL|MEDS|DR |DOCTOR|CLINIC|LAB|SCAN|DENTAL|OPTICAL|HEALTH)/i.test(hayAll)) guessed = 'HEALTH';
          else if (/(PETROL|DIESEL|PUMP|FUEL|HPCL|BPCL|IOCL|SHELL|AUTO CARE|SERVICE CENTER|CAR WASH|CAR SERVICE|TYRE|TIRE|PARKING|FASTAG|TOLL|MECHANIC)/i.test(hayAll)) guessed = 'FUEL & CAR';
          else if (/(CAFE|TEA|CHAI|BAKERY|SWEETS|JUICE|SNACK|HOTEL|MESS|TIFFIN|DHABA|RESTRO|FOOD|KITCHEN|BISTRO|CAKE|ICE CREAM)/i.test(hayAll)) guessed = 'RESTAURANTS & DINING';
          else if (/(MART|PROVISION|STORE|DAIRY|MILK|VEG|FRUIT|MEAT|FISH|CHICKEN|EGG|GROCER|BAZAAR|ORGANIC)/i.test(hayAll)) guessed = 'GROCERIES';
          else if (/(SALON|BARBER|SPA|GROOM|BEAUTY|PARLOUR|COSMETIC)/i.test(hayAll)) guessed = 'PERSONAL CARE';
          else if (/(METRO|AUTO|CAB|TAXI|TRAVEL|TOURS)/i.test(hayAll)) guessed = 'CAB / AUTO / COMMUTE';
          else if (/(INTERNET|FIBER|WIFI|MOBILE|RECHARGE|DTH|WATER|GAS|POWER|ELECTRIC|BROADBAND)/i.test(hayAll)) guessed = 'BILLS & UTILITIES';
          else if (/(BOOK|STATIONERY|PRINT|XEROX|COURSE|ACADEMY|SCHOOL|COLLEGE)/i.test(hayAll)) guessed = 'EDUCATION';
          else if (/(GIFT|FLOWER|BOUQUET|FLORIST)/i.test(hayAll)) guessed = 'GIFTS';
          else if (/(MOVIE|CINEMA|THEATRE|TICKET|GAME|PLAY|BOWL|CLUB|LOUNGE)/i.test(hayAll)) guessed = 'ENTERTAINMENT';
          else if (tx.amount > 0 && tx.amount < 200 && isLikelyUpi) guessed = 'CAB / AUTO / COMMUTE';

          if (guessed) {
            tx.category = guessed;
            tx.needsReview = true;
            tx.kindReason = (tx.amount < 200 && isLikelyUpi && guessed === 'CAB / AUTO / COMMUTE')
              ? 'Auto-guess: Unspecified UPI < ₹200 (Cab/Auto)'
              : `Smart guess: ${guessed} (tap to confirm)`;
            tx.flags.push('Unsure — confirm');
          } else {
            tx.needsReview = true;
            tx.kindReason = tx.source === 'axio' ? 'From Axio (needs category)' : `${tx.bank} email (needs category)`;
            tx.flags.push('Unsure — confirm');
          }
        } else {
          tx.kindReason = tx.source === 'axio' ? 'From Axio' : `${tx.bank} email`;
        }
      } else if (tx.category === 'UNCATEGORIZED') {
        const w = walletMap[tx.walletId];
        tx.category = w?.defaultCategory || 'UNCATEGORIZED';
      }
    }

    // Pass 2: O(N) Amount-indexed pair matching for CC Bill Payments & Self-Transfers
    const crByPaise = new Map();
    for (const b of list) {
      if (b.drcr !== 'CR') continue;
      const key = Math.round(b.amount * 100);
      if (!crByPaise.has(key)) crByPaise.set(key, []);
      crByPaise.get(key).push(b);
    }
    for (const a of list) {
      if (a.drcr !== 'DR' || a.manualOverride) continue;
      const candidates = crByPaise.get(Math.round(a.amount * 100));
      if (!candidates) continue;
      for (const b of candidates) {
        if (Math.abs(a._dayNum - b._dayNum) > 2) continue;
        if (b.kind === 'cc_bill' || /credit/i.test(b.account)) {
          if (a.kind !== 'cc_bill') {
            a.kind = 'cc_bill';
            a.category = 'CC BILL PAYMENT';
            a.kindReason = `Matched CC bill credit on ${b.account}`;
            a.flags.push('Auto-fixed CC bill');
          }
          break;
        }
        if (a.bank !== b.bank && a.amount >= 1000 && (a.kind === 'expense' || a.kind === 'transfer')) {
          if (/NET BANKING|UPI|TRANSFER/i.test(a.place) || b.kind === 'transfer') {
            a.kind = 'transfer';
            a.category = 'TRANSFER';
            a.kindReason = `Matched transfer to ${b.account}`;
            a.flags.push('Paired self-transfer');
          }
        }
      }
    }

    // Pass 3: O(N) Amount-bucketed Duplicate Detection, Swiggy Priority Override & GyFTR Voucher Matching
    const extractAcctDigits = (a) => (String(a || '').match(/(\d{3,5})\s*$/) || [])[1] || '';
    const sameAcctTail = (a1, a2) => {
      const d1 = extractAcctDigits(a1);
      const d2 = extractAcctDigits(a2);
      return !!(d1 && d2 && (d1 === d2 || d1.endsWith(d2) || d2.endsWith(d1)));
    };
    const sourceOrder = (t) => (t.source === 'axio' ? 0 : (t.isSwiggyReceipt || t.isOrderReceipt || t.isShoppingReceipt || t.isGyftrVoucher || t.walletId === 'amazon_pay') ? 2 : 1);
    const ordered = [...list].sort((a, b) => sourceOrder(a) - sourceOrder(b));
    const seenByRupee = new Map(); // bucket by rounded integer rupee for O(1) lookup (supports ±₹1.50 Swiggy rounding)
    for (const tx of ordered) {
      const rKey = Math.round(tx.amount);
      const buckets = tx.isShoppingReceipt
        ? [rKey - 2, rKey - 1, rKey, rKey + 1, rKey + 2]
        : (tx.isSwiggyReceipt || tx.isOrderReceipt || tx._wasGenericAlert)
          ? [rKey - 1, rKey, rKey + 1]
          : [rKey];
      let dupMatch = null;

      outer:
      for (const bk of buckets) {
        const prevList = seenByRupee.get(bk);
        if (!prevList) continue;
        for (const prev of prevList) {
          if (prev.duplicateOf) continue;
          if (prev.drcr !== tx.drcr) continue;
          const dDiff = Math.abs(prev._dayNum - tx._dayNum);

          // 3a. GyFTR Voucher Enrichment: match voucher email against GYFTR / SMARTBUY CC debit (routes to Amazon Pay vs Swiggy Money!)
          if (tx.isGyftrVoucher && dDiff <= 1 && Math.abs(prev.amount - tx.amount) <= 1.01 &&
              (/GYFTR|SMARTBUY|WOOHOO/i.test(prev.place) || (dDiff === 0 && prev._wasGenericAlert)) && !prev._gyftrMatched) {
            dupMatch = prev;
            tx.duplicateOf = prev.id;
            prev._gyftrMatched = true;
            if (!prev.sources.includes('gmail')) prev.sources.push('gmail');
            if (!prev.manualOverride) {
              prev.place = `GYFTR — ${tx.gyftrBrand}`;
              prev.merchantKey = prev.place;
              if (tx.gyftrWalletId) {
                prev.kind = 'wallet_topup';
                prev.walletId = tx.gyftrWalletId;
                prev.category = 'WALLET TOP-UP';
                prev.kindReason = `GyFTR voucher -> ${tx.gyftrBrand}`;
              } else {
                prev.kindReason = `GyFTR voucher (${tx.gyftrBrand})`;
              }
            }
            const vBadge = `Voucher: ${tx.gyftrBrand}`;
            if (!prev.flags.includes(vBadge)) prev.flags.push(vBadge);
            break outer;
          }

          // 3b. Swiggy Priority Override: Swiggy data overrides category, merchant, items AND Swiggy Money wallet attribution!
          if (tx.isSwiggyReceipt && dDiff <= 1 && Math.abs(prev.amount - tx.amount) <= 1.5 &&
              (/SWIGGY|INSTAMART|BUNDL/i.test(prev.place) || prev.walletId === 'swiggy_money' || (dDiff === 0 && prev._wasGenericAlert))) {
            dupMatch = prev;
            tx.duplicateOf = prev.id;
            if (!prev.sources.includes('gmail')) prev.sources.push('gmail');
            if (!prev.manualOverride) {
              if (prev.category !== 'COMMON FOOD') {
                prev.category = tx.swiggyType === 'instamart' ? 'GROCERIES' : 'ONLINE FOOD';
              }
              prev.needsReview = false;
              if (tx.swiggyPaidViaWallet) {
                prev.kind = 'wallet_spend';
                prev.walletId = 'swiggy_money';
                prev.account = 'Swiggy Money';
                prev.bank = 'Swiggy Money';
              }
            }
            if (tx.swiggyType === 'instamart') {
              prev.place = 'SWIGGY INSTAMART';
              prev.merchantKey = 'SWIGGY INSTAMART';
            } else if (tx.swiggyRestaurant) {
              prev.place = `SWIGGY — ${tx.swiggyRestaurant.toUpperCase()}`;
              prev.merchantKey = prev.place;
            }
            if (tx.swiggyItems) prev.swiggyItems = tx.swiggyItems;
            const detailLine = tx.swiggyItems ? `Items: ${tx.swiggyItems}` : (tx.swiggyRestaurant ? `Restaurant: ${tx.swiggyRestaurant}` : 'Verified via Swiggy receipt');
            prev.kindReason = detailLine;
            prev.note = detailLine;
            const badge = tx.swiggyType === 'instamart' ? 'Receipt: Instamart' : 'Receipt: Food';
            if (!prev.flags.includes(badge)) prev.flags.push(badge);
            break outer;
          }

          // 3c. Grocery & Food Order Receipt Enrichment (BigBasket, Blinkit, Zepto, Zomato)
          if (tx.isOrderReceipt && dDiff <= 1 && Math.abs(prev.amount - tx.amount) <= 2 &&
              (new RegExp(tx.orderApp === 'BIGBASKET' ? 'BIGBASKET|BB NOW|INNOVATIVE RETAIL' : tx.orderApp, 'i').test(prev.place || '') ||
               (dDiff === 0 && prev._wasGenericAlert))) {
            dupMatch = prev;
            tx.duplicateOf = prev.id;
            if (!prev.sources.includes('gmail')) prev.sources.push('gmail');
            if (!prev.manualOverride && tx.orderCategory && prev.category !== 'COMMON FOOD') {
              prev.category = tx.orderCategory;
              prev.needsReview = false;
            }
            if (tx.orderApp === 'ZOMATO' && tx.orderRestaurant) {
              prev.place = `ZOMATO — ${tx.orderRestaurant.toUpperCase()}`;
              prev.merchantKey = prev.place;
            } else if (prev._wasGenericAlert) {
              prev.place = tx.place;
              prev.merchantKey = tx.merchantKey;
            }
            if (tx.swiggyItems) {
              prev.swiggyItems = tx.swiggyItems;
              prev.note = `Items: ${tx.swiggyItems}`;
              prev.kindReason = `Items: ${tx.swiggyItems}`;
            }
            const badge = `Receipt: ${tx.orderAppLabel || tx.orderApp}`;
            if (!prev.flags.includes(badge)) prev.flags.push(badge);
            break outer;
          }

          // 3c2. Online Shopping Order Receipt Enrichment (Amazon.in, Meesho, Flipkart, Myntra, Nykaa)
          if (tx.isShoppingReceipt && !prev.isShoppingReceipt && dDiff <= 3 && Math.abs(prev.amount - tx.amount) <= 2.5) {
            const storeRe = tx.shoppingApp === 'AMAZON'
              ? /AMAZON|ASSPL/i
              : tx.shoppingApp === 'MEESHO'
                ? /MEESHO|FASHNEAR/i
                : new RegExp(tx.shoppingApp, 'i');
            const storeMatches = storeRe.test(prev.place || '') ||
              (tx.shoppingApp === 'AMAZON' && prev.walletId === 'amazon_pay') ||
              (dDiff === 0 && prev._wasGenericAlert);
            if (storeMatches && !prev._shopMatched) {
              dupMatch = prev;
              tx.duplicateOf = prev.id;
              prev._shopMatched = true;
              if (!prev.sources.includes('gmail')) prev.sources.push('gmail');
              if (prev._wasGenericAlert) {
                prev.place = tx.place;
                prev.merchantKey = tx.merchantKey;
              }
              if (!prev.manualOverride && (prev.category === 'UNCATEGORIZED' || prev.kindReason === 'Rule: HSBC + Amazon (Utilities)')) {
                prev.category = 'SHOPPING';
                prev.needsReview = false;
              }
              if (tx.swiggyItems) {
                prev.swiggyItems = tx.swiggyItems;
                prev.note = `Items: ${tx.swiggyItems}`;
                prev.kindReason = `Items: ${tx.swiggyItems}`;
              }
              const badge = `Receipt: ${tx.shoppingAppLabel || tx.shoppingApp}`;
              if (!prev.flags.includes(badge)) prev.flags.push(badge);
              break outer;
            }
          }

          const hasGenericSide = tx._wasGenericAlert || prev._wasGenericAlert;
          const amtTol = hasGenericSide ? 0.51 : 0.01;
          if (Math.abs(prev.amount - tx.amount) > amtTol) continue;

          // 3d. Cross-source duplicate (Axio + Gmail — also merges generic bank alert emails matching same card/account tail!)
          const sameBankOrMerch = prev.bank === tx.bank || prev.merchantKey === tx.merchantKey || sameAcctTail(prev.account, tx.account);
          const exactSameDayAmt = dDiff === 0 && (prev.walletId === 'amazon_pay' || tx.walletId === 'amazon_pay' || sameBankOrMerch);
          if (prev.source !== tx.source && ((dDiff <= 1 && sameBankOrMerch) || exactSameDayAmt)) {
            dupMatch = prev;
            tx.duplicateOf = prev.id;
            tx.flags.push('Merged duplicate (Axio + Gmail)');
            if (!prev.sources.includes(tx.source)) prev.sources.push(tx.source);
            if (tx.source === 'axio' && normalizeCategory(tx.axioCategory) === 'COMMON FOOD' && !prev.manualOverride) {
              prev.axioCategory = tx.axioCategory;
              prev.category = 'COMMON FOOD';
              prev.needsReview = false;
            }
            if (tx.source === 'gmail' && tx.place && !tx._wasGenericAlert && prev.place.includes('@') && !tx.place.includes('@')) {
              prev.note = prev.note ? `${prev.note} • ${tx.place}` : tx.place;
            }
            break outer;
          }

          // 3d2. Bank/Credit Card debit + Amazon Pay confirmation email (e.g. ICICI card used on Amazon for FASTag / bills / orders)
          if (tx.walletId === 'amazon_pay' && !prev.walletId && prev.bank !== 'Amazon Pay' && dDiff <= 1 &&
              (/(AMAZON|FASTAG|ASSPL|AMZN)/i.test(prev.place || '') || prev._wasGenericAlert || /FASTAG/i.test(tx.place || ''))) {
            dupMatch = prev;
            tx.duplicateOf = prev.id;
            if (/FASTAG/i.test(`${tx.place || ''} ${tx.note || ''}`)) {
              if (!prev.manualOverride) {
                prev.place = 'AMAZON PAY FASTAG';
                prev.merchantKey = 'AMAZON PAY FASTAG';
                prev.category = 'FUEL & CAR';
                prev.needsReview = false;
                prev.kindReason = 'FASTag via Amazon Pay (merged with card charge)';
              }
            } else if (prev._wasGenericAlert && tx.place) {
              prev.place = tx.place;
              prev.merchantKey = tx.merchantKey;
              prev._wasGenericAlert = false;
            }
            if (!prev.flags.includes('Merged Amazon Pay receipt')) prev.flags.push('Merged Amazon Pay receipt');
            break outer;
          }

          // 3c. Same-source duplicate (duplicate bank alert emails or duplicate SMS within 15 min on same card/account)
          const toMins = (tm) => {
            const p = String(tm || '').split(':');
            return p.length >= 2 ? (parseInt(p[0], 10) || 0) * 60 + (parseInt(p[1], 10) || 0) : -1;
          };
          const m1 = toMins(prev.time);
          const m2 = toMins(tx.time);
          const minDiff = (m1 >= 0 && m2 >= 0) ? Math.abs(m1 - m2) : 999;
          const sameCardOrAcct = prev.account === tx.account || sameAcctTail(prev.account, tx.account);
          const sameMerchOrGeneric = prev.merchantKey === tx.merchantKey || prev._wasGenericAlert || tx._wasGenericAlert || (prev.note && tx.note && prev.note === tx.note);
          const isSameSourceDup = prev.source === tx.source && prev.date === tx.date && !tx.manualOverride && (
            (sameCardOrAcct && minDiff <= 15 && (minDiff <= 2 || sameMerchOrGeneric)) ||
            (prev.bank === tx.bank && prev.time === tx.time && sameMerchOrGeneric)
          );
          if (isSameSourceDup) {
            dupMatch = prev;
            tx.duplicateOf = prev.id;
            // Preserve richer merchant name / account label / category if the duplicate had better metadata
            if (prev._wasGenericAlert && !tx._wasGenericAlert && tx.place) {
              prev.place = tx.place;
              prev.merchantKey = tx.merchantKey;
              prev._wasGenericAlert = false;
            }
            if (!/\bcredit\b/i.test(prev.account || '') && /\bcredit\b/i.test(tx.account || '')) {
              prev.account = tx.account;
            }
            if (tx.axioCategory && (!prev.axioCategory || /^(SHOPPING|UNKNOWN)$/i.test(prev.axioCategory)) && !/^(SHOPPING|UNKNOWN)$/i.test(tx.axioCategory)) {
              prev.axioCategory = tx.axioCategory;
            }
            if (!prev.flags.includes('Deduped duplicate alert')) prev.flags.push('Deduped duplicate alert');
            break outer;
          }
        }
      }
      if (!dupMatch) {
        if (!seenByRupee.has(rKey)) seenByRupee.set(rKey, []);
        seenByRupee.get(rKey).push(tx);
      }
    }

    // Pass 3.5: Heal legacy truncated 3-digit Swiggy & bank-email entries, silence orphan GyFTR emails, and pair GyFTR top-ups to exact wallets!
    const activeSwiggyReal = list.filter(t => !t.duplicateOf && t.amount >= 1000 && (/SWIGGY/i.test(t.place) || t.walletId === 'swiggy_money'));
    const activeBigByDate = new Map();
    for (const t of list) {
      if (t.duplicateOf || t.amount < 1000) continue;
      const k = `${t.date}|${t.drcr}`;
      if (!activeBigByDate.has(k)) activeBigByDate.set(k, []);
      activeBigByDate.get(k).push(t);
    }
    for (const tx of list) {
      if (tx.duplicateOf) continue;
      // A) Orphan GyFTR voucher delivery emails never represent a separate bank debit (also eliminates legacy ₹50,000 T&C matches!)
      if (tx.isGyftrVoucher || tx.account === 'GyFTR Voucher Email') {
        tx.kind = 'verification';
        tx.walletId = null;
        tx.kindReason = 'Voucher email metadata (not a separate charge)';
        continue;
      }
      // A2) Unmatched Online Shopping order confirmation emails: check split-shipment sum first, then silence so they never double-count!
      if (tx.isShoppingReceipt) {
        const storeRe = tx.shoppingApp === 'AMAZON' ? /AMAZON|ASSPL/i : tx.shoppingApp === 'MEESHO' ? /MEESHO|FASHNEAR/i : new RegExp(tx.shoppingApp, 'i');
        const parts = list.filter(p => !p.duplicateOf && !p.isShoppingReceipt && p.drcr === 'DR' && !p._shopMatched &&
          Math.abs(p._dayNum - tx._dayNum) <= 3 && (storeRe.test(p.place || '') || (tx.shoppingApp === 'AMAZON' && p.walletId === 'amazon_pay')));
        if (parts.length >= 2 && parts.length <= 5) {
          const sumParts = parts.reduce((s, p) => s + p.amount, 0);
          if (Math.abs(sumParts - tx.amount) <= 3) {
            for (const p of parts) {
              p._shopMatched = true;
              if (tx.swiggyItems) {
                p.swiggyItems = tx.swiggyItems;
                p.note = `Items (split order): ${tx.swiggyItems}`;
                p.kindReason = `Items (split order): ${tx.swiggyItems}`;
              }
              const badge = `Receipt: ${tx.shoppingAppLabel || tx.shoppingApp}`;
              if (!p.flags.includes(badge)) p.flags.push(badge);
            }
            tx.duplicateOf = parts[0].id;
            continue;
          }
        }
        tx.kind = 'verification';
        tx.walletId = null;
        tx.kindReason = 'Order confirmation metadata (matched to card/Amazon Pay charge)';
        continue;
      }
      // B0) Heal legacy pre-v70 3-digit truncated bank email entries (e.g. DCB 1500 -> 150, 12345 -> 123)
      if (tx.source === 'gmail' && !tx.isSwiggyReceipt && !tx.manualOverride &&
          tx.amount >= 100 && tx.amount <= 999 && Math.floor(tx.amount) === tx.amount) {
        const prefix = String(Math.floor(tx.amount));
        const bigCands = activeBigByDate.get(`${tx.date}|${tx.drcr}`) || [];
        const fullMatch = bigCands.find(c =>
          c.id !== tx.id && !c.duplicateOf &&
          String(Math.floor(c.amount)).startsWith(prefix) &&
          (c.bank === tx.bank || sameAcctTail(c.account, tx.account)) &&
          (c.time === tx.time || (tx.note && c.note && tx.note === c.note) || (tx.merchantKey && c.merchantKey === tx.merchantKey))
        );
        if (fullMatch) {
          tx.duplicateOf = fullMatch.id;
          tx.flags.push('Replaced by full amount (pre-v70 fix)');
          continue;
        }
      }
      // B) Heal legacy 3-digit truncated Swiggy receipts (e.g. 1279 -> 127, 1807 -> 180, 1260 -> 126)
      if (tx.isSwiggyReceipt && tx.amount >= 100 && tx.amount <= 999) {
        const parent = activeSwiggyReal.find(r => r.id !== tx.id && Math.abs(r._dayNum - tx._dayNum) <= 1 && Math.floor(r.amount / 10) === tx.amount);
        if (parent) {
          tx.duplicateOf = parent.id;
          continue;
        }
      }
      // C) Legacy card/AmazonPay-paid Swiggy receipts (swiggyPaidViaWallet === false) must not drain Swiggy Money
      if (tx.isSwiggyReceipt && tx.swiggyPaidViaWallet === false && tx.walletId === 'swiggy_money' && !tx.manualOverride) {
        if (/amazon\s*pay/i.test(tx.account || '')) {
          tx.walletId = 'amazon_pay';
          tx.kind = 'wallet_spend';
          tx.bank = 'Amazon Pay';
        } else if (tx.swiggyType === 'food' || tx.tags === '#SwiggyExport') {
          tx.walletId = null;
          tx.kind = 'expense';
          tx.bank = 'Swiggy';
        }
      }
      // C2) Unmatched BigBasket order receipt email (no bank/card debit matched it) -> paid via BigBasket Wallet!
      if (tx.isOrderReceipt && tx.orderApp === 'BIGBASKET' && !tx.walletId && !tx.manualOverride) {
        tx.walletId = 'bigbasket_wallet';
        tx.kind = 'wallet_spend';
        tx.account = 'BigBasket Wallet';
        tx.bank = 'BigBasket Wallet';
      }
    }

    // D) Deterministic GyFTR -> Wallet attribution when no GyFTR email matched yet
    const walletMirrors = list.filter(t => !t.duplicateOf && t.kind === 'wallet_credit_mirror' && t.walletId);
    const usedMirrors = new Set();
    const swiggySpends = list.filter(t => !t.duplicateOf && t.kind === 'wallet_spend' && t.walletId === 'swiggy_money');
    const toMins = (hhmm) => {
      const [h, m] = String(hhmm || '00:00').split(':').map(Number);
      return (h || 0) * 60 + (m || 0);
    };

    for (const tx of list) {
      if (tx.duplicateOf || tx.manualOverride) continue;
      if (tx.kind === 'wallet_topup' && tx.walletId === 'other_vouchers') {
        // 1. Exact same-day wallet CR mirror (e.g. +₹2,000 CR on Swiggy Money)
        const mirror = walletMirrors.find(m => !usedMirrors.has(m.id) && Math.abs(m._dayNum - tx._dayNum) === 0 && Math.abs(m.amount - tx.amount) <= 1);
        if (mirror) {
          usedMirrors.add(mirror.id);
          tx.walletId = mirror.walletId;
          const wName = (walletMap[mirror.walletId]?.name || mirror.walletId).toUpperCase();
          tx.place = `GYFTR — ${wName}`;
          tx.merchantKey = tx.place;
          tx.kindReason = `Paired with ${walletMap[mirror.walletId]?.name || 'wallet'} load`;
          continue;
        }
        // 2. Axio GROCERIES tag on GyFTR -> BigBasket Wallet
        if ((tx.axioCategory || '').toUpperCase() === 'GROCERIES') {
          tx.walletId = 'bigbasket_wallet';
          tx.place = 'GYFTR — BIGBASKET';
          tx.merchantKey = tx.place;
          tx.kindReason = 'GyFTR (Groceries) -> BigBasket Wallet';
          continue;
        }
        // 3. Followed within 45 minutes on the same day by a Swiggy Money spend
        const txM = toMins(tx.time);
        const nearSwiggy = swiggySpends.find(s => s.date === tx.date && (toMins(s.time) - txM) >= 0 && (toMins(s.time) - txM) <= 45);
        if (nearSwiggy) {
          tx.walletId = 'swiggy_money';
          tx.place = 'GYFTR — SWIGGY MONEY';
          tx.merchantKey = tx.place;
          tx.kindReason = 'Paired with immediate Swiggy Money spend';
          continue;
        }
        // 4. Followed within 2 hours on the same day by a Hotel/MMT balance payment (e.g. MMT GyFTR voucher + balance on card!)
        const nearHotel = list.find(h => !h.duplicateOf && h.id !== tx.id && h.date === tx.date &&
          h.category === 'HOTELS & STAYS' && (toMins(h.time) - txM) >= 0 && (toMins(h.time) - txM) <= 120);
        if (nearHotel) {
          tx.kind = 'expense';
          tx.walletId = null;
          tx.category = 'HOTELS & STAYS';
          tx.place = `GYFTR — ${nearHotel.merchantKey || 'HOTELS'}`;
          tx.merchantKey = tx.place;
          tx.kindReason = `One-time hotel voucher (paired with ${nearHotel.place})`;
          continue;
        }
      }
    }

    // E) Chronological Swiggy Money Overdraft & Post-Axio Instamart Receipt Guard
    //    noreply@instamart.in delivery emails never state payment method! Inside the Axio SMS range (date < maxAxioDate),
    //    any Instamart receipt with no card/bank/UPI debit in Axio AND sufficient running wallet balance came from Swiggy Money.
    //    On/after maxAxioDate (or whenever tx.amount > runningSwiggyBal), unconfirmed Instamart receipts must NEVER drain Swiggy Money!
    const swiggyChrono = list
      .filter(t => !t.duplicateOf && t.walletId === 'swiggy_money' && (t.kind === 'wallet_topup' || t.kind === 'wallet_spend') && (t.date || '') >= '2026-12-01')
      .sort((a, b) => (a.timestamp || a.date || '').localeCompare(b.timestamp || b.date || '') || (a.kind === 'wallet_topup' ? -1 : 1));
    let runningSwiggyBal = 0;
    for (const tx of swiggyChrono) {
      if (tx.kind === 'wallet_topup') {
        runningSwiggyBal += tx.amount;
      } else if (tx.kind === 'wallet_spend') {
        const isUnconfirmedInstamartEmail =
          tx.isSwiggyReceipt && tx.swiggyType === 'instamart' && !tx.swiggyPaidViaWallet && tx.source === 'gmail' && !tx.manualOverride;
        const beyondAxioCoverage = !maxAxioDate || tx.date >= maxAxioDate;
        if (isUnconfirmedInstamartEmail && (beyondAxioCoverage || tx.amount > runningSwiggyBal + 0.5)) {
          tx.walletId = null;
          tx.kind = 'expense';
          tx.account = 'Swiggy Instamart';
          tx.bank = 'Swiggy';
        } else {
          runningSwiggyBal = Math.max(0, runningSwiggyBal - tx.amount);
        }
      }
    }

    // Pass 4: Determine whether each tx counts toward real spend
    for (const tx of list) {
      if (tx.duplicateOf) {
        tx.countsAsSpend = false;
        continue;
      }
      if (tx.kind === 'expense') {
        tx.countsAsSpend = true;
      } else if (tx.kind === 'wallet_spend') {
        const w = walletMap[tx.walletId];
        tx.countsAsSpend = !w || w.mode === 'on_spend';
      } else if (tx.kind === 'wallet_topup') {
        const w = walletMap[tx.walletId];
        tx.countsAsSpend = w && w.mode === 'on_purchase';
      } else {
        tx.countsAsSpend = false;
      }
    }

    return list;
  }

  function daysBetween(d1, d2) {
    const t1 = new Date(d1 + 'T00:00:00').getTime();
    const t2 = new Date(d2 + 'T00:00:00').getTime();
    return Math.round((t2 - t1) / 86400000);
  }

  // =========================================================================
  // Analytics, Wallet Ledger & Actionable Recommendations
  // =========================================================================
  function computeAnalytics(transactions, wallets = DEFAULT_WALLETS, allTransactions = null) {
    const active = transactions.filter(t => !t.duplicateOf);
    const allActive = allTransactions ? allTransactions.filter(t => !t.duplicateOf) : active;
    const spends = active.filter(t => t.countsAsSpend);
    const totalSpend = spends.reduce((s, t) => s + t.amount, 0);
    const reimbursements = active.filter(t => t.kind === 'reimbursement');
    const totalReimbursements = reimbursements.reduce((s, t) => s + t.amount, 0);
    const netPersonalSpend = Math.max(totalSpend - totalReimbursements, 0);
    const totalIncome = active.filter(t => t.kind === 'income').reduce((s, t) => s + t.amount, 0);
    const totalExcludedCC = active.filter(t => t.kind === 'cc_bill' && t.drcr === 'DR').reduce((s, t) => s + t.amount, 0);
    const totalExcludedTransfers = active.filter(t => t.kind === 'transfer' && t.drcr === 'DR').reduce((s, t) => s + t.amount, 0);
    const totalRefunds = active.filter(t => t.kind === 'refund').reduce((s, t) => s + t.amount, 0);
    const sub500Spends = spends.filter(t => t.amount < 500);
    const sub500Total = sub500Spends.reduce((s, t) => s + t.amount, 0);

    // Family & Splitwise Per-Person Ledger
    const familyMap = {};
    for (const t of active) {
      if (t.category !== 'FAMILY & SPLITWISE' && t.kind !== 'reimbursement' && !t.familyMember) continue;
      const person = t.familyMember || t.merchantKey || 'Other Family';
      if (!familyMap[person]) familyMap[person] = { person, sent: 0, received: 0, sentCount: 0, recvCount: 0 };
      if (t.drcr === 'DR') {
        familyMap[person].sent += t.amount;
        familyMap[person].sentCount += 1;
      } else {
        familyMap[person].received += t.amount;
        familyMap[person].recvCount += 1;
      }
    }
    const familyLedger = Object.values(familyMap)
      .map(f => ({ ...f, net: f.sent - f.received }))
      .sort((a, b) => (b.sent + b.received) - (a.sent + a.received));

    // Axio raw spend comparison (what Axio thought you spent!)
    const axioRawSpend = active
      .filter(t => t.source === 'axio' && t.axioExpense === 'Yes' && t.drcr === 'DR')
      .reduce((s, t) => s + t.amount, 0);

    // By Category
    const byCategoryMap = {};
    for (const t of spends) {
      const cat = t.category || 'UNCATEGORIZED';
      byCategoryMap[cat] = (byCategoryMap[cat] || 0) + t.amount;
    }
    const byCategory = Object.entries(byCategoryMap)
      .map(([category, amount]) => ({ category, amount, pct: totalSpend ? (amount / totalSpend) * 100 : 0 }))
      .sort((a, b) => b.amount - a.amount);

    // By Bank / Account
    const byBankMap = {};
    for (const t of spends) {
      const b = t.bank || 'Other';
      byBankMap[b] = (byBankMap[b] || 0) + t.amount;
    }
    const byBank = Object.entries(byBankMap)
      .map(([bank, amount]) => ({ bank, amount, pct: totalSpend ? (amount / totalSpend) * 100 : 0 }))
      .sort((a, b) => b.amount - a.amount);

    // By Month
    const byMonthMap = {};
    for (const t of spends) {
      const m = t.date.slice(0, 7);
      byMonthMap[m] = (byMonthMap[m] || 0) + t.amount;
    }
    const byMonth = Object.entries(byMonthMap)
      .map(([month, amount]) => ({ month, amount }))
      .sort((a, b) => a.month.localeCompare(b.month));

    // All Merchants (with avg ticket, banks used, last date)
    const byMerchantMap = {};
    for (const t of spends) {
      const key = t.merchantKey || t.place;
      if (!byMerchantMap[key]) {
        byMerchantMap[key] = { merchant: key, amount: 0, count: 0, category: t.category, banks: new Set(), lastDate: t.date };
      }
      byMerchantMap[key].amount += t.amount;
      byMerchantMap[key].count += 1;
      byMerchantMap[key].banks.add(t.bank);
      if (t.date > byMerchantMap[key].lastDate) byMerchantMap[key].lastDate = t.date;
    }
    const allMerchants = Object.values(byMerchantMap)
      .map(m => ({
        ...m,
        banks: [...m.banks],
        avg: m.count ? m.amount / m.count : 0,
        pct: totalSpend ? (m.amount / totalSpend) * 100 : 0
      }))
      .sort((a, b) => b.amount - a.amount);
    const topMerchants = allMerchants.slice(0, 8);
    const mostFrequentMerchant = [...allMerchants].sort((a, b) => b.count - a.count || b.amount - a.amount)[0] || null;
    const biggestTx = [...spends].sort((a, b) => b.amount - a.amount)[0] || null;

    // Daily Spend Timeline
    const byDayMap = {};
    for (const t of spends) {
      byDayMap[t.date] = (byDayMap[t.date] || 0) + t.amount;
    }
    const byDay = Object.entries(byDayMap)
      .map(([date, amount]) => ({ date, amount }))
      .sort((a, b) => a.date.localeCompare(b.date));

    // Category -> Merchant & Bank Drilldown
    const categoryDetails = {};
    for (const t of spends) {
      const cat = t.category || 'UNCATEGORIZED';
      if (!categoryDetails[cat]) categoryDetails[cat] = { total: 0, count: 0, merchants: {}, banks: {} };
      categoryDetails[cat].total += t.amount;
      categoryDetails[cat].count += 1;
      const mk = t.merchantKey || t.place;
      if (!categoryDetails[cat].merchants[mk]) categoryDetails[cat].merchants[mk] = { merchant: mk, amount: 0, count: 0 };
      categoryDetails[cat].merchants[mk].amount += t.amount;
      categoryDetails[cat].merchants[mk].count += 1;
      categoryDetails[cat].banks[t.bank] = (categoryDetails[cat].banks[t.bank] || 0) + t.amount;
    }

    // Bank -> Top Categories (where each card/bank is used most)
    const bankCategoryMap = {};
    for (const t of spends) {
      const b = t.bank || 'Other';
      if (!bankCategoryMap[b]) bankCategoryMap[b] = {};
      bankCategoryMap[b][t.category] = (bankCategoryMap[b][t.category] || 0) + t.amount;
    }
    const bankTopCategories = Object.entries(bankCategoryMap).map(([bank, cats]) => {
      const total = Object.values(cats).reduce((s, v) => s + v, 0);
      const topCats = Object.entries(cats)
        .map(([category, amount]) => ({ category, amount, pct: total ? (amount / total) * 100 : 0 }))
        .sort((a, b) => b.amount - a.amount)
        .slice(0, 3);
      return { bank, total, topCats };
    }).sort((a, b) => b.total - a.total);

    // Wallet Ledger (Loaded & Spent reflect selected period; liveBalance is ALWAYS current point-in-time balance, immune to period filter!)
    const walletLedger = wallets.map(w => {
      const topups = active.filter(t => t.kind === 'wallet_topup' && t.walletId === w.id);
      const spendsFromWallet = active.filter(t => t.kind === 'wallet_spend' && t.walletId === w.id);
      const loaded = topups.reduce((s, t) => s + t.amount, 0);
      const spent = spendsFromWallet.reduce((s, t) => s + t.amount, 0);
      const catBreakdown = {};
      for (const sTx of spendsFromWallet) {
        catBreakdown[sTx.category] = (catBreakdown[sTx.category] || 0) + sTx.amount;
      }

      // Compute period-invariant current live balance across allActive
      const allWalletTx = allActive.filter(t => t.walletId === w.id && (t.kind === 'wallet_topup' || t.kind === 'wallet_spend'));
      let liveBalance;
      let isAnchored = false;
      let postAnchorLoaded = 0;
      let postAnchorSpent = 0;
      if (w.anchorBalance !== undefined && w.anchorBalance !== null && Number.isFinite(Number(w.anchorBalance))) {
        isAnchored = true;
        const anchorSet = new Set(Array.isArray(w.anchorTxIds) ? w.anchorTxIds : []);
        const anchorTs = w.anchorTimestamp || '';
        const anchorDate = w.anchorDate || '';
        for (const t of allWalletTx) {
          if (anchorSet.has(t.id)) continue;
          if (anchorTs && (t.timestamp || '') <= anchorTs) continue;
          if (!anchorTs && anchorDate && (t.date || '') < anchorDate) continue;
          if (t.kind === 'wallet_topup') postAnchorLoaded += t.amount;
          else postAnchorSpent += t.amount;
        }
        liveBalance = Number(w.anchorBalance) + postAnchorLoaded - postAnchorSpent;
      } else {
        // Modern reconciled wallet window (from 2026-12-01 onward, carrying seamlessly into 2027+)
        const modernTx = allWalletTx.filter(t => (t.date || '') >= '2026-12-01');
        const basis = modernTx.length > 0 ? modernTx : allWalletTx;
        const liveLoaded = basis.filter(t => t.kind === 'wallet_topup').reduce((s, t) => s + t.amount, 0);
        const liveSpent = basis.filter(t => t.kind === 'wallet_spend').reduce((s, t) => s + t.amount, 0);
        liveBalance = liveLoaded - liveSpent;
      }

      return {
        ...w,
        loaded,
        spent,
        remaining: loaded - spent,
        liveBalance,
        isAnchored,
        postAnchorLoaded,
        postAnchorSpent,
        topupCount: topups.length,
        spendCount: spendsFromWallet.length,
        catBreakdown
      };
    });

    // Actionable Recommendations
    const recommendations = buildRecommendations({
      active, spends, totalSpend, netPersonalSpend, totalReimbursements, totalIncome,
      totalExcludedCC, byCategory, byDay, topMerchants,
      sub500Count: sub500Spends.length, sub500Total, walletLedger, familyLedger
    });

    return {
      totalSpend,
      totalReimbursements,
      netPersonalSpend,
      totalIncome,
      netSavings: totalIncome - netPersonalSpend,
      axioRawSpend,
      axioErrorDelta: axioRawSpend - totalSpend,
      totalExcludedCC,
      totalExcludedTransfers,
      totalRefunds,
      sub500Count: sub500Spends.length,
      sub500Total,
      spendCount: spends.length,
      totalTxCount: active.length,
      byCategory,
      byBank,
      byMonth,
      byDay,
      topMerchants,
      allMerchants,
      mostFrequentMerchant,
      biggestTx,
      categoryDetails,
      bankTopCategories,
      walletLedger,
      familyLedger,
      recommendations
    };
  }

  function fmtINR(n) {
    return '₹' + Math.round(n).toLocaleString('en-IN');
  }

  function buildRecommendations(ctx) {
    const recs = [];

    // 1. Spend pace & month-end projection
    if (ctx.spends.length > 0 && ctx.totalSpend > 0) {
      const dates = ctx.spends.map(t => t.date).filter(Boolean).sort();
      const firstD = dates[0];
      const lastD = dates[dates.length - 1];
      const now = new Date();
      const curYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      const isCurrentMonthOnly = firstD && lastD && firstD.slice(0, 7) === curYm && lastD.slice(0, 7) === curYm;
      if (isCurrentMonthOnly && now.getDate() >= 3) {
        const dayOfMonth = now.getDate();
        const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
        const dailyAvg = ctx.netPersonalSpend / dayOfMonth;
        const projected = dailyAvg * daysInMonth;
        recs.push({
          type: 'insight',
          title: `Spend pace: ${fmtINR(dailyAvg)}/day → ~${fmtINR(projected)} this month`,
          detail: `Based on ${fmtINR(ctx.netPersonalSpend)} net personal spend across ${dayOfMonth} of ${daysInMonth} days so far.`
        });
      } else if (ctx.byDay && ctx.byDay.length >= 2) {
        const spanDays = Math.max(Math.round((new Date(lastD) - new Date(firstD)) / 86400000) + 1, 1);
        const dailyAvg = ctx.netPersonalSpend / spanDays;
        recs.push({
          type: 'insight',
          title: `Average daily spend: ${fmtINR(dailyAvg)}/day across ${spanDays} days`,
          detail: `Net personal spend of ${fmtINR(ctx.netPersonalSpend)} across ${ctx.spends.length} transactions (${ctx.byDay.length} active spend days).`
        });
      }
    }

    // 2. Weekend vs Weekday spend habit
    if (ctx.byDay && ctx.byDay.length >= 6) {
      let wkndTotal = 0, wkndDays = 0, wkdyTotal = 0, wkdyDays = 0;
      for (const d of ctx.byDay) {
        const dow = new Date(d.date + 'T00:00:00').getDay();
        if (dow === 0 || dow === 6) { wkndTotal += d.amount; wkndDays++; }
        else { wkdyTotal += d.amount; wkdyDays++; }
      }
      if (wkndDays >= 2 && wkdyDays >= 3) {
        const wkndAvg = wkndTotal / wkndDays;
        const wkdyAvg = wkdyTotal / wkdyDays;
        if (wkndAvg > wkdyAvg * 1.35) {
          const pctMore = Math.round(((wkndAvg / Math.max(wkdyAvg, 1)) - 1) * 100);
          recs.push({
            type: 'save',
            title: `Weekends cost ${pctMore}% more per day (${fmtINR(wkndAvg)} vs ${fmtINR(wkdyAvg)})`,
            detail: `Weekend spends totaled ${fmtINR(wkndTotal)} across ${wkndDays} days — mostly dining, outings, or online orders.`
          });
        }
      }
    }

    // 3. Unsure / Needs Review cleanup (clickable — includes smart guesses + uncategorized!)
    const unsure = ctx.spends.filter(t => t.needsReview || t.category === 'UNCATEGORIZED');
    if (unsure.length > 0) {
      const unsureAmt = unsure.reduce((s, t) => s + t.amount, 0);
      recs.push({
        type: 'action',
        action: 'unsure',
        title: `🤔 ${unsure.length} spend${unsure.length === 1 ? '' : 's'} need your quick check (${fmtINR(unsureAmt)})`,
        detail: `Tap to review transactions SpendLens guessed or couldn't categorize — confirm once with "Remember" so it learns!`
      });
    }

    // 4. Online Food delivery, Dining Out & Groceries comparison
    const onlineFood = ctx.byCategory.find(c => c.category === 'ONLINE FOOD');
    const dining = ctx.byCategory.find(c => c.category === 'RESTAURANTS & DINING');
    const groceries = ctx.byCategory.find(c => c.category === 'GROCERIES');
    if (onlineFood && ctx.totalSpend > 0 && onlineFood.pct >= 8) {
      const ofTx = ctx.spends.filter(t => t.category === 'ONLINE FOOD');
      const avgOrder = ofTx.length ? onlineFood.amount / ofTx.length : 0;
      recs.push({
        type: 'save',
        title: `Online Food is ${Math.round(onlineFood.pct)}% of spend (${fmtINR(onlineFood.amount)} • ${ofTx.length} orders)`,
        detail: `Avg delivery order: ${fmtINR(avgOrder)}. Trimming 3–4 orders/month saves ~${fmtINR(avgOrder * 3.5)}/month.`
      });
    }
    if (dining && groceries && dining.amount + (onlineFood?.amount || 0) > groceries.amount * 1.5 && dining.amount >= 1500) {
      recs.push({
        type: 'insight',
        title: `Eating out & delivery (${fmtINR(dining.amount + (onlineFood?.amount || 0))}) vs Groceries (${fmtINR(groceries.amount)})`,
        detail: `Restaurants & Dining: ${fmtINR(dining.amount)} • Online Food: ${fmtINR(onlineFood?.amount || 0)} • Groceries: ${fmtINR(groceries.amount)}.`
      });
    }

    // 5. Sub-₹500 micro-spends
    if (ctx.sub500Count >= 5) {
      const pct = ctx.totalSpend ? Math.round((ctx.sub500Total / ctx.totalSpend) * 100) : 0;
      recs.push({
        type: 'insight',
        title: `${ctx.sub500Count} small spends under ₹500 totaled ${fmtINR(ctx.sub500Total)} (${pct}%)`,
        detail: `Small UPI, cab/auto, and snack spends add up quickly — avg ${fmtINR(ctx.sub500Total / ctx.sub500Count)} per txn.`
      });
    }

    // 6. Family & Splitwise net balance
    if (ctx.familyLedger && ctx.familyLedger.length > 0) {
      const sent = ctx.familyLedger.reduce((s, f) => s + f.sent, 0);
      const recv = ctx.familyLedger.reduce((s, f) => s + f.received, 0);
      if (sent > 0 || recv > 0) {
        const net = sent - recv;
        recs.push({
          type: 'fix',
          action: 'wallets',
          title: `Family & Splitwise: ${net >= 0 ? `Net out ${fmtINR(net)}` : `Net back ${fmtINR(Math.abs(net))}`}`,
          detail: `Sent ${fmtINR(sent)} and received ${fmtINR(recv)} back — reimbursements are automatically offset from your Net Personal Spend.`
        });
      }
    }

    // 7. Wallet / Gift card balance check (uses period-invariant liveBalance)
    for (const w of ctx.walletLedger) {
      const bal = Number.isFinite(w.liveBalance) ? w.liveBalance : w.remaining;
      if (bal > 500 && (w.loaded > 0 || w.isAnchored)) {
        recs.push({
          type: 'insight',
          action: 'wallets',
          title: `${w.name} has ~${fmtINR(bal)} available balance`,
          detail: `Loaded ${fmtINR(w.loaded)} and spent ${fmtINR(w.spent)} in this period. Use remaining balance before buying new vouchers.`
        });
      }
    }

    // 8. Duplicate alerts
    const possibleDups = ctx.active.filter(t => t.flags.some(f => f.includes('Possible duplicate')));
    if (possibleDups.length > 0) {
      const dupMerchants = [...new Set(possibleDups.map(t => `${t.place} (${fmtINR(t.amount)} on ${t.date})`))];
      recs.push({
        type: 'warn',
        title: `${Math.max(Math.ceil(possibleDups.length / 2), 1)} possible duplicate transaction detected`,
        detail: `Check ${dupMerchants.slice(0, 2).join(', ')} — logged twice in the same minute. Mark one as Transfer/Excluded if it's a duplicate.`
      });
    }

    // 9. Concentration in top category
    if (ctx.byCategory.length > 0 && ctx.byCategory[0].pct >= 35) {
      const top = ctx.byCategory[0];
      recs.push({
        type: 'insight',
        title: `${top.category} makes up ${Math.round(top.pct)}% of spend (${fmtINR(top.amount)})`,
        detail: `Top merchant overall: ${ctx.topMerchants[0]?.merchant || '—'} (${fmtINR(ctx.topMerchants[0]?.amount || 0)}).`
      });
    }

    return recs;
  }

  // Parse Swiggy web export JSON (from swiggy.com /dapi/order/all)
  function parseSwiggyWebOrder(o) {
    if (!o || o.order_status === 'Cancelled' || o.order_status === 'Failed') return null;
    const amount = parseAmount(o.net_total ?? o.order_total ?? 0);
    if (amount <= 0) return null;

    const orderTimeStr = o.order_time || o.created_at || '';
    let isoDate = new Date().toISOString().slice(0, 10);
    let time24 = '00:00';
    if (orderTimeStr) {
      const m = String(orderTimeStr).match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/);
      if (m) {
        isoDate = m[1];
        time24 = m[2];
      } else {
        const d = new Date(orderTimeStr);
        if (!isNaN(d.getTime())) {
          isoDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          time24 = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        }
      }
    }

    const orderType = String(o.order_type || o.restaurant_name || '').toLowerCase();
    const isInstamart = orderType.includes('instamart') || o.is_instamart === true;
    const restaurant = isInstamart ? '' : String(o.restaurant_name || '').trim();
    const itemsArr = Array.isArray(o.order_items)
      ? o.order_items.map(it => `${it.name || it.item_name || ''}${it.quantity > 1 ? ` x${it.quantity}` : ''}`.trim()).filter(Boolean)
      : [];
    const itemsSummary = itemsArr.slice(0, 5).join(', ');
    const payMethod = String(o.payment_method || o.payment_type || 'Swiggy').trim();
    const place = isInstamart ? 'SWIGGY INSTAMART' : (restaurant ? `SWIGGY — ${restaurant.toUpperCase()}` : 'SWIGGY');
    const noteText = itemsSummary
      ? `Items: ${itemsSummary}`
      : (isInstamart ? 'Swiggy Instamart order' : (restaurant ? `Restaurant: ${restaurant}` : 'Swiggy order'));

    const paidSwiggyMoney = /swiggy\s*money/i.test(payMethod);
    const paidAmazonPay = !paidSwiggyMoney && /amazon\s*pay/i.test(payMethod);
    const resolvedWalletId = paidSwiggyMoney ? 'swiggy_money' : (paidAmazonPay ? 'amazon_pay' : null);

    return {
      id: makeId('sww', [o.order_id || '', isoDate, time24, amount]),
      source: 'gmail',
      sources: ['swiggy'],
      isSwiggyReceipt: true,
      swiggyType: isInstamart ? 'instamart' : 'food',
      swiggyPaidViaWallet: paidSwiggyMoney,
      swiggyRestaurant: restaurant,
      swiggyItems: itemsSummary,
      date: isoDate,
      time: time24,
      timeDisplay: time24,
      timestamp: `${isoDate}T${time24}:00`,
      place,
      merchantKey: place,
      amount,
      drcr: 'DR',
      account: paidSwiggyMoney ? 'Swiggy Money' : (paidAmazonPay ? 'Amazon Pay' : (isInstamart ? 'Swiggy Instamart' : `Swiggy (${payMethod})`)),
      bank: paidSwiggyMoney ? 'Swiggy Money' : (paidAmazonPay ? 'Amazon Pay' : 'Swiggy'),
      walletId: resolvedWalletId,
      axioExpense: '',
      axioIncome: '',
      axioCategory: '',
      category: isInstamart ? 'GROCERIES' : 'ONLINE FOOD',
      kind: resolvedWalletId ? 'wallet_spend' : 'expense',
      kindReason: noteText,
      tags: '#SwiggyExport',
      note: noteText,
      manualOverride: false,
      duplicateOf: null,
      flags: [isInstamart ? 'Receipt: Instamart' : 'Receipt: Food']
    };
  }

  // Parse Credit Card Statement / Bill Due emails (metadata ONLY — never creates a transaction!)
  function parseCreditCardStatement({ subject = '', from = '', date = '', body = '' }) {
    const fullText = `${subject}\n${body}`.replace(/\r/g, ' ').replace(/&#8377;|&#x20b9;/gi, '₹');
    const lower = fullText.toLowerCase();
    const subjLower = subject.toLowerCase();
    const fromLower = from.toLowerCase();

    if (/(mailers\.|offers\.|marketing\.|promo)/i.test(fromLower)) return null;
    // Never swallow real card spend/payment alerts whose footer mentions "e-statement" or "generated"
    if (/(a payment was made|transaction alert|debit alert|credit card alert|spend alert|alert\s*:\s*update on your|txn alert)/i.test(subjLower)) return null;
    const isBillGenNotice = /(e-?statement|statement\s+(?:is\s+ready|has\s+been\s+generated|generated)|bill\s+(?:is\s+ready|is\s+generated|has\s+been\s+generated|generated)|monthly\s+bill)/i.test(subjLower);
    const hasDueCue = /(due date|payment due|total amount due|minimum amount due)/i.test(lower);
    if (!isBillGenNotice && !/(statement|payment due|total amount due|minimum amount due)/i.test(lower)) return null;
    if (!hasDueCue && !isBillGenNotice) return null;

    // Identify Bank
    let bank = '';
    if (/hdfc/i.test(fromLower) || /hdfc bank/i.test(lower)) bank = 'HDFC';
    else if (/icici/i.test(fromLower) || /icici bank/i.test(lower)) bank = 'ICICI';
    else if (/sbi|sbicard/i.test(fromLower) || /sbi card/i.test(lower)) bank = 'SBI';
    else if (/axis/i.test(fromLower) || /axis bank/i.test(lower)) bank = 'Axis';
    else if (/bankofbaroda|bobfinancial|bobcard/i.test(fromLower) || /bob card|bobcard/i.test(lower)) bank = 'BOB';
    else if (/aubank|au\.bank\.in/i.test(fromLower) || /au bank/i.test(lower)) bank = 'AU';
    else if (/hsbc/i.test(fromLower) || /hsbc/i.test(lower)) bank = 'HSBC';
    else if (/dcb/i.test(fromLower) || /dcb bank/i.test(lower)) bank = 'DCB';
    if (!bank) return null;

    // Extract Card last 4 digits (handles 4514********0533, XXXX 0533) or 2-digit Axis mask (XX53) — strictly linear regex (no catastrophic backtracking!)
    const cardMatch4 = fullText.match(/(?:card|bobcard|ending(?:\s+in|\s+with)?|[xX*]{2,})\s*(?:no\.?\s*)?(?:\d{4,6})?[xX*\s]{0,30}(\d{4})\b/i);
    const cardMatch2 = !cardMatch4 ? fullText.match(/[xX*]{2,}\s{0,6}(\d{2})\b/) : null;
    if (!cardMatch4 && !cardMatch2 && !isBillGenNotice) return null;
    const account = cardMatch4
      ? `${bank} credit ${cardMatch4[1]}`
      : cardMatch2
        ? `${bank} credit XX${cardMatch2[1]}`
        : `${bank} credit`;

    // Parse helper for dates like "02 Jan 2027", "02-Jan-2027", "02/01/2027", "28 Dec, 2026"
    const parseIndianDate = (str) => {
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
    };

    const DATE_PAT = '(\\d{1,2}[\\s\\-\\/]+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\\s,\\-\\/]+\\d{2,4}|\\d{1,2}[\\-\\/]\\d{1,2}[\\-\\/]\\d{2,4})';
    const dueMatch = fullText.match(new RegExp(`(?:payment\\s+due\\s+date|due\\s+date|pay\\s+by|due\\s+on|on\\s+or\\s+before|last\\s+date(?:\\s+for\\s+payment)?)\\s*[:\\-]?\\s*${DATE_PAT}`, 'i'));
    const stmtMatch = fullText.match(new RegExp(`(?:statement\\s+date|bill\\s+date|generated\\s+on)\\s*[:\\-]?\\s*${DATE_PAT}`, 'i'));

    const dueDt = dueMatch ? parseIndianDate(dueMatch[1]) : null;
    let stmtDt = stmtMatch ? parseIndianDate(stmtMatch[1]) : null;
    if (!stmtDt && date) {
      const d = new Date(date);
      if (!isNaN(d.getTime())) stmtDt = d;
    }
    if (!dueDt && !isBillGenNotice) return null;

    const NUM = '([0-9]{1,3}(?:,[0-9]{2,3})+(?:\\.[0-9]{1,2})?|[0-9]+(?:\\.[0-9]{1,2})?)';
    const CUR = '(?:INR|Rs\\.?|₹)';
    const totalDueMatch = fullText.match(new RegExp(`(?:total\\s+amount\\s+due|total\\s+due|amount\\s+due|bill\\s+amount)\\s*[:\\-]?\\s*${CUR}?\\s*${NUM}`, 'i'));
    const totalDue = totalDueMatch ? parseAmount(totalDueMatch[1]) : 0;

    return {
      account,
      dueDay: dueDt ? dueDt.getDate() : null,
      stmtDay: stmtDt ? stmtDt.getDate() : null,
      lastDueDate: dueDt ? `${dueDt.getFullYear()}-${String(dueDt.getMonth() + 1).padStart(2, '0')}-${String(dueDt.getDate()).padStart(2, '0')}` : '',
      lastStatementDue: totalDue,
      emailDate: date || new Date().toISOString()
    };
  }

  // Parse official Amazon "Request My Data" Order History CSV (Retail.OrderHistory.1.csv)
  // Enriches all historical Amazon transactions with exact product titles without double-counting!
  function parseAmazonOrderCSV(csvText) {
    const rows = parseCSVText(csvText);
    let headerIdx = -1;
    for (let i = 0; i < Math.min(rows.length, 10); i++) {
      const upper = rows[i].map(c => (c || '').trim().replace(/^"|"$/g, '').toUpperCase());
      if (upper.includes('PRODUCT NAME') && upper.includes('ORDER ID') && (upper.includes('TOTAL OWED') || upper.includes('UNIT PRICE'))) {
        headerIdx = i;
        break;
      }
    }
    if (headerIdx === -1) return null;

    const headers = rows[headerIdx].map(h => (h || '').trim().toUpperCase());
    const idx = (name) => headers.indexOf(name);
    const iOrderId = idx('ORDER ID');
    const iDate = idx('ORDER DATE');
    const iProd = idx('PRODUCT NAME');
    const iOwed = idx('TOTAL OWED') !== -1 ? idx('TOTAL OWED') : idx('UNIT PRICE');
    const iQty = idx('QUANTITY');
    const iStatus = idx('ORDER STATUS');

    const byOrder = new Map();
    const itemReceipts = [];

    for (let i = headerIdx + 1; i < rows.length; i++) {
      const r = rows[i];
      if (!r || r.length < 4) continue;
      const status = iStatus !== -1 ? (r[iStatus] || '') : '';
      if (/cancel/i.test(status)) continue;

      const rawProd = (r[iProd] || '').trim();
      if (!rawProd || /^not available$/i.test(rawProd)) continue;
      const amount = parseAmount(r[iOwed]);
      if (amount <= 0) continue;

      const rawDate = (r[iDate] || '').trim();
      let isoDate = '';
      let time24 = '12:00';
      const isoM = rawDate.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}))?/);
      if (isoM) {
        isoDate = isoM[1];
        if (isoM[2]) time24 = isoM[2];
      } else {
        const d = new Date(rawDate);
        if (!isNaN(d.getTime())) {
          isoDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          time24 = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        }
      }
      if (!isoDate) continue;

      const qty = iQty !== -1 ? parseInt(r[iQty], 10) || 1 : 1;
      const shortProd = rawProd.length > 72 ? rawProd.slice(0, 69).trim() + '…' : rawProd;
      const label = qty > 1 ? `${qty}x ${shortProd}` : shortProd;
      const orderId = (r[iOrderId] || `${isoDate}_${i}`).trim();

      if (!byOrder.has(orderId)) {
        byOrder.set(orderId, { orderId, isoDate, time24, total: 0, items: [] });
      }
      const grp = byOrder.get(orderId);
      grp.total = Math.round((grp.total + amount) * 100) / 100;
      if (!grp.items.includes(label)) grp.items.push(label);

      // Also keep per-line item if split-billed separately by Amazon
      itemReceipts.push({ orderId, isoDate, time24, amount, label });
    }

    const out = [];
    for (const grp of byOrder.values()) {
      const itemsSummary = grp.items.slice(0, 10).join(', ');
      out.push({
        id: makeId('amzcsv', [grp.orderId, grp.isoDate, grp.total]),
        source: 'gmail',
        sources: ['amazon_csv'],
        isShoppingReceipt: true,
        shoppingApp: 'AMAZON',
        shoppingAppLabel: 'Amazon',
        swiggyItems: itemsSummary,
        date: grp.isoDate,
        time: grp.time24,
        timeDisplay: grp.time24,
        timestamp: `${grp.isoDate}T${grp.time24}:00`,
        place: 'AMAZON',
        merchantKey: 'AMAZON',
        amount: grp.total,
        drcr: 'DR',
        account: 'Amazon Order History',
        bank: 'Amazon',
        walletId: null,
        axioExpense: '',
        axioIncome: '',
        axioCategory: '',
        category: 'SHOPPING',
        kind: 'expense',
        kindReason: `Items: ${itemsSummary}`,
        tags: '#ShoppingReceipt',
        note: `Items: ${itemsSummary}`,
        manualOverride: false,
        duplicateOf: null,
        flags: ['Receipt: Amazon']
      });
    }
    // For multi-item orders where Amazon charged per item shipment, emit sub-item receipts too
    for (const it of itemReceipts) {
      const grp = byOrder.get(it.orderId);
      if (grp && grp.items.length > 1) {
        out.push({
          id: makeId('amzitem', [it.orderId, it.isoDate, it.amount, it.label.slice(0, 30)]),
          source: 'gmail',
          sources: ['amazon_csv'],
          isShoppingReceipt: true,
          shoppingApp: 'AMAZON',
          shoppingAppLabel: 'Amazon',
          swiggyItems: it.label,
          date: it.isoDate,
          time: it.time24,
          timeDisplay: it.time24,
          timestamp: `${it.isoDate}T${it.time24}:00`,
          place: 'AMAZON',
          merchantKey: 'AMAZON',
          amount: it.amount,
          drcr: 'DR',
          account: 'Amazon Order History',
          bank: 'Amazon',
          walletId: null,
          axioExpense: '',
          axioIncome: '',
          axioCategory: '',
          category: 'SHOPPING',
          kind: 'expense',
          kindReason: `Items: ${it.label}`,
          tags: '#ShoppingReceipt',
          note: `Items: ${it.label}`,
          manualOverride: false,
          duplicateOf: null,
          flags: ['Receipt: Amazon']
        });
      }
    }
    return out;
  }

  // Centralized Indian bank detector (single source of truth for spend alerts & statements)
  function detectBankFromEmail(fromLower = '', lower = '') {
    if (/hdfc/i.test(fromLower) || /hdfc bank/i.test(lower)) return 'HDFC';
    if (/icici/i.test(fromLower) || /icici bank/i.test(lower)) return 'ICICI';
    if (/sbi|sbicard/i.test(fromLower) || /state bank|sbi card/i.test(lower)) return 'SBI';
    if (/axis/i.test(fromLower) || /axis bank/i.test(lower)) return 'Axis';
    if (/dcb/i.test(fromLower) || /dcb bank/i.test(lower)) return 'DCB';
    if (/bankofbaroda|bobfinancial|bobcard/i.test(fromLower) || /bank of baroda|bob card|bobcard/i.test(lower)) return 'BOB';
    if (/aubank|au\.bank\.in/i.test(fromLower) || /au small finance|au bank/i.test(lower)) return 'AU';
    if (/hsbc/i.test(fromLower) || /hsbc/i.test(lower)) return 'HSBC';
    return '';
  }

  // Strictly linear card suffix extractor (handles 4514********0533, XXXX 0533, and 2-digit Axis XX53)
  function extractCardSuffix(fullText = '') {
    const m4 = String(fullText).match(/(?:card|bobcard|ending(?:\s+in|\s+with)?|[xX*]{2,})\s*(?:no\.?\s*)?(?:\d{4,6})?[xX*\s]{0,30}(\d{4})\b/i);
    if (m4) return { digits: m4[1], isTwoDigit: false };
    const m2 = String(fullText).match(/[xX*]{2,}\s{0,6}(\d{2})\b/);
    if (m2) return { digits: m2[1], isTwoDigit: true };
    return null;
  }

  // Diagnostic helper explaining why a bank email was ignored by parseBankEmail
  function explainBankEmailSkip({ subject = '', from = '', body = '' } = {}) {
    const fullText = `${subject}\n${body}`.replace(/\r/g, ' ');
    const lower = fullText.toLowerCase();
    const subjLower = subject.toLowerCase();
    const fromLower = from.toLowerCase();
    if (/(mailers[\.@]|offers[\.@]|marketing[\.@]|newsletter|promo@|promotions@|custcomm\.|connect\.|information@)/i.test(fromLower)) {
      return 'promo sender';
    }
    if (/(otp|one time password|verification code|statement|e-statement|newsletter|pre-approved|loan|smartemi|credit limit|limit increase|minimum amount due|total amount due|bill is generated|bill due|payment due|payment reminder|reward points|cashback offer|wishlist savings|offers for|kyc|auto-pay mandate|e-mandate|standing instruction|login alert|password|important information|important update|important notice|revision in|changes to|terms and conditions|most important terms|mitc|schedule of charges|lounge access|milestone benefit|welcome benefit|feature update|exclusive invite|travel with crew|life cover|lowered rate|is ready to be credited|one tap\s*=|celebrate bigger|festive season|festive offer|limited period offer|instant discount|no cost emi|convert to emi|special offer)/i.test(subjLower)) {
      return 'statement/promo subject';
    }
    const isRealAlertSubject = /(a payment was made|transaction alert|debit alert|credit card alert|spend alert|alert\s*:\s*update on your|txn alert)/i.test(subjLower);
    const hardFailRe = /(has failed|payment failed|transaction failed|declined)/i;
    const promoBodyRe = /(pre-approved loan|personal loan up to|loan on credit card|credit limit enhancement|minimum amount due|total amount due|statement for the period|download your statement|is below inr|eligible for conversion|eligible loan amount|is ready to be credited to your)/i;
    if (hardFailRe.test(lower) || (!isRealAlertSubject && promoBodyRe.test(lower))) {
      return 'failed/promo body';
    }
    if (!/(debited|debit intimation|credit intimation|spent|paid|deducted|used at|used for a transaction|for using|charged|has been made|purchase of|transaction of|txn of|credited|received|refund(?:ed| of)?|revers(?:ed|al)|payment of|withdrawn|is approved)/i.test(lower)) {
      return 'no transaction verb';
    }
    if (!/(?:INR|Rs\.?|₹)\s*[0-9]/i.test(fullText)) {
      return 'no rupee amount';
    }
    return 'unmatched template';
  }

  // Pure testable billing-cycle range math (shared with app.js and Node tests)
  const _MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function _toIso(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function _shortLbl(d) {
    return `${d.getDate()} ${_MONTHS_SHORT[d.getMonth()]}`;
  }
  function getBillingCycleRange(stmtDay, offset = 0, nowDate = null) {
    const now = nowDate || new Date();
    const y = now.getFullYear();
    const m = now.getMonth();
    if (!stmtDay || stmtDay < 1 || stmtDay > 31) {
      if (offset === 0) return null;
      const s = new Date(y, m + offset, 1);
      const e = new Date(y, m + offset + 1, 0);
      return { from: _toIso(s), to: _toIso(e), label: `${_MONTHS_SHORT[s.getMonth()]} ${s.getFullYear()}` };
    }
    const todayDay = now.getDate();
    const baseM = (todayDay > stmtDay ? m : m - 1) + offset;
    const lastStartM = new Date(y, baseM + 1, 0).getDate();
    const start = new Date(y, baseM, Math.min(stmtDay, lastStartM) + 1);
    const lastEndM = new Date(y, baseM + 2, 0).getDate();
    const end = new Date(y, baseM + 1, Math.min(stmtDay, lastEndM));
    const yrSuffix = end.getFullYear() !== y ? ` '${String(end.getFullYear()).slice(2)}` : '';
    return { from: _toIso(start), to: _toIso(end), label: `${_shortLbl(start)} – ${_shortLbl(end)}${yrSuffix}` };
  }

  // Returns the payment date window [from, to] for a closed statement cycle (billCycle.to -> +28 days)
  function getBillPaymentWindow(billCycleRange, dueDay = null) {
    if (!billCycleRange || !billCycleRange.to) return null;
    const endDt = new Date(billCycleRange.to + 'T00:00:00');
    if (isNaN(endDt.getTime())) return null;
    const payFrom = new Date(endDt.getTime() + 86400000); // day after statement closes
    let payTo = new Date(endDt.getTime() + 28 * 86400000);
    if (dueDay && dueDay >= 1 && dueDay <= 31) {
      const candidate = new Date(endDt.getFullYear(), endDt.getMonth() + (dueDay <= endDt.getDate() ? 1 : 0), Math.min(dueDay, 28) + 6);
      if (candidate > payFrom) payTo = candidate;
    }
    return { from: _toIso(payFrom), to: _toIso(payTo) };
  }

  return {
    DEFAULT_CATEGORIES,
    DEFAULT_WALLETS,
    DEFAULT_RULES,
    normalizeCategory,
    normalizeMerchantKey,
    cleanMerchantDisplayName,
    isGenericAlertPlace,
    detectBankFromEmail,
    extractCardSuffix,
    explainBankEmailSkip,
    getBillingCycleRange,
    getBillPaymentWindow,
    parseAxioCSV,
    parseAmazonOrderCSV,
    parseBankEmail,
    parseSwiggyWebOrder,
    parseCreditCardStatement,
    classifyAll,
    computeAnalytics,
    fmtINR
  };
})();
