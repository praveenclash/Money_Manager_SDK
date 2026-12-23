import * as Font from 'expo-font';
import { create } from 'zustand';

/** App font (Appearance → Font style). 'system' = the phone's own font. */
export type FontChoice = 'system' | 'inter' | 'poppins' | 'nunito' | 'manrope' | 'dmsans' | 'outfit';
export type TextSize = 'small' | 'default' | 'large' | 'xl';
type CustomFont = Exclude<FontChoice, 'system'>;
type Weight = 400 | 500 | 600 | 700 | 800;

const WEIGHT_NAME: Record<Weight, string> = { 400: '400Regular', 500: '500Medium', 600: '600SemiBold', 700: '700Bold', 800: '800ExtraBold' };

/**
 * Each weight is its own family ("Inter_700Bold"): Android does not pick a
 * weight from fontWeight for loaded fonts, so we choose the file instead.
 * Only these 5 weights are bundled (static requires, no italics).
 */
const FONTS: Record<CustomFont, { prefix: string; files: Record<Weight, number> }> = {
  inter: {
    prefix: 'Inter',
    files: {
      400: require('@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf'),
      500: require('@expo-google-fonts/inter/500Medium/Inter_500Medium.ttf'),
      600: require('@expo-google-fonts/inter/600SemiBold/Inter_600SemiBold.ttf'),
      700: require('@expo-google-fonts/inter/700Bold/Inter_700Bold.ttf'),
      800: require('@expo-google-fonts/inter/800ExtraBold/Inter_800ExtraBold.ttf'),
    },
  },
  poppins: {
    prefix: 'Poppins',
    files: {
      400: require('@expo-google-fonts/poppins/400Regular/Poppins_400Regular.ttf'),
      500: require('@expo-google-fonts/poppins/500Medium/Poppins_500Medium.ttf'),
      600: require('@expo-google-fonts/poppins/600SemiBold/Poppins_600SemiBold.ttf'),
      700: require('@expo-google-fonts/poppins/700Bold/Poppins_700Bold.ttf'),
      800: require('@expo-google-fonts/poppins/800ExtraBold/Poppins_800ExtraBold.ttf'),
    },
  },
  nunito: {
    prefix: 'Nunito',
    files: {
      400: require('@expo-google-fonts/nunito/400Regular/Nunito_400Regular.ttf'),
      500: require('@expo-google-fonts/nunito/500Medium/Nunito_500Medium.ttf'),
      600: require('@expo-google-fonts/nunito/600SemiBold/Nunito_600SemiBold.ttf'),
      700: require('@expo-google-fonts/nunito/700Bold/Nunito_700Bold.ttf'),
      800: require('@expo-google-fonts/nunito/800ExtraBold/Nunito_800ExtraBold.ttf'),
    },
  },
  manrope: {
    prefix: 'Manrope',
    files: {
      400: require('@expo-google-fonts/manrope/400Regular/Manrope_400Regular.ttf'),
      500: require('@expo-google-fonts/manrope/500Medium/Manrope_500Medium.ttf'),
      600: require('@expo-google-fonts/manrope/600SemiBold/Manrope_600SemiBold.ttf'),
      700: require('@expo-google-fonts/manrope/700Bold/Manrope_700Bold.ttf'),
      800: require('@expo-google-fonts/manrope/800ExtraBold/Manrope_800ExtraBold.ttf'),
    },
  },
  dmsans: {
    prefix: 'DMSans',
    files: {
      400: require('@expo-google-fonts/dm-sans/400Regular/DMSans_400Regular.ttf'),
      500: require('@expo-google-fonts/dm-sans/500Medium/DMSans_500Medium.ttf'),
      600: require('@expo-google-fonts/dm-sans/600SemiBold/DMSans_600SemiBold.ttf'),
      700: require('@expo-google-fonts/dm-sans/700Bold/DMSans_700Bold.ttf'),
      800: require('@expo-google-fonts/dm-sans/800ExtraBold/DMSans_800ExtraBold.ttf'),
    },
  },
  outfit: {
    prefix: 'Outfit',
    files: {
      400: require('@expo-google-fonts/outfit/400Regular/Outfit_400Regular.ttf'),
      500: require('@expo-google-fonts/outfit/500Medium/Outfit_500Medium.ttf'),
      600: require('@expo-google-fonts/outfit/600SemiBold/Outfit_600SemiBold.ttf'),
      700: require('@expo-google-fonts/outfit/700Bold/Outfit_700Bold.ttf'),
      800: require('@expo-google-fonts/outfit/800ExtraBold/Outfit_800ExtraBold.ttf'),
    },
  },
};

export const FONT_OPTIONS: { key: FontChoice; label: string; hint: string }[] = [
  { key: 'system', label: 'System', hint: 'Phone default' },
  { key: 'inter', label: 'Inter', hint: 'Clean' },
  { key: 'poppins', label: 'Poppins', hint: 'Round & bold' },
  { key: 'nunito', label: 'Nunito', hint: 'Soft & friendly' },
  { key: 'manrope', label: 'Manrope', hint: 'Modern' },
  { key: 'dmsans', label: 'DM Sans', hint: 'Simple' },
  { key: 'outfit', label: 'Outfit', hint: 'Geometric' },
];

export const TEXT_SIZE_OPTIONS: { key: TextSize; label: string }[] = [
  { key: 'small', label: 'Small' },
  { key: 'default', label: 'Default' },
  { key: 'large', label: 'Large' },
  { key: 'xl', label: 'Extra large' },
];

export const TEXT_SCALE: Record<TextSize, number> = { small: 0.92, default: 1, large: 1.08, xl: 1.16 };

const WEIGHTS: Weight[] = [400, 500, 600, 700, 800];

/** fontWeight style value → one of the 5 bundled weights. */
export function toWeight(w: unknown): Weight {
  if (w === 'bold') return 700;
  const n = typeof w === 'number' ? w : typeof w === 'string' ? parseInt(w, 10) : NaN;
  if (!Number.isFinite(n) || n <= 400) return 400;
  if (n >= 800) return 800;
  return WEIGHTS.reduce((best, x) => (Math.abs(x - n) < Math.abs(best - n) ? x : best), 400 as Weight);
}

/** Family name for a font + weight, or undefined for the system font. */
export function familyFor(font: FontChoice, weight?: unknown): string | undefined {
  if (font === 'system' || !FONTS[font]) return undefined;
  return `${FONTS[font].prefix}_${WEIGHT_NAME[toWeight(weight)]}`;
}

function fontMap(font: CustomFont, weights: Weight[] = WEIGHTS): Record<string, number> {
  const map: Record<string, number> = {};
  for (const w of weights) map[familyFor(font, w)!] = FONTS[font].files[w];
  return map;
}

/** The font the app is actually drawing with (changes only after its files load). */
export const useFontStore = create<{ active: FontChoice }>(() => ({ active: 'system' }));

let request = 0;

/** Load a font's files, then switch the app to it. Falls back to the current font on error. */
export async function applyFont(font: FontChoice): Promise<boolean> {
  const id = ++request;
  if (font === 'system' || !FONTS[font]) {
    useFontStore.setState({ active: 'system' });
    return true;
  }
  try {
    await Font.loadAsync(fontMap(font));
    if (id === request) useFontStore.setState({ active: font });
    return true;
  } catch {
    return false;
  }
}

/** Semi-bold + bold of every font, for the picker's "Aa" previews. */
export async function loadFontPreviews(): Promise<void> {
  await Promise.all((Object.keys(FONTS) as CustomFont[]).map((f) => Font.loadAsync(fontMap(f, [600, 700])).catch(() => {})));
}
