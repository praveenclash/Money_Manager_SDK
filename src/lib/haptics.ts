import * as Haptics from 'expo-haptics';
import { isSaverOn } from '@/store/battery';

/** Vibration feedback; silent while the battery saver is on (the motor costs battery). */
export const buzz = {
  select() {
    if (!isSaverOn()) Haptics.selectionAsync().catch(() => {});
  },
  impact() {
    if (!isSaverOn()) Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
  },
  success() {
    if (!isSaverOn()) Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  },
  error() {
    if (!isSaverOn()) Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
  },
};
