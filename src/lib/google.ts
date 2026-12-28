/**
 * Google Sign-In (app login) + access token for Google Drive.
 *
 * The native module only exists in the Android / iOS build (not in Expo Go),
 * so it is required lazily: in Expo Go `google()` returns null and access stays closed.
 *
 * Client IDs come from .env (see .env.example):
 *   EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID  — OAuth "Web application" client (required)
 *   EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID  — OAuth "iOS" client (iPhone build only)
 * The Android OAuth client (package + SHA-1) only has to exist in the same
 * Google Cloud project; it is not referenced in code.
 */
import { Platform, TurboModuleRegistry } from 'react-native';
import type * as GoogleSigninModule from '@react-native-google-signin/google-signin';

/** Only files this app creates are visible to it (non-sensitive scope). */
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

export const WEB_CLIENT_ID = process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID ?? '';
const IOS_CLIENT_ID = process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID?.trim() ?? '';

export type GoogleUser = { id: string; name: string | null; givenName: string | null; email: string; photo: string | null };

type Lib = typeof GoogleSigninModule;
let lib: Lib | null | undefined;
let configured = false;

function google(): Lib | null {
  if (lib !== undefined) return lib;
  // web has no TurboModuleRegistry.get; Expo Go has no RNGoogleSignin
  if (Platform.OS === 'web' || !TurboModuleRegistry?.get?.('RNGoogleSignin')) {
    lib = null; // Expo Go / web: native module missing
    return lib;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    lib = require('@react-native-google-signin/google-signin') as Lib;
  } catch {
    lib = null; // Expo Go / web: native module missing
  }
  return lib;
}

/** Why sign-in cannot run here, or null when it can. */
export function googleUnavailableReason(): string | null {
  if (!google()) return 'Google sign-in works in the installed app build (not in Expo Go).';
  if (Platform.OS === 'ios' && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(IOS_CLIENT_ID)) {
    return 'Google sign-in is unavailable in this iOS build.';
  }
  if (!WEB_CLIENT_ID) return 'Google client ID is not set yet (EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID in .env).';
  return null;
}

function ensureConfigured(): Lib {
  const g = google();
  const reason = googleUnavailableReason();
  if (!g || reason) throw new Error(reason ?? 'Google sign-in unavailable');
  if (!configured) {
    g.GoogleSignin.configure({
      webClientId: WEB_CLIENT_ID || undefined,
      iosClientId: IOS_CLIENT_ID || undefined,
      scopes: [DRIVE_SCOPE],
      offlineAccess: false,
    });
    configured = true;
  }
  return g;
}

const toUser = (u: { id: string; name: string | null; givenName: string | null; email: string; photo: string | null }): GoogleUser => ({
  id: u.id,
  name: u.name,
  givenName: u.givenName,
  email: u.email,
  photo: u.photo,
});

/** Interactive sign-in. Returns null if the user cancelled. */
export async function googleSignIn(): Promise<GoogleUser | null> {
  const g = ensureConfigured();
  await g.GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
  try {
    const res = await g.GoogleSignin.signIn();
    if (!g.isSuccessResponse(res)) return null;
    return toUser(res.data.user);
  } catch (e) {
    if (g.isErrorWithCode(e)) {
      if (e.code === g.statusCodes.IN_PROGRESS) return null;
      if (e.code === g.statusCodes.PLAY_SERVICES_NOT_AVAILABLE) throw new Error('Google Play services is not available on this phone.');
      if (e.code === 'DEVELOPER_ERROR' || e.code === '10')
        throw new Error('Google sign-in is not configured for this build (check the Android OAuth client SHA-1 and package name).');
    }
    throw e;
  }
}

/** Restores the previous session without UI (app start). */
export async function googleRestore(): Promise<GoogleUser | null> {
  if (googleUnavailableReason()) return null;
  const g = ensureConfigured();
  try {
    if (!g.GoogleSignin.hasPreviousSignIn()) return null;
    const res = await g.GoogleSignin.signInSilently();
    return res.type === 'success' ? toUser(res.data.user) : null;
  } catch {
    return null;
  }
}

export async function googleIdentityToken(expectedId: string) {
  const g = ensureConfigured();
  const restored = await g.GoogleSignin.signInSilently();
  if (restored.type !== 'success' || restored.data.user.id !== expectedId) throw new Error('Sign in again');
  const { idToken } = await g.GoogleSignin.getTokens();
  if (!idToken) throw new Error('Google ID token unavailable');
  return idToken;
}

export async function googleSignOut() {
  const g = google();
  if (!g || !configured) return;
  try {
    await g.GoogleSignin.signOut();
  } catch {
    // already signed out
  }
}

/** Fresh OAuth access token for Google REST APIs (Drive). */
export async function googleAccessToken(): Promise<string> {
  const g = ensureConfigured();
  if (!g.GoogleSignin.getCurrentUser()) {
    const r = await g.GoogleSignin.signInSilently();
    if (r.type !== 'success') throw new Error('Sign in with Google first');
  }
  const { accessToken } = await g.GoogleSignin.getTokens();
  return accessToken;
}
