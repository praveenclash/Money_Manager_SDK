import { create } from 'zustand';
import { useSettings } from './settings';

/**
 * Battery saver state. Kept free of native imports so plain Node tests can use it;
 * the phone's Battery Saver flag is fed in from the root layout (expo-battery).
 */

/** Phone's own Battery Saver (Android Power Saver / iOS Low Power Mode). */
export const usePhoneSaver = create<{ on: boolean }>(() => ({ on: false }));

export const setPhoneSaver = (on: boolean) => usePhoneSaver.setState({ on });

/** Saver is on when the user turned it on, or the phone's saver is on and "follow phone" is on. */
export const saverActive = (manual: boolean, followPhone: boolean, phoneSaver: boolean) => manual || (followPhone && phoneSaver);

/** For non-React code (haptics, timers). */
export function isSaverOn(): boolean {
  const s = useSettings.getState();
  return saverActive(s.batterySaver, s.batterySaverAuto, usePhoneSaver.getState().on);
}

/** For components: re-renders when the saver turns on / off. */
export function useBatterySaver(): boolean {
  const manual = useSettings((s) => s.batterySaver);
  const follow = useSettings((s) => s.batterySaverAuto);
  const phone = usePhoneSaver((s) => s.on);
  return saverActive(manual, follow, phone);
}
