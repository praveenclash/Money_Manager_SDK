import { NativeModule, requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';

export type RawSms = {
  id: string;
  address: string;
  body: string;
  /** epoch ms */
  date: number;
};

type SmsReaderEvents = {
  onSmsReceived: (sms: RawSms) => void;
};

declare class SmsReaderNative extends NativeModule<SmsReaderEvents> {
  isAvailable(): boolean;
  hasReadPermission(): boolean;
  hasReceivePermission(): boolean;
  readInbox(options: { sinceMs: number; limit: number; untilMs?: number; beforeId?: string }): Promise<RawSms[]>;
  configureBackground?(options: BackgroundOptions): void;
  clearNotifications?(): void;
}

/** What the closed-app receiver needs to decide whether to post a notification. */
export type BackgroundOptions = {
  enabled: boolean;
  only: boolean;
  /** Sender keys such as "IOBCHN" or the last digits of a phone number. */
  senders: string[];
  blocked: string[];
  /** Opened when the notification is tapped. */
  openUrl: string;
};

/**
 * null in Expo Go, on iOS and on web: SMS reading needs the Android
 * development / release build that includes this local module.
 */
const native = Platform.OS === 'android' ? requireOptionalNativeModule<SmsReaderNative>('SmsReader') : null;

export const SmsReader = {
  available: !!native,
  hasReadPermission: () => native?.hasReadPermission() ?? false,
  hasReceivePermission: () => native?.hasReceivePermission() ?? false,
  readInbox: (sinceMs: number, limit = 2000, untilMs?: number, beforeId = '0'): Promise<RawSms[]> =>
    native ? native.readInbox({ sinceMs, limit, ...(untilMs != null ? { untilMs, beforeId } : {}) }) : Promise.resolve([]),
  /** Saves the settings for notifications about bank SMS that arrive while the app is closed. */
  configureBackground(options: BackgroundOptions) {
    try {
      native?.configureBackground?.(options);
    } catch (e) {
      console.warn('SmsReader.configureBackground', e);
    }
  },
  /** Removes those notifications once the SMS are imported. */
  clearNotifications() {
    try {
      native?.clearNotifications?.();
    } catch {
      // older native build without this function
    }
  },
  /** Returns an unsubscribe function. */
  onSmsReceived(listener: (sms: RawSms) => void): () => void {
    if (!native) return () => {};
    const sub = native.addListener('onSmsReceived', listener);
    return () => sub.remove();
  },
};
