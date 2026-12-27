# 邻享 Nearcast 0.3.0 版本说明

在一台电脑上运行邻享，同网的手机、平板和其他电脑用浏览器加入。这个版本把局域网 HTTPS 邀请、大音频分段播放、手机投屏与独立应用声音接到同一套房间协议中。

[仓库首页](https://github.com/user1526/nearcast-lan/tree/v0.3.0) · [项目说明](https://github.com/user1526/nearcast-lan/blob/v0.3.0/docs/PROJECT.md) · [首次配置 HTTPS](https://github.com/user1526/nearcast-lan/blob/v0.3.0/docs/HTTPS.md) · [完整验收记录](https://github.com/user1526/nearcast-lan/blob/v0.3.0/docs/QA.md)

## 下载哪些文件

通常只需要下载前两项中的一个。两个运行包都需要 Node.js 24 或更新版本和可用的 OpenSSL 或 LibreSSL。下载私有仓库附件前请在 GitHub 登录有访问权限的账户。

| 文件                                                                                                                       | 内容                                                                   |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| [Nearcast-0.3.0.zip](https://github.com/user1526/nearcast-lan/releases/download/v0.3.0/Nearcast-0.3.0.zip)                 | 标准运行包，含编译好的网页、房间服务、三种桌面系统的启动脚本和使用说明 |
| [Nearcast-mobile-0.3.0.zip](https://github.com/user1526/nearcast-lan/releases/download/v0.3.0/Nearcast-mobile-0.3.0.zip)   | 标准包的全部内容，另含可从房间页面下载的 Android 测试安装包            |
| [Nearcast-Android-0.3.0.apk](https://github.com/user1526/nearcast-lan/releases/download/v0.3.0/Nearcast-Android-0.3.0.apk) | 独立 Android 10+ 发送端，使用开发签名。只接收画面无需安装              |
| [Nearcast-iOS-0.3.0.zip](https://github.com/user1526/nearcast-lan/releases/download/v0.3.0/Nearcast-iOS-0.3.0.zip)         | SwiftUI 应用、ReplayKit 广播扩展、Xcode 工程及签名指南，需自行签名安装 |
| [Nearcast-source-0.3.0.zip](https://github.com/user1526/nearcast-lan/releases/download/v0.3.0/Nearcast-source-0.3.0.zip)   | 浏览器、主机、Android、iOS、测试、依赖锁文件和项目文档，可独立重建     |
| [SHA256SUMS-0.3.0.txt](https://github.com/user1526/nearcast-lan/releases/download/v0.3.0/SHA256SUMS-0.3.0.txt)             | 以上五个文件的 SHA-256 值，不含 GitHub 自动生成的源码归档              |

## 开始或升级

1. 升级前先把旧房间中的文件下载到本地，在终端按 `Ctrl+C` 停止旧服务。新版本使用房间协议 v3，所有浏览器页面和原生发送端需同步更新。
2. 把运行包完整解压到单独的目录，打开其中的 `Nearcast` 文件夹。macOS 双击 `启动邻享.command`，Windows 双击 `Start-Nearcast.cmd`，Linux 执行 `sh Start-Nearcast.sh`。
3. 在主机控制台点击「邀请设备」。首次加入先核对主机提供的公开证书和 SHA-256 指纹，再扫码进房。换目录或更换网络后，若证书发生变化，需重新核对并移除不再使用的旧信任。
4. 用手机发一条文字，电脑收到后再尝试投屏或同播。手机浏览器支持接收。手机发起整屏采集或传输其他应用的声音需要系统授权和对应原生发送端。

## 本版变化与边界

- **连接。** 默认局域网房间使用 HTTPS 和 WSS。邀请流程分开展示公开证书和房间二维码。手机恢复前台后会检查连接，采集授权丢失时需重新确认。
- **同播。** 单曲最大 1 GiB、最长 2 小时。每块最多 2 MiB，整首上传完成后入队。曲末前 20 秒预载下一首。符合条件的 WAV、FLAC 和 AAC-LC M4A 可滚动预解码，浏览器原生播放可能出现短暂停顿。
- **投屏。** 支持以触点为中心缩放、拖动、隐私遮挡和音画独立校准。手机原生投屏通过主机中转，最高 5 帧/秒。安卓单应用画面需 Android 14+ 及系统支持。iOS 可演示指定图片或 PDF 当前页。
- **声音。** 同播文件、投屏音轨和独立应用声音分别控制。Android 可按应用身份分离最多三路允许采集的音频，iOS 使用系统提供的一路。蓝牙耳机或音箱仍由各设备系统配对和选择。
- **验证。** 已通过 246 项 Node 用例、桌面浏览器多会话、移动尺寸 WebKit、Android 15 模拟器及 Swift 回环等检查。实体 iPhone 签名与系统广播、多音箱实际出声时差仍待真机验证。

## 校验下载

在 macOS 的下载目录中，如果只下载了标准包和校验文件，可执行以下命令。校验成功时应看到文件名和 `OK`。

```sh
grep '  Nearcast-0\.3\.0\.zip$' SHA256SUMS-0.3.0.txt | shasum -a 256 -c -
```

已下载全部五个文件时，macOS 执行 `shasum -a 256 -c SHA256SUMS-0.3.0.txt`，Linux 执行 `sha256sum -c SHA256SUMS-0.3.0.txt`。Windows 可运行以下命令，核对结果是否与同名文件的记录一致。

```powershell
Get-FileHash -Algorithm SHA256 -Path .\Nearcast-0.3.0.zip
```

若哈希不一致，请停止使用该文件，从此版本的附件重新下载并复核。项目不会随包提供主机证书、服务器私钥、开发者签名私钥、房间历史或用户文件。
