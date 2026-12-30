import { spawn, execFile } from 'node:child_process'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { browserGuest, probeCertificate } from './guest.mjs'

const run = promisify(execFile)
const browsers = ['', 'com.google.Chrome', 'com.microsoft.edgemac', 'com.apple.Safari']
async function openPage(index, url) {
  if (!/^http:\/\/127\.0\.0\.1:\d{4,5}(?:\/prepare#[a-f0-9]{64})?$/.test(url)) throw Error('page')
  const bundle = browsers[index]
  await run('/usr/bin/open', bundle ? ['-b', bundle, url] : [url], { timeout: 12000 })
}

function launchHost(host, data, lan, firstPort, stopped) {
  let child, timer, cancelled, done, resolveClose
  const finished = new Promise((resolve) => {
    resolveClose = resolve
  })
  const page = new Promise((resolve, reject) => {
    function attempt(port) {
      const args = [host, '--parent-pid=' + process.pid, '--port=' + port]
      if (lan) args.push('--lan', '--local-https')
      child = spawn(process.execPath, args, {
        cwd: data,
        env: { ...process.env, NEARCAST_DATA_DIR: data },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let occupied = false
      const output = createInterface({ input: child.stdout })
      const errors = createInterface({ input: child.stderr })
      output.on('line', (line) => {
        const found = /主机控制台\s+(http:\/\/127\.0\.0\.1:(\d{4,5}))\/?\s*$/.exec(line)
        if (!cancelled && found && Number(found[2]) <= 65535) {
          clearTimeout(timer)
          done = true
          resolve(found[1])
        }
      })
      errors.on('line', (line) => {
        if (line.includes('端口已占用')) occupied = true
      })
      child.once('error', () => reject(Error('spawn')))
      child.once('close', () => {
        if (!cancelled && !done && occupied && port < firstPort + 9) return attempt(port + 1)
        clearTimeout(timer)
        resolveClose()
        if (!done) reject(Error(occupied ? 'ports' : 'host'))
        else if (!cancelled) stopped()
      })
    }
    timer = setTimeout(() => reject(Error('timeout')), 75000)
    attempt(firstPort)
  })
  function close() {
    if (cancelled) return finished
    cancelled = true
    clearTimeout(timer)
    if (child?.exitCode == null && child?.signalCode == null) {
      child.kill('SIGTERM')
      const force = setTimeout(() => child.kill('SIGKILL'), 1400)
      force.unref()
      finished.finally(() => clearTimeout(force))
    }
    return finished
  }
  return { page, close }
}

// Only the native process owns this command channel. Browser pages never
// receive a URL that can create, approve, stop or reconfigure a host.
export function manage({
  root,
  data,
  firstPort = 4777,
  report,
  store,
  open = openPage,
  probe = probeCertificate,
  guest = browserGuest,
}) {
  let active,
    quitting = false
  function send(text) {
    if (!quitting) report(text)
  }
  async function stop(problem) {
    const current = active
    if (!current || current.closing) return current?.closing
    current.abort.abort()
    current.closing = Promise.resolve(current.close?.())
    await current.closing
    active = undefined
    send('idle')
    if (problem) send('fail ' + problem)
  }
  async function show(current, index) {
    if (active !== current || current.closing || !current.page) return
    try {
      await open(index, current.page())
      if (active !== current || current.closing) return
      send(current.warning ? 'fail ' + current.warning : 'info ' + current.description)
    } catch {
      if (active === current && !current.closing)
        send('fail 无法打开指定浏览器。请选择已安装的浏览器，再点「重新打开房间」。')
    }
  }
  async function command(line) {
    if (quitting) return
    if (line === 'stop') return stop()
    const reopen = /^open ([0-3])$/.exec(line)
    if (reopen && active) return show(active, Number(reopen[1]))
    const start = /^start ([0-2]) ([0-3]) (.{0,160})$/.exec(line)
    const approve = line === 'accept' && active?.pending && !active.closing
    if (!approve && (!start || active)) return
    const current = (active ??= {
      mode: Number(start[1]),
      browser: Number(start[2]),
      abort: new AbortController(),
    })
    const live = () => active === current && !current.abort.signal.aborted
    try {
      if (current.mode === 2) {
        if (!approve) {
          const leaf = await probe(start[3], current.abort.signal)
          if (!live()) return
          current.pending = leaf
          send('pin ' + leaf.origin + '   •   SHA-256   ' + leaf.fingerprint)
          return
        }
        const leaf = current.pending
        current.pending = undefined
        send('info 正在核对已确认的证书并连接房间…')
        const remote = await guest(
          leaf,
          join(root, 'dist'),
          () => {
            if (live()) void stop('证书已变化或失效，连接已关闭。请与房主重新核对。')
          },
          false,
          {
            store,
            warn(removing) {
              if (!live()) return
              current.warning = removing
                ? '无法清除钥匙串记录。请在「钥匙串访问」中移除该配对，并请房主确认已撤销。'
                : '无法使用钥匙串。可继续配对，本次连接无法保存新授权。'
              if (current.page) send('fail ' + current.warning)
            },
          },
        )
        if (!live()) return remote.close()
        current.close = remote.close
        current.page = remote.page
        current.description = '已连接 ' + leaf.origin + '。要撤销配对，请在房间内选择「取消记住」。'
      } else {
        const lan = current.mode === 0
        const service = launchHost(join(root, 'app', 'host.mjs'), data, lan, firstPort, () => {
          if (live()) void stop('房间服务已意外停止，请重新创建。')
        })
        current.close = service.close
        const address = await service.page
        if (!live()) return
        current.page = () => address
        current.description = lan
          ? '局域网房间正在运行。请在房间内打开「邀请设备」以查看加入地址与配对码。'
          : '仅本机可访问。结束房间会清空未保存的临时内容。'
      }
      send('ready')
      await show(current, current.browser)
    } catch (error) {
      if (!live()) return
      await stop(
        error.message === 'address'
          ? '仅支持局域网 HTTPS 地址，例如 https://192.168.1.2:4777。'
          : current.mode === 2
            ? '无法核实房间。请检查地址、本地网络权限、系统时间及房主的服务证书。'
            : error.message === 'ports'
              ? '邻享端口已被占用，请关闭其他运行中的房间服务。'
              : '无法创建房间。请检查本地网络权限和磁盘空间，也可以选择仅在本机使用。',
      )
    }
  }
  return {
    command,
    quit() {
      quitting = true
      return stop()
    },
  }
}
