// AudioDeviceIOProc is a real-time producer. No Objective-C messages, file or
// socket writes, locks, memory allocation or format conversion on that thread.
#pragma once
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

enum { kFrames = 1920, kRate = 48000, kRing = 16384, kProof = 3, kFade = kFrames * kProof };
typedef struct {
    uint32_t channels, bytes;
    const float *data;
} NCBuffer;
typedef struct {
    uint32_t count;
    NCBuffer buffers[];
} NCBufferList;
typedef struct {
    _Atomic uint32_t head, tail, invalid;
    float pairs[kRing][2];
    uint32_t rate, phase;
} NCInput;
typedef struct {
    int16_t samples[kFrames * 2];
    int16_t proof[kProof][kFrames * 2];
    uint32_t consecutive, sent, acknowledged, verified, replay;
    bool sync, opened, monitor, muted, synced;
} NCStream;
enum NCStep { ncError = -1, ncWaiting, ncSkip, ncAudio, ncBlank };

static inline bool feed(NCInput *queue, const NCBufferList *list) {
    if (!list || (list->count != 1 && list->count != 2)) return false;
    const NCBuffer *b = list->buffers;
    const bool split = list->count == 2;
    if (!b[0].data || !b[0].bytes || b[0].channels != (split ? 1 : 2) ||
        b[0].bytes % (sizeof(float) * b[0].channels)) return false;
    if (split && (b[1].channels != 1 || b[1].bytes != b[0].bytes || !b[1].data)) return false;
    const uint32_t frames = b[0].bytes / (sizeof(float) * b[0].channels);
    const uint32_t head = atomic_load_explicit(&queue->head, memory_order_relaxed);
    const uint32_t tail = atomic_load_explicit(&queue->tail, memory_order_acquire);
    if (frames > kRing || head - tail > kRing - frames) return false;
    for (uint32_t i = 0; i < frames; i++) {
        float *pair = queue->pairs[(head + i) & (kRing - 1)];
        pair[0] = b[0].data[split ? i : i * 2];
        pair[1] = split ? b[1].data[i] : b[0].data[i * 2 + 1];
    }
    atomic_store_explicit(&queue->head, head + frames, memory_order_release);
    return true;
}

static inline bool acknowledge(NCStream *stream, uint32_t sequence) {
    if (!sequence || sequence != stream->acknowledged + 1 || sequence > stream->sent) return false;
    stream->acknowledged = sequence;
    return true;
}

static inline bool canTakeOver(const NCStream *stream) {
    return stream->sync && stream->opened && stream->monitor && stream->acknowledged && !stream->muted;
}

static inline bool confirmSync(NCStream *stream) {
    if (stream->synced || !stream->monitor || !stream->muted ||
        !stream->verified || stream->acknowledged < stream->verified) return false;
    stream->synced = true;
    return true;
}

// The native engine supplies stereo Float32 at 48 or 44.1 kHz. Preserve
// channel order and fractional phase across non-aligned HAL buffer boundaries.
static inline enum NCStep consume(NCInput *queue, NCStream *stream) {
    if (atomic_load(&queue->invalid) || (queue->rate != 44100 && queue->rate != kRate)) return ncError;
    // While the final silent packet is in flight, leave any newer input in
    // the HAL queue. Only a verified return ACK allows the three blocks of
    // isolated audio to be released, in order, with a gentle 120 ms fade.
    if (stream->muted && !stream->synced &&
        (stream->verified || stream->sent - stream->acknowledged >= 4)) return ncWaiting;
    if (stream->synced && stream->replay < kProof) {
        if (stream->sent - stream->acknowledged >= 4) return ncWaiting;
        int16_t *block = stream->proof[stream->replay];
        for (unsigned i = 0; i < kFrames; i++) {
            float gain = (float)(stream->replay * kFrames + i + 1) / kFade;
            stream->samples[i * 2] = (int16_t)(block[i * 2] * gain);
            stream->samples[i * 2 + 1] = (int16_t)(block[i * 2 + 1] * gain);
        }
        memset(block, 0, sizeof stream->samples);
        stream->replay++;
        stream->sent++;
        return ncAudio;
    }
    uint32_t head = atomic_load_explicit(&queue->head, memory_order_acquire);
    uint32_t tail = atomic_load_explicit(&queue->tail, memory_order_relaxed);
    uint32_t phase = queue->phase;
    if (head - tail < (phase + queue->rate * kFrames) / kRate + (queue->rate != kRate)) return ncWaiting;
    float peak = 0;
    for (unsigned frame = 0; frame < kFrames; frame++) {
        for (unsigned ch = 0; ch < 2; ch++) {
            float sample = queue->pairs[tail & (kRing - 1)][ch];
            if (phase) {
                float next = queue->pairs[(tail + 1) & (kRing - 1)][ch];
                sample += (next - sample) * ((float)phase / kRate);
            }
            if (!(sample >= -8 && sample <= 8)) return ncError;
            float abs = sample >= 0 ? sample : -sample;
            if (abs > peak) peak = abs;
            if (sample > 1) sample = 1;
            if (sample < -1) sample = -1;
            stream->samples[frame * 2 + ch] = (int16_t)(sample * 32767);
        }
        phase += queue->rate;
        if (phase >= kRate) { phase -= kRate; tail++; }
    }
    queue->phase = phase;
    atomic_store_explicit(&queue->tail, tail, memory_order_release);
    if (!stream->opened || (stream->muted && !stream->verified)) {
        stream->consecutive = peak >= 0.0001f ? stream->consecutive + 1 : 0;
        if (stream->muted && stream->consecutive && stream->consecutive <= kProof)
            memcpy(stream->proof[stream->consecutive - 1], stream->samples, sizeof stream->samples);
        if (stream->consecutive >= kProof) stream->opened = true;
    }
    if (!stream->opened || stream->sent - stream->acknowledged >= 4) return ncSkip;
    stream->sent++;
    if (stream->muted && !stream->verified && stream->consecutive >= kProof) stream->verified = stream->sent;
    if (stream->sync && !stream->synced) {
        memset(stream->samples, 0, sizeof stream->samples);
        return ncBlank;
    }
    return ncAudio;
}
