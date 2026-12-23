import React, { useState } from 'react';
import { Image, View, type ViewStyle } from 'react-native';
import { Text } from './AppText';
import { useSettings } from '@/store/settings';
import { useTheme } from '@/theme';

/** Google photo URLs end in "=s96-c": ask for a sharper copy for big avatars. */
const sized = (url: string, px: number) => (/=s\d+(-c)?$/.test(url) ? url.replace(/=s\d+(-c)?$/, `=s${px}-c`) : url);

/**
 * The signed-in user's Google photo; their initial when there is no photo
 * (not signed in, no Google photo, or the image fails to load).
 */
export function Avatar({ size = 40, ring, style }: { size?: number; ring?: string; style?: ViewStyle }) {
  const t = useTheme();
  const user = useSettings((s) => s.authUser);
  const userName = useSettings((s) => s.userName);
  const [failed, setFailed] = useState<string | null>(null);
  const photo = user?.photo && failed !== user.photo ? sized(user.photo, Math.round(size * 3)) : null;
  const initial = (user?.givenName || user?.name || userName || user?.email || '').trim().charAt(0).toUpperCase();
  const border = ring ? { borderWidth: Math.max(2, size / 24), borderColor: ring } : null;

  return (
    <View style={[{ width: size, height: size, borderRadius: size / 2, overflow: 'hidden', backgroundColor: t.primarySoft, alignItems: 'center', justifyContent: 'center' }, border, style]}>
      {photo ? (
        <Image source={{ uri: photo }} style={{ width: '100%', height: '100%' }} onError={() => setFailed(user!.photo)} accessibilityLabel="Profile photo" />
      ) : (
        <Text style={{ color: t.primary, fontSize: size * 0.42, fontWeight: '800' }}>{initial || '?'}</Text>
      )}
    </View>
  );
}
