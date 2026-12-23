import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Animated, Easing, Image, RefreshControl, StyleSheet, View } from 'react-native';
import { Text } from './AppText';
import { useSQLiteContext } from 'expo-sqlite';
import * as Haptics from 'expo-haptics';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useTheme } from '@/theme';
import { refreshAll } from '@/lib/refresh';

export type PullRefresh = {
  /** Put on the ScrollView / SectionList. */
  control: React.ReactElement<React.ComponentProps<typeof RefreshControl>>;
  /** Render once inside the screen (absolute, over the content). */
  bubble: React.ReactNode;
  refreshing: boolean;
  refresh: () => Promise<void>;
};

/**
 * Pull down on a screen → the app logo drops in, wiggles while SMS / bills / Sheet
 * are refreshed, shows a tick with the result, then springs back up.
 * The native spinner only marks the pull; the logo bubble is the loading animation.
 */
export function usePullRefresh(top = 8): PullRefresh {
  const db = useSQLiteContext();
  const t = useTheme();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const running = useRef(false);

  const refresh = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    setMsg(null);
    setBusy(true);
    const started = Date.now();
    let text = 'Up to date';
    try {
      text = await refreshAll(db);
    } catch {
      text = 'Could not refresh';
    }
    // keep the animation on screen long enough to be seen
    const wait = 900 - (Date.now() - started);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    running.current = false;
    setBusy(false);
    setMsg(text);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  }, [db]);

  const control = <RefreshControl refreshing={false} onRefresh={refresh} colors={[t.primary]} tintColor={t.primary} progressBackgroundColor={t.card} />;
  const bubble = <RefreshBubble busy={busy} msg={msg} top={top} onDone={() => setMsg(null)} />;
  return { control, bubble, refreshing: busy, refresh };
}

function RefreshBubble({ busy, msg, top, onDone }: { busy: boolean; msg: string | null; top: number; onDone: () => void }) {
  const t = useTheme();
  const [show] = useState(() => new Animated.Value(0));
  const [wiggle] = useState(() => new Animated.Value(0));
  const [pop] = useState(() => new Animated.Value(0));
  const visible = busy || !!msg;

  // drop in / spring back up
  useEffect(() => {
    Animated.spring(show, { toValue: visible ? 1 : 0, useNativeDriver: true, damping: visible ? 11 : 16, stiffness: 170, mass: 0.8 }).start();
  }, [visible, show]);

  // wiggle + pulse while loading (Snapchat-style)
  useEffect(() => {
    if (!busy) {
      wiggle.stopAnimation();
      wiggle.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(wiggle, { toValue: 1, duration: 140, easing: Easing.out(Easing.quad), useNativeDriver: true }),
        Animated.timing(wiggle, { toValue: -1, duration: 280, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
        Animated.timing(wiggle, { toValue: 0, duration: 140, easing: Easing.in(Easing.quad), useNativeDriver: true }),
        Animated.delay(120),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [busy, wiggle]);

  // tick pops in, then the bubble leaves after a moment
  useEffect(() => {
    if (!msg) {
      pop.setValue(0);
      return;
    }
    Animated.spring(pop, { toValue: 1, useNativeDriver: true, damping: 9, stiffness: 220 }).start();
    const id = setTimeout(onDone, 1600);
    return () => clearTimeout(id);
  }, [msg, pop, onDone]);

  const translateY = show.interpolate({ inputRange: [0, 1], outputRange: [-90, 0] });
  const rotate = wiggle.interpolate({ inputRange: [-1, 1], outputRange: ['-14deg', '14deg'] });
  const scale = wiggle.interpolate({ inputRange: [-1, 0, 1], outputRange: [1.08, 1, 1.08] });

  return (
    <Animated.View
      pointerEvents="none"
      style={{ position: 'absolute', top, left: 0, right: 0, alignItems: 'center', zIndex: 50, opacity: show, transform: [{ translateY }] }}
    >
      <View
        style={[
          styles.pill,
          { backgroundColor: t.card, borderColor: t.glassBorder, shadowColor: t.shadow, shadowOpacity: t.dark ? 0.5 : 0.18 },
        ]}
      >
        <Animated.View style={{ transform: [{ rotate }, { scale }] }}>
          <Image source={require('../../assets/logo.png')} style={{ width: 30, height: 30, borderRadius: 9 }} />
          {msg ? (
            <Animated.View style={[styles.tick, { backgroundColor: msg === 'Could not refresh' ? t.danger : t.income, transform: [{ scale: pop }] }]}>
              <MaterialCommunityIcons name={msg === 'Could not refresh' ? 'close' : 'check'} size={11} color="#fff" />
            </Animated.View>
          ) : null}
        </Animated.View>
        <Text numberOfLines={1} style={{ color: t.text, fontSize: 13, fontWeight: '700', maxWidth: 240 }}>
          {busy ? 'Refreshing…' : msg}
        </Text>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingLeft: 8,
    paddingRight: 16,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth * 2,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  },
  tick: {
    position: 'absolute',
    right: -5,
    bottom: -5,
    width: 17,
    height: 17,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: '#fff',
  },
});
