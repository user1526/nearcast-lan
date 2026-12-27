import Combine
import SwiftUI
import UniformTypeIdentifiers
#if os(iOS)
import ReplayKit
import UIKit
#endif

@main
struct NearcastApp: App {
    var body: some Scene {
        WindowGroup { CastPage() }
    }
}

private struct CastPage: View {
    @Environment(\.scenePhase) private var scene
    @StateObject private var model = CastModel()
    @State private var confirming = false
    @State private var pickingFile = false
    private let tick = Timer.publish(every: 0.5, on: .main, in: .common).autoconnect()

    var body: some View {
        NavigationStack {
            Form {
                if let active = model.broadcast {
                    Section("系统广播") {
                        Label(active.phase.rawValue + " · " + active.mode.rawValue, systemImage: "record.circle")
                            .foregroundStyle(.red)
                        Text("可通过系统状态栏或控制中心的录屏按钮停止。")
                        Button("请求停止广播", role: .destructive) { model.cancel() }
                        if model.statusLost {
                            Button("我已在系统中确认停止") { model.acknowledgeStop() }
                        }
                    }
                } else if let deadline = model.deadline {
                    Section("在系统中确认") {
                        Label("已准备 · " + model.mode.rawValue, systemImage: "checkmark.circle")
                        Text(model.explanation)
                        Text("请在倒计时结束前点击下方广播按钮，选择邻享并确认开始直播。")
                        HStack {
                            #if os(iOS)
                            SystemPicker().frame(width: 58, height: 58).background(.thinMaterial, in: Circle())
                            #endif
                            Text("剩余时间")
                            Text(deadline, style: .timer).monospacedDigit()
                        }
                        Button("取消本次授权", role: .cancel) { model.cancel() }
                    }
                } else if model.presenting {
                    Section(model.connected ? "正在演示当前页" : "正在连接房间") {
                        pagePreview
                        Text("接收端只看到上方内容。切到后台时演示会停止。")
                        Button("停止演示", role: .destructive) { model.stopPresentation() }
                    }
                } else {
                    setup.disabled(model.working)
                }
                if let notice = model.notice {
                    Section { Label(notice, systemImage: "info.circle").font(.callout) }
                }
            }
            .navigationTitle("邻享投屏")
            .tint(Color(red: 0.08, green: 0.40, blue: 0.32))
            .onAppear { model.refresh() }
            .onReceive(tick) { _ in if scene == .active { model.refresh() } }
            .onChange(of: scene) { next in
                if next == .background { model.setForeground(false) }
                if next == .active { model.setForeground(true) }
            }
            .onOpenURL { url in
                confirming = false
                model.refresh()
                model.open(url)
            }
            .fileImporter(isPresented: $pickingFile, allowedContentTypes: [.pdf, .image]) { result in
                model.select(result)
            }
            .alert("确认分享给房间成员？", isPresented: $confirming) {
                Button("取消", role: .cancel) {}
                Button(model.mode == .document ? "开始演示" : "配对并准备广播") { model.prepare() }
            } message: {
                Text(model.confirmationMessage)
            }
        }
    }

    @ViewBuilder private var setup: some View {
        Section {
            TextField("https://192.168.1.8:4777", text: $model.address)
                .accessibilityLabel("房间地址")
                #if os(iOS)
                .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                #endif
            SecureField("六位配对码", text: $model.code)
                .privacySensitive()
                #if os(iOS)
                .keyboardType(.numberPad)
                #endif
        } header: {
            Label("连接房间", systemImage: "wifi")
        } footer: {
            Text("填写电脑「邀请设备」中的完整地址。只填局域网 IPv4 时，默认使用 HTTPS 和 4777 端口。请核对主机后再配对。")
        }

        Section("分享内容") {
            Picker("方式", selection: $model.mode) {
                ForEach(CastMode.allCases, id: \.self) { mode in Text(mode.rawValue).tag(mode) }
            }
            Text(model.explanation).font(.callout)
            if model.mode == .document {
                Button { pickingFile = true } label: { Label("选择一张图片或 PDF", systemImage: "doc") }
                pagePreview
            }
        }
        if model.mode.video && model.mode != .document { PrivacySettings(settings: $model.privacy) }
        Section {
            if model.working {
                ProgressView("正在准备…")
            } else {
                Button {
                    confirming = true
                } label: {
                    Label("检查并确认分享", systemImage: "rectangle.on.rectangle")
                        .frame(maxWidth: .infinity).padding(.vertical, 4)
                }
                .buttonStyle(.borderedProminent)
                .disabled(!model.mayPrepare)
            }
        } footer: {
            Text("邻享不读取麦克风。系统广播可跨应用显示，无法锁定任意第三方 App。只演示文档时，请选「仅本应用演示」。")
        }
    }

    @ViewBuilder private var pagePreview: some View {
        if let image = model.preview {
            Image(decorative: image, scale: 1, orientation: .up)
                .resizable().scaledToFit().frame(maxWidth: .infinity, maxHeight: 390)
                .accessibilityLabel("将要发送的画面")
            if model.pages > 1 {
                HStack {
                    Button("上一页") { model.turn(-1) }.disabled(model.page == 1)
                    Spacer()
                    Text("\(model.page) / \(model.pages)").monospacedDigit()
                    Spacer()
                    Button("下一页") { model.turn(1) }.disabled(model.page == model.pages)
                }.buttonStyle(.borderless)
            }
        }
    }
}

private struct PrivacySettings: View {
    @Binding var settings: Privacy

    var body: some View {
        Section {
            Toggle("遮挡顶部 10%", isOn: $settings.hideTop)
            Toggle("遮挡底部 7%", isOn: $settings.hideBottom)
            edge("上", $settings.top)
            edge("下", $settings.bottom)
            edge("左", $settings.left)
            edge("右", $settings.right)
            HStack {
                GeometryReader { box in
                    let width = box.size.width / 100
                    let height = box.size.height / 100
                    ZStack(alignment: .topLeading) {
                        RoundedRectangle(cornerRadius: 7).fill(.secondary.opacity(0.15))
                        Rectangle().fill(Color.accentColor)
                            .frame(width: CGFloat(100 - settings.left - settings.right) * width,
                                   height: CGFloat(100 - settings.top - settings.bottom) * height)
                            .offset(x: CGFloat(settings.left) * width, y: CGFloat(settings.top) * height)
                        if settings.hideTop { Rectangle().frame(height: height * 10) }
                        if settings.hideBottom { Rectangle().frame(height: height * 7).offset(y: height * 93) }
                    }
                }.frame(width: 75, height: 126).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 12) {
                    Text("示意图中彩色区域可见").font(.footnote)
                    Button("恢复隐私遮挡") { settings = Privacy() }
                    Button("显示完整画面") { settings = .full }
                }.padding(.leading, 12)
            }.buttonStyle(.borderless)
        } header: {
            Label("隐私与裁剪", systemImage: "crop")
        } footer: {
            Text("按转正后的画面比例遮挡和裁剪。通知可能出现在区域内。旋转屏幕后请留意显示范围。")
        }
    }

    private func edge(_ title: String, _ value: Binding<Int>) -> some View {
        Stepper("裁去\(title)边  \(value.wrappedValue)%", value: value, in: 0...40, step: 1)
    }
}

#if os(iOS)
private struct SystemPicker: UIViewRepresentable {
    func makeUIView(context: Context) -> RPSystemBroadcastPickerView {
        let picker = RPSystemBroadcastPickerView(frame: CGRect(x: 0, y: 0, width: 58, height: 58))
        picker.preferredExtension = Bundle.main.object(forInfoDictionaryKey: "NearcastExtension") as? String
        picker.showsMicrophoneButton = false
        picker.accessibilityLabel = "打开系统广播选择器"
        return picker
    }

    func updateUIView(_ picker: RPSystemBroadcastPickerView, context: Context) {}
}
#endif
