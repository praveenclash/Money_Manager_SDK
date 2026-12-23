// Run: node --import ./scripts/register-ts.mjs scripts/test-senders.ts
import { findSenderRule, isBlockedSender, senderKey } from '../src/lib/senders.ts';

const rule = (code: string, enabled = true) => ({ id: code, code, label: code, enabled, accountId: null, mode: 'default' as const });
let fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};

eq('key from full header', senderKey('JK-IOBCHN-S'), 'IOBCHN');
eq('key from code', senderKey('iobchn'), 'IOBCHN');
eq('key from phone', senderKey('+91 98765 43210'), '919876543210');
const rules = [rule('JK-IOBCHN-S'), rule('TMB'), rule('9876543210'), rule('HDFC', false)];
eq('other circle same bank', findSenderRule('BV-IOBCHN-S', rules)?.code, 'JK-IOBCHN-S');
eq('partial code matches', findSenderRule('JX-TMBANK-S', rules)?.code, 'TMB');
eq('phone last 10 digits', findSenderRule('+919876543210', rules)?.code, '9876543210');
eq('disabled rule ignored', findSenderRule('VM-HDFCBK-S', rules), undefined);
eq('disabled rule found when asked', findSenderRule('VM-HDFCBK-S', rules, true)?.code, 'HDFC');
eq('no match', findSenderRule('AX-SBIINB-S', rules), undefined);
eq('one-letter pattern never matches', findSenderRule('AX-SBIINB-S', [rule('S')]), undefined);
eq('blocked', isBlockedSender('VK-AMAZON-P', ['amazon']), true);
eq('not blocked', isBlockedSender('VK-IOBCHN-S', ['amazon']), false);
console.log(fail ? `${fail} failed` : 'all passed');
process.exitCode = fail ? 1 : 0;
