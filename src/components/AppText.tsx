import React, { createContext, useContext, type ComponentPropsWithRef } from 'react';
import { StyleSheet, Text as RNText, TextInput as RNTextInput, type StyleProp, type TextStyle } from 'react-native';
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

type TextInputProps = ComponentPropsWithRef<typeof RNTextInput>;

export function TextInput({ style, ...rest }: TextInputProps) {
  const { font, scale } = useFontLook();
  return <RNTextInput {...rest} style={restyle(style, font, scale, false)} />;
}
