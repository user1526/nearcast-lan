import { useState } from 'react'
import {
  Bluetooth,
  ChevronDown,
  ChevronRight,
  Headphones,
  ListChecks,
  Radio,
  Smartphone,
} from 'lucide-react'
import { useRoom } from './context.ts'
import { tvWebView } from '../helpers.ts'
import './bluetooth-guide.css'

const goals = [
  ['pair', '设备互联', Smartphone],
  ['sound', '耳机音箱', Headphones],
  ['ble', '低功耗外设', Bluetooth],
  ['sync', '两端同播', Radio],
] as const
type Goal = (typeof goals)[number][0]

const systems = {
  tv: {
    name: '安卓电视',
    open: '在邻享电视菜单中选「系统蓝牙」，或用遥控器打开电视的蓝牙设置，搜索音箱。',
    output: '在电视声音设置中选中音箱，再到「电视音频输出」核对实际出声设备。',
  },
  android: {
    name: 'Android',
    open: '下拉快捷设置，长按「蓝牙」，打开蓝牙并点「与新设备配对」。',
    output: '在媒体播放器的输出选择器中选配件，检查配件设置中的「媒体音频」。',
  },
  iphone: {
    name: 'iPhone',
    open: '进入「设置 › 蓝牙」，打开蓝牙并停留在设备列表。',
    output: '播放一段音频，在控制中心点播放目标图标，选中配件。',
  },
  ipad: {
    name: 'iPad',
    open: '进入「设置 › 蓝牙」，打开蓝牙并停留在设备列表。',
    output: '播放一段音频，在控制中心的播放控件中选中配件。',
  },
  mac: {
    name: 'Mac',
    open: '打开「苹果菜单 › 系统设置 › 蓝牙」，打开蓝牙并查看附近设备。',
    output: '在「系统设置 › 声音 › 输出」中选中配件。',
  },
  windows: {
    name: 'Windows',
    open: '打开「设置 › 蓝牙和设备」，打开蓝牙，选「添加设备 › 蓝牙」。',
    output: '在「设置 › 系统 › 声音 › 输出」中选中配件。',
  },
  linux: {
    name: 'Linux',
    open: '在桌面设置中打开「蓝牙」，按当前桌面环境的提示查找设备。',
    output: '打开系统声音设置，在可用的输出设备中选择配件。',
  },
  other: {
    name: '其他系统',
    open: '在系统设置中查找「蓝牙」，按设备说明打开蓝牙及设备列表。',
    output: '用系统声音菜单选择配件，或按设备说明切换输出。',
  },
}
type System = keyof typeof systems
type Step = [title: string, detail: string]
interface Guide {
  title: string
  intro: string
  steps: Step[]
  help: Step
}

// A local, editable initial suggestion. Room members do not report their operating system.
function localSystem(): System {
  const ua = navigator.userAgent
  if (tvWebView()) return 'tv'
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'ipad'
  if (/iPhone/.test(ua)) return 'iphone'
  if (/Android/.test(ua)) return 'android'
  if (/Windows/.test(ua)) return 'windows'
  if (/Macintosh/.test(ua)) return 'mac'
  if (/Linux/.test(ua)) return 'linux'
  return 'other'
}

function soundGuide(system: System): Guide {
  const local = systems[system]
  const tv = system === 'tv'
  return {
    title: local.name + ' 连接耳机或音箱',
    intro: tv
      ? '部分小米电视或盒子同时只让一台蓝牙音频设备出声。请以本机实际输出为准，多台音箱也可以分别连接不同设备。'
      : '在系统里完成配对和声音输出设置，无需启动网页的 BLE 连接。',
    steps: [
      ['让配件进入配对模式', '检查电量，按说明书操作配对键。若已连接旧设备，先在旧设备上断开。'],
      ['打开本机蓝牙', local.open],
      ['选中配件名称', '核对名称，再按系统提示配对或连接。需要 PIN 时查配件说明书。'],
      ['确认声音来自配件', local.output + ' 先用较低音量试听。'],
    ],
    help: tv
      ? [
          '第二台音箱没有声音',
          '先用较低音量逐台试听。若电视只提供一路输出，让另一台手机或电脑连接第二台音箱，加入同一房间并收听同一音源，再到「音频同播 › 音箱组」分配声道。',
        ]
      : [
          '配对了却没有声音',
          '先检查系统输出与静音，再检查播放应用的音量。若邻享曾单独指定输出，进入「音频同播」恢复默认或重新选择输出。',
        ],
  }
}

function bleGuide(available: boolean): Guide {
  return {
    title: '连接本机 BLE 外设',
    intro: '网页只访问经你授权的低功耗蓝牙服务。连接外设不会切换音频输出。',
    steps: [
      ['确认外设支持 BLE GATT', '按厂商说明让设备可连接。若其他应用占用连接，先断开。'],
      [
        '检查本机浏览器',
        available
          ? '当前浏览器提供 Web Bluetooth 接口，请在系统中开启蓝牙，并允许浏览器使用蓝牙。'
          : '此页面无法发起 BLE 连接。请换用支持 Web Bluetooth 的浏览器，并从本机地址或受信任的 HTTPS 打开。',
      ],
      ['手动授权', '在可用的浏览器中，点「本机蓝牙 · BLE」里的「选择蓝牙设备」，核对设备名称再授权。'],
      ['查看外设状态', '以本机 BLE 面板的实际连接状态为准。外设未提供标准电量服务时，电量可能不可读。'],
    ],
    help: [
      '没有设备选择弹窗',
      '连接必须由你点击按钮发起。检查网址与系统权限。若当前系统或浏览器未提供接口，可使用设备厂商的应用。',
    ],
  }
}

function peerGuide(local: System, remote: System | '', join: string): Guide {
  if (!remote)
    return {
      title: '先确认两端的用途',
      intro: '选好另一端系统，即可查看这组设备适用的连接方法。',
      steps: [
        ['核对本机系统', '当前按 ' + systems[local].name + ' 显示，请按实际系统调整。'],
        ['指定另一端', '选择已加入房间的手机、平板、电视或电脑，或保留「手动指定」。'],
        ['确认另一端系统', '请选择实际系统。设备名称相同也不代表支持相同的蓝牙服务。'],
        ['确认需要的功能', '传文件可直接使用共享空间。要让两边都出声，请选「两端同播」。'],
      ],
      help: ['另一端不在列表里', '列表只显示房间成员，不会扫描附近蓝牙设备。' + join],
    }
  const apple = (os: string) => os === 'mac' || os === 'iphone' || os === 'ipad'
  const has = (os: System) => local === os || remote === os
  const phoneLink = has('windows') && has('iphone')
  if (phoneLink)
    return {
      title: '用「手机连接」配对',
      intro: '适用于支持低功耗蓝牙的 Windows 电脑与兼容的 iPhone，可按需使用通话、消息和通知。',
      steps: [
        ['打开两端蓝牙', '让电脑和 iPhone 靠近，保持 iPhone 解锁。'],
        ['在 Windows 上发起', '从「开始」打开「手机连接」，选择 iPhone，等待电脑显示二维码。'],
        ['用 iPhone 扫码', '用系统相机扫描「手机连接」专用二维码，核对两端的配对提示后确认。'],
        [
          '检查连接与授权',
          '回到「手机连接」查看状态。只为需要的功能授权，邻享不需要读取联系人、消息或通知。',
        ],
      ],
      help: [
        '无法选择 iPhone',
        '检查电脑是否支持 BLE，确认两端蓝牙都已打开。若系统不兼容，可用邻享的共享空间互传文件。',
      ],
    }
  if (apple(local) && apple(remote))
    return {
      title: '用隔空投送互传文件',
      intro: '两台 Apple 设备传文件时，不需要先在蓝牙设备列表里手动配对。',
      steps: [
        ['开启无线连接', '两端都打开蓝牙和 Wi-Fi，靠近并关闭个人热点。'],
        [
          '在接收端允许接收',
          '在控制中心打开「隔空投送」，设置合适的接收范围。Mac 也可在访达中打开隔空投送。',
        ],
        ['在发送端选择对方', '打开要分享的内容，点「共享 › 隔空投送」，核对接收方名称。'],
        ['确认接收', '按系统提示接收并核对文件。若需要隔空投送代码，请使用接收方生成的代码。'],
      ],
      help: [
        '看不到接收方',
        '检查接收范围与联系人设置。若只想在本地网络内传输，可让两台设备加入邻享房间。',
      ],
    }
  if (has('iphone') || has('ipad'))
    return {
      title: '通过局域网互传',
      intro: '这组设备不能假定支持通用蓝牙文件传输。使用共享空间即可互传，无需系统蓝牙配对。',
      steps: [
        ['使用同一可信局域网', '确认两台设备可以互访，避免使用开启访客隔离的网络。'],
        ['在另一端加入邻享', join],
        ['发送文件或文字', '任一端打开「共享空间」发送内容。房间内所有成员都能看到，请先核对成员。'],
        ['在另一端确认', '在「共享记录」中找到内容并按需下载。'],
      ],
      help: [
        '另一端打不开地址',
        '请使用主机的局域网地址，不要在另一台设备上输入 localhost。若有访问限制，请联系主机检查局域网模式和防火墙。',
      ],
    }
  const first = systems[local]
  const second = systems[remote]
  const transfer = has('windows')
    ? '若双方支持蓝牙文件传输，在 Windows 的「蓝牙和设备 › 设备」中找「通过蓝牙发送或接收文件」。接收端先进入接收状态。'
    : local === 'android' && remote === 'android'
      ? '传文件也可使用「快速分享」。双方打开蓝牙，发送端在分享菜单里选择快速分享，再由接收端确认。'
      : '在两端检查可用服务。若没有共同的传输功能，可在邻享的「共享空间」互传文件。'
  return {
    title: first.name + ' 与 ' + second.name + ' 配对',
    intro: '仅在两端都支持所需蓝牙服务时配对。设备互联不会自动让另一台手机或电脑变成扬声器。',
    steps: [
      ['本机 · ' + first.name, first.open],
      ['另一端 · ' + second.name, second.open + ' 按系统提示允许被发现。'],
      [
        '从一端发起配对',
        '只在一端选择另一台设备。若两端显示数字，核对一致再接受。没有共同服务时无需反复尝试。',
      ],
      ['检查可用功能', transfer],
    ],
    help: [
      '两台设备互相找不到',
      '让两端靠近，保持蓝牙设置打开，检查可见性和设备支持的功能。要一起播放声音，请选择「两端同播」。',
    ],
  }
}

function syncGuide(local: System, remote: System | '', join: string): Guide {
  const other = remote ? systems[remote] : null
  return {
    title: '让两台设备一起播放',
    intro: '邻享通过局域网同步播放进度。每台设备各自选择扬声器或蓝牙配件，两台设备之间无需蓝牙配对。',
    steps: [
      ['加入同一个房间', join],
      [
        '本机 · ' + systems[local].name,
        '使用内置扬声器，或在系统中配对耳机、音箱。' + systems[local].output,
      ],
      [
        '另一端' + (other ? ' · ' + other.name : ''),
        other
          ? '使用内置扬声器或另一件独立配件。' + other.output
          : '在另一台设备上选择本机扬声器，或连接它自己的蓝牙配件。',
      ],
      [
        '两端分别加入同播',
        '两边都打开「音频同播」并点「加入同播」。一端添加音频，等两台都就绪后点「同步播放」。',
      ],
    ],
    help: [
      '两边出声有先后',
      '在有偏差的一端打开「音频同播 › 本机播放」。声音偏晚就调低延迟微调，偏早就调高。',
    ],
  }
}

function Checklist({ guide, goal }: { guide: Guide; goal: Goal }) {
  const { go } = useRoom()
  const [checked, setChecked] = useState<number[]>([])
  const complete = checked.length === guide.steps.length
  const audio = goal === 'sync' || goal === 'sound'
  function open() {
    if (goal === 'ble') {
      const panel = document.getElementById('local-ble')
      panel?.focus({ preventScroll: true })
      panel?.scrollIntoView({ block: 'center' })
    } else go(audio ? 'audio' : 'overview')
  }
  return (
    <div className="pair-plan">
      <h3>{guide.title}</h3>
      <p>{guide.intro}</p>
      <div className="pair-meter row">
        <span role="status">
          已核对 {checked.length} / {guide.steps.length}
        </span>
        <progress aria-label="手动核对进度" value={checked.length} max={guide.steps.length} />
        <button
          type="button"
          className="text-button"
          disabled={!checked.length}
          onClick={() => setChecked([])}
        >
          重新核对
        </button>
      </div>
      <ol className="pair-steps">
        {guide.steps.map(([title, detail], index) => (
          <li key={title}>
            <label>
              <input
                type="checkbox"
                checked={checked.includes(index)}
                onChange={() =>
                  setChecked((prev) =>
                    prev.includes(index) ? prev.filter((item) => item !== index) : [...prev, index],
                  )
                }
              />
              <span>
                <strong>
                  {index + 1}. {title}
                </strong>
                <span>{detail}</span>
              </span>
            </label>
          </li>
        ))}
      </ol>
      <p className="pair-caveat" aria-live="polite">
        {complete
          ? '清单已核对完。连接结果请在实际设备上确认。'
          : '完成一步勾选一项。勾选只记录本页进度。'}
      </p>
      <details className="pair-help">
        <summary>
          {guide.help[0]}
          <ChevronDown size={16} aria-hidden="true" />
        </summary>
        <p>{guide.help[1]}</p>
      </details>
      <button type="button" className="text-button pair-destination" onClick={open}>
        {goal === 'ble' ? '查看本机 BLE 面板' : audio ? '前往音频同播' : '打开共享空间'}
        <ChevronRight size={15} aria-hidden="true" />
      </button>
    </div>
  )
}

function systemOptions() {
  return Object.entries(systems).map(([key, os]) => (
    <option key={key} value={key}>
      {os.name}
    </option>
  ))
}

export function BluetoothGuide({ supported }: { supported: boolean }) {
  const { room, self, info } = useRoom()
  const [goal, selectGoal] = useState<Goal>(() => (tvWebView() ? 'sound' : 'pair'))
  const [local, setLocal] = useState<System>(localSystem)
  const [remote, setRemote] = useState<System | ''>('')
  const [target, setTarget] = useState('')
  const others = room.members.filter((member) => member.id !== self.id)
  const peer = others.find((member) => member.id === target)
  const two = goal === 'pair' || goal === 'sync'
  const kinds = { desktop: '电脑', phone: '手机', tablet: '平板' }
  const join = peer
    ? '两端已在这个房间中。请在另一端确认房间成员与预期一致。'
    : !info.lan
      ? '当前房间仅限本机。请主机先保存临时内容，再以局域网模式启动，使用「邀请设备」让对方加入。'
      : room.locked
        ? '当前房间已锁定。请主机先解锁，再通过「邀请设备」让对方加入。'
        : '让两端连接同一个可信局域网。由主机打开「邀请设备」，另一端扫码或输入地址，再填写房间配对码。'
  const guide =
    goal === 'sound'
      ? soundGuide(local)
      : goal === 'ble'
        ? bleGuide(supported)
        : goal === 'sync'
          ? syncGuide(local, remote, join)
          : peerGuide(local, remote, join)
  return (
    <section className="card pair-guide" aria-label="蓝牙配对引导">
      <div className="section-head">
        <h2>
          <ListChecks size={19} aria-hidden="true" />
          配对引导
        </h2>
        <span className="pair-local">本机操作</span>
      </div>
      <div role="group" aria-label="选择连接用途" className="pair-goals">
        {goals.map(([value, label, Icon]) => (
          <button
            key={value}
            type="button"
            aria-pressed={goal === value}
            onClick={() => selectGoal(value)}
          >
            <Icon size={19} aria-hidden="true" />
            {label}
          </button>
        ))}
      </div>
      {goal !== 'ble' && (
        <div className="pair-select">
          <label>
            <span>本机系统</span>
            <select
              aria-label="本机系统"
              value={local}
              onChange={(event) => setLocal(event.currentTarget.value as System)}
            >
              {systemOptions()}
            </select>
          </label>
          {two && (
            <>
              <label>
                <span>另一端设备</span>
                <select
                  aria-label="另一端设备"
                  value={target}
                  onChange={(event) => {
                    setTarget(event.currentTarget.value)
                    setRemote('')
                  }}
                >
                  <option value="">手动指定</option>
                  {target && !peer && (
                    <option value={target} disabled>
                      设备已离开
                    </option>
                  )}
                  {others.map((member) => (
                    <option key={member.id} value={member.id}>
                      {member.name} · {kinds[member.kind]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>另一端系统</span>
                <select
                  aria-label="另一端系统"
                  value={remote}
                  onChange={(event) => setRemote(event.currentTarget.value as System | '')}
                >
                  <option value="">请选择系统</option>
                  {systemOptions()}
                </select>
              </label>
            </>
          )}
        </div>
      )}
      {two && target && (
        <p className="pair-peer" role="status">
          {peer
            ? '房间内的' +
              kinds[peer.kind] +
              '「' +
              peer.name +
              '」。请手动核对系统，房间名称可能与蓝牙名称不同。'
            : '所选设备已离开房间，可重新选择或继续参考手动步骤。'}
        </p>
      )}
      <Checklist
        key={two ? [goal, local, remote, target, join].join('/') : [goal, local, supported].join('/')}
        guide={guide}
        goal={goal}
      />
    </section>
  )
}
