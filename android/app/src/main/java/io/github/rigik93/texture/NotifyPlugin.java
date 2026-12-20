package io.github.rigik93.texture;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import org.json.JSONObject;

// "Pi finished" notifications (finishedPing in renderer.js). Android has no web notifications in a WebView, so the page
// asks here. A tap opens the app on that chat: straight away if the page is running (textureOpenChat), or, when the
// tap started the app, the page picks it up with takeOpened once it is ready.
@CapacitorPlugin(name = "TextureNotify", permissions = @Permission(alias = "display", strings = { Manifest.permission.POST_NOTIFICATIONS }))
public class NotifyPlugin extends Plugin {

    private static final String CHANNEL = "finished";
    private static final String EXTRA_CHAT = "textureChat";
    private static final String EXTRA_PATH = "textureSession";
    private JSObject opened;

    @Override
    public void load() {
        NotificationChannel channel = new NotificationChannel(CHANNEL, "Pi finished", NotificationManager.IMPORTANCE_DEFAULT);
        channel.setDescription("When Pi finishes a longer reply while you are elsewhere");
        getContext().getSystemService(NotificationManager.class).createNotificationChannel(channel);
        opened = fromIntent(getActivity().getIntent());
    }

    private static JSObject fromIntent(Intent intent) {
        if (intent == null || !intent.hasExtra(EXTRA_CHAT)) return null;
        JSObject data = new JSObject();
        data.put("chatId", intent.getStringExtra(EXTRA_CHAT));
        data.put("path", intent.getStringExtra(EXTRA_PATH));
        return data;
    }

    // The app was in the background (or behind another app) when the notification was tapped.
    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        JSObject data = fromIntent(intent);
        if (data == null) return;
        intent.removeExtra(EXTRA_CHAT);
        getBridge().getWebView().evaluateJavascript("window.textureOpenChat && window.textureOpenChat(" + data + ")", null);
    }

    // The tap that started the app, once; null when it was started some other way.
    @PluginMethod
    public void takeOpened(PluginCall call) {
        JSObject result = new JSObject();
        result.put("opened", opened == null ? JSONObject.NULL : opened);
        opened = null;
        call.resolve(result);
    }

    // Asks for permission to notify (Android 13 and later; earlier ones allow it). Resolves with granted: true/false.
    @PluginMethod
    public void requestPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || getPermissionState("display") == PermissionState.GRANTED) {
            resolveGranted(call);
        } else {
            requestPermissionForAlias("display", call, "permissionAnswered");
        }
    }

    @PermissionCallback
    private void permissionAnswered(PluginCall call) {
        resolveGranted(call);
    }

    private void resolveGranted(PluginCall call) {
        JSObject result = new JSObject();
        result.put("granted", NotificationManagerCompat.from(getContext()).areNotificationsEnabled());
        call.resolve(result);
    }

    // title, body, tag (one notification per chat: a newer one replaces it), chatId and path for the tap.
    @PluginMethod
    public void show(PluginCall call) {
        NotificationManagerCompat manager = NotificationManagerCompat.from(getContext());
        if (!manager.areNotificationsEnabled()) {
            call.reject("Notifications are off for Texture");
            return;
        }
        String tag = call.getString("tag", "texture");
        int id = tag.hashCode();
        Intent intent = new Intent(getContext(), MainActivity.class)
            .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(EXTRA_CHAT, call.getString("chatId", ""))
            .putExtra(EXTRA_PATH, call.getString("path", ""));
        PendingIntent tap = PendingIntent.getActivity(getContext(), id, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        String body = call.getString("body", "");
        NotificationCompat.Builder note = new NotificationCompat.Builder(getContext(), CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_texture)
            .setColor(0xFFD97757)
            .setContentTitle(call.getString("title", "Pi finished"))
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(tap)
            .setAutoCancel(true);
        try {
            manager.notify(tag, id, note.build());
            call.resolve();
        } catch (SecurityException err) {
            call.reject("Notifications are off for Texture");
        }
    }

    // While Pi works: keeps the app running out of sight (WorkService), with text for its notification. Started while
    // the app is on screen, as Android allows it only then; calling it again just updates the text.
    @PluginMethod
    public void working(PluginCall call) {
        Intent intent = new Intent(getContext(), WorkService.class).putExtra(WorkService.EXTRA_TEXT, call.getString("text", ""));
        try {
            androidx.core.content.ContextCompat.startForegroundService(getContext(), intent);
            call.resolve();
        } catch (RuntimeException err) {
            call.reject("Android did not let Texture keep running: " + err.getMessage());
        }
    }

    // Nothing is working any more: the app may be frozen in the background again.
    @PluginMethod
    public void idle(PluginCall call) {
        getContext().stopService(new Intent(getContext(), WorkService.class));
        call.resolve();
    }

    // Takes a chat's notification away (you opened that chat yourself).
    @PluginMethod
    public void clear(PluginCall call) {
        String tag = call.getString("tag", "texture");
        NotificationManagerCompat.from(getContext()).cancel(tag, tag.hashCode());
        call.resolve();
    }
}
