import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Check, SlidersHorizontal, Volume2, VolumeX } from 'lucide-react'
import { type Member } from '../../shared/protocol.ts'
import { setSpeakerVolume, observeSpeakers, speakerSettings } from '../audio/speakers.ts'
import { useRoom } from './context.ts'
import './room-volume.css'

export function LocalLevel() {
  const { client } = useRoom()
  const mix = client.mix!
  useSyncExternalStore(mix.subscribe, mix.snapshot)
  const { volume } = useSyncExternalStore(observeSpeakers, speakerSettings)
  const previous = useRef(0)
  const media = mix.media
  const label =
    media?.muted || media?.current === 0
      ? '系统已静音'
      : media?.fixed
        ? '系统固定输出'
        : media && media.max
          ? '系统 ' + media.current + ' / ' + media.max
          : '系统音量请在设备上查看'
  const reason =
    media?.muted || media?.current === 0
      ? '请用设备音量键调高媒体音量'
      : !volume
        ? '本机已静音'
        : !mix.retained
          ? '上次静音已保留，可在音量与授权中恢复'
          : mix.factor === 0
            ? '组内音量为零，请联系房主或撤销调音'
            : undefined
  return (
    <div className="mix-local">
      <div className="mix-caption">
        <strong>本机音量上限</strong>
        <small>{label}</small>
      </div>
      <div className="mix-slider">
        <button
          className="mix-mini"
          disabled={!volume && !previous.current}
          title={!volume && !previous.current ? '请手动调节滑杆恢复音量' : undefined}
          aria-label={volume ? '本机静音' : '恢复本机音量'}
          onClick={() => {
            if (volume) previous.current = volume
            setSpeakerVolume(volume ? 0 : previous.current)
          }}
        >
          {volume ? <Volume2 size={18} /> : <VolumeX size={18} />}
        </button>
        <input
          type="range"
          min={0}
          max={100}
          aria-label="本机总音量"
          value={volume}
          onChange={(e) => {
            if (!e.target.valueAsNumber) previous.current = volume
            setSpeakerVolume(e.target.valueAsNumber)
          }}
        />
        <output>{volume}%</output>
      </div>
      {reason ? (
        <small className="mix-reason" role="status">
          {reason}
        </small>
      ) : mix.factor < 1 ? (
        <small>邻享当前输出 {mix.effective}% · 系统音量另计</small>
      ) : null}
    </div>
  )
}

function Master({ group, targets }: { group: number; targets: { id: string; grant: string }[] }) {
  const { client } = useRoom()
  const mix = client.mix!
  const [drag, setDrag] = useState<number>()
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timeout.current), [])
  const release = () => {
    mix.flush()
    clearTimeout(timeout.current)
    timeout.current = setTimeout(() => setDrag(undefined), 450)
  }
  return (
    <div className="mix-slider mix-master">
      <strong>组音量</strong>
      <input
        type="range"
        aria-label="组音量"
        min={0}
        max={100}
        value={drag ?? group}
        onChange={(e) => {
          const value = e.currentTarget.valueAsNumber
          setDrag(value)
          mix.edit({ type: 'volume.group', targets, group: value })
          clearTimeout(timeout.current)
          timeout.current = setTimeout(release, 220)
        }}
        onPointerUp={release}
        onBlur={release}
      />
      <output>{drag ?? group}%</output>
    </div>
  )
}

function Balance({ member }: { member: Member }) {
  const { room, client } = useRoom()
  const grant = member.volume!
  const [late, setLate] = useState(false)
  useEffect(() => {
    setLate(false)
    if (grant.seq === grant.ack) return
    const timer = setTimeout(() => setLate(true), 7100)
    return () => clearTimeout(timer)
  }, [grant.seq, grant.ack])
  const [drag, setDrag] = useState<number>()
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timeout.current), [])
  const update = (balance: number, muted: boolean, final = false) => {
    client.mix!.edit({ type: 'volume.trim', id: member.id, grant: grant.grant, balance, muted }, final)
  }
  const role = room.cinema?.listeners.find((item) => item.id === member.id)?.role
  return (
    <div className="mix-member">
      <div className="mix-caption">
        <strong>{member.name}</strong>
        <small>
          {role === 'left'
            ? '左声道 · '
            : role === 'right'
              ? '右声道 · '
              : role === 'stereo'
                ? '立体声 · '
                : ''}
          {grant.seq === grant.ack ? '已应用' : late ? '未收到确认' : '等待回应'}
        </small>
      </div>
      {late && grant.seq !== grant.ack && (
        <button className="text-button" onClick={() => update(grant.balance, grant.muted, true)}>
          重试调音
        </button>
      )}
      <div className="mix-slider">
        <button
          className="mix-mini"
          aria-pressed={grant.muted}
          aria-label={(grant.muted ? '取消组内静音 ' : '组内静音 ') + member.name}
          onClick={() => update(drag ?? grant.balance, !grant.muted, true)}
        >
          {grant.muted ? <VolumeX size={18} /> : <Volume2 size={18} />}
        </button>
        <input
          type="range"
          min={0}
          max={100}
          aria-label={member.name + ' 音量平衡'}
          value={drag ?? grant.balance}
          onChange={(e) => {
            const balance = e.target.valueAsNumber
            setDrag(balance)
            update(balance, grant.muted)
            clearTimeout(timeout.current)
            timeout.current = setTimeout(() => setDrag(undefined), 560)
          }}
          onPointerUp={client.mix!.flush}
          onBlur={client.mix!.flush}
        />
        <output>{drag ?? grant.balance}%</output>
      </div>
    </div>
  )
}

// Only retain a short, local notice for a departed device. A withdrawal
// while still online is not a disconnect and must never produce a notice.
function OfflineNotice() {
  const { room, self } = useRoom()
  const last = useRef(new Map<string, string>())
  const [gone, setGone] = useState<{ id: string; name: string; until: number }[]>([])
  useEffect(() => {
    const online = new Set(room.members.map((m) => m.id))
    const left = [...last.current].filter(([id]) => !online.has(id))
    last.current = new Map(
      room.members.filter((m) => m.volume?.hostId === self.id).map((m) => [m.id, m.name]),
    )
    const until = Date.now() + 12000
    setGone((rows) => {
      if (!left.length && !rows.some((row) => online.has(row.id))) return rows
      return [
        ...rows.filter((row) => !online.has(row.id)),
        ...left.map(([id, name]) => ({ id, name, until })),
      ].slice(-8)
    })
  }, [room.members, self.id])
  useEffect(() => {
    if (!gone[0]) return
    const timer = setTimeout(
      () => setGone((rows) => rows.filter((row) => row.until > Date.now())),
      Math.max(0, gone[0].until - Date.now()) + 10,
    )
    return () => clearTimeout(timer)
  }, [gone])
  return (
    <>
      {gone.map((row) => (
        <div key={row.id} className="mix-caption mix-offline" role="status">
          <strong>{row.name}</strong>
          <small>已离线 · 授权已失效</small>
        </div>
      ))}
    </>
  )
}

export function RoomVolumePanel({ showLocal = true }: { showLocal?: boolean }) {
  const { self, room, client } = useRoom()
  const mix = client.mix!
  useSyncExternalStore(mix.subscribe, mix.snapshot)
  const hosts = room.members.filter((m) => m.host)
  const connected = room.members.filter((m) => m.volume?.hostId === self.id)
  const leader = hosts.find((m) => m.id === mix.allowed)
  const targets = connected.map((m) => ({ id: m.id, grant: m.volume!.grant }))
  const level = connected[0]?.volume?.group ?? 100
  const grant = self.volume?.grant && self.volume.hostId === mix.allowed ? self.volume : undefined
  return (
    <section className="card detail-card room-mix">
      <div className="section-head">
        <h2>
          <SlidersHorizontal size={18} /> {self.host ? '音量总控' : '音量与授权'}
        </h2>
        <small>{self.host ? connected.length + ' 台已授权' : grant ? '本次连接有效' : '本机优先'}</small>
      </div>
      {showLocal && <LocalLevel />}
      {mix.retained < 100 && (
        <div className="mix-retained">
          <span>上次组内{mix.retained ? '限幅 ' + mix.retained + '%' : '静音'}已保留</span>
          {mix.allowed ? (
            <small>撤权后可恢复</small>
          ) : (
            <button className="text-button" onClick={mix.restore}>
              恢复本机设置
            </button>
          )}
        </div>
      )}
      {self.host ? (
        <>
          {connected.length ? (
            <>
              <Master group={level} targets={targets} />
              {connected.map((member) => (
                <Balance key={member.volume!.grant} member={member} />
              ))}
              <p>已应用表示设备已确认设置。实际出声还取决于收听状态、系统音量和本机上限。</p>
            </>
          ) : (
            <p>在手机或电视上点「允许房主调音」，即可在这里调节组音量、单机平衡和静音。</p>
          )}
          <OfflineNotice key={self.id} />
        </>
      ) : (
        <>
          {mix.allowed ? (
            <>
              <div className="mix-granted">
                <span>
                  <Check size={16} />
                  {leader?.name ?? '房主'} ·{' '}
                  {grant ? (grant.muted ? '组内静音' : '邻享输出 ' + mix.effective + '%') : '等待确认'}
                </span>
                <button className="text-button danger" onClick={mix.revoke}>
                  撤销调音
                </button>
              </div>
              <p>本机静音优先。撤销或断开后保留当前较低音量。</p>
            </>
          ) : (
            <>
              {hosts.length ? (
                hosts.map((h) => (
                  <button
                    key={h.id}
                    className="btn neutral"
                    disabled={!mix.available}
                    onClick={() => mix.allow(h.id)}
                  >
                    允许房主调音{hosts.length > 1 ? ' · ' + h.name : ''}
                  </button>
                ))
              ) : (
                <p>房主上线后可授权调音。</p>
              )}
              <p>
                {mix.available
                  ? '只允许房主调低或恢复邻享音量，不能改系统音量或解除本机静音。断开即撤权。'
                  : '请启用原生音频输出后再授权。'}
              </p>
            </>
          )}
        </>
      )}
    </section>
  )
}
