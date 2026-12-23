/**
 * "Any colour" picker sheet (reanimated-color-picker): saturation panel, hue
 * slider, swatches and a hex box. Gestures inside a Modal on Android need their
 * own GestureHandlerRootView, so the body is wrapped in one.
 */
import React, { useRef, useState } from 'react';
import { View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import ColorPicker, { HueSlider, Panel1, Swatches, type ColorPickerRef } from 'reanimated-color-picker';
import { luminance } from '@/theme';
import { Button, Input, Sheet, T } from './ui';

export const PICKER_SWATCHES = ['#0F172A', '#1E3A8A', '#2563EB', '#0EA5E9', '#0891B2', '#0F766E', '#059669', '#16A34A', '#65A30D', '#CA8A04', '#EA580C', '#DC2626', '#E11D48', '#DB2777', '#C026D3', '#7C3AED', '#4F46E5', '#475569'];

const isHex = (v: string) => /^#[0-9a-f]{6}$/i.test(v);

export function ColorSheet({ visible, value, title = 'Pick a colour', hint, onClose, onApply }: { visible: boolean; value: string; title?: string; hint?: string; onClose: () => void; onApply: (hex: string) => void }) {
  return (
    <Sheet visible={visible} onClose={onClose} title={title} scroll={false}>
      {visible ? <ColorBody value={value} hint={hint} onApply={onApply} /> : null}
    </Sheet>
  );
}

/** Mounted fresh each time the sheet opens, so it starts from the current colour. */
function ColorBody({ value, hint, onApply }: { value: string; hint?: string; onApply: (hex: string) => void }) {
  const ref = useRef<ColorPickerRef>(null);
  const [initial] = useState(isHex(value) ? value.toUpperCase() : '#7C3AED');
  const [hex, setHex] = useState(initial);
  const [typed, setTyped] = useState(hex);
  const fg = luminance(hex) > 0.5 ? '#0B1020' : '#FFFFFF';

  return (
    <GestureHandlerRootView style={{ gap: 14 }}>
      <View style={{ height: 56, borderRadius: 16, backgroundColor: hex, alignItems: 'center', justifyContent: 'center' }}>
        <T v="h2" color={fg}>
          {hex}
        </T>
      </View>
      <ColorPicker
        ref={ref}
        value={initial}
        style={{ gap: 14 }}
        thumbSize={26}
        onChangeJS={(c) => {
          const h = c.hex.slice(0, 7).toUpperCase();
          setHex(h);
          setTyped(h);
        }}
      >
        <Panel1 style={{ height: 170, borderRadius: 16 }} />
        <HueSlider style={{ borderRadius: 999 }} sliderThickness={22} />
        <Swatches colors={PICKER_SWATCHES} style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'flex-start' }} swatchStyle={{ width: 30, height: 30, borderRadius: 15, margin: 0 }} />
      </ColorPicker>
      <Input
        label="Hex code"
        value={typed}
        autoCapitalize="characters"
        autoCorrect={false}
        maxLength={7}
        onChangeText={(v) => {
          const next = v.startsWith('#') ? v : `#${v}`;
          setTyped(next.toUpperCase());
          if (isHex(next)) {
            setHex(next.toUpperCase());
            ref.current?.setColor(next);
          }
        }}
      />
      {hint ? <T v="tiny">{hint}</T> : null}
      <Button title="Use this colour" icon="check" variant="gradient" onPress={() => onApply(hex)} />
    </GestureHandlerRootView>
  );
}
