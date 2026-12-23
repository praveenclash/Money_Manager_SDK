// Lets `node` run app source in tests: adds .ts extensions, maps the "@/" alias,
// and swaps native-only Expo modules for small Node shims (scripts/shims).
import { pathToFileURL } from 'node:url';
import { resolve as resolvePath } from 'node:path';

const root = resolvePath(import.meta.dirname, '..');
const SHIMS = {
  'expo-crypto': 'expo-crypto.mjs',
  'react-native': 'react-native.mjs',
  'expo-file-system': 'empty.mjs',
  'expo-sharing': 'empty.mjs',
  'expo-document-picker': 'empty.mjs',
  'expo-notifications': 'expo-notifications.mjs',
  '@modules/sms-reader': 'sms-reader.mjs',
  'expo-font': 'expo-font.mjs',
};

export async function resolve(specifier, context, next) {
  if (SHIMS[specifier]) return next(pathToFileURL(resolvePath(root, 'scripts/shims', SHIMS[specifier])).href, context);
  if (specifier.startsWith('@/')) specifier = pathToFileURL(resolvePath(root, 'src', specifier.slice(2))).href;
  try {
    return await next(specifier, context);
  } catch (e) {
    const local = /^(\.{1,2}\/|file:)/.test(specifier);
    if (!/\.[cm]?[jt]sx?$/.test(specifier)) {
      for (const ext of local ? ['.ts', '/index.ts'] : ['.js']) {
        try {
          return await next(specifier + ext, context);
        } catch {
          // try next
        }
      }
    }
    throw e;
  }
}
