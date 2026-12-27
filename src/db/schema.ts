import type { SQLiteDatabase } from 'expo-sqlite';
import { randomUUID } from 'expo-crypto';

const DB_VERSION = 11;

/** v2: savings goals, account order, and ids of sheet rows the user deleted (so a refresh does not bring them back). */
const SCHEMA_V2 = `
ALTER TABLE accounts ADD COLUMN sort INTEGER NOT NULL DEFAULT 0;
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
ALTER TABLE categories ADD COLUMN parent_id TEXT;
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

export async function migrateDb(db: SQLiteDatabase) {
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  const current = row?.user_version ?? 0;
  if (current >= DB_VERSION) return;

  if (current === 0) {
    await db.execAsync(SCHEMA_V1);
    await seedDefaults(db);
  }
  if (current < 2) await db.execAsync(SCHEMA_V2);
  if (current < 3) {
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

  await db.execAsync(`PRAGMA user_version = ${DB_VERSION}`);
}
