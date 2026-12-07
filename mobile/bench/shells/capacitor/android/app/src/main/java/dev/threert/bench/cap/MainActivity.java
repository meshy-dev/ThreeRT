package dev.threert.bench.cap;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(BenchPlugin.class); // benchmark marks; must precede super.onCreate()
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }
}
