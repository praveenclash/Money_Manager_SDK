// The native callback must use the same iOS OAuth client as the JS sign-in flow.
module.exports = ({ config }) => {
  const id = process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID?.trim();
  if (!id || !/^[\w-]+\.apps\.googleusercontent\.com$/.test(id)) return config;
  const iosUrlScheme = id.split('.').reverse().join('.');
  return {
    ...config,
    plugins: [...(config.plugins ?? []), ['@react-native-google-signin/google-signin', { iosUrlScheme }]],
  };
};
