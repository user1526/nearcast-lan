package lan.nearcast;

import android.content.ContentResolver;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.media.MediaDataSource;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.net.Uri;
import android.os.CancellationSignal;
import android.provider.OpenableColumns;
import android.system.ErrnoException;
import android.system.Os;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Locale;

/** An explicitly picked seekable file, never an arbitrary string supplied by a room message. */
final class CinemaSource {
    private final CancellationSignal signal = new CancellationSignal();
    private final ContentResolver resolver;
    private final Uri document;
    private final CinemaRange network;
    final CinemaReads reads;
    private AssetFileDescriptor descriptor;
    private CinemaReads.File file;
    private long length;
    final ArrayList<Integer> audioTracks = new ArrayList<>();
    final ArrayList<String> choices = new ArrayList<>();
    String title;
    int videoTrack = -1, width, height;
    long durationMs;

    CinemaSource(ContentResolver resolver, Uri document, String url, String authorization, String title) {
        this.resolver = resolver;
        this.document = document;
        this.title = title;
        network = document == null ? new CinemaRange(url, authorization) : null;
        reads = network == null ? new CinemaReads() : network.reads;
    }

    private String displayName(String fallback) {
        if (title == null && document != null) {
            try (Cursor c = resolver.query(document, new String[]{OpenableColumns.DISPLAY_NAME},
                     null, null, null, signal)) {
                if (c != null && c.moveToFirst()) title = c.getString(0);
            } catch (RuntimeException ignored) { /* Optional presentation metadata. */ }
        }
        return CinemaDirectory.title(title, fallback);
    }

    private MediaDataSource reader(CinemaReads.Turn turn) {
        CinemaReads.Input input = network == null ? file : network.cursor();
        return new MediaDataSource() {
            @Override public long getSize() { return length; }
            @Override public int readAt(long position, byte[] output, int offset, int count) throws IOException {
                return turn.read(input, position, output, offset, count);
            }
            @Override public void close() { /* The movie owns the shared descriptor or range cache. */ }
        };
    }

    void playing() {
        if (network != null) network.playing();
    }

    boolean canRefresh() {
        return !reads.current().failed() && (network == null || network.canRevalidate());
    }

    void refreshForRecovery() {
        if (network != null) network.clearForRecovery();
    }

    int audioReserveMs() {
        return network == null ? 2600 : network.prepareTv(durationMs);
    }

    void open() throws IOException {
        open("所选视频");
    }

    void open(String documentFallback) throws IOException {
        CinemaReads.Turn probe = reads.current();
        probe.check();
        if (network != null) {
            title = displayName("局域网视频");
            length = network.open();
        } else {
            probe.run(CinemaReads.PROVIDERS, 15000, () -> {
                openFile(probe, documentFallback);
                return null;
            });
        }
        probe.check();
    }

    private void openFile(CinemaReads.Turn probe, String fallback) throws IOException {
        String name = displayName(fallback);
        probe.check();
        AssetFileDescriptor asset = resolver.openAssetFileDescriptor(document, "r", signal);
        if (asset == null) throw new IOException();
        boolean retained = false;
        try {
            probe.check();
            CinemaReads.File slice = new CinemaReads.File(asset.getStartOffset(), asset.getLength(), (buffer, at) -> {
                try { return Os.pread(asset.getFileDescriptor(), buffer, 0, buffer.length, at); }
                catch (ErrnoException pipe) { throw new IOException(pipe); }
            });
            synchronized (this) {
                probe.check();
                descriptor = asset;
                retained = true;
                file = slice;
                length = slice.length;
                title = name;
            }
        } finally {
            if (!retained) asset.close();
        }
    }

    void attach(MediaExtractor media, CinemaReads.Turn turn) throws IOException {
        // A failed native DataSource can latch EOF. Each real seek binds an entirely new extractor
        // to the immutable turn, including provider files whose native FD reads cannot be cancelled.
        turn.check();
        media.setDataSource(reader(turn));
        turn.check();
        if (turn.failed()) throw new IOException();
    }

    void inspect(MediaExtractor media) throws IOException {
        if (media.getDrmInitData() != null || media.getTrackCount() > 128) throw new IOException();
        for (int i = 0; i < media.getTrackCount(); i++) {
            MediaFormat f = media.getTrackFormat(i);
            String mime = f.getString(MediaFormat.KEY_MIME);
            if (f.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE) &&
                f.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE) > 32 * 1024 * 1024) continue;
            if (videoTrack < 0 && (MediaFormat.MIMETYPE_VIDEO_AVC.equals(mime) ||
                MediaFormat.MIMETYPE_VIDEO_HEVC.equals(mime)) && f.containsKey(MediaFormat.KEY_DURATION)) {
                width = f.getInteger(MediaFormat.KEY_WIDTH);
                height = f.getInteger(MediaFormat.KEY_HEIGHT);
                int rotation = f.containsKey(MediaFormat.KEY_ROTATION) ? f.getInteger(MediaFormat.KEY_ROTATION) : 0;
                if (rotation == 90 || rotation == 270) {
                    int w = width; width = height; height = w;
                }
                long us = f.getLong(MediaFormat.KEY_DURATION);
                if (width <= 0 || height <= 0 || width > 8192 || height > 8192 ||
                    us <= 0 || us > 86_400_000_000L) continue;
                durationMs = (us + 999) / 1000;
                videoTrack = i;
            } else if (MediaFormat.MIMETYPE_AUDIO_AAC.equals(mime)) {
                int channels = f.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                if (channels != 1 && channels != 2) continue;
                String language = f.getString(MediaFormat.KEY_LANGUAGE);
                String label = "音轨 " + (audioTracks.size() + 1) + (channels == 1 ? " · 单声道" : " · 双声道");
                if (language != null && language.matches("[A-Za-z-]{2,15}") && !"und".equals(language))
                    label += " · " + Locale.forLanguageTag(language).getDisplayLanguage(Locale.SIMPLIFIED_CHINESE);
                choices.add(label);
                audioTracks.add(i);
            }
        }
        if (videoTrack < 0 || audioTracks.isEmpty() || reads.current().failed()) throw new IOException();
    }

    void close() {
        if (network == null) reads.cancel();
        else network.close();
    }

    // Run provider cancellation and descriptor disposal on the exiting player worker, never on UI.
    // The probe may still return later. Its handoff lock and turn check keep ownership unambiguous.
    void releaseFile() {
        if (network != null) return;
        reads.cancel();
        AssetFileDescriptor asset;
        synchronized (this) {
            asset = descriptor;
            descriptor = null;
        }
        try { signal.cancel(); }
        finally {
            if (asset != null) {
                try { asset.close(); } catch (IOException ignored) {}
            }
        }
    }
}
