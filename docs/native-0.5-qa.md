# 邻享原生预览 0.5.0 验证记录

[本机归档与试用说明位置](ROLLBACK.md) · [设计与验收目标](native-0.5-design.md) · 校验清单位于 `release-archive/0.5.0/SHA256SUMS-native-0.5.0.txt`。

## 版本隔离

普通前端和服务端默认使用既有逻辑。原生包用 `scripts/native-build.mjs` 单独打包，暂存于 `artifacts/native-0.5`。预览 EXE 里的普通浏览器访问者仍用原有界面。只在检测到原生桥接或相应的 Android 容器时显示原生控件。服务器始终按已验证的房间会话和权限处理请求。界面检测不能用作身份验证。

- Windows 在独立预览目录运行。原有 0.4.0 EXE、ZIP、APK 和网页发布包对照两份旧清单核验共 8 个文件，哈希一致。
- APK 沿用旧包名和签名，版本码从 4 增至 5。手机和电视分别打包，不可混用。测试前注意系统对覆盖安装及降级的限制。
- 主机每个地址对应独立信任。设备长期凭据只由原生层持有，主机保存摘要。每个授权最多同时连接一个发送会话、一个接收会话。开始录屏需当前系统许可。停止投送会释放名额，不会注销正在听的接收端。
- 新版的永久授权仅在持久化可用的 HTTPS 房间提供。授权不按日期自动到期，主机保留最近签发的 128 份有效记录。主机换码、主动撤销、退出空间及移除设备仍能使授权失效。

## 复现构建

使用已安装项目依赖的 Node.js 24、JDK 17 或更高版本、Android SDK 35、Build Tools 35、.NET SDK、.NET Framework 4.8 及项目对应版本的 WebView2 SDK。Windows 构建只复用指定 Node 二进制和许可文件，不打包已使用的房间目录。操作前确认具备项目原有签名。不要向发行目录复制密钥。

```powershell
$env:NEARCAST_NATIVE_VERSION = '0.5.0'
node scripts/native-build.mjs
node native/android/build.mjs
node scripts/native-build.mjs --embed-apks
pwsh -NoProfile -File native/windows/build.ps1 -Publish
pwsh -NoProfile -File native/windows/test.ps1 -Published
node scripts/native-verify.mjs --write --baseline
```

每条命令只在上一条成功时执行。后续只读复核用 `node scripts/native-verify.mjs --baseline`。脚本比对两种 APK 内的六项资源、主机内置下载文件及发布清单。Windows 自测另校验单文件版嵌入的 ZIP、文件白名单、解压版资源及网关。修改页面后，嵌入步骤会拒绝资源过期的 APK。

如需在发布前联测，在构建 APK 和运行模拟器测试的进程中设置 `$env:NEARCAST_QA_CANDIDATE = '1'`。这时测试只使用 `artifacts/native-0.5/candidate` 下的 0.5.0 包。完成验证后将两份已验包复制到 `release`，清掉此环境变量再嵌入 EXE。常规发布和旧版构建不需要设置它。

## 自动化验收

- 项目类型检查通过。主测试集 305 项，接收器 19 项，预览版专用 20 项，共计 344 项，见 `artifacts/native05-suite31.log`。新增的 3 项用例分别检查首次 +50 毫秒、换输出或恢复播放后重新校准、旧采样回调不能影响新音轨。预览测试覆盖三档边界、手动回退、自动漂移修正、历史重放、两路连播、分批到包、短曲目切换、永久记忆、持久化失败、旧连接探测、停止与掉线释放。
- Windows 自测在独立工作目录使用无声输出和临时 HTTPS 主机，覆盖两个程序入口、首次信任、证书变更阻断、DPAPI 恢复、网关授权、多路混音、单路清空、关闭及异常恢复。不会连入用户已有房间。
- Android JVM 连接临时 HTTP、HTTPS 和 WebSocket 房间，覆盖主机证书、跨主机隔离、身份恢复、上传下载、PCM、JPEG、本机回听校时、独立停一路和释放。Android 打包校验 v2/v3 签名、对齐、入口和版本。
- 独立复核对两个 Windows PE 文件、内置 ZIP 的 11 个文件和主程序 14 项资源做静态核验。没有发现私钥、个人路径、测试 APK 或现有房间资料。

```powershell
npm run typecheck
npm test
npm run test:receivers
node --test tests/native-preview-checks.mjs tests/native-live-preview.mjs
node tests/native-preview.mjs
node tests/native-preview.mjs --calibrate
$env:NEARCAST_TEST_STATIC_ROOT = (Resolve-Path 'artifacts/native-0.5/dist').Path
node tests/television.mjs --native-preview
node native/android/tests/client.mjs
node native/android/tests/check.mjs
node native/android/tests/gateway.mjs
```

### 发布包复核

最终版本的 Windows 单文件版和解压版各启动两次。见 `artifacts/native05-win-test31a.log` 和 `artifacts/native05-win-test31b.log`。每轮两个入口，各轮 252 条检查通过、两次正常退出。最终 EXE 的 SHA-256 以 `470f0ef1` 开头，手机为 `f9f536c6`，电视为 `55c841f5`。完整值以随包校验清单为准。两份 APK 的 v2/v3 签名、文件对齐和 Windows 内嵌副本均已核实。

对最终内置的页面资源另跑了电视遥控器、AudioWorklet 与旧 WebView 回调、双路采集、独立音量和补偿，以及普通浏览器兼容性测试。记录在 `artifacts/native05-preview-*31.log`。普通网页仍保留配对引导，在原生预览中验证该引导已移除。浏览器中的蓝牙测试用虚拟 BLE 外设，不代表多只蓝牙音箱可以同时输出。

## 同步测量

用同机无头 Chromium 测量一个分享窗口及两个接收窗口。发送合成时间码画面与间隔 400 毫秒的测试脉冲。采样点在解码后画布和延时节点，三端均不向实体扬声器出声。数据取自 `artifacts/native05-pulse7.log`。

| 目标画面延时  |   分享端 | 接收端一 | 接收端二 |
| ------------- | -------: | -------: | -------: |
| 3 秒，首次    |  3073 ms |  3040 ms |  3041 ms |
| 3 秒，复测    |  3024 ms |  3071 ms |  3105 ms |
| 10 秒         | 10027 ms | 10027 ms | 10029 ms |
| 回到 950 毫秒 |   968 ms |   968 ms |   968 ms |

首次 3 秒测试的 13 组匹配脉冲中，接收端相对于分享端的时间差中位数分别为 −6 和 +14 毫秒。周期脉冲只用于比较相位，跨周期的画面延时另用源时间码判断。结果不包含实际 Wi-Fi、电视面板或蓝牙音箱内部的时延。

两台模拟器运行期间另测一次，见 `artifacts/native05-pulse21.log`。3 秒画面的抽样值分别为 3072、3041、3041 毫秒，10 秒为 10020、10067、10069 毫秒，950 毫秒为 989、989、990 毫秒。12 组脉冲中位差为 −22、+68 毫秒。不同轮次存在波动，50 毫秒调节步长不表示端到端误差一定小于 50 毫秒。

### 首次按键与实际输出

在 `artifacts/native05-pulse25.log` 中，关闭两台模拟器后，接收端相对分享端的 12 组脉冲中位差为 −7、+91 毫秒。继续按按钮，对比不同时段的远端脉冲，发现分享端第一次 +50 毫秒没有产生预期的变化。给三个窗口各增加一条不发声的固定延迟对照支路，同时观察同一音频输入经过两条路径后的脉冲边沿。这个测试能分辨本机延迟节点与远端传输的变化，产品不需要这些测试支路。

`artifacts/native05-calibrate29.log` 记录了原因。主机启动时报告基础延迟 10 毫秒、输出延迟 0，实际播放后报告 10 和 53 毫秒。主机仍排了 2990 毫秒，直到首次按 +50 毫秒才减去新值，结果排了 2987 毫秒，声音反而提前 3 毫秒。修正后在启动、恢复播放和切换输出时独立采样。稳态下主机预留 63 毫秒，节点排程 2937 毫秒，首次加 50 毫秒后为 2987 毫秒。

| 复测日志                             | 接收端相对主机的中位差 | 两台各按一次 −50 毫秒后 | 主机按键相对同一输入的实测变化 |
| ------------------------------------ | ---------------------: | ----------------------: | -----------------------------: |
| `artifacts/native05-calibrate30.log` |          +49、+68 毫秒 |           −30、−17 毫秒 |                       +50 毫秒 |
| `artifacts/native05-calibrate31.log` |          +40、+50 毫秒 |           −19、−17 毫秒 |                  +50、−50 毫秒 |

第 31 轮还验证了极限值。把声音目标设为零后，软件只保留设备需要的 63 毫秒，并将画面一起延后 63 毫秒。画面目标 10 秒时，三端抽样为 10024、10025、10023 毫秒。接收端还会自行更新采集到显示之间的补偿量，和本机手动偏移叠加。以上数字仅来自本机 Chromium 的软件节点，不能推断扬声器发声时间。

## Android 隔离镜像

下述模拟器联测完成于第 21 轮打包及之前的预览版。第 30 轮因上述直连屏幕校准修正重打了两份 APK。逐项比对后，除签名元数据外只有 `assets/room/app.js` 发生改变，应用清单、资源、原生代码和音频处理器均相同。最终两包已重新验签，页面使用相同的发布资源回归。没有在实体设备或重新安装后的模拟器上重复整套息屏联测。

用独立 ADB 服务 5078，仅允许命名的无账号模拟器。手机为 Android 15 API 35、720 × 1560、320 dpi、端口 5680。电视为 Android TV 16 API 36、1920 × 1080、320 dpi、端口 5682。使用合成信号和无个人资料的测试房间。测试过程中没有在系统安装根证书。模拟器生成的测试身份不得随包发布。

先独立验证播放速度。在这台电脑上禁用来宾的虚拟播放端口时，单独的 AudioTrack 在 10649 毫秒内只走过 7956 毫秒，邻享连续测试首段也未过线。恢复来宾虚拟输出并保留宿主机无声后端后，手机对照测试相邻采样差为 8032 毫秒内播放 8024 毫秒，欠载 0。保留原测试门槛。来宾启用 `hw.audioOutput=yes`，禁用输入，宿主使用 `QEMU_AUDIO_DRV=none` 和 `-no-audio`。每次启动后采样，验证结果再用于排程比较。

```powershell
node native/android/tests/build-signals.mjs
node native/android/tests/audio-clock.mjs --qa
node native/android/tests/audio-clock.mjs --qa --tv-image
node native/android/tests/preview-device.mjs --qa --https --reopen --continuous --mixed
node native/android/tests/preview-device.mjs --qa --https --reopen --mixed
node native/android/tests/preview-device.mjs --qa --https --no-reopen --outage
node native/android/tests/preview-device.mjs --qa --https --no-reopen --late-recover
node native/android/tests/preview-device.mjs --qa --sender --https --remember-sender
node native/android/tests/preview-device.mjs --qa --sender --https --single
node native/android/tests/preview-device.mjs --qa --sender --https --lock
node native/android/tests/preview-device.mjs --qa --sender --https --audio --only-combined --combined
node native/android/tests/preview-device.mjs --qa --sender --https --audio --only-audio --monitor-long --lock-monitor
node native/android/tests/preview-device.mjs --qa --sender --https --audio --only-audio --monitor-long --lock-monitor --tv-listener
node native/android/tests/preview-device.mjs --qa --sender --https --audio --only-audio --monitor-long --lock-monitor --tv-listener --continuous
node native/android/tests/preview-device.mjs --qa --tv-image --https --outputs --continuous
node native/android/tests/preview-device.mjs --qa --tv-image --https --remember-tv
node native/android/tests/preview-device.mjs --qa --tv-image --https --remember-tv --outputs
node native/android/tests/preview-device.mjs --qa --tv-image --together --no-reopen
```

每个信号包为 40 毫秒，每个输出块为 10 毫秒。有效块指至少含一个非零样本的输出块。连续抽样统计预热后新增的写入和拒收，不能用来断言真实扬声器无丢包、无声学回声或达到固定误差。

| 息屏期间持续收听 |       时长 | 有效块 / 写入块 |    占比 | 接收包 | 新增拒收 |
| ---------------- | ---------: | --------------: | ------: | -----: | -------: |
| 手机播放列表     | 123.951 秒 |   12395 / 12395 | 100.00% |   3099 |        0 |
| 手机实时声音     | 123.906 秒 |   12381 / 12390 |  99.93% |   3095 |        0 |
| 电视播放列表     | 186.321 秒 |   18612 / 18624 |  99.94% |   4644 |        0 |

对应预览测试日志为 `artifacts/native05-phone-long8.log` 和 `artifacts/native05-tv-long8.log`。独立 AudioTrack 复核中，手机实际计时 8023 毫秒、播放 8024 毫秒，电视分别为 8039 和 8024 毫秒，两端欠载计数均为零。Windows 的 `native05-win-test21a.log` 与 `native05-win-test21b.log` 分别记录一轮解压版和单文件版，共四次程序自测。

手机在同一 HTTPS 房间强制关闭后连续三次恢复身份。两种声音同时收听时，暂停列表后应用声音仍播放，停止实时源后列表可以恢复。列表待机两分钟到期不终止另一路。最后一路退出后服务释放。电视只用方向键输入地址和配对码，首次证书提示默认取消，通过核对后选左前，进入原生输出设置调节 ±1 秒、±50 毫秒和归零。另用电视容器模拟测试五秒档、两种补偿、全屏、平移和移除配对引导后的输出入口。

手机授予系统录屏权限后，测试画面的颜色、裁剪尺寸和切源均经接收画面核对。整屏分享返回连接页只发送遮挡画面，锁屏后停止，解锁不自行续传。单应用分享时切换到另一测试应用，未发送另一个应用的蓝色内容。独立发送端可永久记住配对，重开不必再填配对码，系统投屏授权仍会出现。

### 实时收听断线恢复

测试只在临时房间里断开接收端的 WebSocket。主机持续发送测试信号，模拟器保持锁屏，电脑和模拟器的实际网络不变。修订前，最后一个音频包播完约一分钟后，原生播放器会提前退出。修订后，实时收听服务与客户端均为两分钟恢复期。只有收到音频包才更新音频活动时间，握手重试不会延长等待。其他音频的空闲保护、列表待机以及用户手动停止相互独立。

在 `artifacts/native05-phone-outage16.log` 中，短暂断线后恢复并有信号。随后连续阻断，105 秒时累计重试 16 次，前台服务仍在等待，120159 毫秒时已释放。

在 `artifacts/native05-phone-late16.log` 中，连续阻断 90 秒后恢复网络。手机保持锁屏，自动重新订阅。恢复后约五秒内发送 128 包、接收 128 包、有效输出 507 / 507 块，新增拒收 0。媒体键停止后立即释放服务和订阅。

用第 21 轮手机 APK 复测，`artifacts/native05-phone-outage23.log` 记录断线后第 105 秒累计重试 16 次，第 120269 毫秒释放服务。`artifacts/native05-phone-late23.log` 记录断线 90 秒后在锁屏状态恢复。接下来的约五秒内，服务端发送计数增加 134，手机接收计数增加 130，522 / 522 个输出块含信号，新增拒收 0。两边读取计数的时间不同，不能根据计数差推算丢包率。重连后可立即手动停止并取消订阅。

### 手机分享并回听

第一轮有一个合成播放器在进入后台后已经静音。改用两个独立 UID 的前台媒体播放测试服务，并在切换前后逐路核对有效信号。测试服务只装在一次性模拟器里，正式 APK 未打包它们。

- 两路均播放时，关闭回听前 3 秒分别收到 75 和 75 个有效包，关闭后 3 秒分别为 74 和 75 个。两路各保留一个远端订阅。
- 重新开启回听，切换到 ±5 秒档并按五次 +1 秒。确认目标为 10000 毫秒，远端只跟随 5 秒档。仅分享声音时锁屏，在约 24.52 秒的三段稳定抽样中，接收 1226 个包，新增拒收 0 个，输出 2452 块，其中 2440 块有信号，占 99.51%。停止第一路后第二路继续，最后一路停止后正常关闭连接。见 `artifacts/native05-monitor-max13.log`。
- [Android 播放采集](https://developer.android.com/media/platform/av-capture)仍受来源应用和系统限制。有原声时的回声、厂商省电策略和扬声器实际输出待实体设备试听。不同 Android 版本也可能在锁屏时结束系统授予的采集，单纯收听无需录屏权限。

### 手机分享时同时使用手机和电视收听

两台模拟器安装手机和电视的独立预览 APK，连接同一个临时 HTTPS 房间。手机从两个测试播放器采集声音并开启本机回听，电视分别订阅两路后息屏。另有一个观测端直接检查两路独立 PCM。手机切档只同步中心值，后续对本机的偏移不发送给电视。

在 `artifacts/native05-monitor-pair20.log` 中，电视跟随手机从 1 秒切到 5 秒，原生播放器仍在写入，但有一次采样显示已连续 6489 毫秒未收到来自页面的音频。把每路最多数百个预排节点改为按需创建、上限 20 个后，用相同操作复测。

- 在 `artifacts/native05-monitor-pair21.log` 中，关闭手机回听期间，电视 319 / 319 块有信号。手机重开回听并从 1 秒档切到 5 秒档，再加五次 1 秒。从第一档到 10 秒的检查点之间，电视 1577 / 1577 块有信号，检查点距最近一个原生输入包为 20 至 83 毫秒。
- 两端息屏后的三段连续采样中，手机 2507 / 2507 块有信号，电视 2505 / 2505 块有信号，期间两端均未新增拒收。手机重新开启回听至测试结束累计拒收 2 包。停止一路后电视仍能播放另一路，停止最后一路后电视释放服务。手机按两路分别计输入，电视按两路混合后计输入，不能直接比较包数。
- 同一对第 21 轮 APK 再测 15 段，见 `artifacts/native05-monitor-pair22.log`。手机回听设为 10 秒，电视随档位设为 5 秒。切档期间电视 1572 / 1572 块有效。随后两端同时息屏，连续 125387 毫秒内手机 12530 / 12530 块、电视 12532 / 12532 块含有效信号，分别接收 6265 和 3132 个输入包，两端均未新增拒收。该项专门测偏移隔离和连续播放，两个播放目标故意不同，不能用来衡量同一目标下的音箱时差。
- 另用带序号的样本逐帧核验 1、5、10 秒切换、断流后播完已授权音频、撤销后旧回调失效、自动校时不回播已播的半包，以及后台每 120 毫秒批量派发事件。见 `tests/native-live-preview.mjs`。

### 手机与电视一起播放

电视的图形软件后端多次使 Windows 上的模拟器进程在重开应用时退出。更改仅限本轮测试镜像，改为 `-gpu host` 后，独立时钟测得 8027 毫秒内播放 8024 毫秒，欠载 0。用遥控器核对主机证书并选择「永久」，退回桌面后强制停止应用。重新打开时上次地址存在，选择连接后只调用了一次设备授权恢复接口，没有再次输入配对码。左前声道、锁屏收听、媒体暂停、断线重连和停止均通过。见 `artifacts/native05-tv-clocktest17.log` 与 `artifacts/native05-tv-remember17.log`。

在电视上使用过指针再换回遥控器，系统原先可能没有把焦点放回证书对话框的「取消」。调整电视窗口挂载后的焦点逻辑后，`artifacts/native05-monitor-pair21.log` 确认「取消」已获得焦点，未勾选核对时「信任」不可用。

用第 21 轮电视 APK 在一次流程中验证永久记忆和输出调节时，`artifacts/native05-tv-confirm23.log` 在取消声道列表后未定位到延迟按钮。单独复测输出面板通过，见 `artifacts/native05-tv-outputs24.log`。测试脚本改为等输出面板重新获得焦点才发送下一个方向键，并记录焦点路径。随后 `artifacts/native05-tv-restart25.log` 在同一轮通过永久记忆、进程重启免配对、选择左前声道、展开与取消输出声道菜单、从音量条进入延迟按钮、±1 秒和 ±50 毫秒的四个方向、归零、后台与息屏播放、断线恢复和停止。

同轮手机验证见 `artifacts/native05-phone-mix25.log`。三次重启均免配对码入房。息屏断线恢复后，播放列表和实时声音同播、仅暂停列表两段分别有 511 / 511 个输出块含信号。停止实时声音并恢复列表后为 494 / 505 块。切换到混合播放前后累计拒收 11 包，以上三段抽样期间新增拒收均为 0。最后停止收听，前台服务已释放。

电视选左前、手机选右前。两个应用同时息屏测试，左侧单独有声时右侧 488 个输出块全部静音，右侧单独有声时左侧 488 个输出块全部静音。双侧信号、电视本机暂停不影响手机、主机暂停和同时恢复均通过。见 `artifacts/native05-pair13.log`。

本轮没有实体小米电视、小爱音箱或多只蓝牙音箱可用。电视上的多个输出能否同时发声取决于系统实际授予的路由。各用一台设备带一只音箱的方式，已验证两个软件输出的声道隔离和播放控制。
