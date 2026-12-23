// Node stand-in for the local Kotlin SMS module: no SMS on this machine.
export const SmsReader = {
  available: false,
  hasReadPermission: () => false,
  hasReceivePermission: () => false,
  readInbox: async () => [],
  configureBackground() {},
  clearNotifications() {},
  onSmsReceived: () => () => {},
};
