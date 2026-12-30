package lan.nearcast;

import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRouting;
import android.media.AudioTimestamp;
import android.media.AudioTrack;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Process;
import android.os.SystemClock;
import java.util.Arrays;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

/** One AudioTrack per requested output. No blocking audio I/O on the UI thread. */
final class PcmEngine implements AutoCloseable {
    interface Events {
        void routes(int count, String message);
        void failed(String message);
    }

    private final AudioManager manager;
    private final Events events;
    private final HandlerThread thread = new HandlerThread("Nearcast output", Process.THREAD_PRIORITY_AUDIO);
    private final Handler worker;
    private final AtomicInteger pending = new AtomicInteger();
    private final PcmMixer mixer = new PcmMixer();
    private final PcmMixer.GainRamp ramp = new PcmMixer.GainRamp();
    private volatile float outputGain = 1f;
    private final MonitorTimeline monitor;
    private final PcmMixer.Output[] outputs;
    private final Sink[] sinks;
    private final int[] actual;
    private final Runnable[] waiting = new Runnable[PcmMixer.IDS.length];
    private final AudioRouting.OnRoutingChangedListener reroute = ignored -> routingChanged();
    private volatile boolean closed;
    // Local dumpsys counters. No sample data, device names or room identifiers.
    private volatile long accepted, rejected, lastAccepted, writtenFrames, signalBlocks, lastSignal;
    private boolean initialized, paused, verified;
    private volatile boolean parked;
    private final Runnable render = this::pump;
    private int maxDelay;
    private String lastRoute = "";
    private long inspectAt, unavailableSince;

    static AudioAttributes media() {
        AudioAttributes.Builder attributes = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MUSIC);
        if (Build.VERSION.SDK_INT >= 29) attributes.setAllowedCapturePolicy(AudioAttributes.ALLOW_CAPTURE_BY_NONE);
        return attributes.build();
    }

    PcmEngine(AudioManager manager, PlaybackSettings settings, Events events) {
        this(manager, settings, events, null);
    }

    // A sender uses its own clock and only the system media route. Do not inherit the
    // receiver page's channel, delay, gain or audio focus while another app is playing.
    static PcmEngine sender(AudioManager manager, MonitorTimeline monitor, Events events) {
        PlaybackSettings settings = new PlaybackSettings(true,
            new PcmMixer.Output[] { new PcmMixer.Output(0, PcmMixer.STEREO, 100, 0) },
            new int[] { 100, 100, 100, 100 });
        return new PcmEngine(manager, settings, events, monitor);
    }

    private PcmEngine(AudioManager manager, PlaybackSettings settings, Events events, MonitorTimeline monitor) {
        this.monitor = monitor;
        this.manager = manager;
        this.events = events;
        outputs = settings.outputs;
        sinks = new Sink[outputs.length];
        actual = new int[outputs.length];
        for (PcmMixer.Output output : outputs) maxDelay = Math.max(maxDelay, output.delay);
        for (int i = 0; i < settings.gains.length; i++) mixer.setGain(i, settings.gains[i]);
        thread.start();
        worker = new Handler(thread.getLooper());
    }

    void open(int bus, Runnable onActive) {
        worker.post(() -> {
            if (closed) return;
            waiting[bus] = onActive;
            mixer.setEnabled(bus, true);
            inspectAt = 0;
            if (parked) {
                // Allow another bus to join a locally paused session as paused.
                // Recheck actual routes before making *any* samples audible.
                confirmInputs();
                return;
            }
            if (initialized) return;
            initialized = true;
            try {
                Map<Integer, AudioDeviceInfo> devices = PlaybackSettings.devices(manager);
                int available = 0;
                for (int i = 0; i < sinks.length; i++) {
                    AudioDeviceInfo device = devices.get(outputs[i].device);
                    if (device == null && outputs[i].device != 0) continue;
                    try {
                        sinks[i] = new Sink(outputs[i], device);
                        available++;
                    } catch (RuntimeException unsupported) { /* Other requested outputs can still play. */ }
                }
                if (available == 0) {
                    events.failed("无法启动所选输出。请连接音箱或选择系统媒体输出。");
                    return;
                }
                pump();
            } catch (RuntimeException failure) { events.failed("系统无法初始化音频设备"); }
        });
    }

    void stopBus(int bus) {
        clearBus(bus, true);
    }

    void roomGain(float gain) {
        if (monitor == null && gain >= 0 && gain <= 1) outputGain = gain;
    }

    void monitorGain(float gain) {
        if (monitor != null && gain >= 0 && gain <= 1) outputGain = gain;
    }

    void flushBus(int bus) {
        clearBus(bus, false);
    }

    private void clearBus(int bus, boolean stop) {
        // FIFO with accept(): all PCM sent before this command is purged, all later packets survive.
        worker.post(() -> {
            if (closed || monitor != null) return;
            if (stop) {
                waiting[bus] = null;
                mixer.setEnabled(bus, false);
            } else mixer.flush(bus);
            for (int n = 0; n < sinks.length; n++) {
                if (sinks[n] == null) continue;
                try { sinks[n].discardBus(bus); }
                catch (RuntimeException disconnected) { drop(n); }
            }
        });
    }

    void accept(PlaybackInputs.Feed feed, long sequence, long at, String data) {
        // A 1450 ms film pre-roll is 37 packets, before any other room buses.
        // A movie resync may refill up to five seconds of pending per-output delay.
        int limit = feed.bus == PcmMixer.CINEMA ? 64 + maxDelay / PcmMixer.FRAME_MS : 64;
        if (closed || data.length() != PcmMixer.FRAME_BYTES / 3 * 4 || pending.get() >= limit) return;
        pending.incrementAndGet();
        worker.post(() -> {
            try {
                if (!closed && !paused) {
                    long now = SystemClock.elapsedRealtime();
                    if (feed.offer(mixer, sequence, at, data, System.currentTimeMillis(), maxDelay, now)) {
                        accepted++;
                        lastAccepted = now;
                    } else rejected++;
                }
            } finally { pending.decrementAndGet(); }
        });
    }

    String counters() {
        long last = lastAccepted;
        String input = monitor != null ? monitor.counters() : "accepted=" + accepted + " rejected=" + rejected +
            " ageMs=" + (last == 0 ? -1 : SystemClock.elapsedRealtime() - last);
        return input + " writtenFrames=" + writtenFrames + " signalBlocks=" + signalBlocks +
            " parked=" + parked + " signalAgeMs=" + age(lastSignal);
    }

    private static long age(long at) {
        return at == 0 ? -1 : Math.max(0, SystemClock.elapsedRealtime() - at);
    }

    String diagnostics() {
        long input = age(lastAccepted);
        long signal = age(lastSignal);
        if (input < 0) return "还没有收到可播放的音频。";
        if (input >= 8_000) return "已 " + input / 1000 + " 秒没有新音频，请检查局域网连接和发送端。";
        if (signal < 0 || signal >= 8_000)
            return "正在收包，最近没有检测到输出信号。请检查来源静音、本机限幅和声道。";
        return "正在收包，最近有音频信号送往系统。若听不到，请检查媒体音量和输出设备。";
    }

    private void routingChanged() {
        inspectAt = 0;
        for (Sink sink : sinks) if (sink != null) {
            sink.clock.reroute();
            sink.monitorOffset = 0;
            sink.pollAt = SystemClock.elapsedRealtime() + 250;
        }
    }

    /** A removed source may already be mixed into a few pending hardware blocks. */
    void discardMonitorOutput() {
        if (monitor == null || closed) return;
        worker.postAtFrontOfQueue(() -> {
            if (closed) return;
            for (int n = 0; n < sinks.length; n++) {
                if (sinks[n] == null) continue;
                try { sinks[n].flush(); }
                catch (RuntimeException disconnected) { drop(n); }
            }
        });
    }

    void pause(boolean pause) {
        worker.post(() -> {
            if (closed || paused == pause) return;
            paused = pause;
            if (pause) {
                mixer.discard();
                if (verified) park();
            } else if (parked) {
                parked = verified = false;
                unavailableSince = 0;
                for (int n = 0; n < sinks.length; n++) {
                    if (sinks[n] == null) continue;
                    try { sinks[n].track.play(); }
                    catch (RuntimeException disconnected) { drop(n); }
                }
                worker.post(render);
            }
            inspectAt = 0;
        });
    }

    // Don't keep the HAL and the 8 ms render loop busy playing zeros when the
    // user has paused, or when only a bounded playlist / cinema hold remains.
    private void park() {
        parked = true;
        worker.removeCallbacks(render);
        for (int n = 0; n < sinks.length; n++) {
            if (sinks[n] == null) continue;
            try {
                sinks[n].audible(false);
                sinks[n].flush();
            } catch (RuntimeException disconnected) { drop(n); }
        }
        // A bus may have opened just before pause, between two route checks.
        confirmInputs();
    }

    private void confirmInputs() {
        for (int i = 0; i < waiting.length; i++) {
            Runnable active = waiting[i];
            if (active != null) {
                waiting[i] = null;
                active.run();
            }
        }
    }

    private void inspect(long now) {
        int confirmed = 0;
        StringBuilder names = new StringBuilder();
        AudioDeviceInfo[] devices = new AudioDeviceInfo[sinks.length];
        for (int n = 0; n < sinks.length; n++) {
            if (sinks[n] == null) continue;
            try { devices[n] = sinks[n].track.getRoutedDevice(); }
            catch (RuntimeException unavailable) { drop(n); continue; }
            actual[n] = devices[n] == null ? -1 : devices[n].getId();
        }
        for (int n = 0; n < sinks.length; n++) {
            if (sinks[n] == null) continue;
            boolean usable = PcmMixer.usable(outputs, actual, n);
            try { sinks[n].audible(usable && !paused); }
            catch (RuntimeException unavailable) { drop(n); continue; }
            if (!usable) continue;
            if (confirmed++ > 0) names.append("、");
            names.append(devices[n] == null ? "系统媒体输出" : PlaybackSettings.label(devices[n]));
        }
        boolean unspecified = confirmed == 1 && outputs.length == 1 && outputs[0].device == 0 && devices[0] == null;
        String status = unspecified ? "系统媒体输出 · 待试音" : confirmed == 0 ? "正在核对系统音频路由" :
            "当前输出 " + confirmed + "/" + outputs.length + " · " + names;
        if (confirmed > 0 && confirmed < outputs.length)
            status += "。系统未提供全部独立路由，未匹配的输出已静音。";
        if (!status.equals(lastRoute)) events.routes(unspecified ? 0 : confirmed, lastRoute = status);
        verified = confirmed > 0;
        if (verified) {
            unavailableSince = 0;
            confirmInputs();
        } else if (unavailableSince == 0) unavailableSince = now;
        else if (now - unavailableSince > 1000) {
            events.failed("系统未将声音路由到所选设备，已静音。请检查蓝牙连接或选择系统媒体输出。");
            return;
        }
        inspectAt = now + (confirmed == 0 ? 30 : 450);
    }

    private void drop(int n) {
        Sink failed = sinks[n];
        sinks[n] = null;
        actual[n] = -1;
        inspectAt = 0;
        if (failed != null) failed.release();
    }

    private void pump() {
        if (closed || parked) return;
        try {
            long now = SystemClock.elapsedRealtime();
            if (now >= inspectAt) inspect(now);
            if (paused && verified) { park(); return; }
            long wall = monitor == null ? System.currentTimeMillis() : now;
            if (monitor == null) mixer.prune(wall, maxDelay);
            float gain = ramp.at(now, outputGain);
            for (int n = 0; n < sinks.length; n++) {
                if (sinks[n] == null) continue;
                try {
                    sinks[n].volume(gain);
                    sinks[n].write(wall, now);
                }
                catch (RuntimeException disconnected) { drop(n); }
            }
            worker.postDelayed(render, 8);
        } catch (RuntimeException error) { events.failed("播放设备已中断，请检查输出设置"); }
    }

    @Override public void close() {
        closed = true;
        worker.post(() -> {
            for (Sink sink : sinks) if (sink != null) sink.release();
            thread.quitSafely();
        });
    }

    private final class Sink {
        private final AudioTrack track;
        private final PcmMixer.Output output;
        private final short[] block = new short[PcmMixer.BLOCK_SAMPLES];
        private final AudioTimestamp timestamp = new AudioTimestamp();
        private final PcmClock clock = new PcmClock();
        private final int ordinaryAhead;
        private final long[] lastContribution = new long[PcmMixer.IDS.length];
        private boolean audible;
        private float applied = -1f;
        private int offset, sources;
        private long written, pollAt, headHigh, previousHead, monitorCursor, monitorOffset, refillUntil;

        Sink(PcmMixer.Output output, AudioDeviceInfo device) {
            this.output = output;
            ordinaryAhead = monitor == null ? PcmMixer.renderAhead(PcmMixer.leadMs(outputs), output) :
                Math.min(PcmMixer.MAX_PRESENTATION_MS, MonitorTimeline.MINIMUM - 100);
            int channel = AudioFormat.CHANNEL_OUT_STEREO;
            int format = AudioFormat.ENCODING_PCM_16BIT;
            int min = AudioTrack.getMinBufferSize(PcmMixer.RATE, channel, format);
            if (min <= 0) throw new IllegalStateException("需要 48 kHz 立体声");
            track = new AudioTrack.Builder().setAudioAttributes(media())
                .setAudioFormat(new AudioFormat.Builder().setSampleRate(PcmMixer.RATE)
                    .setEncoding(format).setChannelMask(channel).build())
                .setBufferSizeInBytes(Math.max(min, 2 * PcmMixer.FRAME_BYTES))
                .setTransferMode(AudioTrack.MODE_STREAM).build();
            try {
                if (track.getState() != AudioTrack.STATE_INITIALIZED ||
                    (device != null && !track.setPreferredDevice(device)))
                    throw new IllegalStateException("无法选择输出");
                volume(0f);
                if (Build.VERSION.SDK_INT >= 31)
                    track.setStartThresholdInFrames(Math.min(track.getBufferSizeInFrames(), PcmMixer.RATE / 25));
                track.addOnRoutingChangedListener(reroute, worker);
                track.play();
                pollAt = SystemClock.elapsedRealtime() + 250;
            } catch (RuntimeException failure) {
                release();
                throw failure;
            }
        }

        void audible(boolean next) {
            audible = next;
            if (!next) volume(0f);
        }

        void volume(float gain) {
            // Only this track changes. Never mirror Android's existing STREAM_MUSIC attenuation.
            float next = audible && !paused ? gain : 0f;
            if (next == applied) return;
            if (track.setVolume(next) != AudioTrack.SUCCESS)
                throw new IllegalStateException("无法应用本机音量");
            applied = next;
        }

        private long playedFrames() {
            long low = track.getPlaybackHeadPosition() & 0xffffffffL;
            if (previousHead - low > 0x80000000L) headHigh += 1L << 32;
            previousHead = low;
            return headHigh + low;
        }

        private void renderBlock() {
            sources = 0;
            if (!audible || paused) Arrays.fill(block, (short)0);
            else if (monitor != null) monitor.render(monitorCursor, output, block);
            else sources = mixer.renderFrames(clock.cursor, clock.span, output, block);
        }

        void write(long wall, long now) {
            if (now < refillUntil && mixer.awaitingCinema(wall, output)) return;
            refillUntil = 0;
            int maxAhead = mixer.presentationLimit(ordinaryAhead);
            long submitted = written / PcmMixer.CHANNELS, played = playedFrames();
            if (monitor != null) {
                // Sender-side monitoring has its own monotonic timeline and manual seeks.
                long backlog = Math.max(0, submitted - played) / PcmMixer.FRAMES_MS;
                if (now >= pollAt && track.getTimestamp(timestamp)) {
                    long ahead = (timestamp.nanoTime - System.nanoTime()) / 1_000_000L +
                        (submitted - timestamp.framePosition) / PcmMixer.FRAMES_MS;
                    if (ahead >= -20 && ahead <= PcmMixer.MAX_PRESENTATION_MS) monitorOffset = ahead - backlog;
                    pollAt = now + 10_000;
                } else if (now >= pollAt) pollAt = now + 1000;
                long estimate = wall + Math.max(0, Math.min(maxAhead, backlog + monitorOffset));
                monitorCursor = PcmMixer.blockCursor(monitorCursor, offset, estimate);
            } else if (now >= pollAt) {
                if (track.getTimestamp(timestamp)) {
                    // Pair the two local clocks after the HAL call, not before pumping other sinks.
                    long nanos = System.nanoTime();
                    wall = System.currentTimeMillis();
                    pollAt = now + clock.observe(now, wall, nanos, timestamp.nanoTime,
                        timestamp.framePosition, submitted, played);
                } else pollAt = now + 1000;
            }
            for (int n = 0; n < 14; n++) {
                if (offset == 0) {
                    // A partial write keeps both the original samples and their exact span.
                    if (monitor == null)
                        clock.begin(now, wall, written / PcmMixer.CHANNELS, played, maxAhead, sources == 0);
                    boolean full = monitor == null ? clock.cursor > (wall + maxAhead) * PcmMixer.FRAMES_MS :
                        monitorCursor > wall + maxAhead;
                    if (full && written >= 2L * track.getBufferSizeInFrames()) break;
                    renderBlock();
                }
                int count = track.write(block, offset, block.length - offset, AudioTrack.WRITE_NON_BLOCKING);
                if (count < 0) throw new IllegalStateException("音频输出已中断");
                if (count == 0) break;
                offset += count;
                written += count;
                for (int mask = sources; mask != 0; mask &= mask - 1)
                    lastContribution[Integer.numberOfTrailingZeros(mask)] = written / PcmMixer.CHANNELS;
                if (offset < block.length) break;
                writtenFrames += block.length / PcmMixer.CHANNELS;
                if (audible && applied > 0f) {
                    for (short sample : block) {
                        if (sample != 0) { signalBlocks++; lastSignal = now; break; }
                    }
                }
                offset = 0;
                if (monitor == null) clock.advance();
                else monitorCursor += PcmMixer.BLOCK_MS;
            }
        }

        void discardBus(int bus) {
            if (lastContribution[bus] == 0 || lastContribution[bus] <= playedFrames()) {
                // A short nonblocking write can leave a partially consumed block outside AudioTrack.
                if (offset != 0 && (sources & (1 << bus)) != 0) renderBlock();
                return;
            }
            // AudioTrack contains one interleaved mix. Replace only its unplayed tail, re-rendering
            // the surviving buses at their prior presentation times with the same route calibration.
            track.pause();
            if (bus == PcmMixer.CINEMA && mixer.cinemaOnly()) {
                // A calibration/role change queues replacement PCM immediately after flush.
                // Purge now, but give that batch two blocks to arrive before queuing silence.
                resetTrack(0, true);
                refillUntil = SystemClock.elapsedRealtime() + 2 * PcmMixer.BLOCK_MS;
                return;
            }
            long pending = Math.max(0, written / PcmMixer.CHANNELS - playedFrames());
            long resumeAt = clock.cursor + offset / PcmMixer.CHANNELS * clock.span / PcmMixer.BLOCK_FRAMES - pending;
            resetTrack(resumeAt, true);
            write(System.currentTimeMillis(), SystemClock.elapsedRealtime());
        }

        void flush() {
            track.pause();
            resetTrack(0, false);
        }

        private void resetTrack(long resumeAt, boolean keepCalibration) {
            track.flush();
            Arrays.fill(lastContribution, 0);
            sources = offset = 0;
            written = headHigh = previousHead = refillUntil = 0;
            monitorCursor = monitorOffset = 0;
            clock.reset(resumeAt, keepCalibration);
            pollAt = SystemClock.elapsedRealtime() + 250;
            if (!parked) track.play();
        }

        void release() {
            try { track.removeOnRoutingChangedListener(reroute); } catch (RuntimeException ignored) {}
            try { track.pause(); track.flush(); } catch (RuntimeException ignored) {}
            track.release();
        }
    }
}
