import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import {
  AudioLines,
  Bluetooth,
  Check,
  Copy,
  Download,
  Globe,
  LockKeyhole,
  LockKeyholeOpen,
  LogOut,
  MonitorUp,
  PencilLine,
  Radio,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Wifi,
} from 'lucide-react'
import QRCode from 'qrcode'
import { LIMITS, VERSION, deviceName } from '../../shared/protocol.ts'
import { type Layer, useRoom } from './context.ts'
import { DeviceIcon, Hint, Modal, Tool } from './parts.tsx'
import { PairCode } from './sharing.tsx'

function QR({ address, alt = '访问地址二维码' }: { address: string; alt?: string }) {
  const [source, set] = useState('')
  useEffect(() => {
    let active = true
    set('')
    void QRCode.toDataURL(address, {
      width: 320,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#0b392fff' },
    })
      .then((src) => {
        if (active) set(src)
      })
      .catch(() => {
        if (active) set('error')
      })
    return () => {
      active = false
    }
  }, [address])
  return (
    <div className="qr">
      {source && source !== 'error' ? (
        <img width="154" height="154" alt={alt} src={source} />
      ) : source === 'error' ? (
        '请手动输入地址'
      ) : (
        '正在生成二维码'
      )}
    </div>
  )
}

function InviteHelp({ address }: { address: string }) {
  const { info } = useRoom()
  const certificate = info.certificate
  const download = certificate
    ? 'http://' + new URL(address).hostname + ':' + certificate.port + certificate.path
    : ''
  return (
    <details
      className={'invite-help' + (certificate ? ' certificate-help' : '')}
      onToggle={(event) => {
        if (!event.currentTarget.open)
          event.currentTarget.querySelector('details')?.removeAttribute('open')
      }}
    >
      <summary>{certificate ? '手机首次配置 HTTPS，点此查看步骤' : '手机打不开房间？'}</summary>
      {certificate && (
        <>
          <h4>1　把公开证书传到手机</h4>
          <p>只在自己的电脑和可信网络上操作。下载后，用隔空投送或 USB 把文件传到手机。</p>
          <a className="btn neutral wide cert-file" href={certificate.path} download="Nearcast-LAN.cer">
            <Download size={16} aria-hidden="true" />
            下载本机公开证书
          </a>
          <details className="cert-option">
            <summary>备用方式 · 用手机扫码下载证书</summary>
            <div className="cert-download">
              <small>仅下载公开证书。临时 HTTP 地址可能触发 Safari 提示，无需输入配对码。</small>
              <QR address={download} alt="获取公开证书的二维码" />
            </div>
          </details>
          <h4>2　核对 SHA-256 指纹</h4>
          <p>检查收到的证书与主机终端显示的指纹。来源不明或不匹配时，请勿安装。</p>
          <code className="fingerprint" dir="ltr">
            {certificate.fingerprint}
          </code>
          <h4>3　安装后启用信任</h4>
          <p>
            <strong>iPhone / iPad</strong>　到「设置 → 通用 → VPN 与设备管理」安装描述文件，再到「通用 →
            关于本机 → 证书信任设置」为它开启完全信任。
          </p>
          <p>
            <strong>Android</strong>　在安全设置中选择「安装 CA 证书」。
          </p>
          <p>不用时请移除证书。主机地址变更后，请重新核对指纹。</p>
        </>
      )}
      {!certificate && (
        <>
          <p>
            请连接主机所在 Wi-Fi，用系统相机扫码，或把完整地址粘贴到 Safari 或 Chrome
            地址栏。若应用内浏览器无法打开，请在系统浏览器重试。出现本地网络权限请求时允许访问。
          </p>
          <p>请确认主机仍在运行，选中的是同一网络的地址，并检查访客网络隔离和主机防火墙。</p>
        </>
      )}
      {!info.tls && (
        <p>
          需要加密访问时，主机可使用默认启动器重启房间，或执行 npm run lan:https。重启会清空当前内容。
        </p>
      )}
      {certificate && (
        <button
          className="btn primary wide"
          type="button"
          onClick={(event) => {
            const steps = event.currentTarget.closest('details')
            if (!steps) return
            steps.open = false
            steps.querySelector('summary')?.focus()
            steps.scrollIntoView({ block: 'nearest' })
          }}
        >
          返回房间二维码
        </button>
      )}
    </details>
  )
}

function Invite() {
  const { info, room, client, selectedAddress, setAddress, view } = useRoom()
  const network = info.lan && info.addresses.length > 0
  const address = network ? selectedAddress : location.origin + '/?join=1'
  const noAddress = info.lan && !network
  const renewal = info.certificate
    ? '请保存房间内容，连上手机所在的网络后重启主机服务。若证书指纹变化，请重新核对并配置信任。'
    : '请联系管理者检查证书是否包含当前局域网 IP。'
  useEffect(() => {
    void client.run(() => client.refreshInfo())
  }, [client])
  return (
    <div className="invite">
      {room.locked ? (
        <Hint icon={LockKeyhole}>新设备暂时无法加入。已配对的设备可以继续使用。</Hint>
      ) : null}
      <p>
        {network
          ? info.certificate
            ? '手机连接同一 Wi-Fi。首次使用请先配置信任，以后用系统相机扫房间码，在 Safari 或 Chrome 输入配对码。'
            : '用同一局域网内的设备扫码或访问下方地址，再输入配对码。'
          : info.lan
            ? info.tls
              ? '当前没有证书覆盖的局域网地址。' + renewal
              : '当前未找到可用的局域网 IPv4 地址，请连接 Wi-Fi 或网线后刷新地址。'
            : '当前仅限本机。可在另一个标签页体验配对。'}
      </p>
      {network && info.uncoveredAddress && <p role="status">已隐藏证书未覆盖的网络地址。{renewal}</p>}
      {noAddress && (
        <button
          type="button"
          className="btn neutral wide"
          onClick={() => void client.run(() => client.refreshInfo())}
        >
          <RefreshCw size={16} />
          刷新地址
        </button>
      )}
      {network && info.certificate && <InviteHelp address={address} />}
      {network && <QR address={address} />}
      {info.addresses.length > 1 && (
        <label>
          连接地址
          <select value={selectedAddress} onChange={(e) => setAddress(e.target.value)}>
            {info.addresses.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
        </label>
      )}
      {!noAddress && (
        <div className="copy-address">
          <code>
            <a href={address} target="_blank" rel="noopener noreferrer">
              {address}
            </a>
          </code>
          <Tool label="复制访问地址" icon={Copy} onClick={() => void client.copy(address)} />
        </div>
      )}
      {!noAddress && info.code && (
        <div className="invite-code">
          <PairCode
            key={view.screen.phase === 'sharing' ? 'masked' : 'visible'}
            code={info.code}
            mask={view.screen.phase === 'sharing'}
          />
          <button className="text-button" onClick={() => client.send({ type: 'room.rotate' })}>
            <RotateCw size={14} />
            更换
          </button>
        </div>
      )}
      {network && !info.certificate && <InviteHelp address={address} />}
      {!info.lan && (
        <div className="local-invite">
          <a className="btn neutral" href={address} target="_blank" rel="noopener noreferrer">
            在新标签页配对
          </a>
          <p>
            要让同网设备加入，请先保存内容，在启动服务的终端按 Ctrl+C，再运行 <code>npm run lan</code>
            。重启会清空临时内容。
          </p>
        </div>
      )}
      <div className="row split invitation-control">
        <span>{room.locked ? '暂不接受新设备' : '允许新设备配对'}</span>
        <button
          className="text-button"
          onClick={() => client.send({ type: 'room.lock', locked: !room.locked })}
        >
          {room.locked ? <LockKeyholeOpen size={15} /> : <LockKeyhole size={15} />}
          {room.locked ? '解锁房间' : '锁定房间'}
        </button>
      </div>
      <small>更换配对码不会断开已连接设备。</small>
    </div>
  )
}
function Rename({ close }: { close: () => void }) {
  const { self, client } = useRoom()
  const [name, change] = useState(self.name)
  function submit(event: FormEvent) {
    event.preventDefault()
    if (!deviceName.safeParse(name).success) return
    client.rename(name)
    close()
  }
  return (
    <form onSubmit={submit} className="name-form">
      <label>
        房间内可见的设备名称
        <input
          type="text"
          value={name}
          onChange={(e) => change(e.target.value)}
          autoComplete="off"
          required
          maxLength={LIMITS.nameChars}
        />
      </label>
      {name.trim() && !deviceName.safeParse(name).success && (
        <div className="entry-error">名称不能包含控制字符。</div>
      )}
      <div className="modal-actions">
        <button type="button" className="btn neutral" onClick={close}>
          取消
        </button>
        <button className="btn primary" disabled={!deviceName.safeParse(name).success}>
          保存名称
        </button>
      </div>
    </form>
  )
}
export function DialogLayer({ layer, close }: { layer: Layer; close: () => void }) {
  const { client, view } = useRoom()
  function confirm(title: string, description: string, action: () => void, button: string) {
    return (
      <Modal title={title} close={close} toast={view.toast}>
        <p className="confirm-text">{description}</p>
        <div className="modal-actions">
          <button type="button" className="btn neutral" onClick={close}>
            取消
          </button>
          <button
            type="button"
            className="btn destructive"
            onClick={() => {
              action()
              close()
            }}
          >
            {button}
          </button>
        </div>
      </Modal>
    )
  }
  switch (layer.kind) {
    case 'invite':
      return (
        <Modal title="邀请设备" close={close} toast={view.toast}>
          <Invite />
        </Modal>
      )
    case 'name':
      return (
        <Modal title="修改本机名称" close={close}>
          <Rename close={close} />
        </Modal>
      )
    case 'clear-playlist':
      return confirm(
        '清空播放列表？',
        '所有设备都会停止同播。音频文件将保留在共享记录中，可随时重新加入列表。',
        () => client.send({ type: 'audio.clear', revision: layer.revision }),
        '清空列表',
      )
    case 'clear':
      return confirm(
        '清空共享记录？',
        '房间内的文字和文件会被永久移除，当前音频同播也会停止。',
        () => client.send({ type: 'board.clear' }),
        '确认清空',
      )
    case 'leave':
      return confirm(
        '退出共享空间？',
        '本机将断开媒体和蓝牙连接。已分享的内容按原保留时间清理。',
        () => client.leave(),
        '退出空间',
      )
    case 'kick':
      return confirm(
        '移除设备？',
        '「' + layer.member.name + '」将立即断开。若要阻止再次加入，请先更换配对码。',
        () => client.send({ type: 'room.kick', id: layer.member.id }),
        '移除设备',
      )
    case 'delete':
      return confirm(
        '删除这条记录？',
        '所有设备都将无法再访问这条内容。音频也会移出播放列表，若仍有其他曲目则自动切换。',
        () => client.send({ type: 'board.delete', id: layer.id }),
        '确认删除',
      )
    case 'stop':
      return confirm(
        '结束屏幕共享？',
        '所有观看者将立即断开。',
        () => client.send({ type: 'screen.stop' }),
        '结束共享',
      )
  }
}

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="info-row">
      <span>{label}</span>
      <strong>{children}</strong>
    </div>
  )
}
function Capability({
  icon: Icon,
  label,
  ok,
  detail,
}: {
  icon: typeof Wifi
  label: string
  ok: boolean
  detail: string
}) {
  return (
    <div className="capability">
      <span className="capability-icon">
        <Icon size={18} />
      </span>
      <div>
        <strong>{label}</strong>
        <small>{detail}</small>
      </div>
      <span className={ok ? 'tag live' : 'tag'}>
        {ok ? (
          <>
            <Check size={12} />
            支持
          </>
        ) : (
          '受限'
        )}
      </span>
    </div>
  )
}

export function SettingsPage() {
  const { client, info, room, self, view, selectedAddress, open } = useRoom()
  const clock = view.clock
  return (
    <div className="settings-grid">
      <div className="stack">
        <section className="card settings-card">
          <h2>
            <Wifi size={18} />
            连接信息
          </h2>
          <div className="config-profile">
            <span className="device-avatar">
              <DeviceIcon kind={self.kind} />
            </span>
            <strong>{self.name}</strong>
            <Tool icon={PencilLine} label="编辑名称" onClick={() => open({ kind: 'name' })} />
          </div>
          <InfoRow label="当前身份">{self.host ? '本机管理员' : '已配对设备'}</InfoRow>
          <InfoRow label="访问范围">{info.lan ? '局域网' : '仅本机'}</InfoRow>
          <InfoRow label="房间地址">
            {self.host && info.lan && !info.addresses.length
              ? '暂无可用地址，请查看「邀请设备」'
              : selectedAddress}
          </InfoRow>
          <InfoRow label={info.tls && info.certificate ? '局域网传输协议' : '传输协议'}>
            {info.tls ? 'HTTPS / WSS' : 'HTTP / WS · 仅限可信网络'} · v{VERSION}
          </InfoRow>
          <InfoRow label="最短往返延迟">
            {clock.rttMs === null ? '采样中' : clock.rttMs.toFixed(1) + ' ms'}
          </InfoRow>
          <InfoRow label="主机时钟偏移">
            {clock.samples ? clock.offsetMs.toFixed(1) + ' ms' : '采样中'}
          </InfoRow>
          <div className="config-bottom">
            <button
              className="text-button"
              onClick={() =>
                void client.run(async () => {
                  await client.refreshInfo()
                  client.ping()
                  client.notify('已刷新连接信息')
                })
              }
            >
              <RefreshCw size={15} />
              刷新连接信息
            </button>
            <button className="text-button danger" onClick={() => open({ kind: 'leave' })}>
              <LogOut size={15} />
              退出空间
            </button>
          </div>
        </section>
        {self.host && (
          <section className="card settings-card">
            <h2>
              <ShieldCheck size={18} />
              房间管理
            </h2>
            <InfoRow label="新设备配对">{room.locked ? '已锁定' : '允许加入'}</InfoRow>
            <div className="row wrap">
              <button className="btn neutral" onClick={() => open({ kind: 'invite' })}>
                管理配对码
              </button>
              <button
                className="btn neutral"
                onClick={() => client.send({ type: 'room.lock', locked: !room.locked })}
              >
                {room.locked ? '解锁房间' : '锁定房间'}
              </button>
            </div>
          </section>
        )}
      </div>
      <div className="stack">
        <section className="card settings-card">
          <h2>
            <Radio size={18} />
            本机能力
          </h2>
          <p className="muted">根据浏览器接口检测，具体权限会在使用时询问。</p>
          <Capability
            icon={Globe}
            label="浏览器安全上下文"
            ok={isSecureContext}
            detail={isSecureContext ? '当前为回环地址或安全来源' : '收发文件、同播和中转观看仍可使用'}
          />
          <Capability
            icon={MonitorUp}
            label="发起屏幕共享"
            ok={client.screen.canCapture()}
            detail="仅在手动选择画面后发送"
          />
          <Capability
            icon={MonitorUp}
            label="直接观看画面"
            ok={client.screen.canWatch()}
            detail="WebRTC 需要设备间网络互通"
          />
          <Capability
            icon={AudioLines}
            label="音频同播"
            ok={typeof AudioContext === 'function'}
            detail="需要手动允许本机播放"
          />
          <Capability
            icon={Bluetooth}
            label="低功耗蓝牙"
            ok={client.bluetooth.supported()}
            detail="需要 Web Bluetooth 和系统蓝牙"
          />
        </section>
        <section className="card settings-card">
          <h2>
            <LockKeyhole size={17} />
            隐私与存储
          </h2>
          <p>
            文字和普通文件保存在主机内存，分段音频使用临时磁盘空间。所有已配对设备都能读取，请勿分享敏感内容。
          </p>
          <p>接口令牌仅限本次页面会话。设备名称、音量和延迟设置会保存在本机浏览器。</p>
          {info.certificate && location.protocol === 'http:' && (
            <p>控制台使用本机回环地址。其他设备通过上方的 HTTPS 房间地址加入。</p>
          )}
        </section>
      </div>
    </div>
  )
}
