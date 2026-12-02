package com.floatbet.relay;

import android.content.Context;
import android.content.SharedPreferences;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * Where the relay keeps its three settings and its last result.
 *
 * Settings are plain SharedPreferences, not EncryptedSharedPreferences, and that is
 * a considered choice rather than laziness: the Android Keystore adds a dependency
 * and a failure mode (a locked device can render the key unreadable, and the relay
 * would silently stop signing) in exchange for protecting a secret whose worst-case
 * leak is bounded by the server — every payment still has to be a real MTN message
 * with a unique transaction id, and the kill switch is one column.
 *
 * `allowBackup=false` in the manifest keeps these out of a cloud backup, which is
 * the exposure that actually matters.
 */
final class RelayStore {

    static final String KEY_ENDPOINT = "endpoint";
    static final String KEY_SECRET   = "secret";
    static final String KEY_RELAY_ID = "relay_id";

    static final String KEY_LAST_TITLE  = "last_title";
    static final String KEY_LAST_DETAIL = "last_detail";
    static final String KEY_LAST_OK     = "last_ok";
    static final String KEY_LAST_AT     = "last_at";

    static final String KEY_COUNT_OK   = "count_ok";
    static final String KEY_COUNT_FAIL = "count_fail";

    private static final String FILE = "relay";

    private RelayStore() {}

    static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    /** Record what just happened, so the screen can show it without a log viewer. */
    static void record(Context ctx, String title, String detail, boolean ok) {
        SharedPreferences p = prefs(ctx);
        SharedPreferences.Editor e = p.edit()
                .putString(KEY_LAST_TITLE, title)
                .putString(KEY_LAST_DETAIL, detail)
                .putBoolean(KEY_LAST_OK, ok)
                .putString(KEY_LAST_AT, now());

        // A running count of successes and failures. One failure is noise; forty in
        // a row is a broken relay, and that is the thing someone needs to notice
        // without reading logcat.
        if (ok) e.putInt(KEY_COUNT_OK, p.getInt(KEY_COUNT_OK, 0) + 1);
        else    e.putInt(KEY_COUNT_FAIL, p.getInt(KEY_COUNT_FAIL, 0) + 1);

        e.apply();
    }

    static String now() {
        return new SimpleDateFormat("HH:mm:ss", Locale.US).format(new Date());
    }
}
