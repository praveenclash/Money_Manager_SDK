// Node stand-in for expo-notifications: records what would be shown.
export const sent = [];
export let permission = { granted: true, canAskAgain: true };
export const setPermission = (p) => {
  permission = p;
};
export const AndroidImportance = { DEFAULT: 3 };
export const SchedulableTriggerInputTypes = { DAILY: 'daily', DATE: 'date' };
export const setNotificationHandler = () => {};
export const setNotificationChannelAsync = async () => null;
export const getPermissionsAsync = async () => permission;
export const requestPermissionsAsync = async () => permission;
export const scheduleNotificationAsync = async (req) => {
  sent.push(req);
  return `n${sent.length}`;
};
export const cancelScheduledNotificationAsync = async () => {};
export const getLastNotificationResponseAsync = async () => null;
export const clearLastNotificationResponseAsync = async () => {};
export const addNotificationResponseReceivedListener = () => ({ remove() {} });
export const getPresentedNotificationsAsync = async () => [];
export const addNotificationReceivedListener = () => ({ remove() {} });
