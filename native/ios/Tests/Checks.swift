import AVFoundation
import CoreImage
import Foundation
import ImageIO

private struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ text: String) { description = text }
}

private func check(_ result: @autoclosure () throws -> Bool, _ description: String) throws {
    if try !result() { throw Failure(description) }
}

private func rejects(_ work: () throws -> Void, _ description: String) throws {
    do { try work() } catch { return }
    throw Failure(description)
}

private func testAuthorization(_ root: URL) throws {
    for (status, code, expected): (Int, String, CastError) in [
        (403, "locked", .locked), (403, "code", .pin), (403, "network", .access),
        (409, "full", .full), (429, "rate", .limited), (503, "failed", .access)
    ] {
        let body = try JSONEncoder().encode(["code": code, "message": "untrusted"])
        try check(CastError.pairing(status: status, data: body) == expected, "pairing error classification")
    }
    try check(try RoomAddress.manual(" 192.168.3.8/ ").origin == "https://192.168.3.8:4777", "manual TLS default")
    try check(try RoomAddress.manual("10.1.2.3:4888").origin == "https://10.1.2.3:4888", "manual custom port")
    try check(try RoomAddress.manual("http://10.1.2.3:80").origin == "http://10.1.2.3", "explicit HTTP")
    for invalid in ["10.1.2.3//", "192.168.1.5:0043", "8.8.8.8", "localhost", "10.0.0.1/test"] {
        try rejects({ _ = try RoomAddress.manual(invalid) }, "invalid manual address")
    }
    try rejects({ _ = try RoomAddress.fromLink(URL(string: "nearcast://join?address=192.168.3.8")!) }, "scheme required for link")
    let target = try RoomAddress("https://192.168.3.8:4777/")
    try check(target.socket.absoluteString == "wss://192.168.3.8:4777/ws", "websocket origin")
    try check(try RoomAddress("http://10.1.2.3:80").origin == "http://10.1.2.3", "default port")
    try check(try RoomAddress("https://172.31.2.3:443").origin == "https://172.31.2.3", "TLS origin")
    try check(try RoomAddress("http://169.254.8.9").socket.absoluteString == "ws://169.254.8.9/ws", "link-local HTTP")
    try check(try RoomAddress("https://169.254.8.9/").socket.absoluteString == "wss://169.254.8.9/ws", "link-local TLS")
    try check(try RoomAddress("http://192.168.1.99").origin == "http://192.168.1.99", "implicit port 80")
    try check(try RoomAddress("https://10.0.0.1").origin == "https://10.0.0.1", "implicit port 443")
    for address in [
        "https://192.168.0.2:0", "http://192.168.1.1:65536", "http://user@192.168.1.1:123",
        "http://10.1.1.1:4777/path", "http://10.0.0.1:4777#ok", "http://192.168.1.1:80?x=1",
        "http://172.32.0.1:81", "http://172.15.1.1:4777", "http://192.169.0.1:80", "https://example.com:80",
        "http://127.0.0.1:4777", "http://10.0.0.256:4777", "http://10.0.0.01:4777", "http://10.0.0.1:+40",
        "http://10.0.0.1:0040", "http://10.0.0.1:", "http://[::1]:80", "http://10.0.0.1:88@1.1.1.1:80",
        "https://169.253.8.9", "https://169.255.8.9:443", "http://169.254.8.1:80:23",
    ] {
        try rejects({ _ = try RoomAddress(address) }, "unexpected host accepted")
    }
    let link = "nearcast://join?address=https%3A%2F%2F192.168.3.8%3A4777"
    try check(try RoomAddress.fromLink(URL(string: link)!).address == target, "deep link")
    try check(try RoomAddress.fromLink(URL(string: link + "&mode=audio")!).mode == .audio, "audio deep link")
    try check(try RoomAddress.fromLink(URL(string: link + "&mode=screen")!).mode == .screen, "screen deep link")
    let implicit = URL(string: "nearcast://join?address=https%3A%2F%2F169.254.8.9&mode=audio")!
    try check(try RoomAddress.fromLink(implicit).address.origin == "https://169.254.8.9", "browser link-local origin")
    for suffix in ["&code=123456", "&token=fake", "&mode=audio&mode=screen", "&mode=both", "#hidden"] {
        try rejects({ _ = try RoomAddress.fromLink(URL(string: link + suffix)!) }, "unapproved query")
    }

    let person = Identity(id: UUID().uuidString.lowercased(), token: String(repeating: "X", count: 43))
    let store = try LaunchStore(folder: root.appendingPathComponent("group"))
    let plan = SharePlan(address: target, identity: person, mode: .both, privacy: Privacy())
    try store.arm(plan)
    try check(try store.take().nonce == plan.nonce, "claim")
    try rejects({ _ = try store.take() }, "reused launch ticket")
    try rejects({ _ = try plan.validate(at: plan.issued.addingTimeInterval(50)) }, "expired ticket accepted")
    try rejects({ _ = try plan.validate(at: plan.issued.addingTimeInterval(-1)) }, "negative ticket age")
    try store.arm(plan)
    try store.cancel(plan.nonce)
    try rejects({ _ = try store.take() }, "cancelled ticket")
    try check(store.cancelled(plan.nonce), "stop command")
    let next = SharePlan(address: target, identity: person, mode: .screen, privacy: .full)
    try store.arm(next)
    store.disarm()
    try rejects({ _ = try store.take() }, "stale ticket survived app relaunch")
    try store.publish(BroadcastStatus(nonce: next.nonce, phase: .live, date: Date(), mode: next.mode, error: nil))
    try rejects({ try store.arm(next) }, "overlapping confirmation")
    try rejects({
        try store.arm(SharePlan(address: target, identity: person, mode: .document, privacy: .full))
    }, "document path may not start capture")
    print("PASS · 内网地址、链接白名单、授权时效、一次消费、取消")
}

private func testPublishing() throws {
    let id = UUID().uuidString.lowercased()
    let relay = UUID().uuidString.lowercased()
    typealias Room = RoomEvent.Snapshot
    func state(_ owner: String? = nil, _ relayID: String? = nil, _ live: String? = nil) -> RoomEvent {
        let list = live.map { [Room.Audio(id: $0, ownerId: id)] } ?? []
        let snapshot = Room(members: [.init(id: id)], screenOwnerId: owner, relayId: relayID, live: list)
        return RoomEvent(type: "room.state", code: nil, room: snapshot)
    }
    var session = PublishingState(mode: .both, member: id)
    try check(try session.receive(state()) == [["type": "screen.start", "mode": "relay"]], "start screen")
    try check(try session.receive(state()).isEmpty && !session.ready, "duplicate room event")
    try check(try session.receive(state(id, relay)).first?["type"] == "live.publish", "request sound")
    try check(!session.ready, "premature upload")
    let audio = session.audioID
    _ = try session.receive(state(id, relay, audio))
    try check(session.ready, "matching grants")
    try check(session.goodbye.compactMap { $0["type"] } == ["live.stop", "screen.stop", "session.leave"], "release order")
    try rejects({ _ = try session.receive(state(id, relay)) }, "revoked audio")
    try rejects({ _ = try session.receive(state()) }, "revoked screen")
    try rejects({ _ = try session.receive(state(id, UUID().uuidString.lowercased(), audio)) }, "replaced relay")
    var onlyAudio = PublishingState(mode: .audio, member: id)
    let request = try onlyAudio.receive(state("other", relay))
    try check(request.count == 1 && request[0]["type"] == "live.publish", "audio-only mode")
    var onlyScreen = PublishingState(mode: .screen, member: id)
    try rejects({ _ = try onlyScreen.receive(state("other", relay)) }, "occupied screen")
    _ = try onlyScreen.receive(state())
    try rejects({ _ = try onlyScreen.receive(state(id, "../../fake")) }, "invalid relay ID")
    print("PASS · 房间授权、音画独立、拒绝越权、主动停止与撤销")
}

private func image(_ bytes: Data) throws -> CGImage {
    guard let src = CGImageSourceCreateWithData(bytes as CFData, nil),
          let jpg = CGImageSourceCreateImageAtIndex(src, 0, nil) else { throw Failure("JPEG decode") }
    return jpg
}

private func red(_ frame: CGImage, _ u: CGFloat, _ v: CGFloat) -> UInt8 {
    var pixel = [UInt8](repeating: 0, count: 4)
    pixel.withUnsafeMutableBytes { buffer in
        let ctx = CGContext(data: buffer.baseAddress, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        let w = CGFloat(frame.width), h = CGFloat(frame.height)
        ctx.draw(frame, in: CGRect(x: -floor(u * w), y: -floor(v * h), width: w, height: h))
    }
    return pixel[0]
}

private func sampleJPEG() throws -> Data {
    let source = CIImage(color: .red).cropped(to: CGRect(x: 0, y: 0, width: 1600, height: 900))
    return try FrameEncoder().encode(source, privacy: Privacy())
}

private func testFrames(_ root: URL) throws {
    let bytes = try sampleJPEG()
    let jpeg = root.appendingPathComponent("masked.jpg")
    try bytes.write(to: jpeg)
    let frame = try image(bytes)
    try check(frame.width == 1280 && frame.height == 720 && bytes.count <= 524_288, "frame budget")
    try check(red(frame, 0.5, 0.98) < 12 && red(frame, 0.5, 0.02) < 12, "status/home masks missing")
    try check(red(frame, 0.5, 0.5) > 235, "unexpected opaque mask")
    try check(red(frame, 0.5, 0.08) > 235 && red(frame, 0.5, 0.92) < 12, "inverted mask")
    let source = CIImage(color: .red).cropped(to: CGRect(x: 0, y: 0, width: 400, height: 300))
    let encoder = FrameEncoder()
    let privacy = Privacy(top: 25, bottom: 15, left: 10, right: 20, hideTop: false, hideBottom: false)
    let cropped = try image(encoder.encode(source, orientation: 6, privacy: privacy))
    try check(cropped.width == 210 && cropped.height == 240, "orientation before crop")
    try rejects({ _ = try encoder.encode(source, privacy: Privacy(top: 41)) }, "unsafe crop")
    let slides = try Slides(url: jpeg)
    try check(slides.pageCount == 1 && (try image(slides.render(page: 1))).width == 1280, "image preview")
    let pdf = root.appendingPathComponent("deck.pdf")
    var box = CGRect(x: 0, y: 0, width: 400, height: 250)
    let ctx = CGContext(pdf as CFURL, mediaBox: &box, nil)!
    for fill in [CGFloat(1), CGFloat(0)] {
        ctx.beginPDFPage(nil)
        ctx.setFillColor(red: fill, green: 0.2, blue: 0.5, alpha: 1)
        ctx.fill(box)
        ctx.endPDFPage()
    }
    ctx.closePDF()
    let deck = try Slides(url: pdf)
    try check(deck.pageCount == 2, "PDF count")
    try check(try red(image(deck.render(page: 1)), 0.5, 0.5) > 220, "first page")
    try check(try red(image(deck.render(page: 2)), 0.5, 0.5) < 20, "second page")
    try rejects({ _ = try deck.render(page: 3) }, "invalid page escaped")
    print("PASS · 1280×720 JPEG、上下遮挡像素、旋转后裁剪、图片及双页 PDF")
}

private func pcm(_ rate: Double, _ channels: AVAudioChannelCount, _ count: AVAudioFrameCount) throws -> CMSampleBuffer {
    let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: channels, interleaved: false)!
    let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: count)!
    buffer.frameLength = count
    for i in 0..<Int(count) {
        buffer.floatChannelData![0][i] = 0.025
        if channels == 2 { buffer.floatChannelData![1][i] = -0.025 }
    }
    var sample: CMSampleBuffer?
    var timing = CMSampleTimingInfo(duration: CMTime(value: 1, timescale: CMTimeScale(rate)),
                                    presentationTimeStamp: .zero, decodeTimeStamp: .invalid)
    let result = CMSampleBufferCreate(allocator: kCFAllocatorDefault, dataBuffer: nil, dataReady: false,
        makeDataReadyCallback: nil, refcon: nil, formatDescription: format.formatDescription, sampleCount: Int(count),
        sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleSizeEntryCount: 0, sampleSizeArray: nil,
        sampleBufferOut: &sample)
    guard result == noErr, let sample,
          CMSampleBufferSetDataBufferFromAudioBufferList(sample, blockBufferAllocator: kCFAllocatorDefault,
            blockBufferMemoryAllocator: kCFAllocatorDefault, flags: 0, bufferList: buffer.audioBufferList) == noErr,
          CMSampleBufferSetDataReady(sample) == noErr else { throw Failure("synthetic PCM input") }
    return sample
}

private func testAudio(_ root: URL) throws {
    let sound = AppAudio()
    let mono = try sound.encode(pcm(44_100, 1, 4410))
    try check((4650...4890).contains(mono.count / 4), "mono sample-rate conversion \(mono.count / 4)")
    try check(mono[1024] == mono[1026] && mono[1025] == mono[1027], "mono channel duplication")
    let stereo = try sound.encode(pcm(48_000, 2, 1920))
    try check(stereo.count == 7680, "40 ms PCM length")
    var builder = LivePackets()
    var packets: [Data] = []
    let id = "abcddcba-4444-4555-abcd-0123456789ab"
    builder.append(stereo.prefix(1024), id: id) { packets.append($0) }
    try check(packets.isEmpty, "partial packet")
    builder.append(stereo.dropFirst(1024), id: id) { packets.append($0) }
    builder.append(stereo, id: id) { packets.append($0) }
    try check(packets.count == 2 && packets[0].count == 7732, "packet length")
    try check(packets[0][39] == 98 && packets[0][43] == 0 && packets[1][43] == 1, "id and sequence")
    try check(packets[0][44..<52].allSatisfy { $0 == 0 }, "playAt")
    try packets[0].write(to: root.appendingPathComponent("sound.bin"))
    print("PASS · 合成 CMSampleBuffer、44.1 kHz 单声道重采样、48 kHz 双声道和 PCM 封包")
}

private final class Probe: @unchecked Sendable {
    private let lock = NSLock()
    private var phase = BroadcastStatus.Phase.preparing
    private var failure: CastError?
    private var cancelRequested = false

    func record(_ phase: BroadcastStatus.Phase, _ failure: CastError?) {
        lock.withLock { self.phase = phase; self.failure = failure }
    }

    var state: (BroadcastStatus.Phase, CastError?) { lock.withLock { (phase, failure) } }
    func cancel() { lock.withLock { cancelRequested = true } }
    func shouldStop() -> Bool { lock.withLock { cancelRequested } }
}

private func testNetwork(port: UInt16, mode: CastMode) async throws {
    guard let code = readLine() else { throw Failure("missing ephemeral code") }
    let address = RoomAddress(loopbackPort: port)
    let identity = try await pair(address: address, code: code)
    let probe = Probe()
    let session = CastConnection(address: address, identity: identity, mode: mode,
                                 checkStop: probe.shouldStop, changed: probe.record)
    let jpeg = try sampleJPEG()
    let audio = try AppAudio().encode(pcm(48_000, 2, 1920))
    session.start()
    defer { session.stop() }
    var sent = 0
    for _ in 0..<300 {
        let (stage, failure) = probe.state
        if stage == .ended {
            if mode == .audio && failure == .cancelled && sent == 30 {
                print("PASS · 纯声音与本机停止请求")
                return
            }
            try check(mode == .both && failure == .removed && sent >= 20, "unexpected stop \(String(describing: failure))")
            print("PASS · Swift 握手、双路发送和主机强制停止")
            return
        }
        if stage == .live && !probe.shouldStop() {
            if mode == .both && sent == 12 {
                session.pause(true)
                session.audio { fatalError("paused audio") }
                session.video { fatalError("paused video") }
                try await Task.sleep(nanoseconds: 320_000_000)
                session.pause(false)
            }
            session.video { precondition(mode.video); return jpeg }
            session.audio { precondition(mode.sound); return audio }
            sent += 1
            if mode == .audio && sent == 30 { probe.cancel() }
            if mode == .document && sent == 30 {
                session.stop()
                try check(probe.state.0 == .ended && probe.state.1 == nil, "local release")
                print("PASS · Swift \(mode.rawValue)和本机主动停止")
                return
            }
        }
        try await Task.sleep(nanoseconds: 40_000_000)
    }
    throw Failure("timed out waiting for room")
}

@main struct Checks {
    static func main() async {
        do {
            let args = CommandLine.arguments
            if args.count == 4, args[1] == "--room", let port = UInt16(args[2]), let mode = CastMode(rawValue: args[3]) {
                try await testNetwork(port: port, mode: mode)
            } else {
                let root = URL(fileURLWithPath: args[1], isDirectory: true)
                try testAuthorization(root)
                try testPublishing()
                try testAudio(root)
                try testFrames(root)
            }
        } catch {
            print("FAIL · \(error)")
            exit(EXIT_FAILURE)
        }
    }
}
