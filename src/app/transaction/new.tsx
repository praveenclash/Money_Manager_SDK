import React from 'react';
import { useLocalSearchParams } from 'expo-router';
import { TransactionForm } from '@/components/TransactionForm';
import type { TxnType } from '@/db/types';

export default function NewTransaction() {
  const { type } = useLocalSearchParams<{ type?: TxnType }>();
  return <TransactionForm initialType={type} />;
}
