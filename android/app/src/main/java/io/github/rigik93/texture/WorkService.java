package io.github.rigik93.texture;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.IBinder;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;

// Keeps the app running while Pi works, so the page stays connected to the server with the app out of sight and can
// say when Pi has finished. Android otherwise freezes an app soon after it leaves the screen, which stops the page
// and its connection. It shows as a quiet, ongoing "Pi is working" notification, and stops once no chat is working
// (NotifyPlugin's working / idle, from controls() in renderer.js).
public class WorkService extends Service {

    static final String CHANNEL = "working";
    static final String EXTRA_TEXT = "text";
    private static final int ID = 1;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        NotificationChannel channel = new NotificationChannel(CHANNEL, "Pi working", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Shown while Pi works, so Texture stays connected in the background");
        channel.setShowBadge(false);
        getSystemService(NotificationManager.class).createNotificationChannel(channel);
        Intent open = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        String text = intent != null ? intent.getStringExtra(EXTRA_TEXT) : null;
        Notification note = new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_texture)
            .setColor(0xFFD97757)
            .setContentTitle("Pi is working")
            .setContentText(text == null || text.isEmpty() ? "Texture stays connected until it finishes" : text)
            .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT))
            .setOngoing(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build();
        try {
            ServiceCompat.startForeground(this, ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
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
    public IBinder onBind(Intent intent) {
        return null;
    }
}
