import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { readBytes } from '../../server/transport.ts'
import { credentials, joinRequest } from '../../shared/protocol.ts'

const month = 30 * 86400 * 1000
function valid(record) {
  return (
    typeof record?.value === 'string' &&
    /^[\w-]{43}$/.test(record.value) &&
    Number.isSafeInteger(record.until) &&
    (record.until === 0 || (Date.now() < record.until && record.until <= Date.now() + month))
  )
}

// This runs only after the native fingerprint prompt AND a pinned room
// preflight. Never key a credential by mutable room metadata or a short pin.
export async function guestDevices(leaf, { store, warn }, primary, connect, relay, decorate) {
  const hash = new X509Certificate(Buffer.from(leaf.cert, 'base64')).fingerprint256.replaceAll(':', '')
  if (hash.match(/.{4}/g).join(' ') !== leaf.fingerprint) throw Error('identity')
  const account = leaf.origin + '|' + hash
  let saved,
    persistent = false,
    allowMonth = false,
    allowPermanent = false
  let link,
    change,
    closed = false,
    pendingDeletes = 0
  let queue = Promise.resolve()

  async function access(operation, data) {
    try {
      return await store[operation](account, data)
    } catch {
      store = undefined
      allowMonth = allowPermanent = false
      warn?.(operation === 'delete')
    }
  }
  function discardLink() {
    link?.close()
    link = undefined
  }
  async function forget() {
    saved = undefined
    if (persistent && store) await access('delete')
    persistent = false
  }
  if (store) {
    saved = await access('get')
    persistent = !!saved
    if (saved && !valid(saved)) await forget()
  } else warn?.(false)

  async function info(body) {
    const data = JSON.parse(body)
    if (
      data.version !== 3 ||
      data.local !== false ||
      data.tls !== true ||
      data.lan !== true ||
      (data.publicOrigin && data.publicOrigin !== leaf.origin)
    )
      throw Error('identity')
    // A rotated pairing code or revoked grant is normally discovered here,
    // before the browser would even attempt a POST to /api/device.
    if (saved && data.remembered !== true) {
      discardLink()
      await forget()
    }
    if (!saved) delete data.remembered
    allowMonth = !!store && data.deviceMemory === 'month'
    allowPermanent = allowMonth && data.canRememberPermanently === true
    if (!allowMonth && data.deviceMemory) data.deviceMemory = 'room'
    if (!allowPermanent) delete data.canRememberPermanently
    if (!persistent || saved?.until !== 0 || !allowPermanent) delete data.permanent
    decorate(data)
    return JSON.stringify(data)
  }

  // The ordinary gateway remains attached to the live room and audio
  // sockets. A separate, lazy gateway for device cookies uses exactly the
  // same pinned TLS policy. Discarding a stale/unsolicited cookie never
  // interrupts playback or loses an existing capture authorization.
  async function request(req, res, url, body, remove) {
    if (closed || (res.destroyed && !remove)) return
    const join = req.method === 'POST' && req.url === '/api/join'
    const remember =
      req.method === 'POST' &&
      ['/api/device/remember', '/api/device/remember?permanent=1'].includes(req.url)
    const restore = req.method === 'POST' && req.url === '/api/device'
    const query = req.method === 'GET' && req.url === '/api/info'
    if (!join && !remember && !remove && !restore && !query) throw Error('request')
    const identity = join ? joinRequest.parse(JSON.parse(body)) : undefined
    const optIn = remember || (identity?.remember === true && !identity.host)
    const permanent = remember ? url.searchParams.get('permanent') === '1' : identity?.permanent === true
    if (identity?.host || (permanent && !(optIn && allowPermanent))) throw Error('request')
    if (saved && !valid(saved)) {
      discardLink()
      await forget()
    }

    // Forget locally even when the host can no longer acknowledge logout.
    // Retain the old link just long enough to send its authenticated DELETE.
    const previous = saved
    const removing = remove ? forget() : undefined
    change = undefined
    try {
      if (!link && (!query || previous)) {
        const current = await connect(previous, (event) => {
          if (link === current) change = event
        })
        link = current
        if (closed) return discardLink()
      }
      const outgoing = relay(req, false, link || primary)
      const reply = once(outgoing, 'response')
      outgoing.end(body)
      const [incoming] = await reply
      const status = incoming.statusCode
      let content = await readBytes(incoming, 32768).catch((error) => {
        incoming.destroy()
        throw error
      })
      if (closed) return
      if (query && status === 200) content = await info(content)
      if ((restore && status === 401) || (join && !optIn && status === 200)) {
        discardLink()
        await forget()
      }
      if (optIn && (join ? status === 200 : status === 204)) {
        if (join) credentials.parse(JSON.parse(content))
        const mode = incoming.headers['x-nearcast-device']
        if (valid(change) && (change.until === 0) === permanent) {
          saved = { value: change.value, until: change.until }
          change = undefined
          // Check BOTH the local user's request and the room's response.
          // A room-only grant or an absent/refused Keychain stays in memory.
          if (allowMonth && mode === (permanent ? 'permanent' : 'month')) {
            await access('put', saved)
            persistent = !!store
          } else {
            if (persistent && store) await access('delete')
            persistent = false
          }
        }
      }
      if (removing) await removing
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(content)
    } catch (error) {
      discardLink()
      throw error
    } finally {
      // Never let an error or unsolicited Set-Cookie silently switch the
      // active device. A 403/409 restore retains the prior valid grant.
      if (remove || change) discardLink()
      if (removing) await removing
    }
  }

  return {
    async serve(req, res, url) {
      const body = await readBytes(req, 2048)
      const remove = req.method === 'DELETE' && req.url === '/api/device'
      if (remove) pendingDeletes++
      // Associate each validated gateway cookie event with exactly one
      // browser request, including simultaneous changes from different tabs.
      const next = queue
        .then(() => request(req, res, url, body, remove))
        .finally(() => {
          if (remove) pendingDeletes--
        })
      queue = next.catch(() => {})
      return next
    },
    close() {
      closed = true
      discardLink()
      // A tab can send a keepalive DELETE just before the user disconnects.
      // Queue deletion behind any in-flight Keychain write even if the HTTP
      // request still had to wait for an earlier restore on another tab.
      if (pendingDeletes && store) return access('delete')
    },
  }
}
