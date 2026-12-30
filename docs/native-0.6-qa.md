# 邻享 0.6.0 原生观影验证记录

[本机归档与试播说明位置](ROLLBACK.md) · [观影与调音接口](native-0.6-cinema.md) · 校验清单位于 `release-archive/0.6.0/SHA256SUMS-native-0.6.0.txt`。

## 结论适用范围

本轮在 Windows x64 主机、两台独立的 Android 手机模拟器（API 35）和一台 Android TV 电视模拟器（API 36）上运行。测试用临时房间、模拟 NAS 和合成的左右声道短音。主机的日常房间、个人浏览器、真实媒体文件和物理音箱不参与。模拟器使用无声输出，脚本检查解码后的 PCM、进度、排程时间和原生输出前的信号计数。

**没有测量实体音箱的声学延迟。** 文件时间戳、系统音频队列、屏幕刷新和人耳听到声音是不同的测量位置。无法用本页数据保证小米电视、两部不同手机、小爱音箱、蓝牙或其他无线输出之间的实际误差。系统休眠策略、电视端第三方 APK 安装、硬件解码器、网盘文件提供器和多蓝牙路由仍需按机型验证。

## 安装包

- Windows 单文件和解压版都以独立临时目录运行自测，覆盖 WebView2、主机启动和关闭、HTTPS、证书更换阻断、WSS、记住设备、授权撤销和模拟 WASAPI 输出。Windows 未做发行者签名。
- 手机包 `lan.nearcast` 和电视包 `lan.nearcast.tv` 均为 0.6.0，版本号 6，最低 API 26、目标 API 35。两份 APK 经对齐、v2 和 v3 签名验证，沿用 0.5 的本地开发签名。电视入口经 Android TV Leanback 启动验证。
- 额外静态复核确认两层 EXE 均为 AMD64，版本 0.6.0.0。单文件内的 ZIP 与发布 ZIP 相同，11 项文件吻合，主程序 14 项资源一致。两个 APK 各含与同版房间匹配的 6 项资源。Windows 内置下载包与单独交付的 APK 逐字节一致。独立复核从 0.3 到 0.6 的七份清单，25 条哈希全部一致。
- 未发布浏览器、iOS 或 macOS 的更新。新版原生房间单独构建到 `artifacts/native-0.6`，不替换普通网页的 `dist`。
- 本轮曾在同一版本号下提供早期试用包，请按本次清单核对。现有 Windows EXE 的 SHA-256 以 `894c6aa1` 开头，手机和电视包分别为 `07d0dc8c` 和 `88cbf589`。最终运行包中 `host.mjs` 的 SHA-256 为 `7800749c2996ff378df48d2305c5db4c992167d3273b62ba4a451f95688d2fb9`。

## 可复现的自动化验证

| 范围                           | 结果                                                                                                                                                                                                              | 日志                                                                                |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 类型、协议、房间和接收器       | 类型检查通过。主测试 307 项，原生专项 198 项，均无失败和跳过。含 33 项选片断线、授权、窗口和设备续期验证                                                                                                          | `picker-final-ts6.log`、`picker-final-node6.log`                                    |
| Android 离线与网络测试         | 观影 10,279 项断言，播放输入 130 项，手机和电视各执行选片 58 项、回听、实时订阅及网关测试。另用 JVM 与本机 HTTPS 服务验证 401、207、首尾 206 和含中文路径                                                         | `picker-ticket-java6.log`、`picker-final-cand6.log`                                 |
| Windows 两个成品入口和旧版检查 | 单文件和解压版均通过主机、WebView2、原生收听与分享自测。复验两层 EXE 架构、完整资源列表、APK 与 0.5 的签名延续和历版哈希                                                                                          | `publish-picker6.log`、`audit-picker6.log`                                          |
| 成品房间与开放接口             | 使用包内的主机代码，在临时 HTTPS 房间完整下载两份 APK。四个 WSS 会话中只有选择收听的两端收到相同的音频包。能力查询、调音授权与确认、撤权、旧代号拒绝、结束放映均通过                                              | `publish-picker6.log`                                                               |
| 安卓本地选片                   | 手机从系统选择器选中合成片。电视在独立测试镜像内授予视频权限，媒体库列出新片，遥控选片、左右声道、确认结束、清理测试片与索引均通过                                                                                | `picker-local-release6.log`、`picker-catalog-tv6.log`                               |
| NAS 与文件读取                 | 手机和电视在模拟 WebDAV、DLNA 目录中进入子目录、选片、读取分段并向两端发送。DLNA 在客户端测试时手填描述地址，自动发现只检查模拟报文。没有接入真实 NAS 或网盘帐号                                                  | `picker-catalog-isolated6.log`、`picker-catalog-tv6.log`、`picker-ticket-java6.log` |
| 手机上的放映与电视遥控放映     | 两端均在发布影片前拒绝忽略分段请求的服务器。改用支持分段的地址后，预读、暂停、跳转 10 秒、同播、关闭本机扬声器、远端继续及结束释放均通过                                                                          | `picker-catalog-isolated6.log`、`picker-catalog-tv6.log`                            |
| 手机和电视 HTTPS               | 应用内确认测试证书，重启免配对码。电视遥控选永久、改声道、调输出延迟。手机和电视息屏、媒体键暂停恢复和断线重连均通过。手机同时收听播放列表和应用声音时可单独暂停一路                                              | `picker-phoneaudio6.log`、`picker-remember-tv6.log`、`picker-gap6.log`              |
| 应用声音分享                   | 模拟手机只静音本机回听后，3 秒内本机回听有效信号为零，两路远端各收到 77 个有声包。关闭回听后 3 秒内两路远端各收到 74 个有声包。另测预设恢复、±1 秒、±50 毫秒、归零、10 秒上限、息屏约 24.5 秒、逐路停止和屏幕伴音 | `picker-phoneaudio6.log`                                                            |
| 观影息屏与组音量               | 模拟手机媒体音量键降一档并恢复，系统与邻享读数一致。通知不打断收听，完整焦点中断、手动暂停、调音授权、组静音和恢复、断开撤权、左右信号隔离、媒体键以及电视待播到期均通过                                          | `picker-phoneaudio6.log`、`sleep-fixed6.log`、`sleep-expire6.log`                   |
| Windows 解码与原生界面         | 32、44.1 和 48 kHz、音画起点不同、原声直出关闭、单侧信号、切换电视出声、本机静音及恢复、调音授权、撤销、离线提示、手机窄屏、电视遥控焦点、重新缓冲及暂停键取消均通过                                              | `picker-edge6.log`                                                                  |
| 屏幕和应用声音                 | 发送端与两台接收端的补偿、页面隔离、直连和中转清理均通过。电视四种显示尺寸与遥控器操作通过                                                                                                                        | `picker-ux6.log`                                                                    |

日志位于 `artifacts/native-0.6/qa-results`。表中同时包含开发阶段的针对性回归和成品验证，分发文件以 SHA-256 清单为准。

## 同步测量

- [校准片](https://github.com/user1526/nearcast-lan/releases/download/v0.7.0/Nearcast-AV-check.mp4) 长 120 秒，1280 × 720，25 帧每秒，AAC 双声道 48 kHz。5 次仅左、5 次仅右、100 次两侧同时。Android 通过系统选择器读取、Windows 通过本机播放器读取，左右合计 210 个脉冲的解码起点最大偏差均约 0.23 毫秒。同步脉冲在两个声道落在相同采样点。记录见 `picker-catalog-isolated6.log` 和 `picker-edge6.log`。
- 模拟时钟快慢各 100 ppm，连续运行五分钟。Windows 在物理输出提前一秒、零补偿和延后一秒时，音频包边界最大偏差 47 帧。Android 在提前一秒、零补偿和延后五秒时，阶跃输入最大偏差 47 帧，连续时钟下 24 帧。在 48 kHz 下 48 帧为 1 毫秒。两端都验证了单侧缺少一个 40 毫秒包后，后面的正常包不会提前覆盖缺口。
- 专项回归还覆盖暂停或切片清空旧队列、迟到的片源读取被丢弃、重设片源时不串音、声道变化只在接收端应用一次、组音量需原生确认、撤权不突然放大、移除一路实时音频后编码器不再送出旧混音。
- 调试中模拟器曾出现画面短暂停顿和音频预读耗尽。Android 现在允许一次调度停顿后丢弃过期画面并追赶。画面持续落后、片源真正中断或预读将耗尽仍会保护暂停。系统繁忙时可能需要在放映设备上恢复。

### 文件管理器与网盘选片

- 手机和电视的系统视频选择入口曾优先打开照片页。使用系统应用选择框时，本次测试仍跳转到照片页。现由邻享列出可处理视频选择的应用，仍保留系统入口。测试应用只为本次验证生成，不申请存储或网络权限。验证结束后核对应用标识并卸载。
- 在同一个临时提供器里，先提供一个已知长度、不可定位的管道。手机和电视均在发布前提示「片源无法提前读取」，两端收包为零。随后提供嵌在 APK 中、起点不为零的同一段视频。手机触屏、电视遥控器均成功选择应用，手机放映时两个软件接收端各收到 109 个连续包，电视放映时各收到 103 个连续包，结束放映后释放资源。此次手机和电视分别在外部应用等了 37.093 和 37.122 秒才点选可读取的影片，期间均发生过后台断线。发布时四个成员身份全部恢复，手动播放前发包数均为零。见 `picker-catalog-isolated6.log` 和 `picker-catalog-tv6.log`。
- 模拟手机在 WebDAV 表单填写临时帐号。测试服务核对根目录、视频目录和每个视频分段中的 Basic 登录信息。两次目录请求和三次分段响应均符合预期。另用 JVM 上的同一网络读取器对照 HTTPS 流程，仅信任本次测试身份，保留 TLS 地址校验。见 `picker-catalog-isolated6.log`、`picker-ticket-java6.log`。两项测试没有使用个人帐号或真实 NAS。
- 早期测试偶尔在选中校准片前回到房间。改为只核对随机测试片的索引和文件大小后，单独复测通过，但在原有顺序下再次复现。见 `rebase-catalog-phone6.log`、`rebase-local6.log`、`rebase-catalog-phone6b.log`。让系统选片器停在前台不操作，房间成员在 5.554 秒时从 4 降到 3，到 7.077 秒时选片器已关闭。见 `picker-wait6.log`。
- 模拟手机的系统日志显示，安卓在邻享窗口进入后台约 5 秒后收回了该应用的 TCP 连接。断线清理触发了本机的取消选片。尝试只保持网页调度仍复现，见 `picker-pending6.log`。最终没有延长网页后台运行时间，也没有添加服务或权限。仅保留尚未发起预读的选片，在窗口可见、身份恢复且房间空闲后才开始预读。
- 第一轮修复在普通房间和 HTTPS 房间均让选片器保持至少 35 秒，随后确认原成员身份、手动开播和左右输出。两次各端分别收到 102 和 100 个连续包，见 `picker-rejoin6.log`、`picker-tls6.log`。继续等 110 秒后，原来的 90 秒连接凭据已经失效，旧逻辑虽能选中视频，却没有继续预读，见 `picker-ticket-before6.log`。
- 修复后，勾选「记住此设备」的模拟手机在 5.702 秒时暂时离开 HTTPS 房间，系统选片器保持了 110.076 秒。返回时原来的主机和两个接收端身份不变，只有放映端领取了新凭据。开播前接收数为零，手动播放后两侧各收到 108 个连续包。见 `picker-ticket6.log`。模拟消息测试另覆盖换房、撤权、房主重启、其他人先放片、主动退出、取消、连接确认超时和已经开始预读的情形，见 `picker-final-node6.log`。
- 续期还需要核对安卓报告的实际房间地址。修复前，仅靠主机报告的 HTTPS 标志，地址为 HTTP、缺失或发生变化时，仍能带回旧选片。修复后以上三种情况均清理旧选片。另测本机窗口隐藏且播放器页面尚未挂载时不能预读。前后记录见 `picker-origin-before6.log`、`picker-final-node6.log`。
- 最后在交付目录中的 Windows 运行包和手机 APK 重测。两个临时房间都在应用内核对证书。手机让选择器停留 35.073 秒时，原来的 4 个成员全部恢复。勾选记住设备并停留 110.081 秒时，仅放映端获得新的身份。两次都是选片结束后先停在零点，手动开播后，左、右声道接收端每次各收到了 106、107 个连续包。见 `picker-local-release6.log`。

### 息屏和待播

- 在模拟手机上复现了息屏约五分钟后无声。第 295 秒，原生服务仍能收包。第 302 秒，计数停在 7,569，最近一个包距当时 5,306 毫秒。到第 315 秒已经掉出房间，但原生前台服务仍在写入。见 `sleep-baseline6.log`。双手机同播时也曾在第 287.032 秒触发了整组保护暂停。见 `reserve-hour6b.log`。
- 调整房间页在前台媒体服务运行期间的调度后，同一环境第 302 秒最近一个包的年龄是 1 毫秒。到第 635 秒已经接收 16,032 个包，拒绝 0 个，最近一个包的年龄是 20 毫秒。继续检查媒体键、组内调音、断开和释放，全部通过。见 `sleep-fixed6.log`。
- 应用声音的低延迟选项在本次测试环境显示 300 毫秒目标。模拟手机通过 HTTPS 房间息屏连续接收约 374 秒，第一个阶段末尾累计接收 9,528 包，拒绝 0 包。断流 90 秒后自动重连，重连后可立即手动停止。此数值描述缓冲目标，耳朵听到的延迟仍要实测。见 `sleep-fast6.log`。
- 另一次复测在第 11 个约十秒的窗口内，有效声音块为 810 / 1,035，原生端距上次接纳 PCM 为 2,511 毫秒，低于本段 80% 的验收线，当次测试失败。此时仍有一条房间连接。首轮没有分段计数，无法判断声音停在何处，也不能认定是后文的采集停顿问题。见 `hold-fast6.log`。增加计数后，未改变产品和验收线，关闭同时运行的测试电视，在同一手机上再次测试。第 11 段发送、转发各 260 包，原生端接纳 261 包，1,040 个输出块全部有信号。36 段累计 373.327 秒，有效信号占比 99.84%，断线 90 秒后恢复。见 `hold-fast6b.log`。
- 修复时间戳处理后使用相同手机和房间配置，连续息屏 373.056 秒，发送与转发各 9,328 包。原生接纳 9,326 个由 Web Audio 重新分包的 PCM，拒收 0。在 37,304 个输出块中有 37,259 个含有效信号，占 99.88%。随后主动在发送端停采 520 毫秒，保持包号连续。首包时间落后 546 毫秒，716 毫秒后重新对时。恢复后观察约三秒，手机新增 77 包、307 个写入块均有信号。重新对时的耗时与持续播放的音画偏差不同。短断线和 90 秒中断后均能继续，手动停止可正常释放。见 `rebase-gap6.log`。
- 最终交付包选择低延迟，目标 300 毫秒。模拟手机连续息屏 373.448 秒，发送和转发各 9,338 包，原生接纳 9,339 个重新分包的 PCM，拒收 0。37,344 个写入块中有 37,305 个含有效信号，占 99.90%。在发送端停采 520 毫秒后，重新对时用时 688 毫秒，恢复观察期收到 77 包，308 个写入块均有信号。短断线和 90 秒中断后均自动恢复，手动停止可正常取消订阅。见 `picker-gap6.log`。
- 另让模拟电视息屏并保持观影待播。十分钟到期后，设备退出收听并释放媒体前台服务，仍留在房间内。见 `sleep-expire6.log`。这些是开发期间的专项对照，真机厂商的后台管控和省电策略可能不同。

#### 系统提示、焦点中断和手动暂停

在同一台专用模拟手机上，临时安装一个不申请权限、不出声的应用。由它向系统请求音频焦点，核对用途、实际授予和归还结果。测试后根据本次生成的版本标记确认身份并卸载。两次观察窗口长度略有差异，统计报告的是每段窗口内的增量。

| 允许暂时降低音量的提示 | 新接收音频包 | 写入声音块 | 其中有声 | 本机暂停 | 向房间上报暂停 |
| ---------------------- | ------------ | ---------- | -------- | -------- | -------------- |
| 修订前                 | 0            | 274        | 0        | 是       | 1 次           |
| 修订后                 | 74           | 297        | 297      | 否       | 0 次           |

修订后测试应用持有该类焦点 3.531 秒，房间时间和手机输出持续前进。这次走了系统自动处理的路径，未触发应用端手动降低音量的备用分支。另请求需要让出声音的临时焦点，本机暂停并在归还时自动恢复。再次中断时手动按下暂停，归还焦点后仍保持暂停，直到按系统播放键。检查的是系统焦点事件、数字声音和播放状态，没有测量通知期间实际音量降低多少。见 `focus-before6b.log`、`focus-new6.log`。使用本次手机 APK 复测，提示期间新增 74 个包，301 个输出块均有目标信号，手动暂停仍优先。见 `picker-phoneaudio6.log`。

### Windows 开房、电视放映与两台手机息屏

Windows 启动打包主机，在独立的 HTTPS 房间里由模拟电视从模拟 NAS 选片。两台手机分别配对、选择左右声道并息屏。每台都安装自己的手机 APK 实例。电视从「只用外部音箱」开始，片源的声音每 5 秒换一次方向。检查点是各自交给系统输出前的有效音频块。

- 首轮 720p 联播中，四个观察窗口里，指定侧分别输出 243、245、244、240 个有效声音块，另一侧均为 0。切到「电视也参与同播」再切回时，两部手机继续播放。左侧手机按系统暂停后，电视停在 52.606 秒，恢复后从原位置继续。右侧掉线触发保护暂停，结束后各端释放资源。见 `nas-pair6.log`。
- 早期联调时已按字节核对 Windows 运行包中的主机和 6 个房间文件。独立测试只使用临时证书。手机和电视都在应用内确认指纹，没有安装系统证书。当时的主机代码 `host.mjs` 的 SHA-256 为 `bfcdbf316c61f56ddcafa1b48f5aeeba28dccce7d6bd57d388b3fa0dcbfad19f`。
- 早期试用版嵌入两份 APK 后，再核对运行包中的 9 项内容，改从交付目录安装手机包和电视包复测。四个交替声道窗口通过，电视加入或退出均未中断双机播放。手机媒体键暂停后从 55.790 秒继续，断开一侧时全组保护暂停。见 `release-pair6.log`。
- 在 160 × 96、25 帧每秒的合成片上，单独检查收听端长时间息屏。连续 3,600.118 秒内，电视收到 90,003 次画面回调，最大间隔 40 毫秒。左右手机各收 90,003 包，均未拒收，分别写入 360,003 和 360,006 个 10 毫秒声音块。每 5 分钟检查一次左侧和一次右侧，24 次均通过。随后切换电视参与、手机系统暂停与恢复、单侧断开及结束放映均通过。见 `nas-hour6.log`。

#### 720p 连续一小时

测试使用本次交付的 Windows 运行包、电视 APK 和两份独立安装的手机 APK。Windows 只开房，模拟电视从模拟 NAS 逐段读片。片长 4,000 秒，分辨率 1280 × 720，25 帧每秒，约 3.31 Mb/s。模拟 NAS 按顺序给各分段增加 30、90、45、120、60、220、80 毫秒的等待并循环。全程没有并行编译、浏览器测试或其他模拟器任务。

- 两部手机分别选左、右声道，均在息屏中完成。先检查四个交替声道窗口，再连续观察 3,600.103 秒。从开始计时到结束保持同一个播放代号，中途没有暂停、跳转或自动重播。每分钟检查画面与两侧输出，每五分钟抽查左右各一次，24 次均通过。
- 一小时内，电视收到 90,003 次画面渲染回调，平均每秒 25 次。系统上报的时间戳最大间隔 40 毫秒，没有达到一秒的间隔。到计时结束时，解码器没有主动丢弃过期画面。向渲染器提交画面的最大间隔为 103 毫秒。系统可能批量通知或返回请求时刻，不能由此推断电视面板的实际刷新时间。
- 左、右手机在计时段内各接纳 90,002 包，均无拒收，每侧写入 360,010 个 10 毫秒音频块。计数通过两个独立的系统接口异步读取，计数相同也不能证明两端实际同时出声。
- 满一小时后让电视加入同播，再切回只用手机，播放代号保持不变。左手机按暂停后，电视停在 3,646.258 秒。恢复后从该点继续，右侧掉线时整组暂停，结束后释放资源。包含这部分操作，模拟 NAS 收到 5,788 次分段请求，完成 5,787 次响应，重复传送约占不同字节总量的 0.36%。见 `picker-hour6.log`。

修复外部选片流程前的一版也完成了 3,600.090 秒的同类测试。24 次声道抽查通过，左右两部手机各收 90,004 包，均无拒收，见 `rebase-hour6.log`。更早几次高清长测中的画面停顿与系统提示中断见文末。实际延迟仍需在真实电视、手机和路由器上验证。

#### 播放中把右手机提前五秒，再归零

在成品 Windows 房间、电视和两部手机上使用 4,000 秒的 720p 合成片，原始声音每五秒左右交替。启动时核对打包主机与九个运行文件。先后测试电视参与和退出、左机按暂停触发停片、从 45.232 秒继续。随后唤醒右机，把「本机声音补偿」一次拖到 −5000 毫秒。房间没有把任何一侧标为掉线或暂停。电视在 61.635 秒停片，重新预读后从相同的位置继续，新画面开始前的预留为 6,649 毫秒。

下表每格为有声块数 / 写入块数。两部手机都在息屏下抽样，每次约两秒。左侧补偿保持为零。将右侧提前五秒，合成片下一段的右声道正好与当前左声道同时播放。右侧归零后再次左右交替。

| 右侧补偿   | 当前原始发声侧 | 左手机    | 右手机    | 电视画面更新 |
| ---------- | -------------- | --------- | --------- | ------------ |
| −5000 毫秒 | 右             | 0 / 211   | 0 / 211   | 53 次        |
| −5000 毫秒 | 左             | 208 / 208 | 211 / 211 | 53 次        |
| 归零       | 右             | 0 / 211   | 210 / 210 | 52 次        |
| 归零       | 左             | 211 / 211 | 0 / 211   | 52 次        |

归零期间没有新的暂停或重启。随后右侧离开房间，电视保护暂停。退出后两侧的观影输出释放。此测试确认了补偿方向、输出内容和恢复流程，无法验证 1 毫秒精调后的听感。此次交付包见 `picker-retune6.log`，之前的同类试验见 `release-retune6.log`。

#### 720p 长片跳转

- 使用交付目录内的程序，电视从模拟 NAS 读取 4,000 秒的 720p 运动片，约 3.31 Mb/s，文件大小 1,654,497,384 字节。两台手机息屏。测试前单独检查音频与视频轨道时长、采样间隔、并发与重叠分段、请求越界及统计。见 `hd-nas-seed6.log`。
- 电视遥控器前进、后退各 10 次，每次 10 秒。20 次全部收到暂停和自动恢复两次状态更新，每次均从暂停确认的位置重播。从发送遥控器确定键到房间预定开播时间为 3,171 至 3,644 毫秒。此数值包含定位、重新预读和同步等待，不能当作画面与声音之间的偏差。
- 每次恢复后在一个 5 秒单侧信号窗口内检查两次，左右各覆盖 10 个窗口。每个观察区间电视更新 58 至 60 次，每台手机新增 56 至 60 包。指定发声侧新增 231 至 238 个有声块，另一侧均为零。所有采样均在第一次窗口内完成。最后断开右侧，电视保护暂停，退出并释放。见 `release-seeks6d.log`。此前一轮相同场景的 20 次跳转也全部通过，预定开播等待为 3,573 至 4,787 毫秒，见 `release-seeks6c.log`。

### Windows 一小时播放与 20 次跳转

在同一台 Windows 主机上用隔离的 Edge、临时房间和两路模拟原生接收队列播放合成片。短测记录在 `picker-edge6.log`，一小时及跳转原始记录在 `picker-endurance6.log`。两次测试使用同一份房间界面，`app.js` 的 SHA-256 为 `bcac663b3913a10baf4f32c2365d2988ec2afea7dab93d35aff86d2c05d2ca37`。

| 指标                                                  | 连续 60 分钟 | 含后续 20 次跳转 |
| ----------------------------------------------------- | ------------ | ---------------- |
| 左右排程对数                                          | 90,068       | 91,608           |
| 两侧排程差的第 95 百分位 / 最大值                     | 1 / 2 毫秒   | 1 / 2 毫秒       |
| 同时有画面和两侧声音的短音样本                        | 14,405       | 14,545           |
| 左侧排程与预计显示时刻的绝对差，第 95 百分位 / 最大值 | 10 / 61 毫秒 | 10 / 61 毫秒     |
| 右侧排程与预计显示时刻的绝对差，第 95 百分位 / 最大值 | 10 / 61 毫秒 | 10 / 61 毫秒     |
| 缺少画面回调的闪光                                    | 0            | 0                |

- 两端各收到 92,007 个音频包。没有检测到传输缺口、旧包复用、错误采样或迟到排程。清空队列时没有未配对的未来包。连续播放时最长画面回调间隔 70 毫秒，左、右队列最长写入间隔分别为 74 和 73 毫秒。
- 预计显示时刻使用 Edge 回报的 `expectedDisplayTime` 并按当时的时钟换算。一小时后，固定起点对照的时钟偏差绝对值为 0 毫秒。未收到回调的闪光没有补值。测试检查软件时钟、包内容和排程队列，不能换算为小米电视显示面板和手机扬声器的实测延迟。
- 48 kHz 双声道连续输入另有逐字节回归。1,870 个输入缓冲区、11,051,520 个输出字节与逐样本参考实现一致，覆盖非整帧定位、空洞、重复、倒退、末尾、不同采样率和单声道。见 `rc-java6.log`。

### 安卓电视的高清片与遥控器

模拟 NAS 逐段返回约 49 至 51 MB 的两分钟测试片，1280 × 720、每秒 25 帧。每段的额外等待按 30、90、45、120、60、220、80 毫秒循环。该组使用一台 Android TV 模拟器和临时房间中的两路软件收听端。

- 交付版播放到第 120 秒，两端各收到 3,000 个连续音频包。NAS 源文件 50,463,670 字节，193 个不同的分段共请求 194 次，响应体合计 50,595,692 字节。自然片尾可以直接退出，选片入口恢复，本机观影输出关闭。见 `picker-stress-tv6.log`。
- 第 110.113 秒，电视累计收到 2,753 次帧渲染回调，报告的最大间隔为 40 毫秒。[Android 的画面回调说明](https://developer.android.com/reference/android/media/MediaCodec.OnFrameRenderedListener)指出，回调可能延迟或批量到达。这里记录系统报告的时间。它不能代表电视面板实际亮起的时刻。
- 另一组测试使用方向键、确认键和返回键。内嵌和全屏均有画面变化，播放位置没有意外跳转。暂停后切换全屏再返回，原位置的 21,293 个采样点均保持一致。向前跳转 10 秒后画面重新运动。中途退出仍需二次确认，确认框没有被视频层遮挡。此前两端各收到 1,309 包，读取 100 个分段，见 `hold-screen6.log`。使用交付版电视 APK 再次测试，暂停后同样核对 21,293 个采样点，差异为零。恢复后两次抽样有 2,468 个采样点变化。确认弹窗没有被视频覆盖，测试共读取 97 个分段，两个接收端各收到 1,255 包。见 `picker-screen6.log`。

- 另测网络中断。模拟 NAS 接到首个被阻塞的分段请求约 5.4 秒后，已确认旧请求关闭且电视暂停在 7.959 秒。让 NAS 再离线 30 秒，影片、进度和两侧收听关系不变，没有新请求或音频包。恢复网络后先确认旧声音没有重放，再手动从暂停位置继续。随后暂停、跳转、切换电视出声和确认结束，两个收听端各收到 1,603 个包。见 `picker-stress-tv6.log`。
- 同一轮还用模拟电视的快进和暂停媒体键验证等待预读时的操作。测试 NAS 暂缓下一批分段，快进后立即按暂停。数据重新送达后仍停在 23.155 秒，两个收听端包数维持在各 387。按播放后才从 23.155 秒继续。见 `picker-stress-tv6.log`。
- 另用一段 40 秒的高清片，把所有声音数据放在视频数据之前，只延迟两个视频分段。测试电视 APK 首次在 11.037 秒暂停，两个软件收听端各有 2,203 毫秒音频余量。电视取消旧请求，带上 `If-Range` 重新读取首段，在 570 毫秒后拿到同一进度的新开播确认。该耗时未包括预定开播前的等待。第二次在 22.649 秒暂停，4 秒内没有新请求和新音频包。遥控器确认后从该点继续，三段播放都验证了电视画面和两侧音频更新。见 `picker-stress-tv6.log`。
- 在首次保护暂停时把模拟 NAS 离线 25 秒，阻断自动重新预读。旧视频请求在约 2,094 毫秒后取消，电视保留 11.030 秒的暂停点。网络恢复后仍等待手动播放，遥控器确认后两侧收到的第一组数据从 11.030 秒开始。见 `picker-stress-tv6.log`。

### 高码率视频的 NAS 流量

同一台模拟电视连续播放约 22 Mb/s 的 60 秒 720p 合成片。模拟 NAS 将额外响应延迟依次设为 10、20、6、50、8、30 和 12 毫秒，循环执行。每段 256 KiB，末段按实际剩余字节数返回。下表只统计分段响应体。

| 开发阶段             | 请求次数 | 不同分段 | 响应体总字节数 | 相对文件大小 | 左右各收包 |
| -------------------- | -------- | -------- | -------------- | ------------ | ---------- |
| 原缓存               | 1,265    | 633      | 331,518,905    | 1.998 倍     | 1,500      |
| 按电视可用内存调整后 | 633      | 633      | 165,906,067    | 1.000 倍     | 1,500      |

以上均取第一次完整播放到片尾时的计数。对照组因重复读取未通过流量检查，新版通过。见 `nas-bitrate-base6.log` 和 `nas-bitrate-new6.log`。候选版和交付版复测仍为 633 个分段、633 次请求，未重复下载。交付版响应体合计 165,906,067 字节，两端各收到了 1,500 个连续包。见 `rc-high6.log`、`picker-stress-tv6.log`。独立的 JVM 交错读取测试还覆盖 5 至 25 Mb/s、稀疏跳转、预取取消和内存不足。25 Mb/s 模拟 128 MiB 堆上限时请求 239 次，64 MiB 时维持 6 MiB 缓存并请求 478 次。码率波动、跳转或内存不足时仍会重复读取。见 `picker-ticket-java6.log`。

## 回归时发现的问题

- 交付版手机按顺序完成 WebDAV、DLNA、系统选片、临时网盘、直链、播放控制和本机同播切换后，最后一项校准片未能连续播完。进度 95.905 秒时触发画面保护暂停，两个接收端各收到 2,452 包，见 `picker-catalog-phone6.log`。这次手机播放器记录的最后一次检查间隔为 298 毫秒，画面时间戳前进了 240 毫秒，落后 366 毫秒，连续丢弃过期画面约 1,193 毫秒。另一组电视测试在暂停前约 3 秒启动。两项任务同时在这台电脑上运行，不能由此确定具体原因。保留原有保护暂停条件，在手机测试里增加实际画面更新、最近更新时间和卡顿间隔检查。
- 关闭另外一台测试电视，保留同一手机、APK 和原有的测试条件。复跑完整片源流程，接着用系统文件选择器打开两次校准片。两轮分别核对 210 个脉冲，原始时间戳与解码后起音的最大绝对差均为 0.230 毫秒以内。观察段内手机的 `TextureView` 分别新增 1,392 和 1,378 次画面更新，最大间隔分别为 226、263 毫秒，没有一秒以上间隔和保护暂停。更新次数低于片源帧数，不能推断每一帧都已显示。没有同时启动另一个模拟器或编码任务。模拟器在两次完整测试时分别记录 2,998 和 2,999 个 H.264 解码耗时样本。这一计数和纹理更新的统计窗口不同，也不能代表屏幕实际显示帧数。见 `picker-catalog-isolated6.log`、`picker-phone-codec6.log`。
- 补做四轮对照。只启动一台模拟手机，重启后直接从系统选择器播放同一校准片，每次检查到第 116 秒的音频。四核、2 GiB 运行两次，观察段内均新增 2,852 次画面更新，最长间隔分别为 82 和 102 毫秒。重启回双核、1 GiB 后两轮新增 2,842、2,846 次，最长间隔分别为 126、87 毫秒。四轮均无保护暂停，全部 210 个脉冲的最大绝对起音偏差均小于 0.230 毫秒。见 `picker-phone4-6.log`、`picker-phone2-6.log`。两种配置还各抽取一段约 9.5 秒的观察窗口，纹理计数分别增加 236、234 次，见 `picker-window4-6.log`、`picker-window-6.log`。这些窗口同时记录了应用界面的重绘，不能将界面重绘率当成视频帧率。先前的低更新次数未稳定复现，无法从这组结果确定瓶颈。

- 系统繁忙时，在分开的两次读取之间发生线程切换，会把调度停顿算进对时误差。已用单调时钟围住墙钟采样，并检查采样开销。长测画面时间也按当前墙钟与单调时钟的关系换算，保留固定起点的对照值。
- 三台模拟器首次长测在第 141 秒触发保护暂停，电视同时出现约 1.4 秒的界面停顿。停止其他构建后，第二次仍在第 17 秒暂停。另一次诊断发现三次检查共耗时约 1.08 秒，期间解码时间戳仍推进了 560 毫秒，画面已落后 598 毫秒。记录见 `pair-hour1.log`、`pair-hour2.log`、`pair-probe1-watch.log`。
- 更新后的画面保护会区分解码完全停住、短时积压和正在追赶。连续丢帧以解码器真实的丢弃和提交结果计算，避免在两帧之间抽样时误判。同一段诊断数据已经写入离线回归。画面时间戳、电视渲染回调和两部手机的音频写入次数各自独立。
- 第一轮改动后，双核虚拟电视仍在第 285 秒保护暂停。改用四个虚拟核心后，短时 720p 试播通过，但小分辨率长片仍在约 141 秒暂停，前一分钟窗口只更新了 1301 帧。此时解码器在 246 毫秒内推进了 520 毫秒，已在追赶。记录见 `pair-fix1.log`、`pair-fix2.log` 和 `pair-fix2-watch.log`。后续电视显示改为 SurfaceView，补入追赶中的有限恢复、持续超时和暂停清理检查。

- 首次使用电视异步解码时，曾出现解码进度在 251 毫秒内只推进 80 毫秒、画面回调空档达到 1.45 秒的情况。随后为读片、输入、输出和归还画面分别增加本地计时。慢读取未能退出时，禁止两个解码器同时连接同一窗口。暂停期间的异步错误会唤醒等待中的画面线程。
- 旧预读策略下，操作遥控器和不操作界面两种方式分别在 7.930 秒和 7.997 秒保护暂停。第一组已发出 201 个 40 毫秒音频包，只剩约 110 毫秒余量。新策略按码率与音画补偿增加电视端预读，优化常见双声道分包，保留原有 130 毫秒保护。见 `surface-picture5b.log`、`tv-steady5.log` 及上节复测。
- 屏幕共享回归曾因读取瞬时输出延迟与延迟节点采用的值相差约 2 毫秒而超时。校准使用音频图实际应用的值。另一组测试使用 192 kHz 输出，分析器 32,768 个采样点只覆盖约 171 毫秒，三页同时抽样容易错过每 400 毫秒一次的脉冲。现在分别记录实际起音时刻，再对齐同一周期内的独立脉冲。检查自动补偿后再按主机 ±50 毫秒，固定参考支路分别测得 +50 和 −50 毫秒。每个阶段三页均配到 13 个脉冲。两接收端的相对时差还会随传输估算变化，无法由手动步长推断整体音画误差。见 `trace-pulse6d.log`、`rc-ux6.log`。
- 交付版另测屏幕共享的 WebRTC 伴音。连续匹配 13 组测试脉冲。以发送端自己的固定参考支路为准，点「+50 ms」和「−50 ms」后分别测得 +50 和 −50 毫秒。发送端补偿为零时，两台接收端相对它的中位差在两次抽样中从 +20、−16 毫秒变到 −58、−63 毫秒。调节步长的验证通过，接收端相对发送端仍会随网络和排程变化。此项检查的是浏览器音频节点，和观影时按影片时间戳预读、独立收听应用声音的测量路径均不同。见 `picker-ux6.log`。
- 在两台模拟器和多路 Edge 屏幕测试并行时，双核模拟手机播放 720p 校准片至 25.865 秒触发保护暂停。一次检查间隔为 883 毫秒，画面时间戳推进 520 毫秒，已落后 749 毫秒。单独复测相同校准片时，所有短音均通过，包到达时最小预留时间为 1,446 毫秒，最大到包间隔为 203 毫秒。见 `nas-phones6b.log` 和 `phone-ref6b.log`。
- 首轮三机 720p 长片在约 578.9 秒保护暂停。两侧仍在房间，均收到 14,508 个包，无拒收。已转交给电视房间页的声音还有约 4,859 毫秒。此前九个一分钟窗口的画面检查均正常。停顿时最近两秒有 22 帧已过期，连续丢帧约 1,022 毫秒，最近的画面渲染时间距当时约 1,221 毫秒。可确认出现了实际画面停顿，现有数据无法将起因归结为某个解码器、CPU 或网络瓶颈。见 `release-hd-hour6.log`。
- 恢复判断的旧逻辑只看最后一轮是否一次追回超过 40 毫秒。当时在 381 毫秒里推进 400 毫秒，落后从约 360 毫秒缩小到 341 毫秒。把该时序加入离线测试，原实现复现暂停。新逻辑对同一串连续丢帧只额外确认一次，条件是时间戳在前进、落后正在缩小。下一次要求两次合计追回超过 40 毫秒。位置冻结、落后不减、严重落后和 1,650 毫秒的连续丢帧保护继续生效。超出播放目标 100 毫秒的画面仍然丢弃。另记录提交画面时调用返回的最大间隔和最长连续丢帧数。见 `watch-hd-before6.log`、`watch-timing6.log`。
- 第二轮 720p 长测越过了前一次的暂停位置，期间最长一串丢弃 24 帧，随后自行追上。第 17 分钟后，左侧模拟手机上系统界面以通知用途请求允许压低音量的临时焦点。约两秒内房间记录到左侧暂停、右侧就绪，电视执行整组保护暂停。此时两侧收到 27,455 和 27,459 包，均未拒收。此前收听服务设置为遇到这类提示一律暂停。见 `watch-hour6.log`。
- 处理了通知引起的暂停后，第三轮连续通过前 19 个一分钟检查。随后电视在约 1,206 毫秒内画面时间戳仅前进 120 毫秒，落后约 1,958 毫秒。电视发给本地页面的声音仍有 2,918 毫秒余量。两部手机都在息屏，左右各接收 30,152 包，均无拒收。房间与手机计数见 `focus-hour6.log`，停顿时间为当时电视播放服务记录。保留严重落后时的整组暂停，给出声设备未变且片源可核验的电视增加了一次自动重新预读。
- 新增恢复用例覆盖暂停前后的旧包、本机同播、缺失单侧、声道互换、音频输出设备变化、对时、补偿变化、开播确认迟到以及 120 秒边界。浏览器的模拟电视在真实的临时房间里分别验证自动续播和用遥控器取消。见 `picker-final-node6.log`、`picker-edge6.log`。
- 同样验证了普通跳转的三处等待。测试分别延迟电视收到暂停确认、画面预读完毕和播放确认的时机。每次在等待期间取消播放，迟到消息不再启动画面或发包。之后按播放键，从 2.4、4.8、7.2 秒三个跳转位置继续。还覆盖了切后台立刻返回、原生暂停或停止、双侧变单侧及待播时调整画面补偿。见 `picker-edge6.log`、`picker-final-node6.log`。
- 用同一个独立模拟手机和测试房主重复「先收听应用声音、通过系统媒体键暂停、再加入观影左声道」。修复前房主收到「就绪」，手机混音器仍在暂停。修复后首次入组即报「本机暂停」。关掉应用声音再让测试房主开播，手机保持暂停。手动恢复后仅观影左声道出声，断开放映端后播放服务释放。见 `hold-before6.log`、`picker-phoneaudio6.log`。
- 用真实的房间状态机和三个放映、收听控制器，模拟播放中把右侧由零改到提前 5 秒。修复前，旧的约 2.2 秒缓存会被误报为右侧落后。修复后从当前画面重新预读，右侧首包比画面早 5 秒，左侧仍跟随画面。另测调整中取消、重复调音、原先已断流和按下暂停。见 `rebase-node6.log` 中的 `Advancing one playing speaker` 等用例。
- 模拟采集停顿 520 毫秒，之后仍以连续包序号恢复。修复前，约 1.2 秒后包时间戳仍落后 519 毫秒，低延迟接收器排不上新的声音。修复后，两个不同停顿时点均在 1.2 秒内恢复排程，再观察两秒，连续包与实际排程步长均为 40 毫秒。按 360 和 680 毫秒积压一次补齐，以及采集端直接跳过 13 个序号时，时间戳均保持原节拍。见 `rebase-node6.log`。

## 如何构建同版客户端

本轮沿用 0.5 的本地安卓签名。构建新版本前应确认签名文件和依赖齐全。测试 APK 放在 `artifacts/native-0.6/candidate`。只有确认要发布时才替换 `release` 内同名文件，运行本节最后四条命令。Windows 打包会嵌入已经核验的两份 APK，并检查它们的房间资源。

```powershell
$env:NEARCAST_NATIVE_VERSION = '0.6.0'
node scripts/native-build.mjs
$env:NEARCAST_QA_CANDIDATE = '1'
$env:NEARCAST_VERIFY_ANDROID = '1'
node native/android/build.mjs phone tv
# 完成模拟器验证后再执行以下发布操作
Copy-Item -LiteralPath 'artifacts/native-0.6/candidate/Nearcast-Android-0.6.0.apk','artifacts/native-0.6/candidate/Nearcast-TV-0.6.0.apk' -Destination 'release'
node scripts/native-build.mjs --embed-apks
pwsh -NoProfile -File native/windows/build.ps1 -Publish
node scripts/native-verify.mjs --write --baseline
```

## 复测命令

在仓库根目录运行。使用 Node 24、可用的 Edge、JDK、Android SDK 工具和已准备好的依赖。生成 Windows 成品需要 .NET SDK 的 Roslyn、.NET Framework 4.8、WebView2 SDK 以及项目自带的 x64 Node 目录。Android 项目读取 `JAVA_HOME`、`NEARCAST_ANDROID_JAR`、`NEARCAST_BUILD_TOOLS` 和 `NEARCAST_JARS`。合成视频使用 `NEARCAST_FFMPEG` 指定的本地 FFmpeg。

```powershell
$env:NEARCAST_NATIVE_VERSION = '0.6.0'
$env:NEARCAST_TEST_STATIC_ROOT = (Resolve-Path 'artifacts/native-0.6/dist').Path
node node_modules/typescript/bin/tsc --noEmit
node --test --test-concurrency=3 tests/*.test.ts
node --test tests/native-receiver-checks.mjs tests/native-room-checks.mjs tests/native-android-checks.mjs tests/native-preview-checks.mjs tests/native-live-preview.mjs tests/native-live06.mjs tests/native-live06-follow.mjs tests/cinema-protocol.mjs tests/cinema-output.mjs
node native/android/tests/cinema.mjs
node native/android/tests/cinema-https.mjs
node native/android/tests/check.mjs
node native/android/tests/client.mjs
node native/android/tests/gateway.mjs
node tests/cinema-reference.mjs
node tests/cinema-windows.mjs --reference
node tests/cinema-room.mjs --screenshots
node tests/native-live06-browser.mjs
node tests/native-preview.mjs
node tests/native-preview.mjs --calibrate
node tests/television.mjs --native-preview
node tests/cinema-endurance.mjs --quick
node tests/cinema-endurance.mjs --full
pwsh -NoProfile -File native/windows/test.ps1 -Published
node scripts/native-verify.mjs --android --baseline
node tests/cinema-runtime.mjs
```

模拟器验收使用项目的独立 ADB 服务 5078，手机为 NearcastQA 和 NearcastRightQA，电视为 NearcastTVQA。脚本会检查身份，只用于空白测试机。样片、配对和媒体权限均限定在测试环境。候选目录中的 APK 与本次交付包相同。实体设备请使用安装说明手工操作，勿运行这些测试脚本。

独立 Android SDK 目录为 `artifacts/native-0.6/qa/sdk`，系统镜像、AVD 和临时证书均为本地测试数据，不随安装包分发。复测时另行准备空白 AVD。以下为最终三机长测启动时实际指定的参数，单机对照会另调核心数与内存。

| AVD             | 串号          | 系统镜像                 | 分辨率与密度         | 核心数和内存 |
| --------------- | ------------- | ------------------------ | -------------------- | ------------ |
| NearcastQA      | emulator-5680 | API 35 default x86_64    | 720 × 1560，320 dpi  | 2，1024 MiB  |
| NearcastRightQA | emulator-5684 | API 35 default x86_64    | 720 × 1560，320 dpi  | 2，1024 MiB  |
| NearcastTVQA    | emulator-5682 | API 36 android-tv x86_64 | 1920 × 1080，320 dpi | 4，1536 MiB  |

隔离 `ANDROID_AVD_HOME` 和 `ANDROID_USER_HOME`，设置 `ANDROID_ADB_SERVER_PORT=5078`。模拟器启动时分别传 `-avd`、`-port`、`-cores`、`-memory`，共用 `-lowram -no-window -no-audio -no-boot-anim -no-snapshot -no-metrics -gpu host -feature -Vulkan -netdelay none -netspeed full`。音量和焦点测试还检查模拟器进程路径与无声参数。

```powershell
$env:NEARCAST_QA_CANDIDATE = '1'
node native/android/tests/cinema-inputs-device.mjs --qa
node native/android/tests/cinema-inputs-device.mjs --qa --reference
node native/android/tests/cinema-inputs-device.mjs --qa --dav-login
node native/android/tests/cinema-inputs-device.mjs --qa --hold-picker
node native/android/tests/cinema-inputs-device.mjs --qa --hold-picker --https
node native/android/tests/cinema-inputs-device.mjs --qa --hold-picker --https --remember
node native/android/tests/cinema-provider-device.mjs --qa
node native/android/tests/cinema-provider-device.mjs --qa --tv-image
node native/android/tests/cinema-provider-device.mjs --qa --hold-picker --https
node native/android/tests/cinema-provider-device.mjs --qa --tv-image --hold-picker --https
node native/android/tests/cinema-directory-tv.mjs --qa --tv-image
node native/android/tests/cinema-library-device.mjs --qa --tv-image --allow-test-library
node native/android/tests/cinema-device.mjs --qa
node native/android/tests/cinema-device.mjs --qa --tv-image
node native/android/tests/cinema-device.mjs --qa --tv-image --nas-stall
node native/android/tests/cinema-device.mjs --qa --https --tv-image --picture-retry
node native/android/tests/cinema-device.mjs --qa --https --tv-image --picture-retry-offline
node native/android/tests/cinema-device.mjs --qa --tv-image --steady-hd
node native/android/tests/cinema-device.mjs --qa --tv-image --high-rate
node native/android/tests/cinema-listener-device.mjs --qa
node native/android/tests/cinema-listener-device.mjs --qa --tv-image
node native/android/tests/cinema-listener-device.mjs --qa --smoke --volume-keys
node native/android/tests/cinema-listener-device.mjs --qa --focus
node native/android/tests/cinema-listener-device.mjs --qa --mixed
node native/android/tests/cinema-listener-device.mjs --qa --smoke --long
node native/android/tests/cinema-listener-device.mjs --qa --https --smoke --expire --tv-image
node native/android/tests/preview-device.mjs --qa --https --mixed
node native/android/tests/preview-device.mjs --qa --https --continuous --late-recover --fast-live --capture-gap
node native/android/tests/preview-device.mjs --qa --https --remember-tv --outputs --tv-image
node native/android/tests/preview-device.mjs --qa --sender --https --audio --only-audio --monitor-long --lock-monitor
node native/android/tests/preview-device.mjs --qa --sender --https --audio --only-combined --combined
node native/android/tests/cinema-device.mjs --qa --tv-image --pair
node native/android/tests/cinema-picture-device.mjs --qa --tv-image --hd
$env:NEARCAST_QA_CANDIDATE = '0'
node native/android/tests/cinema-inputs-device.mjs --qa --hold-picker --https --packaged
node native/android/tests/cinema-inputs-device.mjs --qa --hold-picker --https --packaged --remember
node native/android/tests/cinema-endurance-hd.mjs
node native/android/tests/cinema-device.mjs --qa --https --tv-image --pair --packaged --hd
node native/android/tests/cinema-device.mjs --qa --https --tv-image --pair --packaged --endurance
node native/android/tests/cinema-device.mjs --qa --https --tv-image --pair --packaged --hd --retune
node native/android/tests/cinema-device.mjs --qa --https --tv-image --pair --packaged --hd --seek-series
node native/android/tests/cinema-device.mjs --qa --https --tv-image --pair --packaged --hd --endurance
```

最后五项在 Windows 上运行。环境变量 `NEARCAST_QA_CANDIDATE` 设为 `0` 时从 `release` 安装，设为 `1` 时从 `candidate` 安装。`--packaged` 核对并展开本次构建的运行包，使用随 Windows 程序分发的 x64 Node 启动独立主机。测试在临时目录生成房间和证书，核对主机输出、回环控制台与 HTTPS 身份，三台模拟器分别在应用内确认指纹。退出时关闭该主机并删除临时目录。去掉 `--packaged` 则从项目源码启动测试房间。Windows 桌面外壳另外运行 `-Published` 自测。

`cinema-endurance-hd.mjs` 在本机回环验证高清长片、时间轴、并发区间读取及重复流量统计。使用 `--hd --retune`、`--hd --seek-series` 或 `--hd --endurance` 时，同样会创建 4,000 秒的临时高清运动片。临时目录至少需要 1,820 MiB 可用空间。NAS 模拟器从磁盘按区间读取，每段最大 256 KiB，退出后清理合成片。

## 实体设备验收

先在主听位用内置或有线输出测试，再分别接好蓝牙音箱。两条路径单独记录。每种路径至少采集 100 组有效闪光和短音，连续播放 60 分钟，并做 20 次跳转。补偿值、电视图像处理模式、连接的输出设备和摆位都要记录。重新连接蓝牙、交换两部手机或开启音效后要重新测量。

- **左右声道**。先确认 5 次仅左和 5 次仅右的声音来自指定一侧。关闭电视同播后应只听到手机的声音。切回电视同播时不应多出一份提前的原声。
- **两侧是否同拍**。用共用采样时钟的双通道录音分开记录两路声音，按每次起音的采样点差换算毫秒。内置或有线输出的左右差绝对值第 95 百分位目标为 5 毫秒以内。手机录像不能验证这个指标。
- **口型是否同步**。在同一时基上分别测量每侧出声和电视闪光，计算每侧绝对误差的第 95 百分位，目标均为 40 毫秒以内。普通手机录像只能粗查。暂停、恢复与跳转后还要复测。
- **音量和保护**。检查本机音量键、本机上限、组内静音、撤权和掉线。房主不应越过本机上限。恢复后不能突然放大。一侧设备断开时确认整组保护暂停。

以上数值是实体设备的验收目标。蓝牙路径达到什么精度，取决于该次组合的实测结果。
