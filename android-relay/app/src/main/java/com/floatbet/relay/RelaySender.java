package com.floatbet.relay;

import android.content.Context;
import android.content.SharedPreferences;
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

    static void send(Context ctx, String text, String from, long smsTimestamp) {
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
            RelayStore.record(ctx, "Could not build the request", String.valueOf(e.getMessage()), false);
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
            RelayStore.record(ctx, "Not sent", String.valueOf(e.getMessage()), false);
        } finally {
            if (conn != null) conn.disconnect();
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
