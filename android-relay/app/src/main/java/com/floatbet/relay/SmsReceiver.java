package com.floatbet.relay;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.telephony.SmsMessage;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The thing that hears the money arrive.
 *
 * A BroadcastReceiver has about ten seconds of life and must not do network I/O on
 * its own thread, so it does the smallest possible amount of work: pull the text out
 * of the intent, hand it to {@link RelaySender} on a background executor, and return.
 *
 * It intentionally does NOT decide whether the message is a payment. Parsing happens
 * on the server, in one place, with tests — a receiver that guessed would be a second
 * implementation of the most dangerous logic in the system, running on a device we
 * cannot update without a trip to the shop.
 */
public class SmsReceiver extends BroadcastReceiver {

    /**
     * A single-thread executor, so two messages arriving together are sent in order
     * rather than racing. Order matters a little: the same transaction id twice is
     * harmless (the server dedupes), but out-of-order logging makes a support call
     * confusing.
     */
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !"android.provider.Telephony.SMS_RECEIVED".equals(intent.getAction())) {
            return;
        }

        Bundle extras = intent.getExtras();
        if (extras == null) return;

        Object[] pdus = (Object[]) extras.get("pdus");
        if (pdus == null || pdus.length == 0) return;

        String format = extras.getString("format");

        // A long message arrives as several PDUs; join them, because the amount and
        // the transaction id can be in different parts and half a message parses as
        // nothing.
        StringBuilder body = new StringBuilder();
        String sender = null;
        long timestamp = System.currentTimeMillis();

        for (Object pdu : pdus) {
            SmsMessage msg;
            try {
                msg = SmsMessage.createFromPdu((byte[]) pdu, format);
            } catch (Exception e) {
                continue;
            }
            if (msg == null) continue;
            if (msg.getMessageBody() != null) body.append(msg.getMessageBody());
            if (sender == null) sender = msg.getOriginatingAddress();
            timestamp = msg.getTimestampMillis();
        }

        final String text = body.toString().trim();
        if (text.isEmpty()) return;

        final Context app = context.getApplicationContext();
        final String from = sender;
        final long at = timestamp;

        WORKER.execute(() -> RelaySender.send(app, text, from, at));
    }
}
