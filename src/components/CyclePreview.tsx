import React from 'react';
import { View } from 'react-native';
import dayjs from 'dayjs';
import { useTheme } from '@/theme';
import { closingAt, dueAt, lastClosing } from '@/lib/creditCard';
import { T } from './ui';

type Dates = { start?: number | null; end?: number | null; statement: number; due: number };

export function CyclePreview({ start, end, statement, due }: Dates) {
  const t = useTheme();
  const [now] = React.useState(() => Date.now());
  if (![statement, due].every(n => Number.isInteger(n) && n >= 1 && n <= 31)) return <T v="tiny">Choose days from 1 to 31.</T>;
  const from = start ?? dayjs(lastClosing(now, statement)).add(1, 'day').startOf('day').valueOf();
  const close = end ?? closingAt(now, statement);
  if (from > close) return <T v="tiny" color={t.danger}>Choose a closing date after the start date.</T>;
  return <CardDates start={from} end={close} due={dueAt(dayjs(close).endOf('day').valueOf(), due)} />;
}

export function CardDates({ start, end, due }: { start: number; end: number; due: number }) {
  const t = useTheme();
  const date = (ms: number) => dayjs(ms).format('D MMM YYYY');
  return (
    <View style={{ padding: 12, borderRadius: 14, backgroundColor: t.cardAlt, gap: 4 }}>
      <T v="tiny">Statement cycle</T>
      <T v="label" fit>{date(start)} – {date(end)}</T>
      <T v="tiny" style={{ marginTop: 5 }}>Payment window</T>
      <T v="label" fit color={t.primary}>{date(end)} – {date(due)}</T>
    </View>
  );
}
