# 邻享 Nearcast 0.4.0 版本说明

Windows x64 版可开房或加入已有房间。Android 手机和电视分别提供客户端，支持在同一局域网内收发文字和文件、观看投屏、参与同播、分配声道。原生收听和屏幕采集各有独立的系统条件与授权。本版继续使用[房间协议 v3](PROTOCOL.md)。

[快速开始](../README.md) · [连接与证书](HTTPS.md) · [音箱组与接收端](receivers.md) · [本版验收记录](native-qa.md)

## 要拿哪些文件

以下均为本地交付物，路径相对项目的 `release-archive/0.4.0/` 目录。**Windows 单文件和解压版二选一即可。** 手机、电视和其他电脑加入已有房间时，无需再运行主机服务。

| 文件                                     | 用途与要求                                                                                                      |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `windows/Nearcast-Windows-x64-0.4.0.exe` | [Windows 单文件版](windows.md)，启动时在当前用户本地目录展开运行文件                                            |
| `windows/Nearcast-Windows-x64-0.4.0.zip` | 同一 Windows 客户端的整目录版，解压后打开 `Nearcast/Nearcast.exe`，保留同目录依赖和许可文件                     |
| `Nearcast-Android-0.4.0.apk`             | [Android 手机](android-client.md)，应用名「邻享」，包名 `lan.nearcast`                                          |
| `Nearcast-TV-0.4.0.apk`                  | [Android 电视和盒子](television.md)，应用名「邻享电视」，包名 `lan.nearcast.tv`，提供遥控器操作和 Leanback 入口 |
| `Nearcast-0.4.0.zip`                     | 通用运行包，含网页、房间服务、启动脚本和说明，主机另装 Node.js 24+                                              |
| `Nearcast-mobile-0.4.0.zip`              | 通用运行包加两款 APK，可在房间页提供下载，主机同样需要 Node.js 24+                                              |
| `Nearcast-source-0.4.0.zip`              | 可编辑项目、锁文件、测试与文档。保留历史 iOS 发送端源码，本轮无新 Xcode 工程包或 IPA                            |

Windows 两个版本均自带 Node.js，需 Windows 10/11 x64、.NET Framework 4.8 和较新的 Microsoft Edge WebView2 Runtime。Windows 程序未做发行者签名。两款 APK 使用本地开发签名，需 Android 8.0+、兼容的系统 WebView 及设备允许安装。屏幕和应用声音发送需 Android 10+ 及系统提供相应的采集能力。

[Mac](macos-plan.md) 继续用现有脚本开房或浏览器加入，本轮无独立安装包。[iPhone 和 iPad](ios-plan.md) 可通过 Safari 加入。原生接收、系统广播与分发属于后续规划。旧版附件和[历史测试](QA.md)仅供查阅。

## 使用前核对文件

从可信来源同时取得对应清单。Windows 版清单在 `release-archive/0.4.0/windows/SHA256SUMS-Windows-0.4.0.txt`，包含单文件 EXE、ZIP 和解压后的 `Nearcast/Nearcast.exe`。其他 ZIP 和独立 APK 见 `release-archive/0.4.0/SHA256SUMS-0.4.0.txt`。从房间下载的 APK 名称可能没有版本号，请按手机或电视类型对照同版本独立 APK。

在 `release-archive/0.4.0` 目录中，可按实际取得的文件选择下列命令。比对与清单中相应文件同一行的完整 SHA-256，字母大小写可忽略。

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\windows\Nearcast-Windows-x64-0.4.0.exe
Get-FileHash -Algorithm SHA256 -LiteralPath .\Nearcast-Android-0.4.0.apk
Get-FileHash -Algorithm SHA256 -LiteralPath .\Nearcast-TV-0.4.0.apk
```

macOS 执行 `shasum -a 256 Nearcast-0.4.0.zip`，Linux 执行 `sha256sum Nearcast-0.4.0.zip`。已取得通用清单中的全部文件时，可在清单目录分别执行 `shasum -a 256 -c SHA256SUMS-0.4.0.txt` 或 `sha256sum -c SHA256SUMS-0.4.0.txt`。

如果文件来源不明、清单不可信或结果不一致，请停止使用并从可信来源重新取得。校验文件与配对时核查的主机公开证书是两项独立检查。

## 启动或升级

1. **先保存文件。** 关闭旧房间，脚本版在终端按 `Ctrl+C`。将新运行包解压到单独目录，刷新客户端页面。尽量统一使用 0.4.0 的主机和客户端。协议号相同也可能缺少新版能力。APK 覆盖安装需要相同包名和签名。卸载会清除本地应用数据和授权记录。
2. **开房。** Windows 选「本机开房 → 创建房间」，确认后启动。脚本版进入 `Nearcast` 目录，Windows 双击 `Start-Nearcast.cmd`，Mac 双击 `启动邻享.command`，Linux 执行 `sh Start-Nearcast.sh`。保留终端。内建 HTTPS 证书可用 OpenSSL 或兼容的 LibreSSL 生成，Windows 上也可使用系统 PowerShell 和 .NET。
3. **核对连接。** 在「邀请设备」选择可互访的局域网地址。首次使用内建 HTTPS 时，只向自己管理的设备传输 `Nearcast-LAN.cer`，核对主机显示的完整 SHA-256 指纹后再安装信任。地址或证书变更后重新核对。请勿忽略证书错误、开放公网端口或共享保存私钥和授权的 `.local/`、`%LOCALAPPDATA%\Nearcast`。明文 HTTP 仅限明确接受风险的可信局域网，配对码、令牌、文件和媒体可能被同网设备读取或篡改。
4. **加入并检查。** 含 APK 的主机可在「邀请设备 → 连接音箱、手机和电视」取得安装包。手机扫房间码或手填地址，电视选择同一协议并输入 IP 和端口，配对码另填六位。先发一条文字确认互通。只在个人设备主动勾选「记住此设备」，HTTPS 最长 30 天，局域网 HTTP 仅本次开房有效。取消记住、退出空间、被移出或主机换码都会撤销相应授权。换码后已连接的设备可继续在线。

## 本版功能与限制

- **音箱。** 先在系统中连接普通音箱或支持蓝牙音频输入的小爱音箱，低音量试音。多台设备分工时把原生输出留在立体声，在「音频同播 → 音箱组」自选声道，或临时授权主机分配。单机多路则让房间保持立体声，在原生输出设置逐路分配，避免重复处理。收听、音量和实际输出仍由各机决定。
- **多路输出。** Windows 最多可选 8 路，Android 最多可选 4 路。能同时出声几路取决于系统和硬件，无法强制电视同时连接并播放多只蓝牙音箱。只有一路时让其他入房设备各接一只。后置声道由立体声左右差分生成，衰减后延迟 15 毫秒。单声道素材可能无声，无法解码独立 5.1。
- **同播。** 列表只接纳音频，单曲最大 1 GiB、最长 2 小时。分段每块最多 2 MiB，上传完成后入队，剩 20 秒时预载下一首。部分 WAV、FLAC 和 AAC-LC M4A 可滚动预解码，浏览器原生播放切歌可能有短暂停顿。播放列表、应用声音和投屏分别校准，±50 毫秒与 ±1 秒是操作步长。
- **Android 原生收听。** 前台服务负责输出和系统媒体控制，连接与解码仍依赖 WebView。锁屏、后台省电、网络变化或系统回收进程可能中断收听。系统暂停只影响本机。
- **投屏与声音。** 观看支持缩放和平移，图片可在上传前遮挡。Android [发送端](android.md)另占一个席位，逐次确认系统采集。Android 14+ 部分系统可选单个应用画面。主机中转 JPEG 最高 5 帧/秒，配套声音需单独订阅。录音权限用于获取允许采集的应用播放声音，最多分三路，不启用麦克风。
- **验收边界。** 当前未完成手机、电视、实体蓝牙音箱的真实设备联测。实际安装、遥控器、系统文件面板、锁屏续播、录屏授权、多路出声与声学同步均应在目标设备验证。具体证据和待测项见[本版验收记录](native-qa.md)。

## 从源码生成交付文件

在含 `package.json` 的根目录执行 `npm ci`。只需标准运行包和源码包时，直接执行 `npm run package`。如需移动运行包，先按 [Android 构建说明](android.md)配置环境，然后按顺序运行。

```sh
npm run build:android
npm run package
npm run test:package
npm run test:package-mobile
```

`npm run package` 只收集已构建的同版本 APK。手机和电视两个文件齐备时才额外生成移动运行包。生成的源码包可用 `npm run test:source -- --full` 在独立目录重建和对比。

在 Windows x64 开发机上，另按 [Windows 构建说明](windows.md)准备 .NET SDK、WebView2 SDK、x64 `node.exe` 和 `NODE-LICENSE.txt`，再执行下列命令。脚本优先读取同版本移动运行包。只想嵌入标准包时，可显式传入 `-RuntimeZip .\release\Nearcast-0.4.0.zip`。

```powershell
pwsh -NoProfile -File .\native\windows\build.ps1 -Publish
pwsh -NoProfile -File .\native\windows\test.ps1 -Published
```
