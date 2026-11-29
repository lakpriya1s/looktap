package com.looktap.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 `looktap wifi --always|--off`: Keep Wireless debugging on, or off (`am broadcast -a com.looktap.app.KEEP --ez on
 true|false`). The manifest lets only a sender holding WRITE_SECURE_SETTINGS (adb's shell, the system) reach it: no
 other app can switch Keep on.
 */
public class Arm extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent intent) {
        if (Receiver.KEEP.equals(intent.getAction())) Receiver.setKeep(c, intent.getBooleanExtra("on", true));
    }
}
