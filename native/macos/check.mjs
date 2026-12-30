import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { randomBytes, randomUUID } from 'node:crypto'
import https from 'node:https'
import http from 'node:http'
import test from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { chromium } from 'playwright-core'
import { issueWindowsIdentity } from '../../server/windows-tls.ts'
import { localIdentity } from '../../server/local-tls.ts'
import { MacMusic } from '../../server/mac-music.ts'
import { browserGuest, probeCertificate, roomOrigin } from './guest.mjs'
import { manage } from './manager.mjs'
import './room-check.mjs'
import './device-check.mjs'

const root = join(import.meta.dirname, '../../artifacts/native-0.7')
const temp = () => mkdtemp(join(root, 'mac-check-'))
const get = (url, headers = {}) => fetch(url, { headers, signal: AbortSignal.timeout(3000) })

test('accept only private IPv4 HTTPS origins', () => {
  assert.equal(roomOrigin(' https://192.168.1.2:4777/ '), 'https://192.168.1.2:4777')
  for (const invalid of [
    'https://127.0.0.1:4777',
    'https://192.168.0.999',
    'https://u@10.0.0.1',
    'https://10.0.0.1/#invite',
    'http://10.0.0.1:4777',
    'https://example.com',
    'https://172.32.0.1',
    'https://10.1.1.2:22',
    'https://10.1.1.2:65536',
    'https://10.1.1.2:4777?code=111111',
    'https://8.8.8.8',
    'file:///tmp',
    'https://192.168.1.10\naccept',
    'https://10.0.0.01',
    'javascript:alert()',
  ])
    assert.throws(() => roomOrigin(invalid), /address/)
})

test('local room lifecycle, stale port handling, reopen and quit', { timeout: 15000 }, async () => {
  const data = await temp()
  const events = [],
    pages = []
  const occupied = http.createServer()
  occupied.listen(0, '127.0.0.1')
  await once(occupied, 'listening')
  const firstPort = occupied.address().port
  const manager = manage({
    root,
    data,
    firstPort,
    report: (event) => events.push(event),
    open: async (index, url) => {
      pages.push({ index, url })
    },
  })
  try {
    await manager.command('start 1 0 ')
    assert.ok(events.includes('ready'), events.join('\n'))
    const chosen = new URL(pages[0].url)
    assert.equal(chosen.hostname, '127.0.0.1')
    assert.ok(+chosen.port > firstPort && +chosen.port <= firstPort + 9)
    const info = await (await get(pages[0].url + '/api/info', { 'x-nearcast': '1' })).json()
    assert.ok(info.local && info.cinema && info.nativeSync && !info.lan && !info.tls)
    await manager.command('open 2')
    assert.deepEqual(pages[1], { index: 2, url: pages[0].url })
    await manager.command('stop')
    assert.equal(events.at(-1), 'idle')
    await assert.rejects(get(pages[0].url + '/api/info'))
    await manager.command('start 1 1 ')
    await manager.quit()
    assert.equal(pages.length, 3)
    await assert.rejects(get(pages[2].url + '/api/info'))
  } finally {
    occupied.close()
    await manager.quit()
    await rm(data, { recursive: true, force: true })
  }
})

test(
  'ephemeral TLS fixture, no requests before approval, private API and WebSocket',
  { timeout: 45000 },
  async (t) => {
    const data = await temp()
    let browser, service
    let visits = 0
    const events = [],
      pages = []
    const issue = (folder) =>
      process.platform === 'win32'
        ? issueWindowsIdentity(['127.0.0.1'], randomBytes(8).toString('hex'))
        : localIdentity(join(data, folder), [])
    const manager = manage({
      root,
      data,
      report: (event) => events.push(event),
      open: async (index, page) => pages.push(page),
      probe: (addr, signal) => probeCertificate(addr, signal, true),
      guest: (leaf, root, failed) => browserGuest(leaf, root, failed, true),
    })
    try {
      const identity = await issue('primary')
      const id = randomUUID()
      let origin
      service = https.createServer(identity, (req, res) => {
        visits++
        assert.equal(req.headers.origin, origin)
        assert.equal(req.headers.cookie, undefined)
        if (req.url === '/api/info')
          return res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              local: false,
              roomId: id,
              version: 3,
              lan: true,
              tls: true,
              nativeSync: true,
              macMusic: true,
              locked: false,
              addresses: [],
              cinema: true,
              publicOrigin: origin,
              deviceMemory: 'month',
              canRememberPermanently: true,
              leafFingerprint: 'untrusted',
              code: '123456',
            }),
          )
        if (req.url === '/api/redirect') return res.writeHead(302, { location: '/api/info' }).end()
        if (req.url === '/api/echo' && req.method === 'POST') return req.pipe(res)
        res.writeHead(404).end()
      })
      const ws = new WebSocketServer({ server: service, path: '/ws' })
      ws.on('connection', (peer) => peer.on('message', (payload) => peer.send(payload)))
      service.listen(0, '127.0.0.1')
      await once(service, 'listening')
      origin = 'https://127.0.0.1:' + service.address().port
      await manager.command('start 2 1 ' + origin)
      assert.match(
        events.at(-1),
        /pin https:\/\/127\.0\.0\.1:\d+.*SHA-256.*[0-9A-F]{4}( [0-9A-F]{4}){15}$/,
      )
      assert.equal(visits, 0)
      await manager.command('stop')
      await manager.command('accept')
      assert.equal(visits, 0)
      assert.equal(pages.length, 0)
      await manager.command('start 2 1 ' + origin)
      await manager.command('accept')
      assert.ok(events.includes('ready'), events.join('\n'))
      assert.equal(visits, 1)
      const entry = new URL(pages[0])
      assert.equal(entry.hostname, '127.0.0.1')
      const local = entry.origin
      const code = entry.hash.slice(1)
      const enter = (origin) =>
        fetch(local + '/enter', {
          method: 'POST',
          headers: { origin, 'x-launch': code },
        })
      assert.equal((await get(local + '/api/info')).status, 403)
      assert.equal((await enter('http://localhost')).status, 403)
      const launch = await enter(local)
      assert.equal(launch.status, 204)
      assert.match(launch.headers.get('set-cookie'), /HttpOnly/)
      const cookie = launch.headers.get('set-cookie').split(';')[0]
      assert.equal((await enter(local)).status, 403)
      assert.match(await (await get(local + '/', { cookie })).text(), /邻享/)
      assert.equal(
        (await get(local + '/api/info', { cookie, origin: 'https://example.com' })).status,
        403,
      )
      assert.equal((await get(local + '/api/redirect', { cookie })).status, 502)
      assert.equal((await get(local + '/manager.mjs', { cookie })).status, 403)
      const info = await (await get(local + '/api/info', { cookie })).json()
      assert.equal(info.local, false)
      assert.equal(info.deviceMemory, 'room')
      assert.equal(info.macMusic, undefined, 'remote capabilities cannot enable the local picker')
      assert.ok(!info.canRememberPermanently && !info.leafFingerprint && !info.code)
      const attempts = visits
      const upgrades = t.mock.method(MacMusic.prototype, 'upgrade', (_request, socket) =>
        socket.destroy(),
      )
      async function testCapture(withCookie = true, from = local) {
        const check = new WebSocket(local.replace('http:', 'ws:') + '/mac-audio', {
          origin: from,
          headers: withCookie ? { cookie } : {},
        })
        await assert.rejects(once(check, 'open'))
      }
      await testCapture()
      assert.equal(upgrades.mock.callCount(), 0)
      assert.equal(visits, attempts)
      const packet = randomBytes(4800)
      const echo = await fetch(local + '/api/echo', {
        method: 'POST',
        headers: { cookie, origin: local },
        body: packet,
      })
      assert.ok(packet.equals(await echo.bytes()))
      const socket = new WebSocket(local.replace('http:', 'ws:') + '/ws', {
        origin: local,
        headers: { cookie },
      })
      await once(socket, 'open')
      await testCapture(false)
      await testCapture(true, 'https://example.invalid')
      assert.equal(upgrades.mock.callCount(), 0)
      await testCapture()
      assert.equal(upgrades.mock.callCount(), 0)
      socket.send(packet)
      assert.ok(packet.equals((await once(socket, 'message'))[0]))
      socket.close()
      await once(socket, 'close')
      await testCapture()
      assert.equal(upgrades.mock.callCount(), 0)
      if (process.argv.includes('--browser')) {
        await manager.command('open 1')
        browser = await chromium.launch({
          channel: 'chrome',
          headless: true,
          chromiumSandbox: true,
          args: ['--mute-audio', '--disable-background-networking'],
        })
        const page = await browser.newPage()
        await page.goto(pages.at(-1))
        await page.getByRole('heading', { name: '加入共享空间' }).waitFor({ timeout: 8000 })
        assert.equal(page.url(), local + '/')
        assert.equal(await page.getByText('以本机管理员身份进入').count(), 0)
        assert.equal(await page.evaluate(() => document.cookie), '')
        await browser.close()
        browser = undefined
      }
      await manager.command('stop')
      await assert.rejects(get(local + '/api/info', { cookie }))
      await manager.command('start 2 1 ' + origin)
      const before = visits
      service.setSecureContext(await issue('changed'))
      await manager.command('accept')
      assert.equal(visits, before, 'certificate changes fail before HTTP')
      assert.match(events.at(-1), /^fail /)
      ws.close()
    } finally {
      await browser?.close()
      await manager.quit()
      service?.close()
      await rm(data, { recursive: true, force: true })
    }
  },
)
