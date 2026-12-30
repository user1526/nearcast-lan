# Nearcast 房间协议 v3

实现以 [shared/protocol.ts](../shared/protocol.ts) 中的运行时校验和导出类型为准。[shared/media.ts](../shared/media.ts) 定义信令、音频时间线和媒体适配器。JSON 使用 UTF-8。除单独说明外，网络时间和时长单位均为毫秒。设备、文件和中转 ID 由主机签发。观看会话标识与实时声音源 ID 由发起端生成，并由主机核对归属。

0.7.0 的 Windows、Mac、安卓手机、电视和浏览器共用 v3。先读 `GET /api/info` 的功能标记，再用 [`GET /api/v1/capabilities`](receivers.md) 核对媒体格式、限制和可选命令。旧版 v3 主机会拒绝未声明的命令字段。只发送对方支持的扩展，系统采集和本机输出另按设备能力判断。

## 最小接入流程

客户端使用与页面相同的 HTTP(S) 来源，WS(S) 连接还要携带对应的 HTTP(S) Origin。浏览器会自动添加。原生客户端在普通 HTTP 请求中使用 `X-Nearcast: 1`，WebSocket 明确传递 Origin。不要把令牌或配对码放在 URL 里。

1. `GET /api/info` 获取版本和网络状态。对比 `version`，不匹配时停止并提示升级。
2. 用户在主机查看 6 位数字码，输入昵称。客户端向 `POST /api/join` 发送下列 JSON。示例值仅演示格式，实际配对码应保留前导零。

```json
{ "name": "书房平板", "kind": "tablet", "code": "012345", "host": false }
```

3. 主机返回 `{id, token}`。立即连接同源 `/ws`，5 秒内发出首帧。下列 `token` 需替换为真实返回值。

```json
{ "type": "session.hello", "version": 3, "token": "<返回的 token>" }
```

4. 接收 `room.state`，从 `room.members` 按自己的 `id` 获取角色。此后才可以访问文件和中转接口。主机另向管理员单播 `room.code`。
5. 已登录的客户端可以发送 `{"type":"board.post","text":"已连接"}`。收到新的 `room.state` 后刷新展示。主动离开时发送 `{"type":"session.leave"}`，该令牌立即失效。

## HTTP 接口

| 方法与路径                              | 入参                                                                                                                                                                     | 成功响应与限制                                                                                                                       |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/v1/capabilities`              | 无需配对，使用同源请求                                                                                                                                                   | 能力版本、房间协议、媒体格式、限制、声道与可选下载路径，见[开放接收端接口](receivers.md)                                             |
| `GET /api/info`                         | 可带 `X-Nearcast: 1`                                                                                                                                                     | `{version,roomId?,local,tls,lan,addresses,locked,...}`。设备记忆和能力字段见下文。只有带客户端标识的回环管理来源可见地址集合和配对码 |
| `POST /api/join`                        | JSON，`name` 为 1 至 24 个 UTF-16 码元，`kind` 为 `desktop`、`phone` 或 `tablet`，`code` 为 6 位数字字符串，`host` 与 `remember` 为可选布尔值，`permanent` 仅可传 `true` | 200，`{id,token}`。申请管理员还要求本机连接和回环 Host。请求体不超过 2048 字节                                                       |
| `POST /api/device`                      | 设备 Cookie 和严格的 `{name,kind}`                                                                                                                                       | 200，返回新的访客 `{id,token}`。设备授权无效返回 401，锁房返回 403，已在线或房间已满返回 409                                         |
| `POST /api/device/remember`             | 在线访客的 Bearer 会话，可选 `?permanent=1`                                                                                                                              | 204，写入或替换设备 Cookie。换码前的旧会话不能再签发                                                                                 |
| `DELETE /api/device`                    | 当前浏览器的设备 Cookie                                                                                                                                                  | 204，撤销并清除当前授权，保留已连接的短会话                                                                                          |
| `POST /api/files?name=<编码后的文件名>` | 文件本体，`Content-Type` 为实际类型，无类型时使用 `application/octet-stream`                                                                                             | 201，返回 `FileEntry`。拒绝空文件、路径分隔符、控制字符、超长文件名和超限文件                                                        |
| `GET /api/files/<id>`                   | 无正文                                                                                                                                                                   | 200，原始字节。附件下载、禁止类型嗅探。文件名和媒体类型从已校验的房间元数据获取                                                      |
| `POST /api/screen/<relayId>`            | `image/jpeg`，仅当前中转分享者可发                                                                                                                                       | 204，仅替换最新帧，不写入共享记录                                                                                                    |
| `GET /api/screen/<relayId>?after=<seq>` | 首次为 0，后续使用已收到的最新序号                                                                                                                                       | 200，JPEG、`X-Frame-Seq` 和主机收帧毫秒时间 `X-Frame-Time`。无更新返回 204，过期会话返回 404                                         |

在内建 HTTPS 模式下，`certificate` 只向带标识的回环控制台提供 `{port,path,fingerprint}`。对应端口从私网仅接受公开根证书随机路径的 GET 或 HEAD。主机控制台使用该端口的回环地址。`addresses` 只列出当前证书覆盖的私网地址。若因地址变化隐藏了条目，管理端还会看到 `uncoveredAddress:true`，需提示用户更新主机证书。局域网房间通过另一端口的 HTTPS / WSS 访问。可选 `android:true` 表示当前运行包提供 `GET /nearcast-android.apk`。`tv:true` 对应 `GET /nearcast-tv.apk`。`speakers:true` 表示支持下列声道指令。详见[首次连接](HTTPS.md)。

普通文件和中转接口均要求 `Authorization: Bearer <token>`，该令牌必须对应在线 WS 会话。普通文件上传采用一次一文件，开始接收与完成提交时必须保持同一次 WS 连接。上传中断后即使用原令牌恢复连接，也需要重新上传。每个设备同时最多 1 次上传，房间最多同时接收 4 次、预留上传体积合计 128 MiB。无 Content-Length 时按单文件上限预留。内容存放在独立的内存存储层，文件名不参与路径拼接。

### 分段音频

`POST /api/audio/uploads` 以 `{name,mime,size,durationMs}` 预留空间，返回 `{id,offset}`。后续依次向 `POST /api/audio/uploads/<id>?offset=N` 发送至多 2 MiB 的字节块。相同位置与内容可安全重试，跳过或改写已有字节返回 409。收齐后用 `POST /api/audio/uploads/<id>/complete` 发布，或用 `DELETE /api/audio/uploads/<id>` 放弃。上传中断线撤销未提交文件。

`POST /api/audio/<fileId>/lease` 为在线会话签发同源播放路径。播放元素用返回的临时 URL 发起 GET 或 HEAD，支持单一 Range，指定播放区间最多响应 2 MiB。该路径带有临时读取权限，禁止当作共享链接转发。下载、过期、限额、重试和回收详见[分段音频协议](segmented.md)。

HTTP 错误通常包含 `{code,message}`。400 为参数错误，401 为缺失或失效的会话，403 为来源、角色、配对或房间锁限制，404 为资源不存在，409 为版本或容量冲突，413 为体积超限，415 为媒体类型不符，429 为请求过频。来源检验先于身份检验。

### 设备记忆与能力标记

普通访客配对时可传 `remember:true`。`/api/info` 的 `deviceMemory` 表示常规授权期限，`month` 最长 30 天，`room` 仅本次开房有效。缺少此字段时不提供记住选项。主机每次启动重新生成 `roomId`，客户端用它判断是否仍是同一次开房，不能充当身份凭据。配对码、设备凭据及会话令牌均不可放入房间快照。

仅当请求经 HTTPS 且主机有可用的持久存储时才返回 `canRememberPermanently:true`。经用户选择，访客可在加入时同时传 `remember:true` 和 `permanent:true`，或在线时请求 `POST /api/device/remember?permanent=1`。不满足条件返回 403。改回 30 天时再次调用该接口并省略查询参数。重新读取 `/api/info`，以 `remembered:true` 确认凭据有效，以 `permanent:true` 确认永久授权。`deviceMemory` 仍可为 `month`。

设备 Cookie 名称包含端口，路径为 `/api/`，使用 `HttpOnly` 和 `SameSite=Strict`，HTTPS 另带 `Secure`。永久授权在主机上没有固定到期日，浏览器 Cookie 的 `Max-Age` 仍为 400 天，清除或过期后需要重新配对。命令行主机将凭据摘要和期限标记保存在数据目录，局域网 HTTPS 使用 `devices-<端口>.json`，纯回环使用 `devices-local-<端口>.json`。最多 128 条，满额时淘汰最早登记的记录。局域网 HTTP 仅保留内存记录。

关闭页面不撤销授权。普通访客主动退出、忘记设备或被移出会撤销相应授权。换码撤销全部设备授权，原有在线会话仍可继续。持久化失败时签发可返回 503，管理员可能看到 `deviceStorageFailed:true`。若撤销返回 `device_storage`，请修复存储并在重启前再次撤销，以免旧授权恢复。实现见[设备存储](../server/devices.ts)。

`nativeSync:true` 表示支持同步档位、扩展历史窗口和播放列表提前量。`musicSync:true` 表示支持实时音乐同播，`cinema:true` 表示支持观影。部分回环管理请求的 `macMusic` 仅表示本机应用采集能力，局域网接收器无需此项。

`X-Nearcast: 1` 是应用请求标识，保持不变。协议版本由 `GET /api/info` 与握手中的 `version` 给出。v3 新增分段文件、实时声音命令与二进制帧，并让中转画面携带主机时间。旧客户端必须刷新或升级，主机会拒绝版本不匹配的握手。

浏览器首次连接等待房间快照的期限为 8 秒。握手阶段快速断开最多自动重试两次。手动重试复用本页的配对凭据，可取消或换码重新配对。主机对已经配对而未上线的席位保留 90 秒。首次连接超时不代表原来的配对请求失败。访客收到 `4001` 时会先重新读取公开版本号。协议不同时显示刷新提示。手动加入的访客即使在本机控制台页面也保留访客身份标记，标记不随握手发送。

## WebSocket 命令

客户端发往主机的单帧最多 64 KiB。控制消息使用文本 JSON，认证后可发送实时声音 `NCL1` 和观影音轨 `NCC1` 二进制帧。出站房间快照可能大于 64 KiB，接收端需为完整快照留足空间。首帧后使用下表。命令校验拒绝未声明字段，发送方身份由服务端从会话推断。所有在线成员收到权威房间快照，点对点信令、管理员配对码和错误仅发给指定连接。

| 命令 `type`         | 另需字段                                        | 行为与权限                                                                                                                            |
| ------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `clock.ping`        | `sentAt`                                        | 返回四时间戳校时所需的另外两个服务端时间                                                                                              |
| `speaker.configure` | `role,allowHost`                                | 本机声明声道和本次连接是否同意分配。重新声明清除主机分配。关闭授权不受一般变更限流影响                                                |
| `speaker.assign`    | `id,role`                                       | 仅管理员可给已同意的在线访客指派声道，`role:null` 恢复自选。任一方断开即撤销授权                                                      |
| `member.rename`     | `name`                                          | 更新自己的显示名，已发内容保留发送时的名称                                                                                            |
| `session.leave`     | 无                                              | 主动退出，释放共享并注销该会话                                                                                                        |
| `board.post`        | `text`                                          | 去除首尾空白后不得为空，最多 4000 个 UTF-16 码元                                                                                      |
| `board.delete`      | `id`                                            | 作者或管理员删除一条记录。删除的文件也移出播放列表，列表为空时停止同播                                                                |
| `board.clear`       | 无                                              | 管理员清空记录、文件与当前同播                                                                                                        |
| `room.rotate`       | 无                                              | 管理员轮换配对码并撤销全部设备授权，已建立的会话不受影响                                                                              |
| `room.lock`         | `locked`                                        | 管理员切换新访客准入，原会话仍可在宽限期内恢复                                                                                        |
| `room.kick`         | `id`                                            | 管理员移出非管理员，旧令牌作废                                                                                                        |
| `screen.start`      | `mode?,centerMs?`                               | `direct` 默认直连，`relay` 由主机中转。已有人分享时拒绝。分享端可给出参考档位                                                         |
| `screen.stop`       | 无                                              | 分享者或管理员停止共享。此命令可在普通变更限流时释放资源                                                                              |
| `screen.signal`     | `to,signal`                                     | 仅直连模式。只能在当前分享者和某位观看者之间定向交换                                                                                  |
| `live.publish`      | `id,label,source,music?,centerMs?`              | 发起端生成小写 UUID。标签为 1–24 个码元，来源为 `tab`、`app` 或 `system`。普通分享可带档位，音乐同播改传 `music:true`。需等待房间确认 |
| `live.listen`       | `id,enabled,bufferMs?,monitor?`                 | 订阅或取消单路来源。仅订阅自己时传 `monitor:true`。已订阅可再次请求补帧，`bufferMs` 为 0 至主机 `live.historyMs` 的整数               |
| `live.follow`       | `centerMs,ids`                                  | 收听端替换本人跟随的来源清单，最多 8 路，空数组清除。不会订阅或补帧                                                                   |
| `sync.window`       | `scope,centerMs`                                | 分享端更新自己发布的投屏、普通实时声音或两者，`scope` 分别取 `screen`、`live`、`both`                                                 |
| `live.stop`         | `id`                                            | 发布者或主机关闭单路。其他来源和文件同播不受影响。                                                                                    |
| `audio.status`      | `listening,readyFor,nextReadyFor?,startLeadMs?` | 上报本机参与状态及所需提前量。两个文件 ID 只认当前曲目与真实下一首，无对应文件时填 null                                               |
| `audio.select`      | `trackId,durationMs,revision`                   | 单文件替换列表，回到开头并暂停，循环模式重置为 off                                                                                    |
| `audio.enqueue`     | `tracks,revision,requestId?`                    | 追加一批有序曲目。空列表默认选中第一首，保持暂停。已有播放锚点保持不变                                                                |
| `audio.reorder`     | `trackIds,revision`                             | 必须是现有文件 ID 的完整排列。保留当前曲目、播放状态和锚点                                                                            |
| `audio.remove`      | `trackId,revision`                              | 仅移出指定曲目。若为当前曲目则按下方规则重选。文件仍可下载                                                                            |
| `audio.jump`        | `trackId,revision`                              | 从列表中选曲并回到开头。暂停时保持暂停，播放中至少预留 400 毫秒                                                                       |
| `audio.loop`        | `mode,revision`                                 | `off` 顺序播放，`all` 列表循环，`one` 单曲循环                                                                                        |
| `audio.play`        | `revision`                                      | 从当前位置起播，至少预留 1500 毫秒。已播完时取接续曲目，顺序列表末尾从首曲重播                                                        |
| `audio.pause`       | `revision`                                      | 由主机计算并冻结播放位置                                                                                                              |
| `audio.seek`        | `positionMs,revision`                           | 定位至指定进度。播放中至少预留 400 毫秒，定位到末尾时若有下一首则切换                                                                 |
| `audio.clear`       | `revision`                                      | 清空列表并停止同播，保留文件                                                                                                          |

### 服务端事件

- `room.state` 包含 `room = {members, items, screenOwnerId, screenCenter?, relayId, audio, live?, cinema?, locked}`。客户端用完整快照覆盖本地房间视图。活动媒体引擎由独立控制器持有，切换页面无需重新申请采集权限。
- 文字发送以房间快照中的新记录为准。浏览器每次只等待一条待确认文字，需匹配本人 ID、文字内容以及提交前未出现的记录 ID。超过 8 秒保留草稿，交由用户核对后重试。
- `clock.pong` 包含 `sentAt, receivedAtServer, sentAtServer`。客户端在接收时补上本地第四个时间戳。客户端收发均使用 `performance.timeOrigin + performance.now()`，主机用 `Date.now()`。
- `room.code` 包含 `code`，仅发给已连接的管理员。
- `screen.signal` 包含 `from, signal`，身份由主机填入。信令不出现在房间快照。
- `error` 包含 `code, message, request?, requestId?, liveId?`。业务错误通常不关闭连接，不能据此把本地预测提交为真值。遇到 `revision` 冲突时，应展示最新时间线，等待用户再次操作。

成员字段为 `id, name, kind, host, listening, readyFor, nextReadyFor?, speaker?, volume?`。电视以 `desktop` 身份加入。`listening` 表示文件同播，实时和观影的订阅分别由各自的 `listeners` 表示。记录共有字段为 `id, authorId, authorName, createdAt, kind`。文字另含 `text`，文件另含 `name, size, mime`，分段音频还包含 `segmented:true, durationMs`。

### 声道与房间音量

成员的 `speaker` 为 `{role,allowHost,assigned?}`。实际声道为 `assigned ?? role`，可取 `stereo`、`left`、`right`、`mono`、`rearLeft` 或 `rearRight`。允许分配声道不授予调音权限。两项授权都不能替收听端打开播放、切换硬件、解除本机静音或修改系统音量。

主机声明 `roomVolume` 时，普通房间连接可另行协商音量。成员的 `volume` 为 `{hostId,grant,group,balance,muted,seq,ack}`。授权号 `grant` 随快照可见，主机还会校验操作方身份和连接。以下命令均通过已认证的 WebSocket 发送。

| 命令            | 另需字段                 | 行为与权限                                                                                            |
| --------------- | ------------------------ | ----------------------------------------------------------------------------------------------------- |
| `volume.allow`  | `hostId,grant`           | 访客同意后生成新 UUID 作为 `grant`，指定在线管理员。初始组音量沿用该管理员现有组值，首台默认 100      |
| `volume.group`  | `targets,group`          | 指定管理员发送。数组须包含所有授权给自己的在线设备，每台一份 `{id,grant}`，遗漏、重复或过期则整批拒绝 |
| `volume.trim`   | `id,grant,balance,muted` | 指定管理员调整单台设备的组内音量和组内静音                                                            |
| `volume.ack`    | `grant,seq`              | 收听端应用当前设置后确认。初始化为 `seq=1, ack=0`，过期确认无效                                       |
| `volume.revoke` | 无                       | 访客撤销本机授权，任一方断开也会失效                                                                  |

`group` 和 `balance` 均为 0 至 100 的整数。组内静音时增益为 0，否则为 `group × balance / 10000`。接收端只接受匹配本机授权的更新。网页应用增益后确认，原生输出须等本机桥确认。撤权或断线时保留较低限幅，由用户在本机恢复。实现见[命令定义](../shared/room-volume.ts)、[服务端校验](../server/room-volume.ts)和[客户端应用](../client/audio/room-volume.ts)。

### 播放列表与切歌

每份 `room.audio` 包含 `revision, trackId, durationMs, positionMs, anchorMs, running, playlist, loop`。每个曲目是 `{trackId,durationMs,segmented?}`，当前播放条目的 `segmented` 也会反映在时间线上。主机总是返回有序的 `playlist` 数组和 `loop`，列表包含当前曲目。空列表的当前 ID 为 null。保留兼容单曲适配器的可选字段，真实房间的下一首用 [getNextTrack](../shared/media.ts) 计算。客户端不要另存一份独立指针。

下例将两份已经上传的文件追加至初始空列表。实际请求应使用主机颁发的文件 ID 和最新快照的版本号。

```json
{
  "type": "audio.enqueue",
  "revision": 0,
  "requestId": 1,
  "tracks": [
    { "trackId": "c0426063-6d73-443f-b4c9-21108932489a", "durationMs": 180000 },
    { "trackId": "b96ac296-d919-41d4-aa4c-7780e4f08846", "durationMs": 75000 }
  ]
}
```

- 一次追加 1–24 首。列表最多 24 首，文件 ID 必须唯一，文件仍存在且 MIME 为 `audio/*`。每首不超过 1 GiB，时长是 1 到 7200000 的整数毫秒。主机对分段上传核对声明时长。采用分段存储、超过 32 MiB 或长于 10 分钟的曲目强制使用分段播放标记。对普通文件，`audio.enqueue` 中时长超过 6000 毫秒且类型为 `audio/mp4`、`audio/m4a` 或 `audio/x-m4a` 的曲目也可指定 `segmented:true`。这个提示只决定是否按需读取，接收端仍需独立核对样本表和时长。`FileEntry.segmented` 表示上传存储方式，`AudioTrack.segmented` 表示播放方式，两者不必相同。上传端先离线探测，服务器只校验范围和文件元数据。任一曲目有误则整批拒绝。文件上传与列表更新是两步操作，拒绝入队不会删除已上传文件。
- 修改队列或进度必须携带所见 `revision`。主机成功提交后递增，过时的操作返回 `revision` 错误。客户端依次提交添加操作并等待新快照包含所有目标 ID，最多等待 10 秒。可选的 `requestId` 是当前客户端递增的正安全整数，业务错误会原样回显。它只用于区分迟到的拒绝消息。其他设备无须知道该编号。
- 每设备普通编辑额度 18 次，每秒恢复 4 次。文件提交单独计量，最多突发 24 次，每秒恢复 2 次。音频就绪上报另有 12 次额度，每秒恢复 5 次。就绪状态仅为进度提示，慢端不阻塞统一切点。
- 支持 `nativeSync` 时，参与播放列表的设备可用 `audio.status.startLeadMs` 上报所需提前量，取 400 至 7000 的整数，不公布设备路由。主机取在线参与者上报的最大值，起播至少 1500 毫秒，播放中切歌、定位和移除当前曲目后续播至少 400 毫秒。自然切换沿用原定边界。
- 位置由 [positionAt](../shared/media.ts) 求得。自然切换时间为 `anchorMs + durationMs - positionMs`，下一首直接沿用该时刻，位置为零。各端预先排程，主机的定时器只推进房间状态。晚到的计时器按原定边界跳过已完成的曲目或整轮循环。手动操作、移除、文件过期会重新确认有效的下一首。
- 移出当前曲目时选原列表后继。没有后继时，列表循环回到首曲，其他模式保留剩余列表最后一首。移出最后一首后整个列表为空。其他曲目被移出不会改变当前起点。
- `readyFor` 只接受当前文件。设备已加入且当前就绪时才接受 `nextReadyFor`。下一首变为当前时，已预载的设备提升为当前就绪。重排、退出、断线等使旧状态失效。同一文件被循环时，客户端按锚点判断是否开始下一轮。
- 播放时剩余 20 秒开始准备下一首，小文件整曲预解码，大文件按需预载开头。缓存、输出延迟和预载重试策略均由本机处理。实现与时序图例见[音频模块](audio.md)。

### 实时声音和配套画面

`room.live` 为 `{id,ownerId,label,source,listeners,music?,centerMs?,followers?}[]`。`listeners` 只列显式订阅的在线设备。每端至多发布 3 路，房间至多 8 路。来源 15 秒未更新、发布端断开或收到停止命令时撤销。订阅端离开时从所有列表移除。只转发给订阅设备，不将媒体存入共享记录。

- `nativeSync:true` 时，普通实时声音的 `centerMs` 和投屏的 `room.screenCenter` 取 1000、3000 或 5000。档位表示补偿归零时的目标缓冲。手动微调只影响本机。支持 `followers` 的来源按 `live.follow` 记录档位匹配、已订阅且非发布者的成员。发布者换档后重新统计，不能用跟随人数判断实际出声。
- `musicSync:true` 时可发布 `music:true`，主机忽略该路的 `centerMs`。发送端等快照确认本人来源和音乐标记后，另发 `live.listen` 并带 `enabled:true,monitor:true`，其他端自行订阅。音乐不随普通档位、低延迟或投屏变化。网页「选择单曲同播」使用 `source:"app"` 和固定标签「单曲同播」，仅在选歌端解码，原文件、文件名和进度控制留在本机。播放列表的 `audio.select` 则需要已上传的文件 ID。

| 字节范围 | 字段     | 约束                                                           |
| -------- | -------- | -------------------------------------------------------------- |
| 0–3      | 标识     | ASCII `NCL1`                                                   |
| 4–39     | 来源 ID  | 小写 UUID 的 36 字节 ASCII 文本                                |
| 40–43    | sequence | 大端无符号 32 位整数，每 40 ms 加 1，允许跳号和回绕            |
| 44–51    | playAt   | 大端 Float64，值为整数毫秒。发布者填 0，主机写入目标播放时间。 |
| 52–7731  | PCM      | 48 kHz，左右交错，每声道 1920 个有符号 16 位小端样本           |

主机丢弃来源不符、时间戳非零、重复或过时的输入。每路按采样数排程，首块的 `playAt` 约为收帧时间加 `live.leadMs`（1500 ms）。**收听端的目标房间时间为 `playAt - live.leadMs + 本路目标缓冲`。** 音乐默认用 `live.musicTargetMs`（1000 ms），即 `playAt - 500`。普通声音跟随 3000 ms 档且补偿归零时用 `playAt + 1500`。再换算到本机时钟并扣除输出延迟。

0.7 主机的 `live.historyMs` 为 10000。按 `playAt - 1500` 筛选尚在请求窗口内的历史块，确认订阅后尽力补发，受限流与网络积压影响。缺少扩展能力的旧版 v3 主机按最多 5000 ms 请求，长缓冲可由后续新帧在本机积累。详见[帧编解码](../shared/live.ts)和[声音调度](live-engine.md)。

### 屏幕信令与中转

观看者为每次连接创建 24 位小写十六进制随机 `sessionId`，每条 `signal` 都携带它。先从观看者发 `kind: watch`，再由分享者发 `offer`、观看者发 `answer`，后两者都带 `sdp` 字符串。双方可以交换 `ice` 和 `candidate`，结束可发送 `leave`。同一观看者建立新会话后，旧标识不再有效。

直连会话包含一条视频轨和可选音频轨。观看直连或中转时，已单独订阅的同一分享者的普通实时声音改用投屏档位和本机声音补偿。若直连还带音轨，观看端将直连音轨静音以免重声。停止观看后保留独立订阅，恢复原有声音设置。音乐同播和 `room.audio` 各自独立。

中转模式使用单独的 `relayId`。主机只接受符合尺寸和大小约束的 JPEG。最新帧超过 5 秒未更新则清除，结束、换人或分享端断开时立即释放。浏览器未主动观看时不请求图片。画面按 `X-Frame-Time` 加投屏档位与画面补偿显示。配套声音需要额外排程时间时同步推迟画面。详见[连接说明](links.md)。

### 邻享观影

0.7 的普通房间连接可在主机声明 `cinema` 后使用[观影协议的命令与包格式](native-0.6-cinema.md#接入放映端)。每房一部，`cinema.offer` 创建暂停的 `room.cinema`。放映端用 `cinema.play`、`cinema.pause` 控制播放和定位，以快照返回的新 `epoch` 为准。放映端或管理员可发 `cinema.close`。独立后台采集连接不参与观影和房间调音。

片名、路径、凭据、原文件与画面留在放映端。每台设备包括放映端，都需用 `cinema.listen` 单独选 `left`、`right` 或 `stereo`，传 `role:null` 退出。观影不继承音箱组声道。仅向订阅者转发 7728 字节的 `NCC1` 包。按影片会话、当前 `epoch` 和媒体位置校验，目标房间时间为 `anchorMs + 包内位置 - positionMs + audioMs`。切换代号时丢弃旧包。详见[包校验](../shared/cinema.ts)和[房间状态机](../server/cinema.ts)。

## 连接生命周期

| 关闭码       | 客户端动作                                                                     |
| ------------ | ------------------------------------------------------------------------------ |
| 1000         | 主动退出，清除会话                                                             |
| 4001         | 首帧不合法、版本或令牌无效、超时。访客重新配对，管理员可从回环地址重新获取信息 |
| 4003         | 已被移出，清除令牌并返回配对页                                                 |
| 4008         | 消息过频，退避后重连                                                           |
| 4009         | 同一令牌另有活动连接。短暂重试，仍冲突时重新配对                               |
| 4010         | 发送积压过大，断线后从快照恢复                                                 |
| 其他网络中断 | 0.5 至 8 秒指数退避。断线期间停止采集、观看和本地音源，保留本页已有的音频授权  |

手机前台恢复或网络重新可用时，网页探测当前连接。5.5 秒未收到对应回复会重新握手，为服务端回收旧连接保留等待时间。服务端每 12 秒发送一次 WS ping，下一轮仍未收到 pong 会断开连接。90 秒重连宽限从服务端判定断开时开始。主机重启后短会话令牌和临时内容都失效。设备授权仍有效时，可换取新会话。恢复房间不会重新唤起任何设备选择器。

## 兼容性规则

同版本新增事件前先检查旧客户端是否能忽略或处理它。现有客户端对未知服务端事件会停止连接。改变必填字段、时间单位、消息语义或授权模型时应提升 `VERSION`，同步更新入口、客户端、文档和测试。不得将新字段只加在 UI 的类型断言里。
