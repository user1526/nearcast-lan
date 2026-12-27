# M4A 文件同播

在「音频同播」里添加未加密的 M4A，参与设备分别加入同播。在「同步状态」里查看本机播放方式。显示「AAC 分段预解码」时，设备会提前读取当前位置附近的压缩音频包，按原始采样率解码，再按房间时钟预约播放。拖到曲尾也可以直接定位，无需从头下载。音量、延迟、输出选择和下一首预载沿用[文件同播](audio.md)的操作。

同一份文件在不同设备上可能呈现不同的容器时长。AAC 编码常在开头和结尾保留额外的样本。把这些样本计入正片会让切歌偏晚，重复扣除又会切掉开头。适配器依据文件记录的有效时间区间决定房间时长，逐段检查浏览器已经去掉的样本数。相关背景见 [Apple 的 AAC 编码延迟说明](https://developer.apple.com/documentation/quicktime-file-format/appendix_g_audio_priming_handling_encoder_delay_in_aac)。

## 启用与回退

[上传前探测](../client/audio/decode.ts)识别 `audio/mp4`、`audio/m4a`、`audio/x-m4a`。当浏览器可离线解码、文件有效时长超过 6 秒且原生时长与样本计数相差不超过 200 毫秒时，可以把支持的 AAC 曲目标为分段播放。即使文件小于 32 MiB，也适用这一规则。仍受单文件 1 GiB、2 小时的房间上限约束。

| 检查项 | 支持范围                                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------------------------ |
| 封装   | 单一音轨、一个 `moov` 和一段连续 `mdat`。元数据可位于音频数据之前或之后。                                                |
| 编码   | MPEG-4 AAC-LC，单声道或双声道，32、44.1 或 48 kHz。每个完整包对应 1,024 个样本帧，允许末包的有效时长更短。               |
| 时间   | 有可核对的 `iTunSMPB` 或单项、正常速率的 `elst` 编辑表。两者并存时须一致。支持 1,024–4,096 帧前置和最多 2,048 帧尾填充。 |
| 索引   | `stsz`、`stsc` 和 `stco` 或 `co64` 能将每个包映射到唯一的连续字节范围。单包最多 4,096 字节，元数据探测预算为 2 MiB。     |
| 浏览器 | 支持同源 HTTP Range、`OfflineAudioContext` 和 AAC-LC 的 ADTS 解码。首次读取的有效时长与房间快照相差不超过 1 毫秒。       |

受保护或加密的内容不会进入这条解码通路。多音轨、视频、碎片化 MP4、HE-AAC、过大的元数据、复杂编辑表或无法确认起止样本的文件，会保留常规播放器的格式判断。此时能否播放取决于浏览器。显示「浏览器分段播放」时，定位和切歌可能需要额外缓冲。若后续包无法解码，在本机重新加入同播可尝试原生媒体路径。网络失败和手动取消不会把格式标记为不兼容。

## 开发入口

- [probeM4a(file, signal?)](../client/audio/m4a.ts) 通过 `Blob.slice` 检查必要的容器元数据，返回四舍五入的有效毫秒数。不支持时返回 `undefined`。不读取音频数据区。
- [openM4a(file, signal)](../client/audio/m4a.ts) 接受 [SegmentedFile](../client/audio/block-reader.ts)，成功时返回 `format` 为 `AAC` 的 `BlockReader`。内部保留样本精度的 `durationMs`。共享传输层负责同源播放授权和 HTTP 206 校验。网络错误向上传递，使预载重试机制继续生效。
- [索引解析器](../client/audio/m4a-index.ts) 最多检查 16 个顶层结构，按长度跳过填充和媒体区。依次交叉检查容器时长、采样率、包数量、数据长度、偏移、预卷及裁切信息。只保留包位置表和播放参数。表中每项占 4 字节，两小时 48 kHz 音频约占 1.29 MiB。索引结构可参阅 Apple 的[样本到块映射](https://developer.apple.com/documentation/quicktime-file-format/sample-to-chunk_atom)和[文件字节位置](https://developer.apple.com/documentation/quicktime-file-format/chunk_offset_atom)。

### 每个两秒窗口的处理

1. 将目标位置换算成源样本帧，加上文件记录的前置帧。按包索引向前多取最多 4 包、向后多取最多 1 包，给解码器保留相邻数据。一次范围请求即可取得本窗口的全部压缩包。
2. 为每个原始 AAC 包补上 ADTS 头，在内存里组成可以独立解码的短流。若文件开头可用的前置帧少于 2,112 帧，在短流前补三个合成静音包。这些样本会被裁掉。原始包和 ADTS 格式的区别见 [W3C AAC 注册说明](https://www.w3.org/TR/webcodecs-aac-codec-registration/#encoded-audio-chunk-data)。
3. 每个读取器复用一个源采样率的离线上下文，单次交给 `decodeAudioData` 的数据不超过 2 MiB。这样可以在普通局域网 HTTP 下工作，无需浏览器开放 WebCodecs。有关重采样行为见 [Web Audio 规范](https://www.w3.org/TR/webaudio-1.0/#dom-baseaudiocontext-decodeaudiodata)。
4. 用包数乘以 1,024，再减去解码得到的帧数。只接受差值为 0 或 2,112，并核对声道数和采样率。按实际差值裁切，结果交给[滚动播放器](../client/audio/pcm-voice.ts)。最后一块按真实剩余样本数返回。浏览器内部解码即使无法立即中止，已过期的结果也不会进入播放队列。

## 验证

`node --test tests/audio-m4a.test.ts` 使用自建的容器元数据与带包序号的测试替身。检查前置及尾置索引、随机定位、首尾样本、错误时长、异常解码结果、越界、取消、传输失败、受保护内容拒绝等情况。其中一项模拟约 1.01 GB 的两小时文件，只生成被请求的包，验证可以直接取得曲终前两秒。

macOS 可用本机 `afconvert` 和无头浏览器做集成验证。使用 `--webkit` 或 `--from-webkit` 时需要已安装匹配版本的 Playwright WebKit。

```sh
npm run build
node tests/segmented-browser.mjs --aac --webkit
node tests/segmented-browser.mjs --aac --short --441 --from-webkit
```

独立的原型验证在仅监听本机的 HTTP 服务上运行。Chrome 159 和移动尺寸 WebKit 27.2 的页面均确认 `isSecureContext` 为假。测试把静音间隔的固定电平脉冲编码成 48 kHz 双声道和 44.1 kHz 单声道 AAC-LC，每种再分别使用 `iTunSMPB`、前置 2,112 帧的编辑表和前置 1,024 帧的编辑表。播放设备的输出保持静音。

| 观察项                                                   |       Chrome |  WebKit |
| -------------------------------------------------------- | -----------: | ------: |
| 19.5 秒、48 kHz 的 `iTunSMPB` 文件，原生元素报告的时长   | 19.562667 秒 | 19.5 秒 |
| 19.5 秒、44.1 kHz 的 `iTunSMPB` 文件，原生元素报告的时长 | 19.551202 秒 | 19.5 秒 |
| ADTS 窗口解码器自行去掉的开头帧数                        |            0 |   2,112 |

两端合计检查 360 个脉冲起点和 108 个两秒窗口接缝。每个接缝前后各 512 帧与同一解码器独立解码、以该位置为中心的连续窗口比较。这批合成信号的起点偏差和接缝样本差均为零。该结果只说明所测编码和浏览器的窗口定位行为。AAC 本身有损，其他输入的逐样本差异、实体手机后台策略、网络传输和实际扬声器延迟仍需分别验证。
