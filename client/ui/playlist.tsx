import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { nativeInfo, observeNative, postNative } from '../native.ts'
import { observeSink, playlistStatus } from '../audio/native-sink.ts'
import { visibleInterval } from '../visibility.ts'
import {
  ArrowDown,
  ArrowUp,
  AudioLines,
  CheckCheck,
  ListMusic,
  ListPlus,
  Music2,
  Pause,
  Play,
  Radio,
  RotateCcw,
  SkipBack,
  SkipForward,
  Speaker,
  Trash2,
  Upload,
  Volume2,
  X,
} from 'lucide-react'
import {
  positionAt,
  STREAM_AUDIO_BYTES,
  getNextTrack,
  PRELOAD_MS,
  type AudioTrack,
  type LoopMode,
} from '../../shared/media.ts'
import type { FileEntry } from '../../shared/protocol.ts'
import { mediaTime, sizeText } from '../helpers.ts'
import { useRoom } from './context.ts'
import { Hint, LiveDot, Tool } from './parts.tsx'
import { Members, TransferProgress } from './sharing.tsx'
import { DelayControl, WindowChoice } from './delay-control.tsx'
import { nativeEdition } from '../../shared/edition.ts'
import { monitorRange } from '../../shared/monitor.ts'
import { audioRange } from '../../shared/timing.ts'
import { FeatureArt } from './illustrations.tsx'

function AudioTimelineBar() {
  const { room, client } = useRoom()
  const audio = room.audio
  const list = audio.playlist ?? []
  const index = list.findIndex((track) => track.trackId === audio.trackId)
  const cycle = audio.loop === 'all' && list.length > 1
  const prev = list[index - 1] ?? (cycle ? list[list.length - 1] : undefined)
  const next = list[index + 1] ?? (cycle ? list[0] : undefined)
  function jump(track?: AudioTrack) {
    if (track) client.send({ type: 'audio.jump', revision: audio.revision, trackId: track.trackId })
  }
  const [time, setTime] = useState(() => client.clock.now())
  const [seeking, seek] = useState<number | null>(null)
  const bar = useRef<HTMLInputElement>(null)
  useEffect(() => {
    setTime(client.clock.now())
    seek(null)
    if (!audio.running) return
    return visibleInterval(() => setTime(client.clock.now()), 125)
  }, [audio.trackId, audio.running, audio.anchorMs, audio.positionMs, client])
  const position = seeking ?? positionAt(audio, time)
  const until = audio.anchorMs - time
  function commit() {
    if (seeking !== null) {
      const positionMs = Number(bar.current?.value ?? seeking)
      client.send({ type: 'audio.seek', positionMs, revision: audio.revision })
      seek(null)
    }
  }
  async function togglePlay() {
    if (!audio.running && !room.members.some((m) => m.listening)) await client.player.enable()
    client.send({ type: audio.running ? 'audio.pause' : 'audio.play', revision: audio.revision })
  }
  return (
    <div className="timeline">
      <input
        ref={bar}
        type="range"
        aria-label="房间播放进度"
        min={0}
        max={Math.max(1, audio.durationMs)}
        step={1}
        value={Math.floor(position)}
        onChange={(e) => seek(+e.currentTarget.value)}
        onPointerUp={commit}
        onBlur={commit}
        onKeyUp={commit}
        onPointerCancel={() => seek(null)}
      />
      <div className="row split times">
        <span>{mediaTime(position)}</span>
        <strong aria-live="polite">
          {audio.running
            ? until > 0
              ? '即将开始'
              : '同步播放中'
            : audio.positionMs >= audio.durationMs
              ? index === list.length - 1 && audio.loop === 'off'
                ? '列表播完'
                : '当前曲目结束'
              : '已暂停'}
        </strong>
        <span>{mediaTime(audio.durationMs)}</span>
      </div>
      <div className="play-actions">
        <Tool
          label="回到开头"
          icon={RotateCcw}
          onClick={() => client.send({ type: 'audio.seek', positionMs: 0, revision: audio.revision })}
        />
        <Tool label="上一首" icon={SkipBack} disabled={!prev} onClick={() => jump(prev)} />
        <button
          className="play"
          aria-label={audio.running ? '暂停同播' : '同步播放'}
          title={audio.running ? '暂停同播' : '同步播放'}
          onClick={() => void client.run(togglePlay)}
        >
          {audio.running ? (
            <Pause fill="currentColor" size={21} />
          ) : (
            <Play fill="currentColor" size={21} />
          )}
        </button>
        <Tool label="下一首" icon={SkipForward} disabled={!next} onClick={() => jump(next)} />
        <Tool
          label={list.length > 1 ? '移出当前曲目' : '移出同播'}
          icon={X}
          onClick={() =>
            audio.trackId &&
            client.send({ type: 'audio.remove', trackId: audio.trackId, revision: audio.revision })
          }
        />
      </div>
    </div>
  )
}

function LocalAudio() {
  const { client, view } = useRoom()
  const { sound } = view
  const listening = !['disabled', 'error'].includes(sound.phase)
  const phaseLabels = {
    disabled: '未加入',
    loading: '下载解码中',
    idle: '等待音频',
    ready: '已就绪',
    scheduled: '等待起播',
    playing: '播放中',
    error: '需要重试',
  }
  const native = useSyncExternalStore(observeNative, nativeInfo)
  const route = useSyncExternalStore(observeSink, playlistStatus)
  const choose = !native?.enabled && client.player.supportsOutputSelection()
  return (
    <section className="card local-audio">
      <div className="section-head">
        <h2>
          <Speaker size={18} />
          本机播放
        </h2>
        <button
          className={listening ? 'btn neutral' : 'btn primary'}
          onClick={() =>
            listening ? client.player.disable() : void client.run(() => client.player.enable())
          }
        >
          {listening ? '退出同播' : sound.phase === 'error' ? '重新加入' : '加入同播'}
        </button>
      </div>
      <div className="audio-status row">
        <LiveDot active={listening} />
        <span>{phaseLabels[sound.phase]}</span>
        <span>
          {native?.enabled
            ? route === 'blocked'
              ? '已静音'
              : route === 'opening'
                ? '连接音箱中'
                : '原生输出'
            : sound.outputLabel}
        </span>
        {native?.enabled && (
          <button
            className="text-button"
            onClick={() => {
              if (!postNative({ type: 'settings' })) client.notify('请从应用菜单检查音箱', true)
            }}
          >
            输出设置
          </button>
        )}
        {listening && choose && (
          <button
            className="text-button"
            onClick={() => void client.run(() => client.player.selectOutput())}
          >
            切换输出
          </button>
        )}
        {listening && choose && sound.outputLabel !== '系统默认' && (
          <button
            className="text-button"
            onClick={() => void client.run(() => client.player.useDefaultOutput())}
          >
            恢复默认
          </button>
        )}
      </div>
      {sound.error && <Hint>{sound.error}</Hint>}
      <label className="slider-line">
        <span>
          <Volume2 size={16} />
          本机音量
        </span>
        <input
          type="range"
          aria-label="本机音量"
          min="0"
          max="100"
          value={Math.round(view.volume * 100)}
          onChange={(e) => client.setVolume(+e.target.value / 100)}
        />
        <output>{Math.round(view.volume * 100)}%</output>
      </label>
      {nativeEdition && (
        <WindowChoice
          label="微调范围"
          center={view.playlistCenter}
          onChange={client.setPlaylistCenter}
        />
      )}
      <DelayControl
        label="延迟微调"
        {...(nativeEdition ? monitorRange(view.playlistCenter) : audioRange)}
        value={view.playlistDelay}
        onChange={client.setPlaylistDelay}
      />
      <p className="panel-note">仅调整本机播放列表。声音偏晚时调低，偏早时调高。</p>
      {!choose && (
        <p className="panel-note">
          {native?.enabled
            ? '可在「音箱组」试音和分配声道。在「输出设置」选择本机音箱。'
            : '使用蓝牙音箱时，请先在系统声音设置中将它选为输出设备。'}
        </p>
      )}
    </section>
  )
}

function Upcoming({ files }: { files: Map<string, FileEntry> }) {
  const { client, view, room } = useRoom()
  const next = getNextTrack(room.audio)
  if (!next) return null
  const { sound } = view
  const background = sound.preload?.trackId === next.trackId ? sound.preload : undefined
  const listeners = room.members.filter((member) => member.listening)
  const count = listeners.filter((member) => member.nextReadyFor === next.trackId).length
  const ready = background?.phase === 'scheduled' || background?.phase === 'ready'
  const note = {
    waiting:
      room.audio.durationMs - room.audio.positionMs <= PRELOAD_MS && !room.audio.running
        ? '播放时预载'
        : '剩余 ' + PRELOAD_MS / 1000 + ' 秒时预载',
    loading: '正在下载和解码',
    ready: '本机已预载',
    scheduled: '本机已排定切歌',
    error: background?.retryScheduled ? '即将自动重试' : '本机预载失败',
  }
  const name = files.get(next.trackId)?.name ?? '音频'
  return (
    <div className={'upcoming' + (ready ? ' prepared' : '')} role="status">
      <div className="upcoming-info">
        {ready ? <CheckCheck size={17} /> : <ListMusic size={17} />}
        <span>{next.trackId === room.audio.trackId ? '循环播放' : '下一首'}</span>
        <strong title={name}>{name}</strong>
      </div>
      <div className="upcoming-status">
        <span>
          {background
            ? note[background.phase]
            : sound.phase === 'disabled'
              ? '本机未加入'
              : '等待当前曲目就绪'}
        </span>
        {listeners.length > 0 && (
          <span>
            {count} / {listeners.length} 台已预载
          </span>
        )}
      </div>
      {background?.phase === 'error' && (
        <div className="retry-preload">
          <span>{background.error || '未能加载下一首'}</span>
          {client.player.retryPreload && (
            <button className="text-button" onClick={() => client.player.retryPreload?.()}>
              重试预载
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function Playlist({ files }: { files: Map<string, FileEntry> }) {
  const { client, room, open } = useRoom()
  const { playlist = [], loop = 'off', revision, trackId } = room.audio
  if (!playlist.length) return null
  const next = getNextTrack(room.audio)
  function move(index: number, step: number) {
    const ids = playlist.map((track) => track.trackId)
    const target = index + step
    if (target < 0 || target >= ids.length) return
    const [id] = ids.splice(index, 1)
    ids.splice(target, 0, id!)
    client.send({ type: 'audio.reorder', revision, trackIds: ids })
  }
  const total = playlist.reduce((sum, item) => sum + item.durationMs, 0)
  return (
    <section className="card playlist" aria-label="房间播放列表">
      <div className="section-head wrap">
        <h2>
          播放列表<span className="count">{playlist.length}</span>
        </h2>
        <div className="row">
          <select
            aria-label="播放模式"
            value={loop}
            onChange={(e) =>
              client.send({ type: 'audio.loop', mode: e.currentTarget.value as LoopMode, revision })
            }
          >
            <option value="off">顺序播放</option>
            <option value="all">列表循环</option>
            <option value="one">单曲循环</option>
          </select>
          <Tool
            label="清空播放列表"
            icon={Trash2}
            size={16}
            onClick={() => open({ kind: 'clear-playlist', revision })}
          />
        </div>
      </div>
      <ol aria-label="曲目顺序">
        {playlist.map((item, i) => {
          const id = item.trackId
          const name = files.get(id)?.name ?? '音频'
          const current = trackId === id
          return (
            <li key={id} className="playlist-row" aria-current={current ? 'true' : undefined}>
              <button
                className="track-title"
                title={(current ? '回到开头 · ' : '切换到 · ') + name}
                onClick={() => client.send({ type: 'audio.jump', revision, trackId: id })}
              >
                <span className="screen-reader">{current ? '回到开头 ' : '切换到 '}</span>
                <span className="track-index">
                  {current ? <AudioLines size={17} /> : String(i + 1).padStart(2, '0')}
                </span>
                <span className="track-copy">
                  <strong>{name}</strong>
                  <small>
                    {mediaTime(item.durationMs)}
                    {current ? ' · 当前曲目' : next?.trackId === id ? ' · 下一首' : ''}
                  </small>
                </span>
              </button>
              <div className="queue-tools">
                <Tool
                  label={'上移 ' + name}
                  icon={ArrowUp}
                  size={16}
                  disabled={i === 0}
                  onClick={() => move(i, -1)}
                />
                <Tool
                  label={'下移 ' + name}
                  icon={ArrowDown}
                  size={16}
                  disabled={i === playlist.length - 1}
                  onClick={() => move(i, 1)}
                />
                <Tool
                  label={'移出 ' + name}
                  icon={X}
                  size={16}
                  onClick={() => client.send({ type: 'audio.remove', revision, trackId: id })}
                />
              </div>
            </li>
          )
        })}
      </ol>
      <div className="playlist-note">
        <small>共 {mediaTime(total)}</small>
        <small>顺序与播放模式对所有设备生效</small>
      </div>
    </section>
  )
}

function TrackRow({ file }: { file: FileEntry }) {
  const { client } = useRoom()
  const [pending, setPending] = useState(false)
  function select() {
    setPending(true)
    void client.run(() => client.chooseTrack(file)).finally(() => setPending(false))
  }
  return (
    <button
      className="track-row"
      onClick={select}
      disabled={pending}
      title={'添加到列表 · ' + file.name}
    >
      <span className="screen-reader">添加到列表 </span>
      <Music2 size={16} />
      <strong>{file.name}</strong>
      <small>{pending ? '读取中' : sizeText(file.size)}</small>
      <ListPlus size={18} />
    </button>
  )
}

export function AudioPage() {
  const { client, room, view } = useRoom()
  const input = useRef<HTMLInputElement>(null)
  const files = new Map(
    room.items
      .filter(
        (item): item is FileEntry =>
          item.kind === 'file' && item.mime.startsWith('audio/') && item.size <= STREAM_AUDIO_BYTES,
      )
      .map((file) => [file.id, file]),
  )
  const listed = new Set(room.audio.playlist?.map((track) => track.trackId))
  const library = [...files.values()].filter((file) => !listed.has(file.id)).reverse()
  const track = room.audio.trackId ? files.get(room.audio.trackId) : null
  const ready = room.members.filter((m) => m.listening && m.readyFor === track?.id).length
  return (
    <div className="media-grid audio-room">
      <div className="stack">
        <section className="card media-card">
          <div className="section-head">
            <h2>房间播放器</h2>
            {track && (
              <button
                className="text-button"
                disabled={!!view.task}
                onClick={() => input.current?.click()}
              >
                <Upload size={15} />
                添加音频
              </button>
            )}
          </div>
          <input
            hidden
            multiple
            aria-label="上传同播音频"
            type="file"
            accept="audio/*,.mp3,.wav,.m4a,.ogg,.flac,.opus,.aac"
            ref={input}
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? [])
              event.currentTarget.value = ''
              if (files.length) void client.run(() => client.enqueueFiles(files))
            }}
          />
          {!track ? (
            <div className="audio-empty">
              <div className="large-art">
                <FeatureArt type="audio" />
              </div>
              <h3>选择一段音频，同步播放</h3>
              <p>
                多选文件创建共享播放列表，每首最长 2 小时、最大 1 GiB。大文件分段传输，提前预载下一首。
              </p>
              <button
                className="btn primary"
                onClick={() => input.current?.click()}
                disabled={!!view.task}
              >
                <Upload size={16} />
                选择音频
              </button>
            </div>
          ) : (
            <>
              <div className="now-playing">
                <div className="track-art">
                  <AudioLines size={31} />
                </div>
                <div>
                  <h3 title={track.name}>{track.name}</h3>
                  <p>
                    {track.authorName} 分享 · {sizeText(track.size)}
                    {room.audio.segmented ? ' · 分段播放' : ''} · {ready} 台设备已就绪
                  </p>
                </div>
              </div>
              <AudioTimelineBar key={track.id} />
              <Upcoming files={files} />
            </>
          )}
          <TransferProgress />
        </section>
        <Playlist files={files} />
        {library.length > 0 && (
          <section className="card track-list">
            <h2>房间音频</h2>
            <p className="panel-note">点选已分享的文件，将它加到列表末尾。</p>
            {library.map((file) => (
              <TrackRow file={file} key={file.id} />
            ))}
          </section>
        )}
      </div>
      <div className="stack">
        <LocalAudio />
        <Members audio />
        <section className="card detail-card">
          <h2>
            <Radio size={17} />
            同步状态
          </h2>
          <div className="info-row">
            <span>最短往返延迟</span>
            <strong>{view.clock.rttMs === null ? '采样中' : view.clock.rttMs.toFixed(1) + ' ms'}</strong>
          </div>
          <div className="info-row">
            <span>时钟样本</span>
            <strong>{view.clock.samples} 次</strong>
          </div>
          <div className="info-row">
            <span>估算播放偏差</span>
            <strong>{view.sound.driftMs === null ? '—' : view.sound.driftMs + ' ms'}</strong>
          </div>
          {view.sound.renderer && (
            <div className="info-row">
              <span>本机播放方式</span>
              <strong>
                {view.sound.renderer === 'native'
                  ? '浏览器分段播放'
                  : view.sound.renderer === 'buffer'
                    ? '整曲预解码'
                    : view.sound.renderer + ' 分段预解码'}
              </strong>
            </div>
          )}
          {view.sound.renderer === 'native' && (
            <p>浏览器负责分段解码。跳转后可能需要短暂缓冲，切歌时可能有间隙。</p>
          )}
          <p>
            {nativeEdition
              ? '设备就绪后点击播放，主机会按音箱提前量和本机补偿安排起播。'
              : '设备就绪后点击播放，约 1.5 秒后统一起播。'}
            曲末前 {PRELOAD_MS / 1000} 秒预载下一首。网络较慢的设备会在解码完成后跟上进度。
          </p>
          <p>估算偏差反映软件播放进度，扬声器和蓝牙的出声延迟可在本机微调。</p>
        </section>
      </div>
    </div>
  )
}
