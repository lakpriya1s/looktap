package com.looktap.app;

import android.content.ContentResolver;
import android.content.Context;
import android.content.SharedPreferences;
import android.provider.Settings;

/**
 Keep the screen on, so the phone doesn't lock while looktap works on it (a locked phone stops every command). While
 plugged in, USB included, the screen never turns off: Developer options' "Stay awake", for every charger kind. Not
 plugged in: it turns off after 30 minutes instead of the phone's usual timeout, which comes back when this is
 switched off. Needs WRITE_SECURE_SETTINGS (looktap grants it at install), and for the timeout WRITE_SETTINGS (granted
 the same way, as an app op).
 */
final class Awake {
    static final String STAY = "stay_on_while_plugged_in";
    /** BatteryManager's AC | USB | wireless: on every kind of charger. */
    static final int ALL_PLUGS = 1 | 2 | 4;
    static final int UNPLUGGED_MS = 30 * 60 * 1000;

    private Awake() {}

    /** Is "Stay awake" on (by this switch, Developer options, or `looktap live`)? */
    static boolean on(Context c) {
        return Settings.Global.getInt(c.getContentResolver(), STAY, 0) != 0;
    }

    static void set(Context c, boolean on) {
        ContentResolver cr = c.getContentResolver();
        SharedPreferences p = Receiver.prefs(c);
        Settings.Global.putInt(cr, STAY, on ? ALL_PLUGS : 0);
        if (!Settings.System.canWrite(c)) return;
        if (on) {
            // The phone's own timeout, once: switched on twice, the second time mustn't save our 30 minutes as it.
            if (!p.contains("timeout")) p.edit().putInt("timeout", Settings.System.getInt(cr, Settings.System.SCREEN_OFF_TIMEOUT, 60000)).apply();
            Settings.System.putInt(cr, Settings.System.SCREEN_OFF_TIMEOUT, UNPLUGGED_MS);
        } else if (p.contains("timeout")) {
            Settings.System.putInt(cr, Settings.System.SCREEN_OFF_TIMEOUT, p.getInt("timeout", 60000));
            p.edit().remove("timeout").apply();
        }
    }
}
