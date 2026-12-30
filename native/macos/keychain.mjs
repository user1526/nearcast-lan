import { createInterface } from 'node:readline'
import { Socket } from 'node:net'

// The app passes one anonymous socketpair endpoint to the manager, never to
// the host or a capture child. Only one operation can be in flight. Abandon
// the channel on timeout so a late reply cannot be used by a different room.
export function keychainClient(channel, timeout = 3000) {
  const lines = createInterface({ input: channel })
  let pending,
    closed = false
  let queue = Promise.resolve()
  function stop() {
    if (closed) return
    closed = true
    pending?.('fail')
    channel.destroy()
  }
  channel.on('error', stop)
  lines.on('error', stop)
  lines.once('close', stop)
  lines.on('line', (reply) => (pending ? pending(reply) : stop()))

  function send(operation, account, record) {
    if (!/^https:\/\/[\d.]+(?::\d+)?\|[0-9A-F]{64}$/.test(account)) throw Error('account')
    let request = operation + ' ' + account
    if (record) {
      if (!Number.isSafeInteger(record.until) || record.until < 0 || !/^[\w-]{43}$/.test(record.value))
        throw Error('device')
      request += ' ' + record.until + ':' + record.value
    }
    const next = queue.then(
      () =>
        new Promise((resolve, reject) => {
          if (closed || channel.destroyed) return reject(Error('keychain'))
          const timer = setTimeout(stop, timeout)
          pending = (reply) => {
            clearTimeout(timer)
            pending = undefined
            if (operation === 'get') {
              if (reply === 'miss') return resolve()
              const found = /^value (0|[1-9]\d{0,15}):([\w-]{43})$/.exec(reply)
              if (found) return resolve({ until: Number(found[1]), value: found[2] })
            } else if (reply === 'ok') return resolve()
            reject(Error('keychain'))
          }
          channel.write(request + '\n')
        }),
    )
    queue = next.catch(() => {})
    return next
  }
  return {
    get: (account) => send('get', account),
    put: (account, record) => send('put', account, record),
    delete: (account) => send('del', account),
  }
}

export function openKeychain() {
  if (process.platform === 'darwin' && process.argv[3] === '--keychain-channel') {
    try {
      return keychainClient(new Socket({ fd: 3, readable: true, writable: true }))
    } catch {
      // Keychain access is optional. Pairing must still work without it.
    }
  }
}
