import React, { createContext, useContext, useReducer, type ComponentPropsWithRef } from 'react';
import {
  Platform,
  StyleSheet,
  Text as RNText,
  TextInput as RNTextInput,
  type KeyboardTypeOptions,
  type StyleProp,
  type TextStyle,
} from 'react-native';
import { familyFor, TEXT_SCALE, useFontStore, type FontChoice } from '@/theme/fonts';
import { useSettings } from '@/store/settings';

/**
 * Drop-in Text / TextInput that follow Appearance → Font style + Text size.
 * Import these instead of react-native's in app code.
 */

/** RN's default fontSize. */
const BASE_SIZE = 14;

/** true inside another Text: unset weight / size are inherited, so leave them alone. */
const Nested = createContext(false);

function useFontLook() {
  const font = useFontStore((s) => s.active);
  const size = useSettings((s) => s.textSize);
  return { font, scale: TEXT_SCALE[size] ?? 1 };
}

function restyle(style: StyleProp<TextStyle>, font: FontChoice, scale: number, nested: boolean): StyleProp<TextStyle> {
  if (font === 'system' && scale === 1) return style;
  const flat = (StyleSheet.flatten(style) ?? {}) as TextStyle;
  const extra: { -readonly [K in keyof TextStyle]: TextStyle[K] } = {};
  // An explicit fontFamily (e.g. monospace, picker previews) wins.
  if (font !== 'system' && !flat.fontFamily && (!nested || flat.fontWeight != null)) {
    extra.fontFamily = familyFor(font, flat.fontWeight);
    // The file already has the weight; fontWeight on top makes Android fake-bold it.
    extra.fontWeight = 'normal';
  }
  if (scale !== 1) {
    if (flat.fontSize != null) extra.fontSize = flat.fontSize * scale;
    else if (!nested) extra.fontSize = BASE_SIZE * scale;
    if (flat.lineHeight != null) extra.lineHeight = flat.lineHeight * scale;
  }
  return [style, extra];
}

type TextProps = ComponentPropsWithRef<typeof RNText>;

export function Text({ style, children, ...rest }: TextProps) {
  const { font, scale } = useFontLook();
  const nested = useContext(Nested);
  const body = nested ? children : <Nested.Provider value>{children}</Nested.Provider>;
  return (
    <RNText {...rest} style={restyle(style, font, scale, nested)}>
      {body}
    </RNText>
  );
}

/**
 * Android emulator: the laptop keyboard counts as a hardware keyboard, and a
 * number field turns its letter keys into phone-keypad digits (a → 2, w → 1).
 * There we show the normal keyboard. On every device, characters a number
 * field can't take (letters, emoji, pasted text) are dropped as they are typed.
 */
const c = (Platform.constants ?? {}) as { Fingerprint?: string; Model?: string };
export const HW_KEYBOARD = Platform.OS === 'android' && /generic|emulator|sdk_gphone|google_sdk|goldfish|ranchu|vbox/i.test(`${c.Fingerprint ?? ''} ${c.Model ?? ''}`);

/** Characters each number keyboard field can't take. */
const STRIP: Partial<Record<KeyboardTypeOptions, RegExp>> = {
  'number-pad': /[^0-9]/g,
  numeric: /[^0-9.,-]/g,
  'decimal-pad': /[^0-9.,]/g,
  'phone-pad': /[^0-9+*#() -]/g,
  // amount fields that also take a sum, e.g. 500+250
  'numbers-and-punctuation': /[^0-9.,+\-*/()]/g,
};

type TextInputProps = ComponentPropsWithRef<typeof RNTextInput> & {
  /** Characters to remove as they are typed; defaults by keyboardType (number fields only). */
  strip?: RegExp;
};

export function TextInput({ style, strip, keyboardType, onChangeText, ...rest }: TextInputProps) {
  const { font, scale } = useFontLook();
  // A rejected key leaves the controlled value unchanged; re-render so the field drops it.
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const drop = strip ?? (keyboardType ? STRIP[keyboardType] : undefined);
  const change = drop
    ? (v: string) => {
        const clean = v.replace(drop, '');
        if (clean !== v) redraw();
        onChangeText?.(clean);
      }
    : onChangeText;
  return (
    <RNTextInput
      {...rest}
      keyboardType={drop && HW_KEYBOARD ? 'default' : keyboardType}
      onChangeText={change}
      style={restyle(style, font, scale, false)}
    />
  );
}
