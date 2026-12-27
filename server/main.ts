import { fileURLToPath } from 'node:url'
import { localIdentity } from './local-tls.ts'
import { spawn } from 'node:child_process'
import { MacBonjour } from './discovery.ts'
import { readFile } from 'node:fs/promises'
import { createNearcast } from './app.ts'

const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log(
    'node server/main.ts [--lan] [--local-https] [--port=4777] [--bonjour] [--open]\n可配置 NEARCAST_PORT / NEARCAST_TLS_KEY / NEARCAST_TLS_CERT',
  )
  process.exit(0)
}
async function start() {
  if (
    args.some(
      (arg) =>
        !['--lan', '--bonjour', '--open', '--local-https'].includes(arg) && !/^--port=\d+$/.test(arg),
    )
  )
    throw new Error('参数错误，请使用 --help 查看用法')
  const port = Number(
    args.find((arg) => arg.startsWith('--port='))?.slice(7) ?? process.env.NEARCAST_PORT ?? 4777,
  )
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('端口必须为 1 到 65535 的整数')
  const key = process.env.NEARCAST_TLS_KEY
  const cert = process.env.NEARCAST_TLS_CERT
  if (!!key !== !!cert) throw new Error('启用 HTTPS 时须同时提供 NEARCAST_TLS_KEY 与 NEARCAST_TLS_CERT')
  const bonjour = args.includes('--bonjour')
  if (bonjour && (!args.includes('--lan') || process.platform !== 'darwin'))
    throw new Error('内置 Bonjour 发布仅适用于 macOS 的 --lan 模式')
  const secure = args.includes('--local-https')
  if (secure && !args.includes('--lan')) throw new Error('请同时指定 --lan')
  const identity =
    secure && !key
      ? await localIdentity(fileURLToPath(new URL('../.local/https/', import.meta.url)))
      : undefined
  const app = await createNearcast({
    discovery: bonjour ? new MacBonjour() : undefined,
    host: args.includes('--lan') ? '0.0.0.0' : '127.0.0.1',
    port,
    tls:
      key && cert
        ? { key: await readFile(key), cert: await readFile(cert) }
        : identity && { key: identity.key, cert: identity.cert },
    enrollment: identity && { root: identity.root, fingerprint: identity.fingerprint },
  })
  console.log('\n  邻享 Nearcast  ·  主机控制台  ' + app.url)
  if (args.includes('--lan')) {
    if (!app.addresses.length)
      console.log(
        identity
          ? '  暂无证书覆盖的局域网地址。请先保存内容，连上 Wi-Fi 或网线后重启，再核对证书指纹。'
          : key
            ? '  暂无证书覆盖的局域网地址。请检查网络和证书中的 IP 地址。'
            : '  未找到局域网 IPv4 地址，请确认当前网络后刷新控制台。',
      )
    for (const address of app.addresses) console.log('  同网设备加入  ' + address)
    console.log('  请从主机控制台查看配对码。' + (!identity && !key ? ' 仅用于可信局域网。' : ''))
    if (identity)
      console.log(
        '  首次加入时点击「邀请设备」→「手机首次配置 HTTPS」，核对证书 SHA-256 指纹后再信任。\n  ' +
          identity.fingerprint,
      )
  } else console.log('  当前仅限本机。允许其他设备加入请改用 npm run lan。')
  console.log('  按 Ctrl+C 关闭并清空临时内容。\n')
  if (bonjour) console.log('  已请求在本地网络广播 _nearcast._tcp 服务。')
  if (args.includes('--open') && process.env.NEARCAST_NO_OPEN !== '1') {
    const [program, ...params] =
      process.platform === 'darwin'
        ? (['/usr/bin/open', app.url] as const)
        : process.platform === 'win32'
          ? (['rundll32.exe', 'url.dll,FileProtocolHandler', app.url] as const)
          : (['xdg-open', app.url] as const)
    const child = spawn(program, params, { stdio: 'ignore' })
    child.once('error', () => console.warn('请手动在浏览器打开主机控制台。'))
    child.unref()
  }
  const exit = () => void app.close()
  process.once('SIGINT', exit)
  process.once('SIGTERM', exit)
}
start().catch((err) => {
  console.error(
    err.code === 'EADDRINUSE' ? '端口已占用，请更换 NEARCAST_PORT 或停止已有进程。' : err.message,
  )
  process.exitCode = 1
})
