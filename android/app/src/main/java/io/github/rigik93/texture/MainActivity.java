package io.github.rigik93.texture;

import android.os.Bundle;
import android.view.ActionMode;
import android.view.Menu;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    private static final int REPLY = 0x7e57;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(KeyboardPlugin.class);
        registerPlugin(NotifyPlugin.class);
        registerPlugin(RuntimePlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        // Back first asks the page to close what's on top (image viewer, dialog, menu, sidebar, Packages or Usage);
        // when there's nothing, the app goes to the background as Back usually does.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (getBridge() == null) { moveTaskToBack(true); return; }
                getBridge().getWebView().evaluateJavascript("window.textureBack ? window.textureBack() : false", result -> {
                    if (!"true".equals(result)) moveTaskToBack(true);
                });
            }
        });
    }

    // Text selected in the chat: the system's own selection menu (Copy, Select all…) gets a Reply item, which hands
    // the selection to the page's Reply (textureReply in renderer.js). The page shows its own Reply button until it
    // hears that this item is there.
    @Override
    public void onActionModeStarted(ActionMode mode) {
        super.onActionModeStarted(mode);
        if (getBridge() == null || mode.getType() != ActionMode.TYPE_FLOATING) return;
        Menu menu = mode.getMenu();
        if (menu.findItem(REPLY) == null) {
            menu.add(Menu.NONE, REPLY, 0, "Reply").setOnMenuItemClickListener(item -> {
                getBridge().getWebView().evaluateJavascript("window.textureReply ? window.textureReply() : false", null);
                mode.finish();
                return true;
            });
            mode.invalidateContentRect();
        }
        getBridge().getWebView().evaluateJavascript("window.textureNativeReply && window.textureNativeReply()", null);
    }
}
