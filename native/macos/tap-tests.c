// Device-free, synthetic samples only. These tests compile the same C code
// that sits between the HAL callback and the native JSONL output.
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include "tap-pcm.h"

static NCInput input;
static NCBufferList *list;
static float left[kFrames], right[kFrames], packed[kFrames * 2];

static void reset(unsigned rate) {
    memset(&input, 0, sizeof input);
    input.rate = rate;
    list->count = 1;
    list->buffers[0] = (NCBuffer){2, sizeof packed, packed};
}
static enum NCStep block(NCStream *stream) {
    assert(feed(&input, list));
    return consume(&input, stream);
}
static void onlySilence(NCStream *stream) {
    for (int i = 0; i < kFrames * 2; i++) assert(!stream->samples[i]);
}
static void handoff(void) {
    reset(kRate);
    NCStream stream = {.sync = true};
    assert(block(&stream) == ncSkip);
    assert(block(&stream) == ncSkip);
    assert(block(&stream) == ncBlank);
    onlySilence(&stream);
    assert(stream.opened && stream.sent == 1 && !canTakeOver(&stream));
    assert(!acknowledge(&stream, 2) && !confirmSync(&stream));
    assert(acknowledge(&stream, 1) && !canTakeOver(&stream));
    assert(!acknowledge(&stream, 1));
    stream.monitor = true;
    assert(canTakeOver(&stream));
    stream.muted = true;
    stream.consecutive = 0;
    // Silent handoff packets must never contain source samples, even when
    // each retained block has a different peak and the last ACK is delayed.
    for (int i = 0; i < kProof; i++) {
        for (int j = 0; j < kFrames; j++) packed[2 * j] = 0.125f * (i + 1);
        assert(block(&stream) == ncBlank);
        onlySilence(&stream);
        assert(!confirmSync(&stream));
        if (i + 1 < kProof) assert(acknowledge(&stream, stream.sent));
    }
    for (int j = 0; j < kFrames; j++) packed[2 * j] = 0.25f;
    assert(block(&stream) == ncWaiting);
    onlySilence(&stream);
    assert(acknowledge(&stream, stream.sent));
    assert(confirmSync(&stream));
    assert(!confirmSync(&stream) && !canTakeOver(&stream));
    for (int i = 0; i < kProof; i++) {
        assert(consume(&input, &stream) == ncAudio);
        assert(stream.samples[0] >= 0 && stream.samples[1] <= 0);
        assert(stream.samples[0] < stream.samples[kFrames * 2 - 2]);
        int16_t peak = (int16_t)(0.125f * (i + 1) * 32767);
        assert(stream.samples[kFrames * 2 - 2] == (int16_t)(peak * ((i + 1) / 3.0f)));
        assert(stream.proof[i][0] == 0 && stream.proof[i][1] == 0);
        assert(acknowledge(&stream, stream.sent));
    }
    assert(consume(&input, &stream) == ncAudio);
    assert(stream.samples[0] == 8191 && stream.samples[1] == -16383);
    for (int i = 0; i < 3; i++) assert(block(&stream) == ncAudio);
    for (int i = 0; i < 50; i++) assert(block(&stream) == ncSkip);
    assert(stream.sent - stream.acknowledged == 4);
}
static void resample(void) {
    reset(44100);
    input.head = input.tail = UINT32_MAX - 300;
    NCStream stream = {0};
    list->count = 2;
    int frames = 44100 * 8 + 1;
    while (frames) {
        int n = frames < 509 ? frames : 509;
        list->buffers[0] = (NCBuffer){1, (unsigned)n * sizeof(float), left};
        list->buffers[1] = (NCBuffer){1, (unsigned)n * sizeof(float), right};
        assert(feed(&input, list));
        enum NCStep step = consume(&input, &stream);
        assert(step != ncError && step != ncBlank);
        if (step == ncAudio) {
            assert(acknowledge(&stream, stream.sent));
            for (int i = 0; i < kFrames; i++) {
                assert(stream.samples[2 * i] == 8191);
                assert(stream.samples[2 * i + 1] == -16383);
            }
        }
        frames -= n;
    }
    assert(stream.sent == 198 && input.head - input.tail == 1 && !stream.synced);
}
static void invalid(void) {
    reset(96000);
    NCStream stream = {0};
    assert(block(&stream) == ncError);
    reset(kRate);
    list->buffers[0].channels = 1;
    assert(!feed(&input, list));
    list->buffers[0].channels = 2;
    for (int i = 0; i < 8; i++) assert(feed(&input, list));
    assert(!feed(&input, list));
    reset(kRate);
    packed[0] = NAN;
    assert(block(&stream) == ncError);
    memset(packed, 0, sizeof packed);
    reset(kRate);
    for (int i = 0; i < 60; i++) assert(block(&stream) == ncSkip);
    assert(!stream.opened && !stream.sent);
}
int main(void) {
    list = calloc(1, sizeof *list + 2 * sizeof(NCBuffer));
    assert(list);
    for (int i = 0; i < kFrames; i++) {
        left[i] = packed[i * 2] = 0.25f;
        right[i] = packed[i * 2 + 1] = -0.5f;
    }
    handoff();
    resample();
    invalid();
    free(list);
    puts("Mac PCM: stereo, rate conversion, ACK guard, silence, fade, invalid formats OK");
    return 0;
}
