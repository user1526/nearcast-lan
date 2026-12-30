package lan.nearcast;

import android.annotation.SuppressLint;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.projection.MediaProjection;
import android.os.Process;
import java.util.concurrent.atomic.AtomicBoolean;
import java.nio.ByteBuffer;

/** Projection playback capture only. A denied or unsupported app must never fall back to the mic. */
final class PlaybackSource implements AutoCloseable {
    private final LiveTrack track;
    private final RoomLink room;
    private final AudioRecord record;
    private final AtomicBoolean closed = new AtomicBoolean();
    private final Thread reader;
    private final CaptureSignal signal = new CaptureSignal();
    private final Runnable changed;

    @SuppressLint("MissingPermission") // MainActivity obtains RECORD_AUDIO before requesting projection.
    PlaybackSource(LiveTrack track, MediaProjection projection, RoomLink room, Runnable changed) {
        if (track.uid == Process.myUid()) throw new IllegalArgumentException("禁止采集邻享自己的声音");
        this.track = track;
        this.room = room;
        this.changed = changed;
        AudioPlaybackCaptureConfiguration.Builder filter =
            new AudioPlaybackCaptureConfiguration.Builder(projection)
                .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                .addMatchingUsage(AudioAttributes.USAGE_GAME)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN);
        if (track.uid >= 0) filter.addMatchingUid(track.uid);
        else filter.excludeUid(Process.myUid());
        int stereo = AudioFormat.CHANNEL_IN_STEREO;
        int pcm = AudioFormat.ENCODING_PCM_16BIT;
        int minimum = AudioRecord.getMinBufferSize(LiveTrack.RATE, stereo, pcm);
        if (minimum <= 0) throw new IllegalStateException("系统未提供 48 kHz 立体声播放采集");
        record = new AudioRecord.Builder()
            .setAudioFormat(new AudioFormat.Builder().setSampleRate(LiveTrack.RATE)
                .setEncoding(pcm).setChannelMask(stereo).build())
            .setBufferSizeInBytes(Math.max(LiveTrack.BYTES * 4, minimum * 2))
            .setAudioPlaybackCaptureConfig(filter.build()).build();
        reader = new Thread(this::pump, "Nearcast PCM " + track.uid);
        try {
            if (record.getState() != AudioRecord.STATE_INITIALIZED) throw new IllegalStateException("无法采集");
            record.startRecording();
            if (record.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING)
                throw new IllegalStateException("未获得播放采集授权");
            reader.start();
        } catch (RuntimeException error) {
            record.release();
            throw error;
        }
    }

    boolean owns(LiveTrack track) { return this.track == track; }
    boolean quiet() { return signal.quiet(); }

    private void pump() {
        try {
            Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO);
            byte[] packet = new byte[LiveTrack.BYTES];
            ByteBuffer data = ByteBuffer.allocateDirect(LiveTrack.BYTES);
            int position = 0;
            while (!closed.get() && !track.removed) {
                data.clear();
                int count = record.read(data, packet.length - position, AudioRecord.READ_BLOCKING);
                if (closed.get() || track.removed) break;
                if (count <= 0) throw new IllegalStateException("声音读取已中断");
                data.rewind();
                data.get(packet,position,count);
                position += count;
                if (position == packet.length) {
                    room.audio(track, packet);
                    if (signal.accept(packet)) changed.run();
                    position = 0;
                }
            }
        } catch (RuntimeException error) {
            if (!closed.get() && !track.removed) room.stop("系统停止了应用声音采集");
        } finally {
            synchronized (record) { record.release(); }
        }
    }

    @Override public void close() {
        if (!closed.compareAndSet(false,true)) return;
        synchronized (record) {
            try { record.stop(); } catch (IllegalStateException ignored) {}
        }
        reader.interrupt();
    }
}
