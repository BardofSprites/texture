package io.github.rigik93.texture;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.IBinder;
import android.os.PowerManager;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;

// Keeps the app running while Pi works, so the page stays connected to the server with the app out of sight and can
// say when Pi has finished. Android otherwise freezes an app soon after it leaves the screen, which stops the page
// and its connection. It shows as a quiet, ongoing "Pi is working" notification, and stops once no chat is working
// (NotifyPlugin's working / idle, from controls() in renderer.js). Setting up Pi on this phone (RuntimePlugin) keeps the
// app running the same way, with how far it is in the notification.
public class WorkService extends Service {

    static final String CHANNEL = "working";
    private static final String EXTRA_TITLE = "title";
    private static final String EXTRA_TEXT = "text";
    private static final String EXTRA_SINCE = "since";
    private static final int ID = 1;
    // Android crashes an app whose service is stopped before it got to show its notification, so a stop that comes
    // that early waits for it.
    private static boolean shown, stopAsked;
    private static PowerManager.WakeLock awake;

    // Only while the app is on screen, as Android allows it only then; calling it again changes the notification, from
    // the background too. since: when the work began (ms), for a running timer; 0 for none.
    static synchronized void start(Context context, String title, String text, long since) {
        stopAsked = false;
        if (shown) { update(context, title, text, since, 0, 0); return; }
        ContextCompat.startForegroundService(context, new Intent(context, WorkService.class).putExtra(EXTRA_TITLE, title).putExtra(EXTRA_TEXT, text).putExtra(EXTRA_SINCE, since));
    }

    static synchronized void stop(Context context) {
        // No longer shown from here on, so work that starts before Android has stopped it starts it anew.
        if (shown) { shown = false; context.stopService(new Intent(context, WorkService.class)); }
        else stopAsked = true;
    }

    // How far something is, in the notification (max 0: no bar). This works from the background too.
    static synchronized void update(Context context, String title, String text, long since, int done, int max) {
        if (shown) context.getSystemService(NotificationManager.class).notify(ID, note(context, title, text, since, done, max));
    }

    // Keeps the phone from sleeping through a download with its screen off.
    static synchronized void stayAwake(Context context, boolean on) {
        if (on && awake == null) {
            awake = context.getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "texture:setup");
            awake.acquire(40 * 60 * 1000L);
        } else if (!on && awake != null) {
            if (awake.isHeld()) awake.release();
            awake = null;
        }
    }

    private static Notification note(Context context, String title, String text, long since, int done, int max) {
        NotificationChannel channel = new NotificationChannel(CHANNEL, "Pi working", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Shown while Pi works, so Texture stays connected in the background");
        channel.setShowBadge(false);
        context.getSystemService(NotificationManager.class).createNotificationChannel(channel);
        Intent open = new Intent(context, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_texture)
            .setColor(0xFFD97757)
            .setContentTitle(title == null ? "Pi is working" : title)
            .setContentText(text == null || text.isEmpty() ? "Texture stays connected until it finishes" : text)
            .setContentIntent(PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setProgress(max, done, false)
            // Android runs the timer itself, so it ticks without waking the app.
            .setShowWhen(since > 0)
            .setUsesChronometer(since > 0)
            .setWhen(since > 0 ? since : System.currentTimeMillis())
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Notification note = note(this, intent != null ? intent.getStringExtra(EXTRA_TITLE) : null, intent != null ? intent.getStringExtra(EXTRA_TEXT) : null, intent != null ? intent.getLongExtra(EXTRA_SINCE, 0) : 0, 0, 0);
        try {
            ServiceCompat.startForeground(this, ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            synchronized (WorkService.class) {
                shown = !stopAsked;
                if (stopAsked) { stopAsked = false; stopSelf(startId); }
            }
        } catch (RuntimeException err) {
            stopSelf(); // Android refused (started from the background): the app just isn't kept running
        }
        return START_NOT_STICKY;
    }

    // Android 15 limits how long this kind of service may run in a day; when the time is up it has to stop.
    @Override
    public void onTimeout(int startId, int fgsType) {
        stopSelf();
    }

    @Override
    public void onDestroy() {
        synchronized (WorkService.class) { shown = false; }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
