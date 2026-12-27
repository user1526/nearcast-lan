import Foundation

struct BroadcastStatus: Codable {
    enum Phase: String, Codable {
        case preparing = "正在连接房间"
        case live = "正在共享"
        case paused = "已暂停"
        case ended = "已结束"
    }
    let nonce: UUID
    let phase: Phase
    let date: Date
    let mode: CastMode
    let error: CastError?

    var active: Bool {
        phase != .ended && (0..<15).contains(Date().timeIntervalSince(date))
    }
}

/// Only the app and its signed upload extension have access to this container.
/// Pairing codes never reach disk. Only an unconsumed, expiring ticket holds a token.
struct LaunchStore {
    private let folder: URL
    private var pending: URL { folder.appendingPathComponent("pending.json") }
    private var status: URL { folder.appendingPathComponent("status.json") }
    private var stop: URL { folder.appendingPathComponent("stop") }

    static func shared() throws -> LaunchStore {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "NearcastGroup") as? String,
              group.hasPrefix("group."),
              let root = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
        else { throw CastError.group }
        return try LaunchStore(folder: root.appendingPathComponent("Library/Caches/Broadcast", isDirectory: true))
    }

    init(folder: URL) throws {
        self.folder = folder
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        } catch { throw CastError.group }
    }

    private func write(_ data: Data, to file: URL) throws {
        #if os(iOS)
        try data.write(to: file, options: [.atomic, .completeFileProtection])
        #else
        try data.write(to: file, options: .atomic)
        #endif
    }

    func arm(_ plan: SharePlan) throws {
        _ = try plan.validate()
        guard readStatus()?.active != true else { throw CastError.occupied }
        do {
            try write(JSONEncoder().encode(plan), to: pending)
        } catch { throw CastError.group }
    }

    /// Rename before reading: two extension launches cannot consume one approval.
    func take() throws -> SharePlan {
        let claim = folder.appendingPathComponent(UUID().uuidString + ".claim")
        try FileManager.default.moveItem(at: pending, to: claim)
        defer { try? FileManager.default.removeItem(at: claim) }
        let handle = try FileHandle(forReadingFrom: claim)
        defer { try? handle.close() }
        try FileManager.default.removeItem(at: claim)
        guard let bytes = try handle.read(upToCount: 4097), bytes.count <= 4096 else { throw CastError.expired }
        let plan = try JSONDecoder().decode(SharePlan.self, from: bytes)
        _ = try plan.validate()
        guard !cancelled(plan.nonce) else { throw CastError.cancelled }
        return plan
    }

    func cancel(_ nonce: UUID) throws {
        try write(Data(nonce.uuidString.utf8), to: stop)
        try? FileManager.default.removeItem(at: pending)
    }

    func cancelled(_ nonce: UUID) -> Bool {
        (try? Data(contentsOf: stop)) == Data(nonce.uuidString.utf8)
    }

    /// A fresh app launch cannot inherit a pending confirmation from an earlier process.
    func disarm() {
        try? FileManager.default.removeItem(at: pending)
        let files = try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
        for file in files ?? [] where file.pathExtension == "claim" {
            try? FileManager.default.removeItem(at: file)
        }
    }

    func publish(_ state: BroadcastStatus) throws {
        try write(JSONEncoder().encode(state), to: status)
    }

    func readStatus() -> BroadcastStatus? {
        guard let data = try? Data(contentsOf: status) else { return nil }
        return try? JSONDecoder().decode(BroadcastStatus.self, from: data)
    }
}
