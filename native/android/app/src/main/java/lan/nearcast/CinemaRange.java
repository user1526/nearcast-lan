package lan.nearcast;

import java.io.Closeable;
import java.io.DataInputStream;
import java.io.IOException;
import java.net.Proxy;
import java.net.URI;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.Executor;
import java.util.concurrent.FutureTask;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import okhttp3.Call;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/** Seekable local-network file. Shared by two extractors. No room cookies, proxies or redirects. */
final class CinemaRange implements Closeable, CinemaReads.Input {
    private static final class UnusableRange extends IOException {}
    private static final Pattern RANGE = Pattern.compile("bytes (\\d{1,15})-(\\d{1,15})/(\\d{1,15})");
    private static final int BLOCK = 256 * 1024;
    private static final int BASE_BLOCKS = 24, MAX_TV_BLOCKS = 48, AUX_BLOCKS = 4;
    private static final int PLAYBACK_MS = 3400;
    private static final Executor DOWNLOADS = CinemaReads.readWorkers("Cinema HTTP", 4);
    // No queue or handoff wait. Speculation cannot occupy a slot needed for a real read.
    private static final Executor PREFETCH = CinemaReads.workers("Cinema prefetch", 1);
    final CinemaReads reads = new CinemaReads();
    private final HashMap<Long, Download> pending = new HashMap<>();
    private volatile CinemaReads.Turn playingTurn;
    private boolean prefetching;
    private static final class Download {
        final CinemaReads.Turn turn;
        final FutureTask<byte[]> task;

        Download(CinemaReads.Turn turn, FutureTask<byte[]> task) {
            this.turn = turn;
            this.task = task;
        }
    }
    private int cacheLimit = BASE_BLOCKS;
    private final LinkedHashMap<Long, byte[]> cache = new LinkedHashMap<Long, byte[]>(32, .75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<Long, byte[]> eldest) {
            return size() > cacheLimit;
        }
    };
    private final Request file;
    private final OkHttpClient http;
    private volatile boolean closed;
    private volatile long length = -1;
    private String validator;
    private String validatorName;
    private volatile boolean canRevalidate;

    // Called only for TV network sources, after probing and before the first seek.
    int prepareTv(long durationMs) {
        Runtime runtime = Runtime.getRuntime();
        long heap = runtime.maxMemory();
        configureTvCache(durationMs, heap, heap - (runtime.totalMemory() - runtime.freeMemory()));
        return audioReserveMs(length, durationMs);
    }

    // Grow on demand only when the heap can cover the playback lead, a partial
    // block at the edge, and four slots for unrelated reads. Aim for another
    // four blocks beyond the lead to absorb bitrate variation.
    synchronized void configureTvCache(long durationMs, long maxHeap, long availableHeap) {
        if (cacheLimit != BASE_BLOCKS || length <= 0 || durationMs <= 0 || maxHeap == Long.MAX_VALUE ||
            availableHeap <= 0 || availableHeap > maxHeap) return;
        long budget = Math.min(maxHeap / 10, availableHeap / 4);
        int limit = (int)Math.min(MAX_TV_BLOCKS, budget / BLOCK);
        double lead = Math.ceil((double)length * PLAYBACK_MS / durationMs / BLOCK);
        if (lead >= limit - AUX_BLOCKS) return;
        cacheLimit = Math.max(BASE_BLOCKS, Math.min(limit, (int)lead + 4 + AUX_BLOCKS));
    }

    // Keep the extra local audio reserve within 16 of the original 24 blocks.
    static int audioReserveMs(long length, long durationMs) {
        if (length <= 0 || durationMs <= 0) return 0;
        double spanMs = 16d * BLOCK * durationMs / length;
        return (int)(Math.max(0, Math.min(2600, spanMs - PLAYBACK_MS)) / 40) * 40;
    }

    static HttpUrl local(String text) {
        if (text == null || text.length() > 8192 || text.indexOf('\\') >= 0) throw new IllegalArgumentException();
        URI uri = URI.create(text);
        if (uri.getHost() == null || uri.getRawUserInfo() != null || uri.getRawFragment() != null)
            throw new IllegalArgumentException();
        String origin = RoomAddress.normalize(uri.getScheme() + "://" + uri.getRawAuthority());
        HttpUrl url = HttpUrl.get(text);
        if (!url.host().equals(uri.getHost()) || url.host().startsWith("169.254.") ||
            !url.resolve("/").toString().equals(origin + "/"))
            throw new IllegalArgumentException();
        return url;
    }

    CinemaRange(String url, String authorization) {
        this(url, authorization, new OkHttpClient.Builder());
    }

    CinemaRange(String url, String authorization, OkHttpClient.Builder builder) {
        Request.Builder request = new Request.Builder().url(local(url))
            .header("Accept-Encoding", "identity").header("Cache-Control", "no-store");
        if (authorization != null && !authorization.isEmpty()) request.header("Authorization", authorization);
        file = request.build();
        http = builder.proxy(Proxy.NO_PROXY).followRedirects(false).followSslRedirects(false)
            .retryOnConnectionFailure(false).connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(5, TimeUnit.SECONDS).callTimeout(8, TimeUnit.SECONDS).build();
    }

    long open() throws IOException {
        CinemaReads.Turn turn = reads.current();
        block(turn, 0);
        // Verify a non-sequential read too. An ordinary stream is not a movie source.
        block(turn, ((length - 1) / BLOCK) * BLOCK);
        return length;
    }

    int read(long position, byte[] output, int offset, int size) throws IOException {
        return reads.current().read(this, position, output, offset, size);
    }

    // A probe, a paused preview and a seek all have their own turn. Start observing
    // only once the player has accepted the presentation clock for that turn.
    void playing() { playingTurn = reads.current(); }

    CinemaReads.Input cursor() {
        // Each extractor moves independently. Small gaps between samples are normal
        // for interleaved audio/video. Re-reading an offset is not forward progress.
        return new CinemaReads.Input() {
            private long first, previousEnd = -1, hinted = -1;
            private int consecutive;

            @Override public int read(CinemaReads.Turn turn, long at, byte[] out, int offset, int size)
                    throws IOException {
                int count = CinemaRange.this.read(turn, at, out, offset, size);
                if (count > 0 && turn == playingTurn) observe(turn, at, count);
                return count;
            }

            private synchronized void observe(CinemaReads.Turn turn, long at, int count) {
                if (at + count == previousEnd) return;
                if (previousEnd < 0 || at < previousEnd || at - previousEnd > BLOCK / 4) {
                    first = at;
                    consecutive = 0;
                }
                previousEnd = at + count;
                if (++consecutive < 3 || previousEnd - first < BLOCK / 8) return;
                long next = ((previousEnd - 1) / BLOCK + 1) * BLOCK;
                if (next >= length || next == hinted) return;
                hinted = next;
                prefetch(turn, next);
            }
        };
    }

    @Override public int read(CinemaReads.Turn turn, long position, byte[] output, int offset, int size)
            throws IOException {
        turn.check();
        if (closed || position < 0 || offset < 0 || size < 0 || size > output.length - offset)
            throw new IOException();
        if (size == 0) return 0;
        if (position >= length) return -1;
        int count = (int)Math.min(size, length - position);
        for (int done = 0; done < count;) {
            int index = (int)(position % BLOCK);
            byte[] data = block(turn, position - index);
            int amount = Math.min(data.length - index, count - done);
            System.arraycopy(data, index, output, offset + done, amount);
            position += amount;
            done += amount;
        }
        turn.check();
        return count;
    }

    private synchronized void prefetch(CinemaReads.Turn turn, long start) {
        if (closed || turn.failed() || prefetching || cache.containsKey(start) || pending.containsKey(start))
            return;
        Download job = new Download(turn, new FutureTask<>(() -> {
            // One attempt using the same file identity, range and body checks. A miss
            // leaves a reader free to use its normal retry policy without failing the turn.
            try { return fetch(turn, start); }
            catch (IOException unavailable) { return null; }
        }));
        Runnable stop = () -> job.task.cancel(true);
        try {
            turn.track(stop);
            PREFETCH.execute(() -> {
                try { job.task.run(); }
                finally {
                    turn.done(stop);
                    synchronized (CinemaRange.this) {
                        pending.remove(start, job);
                        prefetching = false;
                    }
                }
            });
            pending.put(start, job);
            prefetching = true;
        } catch (IOException | RejectedExecutionException unavailable) {
            turn.done(stop);
        }
    }

    private byte[] block(CinemaReads.Turn turn, long start) throws IOException {
        while (true) {
            Download job;
            Executor submit = null;
            synchronized (this) {
                turn.check();
                if (closed) throw new IOException();
                byte[] data = cache.get(start);
                if (data != null) return data;
                job = pending.get(start);
                if (job == null || job.turn != turn) {
                    job = new Download(turn, new FutureTask<>(() -> download(turn, start)));
                    pending.put(start, job);
                    submit = DOWNLOADS;
                }
            }
            try {
                // Both tracks can join a speculative or demanded request from this turn.
                byte[] data = turn.await(submit, 17000, job.task);
                if (data != null) return data;
            } finally {
                synchronized (this) { pending.remove(start, job); }
            }
        }
    }

    private byte[] download(CinemaReads.Turn turn, long start) throws IOException {
        // A NAS can close an idle keep-alive during pre-roll or pause. Reopen
        // this idempotent read once, preserving If-Range and the exact byte span.
        // A changed file, rejected range or TLS error is definitive.
        try { return fetch(turn, start); }
        catch (UnusableRange | javax.net.ssl.SSLException definitive) { throw definitive; }
        catch (IOException transport) {
            turn.check();
            if (closed) throw transport;
            http.connectionPool().evictAll();
            return fetch(turn, start);
        }
    }

    private byte[] fetch(CinemaReads.Turn turn, long start) throws IOException {
        turn.check();
        if (closed) throw new IOException();
        long end = start + BLOCK - 1;
        if (length > 0) end = Math.min(end, length - 1);
        Request.Builder request = file.newBuilder().header("Range", "bytes=" + start + "-" + end);
        if (validator != null) request.header("If-Range", validator);
        Call call = http.newCall(request.build());
        Runnable stop = call::cancel;
        turn.track(stop);
        try (Response response = call.execute()) {
            turn.check();
            Matcher match = RANGE.matcher(response.header("Content-Range", ""));
            ResponseBody body = response.body();
            if (response.code() != 206 || body == null || !match.matches() ||
                !"identity".equalsIgnoreCase(response.header("Content-Encoding", "identity")))
                throw new UnusableRange();
            long total = Long.parseLong(match.group(3));
            long last = Math.min(total - 1, end);
            if (start != Long.parseLong(match.group(1)) || last != Long.parseLong(match.group(2)) ||
                start > last || (length != -1 && length != total)) throw new UnusableRange();
            synchronized (this) {
                turn.check();
                if (validatorName == null) {
                    // Pin identity even if the first response body disconnects partway through.
                    String tag = response.header("ETag", "");
                    validatorName = tag.startsWith("\"") ? "ETag" : "Last-Modified";
                    validator = response.header(validatorName);
                    canRevalidate = "ETag".equals(validatorName)
                        ? tag.length() >= 2 && tag.endsWith("\"")
                        : response.headers().getDate("Last-Modified") != null;
                } else if (validator != null && !validator.equals(response.header(validatorName))) {
                    throw new UnusableRange();
                }
            }
            int count = (int)(last - start + 1);
            if (body.contentLength() >= 0 && body.contentLength() != count) throw new UnusableRange();
            byte[] data = new byte[count];
            DataInputStream stream = new DataInputStream(body.byteStream());
            stream.readFully(data);
            if (stream.read() != -1 || closed) throw new UnusableRange();
            synchronized (this) {
                turn.check();
                if (closed) throw new IOException();
                if (length == -1) length = total;
                // Audio advances first. LRU alone promotes blocks just consumed by
                // video, evicting its next unread blocks. Prefer the block falling
                // behind the moving window, leaving four slots for other reads.
                // On a jump or a missing block the usual LRU bound still applies.
                if (cacheLimit > BASE_BLOCKS && cache.size() >= cacheLimit)
                    cache.remove(start - (cacheLimit - AUX_BLOCKS) * BLOCK);
                cache.put(start, data);
            }
            return data;
        } finally {
            turn.done(stop);
        }
    }

    boolean canRevalidate() { return canRevalidate; }

    // Called only between cancelling the old turn and starting the next one.
    // A retry must reach the NAS even when the entire file fits in memory.
    // Keep length and the original validator for the next If-Range check.
    synchronized void clearForRecovery() { cache.clear(); }

    @Override public void close() {
        closed = true;
        reads.cancel();
        synchronized (this) { cache.clear(); }
        http.connectionPool().evictAll();
    }
}
