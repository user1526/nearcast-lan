# 邻享 0.7.0 验证记录

## 交付包复测

| 范围           | 观察结果                                                                                                                                                                                                                   | 开发机日志                               |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Windows 与安卓 | Windows 目录版和独立版自检。四个隔离会话用同一打包主机验证 HTTPS、WSS、双端相同音频、音量授权与撤销、两份 APK 下载。两款 APK 对齐、入口、v2/v3 签名及 0.6 到 0.7 签名证书均通过校验。                                      | `host-d07.log`                           |
| 安卓单曲       | Android 15 模拟器，在系统选择器分别打开 44.1 kHz M4A、MP3 和 48 kHz WAV。确认准备时静音、开始后本机回听及远端双声道、锁屏三段各约 5 秒、停止释放。两种压缩格式还验证了歌曲暂停和恢复。未见上传请求、文件名或路径进入房间。 | `format-b07-0.log` 至 `format-b07-2.log` |
| 解码与观影     | 安卓 JVM 观影检查 10279 项，PCM 比对 1870 个输入缓冲。浏览器单曲、回退解码、标签页抑制和拒绝、两种模拟进程接口、WebKit 非音频路径均通过。                                                                                  | `candidate-b07.log`、`finalmusic.log`    |
| Mac            | 交叉构建 arm64 和 x64，读取归档核对架构、资源和权限。6 项隔离检查通过，覆盖临时 HTTPS、访客记忆和撤销。钥匙串使用替身，未在 Mac 上启动。                                                                                   | `host-d07.log`                           |

安卓旧实现开播时，WebView 和后台服务同时申请音频焦点，导致提前停播。新版采用独立解码，只让同播回传出声。早期一轮 M4A 恢复测试与编译重叠，约 4.8 秒仅收到 47 个有效双声道包（`phone-m4a1.log`），未通过。新版分开执行后上述三种格式通过。并发高负载、实际蓝牙链路、厂商后台管理和耗电仍需单独实测。

正式打包前，`preflight-d07.log` 记录格式和严格类型检查通过，538 项回归全部通过、无跳过。浏览器邀请及启动器见 `pack-c07.log`，主机服务证书和公开根证书分别核对。WebKit 测试机不提供 Web Audio，音频另用 Edge 验证。

早期 Windows 自检中，WebView2 进程在 HTTPS 用例结束时意外退出（`host-c07.log`），页面自动恢复。数秒后模拟故障命中了 30 秒保护。复测将模拟场景分开，另验收短期重复故障仍会被拦截。目录版与单文件版完整自检通过，保留原有恢复策略。首次退出原因未查明。

`cross-c07` 系列日志覆盖屏幕共享 50 ms 微调及 10 秒音画缓冲、受控播放列表切换、观影与左右声道。浏览器两端各连续排程 300 个音频块，估算最大左右时差 2.97 ms。30 秒加两次跳转的观影测试里，1003 对排程差的第 95 百分位数为 1 ms，最大 2 ms。统计针对同机浏览器时钟，不能等同于真实设备的出声时差。

### 锁屏收听与资源开销

在 Android 15 专用模拟器上，手机仅作音箱收听单曲。连续锁屏 1838.997 秒，177 次采样都确认设备处于睡眠状态，音轨写入 183797 个 10 ms 块，其中 183771 个有信号（99.986%），拒收 0 个包。每次采样都检查 CPU 锁和播放器状态。系统暂停后停止送包，CPU 和 Wi-Fi 锁均未持有，继续后恢复输出。模拟底层连接仍通、收不到声音和时钟回复时，15.4 秒后重新订阅。另一次完全阻断临时房间连接 90 秒后自动恢复，手动停止后立即取消订阅。断线期间没有来自主机的新声音，播放器的静音写入不计作恢复。见 `phone-long-final.log`。本次长测启动后仅调整了安装包里的邀请页布局和分享端锁屏提示，收听流程和 Java 服务保持不变。

同一主进程的两次 PSS 为 88607 和 89060 KiB。两次各持续约半分钟，Android `top` 的七次 CPU 读数中位数分别为 12.0% 和 8.4%。见 `phone-lock-resource.log`、`phone-lock-resource-late.log`。数值仅覆盖模拟器内的邻享主进程，没有合计独立 WebView 渲染进程或硬件解码开销。模拟器使用无声输出，无法推断实体手机续航、扬声器音量或蓝牙链路。

### 电视与跨端体验

完整组合见 `pair-d07.log`。运行 Windows 发布版内置的主机程序及 Node.js，电视和两台手机模拟器安装交付 APK，经 HTTPS 入房。电视从模拟 NAS 读取测试片，两部手机分配左右声道后都锁屏。四次交替单侧测试均通过，另一侧在对应采样窗内的有效信号块为零。电视加入或退出同播时两侧继续。左侧系统暂停触发整组停片，双侧就绪后从 52.301 秒继续。右侧断开触发停片保护，结束后释放队列。该项检查软件声道、画面与控制事件，不测物理扬声器。

- `tv-d07.log` 在 Android TV 模拟器核对遥控器选择永久授权，重启免配对，选择左前声道，独立输出的 ±1 秒和 ±50 毫秒，回到桌面、锁屏播放、暂停保护、恢复和停止释放。
- `tv-picture-d07.log` 使用 1280×720、25 fps 的测试视频和 1920×1080 电视输出，检查内嵌和全屏画面变化、退回、暂停静帧、定位、确认框与退出。
- `tv-nas-d07.log` 用临时局域网文件服务模拟 NAS 断开，约 5.4 秒后保护暂停，继续离线 30 秒期间进度和两侧订阅保留，恢复后从原位置继续。电视可单独加入或退出同播。
- `music-d07.log` 覆盖原生桥模拟、真实浏览器标签页捕获、拒绝未确认原声抑制、WebKit 非音频测试、48 kHz 与 44.1 kHz AAC、16 位与 24 位 FLAC。仅测试合成信号。

### 分发检查

`package-d07.log` 记录无依赖启动、HTTP 和 HTTPS 启动器、逐字节检查 Windows 与 Mac 内置资源、完整包复读与 12 项总清单。`source-d07.log` 在独立的中文路径内解压源码，按锁文件安装依赖，完成 `npm run verify`，重建网页和源码 ZIP 的文件内容与输入包一致。补充安装规划与本页记录后，重新打包并执行源码重建校验。

## 阶段版已观察到的结果

以下来自开发机 `artifacts/native-0.7/qa-results/` 中的多轮日志。各轮使用的构建可能不同，尚不能据此确认最终安装包全部通过。同步数据取自软件排程或系统写入，未测量扬声器出声、蓝牙延迟或电视显示延迟。

- **基础测试**　`lint-section1.log` 记录一轮 Node 测试 534 项通过，失败和跳过均为 0。下列专项单独记录，不累加用例数。
- **Windows 接管**　`windows-app-audio-review-confirm.log` 记录 WebView2 入房、模拟音频回传、异常退出保护和主机关闭。独立探针在 Windows 上只采集自身合成信号。会话静音时采样全零，降音后仍有信号。停止、进程退出、超时后会话音量回到 0.375，用户手调的 0.125 保留（`windows-app-audio-review-inactive.log`）。常用播放器和声卡组合待测。
- **浏览器音乐同播**　`music3-music-browser07-*.log` 中，单曲和禁用 AudioWorklet 的回退路径均播至尾段并释放，未上传原文件。单曲 25 对同帧排程时差中位数为 0.33 ms，实际捕获测试标签页的 48 对为 7.76 ms。另用模拟音轨验证未确认抑制原声时拒绝发布。Windows 进程桥和 Mac 采集子进程在这组测试中均为替身。
- **安卓收听**　`phone-recover2.log` 记录 Android 15 模拟器核对 HTTPS 指纹、重启后自动入房。实时声音目标为 300 ms，连续锁屏约 6 分 12 秒，采集停顿 520 ms 后恢复，模拟断线 90 秒后重新收听并可手动停止。依据是收包、写入和非静音块计数。另见 `gateways07-1.log` 中的授权撤销和换证拒连检查。
- **观影和电视**　`browser-cinema.log` 使用同机 Edge 的三个隔离页面。左右端各连续排程 300 个 40 ms 音频块，两端对应块的最大估算时差为 3.09 ms。另检查声道隔离、暂停清队列、跳转、音量授权和单侧离线。`webb2-television.log` 覆盖浏览器模拟遥控按键，实体电视与音箱待测。
- **跨浏览器**　`cross1-webkit-ui-only.log` 记录 WebKit 27.2 和 Chrome 配对、双向收发及画面中转。该 WebKit 环境缺少 Web Audio，跳过跨端音频。Mac M 系列的启动、系统授权和进程采集仍待真机验证。

## 复现关键检查

在项目根目录使用 Node.js 24。首次检出执行 `npm ci`。浏览器测试需桌面 Chrome，也可用 `NEARCAST_CHROME` 指定兼容的浏览器可执行文件。观影测试读取上述日志目录中的 `Nearcast-AV-check.mp4`。缺少校准片时先用支持 libass、libx264 和 AAC 的 FFmpeg 执行 `node tests/cinema-reference.mjs` 生成。

```sh
npm run check
npm run test:music
npm run test:music-browser
node tests/music-browser07.mjs --script --end
npm run test:cinema-browser
npm run test:tv
```

`check` 包含类型检查、网页构建和 Node 测试。单独的 `--script --end` 补测回退路径自然结束。已安装 Playwright WebKit 时可运行 `npm run test:webkit -- --ui-only`。每轮分别记录通过、失败和跳过项。

- **Windows**　准备好 0.7.0 的 Windows 发布目录、WebView2 和 .NET Framework 4.8 后，在 PowerShell 运行 `./native/windows/test.ps1 -Published`。该自检模拟音频，独立进程采集另见 [Windows 探针与验证记录](windows-app-audio-0.7.md)。
- **安卓**　配置 JDK 并将 `NEARCAST_JARS` 指向[网关脚本](../native/android/tests/gateway.mjs)列出的依赖目录，执行 `node native/android/tests/gateway.mjs` 和 `node native/android/tests/cinema.mjs`。这两项在 JVM 运行。
- **锁屏恢复**　仅用一次性 AOSP 35 模拟器 `NearcastQA`，720×1560、320 dpi，私有 ADB 端口 5078，设备 `emulator-5680`。准备同版 `artifacts/native-0.7/dist` 和 `release/Nearcast-Android-0.7.0.apk`。如测候选 APK，将 `NEARCAST_QA_CANDIDATE` 设为 `1`，脚本改从 `artifacts/native-0.7/candidate/` 安装。

```sh
node native/android/tests/preview-device.mjs --qa --https --continuous --late-recover --fast-live --capture-gap
node native/android/tests/preview-device.mjs --qa --https --continuous --late-recover --music --half-open --lock-long
node native/android/tests/music-device.mjs --qa
node native/android/tests/music-device.mjs --qa --m4a
node native/android/tests/music-device.mjs --qa --mp3
```

电视测试另需一台项目专用 Android TV 模拟器 `NearcastTVQA`，私有端口 5078 上的 `emulator-5682`。测试使用临时房间和合成片源。设 `NEARCAST_FFMPEG` 指向本机 FFmpeg，验收交付 APK 时设 `NEARCAST_QA_CANDIDATE=0`。

```sh
node native/android/tests/preview-device.mjs --qa --tv-image --https --remember-tv --outputs
node native/android/tests/cinema-picture-device.mjs --qa --tv-image --hd
node native/android/tests/cinema-device.mjs --qa --https --tv-image --nas-stall
```

组合测试需 Windows 已打包的运行环境、上述电视与手机，以及第二台项目专用 Android 15 模拟器 `NearcastRightQA`（`emulator-5684`）。三台共用私有端口 5078。

```sh
node native/android/tests/cinema-device.mjs --qa --https --tv-image --pair --packaged --hd
```

## 真机人工验收清单

各端使用同版安装包，接入同一局域网，核对主机指纹后配对。用自有测试素材，记录包版本、设备、系统、输出设备、网络条件和实际结果。日志和截图隐去配对码及凭证。

- [ ] **Windows 主机**　在内部版本 20348 及以上，记下播放器音量，勾选「由邻享接管本机声音」，选择正在出声的独立播放器。确认电脑没有重声、手机能听到、其他应用不受影响。停止后检查音量恢复，再试手动调音后停止应保留手调值。
- [ ] **安卓手机**　开启「原生播放与锁屏控制」，收听后息屏至少 10 分钟，实听是否中断。试媒体面板暂停、继续和短暂断网重连，确认其他设备继续播放。停止本机收听，核对服务退出。异常时查[后台收听](android-background-0.7.md)。
- [ ] **电视观影**　用遥控器打开校准片，选「只用外部音箱」，两部手机分别收听左右声道。确认电视静音，第 5 至 9 秒仅左侧响，第 10 至 14 秒仅右侧响。暂停、拖动、恢复后再对照闪光和短音。
- [ ] **浏览器**　用桌面 Chrome 或 Edge 分享另一个测试标签页并勾选音频，核对本机和接收端声音。停止共享后确认采集指示消失。再试取消选择和不勾选音频，确认没有发布声音。
- [ ] **Mac M 系列**　用 [arm64 包](macos-0.7.md)在 macOS 13.5 及以上开房，检查浏览器入房和退出。14.2 及以上另测进程采集，分别拒绝、允许系统音频授权，检查拒绝时不发布，允许后能同播，停止时原声恢复。
