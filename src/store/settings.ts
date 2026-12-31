import { create } from 'zustand';
import type { SQLiteDatabase } from 'expo-sqlite';
import type { AccentKey, BarStyle, BodyStrength, BodyStyle, FooterStyle } from '@/theme';
import type { BackupEvery } from '@/lib/backupSchedule';
import type { GoogleUser } from '@/lib/google';
import { saveLocalSession } from '@/db/localOwner';
import type { FontChoice, TextSize } from '@/theme/fonts';

/** A bank / wallet SMS sender the user picked (Settings → SMS → Sender IDs). */
export type SmsSenderRule = {
  id: string;
  /** What the user typed: "JK-IOBCHN-S", "IOBCHN" or "IOB" (matches any sender containing it). */
  code: string;
  /** Name used for the bank / new accounts, e.g. "IOB Savings". */
  label: string;
  enabled: boolean;
  /** Account to use when the SMS has no a/c number we know. */
  accountId: string | null;
  /** default = follow the global "Add automatically" switch. */
  mode: 'default' | 'auto' | 'review';
};

export type Settings = {
  loaded: boolean;
  userName: string;
  currency: string;
  themeMode: 'system' | 'light' | 'dark';
  accent: AccentKey;
  appLock: boolean;
  /** Read bank SMS at all. */
  smsEnabled: boolean;
  /** true → SMS becomes a transaction straight away; false → goes to review queue. */
  smsAutoImport: boolean;
  /** Listen to new SMS while the app is open. */
  smsLiveListen: boolean;
  /** Create a bank account automatically for an unknown a/c number. */
  smsAutoCreateAccounts: boolean;
  /** Last inbox scan time (ms). */
  smsLastScan: number;
  /** First scan goes back this many days. */
  smsHistoryDays: number;
  /** "lendingId:txnId" incomes the user said are not money back for that money reminder (no suggestion again). */
  lendSkipped: string[];
  /** Provident fund: EPF interest rate % a year, UAN shown on the PF screen, birth year / retirement age / yearly hike for the projection. */
  pfRate: number;
  pfUan: string;
  pfBirthYear: number;
  pfRetireAge: number;
  pfHike: number;
  /** one-time SMS repairs already run (1 = loan notices taken out of Activity) */
  smsRepair: number;
  /** all = any bank SMS we recognise; only = just the sender IDs in smsSenders. */
  smsSenderMode: 'all' | 'only';
  smsSenders: SmsSenderRule[];
  /** Sender IDs that are never read. */
  smsBlocked: string[];
  /** Notification when a bank SMS is imported (and, in the APK, when one arrives while the app is closed). */
  smsNotify: boolean;
  budgetAlerts: boolean;
  dailyReminder: boolean;
  reminderHour: number;
  reminderNotificationId: string;
  monthStartDay: number;
  hideAmounts: boolean;
  /** Top bars + hero cards. */
  headerStyle: BarStyle;
  headerColor: string;
  /** Bottom tab bar. */
  footerStyle: FooterStyle;
  footerColor: string;
  /** Any colour for the 'custom' theme. */
  accentColor: string;
  /** Screen background. */
  bodyStyle: BodyStyle;
  bodyColor: string;
  /** How strongly the body colour shows (tint / custom). */
  bodyStrength: BodyStrength;
  /** App font (Appearance → Font style). */
  fontStyle: FontChoice;
  /** Text size scale. */
  textSize: TextSize;
  /** User has swiped an Activity row once (hides the "swipe left" tip). */
  swipeTipSeen: boolean;
  /** Signed-in Google account (app login). */
  authUser: GoogleUser | null;
  /** User chose to use the app without signing in. */
  authSkipped: boolean;
  /** Upload a backup to Google Drive on the schedule below. */
  driveAutoBackup: boolean;
  /** Auto backup schedule (src/lib/backupSchedule.ts): how often, which weekday / date, what time. */
  driveBackupEvery: BackupEvery;
  /** 0 = Sunday … 6 = Saturday. */
  driveBackupWeekday: number;
  /** 1–28, or 0 = last day of the month. */
  driveBackupMonthDay: number;
  driveBackupHour: number;
  driveBackupMinute: number;
  driveLastBackup: number;
  /** Drive backup file's modifiedTime as this phone last wrote / restored it. A different value = another phone (or an earlier install) wrote it. */
  driveSeenModified: string;
  /** modifiedTime of a Drive backup we already offered to restore (asked once, auto backup stays paused). */
  driveAskedFor: string;
  /** Google Sheets sync (Apps Script /exec link or a shared sheet link). */
  sheetUrl: string;
  sheetSecret: string;
  /** Send app data to the sheet (Apps Script links only). */
  sheetSend: boolean;
  /** Add new rows typed in the sheet as transactions. */
  sheetPull: boolean;
  /** Auto refresh every N minutes; 0 = only when tapped. */
  sheetIntervalMin: number;
  sheetLastSync: number;
  sheetLastStatus: string;
  sheetLastOk: boolean;
  /** Battery saver: no background SMS alerts, no timers, no haptics / glow. */
  batterySaver: boolean;
  /** Turn the saver on by itself while the phone's own Battery Saver is on. */
  batterySaverAuto: boolean;
};

const DEFAULTS: Omit<Settings, 'loaded'> = {
  userName: '',
  currency: '₹',
  themeMode: 'system',
  accent: 'teal',
  appLock: false,
  smsEnabled: true,
  smsAutoImport: true,
  smsLiveListen: true,
  smsAutoCreateAccounts: true,
  smsLastScan: 0,
  smsHistoryDays: 60,
  lendSkipped: [],
  pfRate: 8.25,
  pfUan: '',
  pfBirthYear: 0,
  pfRetireAge: 58,
  pfHike: 5,
  smsRepair: 0,
  smsSenderMode: 'all',
  smsSenders: [],
  smsBlocked: [],
  smsNotify: true,
  budgetAlerts: true,
  dailyReminder: false,
  reminderHour: 21,
  reminderNotificationId: '',
  monthStartDay: 1,
  hideAmounts: false,
  headerStyle: 'glass',
  headerColor: '#2563EB',
  footerStyle: 'glass',
  footerColor: '#0F172A',
  accentColor: '#7C3AED',
  bodyStyle: 'soft',
  bodyColor: '#2563EB',
  bodyStrength: 'medium',
  fontStyle: 'system',
  textSize: 'default',
  swipeTipSeen: false,
  authUser: null,
  authSkipped: false,
  driveAutoBackup: true,
  driveBackupEvery: 'daily',
  driveBackupWeekday: 1,
  driveBackupMonthDay: 1,
  driveBackupHour: 2,
  driveBackupMinute: 0,
  driveLastBackup: 0,
  driveSeenModified: '',
  driveAskedFor: '',
  sheetUrl: '',
  sheetSecret: '',
  sheetSend: true,
  sheetPull: true,
  sheetIntervalMin: 0,
  sheetLastSync: 0,
  sheetLastStatus: '',
  sheetLastOk: true,
  batterySaver: false,
  batterySaverAuto: true,
};

type SettingKey = keyof typeof DEFAULTS;

type Store = Settings & {
  signIn: (db: SQLiteDatabase, user: GoogleUser, verified: boolean) => Promise<void>;
  load: (db: SQLiteDatabase) => Promise<void>;
  set: <K extends SettingKey>(db: SQLiteDatabase, key: K, value: Settings[K]) => Promise<void>;
};

export const useSettings = create<Store>((set) => ({
  ...DEFAULTS,
  loaded: false,
  async load(db) {
    const rows = await db.getAllAsync<{ key: string; value: string | null }>('SELECT key, value FROM settings');
    const next: Partial<Settings> = {};
    for (const r of rows) {
      if (!(r.key in DEFAULTS) || r.value == null) continue;
      try {
        (next as Record<string, unknown>)[r.key] = JSON.parse(r.value);
      } catch {
        // ignore corrupt value → default stays
      }
    }
    set({ ...DEFAULTS, ...next, loaded: true });
  },
  async signIn(db, user, verified) {
    await saveLocalSession(db, user, verified);
    set({ authUser: user });
  },
  async set(db, key, value) {
    if (key === 'authUser') {
      const user = value as GoogleUser | null;
      await saveLocalSession(db, user);
      set({ authUser: user });
      return;
    }
    set({ [key]: value } as Partial<Settings>);
    await db.runAsync('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [
      key,
      JSON.stringify(value),
    ]);
  },
}));

/** Read settings outside React (import pipeline, notifications). */
export const getSettings = () => useSettings.getState();
