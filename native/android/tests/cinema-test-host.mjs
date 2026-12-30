// A new test room on ephemeral ports. The simulated phones/TV must approve
// its exact leaf inside the app. No trust settings on the host or emulator.
import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { resolve } from 'node:path'
import { checkTestHost } from './receiver-connect.mjs'

async function sourceHost(secure) {
  const { createNearcast } = await import('../../../server/app.ts')
  const { localIdentity } = await import('../../../server/local-tls.ts')
  const identity = secure ? await localIdentity('artifacts/native-0.7/qa/device-tls') : undefined
  const app = await createNearcast({
    host: '0.0.0.0',
    port: 0,
    staticRoot: resolve('artifacts/native-0.7/dist'),
    ...(identity && {
      tls: { key: identity.key, cert: identity.cert },
      enrollment: { root: identity.root, fingerprint: identity.fingerprint },
    }),
  })
  return { app, identity }
}

export async function testHost(secure, { packaged = false } = {}) {
  assert.equal(globalThis.__NEARCAST_NATIVE_PREVIEW__, true)
  assert.ok(!packaged || secure)
  const { app, identity } = packaged
    ? await (await import('./cinema-packaged-host.mjs')).packagedHost()
    : await sourceHost(secure)
  try {
    assert.equal(new URL(app.addresses[0]).protocol, secure ? 'https:' : 'http:')
    if (!identity) return app
    const headers = { Origin: app.url, 'X-Nearcast': '1' }
    const response = await fetch(app.url + '/api/info', {
      headers,
      ...(packaged && { redirect: 'error', signal: AbortSignal.timeout(7000) }),
    })
    if (packaged) assert.ok(response.ok)
    const info = await response.json()
    const { leafFingerprint } = info
    if (packaged) {
      assert.ok(
        info.local &&
          info.lan &&
          info.tls &&
          info.cinema &&
          info.nativeSync &&
          info.certificate?.port === Number(new URL(app.url).port) &&
          info.certificate.fingerprint === identity.fingerprint &&
          leafFingerprint === new X509Certificate(identity.cert).fingerprint256 &&
          info.addresses?.length === app.addresses.length &&
          app.addresses.every((address, i) => address === info.addresses[i]),
        '打包主机的控制台、房间地址或临时身份不一致',
      )
      console.log('PASS · Windows 打包主机已启动，回环控制台与临时 HTTPS 身份一致')
    }
    app.approveTestIdentity = (device, useDpad = false) =>
      checkTestHost(device, { identity, leafFingerprint, useDpad })
    return app
  } catch (error) {
    await app.close()
    throw error
  }
}
