# 邻享 iPhone 与 iPad 接入规划

**本轮只做设计，暂缓 iOS 开发，不提供 IPA。** 日常控制、传文件和前台收听，优先用 Safari 扫 Windows 或 Mac 主机的房间码。经常使用同一台主机，可以把入口添加到主屏幕。等有真机后，先测网页在哪些场景会中断，再决定是否为锁屏收听开发原生播放器。发送整屏或其他应用的声音单独评估。

本文以邻享 0.7.0 和[房间协议 v3](PROTOCOL.md) 为基线。当前没有 iPhone 或 iPad，以下真机项目均待实测。[历史验证记录](QA.md)中的桌面 WebKit 测试和 Swift 回环测试只能证明相应环境下的行为。

## P0 · 沿用现有网页

### 从主机邀请页加入

手机无需安装邻享 App，也无需开发者账号。首次使用电脑自签的 HTTPS 证书仍需要配置系统信任。

1. 按 [多端使用说明](windows-native-0.7.md)打开 EXE，选「本机开房」，使用局域网 HTTPS 创建房间。M 系列 Mac 可用 [arm64 版](macos-0.7.md) 创建房间，选择浏览器打开控制台。在「邀请设备」选与手机同网的私网 IPv4。手机和电脑应能互访，留意访客 Wi-Fi 隔离。请保持主机运行。
2. 首次使用内建证书时，在主机展开「邀请设备 → 用浏览器加入 → 仅浏览器需要的证书安装步骤」，只传输公开的 `Nearcast-LAN.cer`。通过可信渠道核对收到的证书与此处公开根证书的完整 SHA-256 指纹。原生应用使用的主机服务证书指纹另列。手机无法显示完整指纹时，可先在文件所在目录用 PowerShell 执行 `Get-FileHash -Algorithm SHA256 -LiteralPath .\Nearcast-LAN.cer`，比对时忽略指纹中的分隔符，再通过当面可确认的方式传送同一份文件。备用 HTTP 码仅供下载证书，不能用于配对，也不能单独证明证书来源。
3. 仅在自己管理的设备上安装已核验的证书描述文件，再到「设置 → 通用 → 关于本机 → 证书信任设置」开启对应根证书的完全信任。该信任会影响系统，停用后移除。若来源不明、指纹不符或地址不匹配，停止连接。受管理设备可请管理员配置覆盖访问 IP 的受信任证书。详见[邻享 HTTPS 说明](HTTPS.md)和 [Apple 证书信任说明](https://support.apple.com/zh-cn/102390)。
4. 返回**房间二维码**，用系统相机扫码后在 Safari 打开，或输入主机显示的完整地址，例如 `https://192.168.1.8:4777`。确认无证书警告，再输入设备名和单独显示的六位码，保留开头的零。手机以访客身份加入，锁房、移出成员和换码由主机操作。
5. 常用时点 Safari 的「分享 → 添加到主屏幕」。若有「作为网页 App 打开」可开启。图标仍需访问运行中的主机，换地址后重新扫码并更新图标。首次从图标进入可能需要重新配对，避免同时从两个入口播放。参见 [Apple 主屏幕操作指南](https://support.apple.com/zh-cn/guide/iphone/iphea86e5236/ios)。

「记住此设备」由本人选择。相同 HTTPS 地址下按主机返回的有效期恢复，主机允许时可选 30 天或永久。局域网 HTTP 只在本次开房有效，且配对码和内容可能被同网设备读取或篡改。关闭页面不会主动撤销授权。取消记住、主动退出、被移出或主机手动换码会撤销相应授权。换码时已在线会话可继续。

### 在手机上能做什么

- **控制与收听。** 在「音频同播」管理列表、选曲、跳转和同步播放。只想用手机遥控时，先在需要出声的设备点「加入同播」，再用手机点「同步播放」。若还没有设备收听，发起播放的手机会尝试加入。房间的「暂停同播」影响所有参与者。听电脑实时声音时，由电脑先共享，再在手机的「应用声音」选对应来源点「收听」。
- **共享与观看。** 在「共享空间」发文字、选文件或下载。浏览器可展示用户确认后的遮挡图片。接收投屏时按发送路径分别验证直连与 JPEG 中转。中转画面没有内嵌声音，需另收听同一发布者的音源。电影在显示画面的设备选片，手机在「邻享观影」中选择左声道、右声道或立体声并加入收听，声道分配独立于音乐的「音箱组」。
- **后台限制。** 以主动点按、前台收听为基线。锁屏、切到其他应用或来电可能使网页音频或网络中断。主屏幕入口也有这项限制。当手机只作为音箱时，系统暂停控制本机收听。若手机正发送音乐同播，暂停本机收听将结束该路分享。回到页面后按提示点「恢复本机收听」「重新加入」或「恢复收听」，核对是否跟上当前进度。参见 [WebKit 后台行为说明](https://webkit.org/blog/8970/how-web-content-can-affect-power-usage/)和[网页播放实现](../client/audio/playback-session.ts)。

### 外接音箱与校准

在「设置 → 蓝牙」配对，再在播放时从控制中心选输出。小爱音箱需先确认该型号支持蓝牙音频输入。在「音频同播 → 音箱组」调低音量，点「本机试音」逐只确认。房间成员数、蓝牙配对记录和 BLE 电量均不能证明音箱正在出声。参见 [Apple 音频输出指南](https://support.apple.com/zh-cn/guide/iphone/iph01b6ea9a3/ios)。

系统只能输出一路时，让手机与另一台入房设备各连一只音箱，分别选「左前」「右前」。系统只提供组合输出时按一组校准。支持[声道分配](../client/ui/speakers.tsx)的房间可以在用户授权后由主机代选声道，输出、音量和是否收听仍由本机决定。后置效果来自立体声差分，单声道素材可能无声，不能还原独立 5.1 声道。

播放列表和应用声音各自微调，出声晚就调低，早就调高。投屏另调公共缓冲、声音和画面。换音箱后重新试音。沿用[三类时间设置](native-requirements.md)的 ±50 毫秒、±1 秒和归零操作，步长不能代表实际声学精度。

## P1 · 原生访客与锁屏收听方案

拿到真机后先复测 P0。若持续锁屏收听是明确需求，优先开发原生访客与播放器。主机由 Windows、Mac 或网页主机承担。首页支持扫码和手填，显示目标地址、连接状态、忘记设备与退出入口。播放页把「本机收听」和「房间播放」分开，锁屏只提供本机操作。文件由用户选择和确认保存。

原生客户端和第三方客户端都按[开放协议](PROTOCOL.md)接入，以[共享类型与校验](../shared/protocol.ts)为准。

1. 在前台发起局域网访问并解释用途，拒绝时保留重试入口。使用系统证书校验，拒绝跨来源跳转。先读 `GET /api/info`，确认版本为 3。原生 HTTP 请求带 `X-Nearcast: 1`。新访客用 `POST /api/join`，本人选择记住且凭据有效时用 `POST /api/device`。凭据按主机隔离，邀请地址与日志不含配对码、令牌或设备凭据。
2. 连接同源 `/ws`，带匹配的 `Origin`，5 秒内发送 `session.hello`，等 `room.state` 确认身份。同一令牌仅保持一条活动连接。播放列表操作带当前 `revision`，冲突时刷新再确认。只在主机声明 `speakers` 能力后发送 `speaker.configure`。新增必填字段或改变帧语义须升级协议。
3. 播放器自己维护实时连接、下载和排程，避免依赖后台网页定时器。用 `clock.ping` 与 `clock.pong` 校时，按房间锚点播放列表。实时声音通过 `live.listen` 单独订阅，按 [NCL1](../shared/live.ts) 的 `playAt - live.leadMs + 本路目标缓冲` 安排每个 40 毫秒的 PCM 包，再扣除本机输出提前量。`music:true` 默认目标为 1000 ms。观影另按 [NCC1 协议](PROTOCOL.md) 匹配片源和播放代次，跳转后不得沿用旧帧。重连或更换输出时重新对时，丢弃过期排程。接管前停止网页同路输出，避免重音。
4. 实际播放时启用 [AVAudioSession 播放类别与后台音频模式](https://developer.apple.com/documentation/avfaudio/avaudiosession/category-swift.struct/playback)，接入系统媒体控制。按 [Apple 路由变更指引](https://developer.apple.com/documentation/avfaudio/responding-to-audio-route-changes)检查当前输出，耳机断连先暂停本机，避免意外外放。来电结束后尊重此前的暂停选择。停止收听后释放音频会话，主动退出再清订阅并发送 `session.leave`。

## P2 · 屏幕与应用声音发送方案

[现有 iOS 工程](ios.md)面向 iOS / iPadOS 16.0 起的发送端，包含 SwiftUI 应用和 ReplayKit 广播上传扩展。部署目标只说明工程设置。尚未完成签名真机验证，也没有可供安装的完整房间客户端。网页中的「打开 iOS 发送端」只会尝试唤起已安装的应用。

- **先验证系统支持。** Apple 已将 [RPBroadcastSampleHandler](https://developer.apple.com/documentation/replaykit/rpbroadcastsamplehandler) 标为弃用。旧系统按现有工程验证，两目标由同一团队签名，加入同一 [App Group](https://developer.apple.com/documentation/xcode/configuring-app-groups)。新系统优先评估 [ScreenCaptureKit](https://developer.apple.com/documentation/screencapturekit) 的系统选择器与后台采集。[Apple 的 iOS 示例](https://developer.apple.com/documentation/screencapturekit/capturing-screen-content-on-ios)要求 iOS 27 或更高版本。分支按实际 SDK 和真机能力启用，不支持时隐藏采集入口。
- **每次确认范围。** 优先提供只发送所选图片或 PDF 当前页的演示。需要系统广播时，明确区分仅画面、仅应用声音、画面加声音，提示切换应用可能带出通知或其他内容。现有扩展的启动授权仅可使用一次，50 秒后失效。用户仍须在系统面板确认。扩展按所选模式处理画面和应用声音（`.audioApp`），忽略麦克风。不能承诺任选第三方应用独立采音，受保护内容可能无信号。
- **独立发布与撤销。** 现有发送端另行配对，额外占用房间 16 席中的 1 席。确认房间授权后才发布 JPEG 中转画面和独立音源。中转上限 5 帧/秒，同一发布者的配套声音被订阅时，画面基准加 1500 毫秒。停止、失去授权或断线后结束发送，恢复收听不恢复采集。停止独立发送会话应保留另一席的控制和收听。

## 如何分发

**目前可以从 Safari 加入。自用原生收听版建议在 M 系列 Mac 上用 Xcode 安装，邀请亲友用 TestFlight。** 0.7.0 的 Mac 包不能安装到 iPhone。仓库[现有 iOS 工程](ios.md)以投屏发送为主，广播扩展依赖 App Group。后续优先设计独立收听目标，保留配对、校时、音乐和观影收听、耳机保护与媒体控制，避免引入广播扩展及其共享容器。

### 用电脑安装

- **一台自用 iPhone。** 等收听目标实现后，用 Mac 的 Xcode 选择个人团队和连接的 iPhone，按提示配对并确认[开发者模式](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device/)，再编译运行。[免费个人团队](https://developer.apple.com/help/account/basics/about-your-developer-account)的描述文件 7 天到期，要重新构建安装。现有双目标工程依赖的权限仍要另行验证。
- **几台固定设备。** 付费开发团队可先[登记设备](https://developer.apple.com/cn/help/account/devices/devices-overview)，导出签名匹配的 Ad Hoc IPA，再通过 [Mac 上的 Apple Configurator](https://developer.apple.com/documentation/xcode/distributing-apps-to-your-development-devices) 安装。换手机或描述文件失效时需要重新检查授权。
- **只有 Windows。** [iTunes 文件共享](https://support.apple.com/zh-cn/120403)可以传文件，无法为邻享签发开发描述文件。有合适的 iOS 构建时，可评估第三方 [AltStore Classic 与 AltServer](https://faq.altstore.io/altstore-classic/how-to-install-altstore-windows)。iTunes 和 iCloud 在此用于设备连接等功能。免费方案需[每 7 天刷新](https://faq.altstore.io/altstore-classic/your-altstore)，扩展和权限仍要单独验证。不要把 Apple 账号、验证码和证书交给陌生代签服务。
- **不想定期连接电脑。** 开发团队维护 TestFlight 测试包，接收者用手机接受邀请、安装和更新。长期稳定分发再考虑 App Store。

### 批量分发

仅把 IPA 放到 Windows 主机供下载，普通用户无法凭文件完成通用安装。Apple 的[替代分发方式](https://support.apple.com/zh-cn/118110)有地区、账户及公证等条件。[轻 App 不能执行本地网络操作](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy)，无法承担这里的局域网客户端。

| 用途               | 可行路径和门槛                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 个人开发测试       | 使用 Mac、完整 Xcode 和真机。免费[私人团队](https://developer.apple.com/cn/help/account/basics/about-your-developer-account)需要定期重新预置，还需核对扩展能力。[Ad Hoc](https://developer.apple.com/cn/help/account/provisioning-profiles/create-an-ad-hoc-provisioning-profile/) 需要分发证书、预置描述文件和预先注册的设备。                                                                  |
| 邀请少量用户       | 加入 [Apple Developer Program](https://developer.apple.com/cn/programs/)，标准年费 99 美元。将签名构建上传到 App Store Connect，通过 [TestFlight](https://developer.apple.com/cn/testflight/) 邀请。外部测试首个构建须通过 Beta 审核，测试者安装 TestFlight 接受邀请。[每个构建最多测试 90 天](https://developer.apple.com/cn/help/app-store-connect/test-a-beta-version/testflight-overview/)。 |
| 长期提供给普通用户 | 提交 App Store 审核。准备可复现的 Windows 开房与配对说明、样例数据、审核可访问的演示环境及隐私说明。按 [App 审核指南](https://developer.apple.com/cn/app-store/review/guidelines/)核对最小功能、后台播放用途、录屏同意与指示。仅包装网页有审核风险。                                                                                                                                             |
| 正式版面向限定受众 | 如确有适用场景，提交正式版审核并另行申请[非公开 App 分发](https://developer.apple.com/cn/support/unlisted-app-distribution/)。获批后通过 App Store 直链获取，不出现在搜索结果中。链接可被转发，仍须房间配对。Beta 版不适用。                                                                                                                                                                     |

## 真机验收与下一步决策

以下各项均待实测。记录设备型号、系统版本、入口、Windows 版本与邻享版本、音箱型号和实际输出。分别标记通过、受限或失败。Safari 与主屏幕入口分开记录，不能用模拟浏览器代替。测试文件使用自制语音或测试脉冲，截图遮盖配对信息。

| 阶段          | 实测操作                                                                                     | 判断依据                                                                                                                       |
| ------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| P0 接入       | 首次核对证书，扫码输入含前导零的码。从主屏幕重开，再试错误证书、锁房、移出和换码             | 正确地址能加入，错误证书停止连接。锁房拒绝新配对，旧授权撤销后不能自动入房。记录入口间是否需重新配对。                         |
| P0 控制与共享 | 电视先收听，手机选曲、跳转、暂停，随后手机加入。双向发送文字和中文名文件。分别观看直连和中转 | 电视响应控制，手机加入后跟上当前进度。文件逐字节一致。两种观看方式分别记录画面和声音来源。                                     |
| P0 音箱       | 两台设备各接一只音箱，试左右声道，换输出再校准。开始和 10 分钟后在固定位置录制同一组脉冲     | 按实际出声数量登记，左右与设置一致。记录校准前后实声时差和漂移，某一路断开不影响其余设备。                                     |
| P0 与 P1 后台 | 分别播放列表和实时声音，每路锁屏至少 2 分钟，再试系统暂停、继续、来电及短暂断网              | 其他设备进度不受本机暂停影响，恢复后不重音、不重放旧帧。记录中断时长和人工恢复步骤。网页中断标为受限，原生后台目标需连续出声。 |
| P1 协议       | 试权限拒绝与恢复、错误版本、重复令牌、过期列表版本、主机重启                                 | 拒绝后可重试。错误版本停止，重复令牌不抢占，列表冲突按新快照处理，重开后不沿用旧排程。                                         |
| P2 采集       | 逐项试演示、纯画面、纯应用声音和双路广播，再试取消、超时、后台、撤销和断网                   | 确认前零发送，演示只发当前页，纯声音无画面，所有模式无麦克风声。停止后释放发送席位，重连不自动广播。                           |

如果网页已覆盖日常需求，可停在 P0。锁屏稳定性和跨应用分享分别按 P1、P2 决定是否开发。对外发布前，需在拟支持的系统版本上重跑相应用例，并把实测限制写进发布说明。
