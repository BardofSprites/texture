package io.github.rigik93.texture;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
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
}
