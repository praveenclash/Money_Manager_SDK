// Node stand-in for expo-font: records loaded families; can fail or be slow on demand.
export const loaded = {};
export const control = { fail: false, delayMs: 0 };
export async function loadAsync(map) {
  if (control.delayMs) await new Promise((r) => setTimeout(r, control.delayMs));
  if (control.fail) throw new Error('font load failed');
  Object.assign(loaded, map);
}
export const isLoaded = (family) => family in loaded;
