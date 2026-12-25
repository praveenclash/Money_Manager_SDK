import React, { useEffect, useState } from 'react';
import { Pressable, Text as RNText, StyleSheet, View } from 'react-native';
import { Text } from './AppText';
import { LinearGradient } from 'expo-linear-gradient';
import { useSQLiteContext } from 'expo-sqlite';
import { ACCENTS, buildTheme, useTheme, type BarStyle, type BodyStrength, type BodyStyle, type FooterStyle, type PresetAccent, type Theme } from '@/theme';
import { ColorSheet } from './ColorSheet';
import { useSettings } from '@/store/settings';
import { familyFor, FONT_OPTIONS, loadFontPreviews, TEXT_SIZE_OPTIONS } from '@/theme/fonts';
import { Card, Chip, Grid, Icon, SectionTitle, Segmented, T, tapFeedback } from './ui';

type PickTarget = 'accent' | 'header' | 'footer' | 'body';

const BODY_OPTIONS: { key: BodyStyle; label: string; icon: string }[] = [
  { key: 'soft', label: 'Soft glow', icon: 'weather-sunset' },
  { key: 'plain', label: 'Plain', icon: 'square-outline' },
  { key: 'tint', label: 'Theme tint', icon: 'format-color-fill' },
  { key: 'glow', label: 'Colour glow', icon: 'blur' },
  { key: 'custom', label: 'Custom', icon: 'palette' },
];

/** Header / footer custom colours (all dark enough for white text). */
export const BAR_COLORS = ['#0F172A', '#1E3A8A', '#2563EB', '#0891B2', '#0F766E', '#059669', '#65A30D', '#CA8A04', '#EA580C', '#DC2626', '#E11D48', '#DB2777', '#C026D3', '#7C3AED', '#4F46E5', '#475569'];

const STRENGTH_OPTIONS: { key: BodyStrength; label: string }[] = [
  { key: 'light', label: 'Light' },
  { key: 'medium', label: 'Medium' },
  { key: 'strong', label: 'Strong' },
];

const HEADER_OPTIONS: { key: BarStyle; label: string }[] = [
  { key: 'glass', label: 'Glass' },
  { key: 'gradient', label: 'Gradient' },
  { key: 'solid', label: 'Solid' },
  { key: 'custom', label: 'Custom' },
];

const FOOTER_OPTIONS: { key: FooterStyle; label: string }[] = [
  { key: 'glass', label: 'Glass' },
  { key: 'accent', label: 'Theme' },
  { key: 'dark', label: 'Dark' },
  { key: 'custom', label: 'Custom' },
];

/** On the Appearance page each group is its own card; elsewhere the options run in one column. */
function Section({ page, title, children }: { page?: boolean; title: string; children: React.ReactNode }) {
  if (!page) return <>{children}</>;
  return (
    <Card style={{ gap: 12 }}>
      <SectionTitle title={title} />
      {children}
    </Card>
  );
}

/** Light / dark / system, gradient theme, header + footer colours, with a live preview. `page`: the full Appearance screen. */
export function ThemePicker({ page }: { page?: boolean } = {}) {
  const t = useTheme();
  const db = useSQLiteContext();
  const s = useSettings();
  const [pick, setPick] = useState<PickTarget | null>(null);
  const pickValue = pick === 'accent' ? s.accentColor : pick === 'header' ? s.headerColor : pick === 'footer' ? s.footerColor : s.bodyColor;
  const applyPick = async (hex: string) => {
    if (pick === 'accent') {
      await s.set(db, 'accentColor', hex);
      await s.set(db, 'accent', 'custom');
    } else if (pick === 'header') {
      await s.set(db, 'headerColor', hex);
      await s.set(db, 'headerStyle', 'custom');
    } else if (pick === 'footer') {
      await s.set(db, 'footerColor', hex);
      await s.set(db, 'footerStyle', 'custom');
    } else if (pick === 'body') {
      await s.set(db, 'bodyColor', hex);
      await s.set(db, 'bodyStyle', 'custom');
    }
    setPick(null);
  };

  return (
    <View style={{ gap: 14 }}>
      <Section page={page} title="Preview">
        <Preview t={t} />
      </Section>

      <Section page={page} title="Mode & colour">
        <T v="small">Mode</T>
        <Segmented
          value={s.themeMode}
          onChange={(v) => s.set(db, 'themeMode', v)}
          options={[
            { key: 'system', label: 'System' },
            { key: 'light', label: 'Light' },
            { key: 'dark', label: 'Dark' },
          ]}
        />

        <T v="small">Colour theme</T>
        <Grid minItemWidth={74} gap={10}>
          {(Object.keys(ACCENTS) as PresetAccent[]).map((k) => {
            const g = buildTheme(t.dark, k).gradient;
            const sel = k === s.accent;
            return (
              <Pressable
                key={k}
                onPress={() => {
                  tapFeedback();
                  s.set(db, 'accent', k);
                }}
                style={{ gap: 6, alignItems: 'stretch' }}
              >
                {/* ring sits outside the swatch so selecting does not shrink it */}
                <View style={{ borderRadius: 18, padding: 3, borderWidth: 2, borderColor: sel ? t.primary : 'transparent' }}>
                  <LinearGradient colors={g} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={{ height: 48, borderRadius: 13, alignItems: 'center', justifyContent: 'center' }}>
                    {sel ? <Icon name="check" color="#fff" size={22} /> : null}
                  </LinearGradient>
                </View>
                <Text numberOfLines={1} style={{ textAlign: 'center', color: sel ? t.text : t.textMuted, fontSize: 12, fontWeight: sel ? '700' : '500' }}>
                  {ACCENTS[k].name}
                </Text>
              </Pressable>
            );
          })}
          <Pressable
            key="custom"
            onPress={() => {
              tapFeedback();
              setPick('accent');
            }}
            style={{ gap: 6, alignItems: 'stretch' }}
          >
            <View style={{ borderRadius: 18, padding: 3, borderWidth: 2, borderColor: s.accent === 'custom' ? t.primary : 'transparent' }}>
              <LinearGradient
                colors={s.accent === 'custom' ? buildTheme(t.dark, 'custom', { accentColor: s.accentColor }).gradient : ['#F43F5E', '#F59E0B', '#10B981', '#3B82F6', '#A855F7']}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 1 }}
                style={{ height: 48, borderRadius: 13, alignItems: 'center', justifyContent: 'center' }}
              >
                <Icon name={s.accent === 'custom' ? 'check' : 'eyedropper-variant'} color="#fff" size={22} />
              </LinearGradient>
            </View>
            <Text numberOfLines={1} style={{ textAlign: 'center', color: s.accent === 'custom' ? t.text : t.textMuted, fontSize: 12, fontWeight: s.accent === 'custom' ? '700' : '500' }}>
              Any colour
            </Text>
          </Pressable>
        </Grid>
      </Section>

      <Section page={page} title="Background">
        <T v="small">Background (body)</T>
        <Grid minItemWidth={96} gap={8}>
          {BODY_OPTIONS.map((o) => (
            <Chip key={o.key} label={o.label} icon={o.icon} selected={s.bodyStyle === o.key} onPress={() => (o.key === 'custom' ? setPick('body') : s.set(db, 'bodyStyle', o.key))} />
          ))}
        </Grid>
        {s.bodyStyle === 'custom' ? <Swatches value={s.bodyColor} onChange={(c) => s.set(db, 'bodyColor', c)} t={t} onMore={() => setPick('body')} /> : null}
        {s.bodyStyle === 'tint' || s.bodyStyle === 'custom' ? (
          <View style={{ gap: 6 }}>
            <T v="tiny">Colour strength</T>
            <Segmented value={s.bodyStrength} onChange={(v) => s.set(db, 'bodyStrength', v)} options={STRENGTH_OPTIONS} />
          </View>
        ) : null}
      </Section>

      <Section page={page} title="Header & footer">
        <T v="small">Header (top bar & cards)</T>
        <Segmented value={s.headerStyle} onChange={(v) => s.set(db, 'headerStyle', v)} options={HEADER_OPTIONS} />
        <T v="tiny">
          {s.headerStyle === 'glass'
            ? 'Frosted top bar, theme gradient on cards.'
            : s.headerStyle === 'gradient'
              ? 'Theme gradient on the top bar and cards.'
              : s.headerStyle === 'solid'
                ? 'One flat theme colour.'
                : 'Pick your own colour below.'}
        </T>
        {s.headerStyle === 'custom' ? <Swatches value={s.headerColor} onChange={(c) => s.set(db, 'headerColor', c)} t={t} onMore={() => setPick('header')} /> : null}

        <T v="small">Footer (bottom tab bar)</T>
        <Segmented value={s.footerStyle} onChange={(v) => s.set(db, 'footerStyle', v)} options={FOOTER_OPTIONS} />
        {s.footerStyle === 'dark' && !t.dark ? <T v="tiny">Dark bar shows in dark mode; light mode uses glass.</T> : null}
        {s.footerStyle === 'custom' ? <Swatches value={s.footerColor} onChange={(c) => s.set(db, 'footerColor', c)} t={t} onMore={() => setPick('footer')} /> : null}
      </Section>

      <Section page={page} title="Font & text size">
        <FontPicker />
      </Section>

      {s.headerStyle !== 'glass' || s.footerStyle !== 'glass' || s.accent !== 'teal' || s.bodyStyle !== 'soft' ? (
        <Pressable
          onPress={async () => {
            tapFeedback();
            await s.set(db, 'headerStyle', 'glass');
            await s.set(db, 'footerStyle', 'glass');
            await s.set(db, 'accent', 'teal');
            await s.set(db, 'bodyStyle', 'soft');
            await s.set(db, 'bodyStrength', 'medium');
          }}
          style={{ alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 6, paddingHorizontal: 12 }}
        >
          <Icon name="restore" size={16} color={t.primary} />
          <T v="small" color={t.primary}>
            Reset to default look
          </T>
        </Pressable>
      ) : null}

      <ColorSheet
        visible={pick != null}
        value={pickValue}
        title={pick === 'accent' ? 'Theme colour' : pick === 'header' ? 'Header colour' : pick === 'footer' ? 'Footer colour' : 'Background colour'}
        hint={pick === 'body' ? 'The background uses a soft tint of this colour so text stays readable.' : undefined}
        onClose={() => setPick(null)}
        onApply={applyPick}
      />
    </View>
  );
}

/** Font style cards (each "Aa" drawn in its own font) + text size. */
function FontPicker() {
  const t = useTheme();
  const db = useSQLiteContext();
  const font = useSettings((x) => x.fontStyle);
  const size = useSettings((x) => x.textSize);
  const set = useSettings((x) => x.set);
  const [previews, setPreviews] = useState(false);
  useEffect(() => {
    let alive = true;
    loadFontPreviews().then(() => alive && setPreviews(true));
    return () => {
      alive = false;
    };
  }, []);

  return (
    <View style={{ gap: 14 }}>
      <T v="small">Font style</T>
      <Grid minItemWidth={96} gap={10}>
        {FONT_OPTIONS.map((o) => {
          const sel = o.key === font;
          return (
            <Pressable
              key={o.key}
              accessibilityRole="button"
              accessibilityState={{ selected: sel }}
              accessibilityLabel={`Font ${o.label}`}
              onPress={() => {
                tapFeedback();
                set(db, 'fontStyle', o.key);
              }}
              style={{
                borderRadius: 16,
                borderWidth: 2,
                borderColor: sel ? t.primary : t.border,
                backgroundColor: sel ? t.primarySoft : t.card,
                paddingVertical: 10,
                paddingHorizontal: 8,
                alignItems: 'center',
                gap: 2,
              }}
            >
              {/* react-native Text on purpose: shows this font, not the app's current one */}
              <RNText style={{ fontSize: 24, lineHeight: 32, color: sel ? t.primary : t.text, fontFamily: previews ? familyFor(o.key, 700) : undefined, fontWeight: o.key === 'system' || !previews ? '700' : 'normal' }}>
                Aa
              </RNText>
              <RNText numberOfLines={1} style={{ fontSize: 12.5, lineHeight: 18, color: t.text, fontFamily: previews ? familyFor(o.key, 600) : undefined, fontWeight: o.key === 'system' || !previews ? '600' : 'normal' }}>
                {o.label}
              </RNText>
              <T v="tiny" numberOfLines={1}>
                {o.hint}
              </T>
            </Pressable>
          );
        })}
      </Grid>

      <T v="small">Text size</T>
      <Segmented value={size} onChange={(v) => set(db, 'textSize', v)} options={TEXT_SIZE_OPTIONS} />
    </View>
  );
}

function Swatches({ value, onChange, t, onMore }: { value: string; onChange: (c: string) => void; t: Theme; onMore: () => void }) {
  return (
    <Grid minItemWidth={34} gap={8} maxColumns={9}>
      {BAR_COLORS.map((c) => {
        const sel = c.toLowerCase() === value.toLowerCase();
        return (
          <Pressable
            key={c}
            accessibilityLabel={`Colour ${c}`}
            onPress={() => {
              tapFeedback();
              onChange(c);
            }}
            style={{ aspectRatio: 1, borderRadius: 999, padding: 2, borderWidth: 2, borderColor: sel ? t.text : 'transparent' }}
          >
            <View style={{ flex: 1, borderRadius: 999, backgroundColor: c, alignItems: 'center', justifyContent: 'center' }}>{sel ? <Icon name="check" size={16} color="#fff" /> : null}</View>
          </Pressable>
        );
      })}
      <Pressable
        key="more"
        accessibilityLabel="More colours"
        onPress={() => {
          tapFeedback();
          onMore();
        }}
        style={{ aspectRatio: 1, borderRadius: 999, padding: 2, borderWidth: 2, borderColor: BAR_COLORS.some((c) => c.toLowerCase() === value.toLowerCase()) ? 'transparent' : t.text }}
      >
        <LinearGradient colors={['#F43F5E', '#F59E0B', '#10B981', '#3B82F6', '#A855F7']} style={{ flex: 1, borderRadius: 999, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name="plus" size={16} color="#fff" />
        </LinearGradient>
      </Pressable>
    </Grid>
  );
}

/** Mini phone: top bar, hero card, a row and the tab bar in the chosen look. */
function Preview({ t }: { t: Theme }) {
  const nav = t.navBar;
  const tab = t.tabBar;
  return (
    <View style={{ borderRadius: 22, overflow: 'hidden', backgroundColor: t.bg, borderWidth: StyleSheet.hairlineWidth * 2, borderColor: t.border }}>
      {/* top bar */}
      <View style={{ height: 40, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, gap: 8, backgroundColor: nav.colors ? undefined : t.glassStrong }}>
        {nav.colors ? <LinearGradient colors={nav.colors} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={StyleSheet.absoluteFill} /> : null}
        <View style={{ width: 24, height: 24, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: nav.colors ? nav.pill : t.cardAlt }}>
          <Icon name="chevron-left" size={18} color={nav.fg} />
        </View>
        <Text style={{ flex: 1, textAlign: 'center', fontWeight: '700', fontSize: 13, color: nav.fg, marginRight: 32 }}>Header</Text>
      </View>
      <View style={{ padding: 10, gap: 8 }}>
        <LinearGradient colors={t.heroColors} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={{ borderRadius: 14, padding: 12 }}>
          <Text style={{ color: 'rgba(255,255,255,0.8)', fontSize: 11 }}>Total balance</Text>
          <Text style={{ color: '#fff', fontSize: 20, fontWeight: '800' }}>₹ 24,580</Text>
        </LinearGradient>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: t.glass, borderRadius: 12, padding: 8, borderWidth: StyleSheet.hairlineWidth * 2, borderColor: t.glassBorder }}>
          <View style={{ width: 24, height: 24, borderRadius: 8, backgroundColor: t.primarySoft, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="coffee" size={14} color={t.primary} />
          </View>
          <Text style={{ flex: 1, color: t.text, fontSize: 12, fontWeight: '600' }}>Coffee</Text>
          <Text style={{ color: t.expense, fontSize: 12, fontWeight: '700' }}>-₹120</Text>
        </View>
        {/* footer */}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <View
            style={{
              flex: 1,
              height: 38,
              borderRadius: 19,
              overflow: 'hidden',
              flexDirection: 'row',
              alignItems: 'center',
              padding: 4,
              backgroundColor: tab.colors ? undefined : t.glassStrong,
              borderWidth: StyleSheet.hairlineWidth * 2,
              borderColor: tab.colors ? 'transparent' : t.glassBorder,
            }}
          >
            {tab.colors ? <LinearGradient colors={tab.colors} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={StyleSheet.absoluteFill} /> : null}
            {['home', 'receipt-text-outline', 'chart-box-outline', 'view-grid-outline'].map((i, n) => (
              <View key={i} style={{ flex: 1, height: '100%', borderRadius: 15, alignItems: 'center', justifyContent: 'center', backgroundColor: n === 0 ? tab.pill : undefined }}>
                <Icon name={i} size={16} color={n === 0 ? tab.fg : tab.fgMuted} />
              </View>
            ))}
          </View>
          <LinearGradient colors={t.gradient} style={{ width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="plus" size={20} color="#fff" />
          </LinearGradient>
        </View>
      </View>
    </View>
  );
}
