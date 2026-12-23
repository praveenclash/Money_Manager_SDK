package expo.modules.smsreader

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Telephony
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

/**
 * Settings the JS side saves through SmsReader.configureBackground().
 * The receiver below runs when the app is closed, so it cannot ask JS.
 */
object SmsBackgroundPrefs {
  const val NAME = "expo.modules.smsreader.background"
  const val ENABLED = "enabled"
  const val ONLY = "only"
  const val SENDERS = "senders"
  const val BLOCKED = "blocked"
  const val OPEN_URL = "openUrl"
  const val CHANNEL_ID = "money"
  const val TAG = "sms-reader"
}

/**
 * Posts a notification for a new bank SMS while the app is closed.
 *
 * When the app is running, the module's live listener handles the SMS in JS
 * (it imports it and sends its own notification), so this receiver stays quiet.
 * The SMS itself is imported the next time the app opens (inbox re-scan).
 */
class SmsNotifyReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
    if (SmsReaderModule.liveListening) return
    val prefs = context.getSharedPreferences(SmsBackgroundPrefs.NAME, Context.MODE_PRIVATE)
    if (!prefs.getBoolean(SmsBackgroundPrefs.ENABLED, false)) return

    val parts = Telephony.Sms.Intents.getMessagesFromIntent(intent) ?: return
    val only = prefs.getBoolean(SmsBackgroundPrefs.ONLY, false)
    val senders = prefs.getStringSet(SmsBackgroundPrefs.SENDERS, emptySet()) ?: emptySet()
    val blocked = prefs.getStringSet(SmsBackgroundPrefs.BLOCKED, emptySet()) ?: emptySet()

    parts.groupBy { it.originatingAddress ?: "" }.forEach { (address, msgs) ->
      val body = msgs.joinToString("") { it.messageBody ?: "" }
      val info = BankSmsSniffer.sniff(address, body, only, senders, blocked) ?: return@forEach
      post(context, prefs.getString(SmsBackgroundPrefs.OPEN_URL, null), address, body, info)
    }
  }

  private fun post(context: Context, openUrl: String?, address: String, body: String, info: BankSmsSniffer.Info) {
    if (Build.VERSION.SDK_INT >= 33 &&
      ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
    ) {
      return
    }
    val manager = NotificationManagerCompat.from(context)
    if (!manager.areNotificationsEnabled()) return

    if (Build.VERSION.SDK_INT >= 26) {
      val nm = context.getSystemService(NotificationManager::class.java)
      if (nm != null && nm.getNotificationChannel(SmsBackgroundPrefs.CHANNEL_ID) == null) {
        nm.createNotificationChannel(
          NotificationChannel(SmsBackgroundPrefs.CHANNEL_ID, "Money alerts", NotificationManager.IMPORTANCE_DEFAULT),
        )
      }
    }

    val open = (if (!openUrl.isNullOrEmpty()) Intent(Intent.ACTION_VIEW, Uri.parse(openUrl)).setPackage(context.packageName) else null)
      ?.takeIf { it.resolveActivity(context.packageManager) != null }
      ?: context.packageManager.getLaunchIntentForPackage(context.packageName)
      ?: return
    open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    val id = (address + body).hashCode()
    val pending = PendingIntent.getActivity(
      context,
      id,
      open,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    val verb = if (info.credit) "credited" else "debited"
    val title = if (info.amount != null) "${info.amount} $verb" else "New bank SMS"
    val notification = NotificationCompat.Builder(context, SmsBackgroundPrefs.CHANNEL_ID)
      .setSmallIcon(context.applicationInfo.icon)
      .setContentTitle(title)
      .setContentText("From $address · tap to add it to Money Manager")
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setContentIntent(pending)
      .setAutoCancel(true)
      .setCategory(NotificationCompat.CATEGORY_STATUS)
      .build()
    try {
      manager.notify(SmsBackgroundPrefs.TAG, id, notification)
    } catch (e: SecurityException) {
      // notification permission was revoked
    }
  }
}

/** A light, native copy of the JS bank-SMS check: enough to decide whether to notify. */
object BankSmsSniffer {
  data class Info(val amount: String?, val credit: Boolean)

  private val amountRe = Regex("""(?:rs\.?|inr|₹)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)""", RegexOption.IGNORE_CASE)
  /** "debited by 120.0" style, with no currency word. */
  private val bareAmountRe = Regex("""\b(?:by|of|for)\s+([0-9][0-9,]*\.[0-9]{1,2})\b""", RegexOption.IGNORE_CASE)
  private val creditRe = Regex("""\b(credited|received|deposited|refund(?:ed)?)\b""", RegexOption.IGNORE_CASE)
  private val debitRe = Regex("""\b(debited|spent|withdrawn|deducted|paid|sent|transferred|purchase)\b""", RegexOption.IGNORE_CASE)
  private val skipRe = Regex("""\b(otp|one time password|verification code|will be (?:debited|deducted))\b""", RegexOption.IGNORE_CASE)

  /** Upper-case letters and digits; "JK-IOBCHN-S" → its middle part "IOBCHN". */
  fun key(address: String): String {
    val raw = address.trim()
    val digits = raw.replace(Regex("[^0-9]"), "")
    if (raw.matches(Regex("""^\+?[0-9 ()-]{6,}$"""))) return digits
    val parts = raw.uppercase().split('-').filter { it.isNotEmpty() }
    val code = if (parts.size >= 2) parts[1] else parts.firstOrNull() ?: ""
    return code.replace(Regex("[^A-Z0-9]"), "")
  }

  private fun matches(key: String, pattern: String): Boolean {
    if (pattern.length < 2) return false
    if (pattern.all { it.isDigit() } && key.all { it.isDigit() }) return key.takeLast(10) == pattern.takeLast(10)
    return key.contains(pattern)
  }

  fun sniff(address: String, body: String, only: Boolean, senders: Set<String>, blocked: Set<String>): Info? {
    val key = key(address)
    if (blocked.any { matches(key, it) }) return null
    val mine = senders.any { matches(key, it) }
    if (only && !mine) return null
    // banks send from header IDs, not phone numbers (unless the user added that number)
    if (!mine && key.isNotEmpty() && key.all { it.isDigit() }) return null
    if (skipRe.containsMatchIn(body)) return null
    val amount = amountRe.find(body) ?: bareAmountRe.find(body) ?: return null
    val credit = creditRe.find(body)
    val debit = debitRe.find(body)
    if (credit == null && debit == null) return null
    val isCredit = credit != null && (debit == null || credit.range.first < debit.range.first)
    return Info("₹" + amount.groupValues[1], isCredit)
  }
}
