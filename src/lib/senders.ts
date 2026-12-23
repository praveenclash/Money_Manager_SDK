/** Sender ID matching (pure: no React Native imports, tested by scripts/test-senders.ts). */
import { isPhoneNumberSender, senderCode } from './smsParser';
import type { SmsSenderRule } from '@/store/settings';

const clean = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** "JK-IOBCHN-S" → "IOBCHN", "+91 98765 43210" → "919876543210". */
export function senderKey(addressOrCode: string): string {
  const raw = (addressOrCode || '').trim();
  if (isPhoneNumberSender(raw)) return raw.replace(/\D/g, '');
  return clean(senderCode(raw) ?? raw);
}

export const keyMatches = (key: string, pattern: string) => {
  const p = senderKey(pattern);
  if (p.length < 2) return false;
  // phone numbers: compare the last 10 digits
  if (/^\d+$/.test(p) && /^\d+$/.test(key)) return key.slice(-10) === p.slice(-10);
  return key.includes(p);
};

export function findSenderRule(address: string, rules: SmsSenderRule[], includeDisabled = false): SmsSenderRule | undefined {
  const key = senderKey(address);
  return rules.find((r) => (includeDisabled || r.enabled) && keyMatches(key, r.code));
}

export const isBlockedSender = (address: string, blocked: string[]) => {
  const key = senderKey(address);
  return blocked.some((b) => keyMatches(key, b));
};

