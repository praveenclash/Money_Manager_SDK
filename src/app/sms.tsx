import React, { useMemo, useState } from 'react';
import { Linking, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { useTheme, withAlpha } from '@/theme';
import { useSettings } from '@/store/settings';
import { useDbQuery } from '@/hooks/useDbQuery';
import { listAccounts, listCategories, listSms, setSmsStatus, smsCounts } from '@/db/repo';
import type { SmsMessage, Transaction } from '@/db/types';
import { classifySms } from '@/lib/smsParser';
import {
  acceptAllPending,
  acceptPendingSms,
  linkPendingSms,
  markUpcomingPaid,
  processSmsBatch,
  requestSmsPermission,
  scanInbox,
  senderDecision,
  skipReasonText,
  smsSupported,
  useSmsPermission,
  type SmsDraft,
  type UpcomingInfo,
} from '@/lib/smsImport';
import { saveBill } from '@/lib/recurring';
import { checkBudgetAlerts, ensureNotificationPermission } from '@/lib/notify';
import { Button, Card, Chip, ChipRow, EmptyState, Icon, IconCircle, Input, Row, Screen, SectionTitle, Segmented, SwitchRow, T, toast } from '@/components/ui';
import { useMoney } from '@/components/finance';
import { DateRangeField } from '@/components/Calendar';

type Tab = 'pending' | 'upcoming' | 'imported';

export default function SmsScreen() {
  const t = useTheme();
  const db = useSQLiteContext();
  const { fmt } = useMoney();
  const moneyBackText = (r: { amount: number; person: string; left: number }) =>
    r.left > 0.005 ? `Got ${fmt(r.amount)} back from ${r.person} · ${fmt(r.left)} still due` : `${r.person} paid back in full 🎉`;
  const s = useSettings();
  const granted = useSmsPermission((x) => x.granted);
  const supported = smsSupported();
  // Home's auto-debit card opens the Upcoming tab
  const params = useLocalSearchParams<{ tab?: string }>();
  const [tab, setTab] = useState<Tab>(params.tab === 'upcoming' ? 'upcoming' : 'pending');
  const [busy, setBusy] = useState(false);
  const [paste, setPaste] = useState('');
  const [sender, setSender] = useState('JK-IOBCHN-S');
  const [rangeFrom, setRangeFrom] = useState(() => dayjs().subtract(30, 'day').startOf('day').valueOf());
  const [rangeTo, setRangeTo] = useState(() => dayjs().startOf('day').valueOf());

  const { data } = useDbQuery(
    async (db) => {
      const [counts, list, cats, accs] = await Promise.all([smsCounts(db), listSms(db, tab === 'imported' ? ['imported'] : [tab], 200), listCategories(db), listAccounts(db)]);
      // entries a pending SMS may duplicate ("Possible duplicate" choices)
      const dupIds = [...new Set(list.flatMap((m) => (JSON.parse(m.parsed ?? '{}') as SmsDraft).dupOf ?? []))];
      const dupTxns = dupIds.length
        ? await db.getAllAsync<Transaction>(`SELECT * FROM transactions WHERE sms_hash IS NULL AND id IN (${dupIds.map(() => '?').join(',')})`, dupIds)
        : [];
      return { counts, list, cats, cards: accs.filter((a) => a.type === 'card'), dupById: new Map(dupTxns.map((x) => [x.id, x])) };
    },
    [tab],
    null,
  );
  const catById = useMemo(() => new Map((data?.cats ?? []).map((c) => [c.id, c])), [data]);

  const report = (r: Awaited<ReturnType<typeof processSmsBatch>> | null) => {
    if (!r) return toast('SMS reading is off or not permitted', 'error');
    toast(
      `Scanned ${r.scanned}: ${r.added} added${r.matched ? `, ${r.matched} matched your entries` : ''}${r.repaid ? `, ${r.repaid} money back` : ''}, ${r.pending} to review, ${r.upcoming} upcoming`,
      r.added || r.pending || r.matched || r.repaid ? 'success' : 'info',
    );
    if (r.added) checkBudgetAlerts(db).catch(() => {});
  };

  const grant = async () => {
    const ok = await requestSmsPermission();
    if (!ok) {
      toast('Permission denied. Enable SMS in app settings.', 'error');
      Linking.openSettings();
      return;
    }
    if (!s.smsEnabled) await s.set(db, 'smsEnabled', true);
    setBusy(true);
    try {
      report(await scanInbox(db, { full: true }));
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const rescan = async (days?: number) => {
    setBusy(true);
    try {
      report(await scanInbox(db, { full: true, days }));
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const readRange = async () => {
    const from = Math.min(rangeFrom, rangeTo);
    const to = dayjs(Math.max(rangeFrom, rangeTo)).add(1, 'day').startOf('day').valueOf();
    setBusy(true);
    try {
      report(await scanInbox(db, { from, to }));
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const decision = paste.trim() ? senderDecision(sender) : null;
  const preview = paste.trim() ? (decision && !decision.allowed ? ({ status: 'ignore', reason: decision.reason } as const) : classifySms(sender, paste, { trusted: !!decision?.rule })) : null;
  const senderSummary =
    s.smsSenderMode === 'only'
      ? `Only ${s.smsSenders.filter((r) => r.enabled).length} sender ID(s) are read`
      : `All bank SMS${s.smsSenders.length ? ` · ${s.smsSenders.length} custom` : ''}${s.smsBlocked.length ? ` · ${s.smsBlocked.length} blocked` : ''}`;

  const importPasted = async () => {
    const r = await processSmsBatch(db, [{ id: `paste-${Date.now()}`, address: sender, body: paste.trim(), date: 0 }]);
    if (r.duplicates) toast('This SMS was already imported', 'info');
    else report(r);
    if (r.added || r.pending || r.upcoming) setPaste('');
  };

  return (
    <Screen>
      {/* Status */}
      <Card style={{ gap: 10 }}>
        <View style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }}>
          <IconCircle icon={supported && granted ? 'message-check' : 'message-lock'} color={supported && granted ? t.income : t.warning} size={48} />
          <View style={{ flex: 1 }}>
            <T v="h2">{!supported ? 'Not available in this build' : granted ? 'Reading bank SMS' : 'Permission needed'}</T>
            <T v="small">
              {!supported
                ? 'SMS auto-read works in the Android app build (npm run android / EAS). Use paste below to test.'
                : granted
                  ? s.smsLastScan
                    ? `Last synced ${dayjs(s.smsLastScan).format('D MMM, h:mm A')}`
                    : 'Not synced yet'
                  : 'Allow SMS access to auto-add debits & credits. SMS stay on this phone.'}
            </T>
          </View>
        </View>
        {supported && !granted ? <Button title="Allow SMS access" icon="shield-check" variant="gradient" onPress={grant} loading={busy} /> : null}
        {supported && granted ? (
          <>
            <Button title="Sync now" icon="sync" onPress={() => rescan()} loading={busy} />
            <T v="small">Re-scan history (duplicates are skipped):</T>
            <ChipRow>
              {[7, 30, 60, 90, 180, 365].map((d) => (
                <Chip key={d} label={`${d} days`} onPress={() => rescan(d)} />
              ))}
            </ChipRow>
          </>
        ) : null}
      </Card>

      <Card style={{ gap: 0 }}>
        <Row icon="card-account-details-outline" title="Sender IDs" subtitle={senderSummary} onPress={() => router.push('/sms-senders')} />
      </Card>

      {supported && granted ? (
        <Card style={{ gap: 10 }}>
          <SectionTitle title="Read SMS for a date range" />
          <T v="small">Pick any From → To dates. Already added SMS are skipped, so it is safe to repeat.</T>
          <DateRangeField
            from={rangeFrom}
            to={rangeTo}
            maxDate={dayjs().endOf('day').valueOf()}
            onChange={(a, b) => {
              setRangeFrom(a);
              setRangeTo(b);
            }}
          />
          <Button title={`Read ${Math.abs(dayjs(rangeTo).diff(dayjs(rangeFrom), 'day')) + 1} days of SMS`} icon="calendar-search" variant="secondary" loading={busy} onPress={readRange} />
        </Card>
      ) : null}

      <Card style={{ gap: 0 }}>
        <SwitchRow icon="message-processing-outline" title="Read bank SMS" value={s.smsEnabled} onChange={(v) => s.set(db, 'smsEnabled', v)} />
        <SwitchRow
          icon="lightning-bolt-outline"
          title="Add automatically"
          subtitle={s.smsAutoImport ? 'New debits / credits become transactions directly' : 'New SMS wait in Review for your OK'}
          value={s.smsAutoImport}
          onChange={(v) => s.set(db, 'smsAutoImport', v)}
        />
        <SwitchRow icon="access-point" title="Live listen while app is open" value={s.smsLiveListen} onChange={(v) => s.set(db, 'smsLiveListen', v)} />
        <SwitchRow
          icon="bell-badge-outline"
          title="Notify me for new SMS"
          subtitle="A notification when a bank SMS is added or needs review, even when the app is closed"
          value={s.smsNotify}
          onChange={async (v) => {
            await s.set(db, 'smsNotify', v);
            if (v && !(await ensureNotificationPermission())) toast('Allow notifications for Money Manager in phone settings', 'info');
          }}
        />
        <SwitchRow
          icon="bank-plus"
          title="Auto-create bank accounts"
          subtitle="Unknown a/c like XX0327 becomes a new account"
          value={s.smsAutoCreateAccounts}
          onChange={(v) => s.set(db, 'smsAutoCreateAccounts', v)}
        />
      </Card>

      <Segmented
        value={tab}
        onChange={setTab}
        options={[
          { key: 'pending', label: `Review (${data?.counts.pending ?? 0})` },
          { key: 'upcoming', label: `Upcoming (${data?.counts.upcoming ?? 0})` },
          { key: 'imported', label: `Added (${data?.counts.imported ?? 0})` },
        ]}
      />

      {tab === 'pending' && (data?.list.length ?? 0) > 1 ? (
        <Button
          title={`Add all ${data?.list.length}`}
          icon="check-all"
          variant="secondary"
          onPress={async () => {
            const n = await acceptAllPending(db, data!.list);
            toast(
              [
                n.added || !n.repaid ? `${n.added} added` : '',
                n.repaid ? `${n.repaid} money back on Money reminders` : '',
                n.linked ? `${n.linked} matched your entries` : '',
                n.skipped ? `${n.skipped} left for review` : '',
              ]
                .filter(Boolean)
                .join(' · '),
              n.skipped ? 'info' : 'success',
            );
            checkBudgetAlerts(db).catch(() => {});
          }}
        />
      ) : null}

      {data?.list.length === 0 ? (
        <EmptyState
          icon={tab === 'pending' ? 'inbox-outline' : tab === 'upcoming' ? 'calendar-check' : 'message-outline'}
          title={tab === 'pending' ? 'Nothing to review' : tab === 'upcoming' ? 'No upcoming auto-debits' : 'No SMS imported yet'}
          subtitle={tab === 'pending' && s.smsAutoImport ? 'Auto-add is on, so bank SMS go straight to transactions.' : undefined}
        />
      ) : null}

      {data?.list.map((m) =>
        tab === 'upcoming' ? (
          renderUpcoming(m)
        ) : (
          renderSms(m)
        ),
      )}

      {/* Paste */}
      <Card style={{ gap: 10 }}>
        <SectionTitle title="Paste a bank SMS" />
        <T v="small">Works everywhere (also iPhone / Expo Go). Long-press the SMS → Copy → paste here.</T>
        <Input label="Sender" value={sender} onChangeText={setSender} autoCapitalize="characters" />
        <Input placeholder="Rs.390.00 Credited to SB-xxx0327 AcBal:1111.00 ..." value={paste} onChangeText={setPaste} multiline style={{ minHeight: 90, textAlignVertical: 'top' }} />
        {preview ? (
          <View style={{ backgroundColor: t.cardAlt, borderRadius: 12, padding: 12, gap: 4 }}>
            {preview.status === 'txn' ? (
              <>
                <T v="label" color={preview.txn.kind === 'credit' ? t.income : t.expense}>
                  {preview.txn.kind === 'credit' ? 'Credit' : 'Debit'} {fmt(preview.txn.amount)}
                </T>
                <T v="small">
                  {[
                    preview.txn.merchant && `Merchant: ${preview.txn.merchant}`,
                    preview.txn.accountTail && `A/c: ••${preview.txn.accountTail}`,
                    preview.txn.balance != null && `Bal: ${fmt(preview.txn.balance)}`,
                    preview.txn.bank && `Bank: ${preview.txn.bank}`,
                    `Mode: ${preview.txn.mode}`,
                  ]
                    .filter(Boolean)
                    .join('  ·  ')}
                </T>
              </>
            ) : preview.status === 'upcoming' ? (
              <T v="label" color={t.warning}>
                Upcoming auto-debit {fmt(preview.amount)} {preview.merchant ? `· ${preview.merchant}` : ''}
              </T>
            ) : (
              <T v="label" color={t.textMuted}>
                Skipped: {skipReasonText(preview.reason)}
              </T>
            )}
          </View>
        ) : null}
        <Button title="Import this SMS" icon="tray-arrow-down" disabled={!preview || preview.status === 'ignore'} onPress={importPasted} />
      </Card>

      <Card style={{ gap: 6, backgroundColor: withAlpha(t.transfer, 0.08) }}>
        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
          <Icon name="shield-lock-outline" color={t.transfer} size={18} />
          <T v="label">Privacy</T>
        </View>
        <T v="small">
          SMS are read on this phone only — nothing is uploaded. OTPs, promos and personal chats are skipped and never stored. Only bank alerts with an amount are kept.
        </T>
      </Card>
    </Screen>
  );

  function renderSms(m: SmsMessage) {
    const catName = (id?: string | null) => catById.get(id ?? '')?.name;
    const d = JSON.parse(m.parsed ?? '{}') as SmsDraft;
    const color = d.type === 'income' ? t.income : t.expense;
    const dups = (d.dupOf ?? []).map((x) => data?.dupById.get(x)).filter((x): x is Transaction => !!x);
    return (
      <Card key={m.id} style={{ gap: 8 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <IconCircle icon={d.type === 'income' ? 'arrow-down-bold' : 'arrow-up-bold'} color={color} size={38} />
          <View style={{ flex: 1 }}>
            <T v="label">{d.merchant || (d.type === 'income' ? 'Money received' : 'Payment')}</T>
            <T v="small">{[catName(d.category_id), d.bank, d.accountTail ? `••${d.accountTail}` : null, dayjs(m.date).format('D MMM, h:mm A')].filter(Boolean).join(' · ')}</T>
          </View>
          <T v="h2" color={color}>
            {d.currency && tab === 'pending' ? `${d.currency} ${s.hideAmounts ? '••' : d.amount}` : fmt(d.type === 'income' ? d.amount : -d.amount, { sign: d.type === 'income' })}
          </T>
        </View>
        <T v="tiny" numberOfLines={3}>
          {m.address}: {s.hideAmounts ? 'SMS text hidden' : m.body || '(restored from backup · SMS text is not kept in backups)'}
        </T>
        {tab === 'pending' && d.needsAccount && d.type === 'transfer' && d.account_id && !d.to_account_id && data?.cards.length ? (
          <View style={{ gap: 6 }}>
            <T v="small">Credit card bill paid. Which card?</T>
            <ChipRow>
              {data.cards.map((c) => (
                <Chip
                  key={c.id}
                  label={`${c.name}${c.last4 ? ` ••${c.last4.slice(-4)}` : ''}`}
                  icon="credit-card-outline"
                  onPress={async () => {
                    try {
                      await acceptPendingSms(db, m, { to_account_id: c.id });
                      toast(`Card bill paid · ${c.name}`);
                    } catch (e) {
                      toast((e as Error).message, 'error');
                    }
                  }}
                />
              ))}
            </ChipRow>
          </View>
        ) : tab === 'pending' && d.needsAccount ? <T v="small">Several accounts match. Tap Edit and choose the right account.</T> : null}
        {tab === 'pending' && d.currency ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, padding: 10, borderRadius: 12, backgroundColor: withAlpha(t.warning, 0.12) }}>
            <Icon name="currency-usd" size={16} color={t.warning} />
            <T v="small" style={{ flex: 1 }}>
              Spent in {d.currency}. Tap Edit and enter the ₹ amount from your card statement.
            </T>
          </View>
        ) : null}
        {tab === 'imported' && d.matched ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Icon name="link-variant" size={14} color={t.income} />
            <T v="tiny" color={t.income}>
              Matched the entry you added, so it was not added twice
            </T>
          </View>
        ) : null}
        {tab === 'pending' && dups.length ? (
          <View style={{ gap: 6, padding: 10, borderRadius: 12, backgroundColor: withAlpha(t.warning, 0.12) }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Icon name="content-duplicate" size={16} color={t.warning} />
              <T v="label" style={{ flex: 1 }}>
                Possible duplicate
              </T>
            </View>
            <T v="small">You already added {dups.length} entries with this amount. Is this SMS one of them?</T>
            {dups.some(x => x.cash_review_mode) && (
              <T v="small">An earlier entry uses Cash. Link it only if this bank payment was the same purchase or deposit. Linking moves it to the bank account.</T>
            )}
            {dups.map((x) => (
              <Button
                key={x.id}
                title={`Same as ${x.merchant || x.note || catName(x.category_id) || 'entry'} · ${dayjs(x.date).format('D MMM, h:mm A')}`}
                icon="link-variant"
                small
                variant="secondary"
                onPress={async () => {
                  try {
                    await linkPendingSms(db, m, x.id);
                    toast('Linked to your entry');
                  } catch (e) {
                    toast((e as Error).message, 'error');
                  }
                }}
              />
            ))}
          </View>
        ) : null}
        {tab === 'pending' ? (
          <View style={{ flexDirection: 'row', gap: 8 }}>
            {d.currency || d.needsAccount ? null : (
              <Button
                title={d.dupOf?.length ? 'Add as new' : 'Add'}
                icon="check"
                small
                style={{ flex: 1 }}
                onPress={async () => {
                  try {
                    const r = await acceptPendingSms(db, m, {}, { addNew: !!d.dupOf?.length });
                    toast(r.repaid ? moneyBackText(r.repaid) : r.linked ? 'Matched the entry you added' : 'Added');
                  } catch (e) {
                    toast((e as Error).message, 'error');
                  }
                }}
              />
            )}
            <Button
              title="Edit"
              icon="pencil"
              small
              variant="secondary"
              style={{ flex: 1 }}
              onPress={() => router.push({ pathname: '/transaction/new', params: { sms: m.id } })}
            />
            <Button title="Ignore" icon="close" small variant="danger" style={{ flex: 1 }} onPress={() => setSmsStatus(db, m.id, 'ignored')} />
          </View>
        ) : m.txn_id ? (
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Button title="Open transaction" small variant="ghost" style={{ flex: 1 }} onPress={() => router.push({ pathname: '/transaction/[id]', params: { id: m.txn_id! } })} />
            <Button title="Move to…" icon="swap-horizontal" small variant="secondary" style={{ flex: 1 }} onPress={() => router.push({ pathname: '/move', params: { txn: m.txn_id! } })} />
          </View>
        ) : null}
      </Card>
    );
  }

  function renderUpcoming(m: SmsMessage) {
    const u = JSON.parse(m.parsed ?? '{}') as UpcomingInfo;
    return (
      <Card key={m.id} style={{ gap: 8 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <IconCircle icon="calendar-alert" color={t.warning} size={38} />
          <View style={{ flex: 1 }}>
            <T v="label">{u.merchant ?? 'Auto-debit'}</T>
            <T v="small">{[u.bank, u.accountTail ? `••${u.accountTail}` : null, u.dueDate ? `due ${dayjs(u.dueDate).format('D MMM')}` : null].filter(Boolean).join(' · ')}</T>
          </View>
          <T v="h2">{fmt(u.amount)}</T>
        </View>
        <T v="tiny" numberOfLines={3}>
          {s.hideAmounts ? 'SMS text hidden' : m.body || '(restored from backup · SMS text is not kept in backups)'}
        </T>
        <Button
          title="Paid · add to Activity"
          icon="check-circle-outline"
          small
          onPress={async () => {
            try {
              const r = await markUpcomingPaid(db, m);
              toast(r.linked ? 'Matched an existing payment in Activity' : `${fmt(u.amount)} added to Activity`);
            } catch (error) {
              toast((error as Error).message, 'error');
            }
          }}
        />
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Button
            title="Make monthly bill"
            icon="calendar-plus"
            small
            variant="secondary"
            style={{ flex: 1 }}
            onPress={async () => {
              const expense = (data?.cats ?? []).find((c) => c.name === 'Subscriptions');
              await saveBill(db, {
                title: u.merchant ?? 'Auto-debit',
                amount: u.amount,
                next_date: dayjs(u.dueDate ?? m.date).add(u.dueDate ? 0 : 1, 'month').hour(9).valueOf(),
                frequency: 'monthly',
                category_id: expense?.id ?? null,
                remind_days_before: 1,
              });
              await setSmsStatus(db, m.id, 'dismissed');
              toast('Bill reminder created');
            }}
          />
          <Button title="Dismiss" small variant="secondary" style={{ flex: 1 }} onPress={() => setSmsStatus(db, m.id, 'dismissed')} />
        </View>
      </Card>
    );
  }
}
