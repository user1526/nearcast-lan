// Windows-only fixture for cinema-device.mjs --qa --https --tv-image --pair --packaged.
// Use the runtime payload embedded by native/windows/build.ps1, without opening the desktop UI.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'
import project from '../../../package.json' with { type: 'json' }
import { localIdentity } from '../../../server/local-tls.ts'
import { lanIPs } from '../../../server/transport.ts'

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const { version } = project
const stage = join(root, 'artifacts/native-' + version.split('.').slice(0, 2).join('.'))
const runtime = join(root, 'release/windows-' + version + '/Nearcast/node.exe')

async function input(file) {
  for (let dir = dirname(file); dir !== root; dir = dirname(dir)) {
    assert.ok(dir !== dirname(dir) && (await lstat(dir)).isDirectory(), '拒绝重定向的构建目录')
  }
  assert.ok((await lstat(file)).isFile(), '请使用构建输入的常规文件')
  return readFile(file)
}

async function verifyNode() {
  const node = await input(runtime)
  const tools = join(root, 'artifacts/native-tools/windows-node')
  const directory = existsSync(tools) ? tools : join(root, 'release/Nearcast')
  const pe = node.readUInt32LE(60)
  assert.ok(
    node.toString('ascii', 0, 2) === 'MZ' &&
      node.readUInt32LE(pe) === 0x4550 &&
      node.readUInt16LE(pe + 4) === 0x8664 &&
      node.equals(await input(join(directory, 'node.exe'))),
    '随附的 Node 与 Windows x64 构建输入不一致',
  )
}

async function stageRoom(work) {
  const files = [
    'app/host.mjs',
    'dist/index.html',
    'dist/app.js',
    'dist/app.css',
    'dist/mark.svg',
    'dist/live-processor.js',
    'dist/receiver-processor.js',
  ]
  const apks = ['dist/nearcast-android.apk', 'dist/nearcast-tv.apk']
  const remaining = new Set(
    [...files, ...apks, 'package.json', 'THIRD-PARTY-NOTICES.txt'].map((file) => 'Nearcast/' + file),
  )
  const zip = unzipSync(await input(join(stage, 'Nearcast-native-' + version + '.zip')), {
    filter({ name, originalSize }) {
      assert.ok(remaining.delete(name), '运行包包含未知或重复条目')
      assert.ok(originalSize > 0 && originalSize <= 64 * 1024 * 1024, '运行包条目大小异常')
      return true
    },
  })
  // Before embedding, old APKs may still exist on disk. Only the ZIP decides which set to test.
  if (apks.some((file) => zip['Nearcast/' + file])) files.push(...apks)
  else for (const file of apks) remaining.delete('Nearcast/' + file)
  assert.ok(!remaining.size, '运行包缺少文件')
  assert.equal(JSON.parse(Buffer.from(zip['Nearcast/package.json'])).version, version)
  // Destinations come exclusively from the fixed list, never from archive names.
  for (const file of files) {
    const bytes = zip['Nearcast/' + file]
    assert.ok(bytes.length && (await input(join(stage, file))).equals(bytes), file)
    const destination = join(work, file)
    await mkdir(dirname(destination), { recursive: true })
    await writeFile(destination, bytes, { flag: 'wx' })
  }
  const hash = createHash('sha256').update(zip['Nearcast/app/host.mjs']).digest('hex')
  console.log('PASS · 已逐字节核对运行包', files.length, '个文件，host.mjs SHA-256', hash)
}

// Windows allows a custom dynamic port range. Avoid the regular room and QA control ports.
function testPort(port) {
  return (
    Number.isInteger(port) &&
    port >= 1024 &&
    port <= 65535 &&
    port !== 4777 &&
    port !== 5078 &&
    (port < 5680 || port > 5685)
  )
}

async function freePort() {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise((done) => socket.close(done))
  assert.ok(testPort(port), '需要独立临时端口')
  return port
}

async function ready(child, port, identity) {
  const leaf = new X509Certificate(identity.cert)
  const addresses = lanIPs()
    .filter((ip) => leaf.checkIP(ip))
    .map((ip) => 'https://' + ip + ':' + port)
  assert.ok(addresses.length, '没有临时证书覆盖的局域网地址')
  // --local-https prints a separate HTTP loopback console on a randomly allocated port.
  // Require its complete startup report before issuing any API requests.
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const timer = setTimeout(() => output.close(), 15000)
  let url,
    seen = 0
  try {
    for await (const line of output) {
      const match = /^  邻享 Nearcast  ·  主机控制台  (http:\/\/127\.0\.0\.1:(\d{4,5}))$/.exec(line)
      if (match) {
        const consolePort = Number(match[2])
        assert.ok(!url && testPort(consolePort) && consolePort !== port)
        url = match[1]
      } else if (line.startsWith('  同网设备加入  ')) {
        assert.ok(url && line === '  同网设备加入  ' + addresses[seen++])
      } else if (line === '  按 Ctrl+C 关闭并清空临时内容。') {
        assert.ok(url && seen === addresses.length)
        return { url, addresses }
      }
    }
    throw Error('打包主机未完成受控启动')
  } finally {
    clearTimeout(timer)
    output.close()
    child.stdout.resume()
  }
}

export async function packagedHost() {
  assert.ok(process.platform === 'win32' && process.cwd().toLowerCase() === root.toLowerCase())
  const parent = resolve(tmpdir())
  const work = await mkdtemp(join(parent, 'nearcast-cinema-host-'))
  let child,
    exited,
    closing,
    failed = false,
    interrupted = false
  const running = () => child?.pid && child.exitCode === null && child.signalCode === null
  async function cleanup() {
    try {
      if (running()) child.kill()
      await exited
    } finally {
      assert.ok(dirname(work) === parent && /^nearcast-cinema-host-[a-zA-Z0-9]{6}$/.test(basename(work)))
      await rm(work, { recursive: true, force: true, maxRetries: 6 })
      for (const signal of signals) process.off(signal, interrupt)
    }
  }
  const close = () => (closing ??= cleanup())
  const signals = ['SIGINT', 'SIGTERM', 'SIGBREAK']
  // A closed console also aborts the software room. Leave the driver's finally block
  // in charge of the AVDs and NAS, and let any in-flight identity writes finish.
  const interrupt = () => {
    interrupted = true
    if (running()) child.kill()
  }
  for (const signal of signals) process.on(signal, interrupt)
  let step = '核对运行包与暂存文件'
  try {
    await stageRoom(work)
    assert.ok(!interrupted)
    step = '生成临时 HTTPS 身份'
    const identity = await localIdentity(join(work, '.local/https'))
    step = '核对随附 Node 和 Windows x64 构建输入'
    await verifyNode()
    step = '分配独立临时端口'
    const port = await freePort()
    step = '核对主机启动输出和本机地址'
    assert.ok(!interrupted)
    child = spawn(runtime, ['app/host.mjs', '--local-https', '--lan', '--port=' + port], {
      cwd: work,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        SystemRoot: process.env.SystemRoot,
        TEMP: work,
        TMP: work,
        TMPDIR: work,
        NEARCAST_NO_OPEN: '1',
      },
    })
    exited = new Promise((done) => child.once('close', done))
    child.on('error', () => (failed = true))
    child.stderr.resume()
    const { url, addresses } = await ready(child, port, identity)
    const app = {
      get url() {
        assert.ok(running() && !failed && !interrupted && !closing, '打包主机已退出')
        return url
      },
      addresses,
      close,
    }
    return { app, identity }
  } catch {
    console.error('Windows 打包主机准备失败 · ' + step)
    await close()
    throw Error('打包主机准备失败')
  }
}
