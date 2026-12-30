# 邻享 0.4.0 在 Mac 上的使用与后续计划

**Mac 可以直接用浏览器加入房间，也能装好 Node.js 后用脚本开房。** 本轮没有可拖入「应用程序」的 `.app` 或 Mac 安装包。普通收听、观看和传文件无需录屏权限。首次开房主要处理网络连接和证书，发送画面或应用声音还取决于浏览器支持和本人授权。

## 现在就能用的两种方式

### 只加入已有房间

让 Windows 或另一台电脑先[开启房间](windows.md)。Mac 连入能与主机互访的网络，用浏览器打开「邀请设备」里的完整局域网地址，例如 `https://192.168.1.8:4777`。先按下文核验 HTTPS，再输入设备名和单独显示的六位配对码。收听时点「加入同播」或为指定音源点「收听」。这台 Mac 无需下载邻享、Node.js 或 Xcode。

### 用 Mac 当主机

1. 取本次交付的 `release/Nearcast-0.4.0.zip`。需要同时提供 Android 手机和电视 APK 下载时，取 `Nearcast-mobile-0.4.0.zip`。两个运行包都含网页和主机程序，无需 `npm install`。从可信来源取得压缩包与 `SHA256SUMS-0.4.0.txt`，可在下载目录用 `shasum -a 256 Nearcast-0.4.0.zip` 核对相应文件。校验值只在清单来源可信时有意义。
2. 完整解压到自己的可写目录，保留 `Nearcast` 内的 `app/`、`dist/` 和启动文件。安装适合本机的 [Node.js 24 或更新版本](https://nodejs.org/zh-cn/download)。终端用 `node -v` 核对。内建 HTTPS 签发证书还需能运行 `openssl version` 的 OpenSSL 或兼容的 LibreSSL。已有可信证书时见[自备证书配置](HTTPS.md)。
3. 在「访达」双击 `启动邻享.command` 即开启局域网 HTTPS 房间。保留终端窗口，浏览器未自动打开时使用终端显示的「主机控制台」地址。只想在本机试用，请改用下表的第一条命令。
4. 在「邀请设备」选和手机同网段的地址。结束前保存所需文件，在终端按 `Ctrl+C` 停止服务并清理临时内容。只关网页，房间仍会运行。

**终端启动**时先进入解压出的 `Nearcast` 目录，按目的选一行执行。以下命令使用默认配置。

| 目的       | 命令                                                       | 可连接范围                            |
| ---------- | ---------------------------------------------------------- | ------------------------------------- |
| 单机体验   | `node app/host.mjs --open`                                 | 仅 `127.0.0.1`，其他设备不能加入      |
| 局域网开房 | `node app/host.mjs --lan --local-https --open`             | 与默认双击脚本相同，房间端口默认 4777 |
| 端口已占用 | `node app/host.mjs --lan --local-https --port=4888 --open` | 重开后使用新邀请地址                  |

只有源码时，从含 `package.json` 的项目根目录执行 `npm ci`，再执行 `npm run lan:https -- --open`。源码中的[启动脚本](../scripts/launchers/启动邻享.command)依赖[打包生成](../scripts/package.mjs)的 `app/host.mjs`，单独下载脚本无法运行。

## 首次连接与权限

- **下载与启动。** 运行包采用脚本启动，未作为 Mac App 签名公证。若系统警告来源不明、文件受损或被拦截，先停止，按 [Apple 门禁说明](https://support.apple.com/zh-cn/102445)核查来源。不要关闭门禁、移除隔离标记或用管理员权限强行运行。受管理的 Mac 遵循单位策略。
- **本地网络与防火墙。** macOS 15 起提供[本地网络访问控制](https://support.apple.com/zh-cn/guide/mac-help/mchla4f49138/mac)。[Apple TN3179](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy)说明，从系统「终端」运行的命令行工具及子进程自动获准访问本地网络，没出现此弹窗也正常。浏览器或网站另有提示时，只允许自己正使用的可信入口。Mac 开房时若[防火墙](https://support.apple.com/zh-cn/guide/mac-help/mh34041/mac)询问传入连接，先核对提示中的程序是否是刚启动的 Node。规则可能影响同一 Node 运行的其他程序。无需关闭防火墙或做公网端口映射。连接失败先查访客网络隔离和实际邀请地址。
- **证书。** 内建 HTTPS 模式下，主机控制台用随机端口的 `http://127.0.0.1`，本机无需为此安装根证书。其他设备使用 HTTPS 房间地址。只从自己管理的主机取得公开的 `Nearcast-LAN.cer`，按 [HTTPS 指南](HTTPS.md)比对主机显示的完整 SHA-256 指纹。Mac 作为访客确需信任该根证书时，核实后才在个人[登录钥匙串](https://support.apple.com/zh-cn/guide/keychain-access/kyca2431/mac)中添加，按需设置 [SSL 信任](https://support.apple.com/zh-cn/guide/keychain-access/kyca11871/mac)。根证书信任的范围可超出当前房间，停用后移除。证书异常立即停止。换网或换 IP 后重启主机，再核对指纹。
- **共享范围。** 配对成员可查看共享内容。不要分享存有私钥和设备授权的 `.local/`。`启动邻享-HTTP.command` 默认开启明文局域网房间，配对码、文件和媒体可能被读取或篡改，部分采集功能也会受限。排查证书问题时保留 HTTPS。

## 发送屏幕或声音

从本机控制台或受信任的 HTTPS 页面发起。按提示在「系统设置 → 隐私与安全 → [录屏与系统录音](https://support.apple.com/zh-cn/guide/mac-help/mchld6aa7d23/mac)」检查实际发起采集的浏览器，菜单名随系统版本略有不同。只给需要的范围，按提示重新打开浏览器并选择来源。开房的 Node 无需录屏、麦克风、辅助功能或完全磁盘访问权限。记住配对设备也不会替你批准采集。

- **发送画面。** 在「屏幕共享 → 设备直连」选择所需标签页、窗口或屏幕。需要声音时先勾「尝试共享声音」，能否带声由浏览器和来源决定。「主机中转」只传画面，声音需另行分享和收听。见[屏幕采集实现](../client/links/screen.ts)。
- **只发声音。** 在「音频同播 → 应用声音 → 选择应用声音」选有声音的标签页或受支持的单个窗口，勾选共享音频。[当前实现](../client/live/capture.ts)会关掉画面轨，只发送声音，并拒绝整屏来源和可识别的系统混音。浏览器没提供音轨时，可换有声音的标签页或用播放列表共享文件。无需改录麦克风。用完分别停止投屏和声音分享。

## 蓝牙音箱与多输出

在「系统设置 → 蓝牙」[连接音箱](https://support.apple.com/zh-cn/guide/mac-help/blth1004/mac)，再到「声音 → 输出」选它。小爱音箱先确认型号支持蓝牙音频输入。调低音量，在「音频同播 → 音箱组」点「本机试音」。网页 BLE 面板只服务于兼容的低功耗外设，播放到系统已选的音箱无需授权网页扫描蓝牙。

如果多台输出设备都能同时使用，可在「音频 MIDI 设置」点「＋ → [创建多输出设备](https://support.apple.com/zh-cn/guide/audio-midi-setup/ams7c093f372/mac)」，勾选设备、指定主设备，再选该组合为输出。逐只确认出声。网页把组合视为一路，无法分别校准其中各只音箱。可同时工作的蓝牙音箱数量和延迟需实测。

需要逐只调节时，让 Mac 和手机各接一只音箱，分别入房、加入同播，选「左前」「右前」。出声晚的设备调低补偿，早的调高。播放列表、应用声音和投屏各自校准。换输出后重新试音。[后置声道](../shared/speakers.ts)由立体声差分生成，单声道素材可能无声。

## 后续原生方案与验收

以下是后续提案，本轮未构建或发布 Mac App。

1. **先做免装 Node 的主机。** 用 Swift 菜单栏应用管理启停，随包提供匹配 Apple 芯片和 Intel 的运行时、网页及证书生成能力。把可写数据迁至用户的 Application Support 目录。按 [Apple 公证要求](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution/)用 Developer ID Application 签署内嵌程序和应用，开启强化运行时，提交公证并附加票据。签名公证后仍由用户决定隐私权限。
2. **按功能申请权限。** 原生应用访问局域网时声明 `NSLocalNetworkUsageDescription`。若启用[可选 Bonjour 发布](../server/discovery.ts)，在 `NSBonjourServices` 中声明 `_nearcast._tcp`。二维码和手填地址可独立使用。按需评估 [ScreenCaptureKit](https://developer.apple.com/documentation/screencapturekit/capturing-screen-content-in-macos) 采集用户选择的画面与声音。单独采集指定进程声音可在 macOS 14.2 及以上评估 [Core Audio taps](https://developer.apple.com/documentation/CoreAudio/capturing-system-audio-with-core-audio-taps)，声明 `NSAudioCaptureUsageDescription`。拒绝或撤销后停止相应采集，保留收听和传文件。
3. **分开记录实测结果。** 本轮在 Windows 核对了两个 0.4.0 ZIP 的文件清单、脚本内容和可执行标记。[历史验收](QA.md)记录过 macOS 上的脚本测试。当前版本仍待在真实 Mac 上复测下载后双击、终端启动、跨设备配对、授权拒绝与撤销、休眠恢复、浏览器音轨及蓝牙多输出。未来原生包另测签名、公证、离线首启和退出后端口释放。
