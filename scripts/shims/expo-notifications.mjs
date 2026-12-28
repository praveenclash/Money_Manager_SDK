// Node stand-in for expo-notifications: records what would be shown.
export const sent = [];
// reminders waiting to fire: id → request (cancel removes; tests can clear it as if they fired)
export const scheduled = new Map();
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
  const id = req.identifier ?? `n${sent.length}`;
  if (req.trigger && req.trigger.type) scheduled.set(id, req);
  return id;
};
export const cancelScheduledNotificationAsync = async (id) => {
  scheduled.delete(id);
};
export const cancelAllScheduledNotificationsAsync = async () => scheduled.clear();
export const getAllScheduledNotificationsAsync = async () => [...scheduled.keys()].map((identifier) => ({ identifier, ...scheduled.get(identifier) }));
export const getLastNotificationResponseAsync = async () => null;
export const clearLastNotificationResponseAsync = async () => {};
export const addNotificationResponseReceivedListener = () => ({ remove() {} });
export const getPresentedNotificationsAsync = async () => [];
export const addNotificationReceivedListener = () => ({ remove() {} });
