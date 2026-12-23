package dev.threert.play;

import android.app.Service;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Message;
import android.os.Messenger;
import android.os.ParcelFileDescriptor;
import android.os.Process;
import android.os.RemoteException;
import android.util.Log;

/**
 * Holds the GPU at its highest clock while a ray traced page draws (native/src/clock.rs). In a process of its own:
 * Qualcomm's OpenCL driver ends the process it runs in as soon as the GPU loses one of that process's contexts, also when
 * Vulkan could have told the page about it.
 */
public final class GpuClock extends Service {
    private static final String FRAMES = "frames";
    private final Messenger inbox = new Messenger(new Handler(Looper.getMainLooper(), message -> {
        Bundle data = message.getData();
        data.setClassLoader(ParcelFileDescriptor.class.getClassLoader());
        ParcelFileDescriptor frames = data.getParcelable(FRAMES);
        if (frames != null) new Thread(() -> NativeHost.holdClock(frames.detachFd()), "ThreeRT-clock").start();
        return true;
    }));

    @Override public IBinder onBind(Intent intent) { return inbox.getBinder(); }

    @Override public void onDestroy() {
        super.onDestroy();
        Process.killProcess(Process.myPid()); // The driver keeps its memory for as long as there is a process.
    }

    /** The page's end: one byte a frame goes to the service. */
    static final class Client implements ServiceConnection {
        private static final int TRIES = 3;
        private final Context context;
        private int lost;
        private boolean bound;

        Client(Context context) { this.context = context.getApplicationContext(); }

        Client start() {
            bound = context.bindService(new Intent(context, GpuClock.class), this, Context.BIND_AUTO_CREATE);
            return this;
        }

        void stop() {
            NativeHost.clock(-1);
            if (bound) context.unbindService(this);
            bound = false;
        }

        @Override public void onServiceConnected(ComponentName name, IBinder binder) {
            if (!bound) return;
            try {
                ParcelFileDescriptor[] ends = ParcelFileDescriptor.createSocketPair();
                Message message = Message.obtain();
                message.getData().putParcelable(FRAMES, ends[0]);
                new Messenger(binder).send(message);
                ends[0].close();
                NativeHost.clock(ends[1].detachFd());
            } catch (java.io.IOException | RemoteException e) { Log.w("ThreeRT", "GPU clock", e); }
        }

        /** The driver ended it. Android starts it again. */
        @Override public void onServiceDisconnected(ComponentName name) {
            NativeHost.clock(-1);
            if (++lost == TRIES) stop();
        }
    }
}
