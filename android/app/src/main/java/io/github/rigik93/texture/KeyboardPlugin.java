package io.github.rigik93.texture;

import android.webkit.WebView;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

// Brings up the keyboard for the page's focused field. A focus made by the page alone (the swipe up that pulls the
// message box into view) shows a cursor but no keyboard while the WebView itself hasn't had Android's input focus yet,
// as right after launch; this gives the WebView that focus and asks for the keyboard.
@CapacitorPlugin(name = "TextureKeyboard")
public class KeyboardPlugin extends Plugin {

    @PluginMethod
    public void show(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            WebView webView = getBridge().getWebView();
            webView.requestFocus();
            WindowCompat.getInsetsController(getActivity().getWindow(), webView).show(WindowInsetsCompat.Type.ime());
            call.resolve();
        });
    }
}
