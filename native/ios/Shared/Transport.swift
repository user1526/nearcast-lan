import Foundation

/// No redirects or persistent credentials. HTTPS uses the system trust evaluator.
private final class LocalRequests: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    static func session(timeout: TimeInterval? = nil) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.allowsCellularAccess = false
        config.waitsForConnectivity = timeout != nil
        if let timeout { config.timeoutIntervalForResource = timeout }
        return URLSession(configuration: config, delegate: LocalRequests(), delegateQueue: nil)
    }
}

/// Done by the visible app, where the Local Network permission prompt can be shown.
func pair(address: RoomAddress, code: String) async throws -> Identity {
    guard code.utf8.count == 6, code.utf8.allSatisfy({ (48...57).contains($0) }) else { throw CastError.pin }
    let session = LocalRequests.session(timeout: 20)
    defer { session.invalidateAndCancel() }
    var request = try address.request("/api/join", type: "application/json", timeout: 20)
    request.httpBody = try JSONEncoder().encode(["code": code, "name": "邻享 · iOS", "kind": "phone"])
    let (bytes, response) = try await session.bytes(for: request)
    guard let http = response as? HTTPURLResponse else { throw CastError.access }
    var data = Data()
    for try await byte in bytes {
        guard data.count < 4096 else { throw CastError.incompatible }
        data.append(byte)
    }
    guard http.statusCode == 200 else {
        throw CastError.pairing(status: http.statusCode, data: data)
    }
    guard let identity = try? JSONDecoder().decode(Identity.self, from: data), identity.valid else {
        throw CastError.incompatible
    }
    return identity
}

/// All transport state lives on wire. ReplayKit is serial but callbacks from
/// URLSession and the heartbeat are not. Never queue a CMSampleBuffer.
final class CastConnection: @unchecked Sendable {
    typealias Phase = BroadcastStatus.Phase
    private let wire = DispatchQueue(label: "Nearcast.transport")
    private let session = LocalRequests.session()
    private let address: RoomAddress
    private let identity: Identity
    private let socket: URLSessionWebSocketTask
    private let changed: (Phase, CastError?) -> Void
    private let checkStop: () -> Bool
    private var publisher: PublishingState
    private var packets = LivePackets()
    private var inFlightAudio = 0
    private var timer: DispatchSourceTimer?
    private var ticks = 0
    private var pingPending = false
    private var paused = false
    private var finished = false
    private var videoBusy = false
    private var nextFrame = DispatchTime.now()
    private var upload: Task<Void, Never>?
    private var epoch: UInt = 0

    init(address: RoomAddress, identity: Identity, mode: CastMode,
         checkStop: @escaping () -> Bool = { false },
         changed: @escaping (Phase, CastError?) -> Void) {
        self.address = address
        self.identity = identity
        self.checkStop = checkStop
        self.changed = changed
        self.publisher = PublishingState(mode: mode, member: identity.id)
        var handshake = URLRequest(url: address.socket, timeoutInterval: 10)
        handshake.setValue(address.origin, forHTTPHeaderField: "Origin")
        socket = session.webSocketTask(with: handshake)
        socket.maximumMessageSize = 2 * 1024 * 1024
    }

    func start() {
        wire.sync {
            guard !finished, timer == nil else { return }
            guard identity.valid else { finish(.rejected); return }
            if checkStop() { finish(.cancelled); return }
            changed(.preparing, nil)
            socket.resume()
            send(["type": "session.hello", "token": identity.token, "version": 3])
            receive()
            let clock = DispatchSource.makeTimerSource(queue: wire)
            timer = clock
            clock.schedule(deadline: .now() + .milliseconds(500), repeating: .milliseconds(500))
            clock.setEventHandler { [weak self] in self?.heartbeat() }
            clock.resume()
        }
    }

    private var phase: Phase { paused ? .paused : publisher.ready ? .live : .preparing }

    private func heartbeat() {
        if finished { return }
        if checkStop() { finish(.cancelled); return }
        ticks += 1
        if !publisher.ready && ticks >= 24 { finish(.rejected); return }
        if ticks % 4 == 0 { changed(phase, nil) }
        guard ticks % 12 == 0 else { return }
        if pingPending { finish(.disconnected); return }
        pingPending = true
        socket.sendPing { [weak self] error in
            guard let self else { return }
            self.wire.async {
                self.pingPending = false
                if error != nil { self.finish(.disconnected) }
            }
        }
    }

    private func send(_ command: [String: Any]) {
        guard let bytes = try? JSONSerialization.data(withJSONObject: command) else {
            finish(.incompatible); return
        }
        socket.send(.string(String(decoding: bytes, as: UTF8.self))) { [weak self] error in
            if let self, error != nil { self.wire.async { self.finish(.disconnected) } }
        }
    }

    private func receive() {
        socket.receive { [weak self] result in
            guard let self else { return }
            self.wire.async {
                if self.finished { return }
                guard case .success(.string(let text)) = result else { self.finish(.disconnected); return }
                do {
                    let event = try JSONDecoder().decode(RoomEvent.self, from: Data(text.utf8))
                    let previouslyReady = self.publisher.ready
                    let commands = try self.publisher.receive(event)
                    for command in commands { self.send(command) }
                    if self.publisher.ready && !previouslyReady { self.changed(self.phase, nil) }
                    if !self.finished { self.receive() }
                } catch { self.finish(error as? CastError ?? .incompatible) }
            }
        }
    }

    private var active: Bool { !finished && !paused && publisher.ready }

    /// One JPEG in flight, with no waiting queue. Encode on the caller's thread
    /// so all ReplayKit-backed pixels have been consumed before it returns.
    func video(_ encode: () throws -> Data) {
        let lease: UInt? = wire.sync {
            guard active, !videoBusy, publisher.relayID != nil, DispatchTime.now() >= nextFrame else { return nil }
            videoBusy = true
            return epoch
        }
        guard let lease else { return }
        let jpeg = try? encode()
        wire.async {
            guard self.active, lease == self.epoch, let id = self.publisher.relayID else { return }
            guard let jpeg, !jpeg.isEmpty, jpeg.count <= 512 * 1024,
                  var request = try? self.address.request("/api/screen/" + id, type: "image/jpeg", timeout: 6)
            else { self.finish(.frame); return }
            request.setValue("Bearer " + self.identity.token, forHTTPHeaderField: "Authorization")
            request.httpBody = jpeg
            self.nextFrame = .now() + .milliseconds(200)
            self.upload = Task { [weak self, request] in
                guard let self else { return }
                let response = try? await self.session.bytes(for: request)
                let code = (response?.1 as? HTTPURLResponse)?.statusCode
                response?.0.task.cancel()
                self.wire.async {
                    guard self.active, self.epoch == lease else { return }
                    self.upload = nil
                    self.videoBusy = false
                    if code != 204 { self.finish(code == 403 ? .removed : .frame) }
                }
            }
        }
    }

    /// The input closure copies and converts audio synchronously inside the
    /// ReplayKit callback. Only bounded 40 ms packets can outlive that callback.
    func audio(_ convert: () throws -> Data) {
        let lease: UInt? = wire.sync { active && publisher.audioGranted ? epoch : nil }
        guard let lease else { return }
        let data = try? convert()
        wire.sync {
            guard active, lease == epoch else { return }
            guard let data, data.count <= 256 * 1024 else { finish(.sound); return }
            packets.append(data, id: publisher.audioID) { packet in
                guard inFlightAudio < 4 else { return }
                inFlightAudio += 1
                socket.send(.data(packet)) { [weak self] error in
                    guard let self else { return }
                    self.wire.async {
                        self.inFlightAudio -= 1
                        if error != nil { self.finish(.disconnected) }
                    }
                }
            }
        }
    }

    private func discard() {
        epoch &+= 1
        upload?.cancel()
        upload = nil
        videoBusy = false
        packets.clear()
    }

    func pause(_ value: Bool) {
        wire.sync {
            guard !finished, paused != value else { return }
            paused = value
            discard()
            changed(phase, nil)
        }
    }

    func stop() { wire.sync { finish(nil) } }

    private func finish(_ failure: CastError?) {
        guard !finished else { return }
        finished = true
        timer?.cancel()
        timer = nil
        discard()
        changed(.ended, failure)
        // ReplayKit may terminate the upload process as soon as broadcastFinished
        // returns. Give release messages a short, bounded chance to flush.
        if socket.state == .running {
            let sent = DispatchGroup()
            for command in publisher.goodbye {
                guard let bytes = try? JSONEncoder().encode(command) else { continue }
                sent.enter()
                socket.send(.string(String(decoding: bytes, as: UTF8.self))) { _ in sent.leave() }
            }
            _ = sent.wait(timeout: .now() + .milliseconds(250))
        }
        socket.cancel(with: .normalClosure, reason: nil)
        session.invalidateAndCancel()
    }
}
