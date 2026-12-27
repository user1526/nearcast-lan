import Combine
import CoreGraphics
import Foundation
import ImageIO

@MainActor
final class CastModel: ObservableObject {
    @Published var address = ""
    @Published var code = ""
    @Published var mode = CastMode.screen
    @Published var privacy = Privacy.full
    @Published private(set) var notice: String?
    @Published private(set) var working = false
    @Published private(set) var deadline: Date?
    @Published private(set) var broadcast: BroadcastStatus?
    @Published private(set) var statusLost = false
    @Published private(set) var preview: CGImage?
    @Published private(set) var page = 1
    @Published private(set) var presenting = false
    @Published private(set) var connected = false
    private var nonce: UUID?
    private var slides: Slides?
    private var jpeg: Data?
    private var presenter: CastConnection?
    private var lastFrame = Date.distantPast
    private var pairing: Task<Void, Never>?
    private var foreground = true

    init() {
        try? LaunchStore.shared().disarm()
        refresh()
    }

    var pages: Int { slides?.pageCount ?? 1 }
    var locked: Bool { working || deadline != nil || broadcast != nil || presenting }
    var targetAddress: RoomAddress? { try? RoomAddress.manual(address) }
    var mayPrepare: Bool {
        !locked && code.utf8.count == 6 && code.utf8.allSatisfy { (48...57).contains($0) }
            && targetAddress != nil && (mode != .document || jpeg != nil)
    }

    var confirmationMessage: String {
        let origin = targetAddress?.origin ?? address
        var lines = [origin, mode.rawValue, explanation]
        if mode.video && mode != .document && privacy == .full {
            lines.append("当前分享整个屏幕，没有遮挡或裁剪。")
        }
        if origin.hasPrefix("http://") {
            lines.append("HTTP 连接没有加密，请确认局域网可信。")
        }
        return lines.joined(separator: "\n")
    }

    var explanation: String {
        switch mode {
        case .document: return "只发送下方预览和之后主动翻到的页面。其他 App、通知和声音不会发送。"
        case .audio: return "系统仍需确认广播。只发送应用声音，忽略所有画面和麦克风。切换 App 可能改变声音来源。"
        case .screen: return "系统广播可能显示其他 App、通知和键盘。只发送画面，建议先开启专注模式。"
        case .both: return "房间成员可以分别观看画面和收听应用声音。切换 App 后的内容和通知也可能被分享。"
        }
    }

    func open(_ url: URL) {
        guard !locked else { return }
        code = ""
        do {
            let link = try RoomAddress.fromLink(url)
            address = link.address.display
            mode = link.mode
            notice = "地址来自网页，请与房间主机核对后再输入配对码。"
        } catch {
            address = ""
            notice = CastError.endpoint.rawValue
        }
    }

    func select(_ result: Result<URL, Error>) {
        guard !locked, case .success(let url) = result else { return }
        notice = nil
        preview = nil
        jpeg = nil
        slides = nil
        working = true
        Task {
            do {
                let document = try await Task.detached(priority: .userInitiated) { try Slides(url: url) }.value
                slides = document
                page = 1
                try drawPage(1)
            } catch { notice = CastError.document.rawValue }
            working = false
        }
    }

    private func drawPage(_ index: Int) throws {
        guard let data = try slides?.render(page: index),
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { throw CastError.document }
        page = index
        preview = image
        jpeg = data
        lastFrame = .distantPast
        refresh()
    }

    func turn(_ offset: Int) {
        do { try drawPage(page + offset) }
        catch {
            stopPresentation()
            notice = CastError.document.rawValue
        }
    }

    /// Only called by the positive action in the confirmation alert.
    func prepare() {
        guard mayPrepare, foreground, let target = targetAddress else { return }
        let selected = mode
        let pin = code
        let masks = privacy
        working = true
        code = ""
        notice = nil
        pairing = Task {
            defer { working = false; pairing = nil }
            do {
                let identity = try await pair(address: target, code: pin)
                guard !Task.isCancelled, foreground else { throw CastError.cancelled }
                if selected == .document {
                    startPresentation(address: target, identity: identity)
                } else {
                    let plan = SharePlan(address: target, identity: identity, mode: selected, privacy: masks)
                    try LaunchStore.shared().arm(plan)
                    nonce = plan.nonce
                    deadline = plan.issued.addingTimeInterval(SharePlan.lifetime)
                }
            } catch {
                notice = (error as? CastError ?? .access).rawValue
            }
        }
    }

    func setForeground(_ visible: Bool) {
        foreground = visible
        if visible { refresh() }
        else {
            pairing?.cancel()
            stopPresentation()
            code = ""
        }
    }

    func refresh() {
        if presenting {
            if foreground, connected, let jpeg, Date().timeIntervalSince(lastFrame) >= 1.5 {
                presenter?.video { jpeg }
                lastFrame = Date()
            }
            return
        }
        guard let store = try? LaunchStore.shared() else { return }
        let status = store.readStatus()
        if let status, status.active, nonce == nil || nonce == status.nonce {
            if broadcast?.date != status.date { broadcast = status }
            if statusLost { statusLost = false; notice = nil }
            nonce = status.nonce
            if deadline != nil { deadline = nil }
            return
        }
        if let status, status.nonce == nonce, status.phase == .ended {
            notice = status.error?.rawValue ?? "本次广播已结束。"
            statusLost = false
            broadcast = nil
            nonce = nil
            deadline = nil
        } else if broadcast != nil {
            // Never offer a fresh pairing form while the broadcast may still be running.
            statusLost = true
            notice = "未收到广播状态，请在系统控制中心确认已停止。"
        } else if let deadline, Date() >= deadline {
            cancel()
            notice = CastError.expired.rawValue
        }
    }

    func cancel() {
        guard let nonce else { return }
        do {
            try LaunchStore.shared().cancel(nonce)
            if broadcast == nil {
                deadline = nil
                self.nonce = nil
            } else { notice = "正在请求系统结束广播…" }
        } catch { notice = "请从控制中心停止系统广播。" }
    }

    func acknowledgeStop() {
        guard statusLost else { return }
        statusLost = false
        broadcast = nil
        nonce = nil
        notice = nil
    }

    private func startPresentation(address: RoomAddress, identity: Identity) {
        let run = UUID()
        nonce = run
        presenting = true
        connected = false
        let room = CastConnection(address: address, identity: identity, mode: .document) { [weak self] phase, failure in
            DispatchQueue.main.async {
                guard let self, self.nonce == run else { return }
                if phase == .ended {
                    self.presenter = nil
                    self.nonce = nil
                    self.presenting = false
                    self.connected = false
                    self.notice = failure?.rawValue ?? "演示已结束。"
                } else if phase == .live && !self.connected {
                    self.connected = true
                    self.lastFrame = .distantPast
                    self.refresh()
                }
            }
        }
        presenter = room
        room.start()
    }

    func stopPresentation() {
        guard presenting else { return }
        presenter?.stop()
        connected = false
    }
}
