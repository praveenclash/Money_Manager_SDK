import React from 'react';
import { useLocalSearchParams } from 'expo-router';
import { TransactionForm } from '@/components/TransactionForm';

export default function EditTransaction() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <TransactionForm id={id} />;
}
