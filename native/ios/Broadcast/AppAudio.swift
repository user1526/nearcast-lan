import AVFoundation
import CoreMedia
import Foundation

/// Runs serially on ReplayKit's sample callback. No microphone, audio session
/// or hardware device is opened. A new source format always gets a fresh SRC.
final class AppAudio {
    private var converter: AVAudioConverter?

    func reset() { converter = nil }

    func encode(_ sample: CMSampleBuffer) throws -> Data {
        guard CMSampleBufferDataIsReady(sample), let desc = CMSampleBufferGetFormatDescription(sample),
              let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(desc),
              asbd.pointee.mFormatID == kAudioFormatLinearPCM,
              let format = AVAudioFormat(streamDescription: asbd) else { throw CastError.sound }
        let count = CMSampleBufferGetNumSamples(sample)
        guard count > 0, count <= 16_384, (1...2).contains(format.channelCount),
              (8_000...192_000).contains(format.sampleRate),
              let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count))
        else { throw CastError.sound }
        pcm.frameLength = AVAudioFrameCount(count)
        guard CMSampleBufferCopyPCMDataIntoAudioBufferList(sample, at: 0, frameCount: Int32(count),
                                                            into: pcm.mutableAudioBufferList) == noErr
        else { throw CastError.sound }
        return try convert(pcm)
    }

    func convert(_ input: AVAudioPCMBuffer) throws -> Data {
        let format = input.format
        if converter?.inputFormat != format {
            guard let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 48_000,
                                             channels: 2, interleaved: true),
                  let converter = AVAudioConverter(from: format, to: target) else { throw CastError.sound }
            converter.primeMethod = .none
            if format.channelCount == 1 { converter.channelMap = [0, 0] }
            self.converter = converter
        }
        guard let converter else { throw CastError.sound }
        // Asking for spare frames can leave the final part of a large source
        // buffer queued until the next callback, introducing a timing step.
        let frames = ceil(Double(input.frameLength) * 48_000 / format.sampleRate)
        guard frames <= 65_536,
              let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: AVAudioFrameCount(frames))
        else { throw CastError.sound }
        var used = false
        var failure: NSError?
        let result = converter.convert(to: output, error: &failure) { _, status in
            if used {
                status.pointee = .noDataNow
                return nil
            }
            used = true
            status.pointee = .haveData
            return input
        }
        guard result != .error, failure == nil else { throw CastError.sound }
        if output.frameLength == 0 { return Data() }
        let bytes = output.audioBufferList.pointee.mBuffers
        guard let start = bytes.mData, bytes.mDataByteSize == output.frameLength * 4 else { throw CastError.sound }
        return Data(bytes: start, count: Int(bytes.mDataByteSize))
    }
}
