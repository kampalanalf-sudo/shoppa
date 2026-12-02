package com.floatbet.relay;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * Survives a reboot.
 *
 * A shop phone gets switched off at night and on again in the morning. Without this
 * the app is installed, looks healthy, and hears nothing until somebody reboots it
 * by hand — and they will find out from a player whose deposit never appeared, not
 * from a monitor.
 *
 * There is nothing to start, strictly: a manifest-declared receiver is registered by
 * the system as soon as the app is not force-stopped. This broadcast is therefore
 * used only to write a line saying the device came back up, which is the difference
 * between "it was off" and "it died" when someone reads the screen two days later.
 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
        Log.i("FloatBetRelay", "device rebooted; receiver is live");
        RelayStore.record(context, "Phone restarted", "Listening again since boot.", true);
    }
}
