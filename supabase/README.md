# Money Manager device approval

## Project setup

1. Open [SQL Editor](https://supabase.com/dashboard/project/ghvmgyqtnqcsowagpxbe/sql/new) as the project owner. Run the whole [device-approval.sql](./device-approval.sql) once. Re-running it preserves device decisions.
2. In [Authentication → Providers](https://supabase.com/dashboard/project/ghvmgyqtnqcsowagpxbe/auth/providers) enable Google. Use the existing Google Cloud **Web application** OAuth client matching `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` in .env. Put the web client ID first, then any additional native client IDs required by the project. Paste the matching OAuth client secret only into Supabase. Register the callback shown there in Google's authorized redirect URIs. Use only Google as the OAuth provider for this app.
3. Confirm that the Android package and signing certificate SHA-1 for the installed build match a Google Android OAuth client in the same Google project. For iOS set `EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID` before building. Sign-in requests basic identity only. Drive access is optional under **CSV & backup → Connect Google Drive**. While the project is in Testing, add Drive users and users of older builds under [Google Auth Platform → Audience → Test users](https://console.cloud.google.com/auth/audience). See [Google's testing exceptions](https://support.google.com/cloud/answer/15549945?hl=en).
4. Build and install a new native app with this project's EAS configuration. Expo Go and older APKs cannot enforce this gate. Only the project URL and publishable key belong in public Supabase environment variables. Never bundle a service-role key or OAuth client secret.
5. Sign in as praveenclash004@gmail.com or praveenvenkatesh05@gmail.com. The server automatically approves new installations for these verified admin accounts. Open the shield tab. Other accounts stay pending until approved. The contact button emails the first admin.

## Verify with two phones

- Verify online once after installing the update. Only an approved account and installation can open local records offline. Turn on airplane mode, close the app and reopen it. Admin tools, cloud sync and new check-ins require connectivity. A remote lock issued during an outage takes effect on the next successful verification. Signing out removes offline access. Local approval is kept in device-only secure storage and excluded from backups.

- Open the app on the second phone as a different Google user. Match the eight-character device code with the one in Admin. The list refreshes every 10 seconds while the tab is open in the foreground. Tap Approve and confirm.
- First login shows the first verified check-in for that account on that installation, in the admin phone's local time. Existing entries retain their original registration date. Approval, sign-out and later check-ins do not change it.
- Check that the phone shows Online even on the waiting or locked screen. Send the app to the background or sign out and look for Offline on the next refresh. Reopen the app to check that Online returns. If the phone loses connectivity or the app is killed, presence expires 65 seconds after the last successful check-in. Allow another refresh for the list to update.
- Share a city from the waiting screen or Profile & settings. Confirm the city name before sending. Declining has no effect on approval. Remove it from the same screen. Only the last shared city and timestamp are shown. The phone uses its geocoder and sends no coordinates to Supabase.
- Lock the installation while it is open. Check that it switches to App locked. Unlock and retry. Realtime is backed by a 25-second foreground check with a 12-second timeout. Each successful check updates the last check-in. Online indicates recent app connectivity and does not confirm human activity.
- Device entries are account and installation pairs. Counts exclude admins and include old installs until removed by the project owner. They cannot prove that an APK is still installed. Lock affects this app only. It does not erase local data, disable other apps or cancel alerts already scheduled by the operating system. A modified or older APK could bypass local checks. Keep protected server resources behind server-side authorization.
- If both admin devices are locked, the project owner can change status in Table Editor. Do not grant app clients direct write access.

## Local database tests

From the project root in PowerShell, run against a temporary PostgreSQL database with mock Auth claims.

```powershell
npm install --prefix "$env:TEMP\money-device-db-test" @electric-sql/pglite
Copy-Item scripts/test-device-access.mjs "$env:TEMP\money-device-db-test\test.mjs"
node "$env:TEMP\money-device-db-test\test.mjs"
```

