import Foundation

enum CastError: String, LocalizedError, Codable {
    case endpoint = "请使用主机显示的内网 IPv4 地址和端口。"
    case pin = "请核对六位配对码，确认房间可加入。"
    case locked = "房间已锁定。请让主机允许新设备配对。"
    case full = "房间已满。发送端需要独立席位，请先退出一台设备。"
    case limited = "配对过于频繁，请稍后再试。"
    case access = "无法连接房间。请检查本地网络权限、地址和证书。"
    case incompatible = "主机版本不兼容，请更新邻享。"
    case group = "无法访问共享容器，请检查两个目标的 App Group 和签名。"
    case expired = "本次授权已过期或已使用。请回到邻享重新确认。"
    case occupied = "房间中已有共享画面，请先结束其他共享。"
    case rejected = "主机未接受本次共享，请检查房间状态。"
    case disconnected = "与房间的连接已断开，共享已停止。"
    case removed = "主机已结束本次共享。"
    case cancelled = "已按本机请求停止共享。"
    case frame = "画面处理或传输失败，共享已停止。"
    case sound = "应用声音格式无法转换，共享已停止。"
    case document = "无法读取此页。请选取 64 MB 内的图片或未加密 PDF。"

    var errorDescription: String? { rawValue }

    static func pairing(status: Int, data: Data) -> CastError {
        // Display local text only. A room must not be able to inject arbitrary instructions.
        struct Failure: Decodable { let code: String }
        switch status {
        case 409: return .full
        case 429: return .limited
        case 403:
            let code = try? JSONDecoder().decode(Failure.self, from: data).code
            if code == "locked" { return .locked }
            return code == "code" ? .pin : .access
        case 400: return .pin
        default: return .access
        }
    }
}

/// Never treat an arbitrary URL (including an incoming deep link) as a server base.
/// Building URLs from canonical octets prevents host re-interpretation by URLSession.
struct RoomAddress: Equatable {
    let origin: String
    let socket: URL
    let display: String

    /// Only manual entry accepts a bare IP. Deep links and stored URLs
    /// always need an explicit scheme and retain their exact origin.
    static func manual(_ input: String) throws -> RoomAddress {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.contains("://") { return try RoomAddress(text) }
        let host = text.hasSuffix("/") ? String(text.dropLast()) : text
        guard !host.contains("/") else { throw CastError.endpoint }
        return try RoomAddress("https://" + host + (host.contains(":") ? "" : ":4777"))
    }

    init(_ input: String) throws {
        var text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.hasSuffix("/") { text.removeLast() }
        let pieces = text.components(separatedBy: "://")
        guard pieces.count == 2, ["http", "https"].contains(pieces[0]) else { throw CastError.endpoint }
        let tls = pieces[0] == "https"
        let standard: UInt16 = tls ? 443 : 80
        let host = pieces[1].components(separatedBy: ":")
        let portText = host.count == 1 ? String(standard) : host[1]
        guard host.count <= 2, let port = UInt16(portText), port > 0, String(port) == portText else {
            throw CastError.endpoint
        }
        let raw = host[0].components(separatedBy: ".")
        let bytes = raw.compactMap(UInt8.init)
        guard bytes.count == 4, bytes.map({ String($0) }) == raw,
              bytes[0] == 10 || (bytes[0] == 172 && (16...31).contains(bytes[1])) ||
                (bytes[0] == 192 && bytes[1] == 168) ||
                (bytes[0] == 169 && bytes[1] == 254) else { throw CastError.endpoint }
        let authority = host[0] + (port == standard ? "" : ":\(port)")
        origin = pieces[0] + "://" + authority
        guard let socket = URL(string: (tls ? "wss://" : "ws://") + authority + "/ws") else {
            throw CastError.endpoint
        }
        self.socket = socket
        display = text
    }

    #if NEARCAST_LOCAL_TEST && os(macOS)
    // Compiled only into the macOS command-line interoperability test.
    init(loopbackPort port: UInt16) {
        origin = "http://127.0.0.1:\(port)"
        display = origin
        socket = URL(string: "ws://127.0.0.1:\(port)/ws")!
    }
    #endif

    static func fromLink(_ url: URL) throws -> (address: RoomAddress, mode: CastMode) {
        guard let link = URLComponents(url: url, resolvingAgainstBaseURL: false),
              link.scheme == "nearcast", link.host == "join", link.path.isEmpty,
              link.port == nil, link.user == nil, link.password == nil, link.fragment == nil,
              let query = link.queryItems, (1...2).contains(query.count),
              let value = query.first(where: { $0.name == "address" })?.value else { throw CastError.endpoint }
        var mode = CastMode.screen
        if query.count == 2 {
            guard let hint = query.first(where: { $0.name == "mode" })?.value,
                  hint == "audio" || hint == "screen" else { throw CastError.endpoint }
            if hint == "audio" { mode = .audio }
        }
        return (try RoomAddress(value), mode)
    }

    func request(_ path: String, type: String, timeout: Double) throws -> URLRequest {
        guard let url = URL(string: origin + path) else { throw CastError.endpoint }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue(type, forHTTPHeaderField: "Content-Type")
        request.setValue("1", forHTTPHeaderField: "X-Nearcast")
        return request
    }
}

enum CastMode: String, Codable, CaseIterable {
    case screen = "仅屏幕"
    case both = "屏幕和应用声音"
    case audio = "仅应用声音"
    case document = "仅本应用演示"

    var video: Bool { self != .audio }
    var sound: Bool { self == .audio || self == .both }
}

struct Privacy: Codable, Equatable {
    var top = 0
    var bottom = 0
    var left = 0
    var right = 0
    var hideTop = true
    var hideBottom = true

    var valid: Bool { [top, bottom, left, right].allSatisfy { (0...40).contains($0) } }
    static let full = Privacy(hideTop: false, hideBottom: false)
}

struct Identity: Codable {
    let id: String
    let token: String

    var valid: Bool {
        validID(id) && token.utf8.count == 43 && token.utf8.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        }
    }
}

func validID(_ id: String) -> Bool {
    UUID(uuidString: id)?.uuidString.lowercased() == id
}

struct SharePlan: Codable {
    let nonce: UUID
    let issued: Date
    let address: String
    let identity: Identity
    let mode: CastMode
    let privacy: Privacy

    init(address: RoomAddress, identity: Identity, mode: CastMode, privacy: Privacy, issued: Date = Date()) {
        self.nonce = UUID()
        self.issued = issued
        self.address = address.display
        self.identity = identity
        self.mode = mode
        self.privacy = privacy
    }

    static let lifetime: TimeInterval = 50
    func validate(at now: Date = Date()) throws -> RoomAddress {
        let age = now.timeIntervalSince(issued)
        guard age >= 0, age < Self.lifetime, identity.valid, privacy.valid, mode != .document else {
            throw CastError.expired
        }
        return try RoomAddress(address)
    }
}

struct RoomEvent: Decodable {
    struct Snapshot: Decodable {
        struct Member: Decodable { let id: String }
        struct Audio: Decodable { let id: String; let ownerId: String }
        let members: [Member]
        let screenOwnerId: String?
        let relayId: String?
        let live: [Audio]?
    }
    let type: String
    let code: String?
    let room: Snapshot?
}

/// No sample can leave the device until the authenticated room acknowledges
/// every requested channel. Loss of a previously granted channel ends this run.
struct PublishingState {
    let mode: CastMode
    let member: String
    let audioID = UUID().uuidString.lowercased()
    private(set) var relayID: String?
    private(set) var audioGranted = false
    private var askedVideo = false
    private var askedAudio = false

    init(mode: CastMode, member: String) {
        self.mode = mode
        self.member = member
    }

    var ready: Bool { (!mode.video || relayID != nil) && (!mode.sound || audioGranted) }

    mutating func receive(_ event: RoomEvent) throws -> [[String: String]] {
        if event.type == "error" {
            throw event.code == "sharing" ? CastError.occupied : CastError.rejected
        }
        guard event.type == "room.state" else { return [] }
        guard let snapshot = event.room, snapshot.members.contains(where: { $0.id == member }) else {
            throw CastError.removed
        }
        if mode.video {
            if let id = relayID {
                guard snapshot.screenOwnerId == member, snapshot.relayId == id else { throw CastError.removed }
            } else if !askedVideo {
                guard snapshot.screenOwnerId == nil else { throw CastError.occupied }
                askedVideo = true
                return [["type": "screen.start", "mode": "relay"]]
            } else if let owner = snapshot.screenOwnerId {
                guard owner == member, let id = snapshot.relayId, validID(id) else { throw CastError.rejected }
                relayID = id
            } else {
                return []
            }
        }
        if mode.sound {
            guard let live = snapshot.live else { throw CastError.incompatible }
            if !askedAudio {
                askedAudio = true
                return [["type": "live.publish", "id": audioID, "label": "iPhone 应用声音", "source": "system"]]
            }
            let matched = live.contains { $0.id == audioID && $0.ownerId == member }
            if audioGranted && !matched { throw CastError.removed }
            audioGranted = matched
        }
        return []
    }

    var goodbye: [[String: String]] {
        var messages: [[String: String]] = []
        if audioGranted { messages.append(["type": "live.stop", "id": audioID]) }
        if relayID != nil { messages.append(["type": "screen.stop"]) }
        messages.append(["type": "session.leave"])
        return messages
    }
}

/// 40 ms of interleaved 48 kHz stereo signed 16-bit little-endian PCM.
struct LivePackets {
    static let payload = 1_920 * 2 * 2
    private var pending = Data()
    private var sequence: UInt32 = 0

    mutating func clear() { pending.removeAll(keepingCapacity: true) }

    mutating func append(_ pcm: Data, id: String, emit: (Data) -> Void) {
        guard validID(id), pcm.count % 4 == 0 else { return }
        pending.append(pcm)
        while pending.count >= Self.payload {
            var packet = Data("NCL1".utf8)
            packet.reserveCapacity(52 + Self.payload)
            packet.append(contentsOf: id.utf8)
            withUnsafeBytes(of: sequence.bigEndian) { packet.append(contentsOf: $0) }
            packet.append(Data(count: 8)) // the host supplies the final playAt
            packet.append(pending.prefix(Self.payload))
            pending.removeFirst(Self.payload)
            sequence &+= 1
            emit(packet)
        }
    }
}
