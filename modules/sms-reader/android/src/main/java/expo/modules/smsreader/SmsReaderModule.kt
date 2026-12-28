package expo.modules.smsreader

import android.Manifest
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.provider.Telephony
import androidx.core.content.ContextCompat
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record

class ReadInboxOptions : Record {
  /** Only messages received after this time (epoch ms). */
  @Field val sinceMs: Double = 0.0
  @Field val untilMs: Double = Double.MAX_VALUE
  @Field val beforeId: String = "0"

  /** Hard cap on rows returned. */
  @Field val limit: Int = 2000
}

class BackgroundOptions : Record {
  /** Notify about bank SMS that arrive while the app is closed. */
  @Field val enabled: Boolean = false

  /** true → only SMS from `senders`. */
  @Field val only: Boolean = false

  /** Sender keys, e.g. "IOBCHN" (see BankSmsSniffer.key). */
  @Field val senders: List<String> = emptyList()

  @Field val blocked: List<String> = emptyList()

  /** Deep link opened by a tap, e.g. "moneymanager://sms". */
  @Field val openUrl: String = ""
}

class SmsPermissionException :
  CodedException("ERR_SMS_PERMISSION", "READ_SMS permission is not granted", null)

class ReactContextLostException :
  CodedException("ERR_NO_CONTEXT", "React context is not available", null)

/**
 * Reads the SMS inbox and streams newly received SMS to JS.
 *
 * Android only. Live events arrive only while the app process is alive;
 * the JS side also re-scans the inbox (readInbox with sinceMs) every time
 * the app comes to the foreground, so nothing is missed when it was closed.
 */
class SmsReaderModule : Module() {
  companion object {
    /** true while JS listens live; the closed-app receiver then stays quiet. */
    @Volatile
    var liveListening = false
  }

  private var receiver: BroadcastReceiver? = null

  private val context: Context
    get() = appContext.reactContext ?: throw ReactContextLostException()

  private fun isGranted(permission: String): Boolean =
    ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

  override fun definition() = ModuleDefinition {
    Name("SmsReader")

    Events("onSmsReceived")

    Function("isAvailable") { true }

    Function("hasReadPermission") { isGranted(Manifest.permission.READ_SMS) }

    Function("hasReceivePermission") { isGranted(Manifest.permission.RECEIVE_SMS) }

    AsyncFunction("readInbox") { options: ReadInboxOptions ->
      if (!isGranted(Manifest.permission.READ_SMS)) throw SmsPermissionException()

      val rows = mutableListOf<Map<String, Any?>>()
      val projection = arrayOf(
        Telephony.Sms._ID,
        Telephony.Sms.ADDRESS,
        Telephony.Sms.BODY,
        Telephony.Sms.DATE,
      )
      context.contentResolver.query(
        Telephony.Sms.Inbox.CONTENT_URI,
        projection,
        "${Telephony.Sms.DATE} >= ? AND (${Telephony.Sms.DATE} < ? OR (${Telephony.Sms.DATE} = ? AND ${Telephony.Sms._ID} < ?))",
        arrayOf(options.sinceMs.toLong().toString(), options.untilMs.toLong().toString(), options.untilMs.toLong().toString(), options.beforeId),
        "${Telephony.Sms.DATE} DESC, ${Telephony.Sms._ID} DESC",
      )?.use { c ->
        val iId = c.getColumnIndexOrThrow(Telephony.Sms._ID)
        val iAddress = c.getColumnIndexOrThrow(Telephony.Sms.ADDRESS)
        val iBody = c.getColumnIndexOrThrow(Telephony.Sms.BODY)
        val iDate = c.getColumnIndexOrThrow(Telephony.Sms.DATE)
        while (c.moveToNext() && rows.size < options.limit) {
          rows.add(
            mapOf(
              "id" to c.getLong(iId).toString(),
              "address" to (c.getString(iAddress) ?: ""),
              "body" to (c.getString(iBody) ?: ""),
              "date" to c.getLong(iDate).toDouble(),
            ),
          )
        }
      }
      rows
    }

    Function("configureBackground") { options: BackgroundOptions ->
      context.getSharedPreferences(SmsBackgroundPrefs.NAME, Context.MODE_PRIVATE)
        .edit()
        .putBoolean(SmsBackgroundPrefs.ENABLED, options.enabled)
        .putBoolean(SmsBackgroundPrefs.ONLY, options.only)
        .putStringSet(SmsBackgroundPrefs.SENDERS, options.senders.toSet())
        .putStringSet(SmsBackgroundPrefs.BLOCKED, options.blocked.toSet())
        .putString(SmsBackgroundPrefs.OPEN_URL, options.openUrl)
        .apply()
      // Off (alerts off or battery saver on): disable the receiver itself, so Android
      // does not start the app process at all when an SMS comes in.
      try {
        val pm = context.packageManager
        val receiver = ComponentName(context, SmsNotifyReceiver::class.java)
        val want = if (options.enabled) PackageManager.COMPONENT_ENABLED_STATE_DEFAULT else PackageManager.COMPONENT_ENABLED_STATE_DISABLED
        if (pm.getComponentEnabledSetting(receiver) != want) {
          pm.setComponentEnabledSetting(receiver, want, PackageManager.DONT_KILL_APP)
        }
      } catch (_: Exception) {
        // keep the SharedPreferences switch as the fallback
      }
    }

    /** Removes the closed-app SMS notifications once JS has imported those SMS. */
    Function("clearNotifications") {
      val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      nm?.activeNotifications
        ?.filter { it.tag == SmsBackgroundPrefs.TAG }
        ?.forEach { nm.cancel(it.tag, it.id) }
    }

    OnStartObserving("onSmsReceived") { startListening() }

    OnStopObserving("onSmsReceived") { stopListening() }

    OnDestroy { stopListening() }
  }

  private fun startListening() {
    if (receiver != null) return
    val ctx = appContext.reactContext ?: return
    if (!isGranted(Manifest.permission.RECEIVE_SMS)) return

    val r = object : BroadcastReceiver() {
      override fun onReceive(c: Context?, intent: Intent?) {
        if (intent?.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
        val parts = Telephony.Sms.Intents.getMessagesFromIntent(intent) ?: return
        if (parts.isEmpty()) return
        // A long SMS arrives as several parts: join them per sender.
        parts.groupBy { it.originatingAddress ?: "" }.forEach { (address, msgs) ->
          val body = msgs.joinToString("") { it.messageBody ?: "" }
          val date = msgs.firstOrNull()?.timestampMillis ?: System.currentTimeMillis()
          sendEvent(
            "onSmsReceived",
            mapOf(
              "id" to "live-$date-${address.hashCode()}",
              "address" to address,
              "body" to body,
              "date" to date.toDouble(),
            ),
          )
        }
      }
    }
    // Only the telephony stack (holding BROADCAST_SMS) can deliver to this receiver.
    ContextCompat.registerReceiver(
      ctx,
      r,
      IntentFilter(Telephony.Sms.Intents.SMS_RECEIVED_ACTION),
      Manifest.permission.BROADCAST_SMS,
      null,
      ContextCompat.RECEIVER_EXPORTED,
    )
    receiver = r
    liveListening = true
  }

  private fun stopListening() {
    liveListening = false
    val r = receiver ?: return
    receiver = null
    try {
      appContext.reactContext?.unregisterReceiver(r)
    } catch (e: IllegalArgumentException) {
      // already unregistered
    }
  }
}
