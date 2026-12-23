import React, { useState } from 'react';
import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Text } from '@/components/AppText';
import { LinearGradient } from 'expo-linear-gradient';
import { StatusBar } from 'expo-status-bar';
import Svg, { Defs, RadialGradient, Rect, Stop } from 'react-native-svg';
import { useSQLiteContext } from 'expo-sqlite';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSettings } from '@/store/settings';
import { googleSignIn, googleUnavailableReason } from '@/lib/google';
import { Icon, toast } from '@/components/ui';

const FEATURES = [
  { icon: 'message-processing', text: 'Bank SMS become entries automatically' },
  { icon: 'chart-donut', text: 'Reports, trends & month compare' },
  { icon: 'google-drive', text: 'Daily backup to your own Google Drive' },
];

export default function Login() {
  const db = useSQLiteContext();
  const insets = useSafeAreaInsets();
  const set = useSettings((s) => s.set);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unavailable = googleUnavailableReason();

  const signIn = async () => {
    setError(null);
    setBusy(true);
    try {
      const user = await googleSignIn();
      if (!user) return; // cancelled
      await set(db, 'authUser', user);
      await set(db, 'authSkipped', false);
      if (!useSettings.getState().userName) await set(db, 'userName', user.givenName ?? user.name ?? '');
      toast(`Welcome, ${user.givenName ?? user.name ?? user.email}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // Brand screen: fixed dark navy + teal (the logo's colours) in every theme, so text always reads clearly.
  const skip = () => set(db, 'authSkipped', true);
  return (
    <View style={{ flex: 1, backgroundColor: BRAND.bg }}>
      <StatusBar style="light" />
      <LinearGradient colors={[BRAND.bgTop, BRAND.bg, BRAND.bgBottom]} style={StyleSheet.absoluteFill} />
      <Svg pointerEvents="none" width="100%" height="100%" preserveAspectRatio="none" style={StyleSheet.absoluteFill}>
        <Defs>
          <RadialGradient id="top" cx="50%" cy="14%" rx="75%" ry="32%">
            <Stop offset="0" stopColor={BRAND.teal} stopOpacity="0.32" />
            <Stop offset="1" stopColor={BRAND.teal} stopOpacity="0" />
          </RadialGradient>
          <RadialGradient id="bottom" cx="85%" cy="95%" rx="70%" ry="28%">
            <Stop offset="0" stopColor={BRAND.green} stopOpacity="0.16" />
            <Stop offset="1" stopColor={BRAND.green} stopOpacity="0" />
          </RadialGradient>
        </Defs>
        <Rect x="0" y="0" width="100%" height="100%" fill="url(#top)" />
        <Rect x="0" y="0" width="100%" height="100%" fill="url(#bottom)" />
      </Svg>
      <ScrollView
        contentContainerStyle={{ flexGrow: 1, paddingTop: insets.top + 40, paddingBottom: insets.bottom + 24, paddingHorizontal: 24, justifyContent: 'space-between', gap: 28 }}
        showsVerticalScrollIndicator={false}
      >
        <View style={{ alignItems: 'center', gap: 12 }}>
          <Image source={require('../../assets/logo.png')} style={{ width: 108, height: 108, borderRadius: 28 }} accessibilityLabel="Money Manager logo" />
          <Text style={{ color: BRAND.text, fontSize: 34, fontWeight: '800', letterSpacing: -0.8, marginTop: 6 }}>Money Manager</Text>
          <Text style={{ color: BRAND.textSoft, fontSize: 16, textAlign: 'center' }}>Your money, tracked automatically.</Text>
        </View>

        <View style={{ gap: 16, padding: 18, borderRadius: 24, backgroundColor: BRAND.card, borderWidth: StyleSheet.hairlineWidth * 2, borderColor: BRAND.border }}>
          {FEATURES.map((f) => (
            <View key={f.icon} style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <View style={{ width: 38, height: 38, borderRadius: 19, backgroundColor: BRAND.iconWell, alignItems: 'center', justifyContent: 'center' }}>
                <Icon name={f.icon} size={20} color={BRAND.icon} />
              </View>
              <Text style={{ flex: 1, color: BRAND.text, fontSize: 15, fontWeight: '600' }}>{f.text}</Text>
            </View>
          ))}
        </View>

        <View style={{ gap: 12 }}>
          {unavailable ? (
            <>
              <BrandButton title="Use without signing in" icon="arrow-right" primary onPress={skip} />
              <BrandButton title="Continue with Google" icon="google" disabled onPress={signIn} />
              <Text style={{ color: BRAND.textSoft, fontSize: 13, textAlign: 'center' }}>{unavailable}</Text>
            </>
          ) : (
            <>
              <BrandButton title="Continue with Google" icon="google" primary busy={busy} onPress={signIn} />
              <BrandButton title="Use without signing in" onPress={skip} />
            </>
          )}
          {error ? <Text style={{ color: '#FCA5A5', fontSize: 13, textAlign: 'center' }}>{error}</Text> : null}
          <Text style={{ color: BRAND.textFaint, fontSize: 12, textAlign: 'center', marginTop: 4 }}>
            Your data stays on this phone. Google is used only for sign-in and your Drive backup.
          </Text>
        </View>
      </ScrollView>
    </View>
  );
}

const BRAND = {
  bg: '#0E1B26',
  bgTop: '#0F2430',
  bgBottom: '#0A121B',
  teal: '#2DD4BF',
  green: '#34D399',
  text: '#FFFFFF',
  textSoft: 'rgba(255,255,255,0.78)',
  textFaint: 'rgba(255,255,255,0.6)',
  card: 'rgba(255,255,255,0.06)',
  border: 'rgba(255,255,255,0.12)',
  iconWell: 'rgba(45,212,191,0.16)',
  icon: '#5EEAD4',
};

function BrandButton({ title, icon, primary, disabled, busy, onPress }: { title: string; icon?: string; primary?: boolean; disabled?: boolean; busy?: boolean; onPress: () => void }) {
  const fg = primary ? '#062A26' : disabled ? 'rgba(255,255,255,0.55)' : BRAND.text;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || busy}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      style={({ pressed }) => ({ borderRadius: 28, overflow: 'hidden', transform: [{ scale: pressed ? 0.98 : 1 }] })}
    >
      {primary ? <LinearGradient colors={['#5EEAD4', '#2DD4BF', '#34D399']} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={StyleSheet.absoluteFill} /> : null}
      <View
        style={{
          height: 54,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 10,
          borderRadius: 28,
          borderWidth: primary ? 0 : 1.5,
          borderColor: disabled ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.32)',
          backgroundColor: primary ? 'transparent' : 'rgba(255,255,255,0.04)',
        }}
      >
        {busy ? <ActivityIndicator color={fg} /> : icon ? <Icon name={icon} size={20} color={fg} /> : null}
        <Text style={{ color: fg, fontSize: 16, fontWeight: '700' }}>{title}</Text>
      </View>
    </Pressable>
  );
}
