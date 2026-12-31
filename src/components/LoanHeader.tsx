import React from 'react';
import { router } from 'expo-router';
import { Chip, ChipRow, HeroCard, T } from '@/components/ui';
import { useMoney } from '@/components/finance';

export function LoanHeader({ page, amount, summary }: { page: 'lent' | 'borrow' | 'splits'; amount: number; summary: string }) {
  const { fmt } = useMoney();
  return (
    <>
      <ChipRow>
        <Chip label="I lent" icon="arrow-top-right" selected={page === 'lent'} onPress={() => page !== 'lent' && router.navigate('/lent')} />
        <Chip label="I borrowed" icon="arrow-bottom-left" selected={page === 'borrow'} onPress={() => page !== 'borrow' && router.navigate('/borrow')} />
        <Chip label="Friends" icon="account-group-outline" selected={page === 'splits'} onPress={() => page !== 'splits' && router.navigate('/splits')} />
      </ChipRow>
      <HeroCard>
        <T color="#ffffffe6">{page === 'lent' ? 'Money to collect' : page === 'borrow' ? 'Left to repay' : 'Friends owe you'}</T>
        <T fit color="#fff" style={{ fontSize: 28, fontWeight: '800', fontVariant: ['tabular-nums'] }}>{fmt(amount)}</T>
        <T v="tiny" color="#ffffffe6">{summary}</T>
      </HeroCard>
    </>
  );
}
