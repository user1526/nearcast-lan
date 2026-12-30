package lan.nearcast;

import android.graphics.Rect;
import android.graphics.Region;
import android.graphics.SurfaceTexture;
import android.os.Build;
import android.view.Gravity;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.widget.FrameLayout;
import org.json.JSONObject;

/** A non-interactive overlay. Focus, buttons, D-pad and touch remain with the signed room page. */
final class CinemaScreen implements TextureView.SurfaceTextureListener, SurfaceHolder.Callback {
    interface Listener { void screen(Surface surface); }

    // Keep the default SurfaceView Z order. Its window cutout follows the View clip, but
    // SurfaceView normally reports its entire rectangle as transparent to the compositor.
    private static final class TvPicture extends SurfaceView {
        TvPicture(RoomActivity owner) {
            super(owner);
            if (Build.VERSION.SDK_INT >= 34)
                setSurfaceLifecycle(SURFACE_LIFECYCLE_FOLLOWS_ATTACHMENT);
        }

        @Override public boolean gatherTransparentRegion(Region region) {
            Rect clip = getClipBounds();
            if (region == null || clip == null) return super.gatherTransparentRegion(region);
            Region hole = new Region();
            boolean opaque = super.gatherTransparentRegion(hole);
            if (!hole.isEmpty() && !clip.isEmpty()) {
                int[] origin = new int[2];
                getLocationInWindow(origin);
                clip.offset(origin[0], origin[1]);
                hole.op(clip, Region.Op.INTERSECT);
                region.op(hole, Region.Op.UNION);
            }
            return opaque;
        }
    }

    private final WebView web;
    private final View picture;
    private final Listener listener;
    private final double aspect;
    private final Runnable reposition = this::place;
    private final View.OnLayoutChangeListener resize = (v, l, t, r, b, ol, ot, or, ob) -> v.post(reposition);
    private double x, y, width, height, clipBottom = 1;
    private Surface surface;
    private long updates, lastUpdateNs, maxGapNs, longGaps;
    private boolean countGap, inViewport;

    CinemaScreen(RoomActivity owner, WebView web, CinemaSource source, Listener listener) {
        this.web = web;
        this.listener = listener;
        aspect = source.width / (double)source.height;
        if (owner.isTelevision()) {
            TvPicture tv = new TvPicture(owner);
            tv.getHolder().addCallback(this);
            picture = tv;
        } else {
            TextureView phone = new TextureView(owner);
            phone.setSurfaceTextureListener(this);
            picture = phone;
        }
        picture.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        picture.setFocusable(false);
        picture.setClickable(false);
        web.addOnLayoutChangeListener(resize);
        owner.attachCinema(picture);
        hide();
    }

    void bounds(JSONObject packet) {
        x = packet.optDouble("x", 0);
        y = packet.optDouble("y", 0);
        width = packet.optDouble("width", 0);
        height = packet.optDouble("height", 0);
        clipBottom = Math.max(0, Math.min(1, packet.optDouble("clipBottom", 1)));
        place();
    }

    private void place() {
        if (!(picture.getParent() instanceof FrameLayout)) return;
        int w = web.getWidth(), h = web.getHeight();
        if (w == 0 || h == 0 || !(x > -4 && x < 1 && y > -4 && y < 1 && width > 0 &&
            height > 0 && width <= 4 && height <= 4 && x + width > 0 && y + height > 0)) {
            hide();
            return;
        }
        int dw = Math.max(1, (int)Math.round(Math.min(width * w, height * h * aspect)));
        int dh = Math.max(1, (int)Math.round(Math.min(height * h, width * w / aspect)));
        int left = (int)Math.round((x + width / 2) * w - dw / 2.0);
        int top = (int)Math.round((y + height / 2) * h - dh / 2.0);
        int bottom = (int)Math.floor(h * clipBottom);
        Rect clip = new Rect(Math.max(0, -left), Math.max(0, -top), Math.min(dw, w - left), Math.min(dh, bottom - top));
        if (clip.isEmpty()) {
            hide();
            return;
        }
        int[] parent = new int[2], origin = new int[2];
        ((View)picture.getParent()).getLocationInWindow(parent);
        web.getLocationInWindow(origin);
        position(origin[0] - parent[0] + left, origin[1] - parent[1] + top, dw, dh);
        if (clip.width() == dw && clip.height() == dh) clip = null;
        clipTo(clip);
        if (picture instanceof TextureView) picture.setAlpha(1);
        inViewport = true;
    }

    private void position(int left, int top, int w, int h) {
        FrameLayout.LayoutParams old = (FrameLayout.LayoutParams)picture.getLayoutParams();
        if (old.width == w && old.height == h && old.leftMargin == left && old.topMargin == top &&
            old.gravity == (Gravity.TOP | Gravity.LEFT)) return;
        FrameLayout.LayoutParams bounds = new FrameLayout.LayoutParams(w, h, Gravity.TOP | Gravity.LEFT);
        bounds.leftMargin = left;
        bounds.topMargin = top;
        picture.setLayoutParams(bounds);
    }

    private void clipTo(Rect clip) {
        if (java.util.Objects.equals(clip, picture.getClipBounds())) return;
        picture.setClipBounds(clip);
        // The guide can change its height without moving the movie. Refresh the transparent region too.
        if (picture instanceof SurfaceView) picture.requestLayout();
    }

    private void hide() {
        inViewport = false;
        if (picture instanceof SurfaceView) {
            // A non-visible SurfaceView loses its Surface before API 34. Keep the decoder
            // attached across scrolls, page changes and dialogs without exposing a pixel.
            ViewGroup.LayoutParams size = picture.getLayoutParams();
            position(-size.width, -size.height, size.width, size.height);
            clipTo(new Rect());
        } else {
            // The TextureView needs an initial draw before the JS placeholder is measured.
            picture.setAlpha(surface == null ? .01f : 0);
        }
    }

    boolean showingVideo() {
        return inViewport && surface != null && surface.isValid() && picture.isShown() &&
            picture.getWindowVisibility() == View.VISIBLE && web.isShown();
    }

    @Override public void surfaceCreated(SurfaceHolder holder) {
        surface = holder.getSurface();
        listener.screen(surface);
    }

    // A resize uses the same decoder and must preserve a paused preview.
    @Override public void surfaceChanged(SurfaceHolder holder, int format, int w, int h) {}
    @Override public void surfaceDestroyed(SurfaceHolder holder) { detach(); }

    @Override public void onSurfaceTextureAvailable(SurfaceTexture texture, int w, int h) {
        surface = new Surface(texture);
        listener.screen(surface);
        place();
    }

    @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture texture) {
        detach();
        return true;
    }

    private void detach() {
        Surface old = surface;
        if (old == null) return;
        surface = null;
        countGap = false;
        listener.screen(null);
        // SurfaceHolder owns the TV Surface. Only the TextureView wrapper belongs to us.
        if (picture instanceof TextureView) old.release();
    }

    @Override public void onSurfaceTextureSizeChanged(SurfaceTexture t, int w, int h) {}
    @Override public void onSurfaceTextureUpdated(SurfaceTexture t) {
        long now = System.nanoTime();
        if (countGap) {
            long gap = now - lastUpdateNs;
            maxGapNs = Math.max(maxGapNs, gap);
            if (gap >= 1_000_000_000L) longGaps++;
        }
        countGap = picture.getKeepScreenOn();
        updates++;
        lastUpdateNs = now;
    }

    void playing(boolean enabled) {
        // Do not attribute the initial pre-roll or a deliberate pause to a display stall.
        countGap = false;
        picture.setKeepScreenOn(enabled);
    }

    // Measure actual texture updates separately from decode and submission. No frame data
    // or media identifiers ever leave the view.
    String counters() {
        long age = updates == 0 ? -1 : (System.nanoTime() - lastUpdateNs) / 1_000_000L;
        return "updates=" + updates + " ageMs=" + age + " maxGapMs=" + maxGapNs / 1_000_000L +
            " longGaps=" + longGaps;
    }

    void close() {
        web.removeOnLayoutChangeListener(resize);
        web.removeCallbacks(reposition);
        picture.setKeepScreenOn(false);
        if (picture.getParent() instanceof ViewGroup) ((ViewGroup)picture.getParent()).removeView(picture);
        if (picture instanceof SurfaceView) ((SurfaceView)picture).getHolder().removeCallback(this);
        else ((TextureView)picture).setSurfaceTextureListener(null);
        detach();
    }
}
