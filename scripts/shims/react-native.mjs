export const useColorScheme = () => 'light';
export const Platform = { OS: 'android', select: (o) => o.android ?? o.default };
export const TurboModuleRegistry = { get: () => null };
export const PermissionsAndroid = {
  PERMISSIONS: { READ_SMS: 'READ_SMS', RECEIVE_SMS: 'RECEIVE_SMS' },
  RESULTS: { GRANTED: 'granted' },
  requestMultiple: async () => ({}),
};
