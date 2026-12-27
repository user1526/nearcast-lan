package lan.nearcast;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.os.Build;
import android.os.Handler;
import android.os.SystemClock;
import android.util.DisplayMetrics;
import android.view.WindowManager;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;

/** All image operations run serially on the caller's media handler. No uncropped frame is uploaded. */
final class ScreenSource implements AutoCloseable {
    private final Handler handler;
    private final RoomLink room;
    private final int density;
    private final int[] crop;
    private final ByteArrayOutputStream compressed = new ByteArrayOutputStream(192 * 1024);
    private VirtualDisplay display;
    private ImageReader reader;
    private Bitmap raw, output;
    private ByteBuffer tight;
    private long lastTime;
    private byte[] previous;
    private boolean visible = true;
    private boolean closed;
    private boolean pending;
    private final Runnable fetchLatest = () -> {
        pending = false;
        if (!closed && reader != null) frame(reader);
    };
    private void clearPending() {
        handler.removeCallbacks(fetchLatest);
        pending = false;
    }
    private final Runnable heartbeat = this::keepAlive;

    @SuppressWarnings("deprecation")
    static Rect bounds(Context context) {
        WindowManager wm = context.getSystemService(WindowManager.class);
        if (Build.VERSION.SDK_INT >= 30) return wm.getMaximumWindowMetrics().getBounds();
        DisplayMetrics metrics = new DisplayMetrics();
        wm.getDefaultDisplay().getRealMetrics(metrics);
        return new Rect(0, 0, metrics.widthPixels, metrics.heightPixels);
    }

    ScreenSource(Context context, MediaProjection projection, Handler handler, RoomLink room, int[] crop) {
        this.handler = handler;
        this.room = room;
        this.density = context.getResources().getDisplayMetrics().densityDpi;
        this.crop = crop.clone();
        Rect bounds = bounds(context);
        try {
            resize(bounds.width(), bounds.height());
            // Android 14 grants one VirtualDisplay per permission token. Resizes reuse it.
            display = projection.createVirtualDisplay("Nearcast", reader.getWidth(), reader.getHeight(), density,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, reader.getSurface(),
                new VirtualDisplay.Callback() {
                    @Override public void onStopped() { if (!closed) room.stop("录屏已由系统停止"); }
                }, handler);
            if (display == null) throw new IllegalStateException("系统未创建共享画面");
            handler.postDelayed(heartbeat, 1200);
        } catch (RuntimeException error) {
            close();
            throw error;
        }
    }

    void resize(int width, int height) {
        if (closed || width < 1 || height < 1) return;
        double ratio = Math.min(1d, Math.min(1280d / Math.max(width,height), 720d / Math.min(width,height)));
        int w = Math.max(1, (int) Math.floor(width * ratio));
        int h = Math.max(1, (int) Math.floor(height * ratio));
        if (reader != null && reader.getWidth() == w && reader.getHeight() == h) return;
        clearPending();
        previous = null;
        ImageReader old = reader;
        reader = ImageReader.newInstance(w,h,PixelFormat.RGBA_8888,3);
        reader.setOnImageAvailableListener(this::frame,handler);
        try {
            if (display != null) {
                display.setSurface(null);
                display.resize(w,h,density);
                display.setSurface(reader.getSurface());
            }
        } finally {
            if (old != null) old.close();
        }
        freeBitmaps();
        raw = Bitmap.createBitmap(w,h,Bitmap.Config.ARGB_8888);
        tight = ByteBuffer.allocateDirect(w*h*4);
        Rect target = crop(w,h);
        output = Bitmap.createBitmap(target.width(),target.height(),Bitmap.Config.ARGB_8888);
        lastTime = 0;
    }

    private Rect crop(int w,int h) {
        return new Rect(w*crop[0]/100, h*crop[1]/100, w-w*crop[2]/100, h-h*crop[3]/100);
    }

    void visibility(boolean show) {
        if (visible == show || closed) return;
        clearPending();
        visible = show;
        previous = null;
        if (!visible) hideFrame();
        else lastTime = 0;
    }

    private void hideFrame() {
        output.eraseColor(Color.rgb(18,43,36));
        encode();
    }

    private void keepAlive() {
        if (closed) return;
        // Compositors may emit no new buffers while a document is stationary.
        if (!pending && room.canSendFrame() && SystemClock.elapsedRealtime() - lastTime >= 1000) {
            if (previous != null) room.image(previous);
            else hideFrame();
        }
        handler.postDelayed(heartbeat,1200);
    }

    private void frame(ImageReader input) {
        if (closed || reader != input) return;
        // Wait before acquiring, rather than dropping the last transition to a
        // static page. The system owns the bounded ImageReader queue until then.
        if (visible) {
            long wait = 200L - (SystemClock.elapsedRealtime() - lastTime);
            if (wait > 0 || !room.canSendFrame()) {
                if (!pending) {
                    pending = true;
                    handler.postDelayed(fetchLatest,Math.max(wait,28));
                }
                return;
            }
        }
        clearPending();
        try (Image image = input.acquireLatestImage()) {
            if (image == null || !visible) return;
            Image.Plane plane = image.getPlanes()[0];
            if (plane.getPixelStride() != 4 || image.getWidth() != raw.getWidth() ||
                    image.getHeight() != raw.getHeight()) throw new IllegalStateException("画面格式不兼容");
            ByteBuffer data = plane.getBuffer();
            int stride = plane.getRowStride();
            int row = image.getWidth()*4;
            tight.clear();
            for (int y = 0; y < image.getHeight(); y++) {
                data.limit(data.capacity());
                data.position(stride*y);
                data.limit(stride*y + row);
                tight.put(data);
            }
            tight.flip();
            raw.copyPixelsFromBuffer(tight);
            Canvas canvas = new Canvas(output);
            canvas.drawColor(Color.BLACK);
            canvas.drawBitmap(raw,crop(raw.getWidth(),raw.getHeight()),
                    new Rect(0,0,output.getWidth(),output.getHeight()),null);
            encode();
        } catch (RuntimeException failure) {
            if (!closed) room.stop("无法处理共享画面，已停止录屏");
        }
    }

    private void encode() {
        lastTime = SystemClock.elapsedRealtime();
        for (int quality : new int[]{77,60,40,25}) {
            compressed.reset();
            if (output.compress(Bitmap.CompressFormat.JPEG, quality, compressed) && compressed.size() <= 512*1024) {
                previous = compressed.toByteArray();
                room.image(previous);
                return;
            }
        }
        previous = null;
    }

    private void freeBitmaps() {
        if (raw != null) raw.recycle();
        if (output != null) output.recycle();
        raw = output = null;
        tight = null;
    }

    @Override public void close() {
        if (closed) return;
        closed = true;
        clearPending();
        handler.removeCallbacks(heartbeat);
        if (display != null) display.release();
        if (reader != null) reader.close();
        freeBitmaps();
        previous = null;
    }
}
