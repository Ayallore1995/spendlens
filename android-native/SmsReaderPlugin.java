package in.spendlens.app;

import android.Manifest;
import android.database.Cursor;
import android.net.Uri;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;

@CapacitorPlugin(
    name = "SmsReader",
    permissions = {
        @Permission(alias = "sms", strings = { Manifest.permission.READ_SMS })
    }
)
public class SmsReaderPlugin extends Plugin {

    @PluginMethod
    public void readBankSms(PluginCall call) {
        if (getPermissionState("sms") != PermissionState.GRANTED) {
            requestPermissionForAlias("sms", call, "smsPermsCallback");
            return;
        }
        fetchSmsInternal(call);
    }

    @PermissionCallback
    private void smsPermsCallback(PluginCall call) {
        if (getPermissionState("sms") == PermissionState.GRANTED) {
            fetchSmsInternal(call);
        } else {
            call.reject("SMS permission denied. On Android 13+, open Settings -> Apps -> SpendLens -> 3 dots -> Allow restricted settings, then grant SMS permission.");
        }
    }

    private void fetchSmsInternal(PluginCall call) {
        int days = call.getInt("days", 45);
        long cutoff = System.currentTimeMillis() - ((long) days * 86400000L);
        JSArray messages = new JSArray();

        SimpleDateFormat isoFmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        isoFmt.setTimeZone(TimeZone.getTimeZone("UTC"));

        Uri uri = Uri.parse("content://sms/inbox");
        String[] projection = new String[] { "address", "body", "date" };
        String selection = "date >= ?";
        String[] selectionArgs = new String[] { String.valueOf(cutoff) };

        try (Cursor cursor = getContext().getContentResolver().query(uri, projection, selection, selectionArgs, "date DESC")) {
            if (cursor != null) {
                int addrIdx = cursor.getColumnIndex("address");
                int bodyIdx = cursor.getColumnIndex("body");
                int dateIdx = cursor.getColumnIndex("date");
                int scanned = 0;

                while (cursor.moveToNext() && scanned < 1500) {
                    scanned++;
                    String address = addrIdx >= 0 ? cursor.getString(addrIdx) : "";
                    String body = bodyIdx >= 0 ? cursor.getString(bodyIdx) : "";
                    long ts = dateIdx >= 0 ? cursor.getLong(dateIdx) : 0L;
                    if (body == null || body.isEmpty()) continue;

                    String lower = body.toLowerCase(Locale.US);
                    boolean isFinance =
                        (lower.contains("rs.") || lower.contains("rs ") || lower.contains("inr") || lower.contains("₹")) &&
                        (lower.contains("debited") || lower.contains("spent") || lower.contains("credited") ||
                         lower.contains("due") || lower.contains("statement") || lower.contains("bill") ||
                         lower.contains("paid") || lower.contains("card") || lower.contains("upi") || lower.contains("fastag"));

                    if (!isFinance) continue;

                    JSObject item = new JSObject();
                    item.put("from", address != null ? address : "");
                    item.put("subject", address != null ? ("SMS: " + address) : "Bank SMS");
                    item.put("body", body);
                    item.put("date", isoFmt.format(new Date(ts)));
                    messages.put(item);
                }
            }
        } catch (Exception e) {
            call.reject("Failed reading SMS: " + e.getMessage());
            return;
        }

        JSObject ret = new JSObject();
        ret.put("count", messages.length());
        ret.put("messages", messages);
        call.resolve(ret);
    }
}
