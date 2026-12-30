import assert from 'node:assert/strict'
import { randomBytes, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import https from 'node:https'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import test from 'node:test'
import { WebSocket } from 'ws'
import { createNearcast } from '../../server/app.ts'
import { localIdentity } from '../../server/local-tls.ts'
import { issueWindowsIdentity } from '../../server/windows-tls.ts'
import { browserGuest, probeCertificate } from './guest.mjs'
import { keychainClient } from './keychain.mjs'
import { manage } from './manager.mjs'

const key = () => randomBytes(32).toString('base64url')
const root = join(import.meta.dirname, '../../artifacts/native-0.7')
const wait = (target, name) => once(target, name, { signal: AbortSignal.timeout(4000) })

test('Mac private Keychain protocol serializes requests, handles refusal and abandons a stalled pipe', async () => {
  const account = 'https://127.0.0.1:4777|' + 'A'.repeat(64)
  const record = { value: key(), until: 0 }
  let commands = 0
  const channel = new Duplex({
    read() {},
    write(data, _, done) {
      const n = commands++
      const request = data.toString()
      assert.ok(
        request ===
          [
            'get ' + account + '\n',
            'put ' + account + ' 0:' + record.value + '\n',
            'get ' + account + '\n',
            'del ' + account + '\n',
            'get ' + account + '\n',
          ][n],
      )
      setImmediate(() => {
        const response = ['miss', 'ok', 'value 0:' + record.value, 'fail'][n]
        if (response) {
          this.push(response.slice(0, 2))
          this.push(response.slice(2) + '\n')
        }
        done()
      })
    },
  })
  const store = keychainClient(channel, 300)
  const [empty, , got] = await Promise.all([
    store.get(account),
    store.put(account, record),
    store.get(account),
  ])
  assert.ok(!empty && got.value === record.value && got.until === 0)
  assert.throws(() => store.get(account + '\nget ' + account))
  await assert.rejects(store.delete(account), /keychain/)
  await assert.rejects(store.get(account), /keychain/)
  await assert.rejects(store.get(account), /keychain/)
  assert.equal(commands, 5)
  assert.ok(channel.destroyed)
})

// All endpoints listen on 127.0.0.1. The real host handles pairing, device
// cookies, live session checks, ticket renewal and revocation. The fixture
// changes only the loopback host's advertised role and port-bound cookie
// name, and can simulate a failed room or a misbehaving issuer.
test(
  'Mac guest pairing persists only a consented grant for its confirmed leaf and origin',
  { timeout: 45000 },
  async () => {
    const data = await mkdtemp(join(root, 'mac-guest-devices-'))
    const issue = (folder) =>
      process.platform === 'win32'
        ? issueWindowsIdentity(['127.0.0.1'], randomBytes(8).toString('hex'))
        : localIdentity(join(data, folder), [])
    const records = new Map()
    const events = []
    const pages = []
    const servers = []
    let manager, room, ws, fault, denial, code
    let reads = 0,
      requests = 0,
      cookies = 0
    const store = {
      get(account) {
        reads++
        if (denial === 'get') throw Error('denied')
        return records.get(account)
      },
      put(account, value) {
        if (denial === 'put') throw Error('denied')
        records.set(account, value)
      },
      delete(account) {
        if (denial === 'delete') throw Error('denied')
        records.delete(account)
      },
    }
    try {
      const identity = await issue('primary')
      const tls = { ca: identity.cert, allowPartialTrustChain: true }
      room = await createNearcast({
        host: '127.0.0.1',
        port: 0,
        tls: identity,
        deviceFile: join(data, 'room.json'),
      })
      async function endpoint() {
        const server = https.createServer(identity, (req, res) => {
          requests++
          const port = req.socket.localPort
          const origin = 'https://127.0.0.1:' + port
          const cookieName = (port) => '__Secure-nearcast-device-' + port
          assert.equal(req.headers.origin, origin)
          const headers = { origin: room.url, 'x-nearcast': '1', 'content-type': 'application/json' }
          if (req.headers.authorization) headers.authorization = req.headers.authorization
          if (req.headers.cookie) {
            cookies++
            assert.ok(req.headers.cookie.startsWith(cookieName(port) + '='))
            headers.cookie = req.headers.cookie.replace(cookieName(port), cookieName(room.port))
          }
          if (req.url === '/api/device' && fault === 'locked') return res.writeHead(403).end()
          if (req.url === '/api/device' && fault === 'offline') return res.destroy()
          if (req.url === '/api/device' && fault === 'expired') delete headers.cookie
          const upstream = https.request(
            room.url + req.url,
            { ...tls, method: req.method, headers },
            (reply) => {
              const pieces = []
              reply.on('data', (bytes) => pieces.push(bytes))
              reply.once('end', () => {
                let body = Buffer.concat(pieces)
                if (req.url === '/api/info') {
                  const info = JSON.parse(body)
                  code = info.code
                  Object.assign(info, { local: false, lan: true, publicOrigin: origin })
                  if (fault === 'room') info.deviceMemory = 'room'
                  body = Buffer.from(JSON.stringify(info))
                }
                if (req.url === '/api/join' && fault === 'unsolicited') {
                  res.setHeader('X-Nearcast-Device', 'permanent')
                  res.setHeader(
                    'Set-Cookie',
                    cookieName(port) + '=' + key() + '; HttpOnly; Secure; Path=/api/; Max-Age=9999999',
                  )
                } else if (reply.headers['set-cookie']) {
                  res.setHeader('X-Nearcast-Device', reply.headers['x-nearcast-device'])
                  res.setHeader(
                    'Set-Cookie',
                    reply.headers['set-cookie'][0].replace(cookieName(room.port), cookieName(port)),
                  )
                }
                res.writeHead(reply.statusCode, { 'Content-Type': 'application/json' }).end(body)
              })
            },
          )
          upstream.on('error', () => res.destroy())
          req.pipe(upstream)
        })
        servers.push(server)
        server.listen(0, '127.0.0.1')
        await wait(server, 'listening')
        return 'https://127.0.0.1:' + server.address().port
      }
      const origin = await endpoint()
      const account =
        origin + '|' + new X509Certificate(identity.cert).fingerprint256.replaceAll(':', '')
      const device = { name: 'Mac', kind: 'desktop' }
      async function open(address = origin, cancel = false) {
        await manager?.quit()
        manager = manage({
          root,
          data,
          store,
          report: (event) => events.push(event),
          open: async (_, page) => pages.push(page),
          probe: (addr, signal) => probeCertificate(addr, signal, true),
          guest: (leaf, root, failed, _, memory) => browserGuest(leaf, root, failed, true, memory),
        })
        const before = [requests, reads, pages.length]
        await manager.command('start 2 0 ' + address)
        assert.match(events.at(-1), /^pin /)
        assert.deepEqual([requests, reads, pages.length], before)
        if (cancel) {
          await manager.command('stop')
          return assert.deepEqual([requests, reads, pages.length], before)
        }
        await manager.command('accept')
        assert.equal(pages.length, before[2] + 1)
        const entry = new URL(pages.at(-1))
        const local = entry.origin
        const result = await fetch(local + '/enter', {
          method: 'POST',
          headers: { origin: local, 'x-launch': entry.hash.slice(1) },
        })
        const cookie = result.headers.get('set-cookie').split(';')[0]
        async function api(path, method, body, token) {
          const headers = {
            cookie,
            origin: local,
            'content-type': 'application/json',
            'x-nearcast': '1',
          }
          if (token) headers.authorization = 'Bearer ' + token
          const response = await fetch(local + '/api/' + path, {
            method,
            headers,
            body: body && JSON.stringify(body),
            signal: AbortSignal.timeout(5000),
          })
          assert.equal(response.headers.get('set-cookie'), null)
          return response
        }
        return {
          info: async () => (await api('info', 'GET')).json(),
          join: async (remember, permanent = false) => {
            const response = await api('join', 'POST', {
              ...device,
              code,
              remember,
              ...(permanent && { permanent }),
            })
            assert.equal(response.status, 200)
            return response.json()
          },
          restore: () => api('device', 'POST', device),
          change: (token, permanent) =>
            api('device/remember' + (permanent ? '?permanent=1' : ''), 'POST', undefined, token),
          forget: () => api('device', 'DELETE'),
        }
      }
      let page = await open()
      const initial = await page.info()
      assert.ok(initial.musicSync && initial.canRememberPermanently && initial.deviceMemory === 'month')
      assert.ok(!initial.code && !initial.leafFingerprint && !initial.macMusic)
      fault = 'unsolicited'
      await page.join(false)
      assert.equal(records.size, 0)
      await page.join(true, false)
      assert.equal(records.size, 0, 'a 30-day request cannot silently become permanent')
      fault = undefined
      assert.ok(!(await page.info()).remembered)
      assert.equal(cookies, 0)

      const start = Date.now()
      const ticket = await page.join(true)
      const month = records.get(account)
      assert.ok(month && month.value !== ticket.token)
      assert.ok(month.until >= start + 2592000000 && month.until <= Date.now() + 2592000000)
      await open(origin, true)
      page = await open()
      assert.ok((await page.info()).remembered)
      fault = 'locked'
      assert.equal((await page.restore()).status, 403)
      assert.ok(records.get(account) === month)
      fault = undefined
      const resumed = await (await page.restore()).json()
      assert.ok(resumed.token && resumed.token !== ticket.token)
      ws = new WebSocket(room.url.replace('https:', 'wss:') + '/ws', { ...tls, origin: room.url })
      await wait(ws, 'open')
      const admitted = wait(ws, 'message')
      ws.send(JSON.stringify({ type: 'session.hello', version: 3, token: resumed.token }))
      assert.equal(JSON.parse((await admitted)[0]).type, 'room.state')
      assert.equal((await page.restore()).status, 409)
      assert.ok(records.get(account) === month)
      assert.equal((await page.change(resumed.token, true)).status, 204)
      assert.equal(records.get(account).until, 0)
      assert.ok((await page.info()).permanent)
      assert.equal((await page.change(resumed.token, false)).status, 204)
      assert.ok(records.get(account).until > Date.now())
      assert.equal((await page.change(resumed.token, true)).status, 204)
      const permanent = records.get(account)
      assert.ok(permanent.until === 0 && permanent.value !== month.value)
      assert.ok(
        ![...pages, ...events].some((s) => s.includes(permanent.value) || s.includes(resumed.token)),
      )
      ws.close()
      await wait(ws, 'close')

      const count = cookies
      page = await open(await endpoint())
      assert.ok(!(await page.info()).remembered)
      servers[0].setSecureContext(await issue('rotated'))
      page = await open()
      assert.ok(!(await page.info()).remembered)
      assert.equal(cookies, count)
      assert.ok(records.get(account) === permanent)
      servers[0].setSecureContext(identity)
      page = await open()
      assert.ok((await page.info()).permanent)
      assert.equal((await page.restore()).status, 200)
      fault = 'expired'
      assert.equal((await page.restore()).status, 401)
      assert.equal(records.size, 0)
      fault = undefined
      await page.join(true, true)
      const stale = records.get(account)
      assert.equal((await page.forget()).status, 204)
      assert.equal(records.size, 0)
      records.set(account, stale)
      page = await open()
      assert.ok(!(await page.info()).remembered)
      assert.equal(records.size, 0)
      const prior = cookies
      for (const invalid of [
        { ...stale, until: Date.now() - 1 },
        { ...stale, until: Date.now() + 31 * 86400000 },
        { value: 'broken', until: 0 },
      ]) {
        records.set(account, invalid)
        page = await open()
        assert.ok(!(await page.info()).remembered)
        assert.equal(cookies, prior)
        assert.equal(records.size, 0)
      }
      await page.join(true, true)
      fault = 'offline'
      assert.equal((await page.forget()).status, 502)
      assert.equal(records.size, 0)
      fault = undefined
      assert.ok(!(await page.info()).remembered)
      await page.join(true)
      await page.join(false)
      assert.equal(records.size, 0)

      denial = 'get'
      page = await open()
      const unavailable = await page.info()
      assert.ok(unavailable.deviceMemory === 'room' && !unavailable.canRememberPermanently)
      assert.match(events.at(-1), /钥匙串/)
      await page.join(true)
      assert.ok((await page.info()).remembered)
      assert.equal(records.size, 0)
      denial = 'put'
      page = await open()
      assert.ok(!(await page.info()).remembered)
      await page.join(true, true)
      assert.equal(records.size, 0)
      assert.match(events.at(-1), /钥匙串/)
      assert.equal((await page.info()).deviceMemory, 'room')
      denial = undefined
      fault = 'room'
      page = await open()
      assert.ok(!(await page.info()).canRememberPermanently)
      await page.join(true)
      assert.equal(records.size, 0)
      fault = undefined
      page = await open()
      await page.info()
      await page.join(true)
      denial = 'delete'
      assert.equal((await page.forget()).status, 204)
      assert.match(events.at(-1), /无法清除钥匙串/)
      denial = undefined
      page = await open()
      assert.ok(!(await page.info()).remembered)
      assert.equal(records.size, 0)
    } finally {
      ws?.terminate()
      await manager?.quit()
      for (const server of servers) {
        server.close()
        server.closeAllConnections()
      }
      await room?.close()
      await rm(data, { recursive: true, force: true })
    }
  },
)
