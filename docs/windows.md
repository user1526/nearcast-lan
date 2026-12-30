# 邻享 Nearcast 0.4.0 · Windows x64

## 第一次使用

- 单文件版可双击 `Nearcast-Windows-x64-0.4.0.exe`。它会在当前 Windows 用户的本地应用数据目录展开并核验运行文件。也可以完整解压同名 ZIP，在 Nearcast 目录双击 `Nearcast.exe`。请保留同目录下的 DLL、配置、Node 运行时和许可文件。
- 适用于 Windows 10/11 x64，需 .NET Framework 4.8 和较新的 Microsoft Edge WebView2 Runtime。若缺少网页组件，可从[微软 WebView2 官方下载页](https://developer.microsoft.com/en-us/microsoft-edge/webview2/)安装 Evergreen Runtime。运行包已附带 Node.js，无需另外安装 Node、npm、开发工具或 OpenSSL。
- 当前构建没有发行者数字签名。请确认文件来源，并用 `Get-FileHash` 与随包的 `SHA256SUMS-Windows-0.4.0.txt` 核对文件完整性。
- 启动后的首页不会开房。选择「本机开房」，核对连接方式和端口，点「创建房间」并确认。Windows 如提示防火墙访问，只为可信的专用网络授权。端口被占用时请换一个端口，例如 4888。
- 默认 HTTPS 模式会生成本机证书，程序不安装根证书，也不跳过证书校验。在「邀请设备」查看局域网地址和六位配对码。首次加入时按「手机首次配置 HTTPS」核对证书指纹。仅信任自己管理的主机。明文 HTTP 有被同网设备读取、篡改内容的风险。「仅限本机」适合单机体验。
- 选择「加入房间」可用作接收端。输入另一台主机的完整邀请地址，例如 `https://192.168.1.8:4777`，输入配对码后即可收发、观看或收听。只接受私网 IPv4 地址。HTTPS 主机的证书需要先被本机信任。请勿使用公网地址、域名、额外路径、账号或密码。
- 关闭主机房间会清空临时内容并断开其他设备。请先保存需要的文件。「断开」仅关闭本机接收窗口和当前播放，其他设备仍可使用原房间。希望撤销已记住的设备时，请先在房间「连接设置」中取消记住，或在网页内退出空间。

## 界面异常时

遇到 [WebView2 浏览进程或主渲染进程退出](https://learn.microsoft.com/zh-cn/microsoft-edge/webview2/concepts/process-related-events)，程序会尝试重新载入界面。若本机房间正在启动，会继续等待原先的开房请求。房间仍在运行时，会保留原主机、再次核验地址并尝试接回控制台。恢复后请重新加入同播，需要发送画面时再授权一次。电脑作为访客时需要重新加入。界面反复出错或主机本身退出时，程序可能关闭房间。临时文件请及时另存。

## 普通音箱、小爱音箱和多路播放

1. 让支持蓝牙音频输入的音箱进入配对模式。在窗口顶部点「蓝牙配对」，用 Windows 连接音箱。小爱音箱需要相应型号支持蓝牙音频。未提供小米账号或云控制功能。
2. 点「音箱组」→「刷新设备」。单台设备可使用「系统默认」。同时播放时，请勾选具体的多台设备，最多 8 台。Windows 需要能同时启用这些音频输出。蓝牙适配器或驱动可能只允许一路蓝牙媒体连接。
3. 可按勾选顺序选择「左右两台」或「四角环绕」，也能逐台指定立体声、单声道、左、右、后左或后右。后置是立体声差分衰减后再延迟 15 毫秒的模拟效果。单声道音源的后置可能无声，无法还原离散 5.1 音轨。
4. 先调低系统音量，再点「试听」或「试听音箱组」。这会播放短促的左右声道测试音。单独调整每路音量和延时，最后点「应用设置」。每台设备可在 ±1 秒内微调，支持 ±50 毫秒、±1 秒与点中间数值归零。负数提前，正数延后。提前量取决于可用音频缓冲。
5. 回到房间，在「音频同播」里加入同播或选择收听应用声音。Windows 输出只处理本机收到的网页播放器声音。若需要将电脑应用声音送入房间，请在房间内选择共享声音并通过系统选择器授权。网页的声道设置作用于整个电脑，如要在本机分左右，应将整台电脑的声道保留为立体声。
6. 部分音箱断开时，其余可用设备会继续播放。所选设备全部不可用时，播放器会报告错误并保持该路静音。可刷新后重新选音箱，也可关闭「Windows 输出」并应用。不同设备、编解码器和蓝牙链路会产生不同延迟，实际同步需要现场试听。

## 数据、诊断和构建

- 用户数据位于 `%LOCALAPPDATA%\Nearcast`。Host 保存各端口的主机资源与本机身份，WebView 保存网页配置，outputs.json 保存本机音箱设置，Runtime 是单文件版的展开目录。请勿将用户数据目录打包、传给他人或同步到公共位置。
- `Nearcast.exe --diagnostics` 会在该目录生成 diagnostics.log，记录桥接状态、通道、输出数和错误类型。诊断日志不包含配对码、令牌、设备名称或音频数据。
- Windows 音频模块使用 [WASAPI 共享模式](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudioclient-initialize)，按播放列表、应用声音和投屏声音分别打开所选输出。使用 48 kHz 双声道 PCM16，每包 40 毫秒。程序不修改系统默认设备和系统音量。
- 在项目根目录，先生成标准运行包或含手机和电视安装包的移动运行包。开发机需 .NET SDK 6+、.NET Framework 4.8，以及 NuGet 包 Microsoft.Web.WebView2 1.0.4314.35。当时的发布文件现存放在 `release-archive\0.4.0\windows`。现版构建从 `artifacts\native-tools\windows-node` 读取 x64 node.exe 和 NODE-LICENSE.txt。历史重建使用 `-Bundle`，仅当前版本允许 `-Publish`。可通过 -RuntimeZip、-NodeDirectory 和 -WebView2Sdk 指定路径。
- `native\windows\test.ps1 -Published` 在独立目录中自动验证解压版和单文件版。脚本会逐项核对内嵌 ZIP、主机程序、网页资源和随包 APK 的字节。用自定义运行包构建时，验收命令传入同一份 `-RuntimeZip`。自检只启动临时 IPv4 回环房间，验证访客配对与分享、端口冲突、开房中取消、重建窗口时保留本机房间、离线音频处理、WASAPI 内存缓冲、模拟音箱调度和混音。不会打开真实输出设备，不能替代多台物理音箱的现场验收。报告和界面截图保存在 `artifacts\windows-check-*`。
- 运行时许可随包提供在 NODE-LICENSE.txt、WEBVIEW2-LICENSE.txt、WEBVIEW2-NOTICE.txt 和 THIRD-PARTY-NOTICES.txt。单文件版展开后可在 Runtime 下查看这些文件。

Windows 的 Node 运行时需要单独准备。`npm run package` 只打包主机逻辑和网页，源码包不附带 Node 二进制文件。从 [Node.js 官方发行目录](https://nodejs.org/dist/latest-v24.x/) 获取对应版本的 Windows x64 ZIP 并核验发布清单。把解压目录中的 `node.exe` 和同版 `LICENSE` 分别放到构建目录，许可文件命名为 `NODE-LICENSE.txt`。通过 `-NodeDirectory` 指向这个目录。发布时只使用构建脚本输出的独立 EXE 或 ZIP，勿分发工作目录中的本机身份、证书或配对记录。

在项目根目录执行发布和检查，默认优先选用含手机与电视 APK 的移动运行包。

```powershell
pwsh -NoProfile -File .\native\windows\build.ps1 -Publish
pwsh -NoProfile -File .\native\windows\test.ps1 -Published
```
