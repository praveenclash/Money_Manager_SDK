export type TxnType = 'expense' | 'income' | 'transfer';
export type TxnSource = 'manual' | 'sms' | 'recurring' | 'sheet';
export type PaymentMode = 'upi' | 'card' | 'netbanking' | 'cash' | 'other';

/** Notifications screen: sms = bank SMS read, budget = budget alert, bill / lend = reminders, backup / sheet = sync. */
export type NotifKind = 'sms' | 'budget' | 'bill' | 'lend' | 'backup' | 'sheet';

export type AppNotification = {
  id: string;
  kind: NotifKind;
  title: string;
  body: string | null;
  /** Screen it opens, e.g. /transaction/abc, /budgets, /lent. */
  url: string | null;
  created_at: number;
  read_at: number | null;
  /** Hidden from the list (kept so the same reminder is not added back). */
  deleted_at?: number | null;
};
export type AccountType = 'bank' | 'cash' | 'card' | 'wallet';
export type CategoryType = 'expense' | 'income';
export type Frequency = 'daily' | 'weekly' | 'monthly' | 'yearly';
export type SmsStatus = 'pending' | 'imported' | 'ignored' | 'upcoming' | 'dismissed';

export type Account = {
  shared_limit_id?: string | null;
  /** a card given to someone else: its spends are money they owe you (Money reminders), not your spending */
  used_by?: string | null;
  /** account group it is shown under (null = none) */
  savings_paise?: number;
  group_id?: string | null;
  share_bank_limit?: number;
  debit_last4?: string | null;
  cycle_start?: number | null;
  cycle_end?: number | null;
  statement_day?: number;
  payment_day?: number;
  credit_limit?: number | null;
  card_alerts?: number;
  id: string;
  name: string;
  type: AccountType;
  last4: string | null;
  bank: string | null;
  opening_balance: number;
  color: string;
  icon: string;
  archived: number;
  sms_balance: number | null;
  sms_balance_at: number | null;
  /** The bank SMS that gave sms_balance. */
  sms_balance_hash?: string | null;
  /** 1 = the balance follows the last bank SMS balance (+ entries after it). Not for cards. */
  balance_from_sms?: number;
  created_at: number;
  sort: number;
};

/** Pocket savings: money kept aside, never part of an account balance. */
export type PocketEntry = {
  id: string;
  /** in = got money (from `person`), out = took some out */
  kind: 'in' | 'out';
  amount: number;
  /** who gave it (in) / what it was for (out) */
  person: string | null;
  note: string | null;
  date: number;
  created_at: number;
  /** set = added to the main balance on this account (as income / expense); null = kept aside in the pocket only */
  account_id?: string | null;
};

/** A pocket entry with the name of the account it was added to. */
export type PocketView = PocketEntry & { account_name: string | null };

export type Goal = {
  id: string;
  name: string;
  target: number;
  saved: number;
  icon: string;
  color: string;
  deadline: number | null;
  note: string | null;
  archived: number;
  created_at: number;
};

export type AccountWithBalance = Account & { balance: number };

export type Category = {
  id: string;
  name: string;
  type: CategoryType;
  icon: string;
  color: string;
  sort: number;
  archived: number;
  /** Set for a sub-category (e.g. Bike EMI under EMI & Loans). */
  parent_id: string | null;
};

export type Transaction = {
  card_self?: number;
  card_user_id?: string | null;
  coupon_discount?: number | null;
  coupon_name?: string | null;
  split_id?: string | null;
  id: string;
  type: TxnType;
  amount: number;
  category_id: string | null;
  account_id: string | null;
  to_account_id: string | null;
  date: number;
  note: string | null;
  merchant: string | null;
  payment_mode: PaymentMode;
  cash_review_mode?: PaymentMode | 'unknown' | null;
  source: TxnSource;
  sms_hash: string | null;
  tags: string | null;
  /** Set on the transfer rows of a money reminder (money lent out / got back). */
  lending_id?: string | null;
  /** Set on the payment of a bill / EMI (Mark paid, auto-add, or its bank SMS). */
  recurring_id?: string | null;
  recurring_due?: number | null;
  created_at: number;
  updated_at: number;
};

/** Transaction joined with its category / account for lists. */
export type TxnView = Transaction & {
  card_user_name?: string | null;
  category_name: string | null;
  category_icon: string | null;
  category_color: string | null;
  account_name: string | null;
  to_account_name: string | null;
  account_type?: AccountType | null;
  to_account_type?: AccountType | null;
  /** How many bills / receipts are attached. */
  files?: number;
};

export type AttachmentKind = 'image' | 'pdf' | 'csv' | 'file';

/** A bill / receipt kept with an entry. `path` = file name inside the app's attachments folder. */
export type Attachment = {
  id: string;
  txn_id: string;
  name: string;
  mime: string | null;
  kind: AttachmentKind;
  size: number | null;
  path: string;
  created_at: number;
};

/** An attachment with its entry, for the Bills & receipts screen. */
export type AttachmentView = Attachment & {
  type: TxnType;
  amount: number;
  date: number;
  merchant: string | null;
  note: string | null;
  category_name: string | null;
  category_icon: string | null;
  category_color: string | null;
};

export type Budget = {
  id: string;
  category_id: string | null; // null = overall monthly budget
  amount: number;
  created_at: number;
};

export type BudgetView = Budget & {
  category_name: string | null;
  category_icon: string | null;
  category_color: string | null;
  spent: number;
};

export type Recurring = {
  id: string;
  title: string;
  amount: number;
  type: 'expense' | 'income';
  category_id: string | null;
  account_id: string | null;
  frequency: Frequency;
  next_date: number;
  /** Day of the month it is due (monthly / yearly bills keep it: 31 Jan → 28 Feb → 31 Mar). */
  due_day: number | null;
  remind_days_before: number;
  auto_add: number;
  active: number;
  notification_id: string | null;
  created_at: number;
  /** 'emi' = a loan EMI (the fields below are set); 'bill' = a bill / subscription / salary. */
  kind?: 'bill' | 'emi';
  /** EMI: the loan amount (principal), if known. */
  loan_amount?: number | null;
  /** EMI: yearly interest %, if known. */
  interest_rate?: number | null;
  /** EMI: number of monthly EMIs in all. */
  tenure_months?: number | null;
  /** EMI: EMIs paid so far (marked paid, auto-added, or already paid when it was added). */
  paid_count?: number;
  /** Derived from linked payments, including later EMIs after an older payment is removed. */
  paidDueDates?: number[];
  /** EMI: date of the first EMI. */
  first_due?: number | null;
  /** Reminder time of day, minutes after midnight (540 = 9:00 AM). */
  remind_minute?: number | null;
  /** EMI: the day it was bought / the loan was taken. */
  bought_on?: number | null;
  /** EMI: paid up front (price = loan amount + down payment). */
  down_payment?: number | null;
  /** The lender's SMS sender ID ("LNTFIN") and the loan number's last digits: its SMS are matched to this loan. */
  sms_sender?: string | null;
  sms_ref?: string | null;
};

export type SmsMessage = {
  id: string; // hash of sender + body
  sms_id: string | null;
  address: string;
  body: string;
  date: number;
  status: SmsStatus;
  parsed: string | null; // JSON of SmsDraft / upcoming info
  txn_id: string | null;
  created_at: number;
};

export type MerchantRule = {
  id: string;
  pattern: string;
  category_id: string;
  created_at: number;
};

export type MerchantRuleView = MerchantRule & {
  category_name: string | null;
  category_icon: string | null;
  category_color: string | null;
};

/** Money lent to someone, to collect back (Money reminders). */
export type Lending = {
  split_id?: string | null;
  id: string;
  person: string;
  amount: number;
  /** Got back so far (part payments). */
  returned: number;
  /** Account the money went out of; null = only a note, balances not touched. */
  account_id: string | null;
  note: string | null;
  lent_on: number;
  remind_at: number | null;
  notification_id: string | null;
  settled_at: number | null;
  created_at: number;
};
