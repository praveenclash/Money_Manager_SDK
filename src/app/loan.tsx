import React from 'react';
import { Alert, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useDbQuery, useNow } from '@/hooks/useDbQuery';
import { deleteRecurring, listBillPayments, listRecurring, type BillPayment } from '@/db/repo';
import type { Recurring } from '@/db/types';
import { cancelNotification } from '@/lib/notify';
import { Button, Card, EmptyState, Screen, SectionTitle, toast } from '@/components/ui';
import { EmiCard, EmiSchedule, emiReminderLine, useBillPay } from '@/components/Loan';

/**
 * One loan / EMI on its own page (from its card in Loans & EMIs): the card with every detail, the month-by-month
 * schedule with the payments, Mark paid, Edit and Delete.
 */
export default function Loan() {
  const db = useSQLiteContext();
  const now = useNow();
  const pay = useBillPay();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { data, loading } = useDbQuery(
    async (db) => {
      const bill = (await listRecurring(db)).find((b) => b.id === id) ?? null;
      return { bill, payments: bill ? await listBillPayments(db, bill.id) : [] };
    },
    [id],
    { bill: null as (Recurring & { category_icon?: string | null }) | null, payments: [] as BillPayment[] },
  );
  const { bill, payments } = data;
  if (!bill)
    return (
      <Screen>
        {loading ? null : (
          <>
            <EmptyState icon="bank-off-outline" title="Loan not found" subtitle="It may have been deleted." />
            <Button title="Back to loans" variant="secondary" onPress={() => router.back()} />
          </>
        )}
      </Screen>
    );

  const edit = () => router.push({ pathname: '/bills', params: { section: 'loans', edit: bill.id } });
  const remove = () =>
    Alert.alert(`Delete ${bill.title}?`, `The loan and its reminders go. ${payments.length ? `Its ${payments.length} paid EMI entr${payments.length === 1 ? 'y stays' : 'ies stay'} in Activity.` : ''}`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          try {
            await cancelNotification(bill.notification_id);
            await deleteRecurring(db, bill.id);
            toast(`${bill.title} deleted`);
            router.back();
          } catch (e) {
            toast((e as Error).message, 'error');
          }
        },
      },
    ]);

  return (
    <Screen>
      <EmiCard bill={bill} now={now} reminder={bill.active ? emiReminderLine(bill, now) : null} onEdit={edit} onPay={() => pay(bill)} detailsOpen />

      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button title="Edit loan" icon="pencil-outline" variant="secondary" style={{ flex: 1 }} onPress={edit} />
        <Button title="Delete" icon="trash-can-outline" variant="danger" style={{ flex: 1 }} onPress={remove} />
      </View>

      <Card style={{ gap: 8 }}>
        <SectionTitle title="Schedule & payments" />
        <EmiSchedule bill={bill} payments={payments} now={now} onPay={() => pay(bill)} onOpen={(txnId) => router.push({ pathname: '/transaction/[id]', params: { id: txnId } })} />
      </Card>
    </Screen>
  );
}
