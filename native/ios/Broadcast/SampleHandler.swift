import CoreImage
import CoreMedia
import Foundation
import ReplayKit

final class SampleHandler: RPBroadcastSampleHandler {
    private var room: CastConnection?
    private var mode = CastMode.screen
    private var privacy = Privacy()
    private lazy var frames = FrameEncoder()
    private let sound = AppAudio()

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        do {
            let store = try LaunchStore.shared()
            let plan = try store.take()
            let address = try plan.validate()
            let nonce = plan.nonce
            let selected = plan.mode
            mode = selected
            privacy = plan.privacy
            let session = CastConnection(address: address, identity: plan.identity, mode: selected,
                                         checkStop: { store.cancelled(nonce) }) { [weak self] phase, failure in
                let status = BroadcastStatus(nonce: nonce, phase: phase, date: Date(), mode: selected, error: failure)
                try? store.publish(status)
                if let failure {
                    DispatchQueue.main.async { [weak self] in self?.finishBroadcastWithError(failure) }
                }
            }
            room = session
            session.start()
        } catch {
            finishBroadcastWithError(error as? CastError ?? CastError.expired)
        }
    }

    override func processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with sampleBufferType: RPSampleBufferType) {
        guard let room else { return }
        switch sampleBufferType {
        case .video where mode.video:
            autoreleasepool {
                room.video {
                    guard CMSampleBufferDataIsReady(sampleBuffer),
                          let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { throw CastError.frame }
                    let orientation = CMGetAttachment(sampleBuffer, key: RPVideoSampleOrientationKey as CFString,
                                                      attachmentModeOut: nil) as? NSNumber
                    return try frames.encode(CIImage(cvPixelBuffer: pixels),
                                             orientation: orientation?.int32Value ?? 1, privacy: privacy)
                }
            }
        case .audioApp where mode.sound:
            autoreleasepool { room.audio { try sound.encode(sampleBuffer) } }
        default:
            // Ignore all other sample types, including microphone input, without inspecting them.
            return
        }
    }

    override func broadcastPaused() {
        room?.pause(true)
        sound.reset()
    }

    override func broadcastResumed() { room?.pause(false) }

    override func broadcastFinished() {
        room?.stop()
        room = nil
        sound.reset()
    }
}
