import React, { useEffect, useState } from 'react';
import { Animated, Pressable, StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { router, type Tabs } from 'expo-router';
import { LinearGradient } from 'expo-linear-gradient';
import { useTheme, withAlpha } from '@/theme';
import { Text } from './AppText';
import { GlassSurface, Icon, tapFeedback } from './ui';

type TabBarProps = Parameters<NonNullable<React.ComponentProps<typeof Tabs>['tabBar']>>[0];

/** Size of the round "+" button. */
const FAB = 58;
/** Icon row height; the bar adds 5 padding + border around it (~62dp). */
const BAR_H = 50;
const PAD = 5;
const RADIUS = BAR_H / 2 + PAD;
/** Gap between the active pill and its tab slot edges. */
const PILL_INSET = 8;
/** Extra side gap so the bar is a short centred pill; the "+" stays at the screen edge. */
const BAR_INSET = 22;

/** Icon-only tabs: solid glyphs that read on their own (label stays for screen readers). */
const ICONS: Record<string, string> = {
  index: 'home-variant',
  transactions: 'receipt-text',
  reports: 'chart-box',
  more: 'view-grid',
  admin: 'shield-account',
};

/**
 * Floating glass pill tab bar (iOS 26 style): a sliding pill marks the active
 * tab, and a round gradient "+" button floating above it (bottom-right) opens a small menu:
 * add a transaction, or a money reminder (money lent to someone).
 */
export function GlassTabBar({ state, descriptors, navigateToTab, insets }: TabBarProps) {
  const t = useTheme();
  const bar = t.tabBar;
  const [width, setWidth] = useState(0);
  const [x] = useState(() => new Animated.Value(0));
  const count = state.routes.length;
  const tabW = width > 0 ? width / count : 0;
  const [menu, setMenu] = useState(false);
  const [menuAnim] = useState(() => new Animated.Value(0));

  useEffect(() => {
    Animated.spring(menuAnim, { toValue: menu ? 1 : 0, useNativeDriver: true, damping: 18, stiffness: 240, mass: 0.7 }).start();
  }, [menu, menuAnim]);

  const go = (href: Parameters<typeof router.push>[0]) => {
    tapFeedback();
    setMenu(false);
    router.push(href);
  };

  useEffect(() => {
    Animated.spring(x, { toValue: state.index * tabW, useNativeDriver: true, damping: 17, stiffness: 200, mass: 0.9 }).start();
  }, [state.index, tabW, x]);

  const tabs = (
    <View style={{ flexDirection: 'row', height: BAR_H }} onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}>
          {tabW > 0 ? (
            <Animated.View pointerEvents="none" style={{ position: 'absolute', top: 0, bottom: 0, left: PILL_INSET, width: tabW - PILL_INSET * 2, borderRadius: BAR_H / 2, backgroundColor: bar.pill, transform: [{ translateX: x }] }} />
          ) : null}
          {state.routes.map((route, i) => {
            const focused = i === state.index;
            const opts = descriptors[route.key]?.options ?? {};
            const label = typeof opts.title === 'string' ? opts.title : route.name;
            const icon = ICONS[route.name] ?? 'circle';
            const color = focused ? bar.fg : bar.fgMuted;
            return (
              <Pressable
                key={route.key}
                accessibilityRole="tab"
                accessibilityState={{ selected: focused }}
                accessibilityLabel={label}
                onPress={() => {
                  tapFeedback();
                  if (!focused) navigateToTab(route.key);
                }}
                style={({ pressed }) => ({ flex: 1, alignItems: 'center', justifyContent: 'center', transform: [{ scale: pressed ? 0.88 : 1 }] })}
              >
                <Icon name={icon} size={27} color={color} />
              </Pressable>
            );
          })}
        </View>
  );

  const add = (
    <Pressable
      accessibilityLabel={menu ? 'Close menu' : 'Add'}
      accessibilityState={{ expanded: menu }}
      onPress={() => {
        tapFeedback();
        setMenu(!menu);
      }}
      style={({ pressed }) => [
        styles.shadow,
        { alignSelf: 'flex-end', marginRight: 4, borderRadius: FAB / 2, elevation: 10, shadowColor: t.primary, shadowOpacity: 0.45, transform: [{ scale: pressed ? 0.9 : 1 }] },
      ]}
    >
      <LinearGradient
        colors={t.gradient}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 1 }}
        style={{ width: FAB, height: FAB, borderRadius: FAB / 2, alignItems: 'center', justifyContent: 'center', overflow: 'hidden', borderWidth: 1, borderColor: 'rgba(255,255,255,0.4)' }}
      >
        <LinearGradient pointerEvents="none" colors={['rgba(255,255,255,0.35)', 'rgba(255,255,255,0)']} start={{ x: 0, y: 0 }} end={{ x: 0, y: 0.7 }} style={StyleSheet.absoluteFill} />
        <Animated.View style={{ transform: [{ rotate: menuAnim.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '135deg'] }) }] }}>
          <Icon name="plus" size={30} color="#fff" />
        </Animated.View>
      </LinearGradient>
    </Pressable>
  );

  const items: { key: string; label: string; icon: string; color: string; href: Parameters<typeof router.push>[0] }[] = [
    { key: 'txn', label: 'Add transaction', icon: 'swap-vertical-circle', color: t.primary, href: '/transaction/new' },
    { key: 'lend', label: 'Money reminder', icon: 'hand-coin', color: t.warning, href: '/lent' },
    { key: 'pocket', label: 'Pocket savings', icon: 'wallet-giftcard', color: '#9333EA', href: '/pocket' },
  ];
  const menuView = (
    <Animated.View
      pointerEvents={menu ? 'box-none' : 'none'}
      style={{
        alignItems: 'flex-end',
        gap: 10,
        marginRight: 4,
        opacity: menuAnim,
        transform: [{ translateY: menuAnim.interpolate({ inputRange: [0, 1], outputRange: [24, 0] }) }, { scale: menuAnim.interpolate({ inputRange: [0, 1], outputRange: [0.9, 1] }) }],
      }}
    >
      {items.map((it) => (
        <Pressable
          key={it.key}
          accessibilityRole="button"
          accessibilityLabel={it.label}
          onPress={() => go(it.href)}
          style={({ pressed }) => [
            styles.shadow,
            {
              flexDirection: 'row',
              alignItems: 'center',
              gap: 10,
              paddingLeft: 16,
              paddingRight: 8,
              height: 50,
              borderRadius: 25,
              backgroundColor: t.card,
              borderWidth: StyleSheet.hairlineWidth * 2,
              borderColor: t.glassBorder,
              elevation: 8,
              shadowColor: t.shadow,
              shadowOpacity: t.dark ? 0.5 : 0.18,
              transform: [{ scale: pressed ? 0.95 : 1 }],
            },
          ]}
        >
          <Text style={{ color: t.text, fontSize: 15, fontWeight: '700' }}>{it.label}</Text>
          <View style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: withAlpha(it.color, 0.16), alignItems: 'center', justifyContent: 'center' }}>
            <Icon name={it.icon} size={22} color={it.color} />
          </View>
        </Pressable>
      ))}
    </Animated.View>
  );

  return (
    <>
      {/* Tap outside the menu to close it */}
      {menu ? <Pressable accessibilityLabel="Close menu" onPress={() => setMenu(false)} style={[StyleSheet.absoluteFill, { backgroundColor: withAlpha(t.dark ? '#000000' : '#0B1020', 0.35) }]} /> : null}
    <View pointerEvents="box-none" style={{ position: 'absolute', left: 0, right: 0, bottom: Math.max(insets.bottom, 8) + 14, paddingHorizontal: 14, gap: 12 }}>
      {menuView}
      {/* "+" floats above the bar, bottom-right */}
      {add}
      <View style={[styles.shadow, { shadowColor: t.shadow, shadowOpacity: t.dark ? 0.5 : 0.16, elevation: bar.colors ? 10 : 0, borderRadius: RADIUS, marginHorizontal: BAR_INSET }]}>
        {bar.colors ? (
          <LinearGradient colors={bar.colors} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={{ borderRadius: RADIUS, padding: PAD, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth * 2, borderColor: 'rgba(255,255,255,0.25)' }}>
            <LinearGradient pointerEvents="none" colors={['rgba(255,255,255,0.22)', 'rgba(255,255,255,0)']} start={{ x: 0, y: 0 }} end={{ x: 0, y: 0.7 }} style={StyleSheet.absoluteFill} />
            {tabs}
          </LinearGradient>
        ) : (
          // Frosted glass: mostly opaque so page text behind can't be read, with a soft theme tint and sheen.
          <GlassSurface strong radius={RADIUS} style={{ padding: PAD, backgroundColor: withAlpha(t.card, t.dark ? 0.88 : 0.9) }}>
            <LinearGradient
              pointerEvents="none"
              colors={[withAlpha(t.primary, t.dark ? 0.1 : 0.07), withAlpha(t.primary, 0)]}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
              style={StyleSheet.absoluteFill}
            />
            {tabs}
          </GlassSurface>
        )}
      </View>
    </View>
    </>
  );
}

const styles = StyleSheet.create({
  shadow: { shadowRadius: 20, shadowOffset: { width: 0, height: 10 } },
});
