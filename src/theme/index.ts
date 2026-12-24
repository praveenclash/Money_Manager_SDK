import { useMemo } from 'react';
import { useColorScheme } from 'react-native';
import { useSettings } from '@/store/settings';
import { useBatterySaver } from '@/store/battery';

export type PresetAccent = 'teal' | 'violet' | 'ocean' | 'sunset' | 'rose' | 'emerald' | 'midnight';
/** 'custom' = any colour the user picks (accentColor). */
export type AccentKey = PresetAccent | 'custom';

/** Screen background: soft = one gentle glow at the top, glow = three colour blobs, tint = theme-tinted, custom = own colour. */
export type BodyStyle = 'soft' | 'glow' | 'plain' | 'tint' | 'custom';
/** How strongly the tint / custom body colour shows. */
export type BodyStrength = 'light' | 'medium' | 'strong';

export const ACCENTS: Record<PresetAccent, { name: string; primary: string; gradient: [string, string, string] }> = {
  teal: { name: 'Teal', primary: '#0F766E', gradient: ['#0F766E', '#14B8A6', '#2DD4BF'] },
  violet: { name: 'Violet', primary: '#7C3AED', gradient: ['#5B21B6', '#7C3AED', '#C084FC'] },
  ocean: { name: 'Ocean', primary: '#2563EB', gradient: ['#1E3A8A', '#2563EB', '#38BDF8'] },
  sunset: { name: 'Sunset', primary: '#EA580C', gradient: ['#C2410C', '#F97316', '#FBBF24'] },
  rose: { name: 'Rose', primary: '#E11D48', gradient: ['#9F1239', '#E11D48', '#FB7185'] },
  emerald: { name: 'Emerald', primary: '#059669', gradient: ['#065F46', '#059669', '#34D399'] },
  midnight: { name: 'Midnight', primary: '#4F46E5', gradient: ['#0F172A', '#312E81', '#6366F1'] },
};

/** Header look: glass = frosted top bar + accent hero; others colour the top bar too. */
export type BarStyle = 'glass' | 'gradient' | 'solid' | 'custom';
/** Footer (tab bar) look. */
export type FooterStyle = 'glass' | 'accent' | 'dark' | 'custom';

export type BarColors = {
  /** null = frosted glass surface */
  colors: [string, string, string] | null;
  fg: string;
  fgMuted: string;
  /** active-tab pill / button wells on this bar */
  pill: string;
};

export type Theme = {
  dark: boolean;
  accent: AccentKey;
  primary: string;
  gradient: [string, string, string];
  bg: string;
  card: string;
  cardAlt: string;
  border: string;
  text: string;
  textMuted: string;
  textFaint: string;
  income: string;
  expense: string;
  transfer: string;
  warning: string;
  danger: string;
  onPrimary: string;
  overlay: string;
  chartGrid: string;
  /** iOS-style glass surfaces */
  glass: string;
  glassStrong: string;
  glassBorder: string;
  glassSheen: [string, string];
  blurTint: 'light' | 'dark';
  /** soft accent fill for selected pills / icon wells */
  primarySoft: string;
  /** backdrop glow colours */
  glow: [string, string, string];
  shadow: string;
  /** Hero cards (always white text on top). */
  heroColors: [string, string, string];
  navBar: BarColors;
  tabBar: BarColors;
  /** 0 = flat background, 1 = one soft glow, 3 = full colour blobs */
  glowLevel: 0 | 1 | 3;
};

export type Look = {
  headerStyle: BarStyle;
  headerColor: string;
  footerStyle: FooterStyle;
  footerColor: string;
  accentColor: string;
  bodyStyle: BodyStyle;
  bodyColor: string;
  bodyStrength: BodyStrength;
};
const DEFAULT_LOOK: Look = {
  headerStyle: 'glass',
  headerColor: '#2563EB',
  footerStyle: 'glass',
  footerColor: '#0F172A',
  accentColor: '#7C3AED',
  bodyStyle: 'soft',
  bodyStrength: 'medium',
  bodyColor: '#2563EB',
};

const isHex = (c: string | undefined): c is string => !!c && /^#[0-9a-f]{6}$/i.test(c);

/** Mixes two #RRGGBB colours (t = 0 → a, 1 → b). */
export function mix(a: string, b: string, t: number) {
  const p = (h: string, i: number) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16);
  const c = [0, 1, 2].map((i) => Math.round(p(a, i) + (p(b, i) - p(a, i)) * t));
  return '#' + c.map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('');
}

/** Dark → colour → light gradient from one colour. */
export const shades = (hex: string): [string, string, string] => [mix(hex, '#000000', 0.28), hex, mix(hex, '#FFFFFF', 0.22)];

/** Relative luminance 0..1 (to pick white or dark text). */
export function luminance(hex: string) {
  const ch = [0, 1, 2].map((i) => {
    const v = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

const onColor = (hex: string): Pick<BarColors, 'fg' | 'fgMuted' | 'pill'> =>
  luminance(hex) > 0.5
    ? { fg: '#0B1020', fgMuted: 'rgba(11,16,32,0.6)', pill: 'rgba(11,16,32,0.12)' }
    : { fg: '#FFFFFF', fgMuted: 'rgba(255,255,255,0.72)', pill: 'rgba(255,255,255,0.22)' };

const LIGHT = {
  bg: '#EEF1F7',
  card: '#F9FAFD', // opaque twin of `glass` over the backdrop (donut centres etc.)
  cardAlt: 'rgba(120,130,160,0.10)',
  border: 'rgba(60,70,100,0.12)',
  text: '#0B1020',
  textMuted: '#4B5563',
  textFaint: '#9CA3AF',
  income: '#16A34A',
  expense: '#E11D48',
  transfer: '#2563EB',
  warning: '#D97706',
  danger: '#DC2626',
  onPrimary: '#FFFFFF',
  overlay: 'rgba(15,23,42,0.35)',
  chartGrid: 'rgba(60,70,100,0.12)',
  glass: 'rgba(255,255,255,0.62)',
  glassStrong: 'rgba(255,255,255,0.90)',
  glassBorder: 'rgba(255,255,255,0.95)',
  glassSheen: ['rgba(255,255,255,0.55)', 'rgba(255,255,255,0.05)'] as [string, string],
  blurTint: 'light' as const,
  shadow: '#1E293B',
};

const DARK = {
  bg: '#05070D',
  card: '#151A26',
  cardAlt: 'rgba(255,255,255,0.07)',
  border: 'rgba(255,255,255,0.10)',
  text: '#F5F7FB',
  textMuted: '#A3ACBD',
  textFaint: '#6B7280',
  income: '#4ADE80',
  expense: '#FB7185',
  transfer: '#60A5FA',
  warning: '#FBBF24',
  danger: '#F87171',
  onPrimary: '#FFFFFF',
  overlay: 'rgba(0,0,0,0.55)',
  chartGrid: 'rgba(255,255,255,0.08)',
  glass: 'rgba(30,36,52,0.58)',
  glassStrong: 'rgba(22,27,40,0.92)',
  glassBorder: 'rgba(255,255,255,0.12)',
  glassSheen: ['rgba(255,255,255,0.10)', 'rgba(255,255,255,0.0)'] as [string, string],
  blurTint: 'dark' as const,
  shadow: '#000000',
};

export function buildTheme(dark: boolean, accent: AccentKey, partial: Partial<Look> = {}): Theme {
  const look: Look = { ...DEFAULT_LOOK, ...partial };
  const base = dark ? DARK : LIGHT;
  const preset = accent === 'custom' ? null : (ACCENTS[accent] ?? ACCENTS.teal);
  const own = isHex(look.accentColor) ? look.accentColor : DEFAULT_LOOK.accentColor;
  let primary = preset ? preset.primary : own;
  // keep the accent readable on the dark background
  if (dark && accent === 'midnight') primary = '#818CF8';
  else if (dark && luminance(primary) < 0.07) primary = mix(primary, '#FFFFFF', 0.35);
  else if (!dark && luminance(primary) > 0.6) primary = mix(primary, '#000000', 0.35);
  // Midnight starts almost black: lift it on the dark background so the card stays visible.
  const accentGradient: [string, string, string] = preset
    ? dark && accent === 'midnight'
      ? ['#1E1B4B', '#4338CA', '#818CF8']
      : preset.gradient
    : [mix(own, '#000000', 0.25), own, mix(own, '#FFFFFF', 0.35)];
  // Body colour: mixed with white (light mode) or the dark background. Stronger = more colour,
  // but never so much that the normal text colour becomes hard to read.
  const tintFrom = (c: string) => {
    const amounts = dark ? { light: 0.82, medium: 0.68, strong: 0.55 } : { light: 0.86, medium: 0.7, strong: 0.5 };
    let k = amounts[look.bodyStrength] ?? amounts.medium;
    let out = dark ? mix(c, DARK.bg, k) : mix(c, '#FFFFFF', k);
    while (k < 0.97 && (dark ? luminance(out) > 0.06 : luminance(out) < 0.4)) {
      k += 0.03;
      out = dark ? mix(c, DARK.bg, k) : mix(c, '#FFFFFF', k);
    }
    return out;
  };
  const bg =
    look.bodyStyle === 'tint' ? tintFrom(primary) : look.bodyStyle === 'custom' && isHex(look.bodyColor) ? tintFrom(look.bodyColor) : dark ? DARK.bg : LIGHT.bg;
  const glowLevel: 0 | 1 | 3 = look.bodyStyle === 'glow' ? 3 : look.bodyStyle === 'soft' ? 1 : 0;
  const custom = /^#[0-9a-f]{6}$/i.test(look.headerColor) ? look.headerColor : DEFAULT_LOOK.headerColor;
  const heroColors: [string, string, string] =
    look.headerStyle === 'solid' ? [primary, primary, mix(primary, '#FFFFFF', 0.12)] : look.headerStyle === 'custom' ? shades(custom) : accentGradient;
  const glassFg = { fg: base.text, fgMuted: base.textMuted, pill: withAlpha(primary, dark ? 0.22 : 0.13) };
  const navBar: BarColors = look.headerStyle === 'glass' ? { colors: null, ...glassFg } : { colors: heroColors, ...onColor(heroColors[1]) };
  const footCustom = /^#[0-9a-f]{6}$/i.test(look.footerColor) ? look.footerColor : DEFAULT_LOOK.footerColor;
  const tabBar: BarColors =
    look.footerStyle === 'accent'
      ? { colors: accentGradient, ...onColor(accentGradient[1]) }
      : look.footerStyle === 'dark' && dark // in light mode a black bar looks wrong: use glass
        ? { colors: ['#0B0F19', '#111827', '#1F2937'], ...onColor('#111827') }
        : look.footerStyle === 'custom'
          ? { colors: shades(footCustom), ...onColor(footCustom) }
          : { colors: null, fg: primary, fgMuted: base.textMuted, pill: withAlpha(primary, dark ? 0.22 : 0.13) };
  return {
    glowLevel,
    heroColors,
    navBar,
    tabBar,
    ...base,
    bg,
    dark,
    accent,
    primary,
    gradient: accentGradient,
    primarySoft: withAlpha(primary, dark ? 0.22 : 0.13),
    glow:
      glowLevel === 1
        ? [withAlpha(accentGradient[1], dark ? 0.28 : 0.22), withAlpha(accentGradient[2], 0), withAlpha(accentGradient[2], 0)]
        : dark
          ? [withAlpha(accentGradient[1], 0.45), withAlpha(accentGradient[2], 0.3), withAlpha('#6366F1', 0.25)]
          : [withAlpha(accentGradient[1], 0.35), withAlpha(accentGradient[2], 0.3), withAlpha('#F472B6', 0.18)],
  };
}

export function useTheme(): Theme {
  const system = useColorScheme();
  const mode = useSettings((s) => s.themeMode);
  const accent = useSettings((s) => s.accent);
  const headerStyle = useSettings((s) => s.headerStyle);
  const headerColor = useSettings((s) => s.headerColor);
  const footerStyle = useSettings((s) => s.footerStyle);
  const footerColor = useSettings((s) => s.footerColor);
  const accentColor = useSettings((s) => s.accentColor);
  const bodyStyle = useSettings((s) => s.bodyStyle);
  const bodyColor = useSettings((s) => s.bodyColor);
  const bodyStrength = useSettings((s) => s.bodyStrength);
  const saver = useBatterySaver();
  const dark = mode === 'system' ? system === 'dark' : mode === 'dark';
  return useMemo(() => {
    const th = buildTheme(dark, accent, { headerStyle, headerColor, footerStyle, footerColor, accentColor, bodyStyle, bodyColor, bodyStrength });
    // battery saver: plain background, no glow blobs to draw
    return saver ? { ...th, glowLevel: 0 as const } : th;
  }, [dark, accent, headerStyle, headerColor, footerStyle, footerColor, accentColor, bodyStyle, bodyColor, bodyStrength, saver]);
}

/** Distinct colours for charts when a category has no colour. */
export const CHART_COLORS = ['#F97316', '#0EA5E9', '#16A34A', '#DB2777', '#7C3AED', '#CA8A04', '#0F766E', '#E11D48', '#4F46E5', '#64748B'];

export const withAlpha = (hex: string, alpha: number) => {
  const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255)
    .toString(16)
    .padStart(2, '0');
  return `${hex.slice(0, 7)}${a}`;
};
