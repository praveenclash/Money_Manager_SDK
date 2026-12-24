import React, { useState } from 'react';
import { Pressable, View } from 'react-native';
import { buzz } from '@/lib/haptics';
import { useTheme } from '@/theme';
import { evalAmount } from '@/lib/calc';
import { prettyExpr, pressKey } from '@/lib/calcKeys';
import { Button, Icon, Sheet, T } from './ui';
import { useMoney } from './finance';

type Key = { k: string; label?: string; icon?: string; kind?: 'op' | 'fn' | 'eq' };

const KEYS: Key[][] = [
  [{ k: 'C', kind: 'fn' }, { k: '(', kind: 'fn' }, { k: ')', kind: 'fn' }, { k: '/', label: '÷', kind: 'op' }],
  [{ k: '7' }, { k: '8' }, { k: '9' }, { k: '*', label: '×', kind: 'op' }],
  [{ k: '4' }, { k: '5' }, { k: '6' }, { k: '-', label: '−', kind: 'op' }],
  [{ k: '1' }, { k: '2' }, { k: '3' }, { k: '+', label: '+', kind: 'op' }],
  [{ k: '.' }, { k: '0' }, { k: 'back', icon: 'backspace-outline', kind: 'fn' }, { k: '=', kind: 'eq' }],
];

/** A keypad calculator. `onUse` gets the result (rounded to paise). */
export function Calculator({ initial = '', onUse, useLabel = 'Use this amount' }: { initial?: string; onUse: (value: number) => void; useLabel?: string }) {
  const t = useTheme();
  const { fmt } = useMoney();
  const [expr, setExpr] = useState(() => initial.replace(/[^0-9.+\-*/()]/g, ''));
  const value = evalAmount(expr);
  const isExpr = /[+\-*/]/.test(expr.replace(/^-/, ''));

  const press = (k: string) => {
    buzz.select();
    setExpr((e) => pressKey(e, k));
  };

  return (
    <View style={{ gap: 10 }}>
      <View style={{ backgroundColor: t.cardAlt, borderRadius: 18, paddingHorizontal: 16, paddingVertical: 12, alignItems: 'flex-end', gap: 2, minHeight: 76, justifyContent: 'center' }}>
        <T v="small" numberOfLines={1} fit>
          {expr ? prettyExpr(expr) : '0'}
        </T>
        <T v="title" numberOfLines={1} fit color={value == null && expr ? t.danger : t.text}>
          {value != null ? (isExpr ? `= ${fmt(value, { decimals: true })}` : fmt(value, { decimals: true })) : expr ? 'Check the sum' : fmt(0)}
        </T>
      </View>
      {KEYS.map((row, i) => (
        <View key={i} style={{ flexDirection: 'row', gap: 8 }}>
          {row.map((key) => {
            const bg = key.kind === 'eq' ? t.primary : key.kind === 'op' ? t.primarySoft : key.kind === 'fn' ? t.cardAlt : t.card;
            const fg = key.kind === 'eq' ? '#fff' : key.kind === 'op' ? t.primary : key.k === 'C' ? t.danger : t.text;
            return (
              <Pressable
                key={key.k}
                accessibilityRole="button"
                accessibilityLabel={key.k === 'back' ? 'Delete' : key.label ?? key.k}
                onPress={() => press(key.k)}
                onLongPress={key.k === 'back' ? () => press('C') : undefined}
                style={({ pressed }) => ({
                  flex: 1,
                  height: 52,
                  borderRadius: 16,
                  backgroundColor: bg,
                  borderWidth: 1,
                  borderColor: t.border,
                  alignItems: 'center',
                  justifyContent: 'center',
                  opacity: pressed ? 0.7 : 1,
                  transform: [{ scale: pressed ? 0.95 : 1 }],
                })}
              >
                {key.icon ? <Icon name={key.icon} size={22} color={fg} /> : <T v="h2" color={fg}>{key.label ?? key.k}</T>}
              </Pressable>
            );
          })}
        </View>
      ))}
      <Button
        title={value != null && value > 0 ? `${useLabel} · ${fmt(value, { decimals: true })}` : useLabel}
        icon="check"
        variant="gradient"
        disabled={value == null || value <= 0}
        onPress={() => value != null && value > 0 && onUse(value)}
      />
    </View>
  );
}

/** Calculator in a bottom sheet (for screens; inside another sheet use <Calculator> inline). */
export function CalculatorSheet({ visible, initial, onClose, onUse }: { visible: boolean; initial?: string; onClose: () => void; onUse: (value: number) => void }) {
  return (
    <Sheet visible={visible} onClose={onClose} title="Calculator">
      {visible ? (
        <Calculator
          initial={initial}
          onUse={(v) => {
            onUse(v);
            onClose();
          }}
        />
      ) : null}
    </Sheet>
  );
}
