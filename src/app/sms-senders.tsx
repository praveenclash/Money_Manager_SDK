import React, { useState } from 'react';
import { Pressable, Switch, View } from 'react-native';
import { Text } from '@/components/AppText';
import { useSQLiteContext } from 'expo-sqlite';
import { randomUUID } from 'expo-crypto';
import dayjs from 'dayjs';
import { useTheme, withAlpha } from '@/theme';
import { useSettings, type SmsSenderRule } from '@/store/settings';
import { useDbQuery } from '@/hooks/useDbQuery';
import { listAccounts } from '@/db/repo';
import { bankFromSms } from '@/lib/smsParser';
import { discoverSenders, findSenderRule, isBlockedSender, senderKey, smsSupported, useSmsPermission, type FoundSender } from '@/lib/smsImport';
import { Button, Card, Chip, ChipRow, EmptyState, Icon, IconCircle, Input, Screen, SectionTitle, Segmented, Sheet, SwitchRow, T, tapFeedback, toast } from '@/components/ui';

const MODE_LABEL: Record<SmsSenderRule['mode'], string> = { default: 'Main setting', auto: 'Add automatically', review: 'Ask me first' };

const newRule = (code = '', label = ''): SmsSenderRule => ({ id: randomUUID(), code, label, enabled: true, accountId: null, mode: 'default' });

export default function SmsSenders() {
  const t = useTheme();
  const db = useSQLiteContext();
  const s = useSettings();
  const granted = useSmsPermission((x) => x.granted);
  const [draft, setDraft] = useState<SmsSenderRule | null>(null);
  const [found, setFound] = useState<FoundSender[] | null>(null);
  const [finding, setFinding] = useState(false);
  const [findDays, setFindDays] = useState(90);
  const [blockInput, setBlockInput] = useState('');
  const { data: accounts } = useDbQuery((db) => listAccounts(db), [], []);

  const rules = s.smsSenders;
  const enabledCount = rules.filter((r) => r.enabled).length;
  const accountName = (id: string | null) => (id ? (accounts.find((a) => a.id === id)?.name ?? 'Deleted account') : 'By a/c number in SMS');

  const saveRules = (next: SmsSenderRule[]) => s.set(db, 'smsSenders', next);

  const saveDraft = async () => {
    if (!draft) return;
    const key = senderKey(draft.code);
    if (key.length < 2) return toast('Type a sender ID, e.g. IOBCHN', 'error');
    const clash = rules.find((r) => r.id !== draft.id && senderKey(r.code) === key);
    if (clash) return toast(`"${clash.label || clash.code}" already uses this sender ID`, 'error');
    const rule = { ...draft, code: draft.code.trim().toUpperCase(), label: draft.label.trim() || bankFromSms(draft.code, '') || key };
    const exists = rules.some((r) => r.id === rule.id);
    await saveRules(exists ? rules.map((r) => (r.id === rule.id ? rule : r)) : [...rules, rule]);
    // a sender the user adds should not stay blocked
    if (isBlockedSender(rule.code, s.smsBlocked)) await s.set(db, 'smsBlocked', s.smsBlocked.filter((b) => senderKey(b) !== key));
    setDraft(null);
    toast(exists ? 'Sender ID updated' : `${rule.label} added`);
  };

  const removeDraft = async () => {
    if (!draft) return;
    await saveRules(rules.filter((r) => r.id !== draft.id));
    setDraft(null);
    toast('Sender ID removed');
  };

  const find = async (days = findDays) => {
    setFindDays(days);
    setFinding(true);
    try {
      setFound(await discoverSenders(db, days));
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setFinding(false);
    }
  };

  const block = async (code: string) => {
    const key = senderKey(code);
    if (key.length < 2) return toast('Type a sender ID to block', 'error');
    if (s.smsBlocked.some((b) => senderKey(b) === key)) return toast('Already blocked', 'info');
    await s.set(db, 'smsBlocked', [...s.smsBlocked, code.trim().toUpperCase()]);
    setBlockInput('');
    toast(`${key} blocked — its SMS will not be read`);
  };

  const canScanInbox = smsSupported() && granted;
  const draftKey = draft ? senderKey(draft.code) : '';

  return (
    <Screen>
      {/* What is a sender ID */}
      <Card style={{ gap: 10 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <IconCircle icon="card-account-details-outline" color={t.primary} size={44} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <T v="h2">What is a sender ID?</T>
            <T v="small">The name shown on top of a bank SMS. The middle part is what matters.</T>
          </View>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 2, backgroundColor: t.cardAlt, borderRadius: 14, paddingVertical: 12 }}>
          <Text style={{ fontSize: 18, fontWeight: '600', color: t.textFaint, fontVariant: ['tabular-nums'] }}>JK-</Text>
          <Text style={{ fontSize: 18, fontWeight: '800', color: t.primary, backgroundColor: t.primarySoft, paddingHorizontal: 6, borderRadius: 6 }}>IOBCHN</Text>
          <Text style={{ fontSize: 18, fontWeight: '600', color: t.textFaint }}>-S</Text>
        </View>
        <T v="tiny" style={{ textAlign: 'center' }}>
          JK / JX / BV change by telecom circle, so “IOBCHN” matches all of them. Typing just “IOB” matches every IOB sender.
        </T>
      </Card>

      {/* Mode */}
      <Card style={{ gap: 10 }}>
        <SectionTitle title="Which SMS to read" />
        <Segmented
          value={s.smsSenderMode}
          onChange={(v) => s.set(db, 'smsSenderMode', v)}
          options={[
            { key: 'all', label: 'All bank SMS' },
            { key: 'only', label: 'Only my sender IDs' },
          ]}
        />
        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'flex-start' }}>
          <Icon name="information-outline" size={16} color={t.textMuted} />
          <T v="small" style={{ flex: 1 }}>
            {s.smsSenderMode === 'all'
              ? 'Any SMS that looks like a bank debit / credit is read. Your sender IDs below can still set a name, account or review mode.'
              : 'Only SMS from the sender IDs below are read. Everything else is skipped — best when you want full control.'}
          </T>
        </View>
        {s.smsSenderMode === 'only' && enabledCount === 0 ? (
          <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center', backgroundColor: withAlpha(t.warning, 0.14), borderRadius: 14, padding: 10 }}>
            <Icon name="alert-outline" size={18} color={t.warning} />
            <T v="small" color={t.text} style={{ flex: 1 }}>
              No sender IDs turned on yet, so no SMS will be read. Add one below.
            </T>
          </View>
        ) : null}
      </Card>

      {/* My sender IDs */}
      <Card style={{ gap: 4 }}>
        <SectionTitle title={`My sender IDs${rules.length ? ` (${enabledCount}/${rules.length} on)` : ''}`} action="Add" onAction={() => setDraft(newRule())} />
        {rules.length === 0 ? (
          <EmptyState icon="message-badge-outline" title="No sender IDs yet" subtitle="Add your bank’s sender ID, or use “Find in my SMS” below to pick from your inbox." action="Add sender ID" onAction={() => setDraft(newRule())} />
        ) : (
          rules.map((r) => renderRule(r))
        )}
      </Card>

      {/* Discover */}
      <Card style={{ gap: 10 }}>
        <SectionTitle title="Find in my SMS" />
        <T v="small">
          {canScanInbox ? 'Lists every sender in your inbox with how many money SMS it sent. Tap Add for the ones to read.' : 'Shows senders of bank SMS already saved in the app. Reading the full inbox needs the Android app build with SMS permission.'}
        </T>
        <ChipRow>
          {[30, 90, 180, 365].map((d) => (
            <Chip key={d} label={`Last ${d} days`} selected={found != null && findDays === d} onPress={() => find(d)} />
          ))}
        </ChipRow>
        {found == null ? <Button title="Find senders" icon="magnify" variant="gradient" loading={finding} onPress={() => find()} /> : null}
        {finding && found ? <T v="small">Reading…</T> : null}
        {found?.length === 0 ? <T v="small">No senders found in this period.</T> : null}
        {found?.map((f) => renderFound(f))}
      </Card>

      {/* Blocked */}
      <Card style={{ gap: 10 }}>
        <SectionTitle title="Blocked senders" />
        <T v="small">SMS from these are never read, even if they look like a bank alert (e.g. shopping apps, loan apps).</T>
        {s.smsBlocked.length ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {s.smsBlocked.map((b) => (
              <Chip key={b} label={b} icon="close-circle" color={t.danger} onPress={() => s.set(db, 'smsBlocked', s.smsBlocked.filter((x) => x !== b))} />
            ))}
          </View>
        ) : null}
        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
          <View style={{ flex: 1 }}>
            <Input value={blockInput} onChangeText={setBlockInput} placeholder="Sender ID, e.g. AMAZON" autoCapitalize="characters" icon="cancel" onSubmitEditing={() => block(blockInput)} />
          </View>
          <Button title="Block" small variant="danger" onPress={() => block(blockInput)} />
        </View>
      </Card>

      {/* Editor */}
      <Sheet visible={draft != null} onClose={() => setDraft(null)} title={draft && rules.some((r) => r.id === draft.id) ? 'Edit sender ID' : 'Add sender ID'}>
        {draft ? (
          <>
            <Input
              label="Sender ID"
              value={draft.code}
              onChangeText={(code) => setDraft({ ...draft, code })}
              placeholder="JK-IOBCHN-S or IOBCHN"
              autoCapitalize="characters"
              autoCorrect={false}
              icon="card-account-details-outline"
            />
            <T v="small" color={draftKey.length >= 2 ? t.primary : t.textMuted}>
              {draftKey.length >= 2 ? `Reads every sender containing “${draftKey}”` : 'Copy it from the top of your bank SMS'}
            </T>
            <Input label="Name" value={draft.label} onChangeText={(label) => setDraft({ ...draft, label })} placeholder={bankFromSms(draft.code, '') ?? 'e.g. IOB Savings'} />

            <T v="small">When an SMS comes from this sender</T>
            <Segmented
              value={draft.mode}
              onChange={(mode) => setDraft({ ...draft, mode })}
              options={[
                { key: 'default', label: 'Main setting' },
                { key: 'auto', label: 'Add auto' },
                { key: 'review', label: 'Ask me' },
              ]}
            />
            <T v="tiny">
              {draft.mode === 'auto'
                ? 'Becomes a transaction straight away.'
                : draft.mode === 'review'
                  ? 'Waits in SMS → Review until you tap Add.'
                  : `Follows “Add automatically” on the SMS screen (now ${s.smsAutoImport ? 'on' : 'off'}).`}
            </T>

            <T v="small">Account</T>
            <ChipRow>
              <Chip label="By a/c number in SMS" icon="numeric" selected={draft.accountId == null} onPress={() => setDraft({ ...draft, accountId: null })} />
              {accounts.map((a) => (
                <Chip key={a.id} label={a.name} icon={a.icon} color={a.color} selected={draft.accountId === a.id} onPress={() => setDraft({ ...draft, accountId: a.id })} />
              ))}
            </ChipRow>
            <T v="tiny">An a/c number we already know (like ••0327) still wins; this account is used when the SMS has none or it is new.</T>

            <SwitchRow icon="power" title="Read this sender" value={draft.enabled} onChange={(enabled) => setDraft({ ...draft, enabled })} />
            <Button title="Save" icon="check" variant="gradient" onPress={saveDraft} />
            {rules.some((r) => r.id === draft.id) ? <Button title="Remove sender ID" icon="delete-outline" variant="danger" onPress={removeDraft} /> : null}
          </>
        ) : null}
      </Sheet>
    </Screen>
  );

  function renderRule(r: SmsSenderRule) {
    return (
      <Pressable
        key={r.id}
        onPress={() => {
          tapFeedback();
          setDraft(r);
        }}
        style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10, opacity: pressed ? 0.6 : 1 })}
      >
        <IconCircle icon="bank" color={r.enabled ? t.primary : t.textFaint} size={40} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <T v="label" numberOfLines={1} color={r.enabled ? t.text : t.textMuted}>
            {r.label || r.code}
          </T>
          <T v="small" numberOfLines={1}>
            {senderKey(r.code)} · {MODE_LABEL[r.mode]}
          </T>
          <T v="tiny" numberOfLines={1}>
            {accountName(r.accountId)}
          </T>
        </View>
        <Switch
          value={r.enabled}
          onValueChange={(enabled) => {
            tapFeedback();
            saveRules(rules.map((x) => (x.id === r.id ? { ...x, enabled } : x)));
          }}
          trackColor={{ true: t.income, false: t.cardAlt }}
          thumbColor="#fff"
          ios_backgroundColor={t.cardAlt}
        />
      </Pressable>
    );
  }

  function renderFound(f: FoundSender) {
    const rule = findSenderRule(f.address, rules, true);
    const blocked = isBlockedSender(f.address, s.smsBlocked);
    const color = f.money ? t.income : t.textFaint;
    return (
      <View key={f.key} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8, borderTopWidth: 1, borderTopColor: t.border }}>
        <IconCircle icon={f.money ? 'bank' : f.promo ? 'bullhorn-outline' : 'message-outline'} color={color} size={36} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <T v="label" numberOfLines={1}>
            {f.bank ? `${f.bank} · ${f.key}` : f.key}
          </T>
          <T v="tiny" numberOfLines={1}>
            {f.money ? `${f.money} money SMS` : 'No money SMS'} of {f.total} · last {dayjs(f.last).format('D MMM')}
            {f.promo ? ' · promo' : ''}
          </T>
        </View>
        {rule ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            <Icon name="check-circle" size={16} color={t.income} />
            <T v="small" color={t.income}>
              Added
            </T>
          </View>
        ) : blocked ? (
          <T v="small" color={t.danger}>
            Blocked
          </T>
        ) : (
          <View style={{ flexDirection: 'row', gap: 6 }}>
            <Button title="Add" small variant="secondary" onPress={() => setDraft(newRule(f.key, f.bank ?? ''))} />
            <Pressable onPress={() => block(f.key)} hitSlop={6} style={{ width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center', backgroundColor: withAlpha(t.danger, 0.12) }}>
              <Icon name="cancel" size={18} color={t.danger} />
            </Pressable>
          </View>
        )}
      </View>
    );
  }
}
