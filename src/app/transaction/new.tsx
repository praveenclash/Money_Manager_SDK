import React from 'react';
import { useLocalSearchParams } from 'expo-router';
import { TransactionForm } from '@/components/TransactionForm';
import type { TxnType } from '@/db/types';

export default function NewTransaction() {
  const { type, sms, fromCard, fromAccount, split, loan } = useLocalSearchParams<{
    type?: TxnType; sms?: string; fromCard?: string; fromAccount?: string; split?: string; loan?: string;
  }>();
  const transfer = type === 'transfer' && !sms;
  const purchase = !sms && type === 'expense' && !!fromCard;
  return <TransactionForm initialType={type} pendingId={sms}
    fromCard={transfer || purchase ? fromCard : undefined}
    fromAccount={transfer ? fromAccount : undefined}
    startSplit={purchase && split === '1'}
    startLoan={!sms && type === 'income' && loan === 'borrow'}
  />;
}
