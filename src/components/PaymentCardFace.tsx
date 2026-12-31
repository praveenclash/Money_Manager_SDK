import React from 'react';
import { View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { Icon, T } from './ui';

type Props = {
  kind: 'credit' | 'debit';
  nickname: string;
  bank?: string | null;
  digits?: string | null;
  amount: string;
  shared?: boolean;
};

/** A debit card displays its linked bank balance, never an extra account balance. */
export function PaymentCardFace({ kind, nickname, bank, digits, amount, shared }: Props) {
  const credit = kind === 'credit';
  const detail = credit ? '#D4DEFF' : '#BBF5EB';
  return (
    <LinearGradient
      colors={credit ? ['#162342', '#293F7F', '#3857A6'] : ['#073C40', '#075E5C', '#087B73']}
      start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }}
      style={{ borderRadius: 22, padding: 18, overflow: 'hidden', gap: 16 }}
    >
      {[0, 1, 2].map(i => <View key={i} pointerEvents="none" style={{
        position: 'absolute', borderWidth: 1, borderColor: '#FFFFFF26', width: 230, height: 230,
        borderRadius: credit ? 115 : 45, transform: [{ rotate: '32deg' }], right: -126 + 14 * i, top: -90 - 7 * i,
      }} />)}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
        <Icon name={credit ? 'credit-card-chip-outline' : 'bank-outline'} size={19} color={detail} />
        <T v="tiny" color={detail} style={{ flex: 1, letterSpacing: 1, fontWeight: '700' }}>
          {credit ? (shared ? 'SHARED CREDIT' : 'CREDIT CARD') : 'DEBIT CARD'}
        </T>
        {digits ? <T v="label" color="#FFFFFF" style={{ letterSpacing: 1 }}>•••• {digits.slice(-4)}</T> : null}
      </View>
      <View style={{ gap: 3 }}>
        <T v="h2" color="#FFFFFF" numberOfLines={2}>{nickname}</T>
        {bank && bank !== nickname ? <T v="small" color={detail} numberOfLines={1}>{bank}</T> : null}
      </View>
      <View style={{ gap: 3 }}>
        <T v="tiny" color={detail}>{credit ? 'Total outstanding' : 'Linked bank balance'}</T>
        <T fit v="h2" color="#FFFFFF" style={{ fontSize: 27, fontVariant: ['tabular-nums'] }}>{amount}</T>
      </View>
    </LinearGradient>
  );
}
