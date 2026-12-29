import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Pressable, ScrollView, View, type ScrollViewInstance } from 'react-native';
import { TextInput } from './AppText';
import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import dayjs from 'dayjs';
import { buzz } from '@/lib/haptics';
import { useTheme } from '@/theme';
import { useDbQuery } from '@/hooks/useDbQuery';
import {
  deleteTxn,
  findLendTwins,
  findSmsTwins,
  findTransferTwins,
  smsEntriesToTransfer,
  getTxn,
  listAccounts,
  listAttachments,
  listCategories,
  listPayees,
  normMerchant,
  recategorizeMerchant,
  saveCategory,
  saveLending,
  saveTxn,
  upsertRule,
  type Payee,
} from '@/db/repo';
import { acceptPendingSms, readPending, type SmsDraft } from '@/lib/smsImport';
import type { SmsMessage, Attachment, PaymentMode, Transaction, TxnType } from '@/db/types';
import { attachmentUri, openFile, pickFiles, pickPhotos, removeAttachment, saveAttachments, takePhoto, type PickedFile } from '@/lib/attachments';
import { AttachmentButtons, AttachmentTiles, ImageViewer, type AttachmentTile } from './Attachments';
import { paymentForAccount, paymentModesFor, transferMode } from '@/lib/format';
import { evalAmount } from '@/lib/calc';
import { checkBudgetAlerts, syncLendReminder } from '@/lib/notify';
import { applyBankRepayments } from '@/lib/smsImport';
import { syncBillReminder } from '@/lib/recurring';
import { Button, Card, Chip, ChipRow, Icon, Input, Screen, Segmented, Sheet, SwitchRow, T, toast } from './ui';
import { CategoryGrid, DateTimeField, useMoney } from './finance';
import { CalculatorSheet } from './Calculator';
import { PayeeField } from './PayeeField';
import { defaultLendRemind, LendRemindFields } from './LendRemindFields';

/** Outside the component: reading the clock is only done on Save. */
const isPast = (ms: number) => ms <= Date.now();

export function TransactionForm({ id, initialType, pendingId, fromCard }: { id?: string; initialType?: TxnType; pendingId?: string; fromCard?: string }) {
  const t = useTheme();
  const db = useSQLiteContext();
  const { currency, fmt } = useMoney();

  const [loaded, setLoaded] = useState(!id && !pendingId);
  const [pending, setPending] = useState<SmsMessage | null>(null);
  const [original, setOriginal] = useState<Transaction | null>(null);
  const [type, setType] = useState<TxnType>(initialType ?? 'expense');
  const [amountText, setAmountText] = useState('');
  const [calcOpen, setCalcOpen] = useState(false);
  const [categorySel, setCategoryId] = useState<string | null>(null);
  const [accountSel, setAccountId] = useState<string | null>(fromCard ?? null);
  const [toAccountId, setToAccountId] = useState<string | null>(null);
  const [date, setDate] = useState(() => Date.now());
  const [merchant, setMerchant] = useState('');
  const [note, setNote] = useState('');
  const [tags, setTags] = useState('');
  const [chosenMode, setMode] = useState<PaymentMode | null>(null);
  const [remember, setRemember] = useState(true);
  const [smsBody, setSmsBody] = useState<string | null>(null);
  // Money reminder: an expense that is money lent to someone (saved on Money reminders, not as an expense)
  const [lend, setLend] = useState(false);
  const [remind, setRemind] = useState(true);
  const [remindAt, setRemindAt] = useState(defaultLendRemind);
  const [noteOnly, setNoteOnly] = useState(false);
  const [saving, setSaving] = useState(false);
  // set synchronously: a fast double tap on Save must not add the entry twice
  const busy = useRef(false);
  // Leave the form. Opened from a link / after a reload there is nothing to go back to: go Home
  // instead of staying on a filled form (where Save again would add a duplicate).
  const close = () => (router.canGoBack() ? router.back() : router.replace('/'));

  const { data } = useDbQuery(
    async (db) => {
      const [cats, accs, payees] = await Promise.all([listCategories(db), listAccounts(db), listPayees(db)]);
      return { cats, accs, payees };
    },
    [],
    null,
  );

  // Bills & receipts: picked files are saved with the entry (Save); removed saved ones are deleted then too.
  const { data: savedFiles } = useDbQuery((db) => (id ? listAttachments(db, id) : Promise.resolve([] as Attachment[])), [id], [] as Attachment[]);
  const [pendingFiles, setPendingFiles] = useState<PickedFile[]>([]);
  const [removedFiles, setRemovedFiles] = useState<string[]>([]);
  const [viewer, setViewer] = useState<AttachmentTile | null>(null);
  const tiles: AttachmentTile[] = [
    ...savedFiles.filter((a) => !removedFiles.includes(a.id)).map((a) => ({ key: a.id, name: a.name, kind: a.kind, uri: attachmentUri(a), size: a.size })),
    ...pendingFiles.map((f) => ({ key: f.key, name: f.name, kind: f.kind, uri: f.uri, size: f.size })),
  ];
  const addFiles = async (from: 'gallery' | 'camera' | 'file') => {
    try {
      const files = from === 'gallery' ? await pickPhotos() : from === 'camera' ? await takePhoto() : await pickFiles();
      if (files === null) return toast('Allow camera access to take a photo of the bill', 'error');
      if (files.length) setPendingFiles((v) => [...v, ...files]);
    } catch (e) {
      toast(`Could not add the file: ${(e as Error).message}`, 'error');
    }
  };
  const removeTile = (a: AttachmentTile) => {
    if (pendingFiles.some((f) => f.key === a.key)) setPendingFiles((v) => v.filter((f) => f.key !== a.key));
    else setRemovedFiles((v) => [...v, a.key]);
  };
  const openTile = (a: AttachmentTile) => {
    if (a.kind === 'image') return setViewer(a);
    const mime = savedFiles.find((x) => x.id === a.key)?.mime ?? pendingFiles.find((f) => f.key === a.key)?.mime ?? null;
    openFile({ uri: a.uri, name: a.name, mime }).catch((e) => toast(`Could not open: ${(e as Error).message}`, 'error'));
  };
  /** After the entry is saved: delete removed files, copy in the new ones. */
  const commitFiles = async (txnId: string) => {
    for (const rid of removedFiles) await removeAttachment(db, rid);
    const n = await saveAttachments(db, txnId, pendingFiles);
    setPendingFiles([]);
    setRemovedFiles([]);
    return n;
  };

  useEffect(() => {
    if (!pendingId) return;
    let cancelled = false;
    readPending(db, pendingId).then(m => {
      if (cancelled) return;
      const d = JSON.parse(m.parsed!) as SmsDraft;
      setPending(m);
      setType(d.type);
      setAmountText(d.currency ? '' : String(d.amount));
      setAccountId(d.account_id ?? null);
      setToAccountId(d.to_account_id ?? null);
      setCategoryId(d.category_id ?? null);
      setDate(d.date);
      setMerchant(d.merchant ?? '');
      setMode(d.payment_mode ?? 'other');
      setNote(d.currency ? `${d.currency} ${d.amount}` : d.note ?? '');
      setSmsBody(m.body);
      setLoaded(true);
    }).catch(error => {
      if (cancelled) return;
      toast(error.message, 'error');
      router.replace('/sms');
    });
    return () => { cancelled = true; };
  }, [db, pendingId]);

  // load existing
  useEffect(() => {
    if (!id) return;
    (async () => {
      const x = await getTxn(db, id);
      if (!x) {
        toast('Transaction not found', 'error');
        if (router.canGoBack()) router.back();
        else router.replace('/');
        return;
      }
      // Money-reminder rows are edited on the Money reminders screen, which keeps the reminder in step.
      if (x.lending_id) {
        router.replace({ pathname: '/lent', params: { entry: x.lending_id } });
        return;
      }
      // a pocket-savings entry added to the balance is edited on Pocket savings (keeps both in step)
      if (x.id.startsWith('pocket-')) {
        router.replace({ pathname: '/pocket', params: { entry: x.id.slice(7) } });
        return;
      }
      setOriginal(x);
      setType(x.type);
      setAmountText(String(x.amount));
      setCategoryId(x.category_id);
      setAccountId(x.account_id);
      setToAccountId(x.to_account_id);
      setDate(x.date);
      setMerchant(x.merchant ?? '');
      setNote(x.note ?? '');
      setTags(x.tags ?? '');
      setMode(x.payment_mode);
      if (x.sms_hash) {
        const s = await db.getFirstAsync<{ body: string }>('SELECT body FROM sms_messages WHERE id = ?', [x.sms_hash]);
        setSmsBody(s?.body ?? null);
      }
      setLoaded(true);
    })();
  }, [db, id]);

  // Derived selections: a new transaction defaults to the first account, and a
  // category that does not fit the chosen type (expense ↔ income) is dropped.
  const accountId = accountSel ?? (id || pendingId ? null : (data?.accs[0]?.id ?? null));
  const from = data?.accs.find(a => a.id === accountId);
  const to = data?.accs.find(a => a.id === toAccountId);
  const mode = paymentForAccount(from?.type, chosenMode);
  const bankTransfer = type === 'transfer' && from?.type === 'card' && fromCard === accountId;
  const destinations = data?.accs.filter(a => a.id !== accountId && (!bankTransfer || a.type === 'bank')) ?? [];
  const cats = useMemo(() => (data?.cats ?? []).filter((c) => c.type === (type === 'income' ? 'income' : 'expense')), [data, type]);
  const categoryId = categorySel && cats.some((c) => c.id === categorySel) ? categorySel : null;
  // Main categories in the grid; a picked sub-category lights up its parent and shows as a chip below.
  const mainCats = useMemo(() => cats.filter((c) => !c.parent_id || !cats.some((p) => p.id === c.parent_id)), [cats]);
  const picked = cats.find((c) => c.id === categoryId);
  const gridValue = picked?.parent_id && mainCats.some((c) => c.id === picked.parent_id) ? picked.parent_id : categoryId;
  const subCats = useMemo(() => cats.filter((c) => gridValue && c.parent_id === gridValue), [cats, gridValue]);
  const parentName = mainCats.find((c) => c.id === gridValue)?.name;

  // "+ Add" under the category grid: a new sub-category of the picked one, chosen right away.
  const [subDraft, setSubDraft] = useState<string | null>(null);
  const subRowRef = useRef<ScrollViewInstance>(null);
  const subChipX = useRef(new Map<string, number>());
  // Keep the picked option in view (e.g. one just added with + Add lands at the end of the row).
  useEffect(() => {
    if (!categoryId || !subCats.some((c) => c.id === categoryId)) return;
    // wait a frame so a just-added chip has been laid out
    const id = setTimeout(() => {
      const x = subChipX.current.get(categoryId);
      if (x != null) subRowRef.current?.scrollTo({ x: Math.max(0, x - 24), animated: true });
    }, 60);
    return () => clearTimeout(id);
  }, [categoryId, subCats]);
  const addSub = async () => {
    const parent = mainCats.find((c) => c.id === gridValue);
    const name = (subDraft ?? '').trim();
    if (!parent || !name) return toast('Type a name', 'error');
    const same = cats.find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (same) {
      // already there: just pick it (if it is not a main category of another branch)
      if (same.parent_id === parent.id || same.id === parent.id) setCategoryId(same.id);
      setSubDraft(null);
      return toast(same.parent_id === parent.id ? `${same.name} is already there, picked it` : `${same.name} already exists`, same.parent_id === parent.id ? 'success' : 'error');
    }
    const newId = await saveCategory(db, { name, type: parent.type, icon: parent.icon, color: parent.color, parent_id: parent.id });
    setCategoryId(newId);
    setSubDraft(null);
    toast(`Added ${name} to ${parent.name}`);
  };

  const amount = evalAmount(amountText);
  const isExpr = /[+\-*/x]/i.test(amountText.replace(/^-/, ''));
  // merchant / payer names used before for this type (Swiggy, Raju Tea Stall…), most used first
  const payees = useMemo(() => (data?.payees ?? []).filter((p) => p.type === type), [data, type]);
  /** Tapped a name used before: link this entry to it (category; for a new entry also account + mode). */
  const pickPayee = (p: Payee) => {
    setMerchant(p.name);
    if (p.category_id && cats.some((c) => c.id === p.category_id)) setCategoryId(p.category_id);
    if (!id && !pendingId && !accountSel) {
      if (p.account_id && data?.accs.some((a) => a.id === p.account_id)) setAccountId(p.account_id);
      setMode(p.payment_mode);
    }
  };

  const categoryChangedForMerchant = !!original && !!merchant.trim() && original.category_id !== categoryId && type === 'expense';

  // a new expense, or an expense already in Activity (e.g. the bank SMS of a UPI payment to a friend)
  const canLend = !pendingId && !original?.recurring_id && type === 'expense' && (!id || original?.type === 'expense');
  const lendMode = lend && canLend;
  // "Just a note": lent before using the app, so no balance changes (new entries only)
  const lendAccount = lendMode && noteOnly && !id ? null : accountId;
  const accName = (aid: string | null) => data?.accs.find((a) => a.id === aid)?.name;

  // Take the lock synchronously, before the first SMS lookup. Alert actions re-enter it.
  const withSaveLock = async (work: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    try {
      await work();
    } catch (e) {
      toast(`Could not save: ${(e as Error).message}`, 'error');
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };

  /** Saves it on Money reminders; `fromTxn` = an entry that a bank SMS already added, which becomes this reminder. */
  const saveLend = (another: boolean, checked = false, fromTxn?: Transaction) =>
    withSaveLock(async () => {
      const person = merchant.trim();
      if (!amount || amount <= 0) return toast('Enter a valid amount', 'error');
      if (!person) return toast('Who did you give the money to?', 'error');
      if (remind && isPast(remindAt)) return toast('Pick a reminder time in the future', 'error');
      // the bank SMS of this payment may have added it as an expense already: use that entry, do not count it twice
      const bankAcc = data?.accs.find((a) => a.id === lendAccount);
      if (!id && !checked) {
        const twin = (await findLendTwins(db, { person, amount, date, namedOnly: !bankAcc || bankAcc.type === 'cash' }))[0];
        if (twin) {
          Alert.alert(
            'Already added from SMS?',
            `A bank SMS already added ${fmt(amount)}${twin.merchant ? ` · ${twin.merchant}` : ''} on ${dayjs(twin.date).format('D MMM, h:mm A')}. Make that entry this money reminder?`,
            [
              { text: 'Cancel', style: 'cancel' },
              { text: 'Add new', onPress: () => saveLend(another, true) },
              { text: 'Use that entry', onPress: () => saveLend(another, true, twin) },
            ],
          );
          return;
        }
      }
      const src = fromTxn ?? (id ? original : null);
      const lid = await saveLending(db, {
        person,
        amount,
        account_id: fromTxn ? fromTxn.account_id : lendAccount,
        note,
        lent_on: fromTxn ? fromTxn.date : date,
        remind_at: remind ? remindAt : null,
        from_txn_id: src?.id ?? null,
      });
      // money back from bank SMS that came in before this reminder was made
      const back = (await applyBankRepayments(db)).filter((x) => x.lendingId === lid);
      await syncLendReminder(db, lid);
      buzz.success();
      const got = back.reduce((s, x) => s + x.amount, 0);
      toast(
        got > 0
          ? `Saved to Money reminders · ${fmt(got)} already back (bank SMS) · collect ${fmt(back[back.length - 1].left)} from ${person}`
          : `Saved to Money reminders · collect ${fmt(amount)} from ${person}`,
      );
      if (another && !id) {
        setAmountText('');
        setMerchant('');
        setNote('');
      } else close();
    });

  const save = (another = false, checked = false): Promise<void> => {
    if (lendMode) return saveLend(another);
    return withSaveLock(async () => {
      if (!amount || amount <= 0) return toast('Enter a valid amount', 'error');
      if (pendingId && (!pending || !data?.accs.some(a => a.id === accountId))) return toast('Choose an account', 'error');
      if (fromCard && !from) return toast('Choose an active source account', 'error');
      if (bankTransfer && to?.type !== 'bank') return toast('Choose a bank account', 'error');
      if (type !== 'transfer' && !categoryId) return toast('Pick a category', 'error');
      if (type === 'transfer' && (!accountId || !toAccountId || accountId === toAccountId)) return toast('Pick two different accounts', 'error');
      // A transfer between your own accounts whose bank SMS already added it as an expense / income: make those
      // entries this transfer, or the money is counted twice.
      if (!id && !pendingId && !checked && type === 'transfer' && accountId && toAccountId) {
        const tw = await findTransferTwins(db, { amount, date, from: accountId, to: toAccountId });
        if (tw.out || tw.in) {
          const parts = [tw.out ? `${fmt(amount)} out of ${accName(accountId) ?? 'the account'}` : null, tw.in ? `${fmt(amount)} into ${accName(toAccountId) ?? 'the account'}` : null].filter(Boolean);
          Alert.alert('Already added from SMS?', `Bank SMS already added ${parts.join(' and ')}. Make ${tw.out && tw.in ? 'them' : 'it'} this transfer?`, [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Add new', onPress: () => save(another, true) },
            {
              text: tw.out && tw.in ? 'Use those entries' : 'Use that entry',
              onPress: () => withSaveLock(async () => {
                const keep = await smsEntriesToTransfer(db, { outId: tw.out?.id, inId: tw.in?.id, from: accountId, to: toAccountId, note });
                // bills / receipts picked on this form go with that transfer
                if (keep) await commitFiles(keep).catch((e) => toast(`Saved, but a bill could not be kept: ${(e as Error).message}`, 'error'));
                toast('Transfer saved from the bank SMS entries');
                if (another) {
                  setAmountText('');
                  setNote('');
                  setTags('');
                } else close();
              }),
            },
          ]);
          return;
        }
      }
      // A new entry that a bank SMS already added? Ask before adding it twice.
      if (!id && !pendingId && !checked && type !== 'transfer' && mode !== 'cash') {
        const twins = await findSmsTwins(db, { type, amount, date });
        const twin = twins[0];
        if (twin) {
          Alert.alert(
            'Already added from SMS?',
            `A bank SMS already added ${fmt(amount)}${twin.merchant ? ` · ${twin.merchant}` : ''} on ${dayjs(twin.date).format('D MMM, h:mm A')}. Add this one too?`,
            [
              { text: 'Cancel', style: 'cancel' },
              { text: 'Open that entry', onPress: () => router.replace({ pathname: '/transaction/[id]', params: { id: twin.id } }) },
              { text: 'Add anyway', onPress: () => save(another, true) },
            ],
          );
          return;
        }
      }
      const values = {
        id,
        type,
        amount,
        category_id: type === 'transfer' ? null : categoryId,
        account_id: accountId,
        to_account_id: type === 'transfer' ? toAccountId : null,
        date,
        merchant,
        note,
        tags,
        payment_mode: type === 'transfer' ? transferMode(from?.type) : mode,
        source: original?.source ?? 'manual',
        sms_hash: original?.sms_hash ?? null,
      };
      const txnId = pending
        ? (await acceptPendingSms(db, pending, values, { addNew: true })).id
        : await saveTxn(db, values);
      try {
        await commitFiles(txnId);
      } catch (e) {
        toast(`Saved, but a bill could not be kept: ${(e as Error).message}`, 'error');
      }
      if (type !== 'transfer' && merchant.trim() && categoryId && (remember || categoryChangedForMerchant)) {
        if (remember) {
          await upsertRule(db, merchant, categoryId);
          if (categoryChangedForMerchant) {
            const n = await recategorizeMerchant(db, merchant, categoryId);
            if (n > 1) toast(`Updated ${n} past "${merchant.trim()}" transactions`, 'info');
          }
        }
      }
      buzz.success();
      checkBudgetAlerts(db).catch(() => {});
      toast(id ? 'Saved' : `${type === 'income' ? 'Income' : type === 'transfer' ? 'Transfer' : 'Expense'} of ${fmt(amount)} added`);
      if (another) {
        setAmountText('');
        setMerchant('');
        setNote('');
        setTags('');
      } else close();
    });
  };

  const remove = () =>
    Alert.alert('Delete transaction?', 'This cannot be undone.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          if (!id) return;
          const bill = await deleteTxn(db, id);
          await syncBillReminder(db, bill);
          toast(bill ? 'Deleted · due again in Bills' : 'Deleted');
          close();
        },
      },
    ]);

  if (!loaded || !data) return <Screen>{null}</Screen>;

  // Keep the shortcut's card visible on narrow screens, even after switching sources.
  const shortcut = fromCard && data.accs.find(a => a.id === fromCard);
  const sources = shortcut ? [shortcut, ...data.accs.filter(a => a.id !== fromCard)] : data.accs;
  const typeColor = type === 'income' ? t.income : type === 'transfer' ? t.transfer : t.expense;

  return (
    <Screen>
      <Segmented
        value={type}
        onChange={setType}
        options={[
          { key: 'expense', label: 'Expense', color: t.expense },
          { key: 'income', label: 'Income', color: t.income },
          { key: 'transfer', label: 'Transfer', color: t.transfer },
        ]}
      />

      <Card style={{ alignItems: 'center', gap: 4 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          <T v="hero" color={typeColor}>
            {currency}
          </T>
          <TextInput
            value={amountText}
            onChangeText={setAmountText}
            placeholder="0"
            placeholderTextColor={t.textFaint}
            keyboardType={isExpr ? 'default' : 'decimal-pad'}
            strip={/[^0-9.,+\-*/() ]/g}
            autoFocus={!id}
            style={{ fontSize: 40, fontWeight: '800', color: typeColor, minWidth: 80, textAlign: 'center', paddingVertical: 4 }}
          />
        </View>
        {isExpr ? <T v="small">= {amount != null ? fmt(amount, { decimals: true }) : 'invalid'}</T> : <T v="tiny">Tip: type 120+45 to add up</T>}
        <ChipRow>
          <Chip label="Calculator" icon="calculator-variant" onPress={() => setCalcOpen(true)} />
          {['+', '-', '*', '/'].map((op) => (
            <Chip key={op} label={op === '*' ? '×' : op === '/' ? '÷' : op} onPress={() => setAmountText((s) => s + op)} />
          ))}
          {[50, 100, 500, 1000].map((v) => (
            <Chip key={v} label={`+${v}`} onPress={() => setAmountText((s) => String((evalAmount(s) ?? 0) + v))} />
          ))}
        </ChipRow>
      </Card>
      <CalculatorSheet visible={calcOpen} initial={amountText} onClose={() => setCalcOpen(false)} onUse={(v) => setAmountText(String(v))} />

      {canLend ? (
        <Card style={{ gap: 10 }}>
          <SwitchRow
            icon="hand-coin-outline"
            title="Money reminder"
            subtitle={lend ? (id ? 'This entry moves to Money reminders' : 'Lent to someone · get it back later') : 'Gave this to a friend? Get a reminder to collect it'}
            value={lend}
            onChange={setLend}
          />
          {lend ? (
            <>
              <Input label="Given to" icon="account-outline" value={merchant} onChangeText={setMerchant} placeholder="Friend's name" />
              <LendRemindFields
                remind={remind}
                remindAt={remindAt}
                onChange={(on, at) => {
                  setRemind(on);
                  setRemindAt(at);
                }}
              />
              <T v="tiny">
                {lendAccount
                  ? `Not an expense: ${accName(lendAccount) ?? 'the account'} balance goes down now and back up when you get it back.`
                  : 'Balances are not changed (e.g. you lent it before using this app).'}
              </T>
            </>
          ) : null}
        </Card>
      ) : null}

      {type !== 'transfer' && !lendMode ? (
        <Card style={{ gap: 10 }}>
          <T v="h2">Category</T>
          <CategoryGrid key={type} categories={mainCats} value={gridValue} onChange={setCategoryId} />
          {gridValue ? (
            <View style={{ gap: 6 }}>
              <T v="small">{subCats.length ? `Which ${parentName ?? 'one'}? (optional)` : `Add a type for ${parentName ?? 'this'} (optional)`}</T>
              {/* one sideways row: + Add first so it is always in view, and the row scrolls to the picked option */}
              <ScrollView
                ref={subRowRef}
                horizontal
                nestedScrollEnabled
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                style={{ flexGrow: 0 }}
                contentContainerStyle={{ gap: 8, paddingVertical: 2, paddingRight: 16 }}
              >
                <Chip key="add" label="Add" icon="plus" onPress={() => setSubDraft('')} />
                {subCats.map((c) => (
                  <View key={c.id} onLayout={(e) => subChipX.current.set(c.id, e.nativeEvent.layout.x)}>
                    <Chip label={c.name} icon={c.icon} selected={categoryId === c.id} onPress={() => setCategoryId(categoryId === c.id ? c.parent_id : c.id)} />
                  </View>
                ))}
              </ScrollView>
            </View>
          ) : null}
          <Sheet visible={subDraft != null} onClose={() => setSubDraft(null)} title={`New option in ${parentName ?? 'category'}`}>
            <Input
              label="Name"
              icon="tag-plus-outline"
              placeholder={subCats[0] ? `e.g. ${subCats[0].name}` : 'e.g. Bike EMI'}
              value={subDraft ?? ''}
              onChangeText={setSubDraft}
              autoFocus
              returnKeyType="done"
              onSubmitEditing={addSub}
            />
            <T v="tiny">It is saved under {parentName ?? 'this category'} and picked for this entry. Manage it later in Categories.</T>
            <Button title="Add & pick" icon="check" onPress={addSub} />
          </Sheet>
        </Card>
      ) : null}

      <Card style={{ gap: 10 }}>
        <T v="h2">{type === 'transfer' ? 'From account' : lendMode ? 'Money went out of' : 'Account'}</T>
        <ChipRow>
          {sources.map((a) => (
            <Chip
              key={a.id}
              label={a.name}
              icon={a.icon}
              color={a.color}
              selected={lendAccount === a.id}
              onPress={() => {
                if (accountId !== a.id) {
                  setMode(null);
                  if (a.id === toAccountId || a.id === fromCard) setToAccountId(null);
                }
                setAccountId(a.id);
                setNoteOnly(false);
              }}
            />
          ))}
          {lendMode && !id ? <Chip label="Just a note" icon="note-text-outline" selected={!lendAccount} onPress={() => setNoteOnly(true)} /> : null}
          <Chip label="New" icon="plus" onPress={() => router.push('/accounts')} />
        </ChipRow>
        {type === 'transfer' ? (
          <>
            <T v="h2">{bankTransfer ? 'To bank account' : 'To account'}</T>
            <ChipRow>
              {destinations.map((a) => (
                  <Chip key={a.id} label={a.name} icon={a.icon} color={a.color} selected={toAccountId === a.id} onPress={() => setToAccountId(a.id)} />
                ))}
            </ChipRow>
            {bankTransfer && !destinations.length && <Button title="Add bank account" icon="bank-plus" small variant="secondary" onPress={() => router.push('/accounts')} />}
            {from?.type === 'card' && (bankTransfer || to?.type === 'bank') && (
              <T v="small">From credit card · {from.name}{to ? ' → ' + to.name : ''}. This increases card debt and your bank balance. It counts as a transfer.</T>
            )}
          </>
        ) : lendMode ? null : (
          <>
            <T v="h2">{type === 'income' ? 'Received via' : 'Paid via'}</T>
            <ChipRow>
              {paymentModesFor(from?.type).map((m) => (
                <Chip key={m.key} label={m.label} icon={m.icon} selected={mode === m.key} onPress={() => setMode(m.key)} />
              ))}
            </ChipRow>
          </>
        )}
      </Card>

      <Card style={{ gap: 12 }}>
        <DateTimeField value={date} onChange={setDate} />
        {type !== 'transfer' && !lendMode ? (
          <>
            <PayeeField
              label={type === 'income' ? 'From (payer)' : 'Merchant / payee'}
              placeholder="e.g. Swiggy, Raju Tea Stall"
              value={merchant}
              onChangeText={setMerchant}
              payees={payees}
              onPick={pickPayee}
              onUseAmount={!amountText.trim() ? (v) => setAmountText(String(v)) : undefined}
              accountName={(aid) => data.accs.find((a) => a.id === aid)?.name}
            />
          </>
        ) : null}
        <Input label="Note" icon="note-text-outline" placeholder="Optional" value={note} onChangeText={setNote} multiline />
        {!lendMode ? <Input label="Tags" icon="tag-outline" placeholder="trip, office (comma separated)" value={tags} onChangeText={setTags} /> : null}
        {type !== 'transfer' && !lendMode && merchant.trim() ? (
          <SwitchRow
            icon="brain"
            title="Remember category for this merchant"
            subtitle={`Future "${normMerchant(merchant)}" SMS will use this category${categoryChangedForMerchant ? ' and past ones are updated' : ''}`}
            value={remember}
            onChange={setRemember}
          />
        ) : null}
      </Card>

      {!lendMode ? (
        <Card style={{ gap: 10 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Icon name="paperclip" size={18} color={t.primary} />
            <T v="label" style={{ flex: 1 }}>
              Bills & receipts
            </T>
            <T v="tiny">Optional</T>
          </View>
          <T v="small">Photo of the bill, a PDF invoice or a CSV. Kept on this phone with this entry.</T>
          <AttachmentButtons onGallery={() => addFiles('gallery')} onCamera={() => addFiles('camera')} onFile={() => addFiles('file')} />
          {tiles.length ? <AttachmentTiles items={tiles} onOpen={openTile} onRemove={removeTile} /> : null}
        </Card>
      ) : null}
      <ImageViewer item={viewer} onClose={() => setViewer(null)} />

      {smsBody ? (
        <Card style={{ gap: 6 }}>
          <T v="label">Original SMS</T>
          <T v="small">{smsBody}</T>
        </Card>
      ) : null}

      <Button title={id ? (lendMode ? 'Move to Money reminders' : 'Save changes') : 'Save'} icon="check" variant="gradient" loading={saving} onPress={() => save(false)} />
      {!id && !pendingId ? <Button title="Save & add another" disabled={saving} variant="secondary" onPress={() => save(true)} /> : null}
      {id ? <Button title="Delete" icon="trash-can-outline" variant="danger" onPress={remove} /> : null}
      <Pressable onPress={close} style={{ alignItems: 'center', padding: 8 }}>
        <T v="label" color={t.textMuted}>
          Cancel
        </T>
      </Pressable>
    </Screen>
  );
}
