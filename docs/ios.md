# iOS 投屏与应用声音

[邻享投屏 Xcode 工程](../native/ios/Nearcast.xcodeproj)包含一个 SwiftUI 前台应用和一个 ReplayKit 广播上传扩展。部署目标为 iOS / iPadOS 16.0。安装到手机需要完整 Xcode、开发团队签名和两个目标共用的 App Group。仓库提供源码，尚未在签名真机上运行。

## 选择分享范围

| 方式           | 观看端收到的内容                                    | 适合的场景                                           |
| -------------- | --------------------------------------------------- | ---------------------------------------------------- |
| 仅屏幕         | 经过遮挡和裁剪的系统广播画面，可选择显示全屏        | 跨应用操作演示                                       |
| 屏幕和应用声音 | 独立的 JPEG 画面与一条应用声音源                    | 房间成员按需分别观看、收听                           |
| 仅应用声音     | 只发送 ReplayKit 提供的应用音频。视频样本直接丢弃   | 音频经局域网转发，不占用房间画面                     |
| 仅本应用演示   | 用户自行选择的图片或 PDF 当前页，主动翻页才切换内容 | 隐私优先的文档演示。此路径不启动系统广播，不发送声音 |

**需要避免分享通知、键盘或其他 App 时，推荐选择「仅本应用演示」。** 应用在本地渲染当前页，发送和预览使用相同的 JPEG。未选择的文件、PDF 其他页面和原始文件均不会随当前页发出。切到后台会停止演示。当前支持 64 MiB 以内、系统可以解码的单张图片或未加密 PDF。

系统广播可能包含切换应用后的画面与声音。ReplayKit 提供的应用信息描述广播中打开的第一个应用，无法据此判断每一帧所属的 App。当前工程不提供锁定任意第三方应用的选择器。Apple 新的 iOS ScreenCaptureKit 示例也把整屏与当前应用内采集分开说明。[ReplayKit 应用信息](https://developer.apple.com/documentation/replaykit/rpbroadcastsamplehandler/broadcastannotated%28withapplicationinfo%3A%29) · [Apple 的 iOS 屏幕采集示例](https://developer.apple.com/documentation/screencapturekit/capturing-screen-content-on-ios)

## 安装到开发设备

1. 在 Mac 安装完整 Xcode，打开 `native/ios/Nearcast.xcodeproj`，选择共享的 `Nearcast` Scheme。工程不依赖第三方 Swift 库。
2. 在 [Config.xcconfig](../native/ios/Config.xcconfig) 中把 `NEARCAST_BASE_ID` 改为团队可用的反向域名标识。主应用使用此标识，扩展自动追加 `.broadcast`。两个目标的 Signing & Capabilities 要选择同一团队。
3. 注册一个 App Group，默认名称为 `group.` 后接上面的主应用标识。若已有分组，可直接修改 `NEARCAST_GROUP`。两个目标的 App Groups 能力、共享的 [Nearcast.entitlements](../native/ios/Nearcast.entitlements) 和两个 Info.plist 中的 `NearcastGroup` 必须解析到同一个分组。[Apple 的 App Groups 配置说明](https://developer.apple.com/documentation/xcode/configuring-app-groups)
4. 连接 iPhone 或 iPad，按 Xcode 的签名与设备提示安装。运行主应用。完整安装应同时包含 `NearcastBroadcast.appex`。
5. 电脑用默认启动器开启 HTTPS 局域网房间，也可在完整源码包根目录执行 `npm run lan:https`，打开「邀请设备」。首次使用请在电脑上展开「手机首次配置 HTTPS」，核对并信任这台主机的公开证书。手机与电脑连入同一可信网络。电脑只监听本机回环地址时，手机无法加入。

使用完整 Xcode 时可先做一次不签名的 iOS SDK 编译，再通过 Xcode 安装真机。

```sh
xcodebuild -project native/ios/Nearcast.xcodeproj -scheme Nearcast \
  -configuration Debug -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build
```

## 发起和停止

1. 在应用中填写电脑显示的地址和六位配对码。发送端单独占一个房间名额，网页已经入房的手机也要再配对一次。若房间锁定或已满，请让主机解锁或释放一个席位。建议按电脑提示输入完整地址，由 `http://` 或 `https://` 加局域网 IPv4 和端口组成，例如 `https://192.168.1.8:4777`。在发送端手填 `192.168.1.8` 等同于 `https://192.168.1.8:4777`，也可只填 IP 和端口。显式写协议且省略端口时，HTTP 对应 80，HTTPS 对应 443。浏览器唤起链接仍须包含协议，确认弹窗展示实际连接地址。支持私有网段 `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16` 和链路本地网段 `169.254.0.0/16`。不接受公网站点、主机名、账号密码、查询参数或其他路径。
2. 选择分享方式。默认发送完整屏幕，不发送声音。要隐藏部分画面，可点「恢复隐私遮挡」挡住顶部 10% 与底部 7%。可单独控制，也可点击「显示完整画面」。每一边还可向内裁掉 0–40%，步长 1%。示意图的彩色区域会发送。遮挡按画面比例计算，无法识别通知的实际位置。演示前请开启专注模式并检查画面。
3. 点击「检查并确认分享」，核对目标地址和可见范围。第一次配对会由前台应用访问本地网络，请按系统提示授权。拒绝过权限时，到系统的「隐私与安全性 → 本地网络」检查邻享。Apple 说明后台扩展发起的首次访问可能无法弹出权限提示，因此配对留在前台完成。[Apple 本地网络隐私说明](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy)
4. 文档模式确认后即可演示。其余模式需要在 50 秒内点系统广播按钮，选择「邻享广播」并确认开始。只发应用声音时，仍需要系统广播授权。系统选择器隐藏麦克风按钮，扩展只处理 `.audioApp`，所有麦克风样本都会被忽略。[系统广播选择器](https://developer.apple.com/documentation/replaykit/rpsystembroadcastpickerview) · [应用音频样本](https://developer.apple.com/documentation/replaykit/rpsamplebuffertype/audioapp)
5. 观看者在「屏幕共享」点击「观看屏幕」。需要声音时，在「来自同一设备的声音」找到「iPhone 应用声音」，点击「收听」。仅分享应用声音时，从「音频同播 → 应用声音」收听。JPEG 不内嵌音轨，收听同设备的独立音源后，画面按主机时间加 1500 ms 对齐声音。可在接收端的「本机音画调节」继续微调。中转最多每秒 5 帧，无法保证逐帧声画同步。受保护的内容或应用也可能没有可用的画面或声音。
6. 从系统状态栏或控制中心停止广播，也可回到邻享点击「请求停止广播」。应用每半秒检查一次本机的停止请求。若应用提示状态中断，请先在控制中心确认广播已关闭。主机结束共享、房间撤销授权或连接断开后不会自动恢复。重新发起需要再次配对和确认。

普通 HTTP 下配对码、令牌、画面与声音未经 TLS 加密。请只连接可信房间。HTTPS 使用系统的证书验证，证书需要受设备信任且包含房间 IP。应用拒绝重定向，未设置全局 ATS 放行。iOS 的本地网络和指定私网段例外见 [ATS 本地网络配置](https://developer.apple.com/documentation/bundleresources/information-property-list/nsapptransportsecurity/nsallowslocalnetworking) 与 [例外地址配置](https://developer.apple.com/documentation/bundleresources/information-property-list/nsapptransportsecurity/nsexceptiondomains)。

## 网页唤醒

网页可以打开已安装的应用。以下示例使用相同房间，分别预选画面或应用声音。

```text
nearcast://join?address=https%3A%2F%2F192.168.1.8%3A4777&mode=screen
nearcast://join?address=https%3A%2F%2F192.168.1.8%3A4777&mode=audio
```

`mode` 可省略。只接受一个 `address` 和可选的一个 `mode`。不把配对码、令牌或文件路径放入链接。处理链接只预填地址与方式，清除旧配对码。正在共享时忽略新的唤醒请求。用户仍需手动输入配对码并确认范围。

## 实现和扩展入口

- [前台控制器](../native/ios/App/CastModel.swift)通过 `POST /api/join` 配对。配对码只留在内存中。授权后，应用把本次身份和选项以受完整文件保护的短时授权文件放进 App Group 的缓存目录。扩展先原子重命名再打开并删除文件，二次调用、过期或取消均拒绝。[授权交接实现](../native/ios/Shared/LaunchStore.swift)
- [ReplayKit 扩展](../native/ios/Broadcast/SampleHandler.swift)同步读取当前回调内的样本，不把系统样本缓冲保留到回调外。暂停时中断在途画面、清掉未成包的 PCM 和转换器状态。若暂停期间主机回收音频源，本次分享也随即结束。[Apple 样本处理约束](https://developer.apple.com/documentation/replaykit/rpbroadcastsamplehandler/processsamplebuffer%28_%3Awith%3A%29)
- [房间连接](../native/ios/Shared/Transport.swift)使用同源 WebSocket，携带与主机匹配的 Origin。握手遵循 协议第 3 版（完整源码包中的 `shared/protocol.ts`）。视频和音频分别申请授权，房间快照确认请求的所有通道后才发送媒体。身份、画面所属者、中转标识或授权改变时停止。停止时尝试发出 `live.stop`、`screen.stop` 和 `session.leave`，断线后主机也会释放相应占用。
- [画面编码](../native/ios/Shared/FrameEncoder.swift)按 ReplayKit 标注方向转正，先遮挡，再向内裁剪和缩放。每帧最多 1280×720 或 720×1280、512 KiB。每 200 ms 最多发起一次 JPEG 上传，忙时跳过新画面。应用内演示复用该编码器，预览只取自 [Slides.swift](../native/ios/App/Slides.swift) 的本地渲染结果。
- [声音转换](../native/ios/Broadcast/AppAudio.swift)用 AVAudioConverter 将系统提供的单声道或双声道 PCM 转为 48 kHz、双声道交错 PCM16LE。[封包逻辑](../native/ios/Shared/Protocol.swift)对应 实时声音协议（完整源码包中的 `shared/live.ts`）。每 40 ms 一包，NCL1 头 52 字节加 7680 字节数据，主机填写播放时间。最多保留 4 个在途音频包，拥塞时丢弃旧时间段。
- 当前广播采集使用 ReplayKit。若为较新的 iOS 单独接入 [ScreenCaptureKit](https://developer.apple.com/documentation/screencapturekit)，可复用授权后的房间连接、画面编码和 PCM 链路。需要另外验证相应 SDK 的选择器、后台模式和权限。

## 验证和真机清单

下列命令需要完整源码包。在 macOS 上安装 Command Line Tools 或 Xcode，准备好项目 Node 依赖后运行。第二条包含第一条的检查，并启动一次性回环房间。

```sh
node native/ios/Tests/check.mjs
node native/ios/Tests/check.mjs --loopback
```

验收脚本核对工程、Scheme、权限、扩展嵌入、iOS 目标语法及 macOS SDK 可编译的 Swift 部分。它仅使用临时生成的测试画面、双页 PDF 和合成 PCM。若独立 Command Line Tools 同时包含两个内容相同的 SwiftBridging 声明，测试使用临时编译器映射消除重复，系统文件不变。

本机首轮实测中，Swift 发送端与 Node 房间的双路测试收到 7 帧 JPEG 和 32 个音频包，纯声音为 0 帧和 30 包，文档通路为 6 帧和 0 包。测试也验证了暂停恢复、主机撤销、停止释放、44.1 kHz 单声道重采样、遮挡像素、旋转裁剪和 TypeScript 对 Swift 封包的解析。帧数取决于测试持续时间和调度。

当前开发环境仅有 macOS Command Line Tools，尚未完成 iOS SDK 链接、开发者签名、App Group 与系统选择器联调。真机发布前请完成以下验收。

- 首次局域网权限允许、拒绝和再次授权，检查 HTTP 与受信任 HTTPS 两条路径。
- 取消确认、超过 50 秒和重复启动时不发送媒体。直接从控制中心启动且没有有效授权时，扩展应拒绝本次广播。
- 对照竖屏、横屏、分屏和通知弹出的实际画面，检查遮挡范围、图像方向与系统停止操作。
- 分别验证纯画面、纯应用声音、两路同时发送、没有声音的应用以及长时间暂停。核对断网或主机停止后不自动续传。
- 在本应用演示中翻页、切后台、重新进入房间，确认未发送其他页面、通知或手机麦克风声音。
