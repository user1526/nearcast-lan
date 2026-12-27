# 蓝牙配对与两端同播

打开「蓝牙设备 › 配对引导」，按实际用途选择一项。先核对本机系统。需要另一台手机、平板或电脑时，从房间成员里选择它，或保留「手动指定」，再选择对方系统。列表只显示其他房间成员，不能代表附近的蓝牙设备。设备离开后会出现提醒。

逐步勾选完成的操作，可随时点「重新核对」。改变目标或离开此页面会重置相应进度。**勾选只记录本页进度**，配对结果请在两端系统或本机 BLE 面板中确认。

## 两台设备之间

- **只想互传文件或文字**时，在可信的同一局域网内，让主机以局域网模式启动。在「邀请设备」查看地址与 6 位房间配对码。另一端扫码或打开主机地址，输入配对码。在「共享空间」发送后，房间内其他成员都可查看。请先核对成员。这个流程无需打开蓝牙。
- **两端都支持所需蓝牙服务**时，分别按页面提示打开蓝牙设置，让接收方可被发现，在其中一端发起连接。核对对方名称和两台设备显示的数字，若不一致就取消。Windows 需要蓝牙接收文件时，先在接收端选择「接收文件」。两台 Android 设备也可按系统提示使用「快速分享」。[Windows 蓝牙配对](https://support.microsoft.com/zh-cn/windows/hardware/bluetooth/pair-a-bluetooth-device-in-windows) [Windows 蓝牙文件传输](https://support.microsoft.com/zh-cn/windows/hardware/bluetooth/send-and-receive-files-over-bluetooth-in-windows) [Android 快速分享](https://support.google.com/android/answer/9286773?hl=zh-Hans)
- **Windows 与 iPhone** 可在支持的系统和硬件上使用「手机连接」。在电脑端选择 iPhone，用手机扫描应用内的专用二维码并确认配对。根据需要授予通话、消息和通知权限。邻享无需这些权限。[微软的手机连接要求与设置](https://support.microsoft.com/en-us/windows/apps/phonelink/phone-link-requirements-and-setup)
- **两台 Apple 设备**传文件时可使用「隔空投送」。两端打开蓝牙和 Wi-Fi，关闭个人热点，检查接收范围。发送端选择对方，按系统提示确认。若要求输入隔空投送代码，请使用接收端生成的代码。[Apple 隔空投送指南](https://support.apple.com/zh-cn/119857) [Mac 隔空投送](https://support.apple.com/zh-cn/guide/mac-help/mh35868/mac)

上述系统功能由设备厂商提供，各自的传输路径、可用地区、账户和权限要求可能不同。如需只在局域网房间内传输，请直接使用邻享。遇到没有共同蓝牙服务的组合，也可直接使用共享空间。

## 耳机和音箱

先检查配件电量，按说明书进入配对模式。若配件已连到其他设备，先在那台设备上断开。选中本机系统后，按以下路径完成配对并选择输出。菜单名称可能随系统版本和设备厂商变化。

| 系统         | 打开蓝牙和选择声音输出                                                                                                                                                                                                                                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Android      | 长按快捷设置里的蓝牙，选择「与新设备配对」。无声时检查配件的「媒体音频」。[Android 配对帮助](https://support.google.com/android/answer/9417604?hl=zh-Hans) [蓝牙排错](https://support.google.com/android/answer/9769184?hl=zh-Hans)                                                                                                    |
| iPhone、iPad | 进入「设置 › 蓝牙」选择配件，播放时在控制中心切换目标。[Apple 配对帮助](https://support.apple.com/zh-cn/105108) [iPhone 音频输出](https://support.apple.com/zh-cn/guide/iphone/iph01b6ea9a3/ios) [iPad 蓝牙配件](https://support.apple.com/zh-cn/guide/ipad/ipad997da4cf/ipados)                                                       |
| Mac          | 在「系统设置 › 蓝牙」连接配件，再到「声音 › 输出」选择配件。[Mac 蓝牙连接](https://support.apple.com/zh-cn/guide/mac-help/blth1004/mac) [Mac 输出选择](https://support.apple.com/zh-cn/guide/mac-help/mchlp2256/mac)                                                                                                                   |
| Windows 11   | 在「设置 › 蓝牙和设备 › 添加设备」选择蓝牙，再检查「系统 › 声音 › 输出」。[微软的蓝牙配对指南](https://support.microsoft.com/zh-cn/windows/hardware/bluetooth/pair-a-bluetooth-device-in-windows) [已连接但无声](https://support.microsoft.com/zh-cn/windows/hardware/bluetooth/fix-bluetooth-connected-but-no-sound-issue-on-windows) |
| Linux        | 按所用桌面环境操作。例如 Ubuntu 可在系统蓝牙设置里选择并确认设备。[Ubuntu 蓝牙连接](https://help.ubuntu.com/stable/ubuntu-help/bluetooth-connect-device.html.en)                                                                                                                                                                       |

两台设备一起播放时，在每一端分别选用内置扬声器或独立的配件。两台设备加入同一房间，在「音频同播」各自点「加入同播」。一端加入曲目，等两端就绪后点「同步播放」。如个别配件出声较晚，可在对应设备的「本机播放」中调低延迟微调值，出声较早则调高。房间同步播放进度，不会把手机或电脑自动切换成对方的蓝牙扬声器。

## BLE 外设与隐私

在支持 Web Bluetooth 的浏览器中，从本机地址或受信任的 HTTPS 页面打开邻享。让外设处于可连接状态。只有主动点「选择蓝牙设备」才会发起设备请求。此操作用于本机的低功耗蓝牙 GATT 连接。若标准电量服务可读，面板会显示读到的电量。浏览器无此能力时仍可查看引导、使用系统蓝牙设置或厂商提供的应用。[Chrome Web Bluetooth 文档](https://developer.chrome.com/docs/capabilities/bluetooth?hl=zh-cn)

6 位房间配对码仅用于加入邻享。系统蓝牙配对请核对系统显示的数字，配件要求 PIN 时查阅说明书。勿把房间配对码填到这些位置。本机系统的初始建议只在浏览器本地生成，可手动更改。对方系统由你指定。引导不会把系统选择、勾选进度、外设名称或电量发给房间，也不会替你打开系统设置或确认配对。

## 回归验证

安装依赖后运行 `npm run build`，再运行 `node tests/pairing-guide.mjs`。测试在回环房间中使用桌面、安卓手机和 iPad 三个模拟浏览器会话，覆盖设备加入与离开、引导分支、无 BLE 能力、核对重置、进度隐私、屏幕宽度和自动可访问性检查。`node tests/bluetooth-browser.mjs` 另用 Chrome 虚拟蓝牙适配器验证设备选择、连接、电量读取和断开。两项测试均不连接真实外设，厂商菜单与实际配对结果仍应在对应设备上核对。
