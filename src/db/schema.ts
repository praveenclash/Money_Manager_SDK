import type { SQLiteDatabase } from 'expo-sqlite';
import { randomUUID } from 'expo-crypto';

import { emiDueDate } from '../lib/emi';

const DB_VERSION = 27;

/** v2: savings goals, account order, and ids of sheet rows the user deleted (so a refresh does not bring them back). */
const SCHEMA_V2 = `

CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  target REAL NOT NULL,
  saved REAL NOT NULL DEFAULT 0,
  icon TEXT NOT NULL DEFAULT 'piggy-bank',
  color TEXT NOT NULL DEFAULT '#0F766E',
  deadline INTEGER,
  note TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_tombstones (
  id TEXT PRIMARY KEY NOT NULL,
  at INTEGER NOT NULL
);
`;

/** v3: sub-categories (e.g. EMI & Loans → Bike EMI, Mobile EMI). */
const SCHEMA_V3 = `

CREATE INDEX IF NOT EXISTS idx_cat_parent ON categories(parent_id);
`;

/**
 * v5: money lent to people, with a reminder to collect it back.
 * Lending money out and getting it back are transfer rows (lending_id set), so account
 * balances stay right while income / expense reports are not touched.
 */
export const SCHEMA_V5 = `
CREATE TABLE IF NOT EXISTS lendings (
  id TEXT PRIMARY KEY NOT NULL,
  person TEXT NOT NULL,
  amount REAL NOT NULL,
  returned REAL NOT NULL DEFAULT 0,
  account_id TEXT,
  note TEXT,
  lent_on INTEGER NOT NULL,
  remind_at INTEGER,
  notification_id TEXT,
  settled_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lendings_open ON lendings(settled_at, remind_at);
`;

async function migrateV5(db: SQLiteDatabase) {
  await db.execAsync(SCHEMA_V5);
  const cols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(transactions)');
  if (!cols.some((c) => c.name === 'lending_id')) await db.execAsync('ALTER TABLE transactions ADD COLUMN lending_id TEXT');
  await db.execAsync('CREATE INDEX IF NOT EXISTS idx_txn_lending ON transactions(lending_id)');
}

type SeedCategory = [name: string, icon: string, color: string];
/** Sub-category: colour left out = the parent's colour. */
type SeedSub = [name: string, icon: string, color?: string];

/**
 * Default sub-categories, by parent name: every default category gets at least 3.
 * Names must not clash with a main category of the same type. Users can rename, hide, delete or add more.
 */
export const DEFAULT_SUBCATEGORIES: Record<string, SeedSub[]> = {
  'EMI & Loans': [
    ['Bike EMI', 'motorbike', '#0EA5E9'],
    ['Car EMI', 'car-side', '#2563EB'],
    ['Mobile EMI', 'cellphone', '#7C3AED'],
    ['Home Loan', 'home-outline', '#0F766E'],
    ['Personal Loan', 'account-cash', '#EA580C'],
    ['Education Loan', 'school-outline', '#CA8A04'],
    ['Gold Loan', 'gold', '#D97706'],
    ['Credit Card EMI', 'credit-card-clock-outline', '#DB2777'],
    ['Appliance EMI', 'television', '#475569'],
  ],
  'Food & Dining': [
    ['Restaurant', 'silverware-variant'],
    ['Food Delivery', 'moped'],
    ['Bakery & Sweets', 'cupcake'],
    ['Street Food', 'food-hot-dog'],
  ],
  'Tea & Snacks': [
    ['Tea & Coffee', 'coffee-outline'],
    ['Snacks', 'food-croissant'],
    ['Juice & Drinks', 'cup'],
  ],
  Groceries: [
    ['Vegetables & Fruits', 'food-apple'],
    ['Milk & Dairy', 'cow'],
    ['Meat & Fish', 'fish'],
    ['Supermarket', 'cart-outline'],
  ],
  Transport: [
    ['Bus & Train', 'bus'],
    ['Auto & Cab', 'taxi'],
    ['Metro', 'subway-variant'],
    ['Parking & Toll', 'parking'],
  ],
  Fuel: [
    ['Petrol', 'gas-station-outline'],
    ['Diesel', 'fuel'],
    ['CNG / EV Charging', 'ev-station'],
  ],
  Shopping: [
    ['Clothes', 'tshirt-crew'],
    ['Footwear', 'shoe-sneaker'],
    ['Electronics', 'laptop'],
    ['Online Shopping', 'package-variant-closed'],
  ],
  'Bills & Utilities': [
    ['Electricity', 'lightning-bolt'],
    ['Water Bill', 'water'],
    ['Gas Cylinder', 'gas-cylinder'],
    ['Internet / WiFi', 'wifi'],
  ],
  'Mobile & DTH': [
    ['Mobile Recharge', 'cellphone-arrow-down'],
    ['DTH Recharge', 'satellite-variant'],
    ['Postpaid Bill', 'file-document-outline'],
  ],
  Rent: [
    ['House Rent', 'home-outline'],
    ['Shop Rent', 'storefront-outline'],
    ['Hostel / PG', 'bed'],
    ['Maintenance', 'tools'],
  ],
  Entertainment: [
    ['Movies', 'movie-open-outline'],
    ['Games', 'gamepad-variant'],
    ['Outings', 'party-popper'],
    ['Events & Concerts', 'ticket'],
  ],
  Subscriptions: [
    ['OTT', 'television-play'],
    ['Music', 'music'],
    ['Cloud & Apps', 'cloud-outline'],
    ['Gym Membership', 'dumbbell'],
  ],
  Health: [
    ['Doctor', 'stethoscope'],
    ['Medicines', 'pill'],
    ['Hospital', 'hospital-building'],
    ['Lab Tests', 'test-tube'],
  ],
  Education: [
    ['School / College Fees', 'school-outline'],
    ['Books & Stationery', 'book-open-variant'],
    ['Tuition', 'human-male-board'],
    ['Courses', 'certificate'],
  ],
  Travel: [
    ['Flights', 'airplane-takeoff'],
    ['Train Tickets', 'train'],
    ['Bus Tickets', 'bus-side'],
    ['Hotels', 'bed-outline'],
  ],
  'Personal Care': [
    ['Salon & Haircut', 'content-cut'],
    ['Cosmetics', 'lipstick'],
    ['Spa & Massage', 'spa-outline'],
  ],
  'Gifts & Donations': [
    ['Gifts', 'gift-outline'],
    ['Donations', 'hand-heart'],
    ['Temple / Pooja', 'hands-pray'],
    ['Wedding & Functions', 'ring'],
  ],
  Family: [
    ['Kids', 'baby-face-outline'],
    ['Parents', 'human-cane'],
    ['Pets', 'paw'],
    ['Household Help', 'broom'],
  ],
  Investments: [
    ['SIP / Mutual Funds', 'chart-areaspline'],
    ['Stocks', 'finance'],
    ['Gold & Silver', 'gold'],
    ['Fixed Deposit', 'safe'],
    ['Insurance', 'shield-check-outline'],
  ],
  Others: [
    ['Miscellaneous', 'dots-horizontal-circle-outline'],
    ['Bank Charges', 'bank-outline'],
    ['Fines & Penalty', 'alert-octagon-outline'],
  ],
  // income
  Salary: [
    ['Monthly Salary', 'briefcase-outline'],
    ['Bonus', 'star-circle-outline'],
    ['Incentive', 'trophy-outline'],
    ['Overtime', 'clock-plus-outline'],
  ],
  Business: [
    ['Sales', 'cash-register'],
    ['Services', 'handshake-outline'],
    ['Commission', 'percent-outline'],
  ],
  Freelance: [
    ['Projects', 'briefcase-check-outline'],
    ['Consulting', 'account-tie'],
    ['Part-time', 'clock-outline'],
  ],
  Interest: [
    ['Savings Interest', 'piggy-bank-outline'],
    ['FD Interest', 'safe-square-outline'],
    ['Dividends', 'chart-pie'],
  ],
  'Refund & Cashback': [
    ['Refunds', 'cash-refund'],
    ['Cashback', 'cash-plus'],
    ['Rewards', 'gift-open-outline'],
  ],
  'Gift Received': [
    ['Cash Gift', 'cash'],
    ['Family Support', 'account-heart-outline'],
    ['Festival Gift', 'firework'],
  ],
  'Other Income': [
    ['Rent Received', 'home-import-outline'],
    ['Sold Items', 'tag-outline'],
    ['Prizes', 'ticket-percent-outline'],
  ],
};

/**
 * Adds the default sub-categories under their parent (if the parent exists and a category
 * with that name is not there yet). skip: parents to leave alone (already seeded before).
 */
export async function seedSubcategories(db: SQLiteDatabase, skip: string[] = []) {
  for (const [parentName, children] of Object.entries(DEFAULT_SUBCATEGORIES)) {
    if (skip.includes(parentName)) continue;
    const parent = await db.getFirstAsync<{ id: string; type: string; color: string }>(
      'SELECT id, type, color FROM categories WHERE name = ? AND parent_id IS NULL ORDER BY archived, sort LIMIT 1',
      [parentName],
    );
    if (!parent) continue;
    let sort = 0;
    for (const [name, icon, color] of children) {
      const exists = await db.getFirstAsync('SELECT id FROM categories WHERE name = ? AND type = ?', [name, parent.type]);
      if (!exists) {
        await db.runAsync('INSERT INTO categories (id,name,type,icon,color,sort,parent_id) VALUES (?,?,?,?,?,?,?)', [
          randomUUID(),
          name,
          parent.type,
          icon,
          color ?? parent.color,
          sort,
          parent.id,
        ]);
      }
      sort++;
    }
  }
}

export const DEFAULT_EXPENSE_CATEGORIES: SeedCategory[] = [
  ['Food & Dining', 'silverware-fork-knife', '#F97316'],
  ['Tea & Snacks', 'coffee', '#B45309'],
  ['Groceries', 'cart', '#16A34A'],
  ['Transport', 'car', '#0EA5E9'],
  ['Fuel', 'gas-station', '#DC2626'],
  ['Shopping', 'shopping', '#DB2777'],
  ['Bills & Utilities', 'flash', '#CA8A04'],
  ['Mobile & DTH', 'cellphone', '#7C3AED'],
  ['Rent', 'home-city', '#0F766E'],
  ['Entertainment', 'movie-open', '#E11D48'],
  ['Subscriptions', 'repeat', '#9333EA'],
  ['Health', 'medical-bag', '#059669'],
  ['Education', 'school', '#2563EB'],
  ['Travel', 'airplane', '#0891B2'],
  ['EMI & Loans', 'bank', '#475569'],
  ['Personal Care', 'spa', '#C026D3'],
  ['Gifts & Donations', 'gift', '#EA580C'],
  ['Family', 'account-group', '#65A30D'],
  ['Investments', 'chart-line', '#4F46E5'],
  ['Others', 'dots-horizontal', '#64748B'],
];

export const DEFAULT_INCOME_CATEGORIES: SeedCategory[] = [
  ['Salary', 'briefcase', '#16A34A'],
  ['Business', 'store', '#0EA5E9'],
  ['Freelance', 'laptop', '#7C3AED'],
  ['Interest', 'percent', '#CA8A04'],
  ['Refund & Cashback', 'cash-refund', '#0891B2'],
  ['Gift Received', 'gift-outline', '#DB2777'],
  ['Other Income', 'cash-plus', '#64748B'],
];

export const SCHEMA_V1 = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'bank',
  last4 TEXT,
  bank TEXT,
  opening_balance REAL NOT NULL DEFAULT 0,
  color TEXT NOT NULL DEFAULT '#0F766E',
  icon TEXT NOT NULL DEFAULT 'bank',
  archived INTEGER NOT NULL DEFAULT 0,
  sms_balance REAL,
  sms_balance_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  icon TEXT NOT NULL,
  color TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY NOT NULL,
  type TEXT NOT NULL,
  amount REAL NOT NULL,
  category_id TEXT,
  account_id TEXT,
  to_account_id TEXT,
  date INTEGER NOT NULL,
  note TEXT,
  merchant TEXT,
  payment_mode TEXT NOT NULL DEFAULT 'other',
  source TEXT NOT NULL DEFAULT 'manual',
  sms_hash TEXT,
  tags TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_txn_date ON transactions(date);
CREATE INDEX IF NOT EXISTS idx_txn_category ON transactions(category_id);
CREATE INDEX IF NOT EXISTS idx_txn_account ON transactions(account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_txn_sms ON transactions(sms_hash) WHERE sms_hash IS NOT NULL;
CREATE TABLE IF NOT EXISTS budgets (
  id TEXT PRIMARY KEY NOT NULL,
  category_id TEXT UNIQUE,
  amount REAL NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS recurring (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  amount REAL NOT NULL,
  type TEXT NOT NULL DEFAULT 'expense',
  category_id TEXT,
  account_id TEXT,
  frequency TEXT NOT NULL DEFAULT 'monthly',
  next_date INTEGER NOT NULL,
  remind_days_before INTEGER NOT NULL DEFAULT 1,
  auto_add INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  notification_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sms_messages (
  id TEXT PRIMARY KEY NOT NULL,
  sms_id TEXT,
  address TEXT NOT NULL,
  body TEXT NOT NULL,
  date INTEGER NOT NULL,
  status TEXT NOT NULL,
  parsed TEXT,
  txn_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sms_status ON sms_messages(status);
CREATE TABLE IF NOT EXISTS merchant_rules (
  id TEXT PRIMARY KEY NOT NULL,
  pattern TEXT NOT NULL UNIQUE,
  category_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT
);
`;

export async function seedDefaults(db: SQLiteDatabase) {
  const now = Date.now();
  let sort = 0;
  for (const [name, icon, color] of DEFAULT_EXPENSE_CATEGORIES) {
    await db.runAsync('INSERT INTO categories (id,name,type,icon,color,sort) VALUES (?,?,?,?,?,?)', [randomUUID(), name, 'expense', icon, color, sort++]);
  }
  for (const [name, icon, color] of DEFAULT_INCOME_CATEGORIES) {
    await db.runAsync('INSERT INTO categories (id,name,type,icon,color,sort) VALUES (?,?,?,?,?,?)', [randomUUID(), name, 'income', icon, color, sort++]);
  }
  await db.runAsync('INSERT INTO accounts (id,name,type,opening_balance,color,icon,created_at) VALUES (?,?,?,?,?,?,?)', [randomUUID(), 'Cash', 'cash', 0, '#16A34A', 'wallet', now]);
}

/** SQLiteProvider onInit: runs before any screen renders. */
/** In-app notification list: what the app told the user, with the screen each one opens. Kept on this phone only. */
export const SCHEMA_V7 = `
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  url TEXT,
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_notif_created ON notifications(created_at);
`;

/** Idempotent: safe when a migration is run again. */
async function migrateV7(db: SQLiteDatabase) {
  await db.execAsync(SCHEMA_V7);
  const cols = (await db.getAllAsync<{ name: string }>('PRAGMA table_info(accounts)')).map((c) => c.name);
  // the bank SMS that gave sms_balance (its own entry is already inside that balance)
  if (!cols.includes('sms_balance_hash')) await db.execAsync('ALTER TABLE accounts ADD COLUMN sms_balance_hash TEXT');
  // 1 = balance = last bank SMS balance + entries after it (bank / wallet accounts)
  if (!cols.includes('balance_from_sms')) await db.execAsync('ALTER TABLE accounts ADD COLUMN balance_from_sms INTEGER NOT NULL DEFAULT 1');
}

/**
 * v8: a deleted notification is kept as a hidden row (deleted_at) until it ages out, so a reminder
 * that is still due, or still in the phone's tray, is not listed again after the user deleted it.
 */
async function migrateV8(db: SQLiteDatabase) {
  const cols = (await db.getAllAsync<{ name: string }>('PRAGMA table_info(notifications)')).map((c) => c.name);
  if (!cols.includes('deleted_at')) await db.execAsync('ALTER TABLE notifications ADD COLUMN deleted_at INTEGER');
}

/**
 * v9: the day of the month a bill is due (31 → 28 Feb → 31 Mar). Without it a monthly bill on the 29th–31st
 * moved to the 28th after February and stayed there. Existing bills take the day of their next date.
 */
async function migrateV9(db: SQLiteDatabase) {
  const cols = (await db.getAllAsync<{ name: string }>('PRAGMA table_info(recurring)')).map((c) => c.name);
  if (!cols.includes('due_day')) await db.execAsync('ALTER TABLE recurring ADD COLUMN due_day INTEGER');
  await db.execAsync("UPDATE recurring SET due_day = CAST(strftime('%d', next_date / 1000, 'unixepoch', 'localtime') AS INTEGER) WHERE due_day IS NULL");
}

/**
 * v10: bills / receipts kept with an entry (photos, PDFs, CSV, other files). The file itself is copied into the
 * app's documents folder (attachments/<path>); only its name is stored, since that folder's full path can change.
 */
async function migrateV10(db: SQLiteDatabase) {
  await db.execAsync(`CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY NOT NULL,
    txn_id TEXT NOT NULL,
    name TEXT NOT NULL,
    mime TEXT,
    kind TEXT NOT NULL,
    size INTEGER,
    path TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_attachments_txn ON attachments(txn_id);`);
}

/**
 * v11: a bill can be a loan EMI: loan amount, yearly interest %, tenure in months, EMIs paid so far, first EMI date.
 * Months done / left, total cost and interest are worked out from these (src/lib/emi.ts).
 */
async function migrateV11(db: SQLiteDatabase) {
  const cols = (await db.getAllAsync<{ name: string }>('PRAGMA table_info(recurring)')).map((c) => c.name);
  const add = async (name: string, def: string) => {
    if (!cols.includes(name)) await db.execAsync(`ALTER TABLE recurring ADD COLUMN ${name} ${def}`);
  };
  await add('kind', "TEXT NOT NULL DEFAULT 'bill'");
  await add('loan_amount', 'REAL');
  await add('interest_rate', 'REAL');
  await add('tenure_months', 'INTEGER');
  await add('paid_count', 'INTEGER NOT NULL DEFAULT 0');
  await add('first_due', 'INTEGER');
  // reminder time of day in minutes (540 = 9:00 AM)
  await add('remind_minute', 'INTEGER NOT NULL DEFAULT 540');
  // balances look up the SMS linked to an entry (a transfer has one per side)
  await db.execAsync('CREATE INDEX IF NOT EXISTS idx_sms_txn ON sms_messages(txn_id)');
}

/**
 * v12: Pocket savings: money kept aside (pocket money from family, cash put away). Its own table, so it is never
 * part of an account balance, net worth, reports or budgets. kind 'in' = got (person = who gave it), 'out' = took out.
 */
async function migrateV12(db: SQLiteDatabase) {
  await db.execAsync(`CREATE TABLE IF NOT EXISTS pocket (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL DEFAULT 'in',
    amount REAL NOT NULL,
    person TEXT,
    note TEXT,
    date INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pocket_date ON pocket(date);`);
}

/**
 * v13: a pocket entry can be added to the main balance: account_id set = it is also an income (or, taken out, an
 * expense) on that account (transaction id "pocket-<id>"); null = kept aside in pocket savings only.
 */
async function migrateV13(db: SQLiteDatabase) {
  const cols = (await db.getAllAsync<{ name: string }>('PRAGMA table_info(pocket)')).map((c) => c.name);
  if (!cols.includes('account_id')) await db.execAsync('ALTER TABLE pocket ADD COLUMN account_id TEXT');
}

/**
 * v14: a bill / EMI payment knows its bill (transactions.recurring_id): the EMI schedule shows when and from which
 * account each EMI was paid, and deleting that entry makes the EMI due again. An EMI also keeps the day it was bought
 * (bought_on) and the down payment (price = loan + down payment).
 */
async function migrateV14(db: SQLiteDatabase) {
  const tcols = (await db.getAllAsync<{ name: string }>('PRAGMA table_info(transactions)')).map((c) => c.name);
  if (!tcols.includes('recurring_id')) await db.execAsync('ALTER TABLE transactions ADD COLUMN recurring_id TEXT');
  await db.execAsync('CREATE INDEX IF NOT EXISTS idx_txn_recurring ON transactions(recurring_id)');
  const rcols = (await db.getAllAsync<{ name: string }>('PRAGMA table_info(recurring)')).map((c) => c.name);
  if (!rcols.includes('bought_on')) await db.execAsync('ALTER TABLE recurring ADD COLUMN bought_on INTEGER');
  if (!rcols.includes('down_payment')) await db.execAsync('ALTER TABLE recurring ADD COLUMN down_payment REAL');
  // payments made before: auto-added rows (rec-<bill id>-<date>) first, then "Mark paid" entries (named after the bill)
  const bills = await db.getAllAsync<{ id: string; title: string; type: string }>('SELECT id, title, type FROM recurring');
  for (const b of bills)
    await db.runAsync("UPDATE transactions SET recurring_id = ? WHERE recurring_id IS NULL AND source = 'recurring' AND id LIKE ?", [b.id, `rec-${b.id}-%`]);
  for (const b of bills)
    await db.runAsync("UPDATE transactions SET recurring_id = ? WHERE recurring_id IS NULL AND source = 'recurring' AND merchant = ? AND type = ?", [b.id, b.title, b.type]);
}

export async function migrateDb(db: SQLiteDatabase) {
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  const current = row?.user_version ?? 0;
  if (current >= DB_VERSION) return;

  // Changing journal mode is only allowed outside a transaction.
  if (!current) await db.execAsync('PRAGMA journal_mode = WAL');
  await db.withTransactionAsync(async () => {
    if (current < 17) await upgradeThroughV17(db, current);
    if (current < 19) {
      const columns = await db.getAllAsync<{ name: string }>('PRAGMA table_info(transactions)');
      if (!columns.some(c => c.name === 'cash_review_mode')) {
        await db.execAsync('ALTER TABLE transactions ADD COLUMN cash_review_mode TEXT');
      }
      await repairCashPaymentModes(db, current === 18);
    }
    if (current < 20) await upgradeV20(db);
    if (current < 21) await upgradeV21(db);
    // v22: people with the names their bank SMS use ("Sasi" = "SASI KUMAR" / a UPI id), and extra SMS account numbers
    if (current < 22) await db.execAsync(`
      CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_people_name ON people(lower(name));
      CREATE TABLE IF NOT EXISTS person_aliases (person_id TEXT NOT NULL, alias TEXT NOT NULL, PRIMARY KEY (person_id, alias));
      CREATE TABLE IF NOT EXISTS account_aliases (tail TEXT PRIMARY KEY, account_id TEXT NOT NULL);
    `);
    // v23: the entry as it was before "Move to…" (category, tags, note…), so a move can be undone exactly
    if (current < 23) await db.execAsync('CREATE TABLE IF NOT EXISTS txn_moves (id TEXT PRIMARY KEY, target TEXT NOT NULL, original TEXT NOT NULL, moved_at INTEGER NOT NULL)');
    // v24: a card given to someone else (their spends are money they owe you), an add-on cardholder who pays you back
    if (current < 24) {
      const accCols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(accounts)');
      if (!accCols.some((c) => c.name === 'used_by')) await db.execAsync('ALTER TABLE accounts ADD COLUMN used_by TEXT');
      const userCols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(card_users)');
      if (!userCols.some((c) => c.name === 'pays_back')) await db.execAsync('ALTER TABLE card_users ADD COLUMN pays_back INTEGER NOT NULL DEFAULT 0');
    }
    // v25: a loan's SMS sender (L&T: LNTFIN) and loan number digits: its "EMI will be processed" notices show under
    // it, its "EMI received" SMS marks that EMI paid
    if (current < 25) {
      const recCols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(recurring)');
      if (!recCols.some((c) => c.name === 'sms_sender')) await db.execAsync('ALTER TABLE recurring ADD COLUMN sms_sender TEXT');
      if (!recCols.some((c) => c.name === 'sms_ref')) await db.execAsync('ALTER TABLE recurring ADD COLUMN sms_ref TEXT');
    }
    if (current < 26) {
      const columns = await db.getAllAsync<{ name: string }>('PRAGMA table_info(accounts)');
      if (!columns.some(c => c.name === 'savings_paise')) {
        await db.execAsync('ALTER TABLE accounts ADD COLUMN savings_paise INTEGER NOT NULL DEFAULT 0');
      }
    }
    if (current < 27) {
      const columns = await db.getAllAsync<{ name: string }>('PRAGMA table_info(transactions)');
      if (!columns.some(c => c.name === 'card_self')) await db.execAsync('ALTER TABLE transactions ADD COLUMN card_self INTEGER NOT NULL DEFAULT 0');
      await db.execAsync(`
        CREATE TABLE IF NOT EXISTS salary_parts (
          id TEXT PRIMARY KEY, income_id TEXT NOT NULL, label TEXT NOT NULL COLLATE NOCASE,
          paise INTEGER NOT NULL CHECK(paise>0), payment_id TEXT UNIQUE, reserved INTEGER NOT NULL DEFAULT 0,
          UNIQUE(income_id,label), CHECK(payment_id IS NULL OR reserved=0)
        );
        CREATE TRIGGER IF NOT EXISTS salary_remove AFTER DELETE ON transactions BEGIN
          DELETE FROM salary_parts WHERE income_id=OLD.id;
          UPDATE salary_parts SET payment_id=NULL WHERE payment_id=OLD.id;
        END;
        CREATE TRIGGER IF NOT EXISTS salary_edit BEFORE UPDATE OF type,amount,account_id,date ON transactions
        WHEN NEW.type IS NOT OLD.type OR NEW.account_id IS NOT OLD.account_id OR NEW.amount IS NOT OLD.amount OR NEW.date IS NOT OLD.date
        BEGIN
          SELECT RAISE(ABORT,'Remove the salary split before changing this income.')
            WHERE EXISTS(SELECT 1 FROM salary_parts WHERE income_id=OLD.id);
          SELECT RAISE(ABORT,'Unlink this payment in Salary split first.')
            WHERE EXISTS(SELECT 1 FROM salary_parts WHERE payment_id=OLD.id);
        END;
      `);
    }
    await db.execAsync(`PRAGMA user_version = ${DB_VERSION}`);
  });
}

/**
 * v21: account groups (a name + colour; an account is in one or none, only for showing totals together) and card
 * purchases converted to EMI (the purchase stays one expense; its principal is billed month by month on the card,
 * interest / fee are added as card charges when due).
 */
async function upgradeV21(db: SQLiteDatabase) {
  const cols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(accounts)');
  if (!cols.some((c) => c.name === 'group_id')) await db.execAsync('ALTER TABLE accounts ADD COLUMN group_id TEXT');
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS account_groups (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS card_emis (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, txn_id TEXT NOT NULL UNIQUE, principal REAL NOT NULL,
      rate REAL NOT NULL DEFAULT 0, months INTEGER NOT NULL, first_due INTEGER NOT NULL, fee REAL NOT NULL DEFAULT 0,
      gst INTEGER NOT NULL DEFAULT 1, closed_at INTEGER, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_card_emis_account ON card_emis(account_id);
  `);
}

async function upgradeV20(db: SQLiteDatabase) {
  for (const [table, fields] of Object.entries({
    accounts: { shared_limit_id: 'TEXT', share_bank_limit: 'INTEGER DEFAULT 0', debit_last4: 'TEXT', cycle_start: 'INTEGER', cycle_end: 'INTEGER' },
    transactions: { card_user_id: 'TEXT', coupon_discount: 'REAL', coupon_name: 'TEXT', split_id: 'TEXT' },
    lendings: { split_id: 'TEXT' },
  })) {
    const old = await db.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`);
    for (const [name, type] of Object.entries(fields)) {
      if (!old.some(c => c.name === name)) await db.execAsync(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS card_users (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, nickname TEXT NOT NULL,
      person TEXT NOT NULL, last4 TEXT, archived INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS borrows (
      id TEXT PRIMARY KEY, person TEXT NOT NULL, amount REAL NOT NULL, account_id TEXT,
      date INTEGER NOT NULL, note TEXT, remind_at INTEGER, notification_id TEXT
    );
    CREATE TABLE IF NOT EXISTS borrow_payments (
      id TEXT PRIMARY KEY, borrow_id TEXT NOT NULL, amount REAL NOT NULL, date INTEGER NOT NULL, account_id TEXT
    );
    CREATE TABLE IF NOT EXISTS pf_entries (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, amount REAL NOT NULL, date INTEGER NOT NULL,
      account_id TEXT, note TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_txn_split ON transactions(split_id);
    CREATE INDEX IF NOT EXISTS idx_lend_split ON lendings(split_id);
    CREATE INDEX IF NOT EXISTS idx_card_users ON card_users(account_id);
    CREATE INDEX IF NOT EXISTS idx_borrow_payments ON borrow_payments(borrow_id);
  `);
}

/** Older manual forms kept UPI (or another previous mode) when Cash was selected.
 * Only the source account determines payment mode. Leave bank evidence and linked records intact. */
export async function repairCashPaymentModes(db: SQLiteDatabase, legacyCash = false) {
  // v18 erased the old mode. A later bank SMS can suggest a match, never silently move cash.
  await db.runAsync(`
    UPDATE transactions SET
      cash_review_mode = CASE WHEN type='transfer' THEN NULL
        WHEN payment_mode='cash' THEN 'unknown' ELSE payment_mode END,
      payment_mode = 'cash'
    WHERE account_id IN (SELECT id FROM accounts WHERE type = 'cash')
      AND source = 'manual' AND (payment_mode <> 'cash' OR ? = 1)
      AND cash_review_mode IS NULL
      AND lending_id IS NULL AND recurring_id IS NULL AND sms_hash IS NULL
      AND NOT EXISTS (SELECT 1 FROM sms_messages s WHERE s.txn_id = transactions.id)
  `, [legacyCash ? 1 : 0]);
  // Only fill in the old posting default. Keep actual SMS payment information.
  await db.execAsync(`
    UPDATE transactions SET payment_mode = (SELECT type FROM accounts WHERE id=transactions.account_id)
    WHERE source='recurring' AND payment_mode='other' AND sms_hash IS NULL
      AND account_id IN (SELECT id FROM accounts WHERE type IN ('cash','card'))
  `);
}

async function upgradeThroughV17(db: SQLiteDatabase, current: number) {
  if (!current) {
    await db.execAsync(SCHEMA_V1.replace('PRAGMA journal_mode = WAL;', ''));
    if (!(await db.getFirstAsync('SELECT 1 FROM categories LIMIT 1'))) await seedDefaults(db);
  }
  const has = async (table: string, column: string) =>
    (await db.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`)).some((c) => c.name === column);
  if (current < 2) {
    if (!(await has('accounts', 'sort'))) await db.execAsync('ALTER TABLE accounts ADD COLUMN sort INTEGER NOT NULL DEFAULT 0');
    await db.execAsync(SCHEMA_V2);
  }
  if (current < 3) {
    if (!(await has('categories', 'parent_id'))) await db.execAsync('ALTER TABLE categories ADD COLUMN parent_id TEXT');
    await db.execAsync(SCHEMA_V3);
    await seedSubcategories(db);
  }
  // v4: sub-categories for every default category (EMI ones came with v3; do not bring back ones the user deleted)
  if (current === 3) await seedSubcategories(db, ['EMI & Loans']);
  if (current < 5) await migrateV5(db);
  // v6: smsExists also looks up transactions.sms_hash
  if (current < 6) await db.execAsync('CREATE INDEX IF NOT EXISTS idx_txn_sms_hash ON transactions(sms_hash)');
  // v7: in-app notification list (Notifications screen) + account balance from bank SMS
  if (current < 7) await migrateV7(db);
  if (current < 8) await migrateV8(db);
  if (current < 9) await migrateV9(db);
  if (current < 10) await migrateV10(db);
  if (current < 11) await migrateV11(db);
  if (current < 12) await migrateV12(db);
  if (current < 13) await migrateV13(db);
  if (current < 14) await migrateV14(db);
  for (const [column, def] of Object.entries({
    statement_day: 'INTEGER DEFAULT 7', payment_day: 'INTEGER DEFAULT 27',
    credit_limit: 'REAL', card_alerts: 'INTEGER DEFAULT 0',
  })) {
    if (!(await has('accounts', column))) await db.execAsync(`ALTER TABLE accounts ADD COLUMN ${column} ${def}`);
  }
  // The other v16 build kept a card's due day in accounts.due_day and reminded for every card that had one:
  // carry the due day over and keep its reminders on (else it becomes the 27th, alerts off).
  if (current < 17 && (await has('accounts', 'due_day'))) {
    await db.execAsync("UPDATE accounts SET payment_day = due_day, card_alerts = 1 WHERE type = 'card' AND due_day IS NOT NULL");
  }
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS card_events (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, kind TEXT NOT NULL, date INTEGER NOT NULL,
      amount REAL NOT NULL, minimum REAL, due INTEGER, dismissed INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS card_events_account ON card_events(account_id, date);
    CREATE TRIGGER IF NOT EXISTS remove_card_events AFTER DELETE ON accounts BEGIN
      DELETE FROM card_events WHERE account_id = OLD.id;
    END;
  `);
  if (!(await has('transactions', 'recurring_due'))) await db.execAsync('ALTER TABLE transactions ADD COLUMN recurring_due INTEGER');
  await backfillInstallments(db);
  await db.execAsync('CREATE UNIQUE INDEX IF NOT EXISTS idx_paid_occurrence ON transactions(recurring_id, recurring_due) WHERE recurring_due IS NOT NULL');
}

/** Old versions only recorded payment dates. Apply their existing oldest-first schedule once. */
export async function backfillInstallments(db: SQLiteDatabase) {
  const loans = await db.getAllAsync<{id:string; first_due:number; paid_count:number}>(
    "SELECT id, first_due, paid_count FROM recurring WHERE kind='emi' AND first_due IS NOT NULL AND paid_count > 0",
  );
  for (const loan of loans) {
    const rows = await db.getAllAsync<{id:string; recurring_due:number|null}>(
      'SELECT id, recurring_due FROM transactions WHERE recurring_id=? ORDER BY date, created_at, rowid', [loan.id]);
    if (rows.some((r) => r.recurring_due != null)) continue;
    const linked = rows.slice(-loan.paid_count);
    for (const [i, row] of linked.entries()) {
      const due = emiDueDate(loan.first_due, loan.paid_count - linked.length + i);
      await db.runAsync('UPDATE transactions SET recurring_due=? WHERE id=?', [due, row.id]);
    }
  }
}
