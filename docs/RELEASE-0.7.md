# 邻享 Nearcast 0.7.0

与上次公开版 0.3.0 相比，本版增加 Windows 和 Mac 桌面程序、安卓电视专用 APK、邻享观影、左右声道分配、单曲同播和安卓锁屏收听。原来的局域网文件共享和屏幕共享仍可使用。

在电脑上开一个局域网房间，让电视放电影、两部手机分担左右声道，或让家里不同位置的音箱一起放歌。邻享无需注册，运行时无需云端中转。

**多台设备一起装**，下载 [Nearcast-All-0.7.0.zip](https://github.com/user1526/nearcast-lan/releases/download/v0.7.0/Nearcast-All-0.7.0.zip)，完整解压后按设备取用。**只想加入已有房间**，用浏览器即可，iPhone 和 iPad 请用 Safari 前台收听。本版没有 IPA。

## 单独下载

| 设备或用途        | 选择文件                                                                                                                                                                                                                         | 运行要求                                                                                     |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Windows 10/11 x64 | [单文件 EXE](https://github.com/user1526/nearcast-lan/releases/download/v0.7.0/Nearcast-Windows-x64-0.7.0.exe) 或 [目录版 ZIP](https://github.com/user1526/nearcast-lan/releases/download/v0.7.0/Nearcast-Windows-x64-0.7.0.zip) | 需 .NET Framework 4.8 和 Edge WebView2 Runtime。目录版完整解压后打开 `Nearcast/Nearcast.exe` |
| Mac               | [苹果 M 系列](https://github.com/user1526/nearcast-lan/releases/download/v0.7.0/Nearcast-macOS-arm64-0.7.0.zip) · [Intel](https://github.com/user1526/nearcast-lan/releases/download/v0.7.0/Nearcast-macOS-x64-0.7.0.zip)        | macOS 13.5 起，解压后打开 Nearcast.app                                                       |
| Android           | [手机 APK](https://github.com/user1526/nearcast-lan/releases/download/v0.7.0/Nearcast-Android-0.7.0.apk) · [电视和盒子 APK](https://github.com/user1526/nearcast-lan/releases/download/v0.7.0/Nearcast-TV-0.7.0.apk)             | Android 8.0 起，需兼容的 WebView 且设备允许安装 APK                                          |
| 网页主机          | [纯网页包](https://github.com/user1526/nearcast-lan/releases/download/v0.7.0/Nearcast-0.7.0.zip) · [附两款 APK 的网页包](https://github.com/user1526/nearcast-lan/releases/download/v0.7.0/Nearcast-mobile-0.7.0.zip)            | 主机另装 Node.js 24+。Windows 和 Mac 桌面版已自带运行环境                                    |
| 开发与复核        | [项目源码 ZIP](https://github.com/user1526/nearcast-lan/releases/download/v0.7.0/Nearcast-source-0.7.0.zip)                                                                                                                      | 含锁文件、测试和文档                                                                         |

[中文使用说明](https://github.com/user1526/nearcast-lan/releases/download/v0.7.0/Nearcast-Guide-0.7.0.txt) · [两分钟音画校准片](https://github.com/user1526/nearcast-lan/releases/download/v0.7.0/Nearcast-AV-check.mp4) · [GitHub 下载文件 SHA-256 清单](https://github.com/user1526/nearcast-lan/releases/download/v0.7.0/SHA256SUMS-GitHub-0.7.0.txt)

**运行前请核对下载来源和 SHA-256。** 按 GitHub 清单中的同名文件比对，整套 ZIP 解压后还可用包内的 `SHA256SUMS.txt` 复核。Windows 程序未做发行者签名，APK 使用本地开发签名。Mac 应用未经 Developer ID 签名或公证，尚未在 Mac 真机验证启动、授权和出声。请勿停用系统安全功能。

## 第一次连接

1. 电脑、手机和电视连入同一可信局域网。电脑创建 HTTPS 房间，点「邀请设备」，选其他设备能访问的局域网地址。
2. 客户端输入该地址，首次连接时逐组核对主机显示的完整服务证书指纹。不一致就取消。浏览器用户请展开「用浏览器加入」，按提示核对公开证书指纹，仅在自己管理的设备上安装并信任。
3. 输入设备名和主机另行显示的六位配对码，保留开头的零。只邀请可信设备，房间成员可以下载共享文件。

## 观影、放歌和锁屏

- **电视放电影，手机当音箱。** 在电视的「邻享观影」选择本地或 NAS 影片，选「只用外部音箱」。两部手机在「邻享观影」分别选左、右声道，点「加入收听」，再由电视播放。用校准片先听左右，再对齐闪光和短音。放映端需保持前台，第三方播放器的画面无法预读。
- **单曲同播。** 暂停原播放器，在「音频同播 → 应用声音」点「选择单曲同播」。安卓再点「准备同播」。其他设备点「收听」后，选歌端点「开始放歌」。单曲只传实时声音，原文件和文件名留在本机。连续多首可用播放列表，原文件会上传到房间供成员下载。
- **安卓锁屏收听。** 用手机 APK 入房，在「声音」开启「原生播放与锁屏控制」，听到声音后再锁屏。不要划掉任务。若中断，查看「声音 → 后台收听」。手机作为音乐发送端时，系统暂停会结束分享，短暂停歌请用「暂停歌曲」。

锁屏长测和电视配合双手机的测试使用了模拟器。真机后台策略、蓝牙延迟和网络都会影响连续收听与实际同步效果。

## 从 0.3.0 升级与回退

先下载旧房间里要保留的文件，再关闭房间。保留原版安装包，把 0.7.0 解压到新目录，尽量让主机和客户端统一版本，重新开房配对。需要回退时，先保存新房间的文件并关房，再从保留的旧版启动。回退程序无法找回已清理的临时文件。安卓覆盖安装要求包名和签名一致，系统还可能阻止降级。

[快速开始](https://github.com/user1526/nearcast-lan/blob/v0.7.0/README.md) · [构建与校验](https://github.com/user1526/nearcast-lan/blob/v0.7.0/docs/RELEASE.md) · [回退说明](https://github.com/user1526/nearcast-lan/blob/v0.7.0/docs/ROLLBACK.md)
