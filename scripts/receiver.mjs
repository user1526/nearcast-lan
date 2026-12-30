// Interactive protocol probe. No raw audio or credentials go to the terminal.
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { connectReceiver } from '../shared/receiver-node.ts'

const args = process.argv.slice(2)
if (args.includes('--help') || !args.length) {
  console.log(
    'npm run receiver -- https://192.168.1.20:4777\n仅在可信局域网使用 HTTP 时追加 --allow-http。请在终端按提示输入配对码。',
  )
} else if (
  !process.stdin.isTTY ||
  !process.stdout.isTTY ||
  args.length > 2 ||
  (args.length === 2 && args[1] !== '--allow-http')
) {
  console.error('请在交互终端启动，参数格式见 npm run receiver -- --help')
  process.exitCode = 1
} else {
  let receiver,
    muted = false,
    reports,
    count = 0,
    samples = 0,
    first = 0,
    latest = 0,
    targetAtMs
  const io = createInterface({
    input: process.stdin,
    terminal: true,
    historySize: 0,
    output: new Writable({
      write(chunk, encoding, callback) {
        if (!muted) process.stdout.write(chunk)
        callback()
      },
    }),
  })
  const stop = new AbortController()
  const abort = () => stop.abort()
  io.on('SIGINT', abort)
  io.on('close', abort)
  process.once('SIGINT', abort)
  try {
    if (args[0].startsWith('http:') && args.includes('--allow-http'))
      console.log('HTTP 不加密。配对码和音频可能被同网设备读取或篡改。')
    process.stdout.write('输入主机 6 位配对码，输入时不显示，然后按回车 ')
    muted = true
    const code = await io.question('', { signal: stop.signal })
    muted = false
    console.log()
    receiver = await connectReceiver({
      address: args[0],
      name: '接口测试端',
      code,
      allowHttp: args.includes('--allow-http'),
    })
    receiver.events.on('close', abort)
    receiver.events.on('notice', (message) => {
      console.error('服务器已拒绝操作', message)
      abort()
    })
    const { sources } = receiver.snapshot()
    console.log(
      '已对时。往返耗时约',
      Math.round(receiver.clock().rttMs),
      'ms。默认不订阅，不申请主机分配。',
    )
    if (!sources.length) console.log('暂无应用声音。请先在另一台设备分享应用声音，再运行此命令。')
    else if (!stop.signal.aborted) {
      sources.forEach(({ label }, index) => console.log(index + 1, label))
      const choice = await io.question('输入要检查的声音源序号，直接回车退出 ', { signal: stop.signal })
      if (choice) {
        const source = sources[Number(choice) - 1]
        if (!source) throw new Error('请选择列表中的序号')
        receiver.events.on('state', (s) => {
          if (!s.sources.some((item) => item.id === source.id)) abort()
        })
        receiver.events.on('frame', (frame) => {
          if (!count) first = frame.playAt
          latest = frame.playAt
          targetAtMs = frame.targetAtMs
          samples += frame.pcm.byteLength / 4
          count++
        })
        receiver.listen(source.id)
        console.log('正在检查实时流。只统计收包，不播放或保存音频。按 Ctrl+C 离开。')
        reports = setInterval(() => {
          if (!count) return console.log('正在等待首包。')
          console.log(
            count,
            '包',
            samples,
            '采样帧',
            Math.round(latest - first),
            'ms 时间跨度',
            '最近一包本机目标时刻',
            Math.round(targetAtMs),
            'Unix ms',
          )
        }, 2000)
        if (!stop.signal.aborted)
          await new Promise((resolve) => stop.signal.addEventListener('abort', resolve, { once: true }))
      }
    }
  } catch (error) {
    if (!stop.signal.aborted) {
      console.error('接入失败', error.code === 'ERR_INVALID_URL' ? '请检查地址' : error.message)
      process.exitCode = 1
    }
  } finally {
    clearInterval(reports)
    io.close()
    process.off('SIGINT', abort)
    await receiver?.close()
  }
}
