package com.floatbet.relay;

import android.Manifest;
import android.app.Activity;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * The only screen.
 *
 * Its job is to answer three questions a person standing in the shop will actually
 * have, in this order:
 *
 *   1. Is it working?          (the big status line, and whether SMS access is granted)
 *   2. What did it last do?    (the server's own verdict, verbatim)
 *   3. Is it set up?           (endpoint, relay id, secret)
 *
 * There is no dashboard, no history table and no settings submenu. Every screen in
 * this app is a screen someone has to be trained on, and the phone exists to run
 * unattended in a drawer by the till.
 *
 * Built in code rather than XML so the whole UI is reviewable in one file — a
 * layout that no one opens is a layout that drifts.
 */
public class RelayActivity extends Activity {

    private EditText endpointField;
    private EditText relayIdField;
    private EditText secretField;
    private TextView statusView;
    private TextView detailView;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        ScrollView scroll = new ScrollView(this);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        int pad = (int) (16 * getResources().getDisplayMetrics().density);
        root.setPadding(pad, pad, pad, pad);
        scroll.addView(root);

        TextView title = new TextView(this);
        title.setText("FloatBet SMS relay");
        title.setTextSize(20);
        root.addView(title);

        TextView blurb = new TextView(this);
        blurb.setText("Posts merchant confirmation texts to FloatBet. It reads SMS on "
                + "this phone and sends copies to the server. It never sends a text.");
        blurb.setTextSize(13);
        blurb.setPadding(0, pad / 2, 0, 0);
        root.addView(blurb);

        /*
         * Which build is this?
         *
         * Side-loaded, so there is no store to ask. Without this, installing the
         * fixed APK over the broken one is invisible: the screen looks the same,
         * the old symptom returns, and the fix looks broken when the install simply
         * never happened. Print the first 7 characters of the commit, which is what
         * a release page and a `git log` both show.
         */
        TextView build = new TextView(this);
        String stamp = BuildConfig.BUILD_STAMP;
        if (stamp.length() > 7) stamp = stamp.substring(0, 7);
        build.setText("Build " + stamp + " · v" + BuildConfig.VERSION_NAME);
        build.setTextSize(11);
        build.setTextColor(0xFF808080);
        build.setPadding(0, (int) (6 * getResources().getDisplayMetrics().density), 0, 0);
        root.addView(build);

        SharedPreferences p = RelayStore.prefs(this);

        /*
         * Prefilled with the real URL, not a placeholder.
         *
         * A hint is invisible the moment the field has focus, and an endpoint that
         * is one character wrong answers 404 from Supabase's gateway — which looks
         * like "the function does not exist" rather than "the URL is wrong". The
         * most common way to get there is a phone's keyboard autocorrecting a
         * domain, so the value is here to be READ and checked, not retyped.
         */
        String savedEndpoint = p.getString(RelayStore.KEY_ENDPOINT, "").trim();
        endpointField = field(root, "Relay endpoint",
                RelayStore.DEFAULT_ENDPOINT,
                savedEndpoint.isEmpty() ? RelayStore.DEFAULT_ENDPOINT : savedEndpoint,
                InputType.TYPE_TEXT_VARIATION_URI | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);

        relayIdField = field(root, "Phone name",
                "merchant-phone",
                p.getString(RelayStore.KEY_RELAY_ID, ""), InputType.TYPE_CLASS_TEXT);

        secretField = field(root, "Relay secret",
                "the SMS_RELAY_SECRET value",
                p.getString(RelayStore.KEY_SECRET, ""),
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);

        Button save = new Button(this);
        save.setText("Save");
        save.setOnClickListener(v -> save());
        root.addView(save);

        Button grant = new Button(this);
        grant.setText("Allow reading SMS");
        grant.setOnClickListener(v -> requestSms());
        root.addView(grant);

        /*
         * The first thing anyone should press.
         *
         * A real payment is a bad first test: if it fails, a player is waiting and
         * nobody knows whether the fault is the secret, the clock, the network or
         * the parser. This checks all of them and moves no money.
         */
        Button test = new Button(this);
        test.setText("Test the connection");
        test.setOnClickListener(v -> {
            save();
            /*
             * Say it is working on it, then poll until the answer lands.
             *
             * The send now happens on a background thread, so a fixed delay is a
             * guess: a slow network made the screen show "Sent 0" for a send that
             * had actually succeeded, which reads as a failure. Watching the
             * counters until they change is the only honest answer.
             */
            detailView.setText("Sending a test message…");
            watchForResult(baseline(), 0);
            RelaySender.ping(this);
        });
        root.addView(test);

        /*
         * When the ping fails, the next question is always "is it the network or
         * the settings?" This answers that without sending anything.
         */
        Button net = new Button(this);
        net.setText("Check the network");
        net.setOnClickListener(v -> {
            detailView.setText("Checking…");
            RelaySender.reachability(this);
            statusView.postDelayed(this::refreshStatus, 2500);
        });
        root.addView(net);

        statusView = new TextView(this);
        statusView.setTextSize(16);
        statusView.setPadding(0, pad, 0, 0);
        root.addView(statusView);

        detailView = new TextView(this);
        detailView.setTextSize(12);
        detailView.setPadding(0, pad / 4, 0, 0);
        root.addView(detailView);

        setContentView(scroll);
    }

    @Override
    protected void onResume() {
        super.onResume();
        refreshStatus();
        if (Build.VERSION.SDK_INT >= 23
                && checkSelfPermission(Manifest.permission.RECEIVE_SMS) != PackageManager.PERMISSION_GRANTED) {
            requestSms();
        }
    }

    private EditText field(LinearLayout root, String label, String hint, String value, int inputType) {
        TextView l = new TextView(this);
        l.setText(label);
        l.setTextSize(12);
        l.setPadding(0, (int) (12 * getResources().getDisplayMetrics().density), 0, 0);
        root.addView(l);

        EditText e = new EditText(this);
        e.setHint(hint);
        e.setText(value);
        e.setInputType(inputType);
        e.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(e);
        return e;
    }

    private void save() {
        RelayStore.prefs(this).edit()
                .putString(RelayStore.KEY_ENDPOINT,
                        RelayStore.normaliseEndpoint(endpointField.getText().toString()))
                .putString(RelayStore.KEY_RELAY_ID, relayIdField.getText().toString().trim())
                .putString(RelayStore.KEY_SECRET, secretField.getText().toString().trim())
                .apply();
        refreshStatus();
    }

    private void requestSms() {
        if (Build.VERSION.SDK_INT >= 23) {
            requestPermissions(new String[]{
                    Manifest.permission.RECEIVE_SMS,
                    Manifest.permission.READ_SMS
            }, 1001);
        }
    }

    /**
     * Poll the counters until the attempt lands, then stop.
     *
     * Bounded on purpose: roughly 25 seconds, a little longer than the network
     * timeout, so a phone with no signal ends with a definite "it did not work"
     * rather than a screen that says "sending" forever.
     */
    private int baseline() {
        SharedPreferences p = RelayStore.prefs(this);
        return p.getInt(RelayStore.KEY_COUNT_OK, 0) + p.getInt(RelayStore.KEY_COUNT_FAIL, 0);
    }

    private void watchForResult(int before, int attempt) {
        if (attempt >= 25 || isFinishing()) return;
        // Wait for the count to CHANGE, not to be non-zero. This phone already has
        // failures on it; "non-zero" would match instantly and show the old one.
        if (baseline() > before) {
            refreshStatus();
            return;
        }
        statusView.postDelayed(() -> watchForResult(before, attempt + 1), 1000);
    }

    private void refreshStatus() {
        SharedPreferences p = RelayStore.prefs(this);

        boolean smsOk = Build.VERSION.SDK_INT < 23
                || checkSelfPermission(Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED;

        boolean configured = !p.getString(RelayStore.KEY_ENDPOINT, "").trim().isEmpty()
                && !p.getString(RelayStore.KEY_SECRET, "").trim().isEmpty();

        StringBuilder s = new StringBuilder();
        s.append(smsOk ? "SMS access: granted" : "SMS access: NOT granted — nothing is being read");
        s.append("\n");
        s.append(configured ? "Setup: complete" : "Setup: incomplete — save the endpoint and secret");

        int ok = p.getInt(RelayStore.KEY_COUNT_OK, 0);
        int fail = p.getInt(RelayStore.KEY_COUNT_FAIL, 0);
        s.append("\nSent ").append(ok).append(", failed ").append(fail);

        statusView.setText(s.toString());

        String lastTitle = p.getString(RelayStore.KEY_LAST_TITLE, null);
        if (lastTitle == null) {
            detailView.setText("No messages yet. It will list what happened here.");
        } else {
            detailView.setText("Last at " + p.getString(RelayStore.KEY_LAST_AT, "") + "\n"
                    + lastTitle + "\n"
                    + p.getString(RelayStore.KEY_LAST_DETAIL, ""));
        }
    }
}
