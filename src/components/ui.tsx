/**
 * Design system — iOS-style "liquid glass":
 * soft accent glow backdrop, translucent glass cards with a top sheen,
 * pill buttons / chips, sliding-pill segmented control, iOS sheets.
 * iOS gets a real BlurView on floating surfaces; Android uses frosted
 * translucent fills (real Android blur needs a BlurTargetView per screen).
 */
import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { Text, TextInput } from './AppText';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { BlurView } from 'expo-blur';
import { buzz } from '@/lib/haptics';
import Svg, { Defs, RadialGradient, Rect, Stop } from 'react-native-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { create } from 'zustand';
import { useTheme, withAlpha } from '@/theme';
import { usePullRefresh, type PullRefresh } from './PullRefresh';

export type IconName = React.ComponentProps<typeof MaterialCommunityIcons>['name'];

export function Icon({ name, size = 20, color }: { name: string; size?: number; color?: string }) {
  const t = useTheme();
  return <MaterialCommunityIcons name={name as IconName} size={size} color={color ?? t.text} />;
}

export const tapFeedback = () => {
  buzz.select();
};

/* ------------------------------------------------------------------ */
/* Text                                                                 */
/* ------------------------------------------------------------------ */

type TVariant = 'hero' | 'largeTitle' | 'title' | 'h2' | 'body' | 'label' | 'muted' | 'small' | 'tiny';

const T_STYLES: Record<TVariant, TextStyle> = {
  hero: { fontSize: 32, fontWeight: '800', letterSpacing: -0.8 },
  largeTitle: { fontSize: 34, fontWeight: '800', letterSpacing: -0.9 },
  title: { fontSize: 22, fontWeight: '700', letterSpacing: -0.4 },
  h2: { fontSize: 17, fontWeight: '700', letterSpacing: -0.2 },
  body: { fontSize: 15 },
  label: { fontSize: 15, fontWeight: '600', letterSpacing: -0.1 },
  muted: { fontSize: 14 },
  small: { fontSize: 13 },
  tiny: { fontSize: 11.5 },
};

export function T({
  v = 'body',
  color,
  style,
  children,
  numberOfLines,
  fit,
}: {
  v?: TVariant;
  color?: string;
  style?: StyleProp<TextStyle>;
  children: React.ReactNode;
  numberOfLines?: number;
  /** One line that shrinks to fit (big amounts on small phones). */
  fit?: boolean;
}) {
  const t = useTheme();
  const c = color ?? (v === 'muted' || v === 'small' || v === 'tiny' ? t.textMuted : t.text);
  return (
    <Text
      numberOfLines={fit ? 1 : numberOfLines}
      adjustsFontSizeToFit={fit}
      minimumFontScale={fit ? 0.5 : undefined}
      style={[T_STYLES[v], { color: c }, style]}
    >
      {children}
    </Text>
  );
}

/* ------------------------------------------------------------------ */
/* Backdrop + glass                                                     */
/* ------------------------------------------------------------------ */

/** Soft accent glow behind every screen (radial "mesh" blobs). */
export function Backdrop({ intense }: { intense?: boolean }) {
  const t = useTheme();
  const k = intense ? 1.35 : 1;
  const [g1, g2, g3] = t.glow;
  if (t.glowLevel === 0 && !intense) return <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: t.bg }]} />;
  const full = t.glowLevel === 3 || intense;
  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: t.bg }]}>
      <Svg width="100%" height="100%" preserveAspectRatio="none">
        <Defs>
          <RadialGradient id="g1" cx="10%" cy="2%" rx={`${70 * k}%`} ry={`${38 * k}%`}>
            <Stop offset="0" stopColor={g1} stopOpacity="1" />
            <Stop offset="1" stopColor={g1} stopOpacity="0" />
          </RadialGradient>
          <RadialGradient id="g2" cx="100%" cy="30%" rx={`${60 * k}%`} ry={`${30 * k}%`}>
            <Stop offset="0" stopColor={g2} stopOpacity="1" />
            <Stop offset="1" stopColor={g2} stopOpacity="0" />
          </RadialGradient>
          <RadialGradient id="g3" cx="20%" cy="85%" rx={`${70 * k}%`} ry={`${30 * k}%`}>
            <Stop offset="0" stopColor={g3} stopOpacity="1" />
            <Stop offset="1" stopColor={g3} stopOpacity="0" />
          </RadialGradient>
        </Defs>
        <Rect x="0" y="0" width="100%" height="100%" fill="url(#g1)" />
        {full ? <Rect x="0" y="0" width="100%" height="100%" fill="url(#g2)" /> : null}
        {full ? <Rect x="0" y="0" width="100%" height="100%" fill="url(#g3)" /> : null}
      </Svg>
    </View>
  );
}

/**
 * Glass surface: blur (iOS) or frosted fill (Android) + top sheen + hairline
 * light border. `strong` = more opaque, for floating bars and sheets.
 */
export function GlassSurface({
  children,
  style,
  strong,
  opaque,
  radius = 24,
}: {
  children?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  strong?: boolean;
  /** Solid surface (popups): nothing behind may show through. */
  opaque?: boolean;
  radius?: number;
}) {
  const t = useTheme();
  // Android has no live blur here, so a translucent floating bar lets text behind it show through: make it solid.
  const solid = opaque || (strong && Platform.OS !== 'ios');
  const ios = Platform.OS === 'ios' && !solid;
  return (
    <View
      style={[
        {
          borderRadius: radius,
          overflow: 'hidden',
          borderWidth: StyleSheet.hairlineWidth * 2,
          borderColor: t.glassBorder,
          backgroundColor: solid ? t.card : ios ? 'transparent' : t.glass,
        },
        style,
      ]}
    >
      {ios ? (
        <BlurView
          intensity={strong ? 80 : 50}
          tint={t.dark ? 'systemThinMaterialDark' : 'systemThinMaterialLight'}
          style={[StyleSheet.absoluteFill, { backgroundColor: strong ? t.glass : withAlpha(t.dark ? '#1E2434' : '#FFFFFF', 0.35) }]}
        />
      ) : null}
      <LinearGradient pointerEvents="none" colors={t.glassSheen} start={{ x: 0, y: 0 }} end={{ x: 0, y: 0.6 }} style={StyleSheet.absoluteFill} />
      {children}
    </View>
  );
}

const shadowFor = (t: ReturnType<typeof useTheme>, lift = 1): ViewStyle => ({
  shadowColor: t.shadow,
  shadowOpacity: t.dark ? 0.4 : 0.08 * lift,
  shadowRadius: 18 * lift,
  shadowOffset: { width: 0, height: 8 * lift },
  // Android draws elevation shadows *through* translucent views (shows as a box inside the card).
  elevation: 0,
});

/* ------------------------------------------------------------------ */
/* Layout                                                               */
/* ------------------------------------------------------------------ */

/** Content never grows wider than this (tablets, landscape, web): centred column. */
/** Scroll room at the bottom of tab screens for the floating tab bar and the "+" button above it. */
export const TAB_BAR_SPACE = 210;

export const MAX_CONTENT_WIDTH = 720;
export const contentColumn: ViewStyle = { width: '100%', maxWidth: MAX_CONTENT_WIDTH, alignSelf: 'center' };

export function Screen({
  children,
  scroll = true,
  padded = true,
  style,
  refreshControl,
  scrim,
  refreshable = true,
  pull,
}: {
  children: React.ReactNode;
  scroll?: boolean;
  padded?: boolean;
  style?: StyleProp<ViewStyle>;
  refreshControl?: React.ComponentProps<typeof ScrollView>['refreshControl'];
  /** Tab screens (no top bar): frost the status-bar strip so content scrolls under it cleanly. */
  scrim?: boolean;
  /** Pull down to refresh (SMS, bills, Sheet, data) with the logo animation. On by default. */
  refreshable?: boolean;
  /** A screen's own usePullRefresh(), when it also refreshes from a button. */
  pull?: PullRefresh;
}) {
  const pad = padded ? { padding: 16, gap: 14 } : null;
  const insets = useSafeAreaInsets();
  const own = usePullRefresh(scrim ? insets.top + 8 : 8);
  const pr = pull ?? own;
  const pullOn = scroll && refreshable && !refreshControl;
  return (
    <View style={{ flex: 1 }}>
      <Backdrop />
      {scroll ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={[contentColumn, pad, { paddingBottom: scrim ? TAB_BAR_SPACE : 130 }, style]}
          keyboardShouldPersistTaps="handled"
          refreshControl={refreshControl ?? (pullOn ? pr.control : undefined)}
          showsVerticalScrollIndicator={false}
        >
          {children}
        </ScrollView>
      ) : (
        <View style={[{ flex: 1 }, contentColumn, pad, style]}>{children}</View>
      )}
      {scrim ? <StatusBarScrim /> : null}
      {pullOn ? pr.bubble : null}
    </View>
  );
}

/** Frosted strip behind the status bar (time / battery) for screens without a top bar. */
export function StatusBarScrim() {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <View pointerEvents="none" style={{ position: 'absolute', top: 0, left: 0, right: 0, height: insets.top, overflow: 'hidden' }}>
      {Platform.OS === 'ios' ? (
        <BlurView intensity={60} tint={t.dark ? 'systemChromeMaterialDark' : 'systemChromeMaterialLight'} style={StyleSheet.absoluteFill} />
      ) : (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: t.bg }]} />
      )}
    </View>
  );
}

/** Measures the width a view really gets (for charts that need pixel widths). */
export function useLayoutWidth(): [number, (e: LayoutChangeEvent) => void] {
  const [width, setWidth] = useState(0);
  const onLayout = (e: LayoutChangeEvent) => {
    const w = Math.floor(e.nativeEvent.layout.width);
    setWidth((prev) => (Math.abs(prev - w) > 1 ? w : prev));
  };
  return [width, onLayout];
}

/**
 * Equal-width grid that always fits its container: item width is computed from
 * the measured width (no "23%" + gap overflow). With `minItemWidth` the column
 * count adapts to the screen (more columns on tablets).
 */
export function Grid({
  children,
  columns = 3,
  minItemWidth,
  maxColumns = 8,
  gap = 10,
}: {
  children: React.ReactNode;
  columns?: number;
  minItemWidth?: number;
  maxColumns?: number;
  gap?: number;
}) {
  const [width, onLayout] = useLayoutWidth();
  const cols = minItemWidth && width ? Math.min(maxColumns, Math.max(1, Math.floor((width + gap) / (minItemWidth + gap)))) : columns;
  const item = width ? Math.floor(((width - gap * (cols - 1)) / cols) * 10) / 10 : 0;
  const items = React.Children.toArray(children);
  return (
    <View onLayout={onLayout} style={{ flexDirection: 'row', flexWrap: 'wrap', gap, minHeight: width ? undefined : 1 }}>
      {width
        ? items.map((child, i) => (
            <View key={React.isValidElement(child) && child.key != null ? child.key : i} style={{ width: item }}>
              {child}
            </View>
          ))
        : null}
    </View>
  );
}

/**
 * Tab-screen header: iOS large title + round glass action buttons, and an
 * optional gradient "hero" glass card underneath (content there is white).
 */
export function GradientHeader({
  title,
  subtitle,
  right,
  children,
}: {
  title: string;
  subtitle?: string;
  right?: React.ReactNode;
  children?: React.ReactNode;
}) {
  const insets = useSafeAreaInsets();
  return (
    <View style={[contentColumn, { paddingTop: insets.top + 8, paddingHorizontal: 16, gap: 14 }]}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12 }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          {subtitle ? (
            <T v="small" numberOfLines={1}>
              {subtitle}
            </T>
          ) : null}
          <T v="largeTitle" fit>
            {title}
          </T>
        </View>
        <View style={{ flexDirection: 'row', gap: 8, paddingBottom: 4 }}>{right}</View>
      </View>
      {children ? <HeroCard>{children}</HeroCard> : null}
    </View>
  );
}

/** Accent-gradient glass card for hero numbers. Text inside should be white. */
export function HeroCard({ children, style }: { children: React.ReactNode; style?: StyleProp<ViewStyle> }) {
  const t = useTheme();
  return (
    <View style={[{ borderRadius: 28 }, shadowFor(t, 1.4), { shadowColor: t.heroColors[1], shadowOpacity: t.dark ? 0.5 : 0.28 }]}>
      <LinearGradient
        colors={t.heroColors}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 1 }}
        style={[{ borderRadius: 28, padding: 18, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth * 2, borderColor: 'rgba(255,255,255,0.35)' }, style]}
      >
        {/* glass sheen + a soft light orb */}
        <LinearGradient pointerEvents="none" colors={['rgba(255,255,255,0.28)', 'rgba(255,255,255,0)']} start={{ x: 0, y: 0 }} end={{ x: 0, y: 0.55 }} style={StyleSheet.absoluteFill} />
        <View pointerEvents="none" style={{ position: 'absolute', width: 220, height: 220, borderRadius: 110, right: -70, top: -90, backgroundColor: 'rgba(255,255,255,0.14)' }} />
        {children}
      </LinearGradient>
    </View>
  );
}

/** Round glass icon button (header actions). */
export function HeaderIconButton({ icon, onPress, badge, accessibilityLabel }: { icon: string; onPress: () => void; badge?: number; accessibilityLabel?: string }) {
  const t = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={() => {
        tapFeedback();
        onPress();
      }}
      hitSlop={6}
      style={({ pressed }) => ({ transform: [{ scale: pressed ? 0.92 : 1 }] })}
    >
      <GlassSurface radius={22} style={[{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }, shadowFor(t, 0.6)]}>
        <Icon name={icon} color={t.text} size={21} />
      </GlassSurface>
      {badge ? (
        <View style={{ position: 'absolute', top: -3, right: -3, minWidth: 19, height: 19, borderRadius: 10, backgroundColor: t.danger, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4, borderWidth: 2, borderColor: t.bg }}>
          <Text style={{ fontSize: 10, fontWeight: '800', color: '#fff' }}>{badge > 99 ? '99+' : badge}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

const OUTER_KEYS = ['flex', 'flexGrow', 'flexShrink', 'flexBasis', 'width', 'minWidth', 'maxWidth', 'alignSelf', 'margin', 'marginTop', 'marginBottom', 'marginHorizontal', 'marginVertical', 'marginLeft', 'marginRight'] as const;

/** Splits a style into the part that sizes / places the card (outer) and the rest (inner). */
function splitCardStyle(style: StyleProp<ViewStyle>) {
  const flat = { ...(StyleSheet.flatten(style) ?? {}) } as Record<string, unknown>;
  const outer: Record<string, unknown> = {};
  for (const k of OUTER_KEYS)
    if (flat[k] !== undefined) {
      outer[k] = flat[k];
      delete flat[k];
    }
  const fills = outer.flex !== undefined || outer.flexGrow !== undefined;
  return { outer: outer as ViewStyle, inner: { ...(flat as ViewStyle), ...(fills ? { flexGrow: 1 } : null) } };
}

export function Card({ children, style, onPress, padded = true }: { children: React.ReactNode; style?: StyleProp<ViewStyle>; onPress?: () => void; padded?: boolean }) {
  const t = useTheme();
  const { outer, inner: innerStyle } = splitCardStyle(style);
  const inner = (
    <GlassSurface style={[{ padding: padded ? 16 : 0 }, innerStyle]} radius={24}>
      {children}
    </GlassSurface>
  );
  if (onPress)
    return (
      <Pressable
        onPress={() => {
          tapFeedback();
          onPress();
        }}
        style={({ pressed }) => [shadowFor(t), { borderRadius: 24, transform: [{ scale: pressed ? 0.97 : 1 }], opacity: pressed ? 0.92 : 1 }, outer]}
      >
        {inner}
      </Pressable>
    );
  return <View style={[shadowFor(t), { borderRadius: 24 }, outer]}>{inner}</View>;
}

/** Alias used by new screens. */
export const GlassCard = Card;

export function SectionTitle({ title, action, onAction }: { title: string; action?: string; onAction?: () => void }) {
  const t = useTheme();
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 2 }}>
      <T v="h2">{title}</T>
      {action ? (
        <Pressable onPress={onAction} hitSlop={8} style={{ backgroundColor: t.primarySoft, paddingHorizontal: 12, paddingVertical: 5, borderRadius: 999 }}>
          <Text style={{ color: t.primary, fontWeight: '700', fontSize: 13 }}>{action}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export const Divider = () => {
  const t = useTheme();
  return <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: t.border, marginVertical: 4 }} />;
};

/* ------------------------------------------------------------------ */
/* Controls                                                             */
/* ------------------------------------------------------------------ */

export function Button({
  title,
  onPress,
  variant = 'primary',
  icon,
  loading,
  disabled,
  small,
  style,
}: {
  title: string;
  onPress?: () => void;
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'gradient';
  icon?: string;
  loading?: boolean;
  disabled?: boolean;
  small?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const t = useTheme();
  const bg = { primary: t.primary, secondary: t.primarySoft, ghost: 'transparent', danger: withAlpha(t.danger, 0.13), gradient: 'transparent' }[variant];
  const fg = { primary: t.onPrimary, secondary: t.primary, ghost: t.primary, danger: t.danger, gradient: '#fff' }[variant];
  const inner = (
    <>
      {loading ? <ActivityIndicator color={fg} size="small" /> : icon ? <Icon name={icon} color={fg} size={small ? 16 : 19} /> : null}
      <Text style={{ color: fg, fontWeight: '700', fontSize: small ? 13.5 : 16, letterSpacing: -0.2 }}>{title}</Text>
    </>
  );
  const box: ViewStyle = {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: small ? 38 : 52,
    paddingHorizontal: small ? 14 : 20,
    borderRadius: 999,
  };
  const lifted = variant === 'gradient' || variant === 'primary';
  return (
    <Pressable
      onPress={() => {
        tapFeedback();
        onPress?.();
      }}
      disabled={disabled || loading}
      style={({ pressed }) => [
        { borderRadius: 999, opacity: disabled ? 0.45 : 1, transform: [{ scale: pressed ? 0.97 : 1 }] },
        lifted ? { shadowColor: t.primary, shadowOpacity: t.dark ? 0.45 : 0.3, shadowRadius: 14, shadowOffset: { width: 0, height: 6 }, elevation: 4 } : null,
        style,
      ]}
    >
      {variant === 'gradient' ? (
        <LinearGradient colors={t.gradient} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0.4 }} style={[box, { overflow: 'hidden' }]}>
          <LinearGradient pointerEvents="none" colors={['rgba(255,255,255,0.3)', 'rgba(255,255,255,0)']} start={{ x: 0, y: 0 }} end={{ x: 0, y: 0.7 }} style={StyleSheet.absoluteFill} />
          {inner}
        </LinearGradient>
      ) : (
        <View style={[box, { backgroundColor: bg }]}>{inner}</View>
      )}
    </Pressable>
  );
}

export function Chip({
  label,
  selected,
  onPress,
  icon,
  color,
}: {
  label: string;
  selected?: boolean;
  onPress?: () => void;
  icon?: string;
  color?: string;
}) {
  const t = useTheme();
  const c = color ?? t.primary;
  return (
    <Pressable
      onPress={() => {
        tapFeedback();
        onPress?.();
      }}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        height: 36,
        paddingHorizontal: 14,
        borderRadius: 999,
        backgroundColor: selected ? c : t.glass,
        borderWidth: StyleSheet.hairlineWidth * 2,
        borderColor: selected ? c : t.glassBorder,
        transform: [{ scale: pressed ? 0.95 : 1 }],
      })}
    >
      {icon ? <Icon name={icon} size={15} color={selected ? '#fff' : c} /> : null}
      <Text style={{ fontSize: 13.5, fontWeight: '600', color: selected ? '#fff' : t.text }}>{label}</Text>
    </Pressable>
  );
}

export function ChipRow({ children }: { children: React.ReactNode }) {
  return (
    <ScrollView horizontal nestedScrollEnabled keyboardShouldPersistTaps="handled" showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 8, paddingVertical: 2, paddingRight: 4 }}>
      {children}
    </ScrollView>
  );
}

/** iOS segmented control with an animated sliding pill. */
export function Segmented<K extends string>({ options, value, onChange }: { options: { key: K; label: string; color?: string }[]; value: K; onChange: (k: K) => void }) {
  const t = useTheme();
  const [width, setWidth] = useState(0);
  const index = Math.max(0, options.findIndex((o) => o.key === value));
  const [x] = useState(() => new Animated.Value(0));
  const seg = width > 0 ? (width - 8) / options.length : 0;

  useEffect(() => {
    Animated.spring(x, { toValue: index * seg, useNativeDriver: true, damping: 18, stiffness: 220, mass: 0.8 }).start();
  }, [index, seg, x]);

  const active = options[index];
  return (
    <GlassSurface radius={999} style={{ padding: 4 }}>
      <View style={{ flexDirection: 'row' }} onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width + 8)}>
        {seg > 0 ? (
          <Animated.View
            pointerEvents="none"
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              width: seg,
              borderRadius: 999,
              backgroundColor: active?.color ?? t.primary,
              transform: [{ translateX: x }],
              shadowColor: active?.color ?? t.primary,
              shadowOpacity: 0.35,
              shadowRadius: 8,
              shadowOffset: { width: 0, height: 3 },
              elevation: 3,
            }}
          />
        ) : null}
        {options.map((o) => {
          const sel = o.key === value;
          return (
            <Pressable
              key={o.key}
              onPress={() => {
                tapFeedback();
                onChange(o.key);
              }}
              style={{ flex: 1, height: 38, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4 }}
            >
              <Text numberOfLines={1} style={{ fontWeight: '700', fontSize: 13.5, color: sel ? '#fff' : t.textMuted }}>
                {o.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </GlassSurface>
  );
}

export function Input({ label, icon, right, style, ...rest }: TextInputProps & { label?: string; icon?: string; right?: React.ReactNode }) {
  const t = useTheme();
  const [focused, setFocused] = useState(false);
  return (
    <View style={{ gap: 6 }}>
      {label ? <T v="small">{label}</T> : null}
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          backgroundColor: t.cardAlt,
          borderRadius: 16,
          paddingHorizontal: 14,
          borderWidth: 1.5,
          borderColor: focused ? t.primary : 'transparent',
        }}
      >
        {icon ? <Icon name={icon} size={18} color={focused ? t.primary : t.textFaint} /> : null}
        <TextInput
          placeholderTextColor={t.textFaint}
          style={[{ flex: 1, color: t.text, fontSize: 16, paddingVertical: 12 }, style]}
          {...rest}
          onFocus={(e) => {
            setFocused(true);
            rest.onFocus?.(e);
          }}
          onBlur={(e) => {
            setFocused(false);
            rest.onBlur?.(e);
          }}
        />
        {right}
      </View>
    </View>
  );
}

export function ProgressBar({ value, color, height = 8 }: { value: number; color?: string; height?: number }) {
  const t = useTheme();
  const v = Math.max(0, Math.min(1, value));
  const c = color ?? (value >= 1 ? t.danger : value >= 0.8 ? t.warning : t.primary);
  return (
    <View style={{ height, borderRadius: height, backgroundColor: t.cardAlt, overflow: 'hidden' }}>
      <LinearGradient colors={[withAlpha(c, 0.75), c]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={{ width: `${v * 100}%`, height: '100%', borderRadius: height }} />
    </View>
  );
}

/** App-icon style rounded square with a soft tint. */
export function IconCircle({ icon, color, size = 40 }: { icon: string; color: string; size?: number }) {
  return (
    <View style={{ width: size, height: size, borderRadius: size * 0.32, backgroundColor: withAlpha(color, 0.16), alignItems: 'center', justifyContent: 'center' }}>
      <Icon name={icon} size={size * 0.52} color={color} />
    </View>
  );
}

export function Row({
  icon,
  iconColor,
  title,
  subtitle,
  right,
  onPress,
  onLongPress,
}: {
  icon?: string;
  iconColor?: string;
  title: string;
  subtitle?: string;
  right?: React.ReactNode;
  onPress?: () => void;
  onLongPress?: () => void;
}) {
  const t = useTheme();
  return (
    <Pressable onPress={onPress} onLongPress={onLongPress} disabled={!onPress && !onLongPress} style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10, opacity: pressed ? 0.6 : 1 })}>
      {icon ? <IconCircle icon={icon} color={iconColor ?? t.primary} size={36} /> : null}
      <View style={{ flex: 1 }}>
        <T v="label" numberOfLines={1}>
          {title}
        </T>
        {subtitle ? (
          <T v="small" numberOfLines={2}>
            {subtitle}
          </T>
        ) : null}
      </View>
      {right ?? (onPress ? <Icon name="chevron-right" color={t.textFaint} /> : null)}
    </Pressable>
  );
}

export function SwitchRow({ icon, title, subtitle, value, onChange, disabled }: { icon?: string; title: string; subtitle?: string; value: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  const t = useTheme();
  return (
    <Row
      icon={icon}
      title={title}
      subtitle={subtitle}
      right={
        <Switch
          value={value}
          onValueChange={(v) => {
            tapFeedback();
            onChange(v);
          }}
          disabled={disabled}
          trackColor={{ true: t.income, false: t.cardAlt }}
          thumbColor="#fff"
          ios_backgroundColor={t.cardAlt}
        />
      }
    />
  );
}

export function EmptyState({ icon, title, subtitle, action, onAction }: { icon: string; title: string; subtitle?: string; action?: string; onAction?: () => void }) {
  const t = useTheme();
  return (
    <View style={{ alignItems: 'center', paddingVertical: 32, gap: 8 }}>
      <IconCircle icon={icon} color={t.primary} size={68} />
      <T v="h2" style={{ marginTop: 6 }}>
        {title}
      </T>
      {subtitle ? (
        <T v="muted" style={{ textAlign: 'center', paddingHorizontal: 24 }}>
          {subtitle}
        </T>
      ) : null}
      {action ? <Button title={action} onPress={onAction} small variant="secondary" style={{ marginTop: 8 }} /> : null}
    </View>
  );
}

/** iOS-style bottom sheet. */
export function Sheet({ visible, onClose, title, children, scroll = true }: { visible: boolean; onClose: () => void; title?: string; children: React.ReactNode; scroll?: boolean }) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <Pressable style={{ flex: 1, backgroundColor: t.overlay }} onPress={onClose} />
        <GlassSurface
          opaque
          radius={32}
          style={[contentColumn, { borderBottomLeftRadius: 0, borderBottomRightRadius: 0, maxHeight: '90%', flexShrink: 1, paddingBottom: insets.bottom + 12 }]}
        >
          <View style={{ alignItems: 'center', paddingTop: 8 }}>
            <View style={{ width: 38, height: 5, borderRadius: 3, backgroundColor: t.textFaint, opacity: 0.5 }} />
          </View>
          {title ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingTop: 10 }}>
              <T v="title">{title}</T>
              <Pressable onPress={onClose} hitSlop={10} style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: t.cardAlt, alignItems: 'center', justifyContent: 'center' }}>
                <Icon name="close" color={t.textMuted} size={18} />
              </Pressable>
            </View>
          ) : null}
          {scroll ? (
            // flexShrink lets the list shrink to the sheet's maxHeight and scroll (without it, content is just clipped)
            <ScrollView
              style={{ flexGrow: 0, flexShrink: 1 }}
              contentContainerStyle={{ padding: 20, gap: 14 }}
              keyboardShouldPersistTaps="handled"
              nestedScrollEnabled
              showsVerticalScrollIndicator
            >
              {children}
            </ScrollView>
          ) : (
            <View style={{ padding: 20, gap: 14, flexShrink: 1 }}>{children}</View>
          )}
        </GlassSurface>
      </KeyboardAvoidingView>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Toast — Dynamic-Island-style pill                                    */
/* ------------------------------------------------------------------ */

type ToastMsg = { id: number; text: string; kind: 'success' | 'error' | 'info' };
const useToastStore = create<{ msg: ToastMsg | null; show: (text: string, kind?: ToastMsg['kind']) => void; hide: () => void }>((set) => ({
  msg: null,
  show: (text, kind = 'success') => set({ msg: { id: Date.now(), text, kind } }),
  hide: () => set({ msg: null }),
}));

export const toast = (text: string, kind: ToastMsg['kind'] = 'success') => {
  if (kind === 'error') buzz.error();
  useToastStore.getState().show(text, kind);
};

export function ToastHost() {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const msg = useToastStore((s) => s.msg);
  const hide = useToastStore((s) => s.hide);
  const [anim] = useState(() => new Animated.Value(0));

  useEffect(() => {
    if (!msg) return;
    anim.setValue(0);
    Animated.spring(anim, { toValue: 1, useNativeDriver: true, damping: 14, stiffness: 180 }).start();
    const timer = setTimeout(() => Animated.timing(anim, { toValue: 0, duration: 220, useNativeDriver: true }).start(() => hide()), 2600);
    return () => clearTimeout(timer);
  }, [msg, anim, hide]);

  if (!msg) return null;
  const color = msg.kind === 'error' ? t.danger : msg.kind === 'info' ? t.transfer : t.income;
  return (
    <Animated.View
      pointerEvents="none"
      style={{
        position: 'absolute',
        top: insets.top + 6,
        alignSelf: 'center',
        maxWidth: '92%',
        opacity: anim,
        transform: [{ translateY: anim.interpolate({ inputRange: [0, 1], outputRange: [-24, 0] }) }, { scale: anim.interpolate({ inputRange: [0, 1], outputRange: [0.85, 1] }) }],
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#0B0F19', paddingVertical: 12, paddingHorizontal: 18, borderRadius: 999, shadowColor: '#000', shadowOpacity: 0.3, shadowRadius: 16, elevation: 10 }}>
        <Icon name={msg.kind === 'error' ? 'alert-circle' : msg.kind === 'info' ? 'information' : 'check-circle'} color={color} size={20} />
        <Text style={{ color: '#fff', fontWeight: '600', fontSize: 14, flexShrink: 1 }} numberOfLines={2}>
          {msg.text}
        </Text>
      </View>
    </Animated.View>
  );
}
