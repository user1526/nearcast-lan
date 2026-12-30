import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { RememberedDevices, DEVICE_SECONDS } from '../server/devices.ts'
import { createNearcast } from '../server/app.ts'
import { Room } from '../server/room.ts'
import { credentials, LIMITS, serverInfo } from '../shared/protocol.ts'
import { startRoom, closeCode } from './integration-fixtures.ts'

const identity = { name: '客厅手机', kind: 'phone' } as const

test('设备记忆 · 永久授权仅在可持久化的授权库生效，独立房间互不识别', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nearcast-browser-devices-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  assert.throws(() => new RememberedDevices().issue(undefined, true), /持久化/)
  const file = join(dir, 'devices-12345.json')
  const local = join(dir, 'devices-local-12345.json')
  const devices = new RememberedDevices(file)
  const grant = devices.issue(undefined, true)
  const temporary = devices.issue()
  const localGrant = new RememberedDevices(local).issue()
  assert.equal(devices.lookup(localGrant.secret), undefined)
  assert.equal(new RememberedDevices(local).lookup(grant.secret), undefined)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + DEVICE_SECONDS * 1000 + 1)
  const reopened = new RememberedDevices(file)
  assert.equal(reopened.lookup(grant.secret), grant.digest)
  assert.equal(reopened.permanent(grant.digest), true)
  assert.equal(reopened.lookup(temporary.secret), undefined)
  reopened.revoke(grant.digest)
  assert.equal(new RememberedDevices(file).lookup(grant.secret), undefined)
  await writeFile(file, JSON.stringify([[grant.digest, -2]]))
  assert.equal(new RememberedDevices(file).lookup(grant.secret), undefined)
})

test('设备记忆 · 仅存摘要，重启后仍能取得新会话，过期与撤销不会随重启恢复', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nearcast-devices-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const deviceFile = join(dir, 'trust.json')
  const app = await createNearcast({ port: 0, deviceFile })
  t.after(() => app.close())
  // Do not let fetch reuse a TCP connection belonging to the host we just shut down.
  const headers = { 'X-Nearcast': '1', 'Content-Type': 'application/json', Connection: 'close' }
  const info = serverInfo.parse(await (await fetch(app.url + '/api/info', { headers })).json())
  assert.equal(info.deviceMemory, 'month')
  assert.equal(info.canRememberPermanently, undefined)
  const denied = await fetch(app.url + '/api/join', {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...identity, remember: true, permanent: true, code: info.code }),
  })
  assert.equal(denied.status, 403)
  assert.equal(denied.headers.has('set-cookie'), false)
  const paired = await fetch(app.url + '/api/join', {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...identity, remember: true, code: info.code }),
  })
  const original = credentials.parse(await paired.json())
  assert.equal(paired.headers.get('X-Nearcast-Device'), 'month')
  const setCookie = paired.headers.get('set-cookie')!
  assert.match(setCookie, /HttpOnly; SameSite=Strict/)
  assert.match(setCookie, new RegExp('Max-Age=' + DEVICE_SECONDS))
  const cookie = setCookie.split(';')[0]!
  const secret = cookie.split('=')[1]!
  const disk = await readFile(deviceFile, 'utf8')
  for (const value of [secret, original.token, identity.name, original.id])
    assert.ok(!disk.includes(value))
  assert.deepEqual(
    JSON.parse(disk).map((entry: string[]) => entry[0]?.length),
    [64],
  )
  await app.close()
  const second = await createNearcast({ port: app.port, deviceFile })
  t.after(() => second.close())
  const request = (path: string, init: RequestInit = {}) =>
    fetch(second.url + path, { ...init, headers: { ...headers, Cookie: cookie } })
  const isRemembered = async () => serverInfo.parse(await (await request('/api/info')).json()).remembered
  assert.equal(await isRemembered(), true)
  const restore = (data: object) =>
    request('/api/device', { method: 'POST', body: JSON.stringify(data) })
  assert.equal((await restore({ ...identity, host: true })).status, 400)
  const renewed = credentials.parse(await (await restore(identity)).json())
  assert.notEqual(renewed.token, original.token)
  assert.notEqual(renewed.id, original.id)
  const logout = await request('/api/device', { method: 'DELETE' })
  assert.equal(logout.status, 204)
  assert.match(logout.headers.get('set-cookie')!, /Max-Age=0/)
  assert.ok(!(await isRemembered()))
  assert.equal((await restore(identity)).status, 401)
  assert.equal(new RememberedDevices(deviceFile).lookup(secret), undefined)
})

test('设备记忆 · 写入失败回滚替换，不遗留临时凭据，目录恢复后可重新持久化', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nearcast-device-save-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'trust.json')
  const warn = t.mock.method(console, 'warn', () => {})
  const devices = new RememberedDevices(file)
  const first = devices.issue()
  await rename(file, join(dir, 'backup.json'))
  await mkdir(file) // Replacing an existing directory must fail even under a privileged test account.
  assert.throws(() => devices.issue(first.digest), /持久化/)
  assert.equal(devices.lookup(first.secret), first.digest)
  assert.equal(devices.persistent, false)
  assert.equal(devices.storageFailed, true)
  assert.throws(() => devices.confirmRevocation(), { code: 'device_storage' })
  assert.throws(() => devices.issue(undefined, true), /持久化/)
  assert.equal(warn.mock.callCount(), 1)
  assert.deepEqual((await readdir(dir)).sort(), ['backup.json', 'trust.json'])
  await rmdir(file)
  const second = devices.issue(first.digest)
  assert.equal(devices.persistent, true)
  assert.equal(devices.storageFailed, false)
  const reopened = new RememberedDevices(file)
  assert.equal(reopened.lookup(first.secret), undefined)
  assert.equal(reopened.lookup(second.secret), second.digest)
})

test('设备记忆 · 启动时无法读取的授权库必须显式清空，不被新授权或单次撤销覆盖', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nearcast-device-recovery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'trust.json')
  await writeFile(file, 'invalid')
  t.mock.method(console, 'warn', () => {})
  const devices = new RememberedDevices(file)
  assert.equal(devices.storageFailed, true)
  assert.throws(() => devices.issue(), /持久化/)
  devices.revoke()
  assert.equal(await readFile(file, 'utf8'), 'invalid')
  devices.clear()
  assert.equal(devices.persistent, true)
  const fresh = devices.issue(undefined, true)
  assert.equal(new RememberedDevices(file).lookup(fresh.secret), fresh.digest)
})

test('设备记忆 · 过期、替换、普通访客限制和房间短会话互相独立', (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const room = new Room()
  t.after(() => room.dispose())
  const host = room.join({ ...identity, host: true, code: room.code }, 'local', true)
  assert.throws(() => room.rememberDevice(host.token), { code: 'role' })
  const initial = room.join({ ...identity, code: room.code }, 'lan', false)
  const secret = room.rememberDevice(initial.token)
  now += LIMITS.resumeMs + 1
  room.sweep()
  room.locked = true
  assert.throws(() => room.restoreDevice(identity, secret), { code: 'locked' })
  room.locked = false
  const renewed = room.restoreDevice(identity, secret)
  const replacement = room.rememberDevice(renewed.token, room.devices.lookup(secret))
  assert.throws(() => room.restoreDevice(identity, secret), { code: 'device' })
  assert.ok(room.restoreDevice(identity, replacement).token)
  now += DEVICE_SECONDS * 1000
  assert.throws(() => room.restoreDevice(identity, replacement), { code: 'device' })
})

test('设备记忆 · 仅在线访客能从设置中授权，不能借旧会话绕过换码或锁房', async (t) => {
  const room = await startRoom(t)
  const host = await room.member('主机', true)
  const guest = await room.member('手机')
  const remember = (token: string) =>
    room.request('/api/device/remember', {
      method: 'POST',
      headers: room.auth(token),
    })
  assert.equal((await remember('no-session')).status, 401)
  assert.equal((await remember(host.token)).status, 403)
  const accepted = await remember(guest.token)
  assert.equal(accepted.status, 204)
  assert.ok(accepted.headers.get('set-cookie')?.includes('HttpOnly'))
  host.send({ type: 'room.lock', locked: true })
  await host.flush()
  assert.equal((await remember(guest.token)).status, 403)
  host.send({ type: 'room.lock', locked: false })
  host.send({ type: 'room.rotate' })
  await host.waitFor('room.code')
  await host.flush()
  assert.equal((await remember(guest.token)).status, 403)
})

test('设备记忆 · 未勾选不发凭证，在线不重复占座，退出、踢出与换码撤销授权', async (t) => {
  const room = await startRoom(t)
  const host = await room.member('主机', true)
  assert.equal(
    (await room.joinRequest({ ...identity, code: room.code })).headers.has('set-cookie'),
    false,
  )
  for (const action of ['leave', 'kick', 'rotate']) {
    const response = await room.joinRequest({ ...identity, code: room.code, remember: true })
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!
    const auth = credentials.parse(await response.json())
    const peer = await room.connect(auth.token)
    const restore = () =>
      room.request('/api/device', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Nearcast': '1', Cookie: cookie },
        body: JSON.stringify(identity),
      })
    assert.equal((await restore()).status, 409)
    if (action === 'rotate') {
      host.send({ type: 'room.rotate' })
      await host.waitFor('room.code')
      await peer.flush()
    } else {
      const code = closeCode(peer.ws)
      if (action === 'leave') peer.send({ type: 'session.leave' })
      else host.send({ type: 'room.kick', id: auth.id })
      assert.equal(await code, action === 'leave' ? 1000 : 4003)
    }
    assert.equal((await restore()).status, 401)
  }
})
