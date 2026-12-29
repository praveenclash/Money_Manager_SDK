import React from 'react';
import { useLocalSearchParams } from 'expo-router';
import { TransactionForm } from '@/components/TransactionForm';
import type { TxnType } from '@/db/types';

export default function NewTransaction() {
  const { type, sms, fromCard } = useLocalSearchParams<{ type?: TxnType; sms?: string; fromCard?: string }>();
  return <TransactionForm initialType={type} pendingId={sms} fromCard={type === 'transfer' && !sms ? fromCard : undefined} />;
}
