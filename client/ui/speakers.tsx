import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  AudioLines,
  Bluetooth,
  Check,
  Radio,
  SlidersHorizontal,
  Speaker,
  Square,
  Volume2,
} from 'lucide-react'
import { roleLabels, speakerRole, SPEAKER_ROLES, type SpeakerRole } from '../../shared/speakers.ts'
import { LIVE_LEAD_MS } from '../../shared/timing.ts'
import { nativeEdition } from '../../shared/edition.ts'
import { nativeInfo, observeNative, postNative } from '../native.ts'
import { localRole, observeSpeakers, setSpeakerVolume, speakerSettings } from '../audio/speakers.ts'
import { activeLeadMs, liveLeadMs, observeSink, sinkStatus } from '../audio/native-sink.ts'
import { probeSpeakers } from '../audio/playback-session.ts'
import { useRoom } from './context.ts'
import './speakers.css'
import { LocalLevel, RoomVolumePanel } from './room-volume.tsx'

const descriptions: Record<SpeakerRole, string> = {
  stereo: '保留左右声道，适合一对音箱或在输出设置里单独分配的多路音箱。',
  left: '只播放左声道。将这台设备连接的音箱摆在左前方。',
  right: '只播放右声道。将这台设备连接的音箱摆在右前方。',
  mono: '左右声道各取一半，适合单只音箱。',
  rearLeft: '左声道减去右声道，降低音量并延后 15 ms。单声道内容可能无声。',
  rearRight: '右声道减去左声道，降低音量并延后 15 ms。单声道内容可能无声。',
}
function LocalTest() {
  const { client } = useRoom()
  const [testing, set] = useState(false)
  const active = useRef<AbortController | null>(null)
  useEffect(
    () => () => {
      active.current?.abort()
      active.current = null
    },
    [],
  )
  function start() {
    if (active.current) {
      active.current.abort()
      return
    }
    const job = (active.current = new AbortController())
    set(true)
    void client
      .run(() => probeSpeakers(job.signal))
      .finally(() => {
        if (active.current === job) {
          active.current = null
          set(false)
        }
      })
  }
  return (
    <button className="btn neutral" onClick={start}>
      {testing ? <Square size={15} /> : <Volume2 size={16} />}
      {testing ? '停止试音' : '本机试音'}
    </button>
  )
}

function Members() {
  const { room, client, self } = useRoom()
  const devices = room.members.filter((device) => device.speaker || device.id === self.id)
  const local = useSyncExternalStore(observeSpeakers, speakerSettings)
  return (
    <section className="card detail-card speaker-members">
      <div className="section-head">
        <h2>房间声道</h2>
        <span className="muted">{devices.length} 台</span>
      </div>
      {devices.map((device) => {
        const speaker = device.speaker
        const mine = device.id === self.id
        const listening =
          device.listening || room.live?.some((source) => source.listeners.includes(device.id))
        const current = mine ? local.role : (speaker?.assigned ?? speaker?.role ?? 'stereo')
        return (
          <div className="speaker-member" key={device.id}>
            <span className={'speaker-presence' + (listening ? ' listening' : '')}>
              <Speaker size={17} />
            </span>
            <div className="speaker-name">
              <strong>
                {device.name}
                {mine && ' · 本机'}
              </strong>
              <small>
                {listening ? '已启用收听' : '未启用同播'}
                {speaker?.assigned ? ' · 主机已分配' : speaker?.allowHost ? ' · 已授权' : ''}
              </small>
            </div>
            {self.host && !mine && speaker?.allowHost ? (
              <select
                aria-label={'分配声道给' + device.name}
                value={speaker.assigned ?? ''}
                onChange={(e) =>
                  client.send({
                    type: 'speaker.assign',
                    id: device.id,
                    role: e.target.value ? speakerRole(e.target.value) : null,
                  })
                }
              >
                <option value="">自选 · {roleLabels[speaker.role]}</option>
                {SPEAKER_ROLES.map((role) => (
                  <option key={role} value={role}>
                    {roleLabels[role]}
                  </option>
                ))}
              </select>
            ) : (
              <span className="speaker-value">{roleLabels[current]}</span>
            )}
          </div>
        )
      })}
      <p>
        {self.host
          ? '设备允许主机分配后，可在这里更换声道。每台设备仍需自行开启收听。'
          : '只列出支持分配声道的在线设备。音量、输出设备和收听开关由各机自行控制。'}
      </p>
    </section>
  )
}

export function Speakers() {
  const { self, client, room, info, view, go } = useRoom()
  const { role, volume } = useSyncExternalStore(observeSpeakers, speakerSettings)
  const native = useSyncExternalStore(observeNative, nativeInfo)
  const state = useSyncExternalStore(observeSink, sinkStatus)
  const lead = useSyncExternalStore(observeSink, activeLeadMs)
  const liveLead = useSyncExternalStore(observeSink, liveLeadMs)
  const hostOnline = room.members.some((m) => m.host)
  const allow = !!self.speaker?.allowHost
  const label =
    native?.platform === 'tv' ? '电视' : native?.platform === 'windows' ? 'Windows' : 'Android'
  const status =
    state === 'blocked'
      ? '有输出已静音'
      : !native?.enabled
        ? '网页输出'
        : state === 'active'
          ? '原生播放中'
          : state === 'opening'
            ? '连接输出中'
            : '已启用原生输出'
  return (
    <div className="media-grid speaker-page">
      <div className="stack">
        <section className="card detail-card speaker-local">
          <div className="section-head">
            <h2>本机声道</h2>
            <span className="speaker-chip">
              <Radio size={15} />
              {status}
            </span>
          </div>
          <div role="group" aria-label="本机声道" className="speaker-options">
            {SPEAKER_ROLES.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={value === role}
                onClick={() => client.configureSpeaker(value, allow)}
              >
                {value === role ? <Check size={17} /> : <AudioLines size={16} />}
                {roleLabels[value]}
              </button>
            ))}
          </div>
          <p>{descriptions[role]}</p>
          {nativeEdition && info.cinema && client.mix ? (
            <LocalLevel />
          ) : (
            <label className="live-gain">
              <Volume2 size={18} />
              本机总音量
              <input
                type="range"
                aria-label="本机总音量"
                min={0}
                max={100}
                value={volume}
                onChange={(e) => setSpeakerVolume(e.currentTarget.valueAsNumber)}
              />
              <span>{volume}%</span>
            </label>
          )}
          <div className="speaker-test">
            <LocalTest />
            <small>先左后右，两次轻响。单侧声道只响一次。</small>
          </div>
          {!self.host && info.speakers && (
            <div className="speaker-allow">
              <label>
                <input
                  type="checkbox"
                  checked={allow}
                  disabled={!allow && !hostOnline}
                  onChange={(e) => client.configureSpeaker(localRole(), e.currentTarget.checked)}
                />
                允许主机分配声道
              </label>
              <p>
                {!hostOnline
                  ? '等待主机上线。'
                  : self.speaker?.assigned
                    ? '当前声道由主机分配。取消授权将恢复「' + roleLabels[localRole()] + '」。'
                    : '仅对本次连接有效。任一方断开即撤销授权。'}
              </p>
            </div>
          )}
        </section>
        <section className="card detail-card speaker-output">
          <h2>{native ? label + ' 音频输出' : '连接音箱'}</h2>
          {native && (
            <>
              {state === 'blocked' && (
                <p role="status">
                  无法连接所选音箱。请在输出设置中检查设备并重新应用，或关闭原生输出后使用网页播放。
                </p>
              )}
              <p>
                {native.enabled
                  ? '已选择 ' +
                    (native.outputs ?? 1) +
                    ' 路，预留 ' +
                    (lead || native.leadMs) +
                    ' ms 排程时间。请在播放时检查系统实际路由。'
                  : '在输出设置中启用原生播放，可单独设置每路声道、音量和延迟。'}
              </p>
              {native.enabled && lead > native.leadMs && (
                <p>当前设备已额外预留 {lead - native.leadMs} ms，避免兼容播放时断音。</p>
              )}
              {native.enabled &&
                liveLead + 100 >
                  (client.live.fast
                    ? 300
                    : (nativeEdition ? view.liveCenter : LIVE_LEAD_MS) + view.liveDelay) && (
                  <p role="status">已为应用声音补足排程时间。减小输出提前量可降低实际缓冲。</p>
                )}
              <button
                className="btn primary"
                onClick={() => {
                  if (!postNative({ type: 'settings' })) client.notify('请从应用菜单打开输出设置', true)
                }}
              >
                <SlidersHorizontal size={16} />
                输出设置
              </button>
            </>
          )}
          <p>
            在系统声音设置中选好蓝牙、USB、HDMI
            或有线音箱。支持蓝牙音频输入的小爱音箱先进入配对模式，再由手机、电视或电脑连接。
          </p>
          <button className="text-button" onClick={() => go('bluetooth')}>
            <Bluetooth size={15} />
            {nativeEdition ? '蓝牙设备与声音输出' : '查看蓝牙连接方法'}
          </button>
        </section>
      </div>
      <div className="stack">
        {nativeEdition && info.cinema && client.mix && <RoomVolumePanel showLocal={false} />}
        <Members />
        <section className="card detail-card speaker-guide">
          <h2>布置简易环绕</h2>
          <ol>
            <li>让每只音箱接到一台入房设备。电视只能输出一路时，用手机或电脑带其余音箱。</li>
            <li>
              两台设备选左前和右前。再加两台选左后和右后。单台带多路时，本机保留立体声，在输出设置分配。
            </li>
            <li>在各端收听同一播放列表或应用声音。系统自动对时，蓝牙偏差可在对应页面微调。</li>
          </ol>
          <p>
            后置效果取自立体声的左右差异，不能解码独立的 5.1
            声道。设备支持同时连接几只蓝牙音箱由系统和硬件决定。
          </p>
        </section>
      </div>
    </div>
  )
}
