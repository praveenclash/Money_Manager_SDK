import React from 'react';
import { Screen } from '@/components/ui';
import { ThemePicker } from '@/components/ThemePicker';

/** Profile → Appearance: the whole look on one page (preview, mode, colours, header / footer, font). */
export default function Appearance() {
  return (
    <Screen>
      <ThemePicker page />
    </Screen>
  );
}
