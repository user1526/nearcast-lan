import { useEffect, useState, useSyncExternalStore } from 'react'
import { nativeInfo, observeNative, postNative } from '../native.ts'
import { observeVisibility, roomHidden } from '../visibility.ts'
import { nativeEdition } from '../../shared/edition.ts'
import { ArrowUpRight, Copy, Download, Smartphone } from 'lucide-react'
import { LIMITS } from '../../shared/protocol.ts'
import { PrivateSlide } from './private-slide.tsx'
import { useRoom } from './context.ts'
import { Tool } from './parts.tsx'

export function phoneOS(): 'ios' | 'android' | null {
  const agent = navigator.userAgent
  if (/iPad|iPhone|iPod/i.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1))
    return 'ios'
  if (/Android/i.test(agent)) return 'android'
  return null
}

/** Keep a visible player awake where supported. A lock cannot wake or unlock a sleeping phone. */
export function useViewingLock(watching: boolean) {
  useEffect(() => {
    if (!watching || !navigator.wakeLock) return
    let disposed = false
    let generation = 0
    let lock: WakeLockSentinel | undefined
    const refresh = async () => {
      const turn = ++generation
      if (roomHidden()) {
        void lock?.release().catch(() => {})
        lock = undefined
        return
      }
      if (lock && !lock.released) return
      try {
        const next = await navigator.wakeLock.request('screen')
        if (disposed || turn !== generation || roomHidden()) void next.release().catch(() => {})
        else lock = next
      } catch {
        /* Power saving, HTTP and permission restrictions can make this unavailable. */
      }
    }
    void refresh()
    const unwatch = observeVisibility(refresh)
    return () => {
      disposed = true
      unwatch()
      void lock?.release().catch(() => {})
    }
  }, [watching])
}

export function MobileShare({ mode }: { mode: 'screen' | 'audio' }) {
  const { client, info, selectedAddress, room } = useRoom()
  const os = phoneOS()
  const platform = useSyncExternalStore(observeNative, nativeInfo)?.platform
  const embedded = platform === 'android' || platform === 'tv'
  const tv = platform === 'tv'
  const [hint, show] = useState(false)
  if (!os) return null
  const ios = os === 'ios'
  const label = ios ? 'iPhone / iPad' : tv ? 'Android 电视' : 'Android'
  const screen = mode === 'screen'
  const url = 'nearcast://join?address=' + encodeURIComponent(selectedAddress) + '&mode=' + mode
  const lan = info.lan && !/^https?:\/\/(?:localhost|127\.)/.test(selectedAddress)
  const full = room.members.length >= LIMITS.members - (room.members.some((m) => m.host) ? 0 : 1)
  return (
    <div className="native-connect">
      <h3>
        <span className="native-icon">
          <Smartphone size={18} />
        </span>
        {label} · {screen ? (tv ? '电视画面' : '手机屏幕') : '应用声音'}
      </h3>
      <p>
        {ios
          ? screen
            ? '系统广播默认共享整个屏幕，请先隐藏私人通知。只展示图片或 PDF 时，可选「仅本应用演示」。'
            : '通过系统广播发送允许采集的应用声音，不采集麦克风。iOS 无法任意挑选其他应用的独立音轨。'
          : screen
            ? '默认分享整个屏幕，请先隐藏私人通知。Android 14 及以上在系统支持时可选单个应用。'
            : '在发送端选择允许录制的应用，最多分开传 3 路。系统要求录音授权，仅采集应用播放的声音。'}
      </p>
      <p>
        {ios
          ? '仅限已安装旧版签名发送端的设备。本版 iOS 可直接用 Safari 入房。'
          : embedded
            ? '采集需要 Android 10 及以上和系统授权面板。'
            : '需安装发送端，支持 Android 10 及以上。'}
        发送端另占一个席位。
        {nativeEdition && embedded && info.nativeSync && info.tls
          ? '已记住房间时配对码可留空，仍需确认系统录制授权。'
          : '配对后在系统面板确认才会开始。'}
      </p>
      {nativeEdition && embedded && !screen && (
        <p>
          先关闭本机回听，避免原声重叠。静音源应用也可能让其他设备没声。第三方应用的画面不能推迟，收听端可选「低延迟」。本地或
          NAS 电影请用「邻享观影」。
        </p>
      )}
      {(lan || embedded) && (room.locked || full) ? (
        <p role="status">
          {room.locked
            ? '房间已锁定，请主机先允许新设备配对。'
            : '房间已满，请先退出一台设备，再打开发送端。'}
        </p>
      ) : embedded ? (
        <button
          className="btn primary wide"
          onClick={() => {
            if (!postNative({ type: 'sender', mode })) client.notify('打开失败，请重新进入房间', true)
          }}
        >
          打开本机发送端 <ArrowUpRight size={16} />
        </button>
      ) : lan ? (
        <>
          <a href={url} className="btn primary wide" onClick={() => show(true)}>
            打开{ios ? ' iOS ' : ' Android '}发送端 <ArrowUpRight size={16} />
          </a>
          {hint && (
            <p role="status">
              没有打开应用？请确认已安装发送端，或把下方地址粘贴到发送端，再输入主机配对码。
            </p>
          )}
          <div className="copy-address">
            <code>{selectedAddress}</code>
            <Tool icon={Copy} label="复制发送端地址" onClick={() => void client.copy(selectedAddress)} />
          </div>
        </>
      ) : (
        <p>请使用主机邀请页中的局域网地址。</p>
      )}
      {!ios && !embedded && info.android && (
        <a href="/nearcast-android.apk" download="Nearcast-Android.apk" className="text-button">
          <Download size={15} />
          下载 Android 发送端
        </a>
      )}
      {screen && <PrivateSlide />}
    </div>
  )
}
