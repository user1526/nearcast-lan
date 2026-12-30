# 开放接收端与音箱接口

0.7.0 的 Windows、Mac、安卓手机、电视和浏览器共用[房间协议 v3](PROTOCOL.md)。第三方接收器可通过 HTTP 和 WebSocket 完成配对、校时、订阅和声道授权。网络接收、混音和硬件输出可以分别实现。WebView 本机桥只供受信任的宿主与页面协作，独立接收器无需安装或调用。

## 先验证一条真实声音链路

在主机房间中从一台设备分享应用声音。在装有 Node.js 24 的另一台电脑上解压源码，运行 `npm ci`。把下面的地址换成邀请页显示的地址。

```sh
npm run receiver -- https://192.168.1.20:4777
```

在交互终端输入主机配对码，再按列表选择声音源。每两秒输出包数、采样帧数、时间跨度和最近一包的本机目标时刻。按 Ctrl+C 离开。这个诊断工具不打开音箱、不保存音频，也不会自动订阅。源码在 [scripts/receiver.mjs](../scripts/receiver.mjs)。

- 本地 HTTPS 自签主机需要事先核对证书指纹，可用 Node 的 `NODE_EXTRA_CA_CERTS` 指向已确认的 PEM 根证书，无需关闭 TLS 校验。
- 明确允许明文通信时，可用 `npm run receiver -- http://192.168.1.20:4777 --allow-http`。只适用于可信网络。地址必须是私网或链路本地 IPv4，也可用 `127.0.0.1` 做本机测试。拒绝额外路径、查询参数、用户信息和重定向。
- 配对码仅在终端提示时输入。不要将其放在命令行、邀请链接、发现广播或日志中。普通访客可见房间共享记录，建议仅将可信设备接入同一房间。

## 能力查询与兼容

`GET /api/v1/capabilities` 返回非敏感能力信息。原生请求带 `X-Nearcast: 1`，房间地址与 WebSocket 的 Origin 保持一致。网页集成优先使用同源页面，服务没有开放任意跨域授权。

```json
{
  "version": 1,
  "protocol": 3,
  "endpoints": { "info": "/api/info", "join": "/api/join", "resume": "/api/device", "socket": "/ws" },
  "limits": { "members": 16, "liveSources": 8, "livePerDevice": 3 },
  "live": {
    "encoding": "pcm_s16le",
    "sampleRate": 48000,
    "channels": 2,
    "frameMs": 40,
    "leadMs": 1500,
    "historyMs": 10000,
    "musicTargetMs": 1000,
    "clock": "server-unix-ms"
  },
  "speakers": {
    "roles": ["stereo", "left", "right", "mono", "rearLeft", "rearRight"],
    "commands": ["speaker.configure", "speaker.assign"],
    "requiresConsent": true
  },
  "native": { "bridge": 1, "buses": ["playlist", "live", "screen", "cinema"], "clock": "local-unix-ms" },
  "cinema": {
    "commands": ["cinema.offer", "cinema.listen", "cinema.play", "cinema.pause", "cinema.close"],
    "roles": ["stereo", "left", "right"],
    "requiresSubscription": true,
    "packet": "NCC1",
    "packetBytes": 7728,
    "headerBytes": 48,
    "encoding": "pcm_s16le",
    "sampleRate": 48000,
    "channels": 2,
    "frameMs": 40,
    "position": "media-ms",
    "anchor": "server-unix-ms",
    "prerollMs": 1650,
    "maxDurationMs": 86400000
  },
  "roomVolume": {
    "commands": ["volume.allow", "volume.revoke", "volume.group", "volume.trim", "volume.ack"],
    "requiresConsent": true,
    "requiresAck": true
  },
  "downloads": { "android": "/nearcast-android.apk", "tv": "/nearcast-tv.apk" }
}
```

`version` 标识此 HTTP 文档格式，`protocol` 标识房间线协议，`native.bridge` 标识 WebView 本地桥。三者独立演进。下载字段按实际打包结果出现，标准主机可能返回空的 `downloads`。不返回配对码、证书、用户、成员、音箱名称或局域网地址。旧主机不提供这个路径时可检查 `/api/info`，缺少 `speakers:true` 时应隐藏主机分配功能。示例库会明确拒绝不支持的主机。

不同 v3 主机的可选能力可能不同。用 `/api/info` 的 `nativeSync` 判断档位同步支持，用 `musicSync` 判断能否发布 `music:true`。分别核对能力文档中的 `cinema`、`roomVolume` 再启用对应命令。只有通过 HTTPS 且 `canRememberPermanently:true` 时，才向普通访客提供[永久记住](PROTOCOL.md#设备记忆与能力标记)。设备授权只用于换取新会话，不能恢复声道分配或音量许可。

## 在自己的程序中接收应用声音

[Node 24 接收库](../shared/receiver-node.ts) 使用项目现有的 `ws` 和 `zod`，初次对时和角色注册成功后才返回。以下为集成函数，调用方负责提供地址、现场输入的配对码、让用户选择声音源的函数和实际的硬件写入函数。`selectSource` 返回所选来源的 `id`，取消时返回空值。

```js
import { connectReceiver } from './shared/receiver-node.ts'

export async function attach(address, code, selectSource, enqueue) {
  const receiver = await connectReceiver({ address, code, name: '书房接收器', role: 'stereo' })
  try {
    const id = await selectSource(receiver.snapshot().sources)
    if (!id) return await receiver.close()
    receiver.events.on('frame', ({ id, pcm, targetAtMs, sequence, role }) => {
      enqueue({ id, pcm, targetAtMs, sequence, role })
    })
    receiver.listen(id)
    return receiver
  } catch (error) {
    await receiver.close()
    throw error
  }
}
```

| 调用或事件                     | 约定                                                                                                                                               |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot()`、`state`          | 当前可选来源与本机声道。每路含 `id,label,ownerId,listening,music?,centerMs?`。返回独立副本。不把房间文字或文件传入音频回调                         |
| `clock()`                      | 当前 RTT、主机与本机时钟差、有效样本数。首个有效样本后每 3 秒复测。                                                                                |
| `listen(id, true, bufferMs)`   | 订阅指定来源。历史回补默认 0，按主机 `live.historyMs` 限制，0.7 最多 10000 毫秒，旧主机按最多 5000 毫秒。以 `state` 确认为准                       |
| `frame`                        | 原始 `id,sequence,playAt,pcm` 加 `localAtMs,targetAtMs,role,music?,centerMs?`。PCM 保持原始立体声，由调用方按角色混音。每包 1920 采样帧、7680 字节 |
| `configure(role, allowHost)`   | 重新声明本机角色并清除旧分配。默认不授权主机。仅在使用者明确同意后传入 `true`。                                                                    |
| `listen(id, false)`、`close()` | 停止单路或退出房间。调用方还要清空对应驱动缓冲。退出不记住设备。                                                                                   |
| `notice`、`close`              | 通报服务端拒绝、连接故障和关闭代码。断线后让使用者确认重连、重新授权。                                                                             |

`localAtMs` 保留原有含义，将帧头 `playAt` 换算为本机 Unix 毫秒，已含 1500 毫秒提前量。**新接收器可使用 `targetAtMs` 安排出声**。0.7 接收库的 `frame` 事件总会给出这一数值，旧版 `ReceivedPCM` 对象可能缺少此字段。

接收库根据最新快照计算建议的本机 Unix 毫秒时刻。音乐同播用 `localAtMs - 500`，普通来源有参考档位时用 `localAtMs + centerMs - 1500`。没有档位时示例库沿用 `localAtMs`，网页标准同步则默认取 3000 毫秒档。需要与该网页默认值一致时，可在无档位的普通来源上用 `localAtMs + 1500`。

`bufferMs` 只控制历史回补，调用方应按主机能力限制请求值。硬件驱动应使用有限队列，按 `id` 和 `sequence` 去重，丢弃已过时的帧，减去测得的驱动及音箱耗时后排程。换档时由调用方更新尚未播放的队列。不要把接收线程阻塞在音频设备写入上。自动对时不能测出蓝牙编解码和扬声器的声学延迟。完整包头、低延迟和投屏配套规则见[协议说明](PROTOCOL.md)与[声音调度](live-engine.md)。

示例库仅接收实时声音，包括「选择单曲同播」的 PCM。单曲的文件和文件名留在选歌端。[文件播放列表](../client/audio/player.ts)另按时间线加载已上传文件，[投屏](../client/links/stream-audio.ts)处理画面与伴音。[观影](PROTOCOL.md#邻享观影)单独订阅 `NCC1`，按媒体位置和 `epoch` 排程，左右声道或立体声由本机另选。接收器自行实现这些功能时可直接使用房间协议。

## 分配声道与调音授权

每台端点自己决定是否收听。下面三条命令分别由访客、主机和主机发出。`id` 是目标访客在当前房间的成员 UUID。

```json
{ "type": "speaker.configure", "role": "stereo", "allowHost": true }
```

```json
{ "type": "speaker.assign", "id": "09fd1269-f826-4605-a121-dc1600cd4152", "role": "left" }
```

```json
{ "type": "speaker.assign", "id": "09fd1269-f826-4605-a121-dc1600cd4152", "role": null }
```

设备可随时发 `speaker.configure` 并将 `allowHost` 设为 `false` 撤销许可。设备或主机掉线也会清除权限。管理员越权返回 `role` 或 `speaker_access`，无在线主机时授权返回 `speaker_host`。按 `room.members[].speaker.assigned ?? role` 取当前值。不得将分配后的值写成本机默认声道。主机无权远程开启播放或修改系统路由。

[混音规则](../shared/speakers.ts)中的 `stereo` 原样输出，`left` 和 `right` 取对应侧，`mono` 取两侧均值。`rearLeft` 与 `rearRight` 分别取 `0.35 × (L − R)` 和 `0.35 × (R − L)`，再延后 15 毫秒。除立体声外左右输出同值。单声道内容的后置可能静音。一个端点内部拆分多路时，公共输入保留立体声，避免重复混音。

允许分配声道不会同时允许调音。实现[房间音量](PROTOCOL.md#声道与房间音量)时，先由收听端明确同意并发送 `volume.allow`。仅应用与本机保存的 `hostId`、`grant` 相符的新设置，实际应用后再发 `volume.ack`。房主只能调节已授权设备的应用内增益，不能改变系统音量或解除本机静音。撤权或断线时保留较低限幅，恢复由本机决定。Node 示例库没有调音授权接口。

## WebView 本机桥 v1

仅对使用者已选定并完成来源校验的顶层页面开放。Android 以精确来源转交 `nearcast.android` MessagePort。Windows 使用 WebView2 的 WebMessage。消息为 JSON 字符串，每条带 `v:1`。不要将本地桥暴露给所有 iframe 或任意外部导航。Mac 与普通浏览器可用 Web Audio，不能从主机的 `native.buses` 推断当前设备拥有原生桥或系统采集权限。

| 方向        | 消息                           | 行为                                                                                                                                                                                   |
| ----------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 网页 → 本机 | `hello`                        | 查询输出能力。重新握手时先静音再切换。                                                                                                                                                 |
| 本机 → 网页 | `ready`                        | 返回 `platform`（`windows`、`android` 或 `tv`）、`enabled`、`leadMs`，可带 `outputs, tailMs, reconfiguring, cinema, cinemaPcm, roomGain`。`outputs` 是请求的输出数，实际路由需另行核对 |
| 网页 → 本机 | `open`                         | `id` 为 `playlist`、`live`、`screen` 或 `cinema`，`rate:48000, channels:2`。四路状态独立。原生观影收听需 `cinemaPcm:true`                                                              |
| 本机 → 网页 | `active` 或 `error`            | 携带通道 `id`。已打开才开始发音频，返回 `paused:true` 时保留本机暂停。出错时保持静音并提示用户重新选择                                                                                 |
| 网页 → 本机 | `pcm`                          | `id, seq, at, pcm`。`at` 使用本机 Unix 毫秒，`pcm` 是 7680 字节 PCM 的 Base64。此消息不传递配对码、令牌或媒体 URL。                                                                    |
| 网页 → 本机 | `close`                        | 释放此通道。Android 播放列表临时暂停时可带 `standby:true`，最多等待 120 秒。                                                                                                           |
| 双向        | `roomGain`、`roomGainAck`      | 本机支持 `roomGain` 时按本地序号确认增益。网页核对成功后，用对应的房间授权号和房间序号发 `volume.ack`                                                                                  |
| 双向        | `settings`、`action`、`notice` | 请求打开设置，传递本机播放、暂停或停止动作，或显示简短提示。系统媒体键只影响本机。                                                                                                     |

网页按设备的渲染批量增补排程余量，AudioWorklet 和兼容回调分别计算，增补上限均为 300 毫秒。以 48 kHz、每批约 4360 帧为例，前者额外预留 150 毫秒，后者使用 8192 帧回调并预留 300 毫秒。播放时间线已计入余量，驱动端应按消息里的 `at` 播放，不要再次加上这段时间。

部分 Android WebView 在连续交付采样时会重复报告同一个 `currentFrame`，随后一次跳到正确位置。接收端在重复的帧号内按实际采样数计时，最多连续处理约 120 毫秒。遇到没有输入、真正跳时或长时间停住时，不跨越缺口拼接新的声音包。

实时声音队列和原生输出各自检测音频时钟偏差。在每批至少 40 毫秒的设备上，若短时误差仅跨越数个批次，会先观察一个批次（最多 120 毫秒）。偏差消失就保留已排好的声音，持续同向偏差才重新对齐。超过三个批次或 300 毫秒的明显跳变直接处理。手动调整补偿、切换音源、重新打开输出会独立重排。

在手机和电视的原生输出开启后，Web Audio 处理器把实际样本通过端口交给 AudioTrack，并把静音输出接到本地的 `MediaStreamAudioDestinationNode`。这样 WebView 能持续处理正在收听的音频图。这个流不播放、不上传，也不使用麦克风。收听通道关闭、重建或出错时断开节点并停止轨道。旧版 WebView 如不支持该节点，会保留原来的静音输出路径。

列表的待机许可与实时、投屏通道独立。从暂停开始最多保留 120 秒，其他通道开始或结束都不会延长。两分钟限定的是仅靠列表待机维持的播放服务。若本机仍有其他活动收听，已经在运行的媒体服务仍可用于用户先前已加入的列表。主动离开须发送不带 `standby` 的 `close`。已经确认的实时订阅则从首次断网开始限时重试，120 秒后清理未确认恢复的接收端。重试不会重新开始采集。

主动关闭原生输出才恢复网页出声。安卓手机和电视的观影待播与本机暂停各有十分钟上限，详见[后台收听](android-background-0.7.md)。Android 的 `cookiesChanged` 信号不携带设备凭据。校验证书的本机网关单独保存 HTTPS 授权。保存文件使用独立的 `download` 请求，包含该在线会话所需的令牌，并限定在当前房间的同源下载接口。实现与校验见[网页桥](../client/native.ts)和[音频通道](../client/audio/native-sink.ts)。

## 容量与验收

单房间上限 16 台含主机、每设备最多发布 3 路、全房 8 路。原始立体声每路每个收听者约 1.536 Mbit/s，未计入协议开销。一路发给 15 台的主机下行总量约 23.04 Mbit/s。部署时按网络与房间分组，优先使用有线主机，并观测积压和有效听众数。独立房间不共享时间线或认证状态。未实现跨房间漫游、云端账号或跨主机调度。

`npm run test:receivers` 检查声道、限流和接收策略。`node --test tests/receiver-sdk.test.ts` 用本机真实 HTTP 与 WebSocket 验证配对、对时、订阅、时间转换和授权撤销。`npm run test:capacity` 检查房间容量，`npm run test:receiver-capacity` 验证 15 台接收端逐包对时。真机验收条件见[0.7 同播与后台收听需求](requirements-0.7.md)。
