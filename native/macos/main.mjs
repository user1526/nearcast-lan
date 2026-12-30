import { createInterface } from 'node:readline'
import { isAbsolute, resolve } from 'node:path'
import { release } from 'node:os'
import { manage } from './manager.mjs'
import { openKeychain } from './keychain.mjs'

const data = process.argv[2]
if (!data || !isAbsolute(data)) process.exit(2)
// Derive the trusted helper from our own app, never from a page or a shell.
delete process.env.NEARCAST_MAC_TAP
if (process.platform === 'darwin') {
  const [major, minor] = release().split('.').map(Number)
  if (major > 23 || (major === 23 && minor >= 2))
    process.env.NEARCAST_MAC_TAP = resolve(import.meta.dirname, '../MacOS/Nearcast')
}
const manager = manage({
  root: import.meta.dirname,
  data,
  store: openKeychain(),
  report(message) {
    process.stdout.write(message + '\n')
  },
})
const input = createInterface({ input: process.stdin })
let exiting = false
function quit() {
  if (exiting) return
  exiting = true
  void manager.quit().finally(() => process.exit(0))
}
input.on('line', (line) => {
  void manager.command(line).catch(quit)
})
input.once('close', quit)
process.stdout.once('error', quit)
process.once('SIGINT', quit)
process.once('SIGTERM', quit)
