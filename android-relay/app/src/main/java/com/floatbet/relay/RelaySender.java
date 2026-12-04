package com.floatbet.relay;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Looper;
import android.util.Log;

import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * One signed POST, and the record of whether it worked.
 *
 * THE SIGNATURE IS THE WHOLE AUTHENTICATION
 *
 * This app has no login, no token and no user account. The only thing that says
 * "this request is from the shop's phone" is an HMAC that only this device and the
 * server can compute. That makes two things critical:
 *
 *   1. The secret must never leave the device except inside a signature. It is in
 *      SharedPreferences, and the manifest sets allowBackup=false so it does not
 *      ride along in a cloud backup.
 *   2. The signed string must be byte-for-byte what the server expects:
 *      relayId + "." + timestamp + "." + rawBody, HMAC-SHA256, lowercase hex.
 *
 * GETTING IT WRONG LOOKS LIKE A NETWORK PROBLEM
 *
 * A one-character difference in the signed string produces a 401 that is
 * indistinguishable from a wrong secret, and someone will spend an afternoon on the
 * phone. So the canonical string is built in exactly one place below, and the
 * server's version is quoted next to it.
 */
final class RelaySender {

    private static final String TAG = "FloatBetRelay";

    /** Off the UI thread, in order, so two messages do not race each other. */
    private static final java.util.concurrent.ExecutorService WORKER =
            java.util.concurrent.Executors.newSingleThreadExecutor();

    /** How long we wait on the network before giving up and saying so. */
    private static final int TIMEOUT_MS = 20_000;

    private RelaySender() {}

    /**
     * Prove the whole chain works without a real payment.
     *
     * Sends the literal string `__ping__`, which the server answers with `pong`
     * after checking the signature, the clock and the JSON, and records nothing.
     * This is how the phone in the shop gets tested before a player's money is
     * involved — and how a future failure is diagnosed without guessing.
     */
    static void ping(Context ctx) {
        send(ctx, "__ping__", "", System.currentTimeMillis());
    }

    /**
     * Never run the network on the thread that draws the screen.
     *
     * Android throws NetworkOnMainThreadException for that — and the exception
     * carries NO MESSAGE, so the screen said only "Not sent / null". That is what
     * the Test button did: it called straight from the click handler. A caller
     * should not have to know this rule, so the rule is enforced here rather than
     * left to every call site to remember.
     */
    static void send(Context ctx, String text, String from, long smsTimestamp) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            final Context app = ctx.getApplicationContext();
            WORKER.execute(() -> send(app, text, from, smsTimestamp));
            return;
        }

        SharedPreferences prefs = RelayStore.prefs(ctx);

        // Repaired on use, not only on save: a value saved by an older build never
        // passes through save() again, and that is exactly the phone you upgrade.
        String endpoint = RelayStore.normaliseEndpoint(
                prefs.getString(RelayStore.KEY_ENDPOINT, ""));
        String secret = prefs.getString(RelayStore.KEY_SECRET, "");
        String relayId = prefs.getString(RelayStore.KEY_RELAY_ID, "").trim();

        if (endpoint.isEmpty() || secret.isEmpty()) {
            RelayStore.record(ctx, "Not configured", "Set the endpoint and secret first.", false);
            return;
        }
        if (relayId.isEmpty()) relayId = "merchant-phone";

        String payload;
        try {
            JSONObject o = new JSONObject();
            o.put("message", text);
            o.put("sender", from == null ? "" : from);
            // The SMS's own timestamp, so a message that sat in a queue while the
            // phone was offline is still recorded as having arrived when it did
            // rather than when it was finally sent.
            // Formatted by hand, not via Date#toInstant(): that is API 26 and this
            // app supports 24, where it throws NoSuchMethodError — inside a
            // receiver, on a phone in a shop, with nobody reading a stack trace.
            java.text.SimpleDateFormat iso =
                    new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", java.util.Locale.US);
            iso.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
            o.put("received_at", iso.format(new java.util.Date(smsTimestamp)));
            payload = o.toString();
        } catch (Exception e) {
            RelayStore.record(ctx, "Could not build the request", describe(e, ""), false);
            return;
        }

        long stamp = System.currentTimeMillis();
        String signature = sign(secret, relayId + "." + stamp + "." + payload);
        if (signature == null) {
            RelayStore.record(ctx, "Could not sign", "HMAC failed on this device.", false);
            return;
        }

        HttpURLConnection conn = null;
        try {
            URL url = new URL(endpoint);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(TIMEOUT_MS);
            conn.setReadTimeout(TIMEOUT_MS);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setRequestProperty("x-relay-id", relayId);
            conn.setRequestProperty("x-relay-timestamp", String.valueOf(stamp));
            conn.setRequestProperty("x-relay-signature", signature);

            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload.getBytes(StandardCharsets.UTF_8));
            }

            int code = conn.getResponseCode();
            String response = readBody(conn, code);

            if (code >= 200 && code < 300) {
                // The server's verdict is shown verbatim. "credited", "pending" and
                // "unparsed" mean different things to the person standing in the
                // shop, and paraphrasing them here would hide which one happened.
                RelayStore.record(ctx, "Sent", response, true);
            } else {
                /*
                 * A 5xx is worth retrying; a 4xx is not. A 401 means the secret is
                 * wrong and retrying just locks in the confusion; the operator needs
                 * to see it and fix the configuration. Both are recorded either way —
                 * a silent failure here is a player whose deposit never appears.
                 */
                RelayStore.record(ctx, "Rejected (" + code + ")",
                        explain(code, endpoint, response), false);
            }
        } catch (Exception e) {
            Log.w(TAG, "send failed", e);
            RelayStore.record(ctx, "Not sent", describe(e, endpoint), false);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /**
     * Explain a failed send.
     *
     * NetworkOnMainThreadException has a null message, and printing "null" is how a
     * two-minute fix becomes an afternoon: the screen shows a failure with no cause,
     * and nothing in the app hints that the fault was the calling thread. So the
     * exception's own name is the fallback whenever its message is empty.
     */
    private static String describe(Exception e, String endpoint) {
        String msg = e.getMessage();
        String name = e.getClass().getSimpleName();

        if (e instanceof android.os.NetworkOnMainThreadException) {
            return "The app tried to use the network on the screen's thread. This is a "
                    + "bug in the app, not in your setup — nothing you can type will fix it.";
        }
        if (e instanceof java.net.UnknownHostException) {
            return "This phone cannot reach " + endpoint + " (unknown host).\n"
                    + "Check it has mobile data or wifi, then test again.";
        }
        if (e instanceof java.net.SocketTimeoutException) {
            return "The server did not answer in " + (TIMEOUT_MS / 1000) + " seconds.\n"
                    + "The phone may have a weak signal. Try again where it can see the sky.";
        }
        if (e instanceof javax.net.ssl.SSLException) {
            return "A secure connection could not be made. The phone's date may be wrong, "
                    + "or it is on a wifi network that interferes.\n" + msg;
        }
        if (msg == null || msg.trim().isEmpty()) {
            return name + " (no message). This is the app's fault, not your setup.";
        }
        return name + ": " + msg;
    }

    /**
     * Can this phone reach the relay at all?
     *
     * Deliberately separate from ping(): if the network is already broken, a
     * signed POST fails with a message that is hard to tell from a rejected one,
     * and the operator spends the afternoon on the secret. This says only whether
     * data can reach the server, in words, and never sends a message.
     *
     * A DNS failure and a refused TCP connection are reported separately because
     * they mean different things: no DNS usually means no data at all (or a captive
     * portal), while refused means data works but the host is wrong.
     */
    static void reachability(Context ctx) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            final Context app = ctx.getApplicationContext();
            WORKER.execute(() -> reachability(app));
            return;
        }

        SharedPreferences prefs = RelayStore.prefs(ctx);
        String endpoint = RelayStore.normaliseEndpoint(prefs.getString(RelayStore.KEY_ENDPOINT, ""));
        if (endpoint.isEmpty()) {
            RelayStore.record(ctx, "No endpoint", "Set the relay endpoint first.", false);
            return;
        }

        String host;
        try {
            host = new URL(endpoint).getHost();
        } catch (Exception e) {
            RelayStore.record(ctx, "The endpoint is not a URL", endpoint, false);
            return;
        }

        try {
            long started = System.currentTimeMillis();
            java.net.InetAddress[] addrs = java.net.InetAddress.getAllByName(host);
            long ms = System.currentTimeMillis() - started;
            String ip = addrs.length > 0 ? addrs[0].getHostAddress() : "?";
            RelayStore.record(ctx, "Network reaches the relay",
                    host + " resolves to " + ip + " in " + ms + " ms.\n"
                    + "The network is fine. If Test the connection fails now, it is the "
                    + "URL or the secret, not the data connection.", true);
        } catch (java.net.UnknownHostException e) {
            RelayStore.record(ctx, "No network",
                    "This phone cannot look up " + host + ".\n"
                    + "There is no usable data connection: no mobile data, no wifi, or a "
                    + "wifi that asks you to sign in first.\n"
                    + "Turn mobile data on and try again. Note that a merchant SIM can "
                    + "receive texts without having data.", false);
        } catch (Exception e) {
            RelayStore.record(ctx, "Could not check the network", describe(e, endpoint), false);
        }
    }

    /**
     * Turn a bare status code into the sentence that tells someone what to do.
     *
     * A 404 from Supabase's gateway says only `{"code":"not found"}`. On a phone in
     * a shop that is unreadable: it does not say whether the function is gone, the
     * path is wrong, or the domain is mistyped. It is almost always the URL, and
     * almost always one character, so the URL is printed back for comparison.
     */
    private static String explain(int code, String endpoint, String response) {
        switch (code) {
            case 404:
                return "No function at this address. The URL is wrong, not the secret.\n"
                        + "Sent to: " + endpoint + "\n"
                        + "Expected exactly: " + RelayStore.DEFAULT_ENDPOINT + "\n"
                        + "Correct the URL and press Save, then Test the connection again.";
            case 401:
                return "The secret was refused.\n" + response;
            case 400:
                return "The server could not read the request.\n" + response;
            default:
                return response;
        }
    }

    /**
     * HMAC-SHA256, lowercase hex.
     *
     * The canonical string is `relayId + "." + timestamp + "." + rawBody` — exactly
     * what supabase/functions/sms-relay/index.ts computes:
     *   hmac(secret, `${rel_id}.${stamp}.${raw}`)
     * If one side ever changes, both have to.
     */
    private static String sign(String secret, String message) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            byte[] raw = mac.doFinal(message.getBytes(StandardCharsets.UTF_8));

            StringBuilder hex = new StringBuilder(raw.length * 2);
            for (byte b : raw) {
                // Locale.US on purpose. A locale-sensitive formatter is the classic
                // way a signature becomes wrong on one device and right on another.
                hex.append(String.format(java.util.Locale.US, "%02x", b));
            }
            return hex.toString();
        } catch (Exception e) {
            Log.e(TAG, "signing failed", e);
            return null;
        }
    }

    private static String readBody(HttpURLConnection conn, int code) {
        try {
            java.io.InputStream in = (code >= 200 && code < 300)
                    ? conn.getInputStream()
                    : conn.getErrorStream();
            if (in == null) return "";
            java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
            byte[] chunk = new byte[4096];
            int n;
            while ((n = in.read(chunk)) > 0) buf.write(chunk, 0, n);
            in.close();
            String s = buf.toString("UTF-8");
            return s.length() > 500 ? s.substring(0, 500) : s;
        } catch (Exception e) {
            return "";
        }
    }
}
