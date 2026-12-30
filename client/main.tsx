import { createRoot } from 'react-dom/client'
import { Nearcast } from './controller.ts'
import { observeVisibility, roomHidden } from './visibility.ts'
import { App } from './ui/shell.tsx'
import './ui/base.css'
import './ui/space.css'
import './ui/features.css'
import './ui/playlist.css'
import './ui/mobile.css'
import './ui/tv.css'

import { setupNative, nativeInfo, observeNative } from './native.ts'
import { installTV } from './tv.ts'
setupNative()
const client = new Nearcast()
let tvCleanup: (() => void) | undefined
function setupTV() {
  if (!tvCleanup && (nativeInfo()?.platform === 'tv' || /NearcastTV/i.test(navigator.userAgent)))
    tvCleanup = installTV()
}
observeNative((event) => {
  if (event.type === 'ready') setupTV()
  if (event.type === 'networkRestored' || event.type === 'playbackStalled') client.wake(event.type)
  if (event.type === 'notice') client.notify(event.message)
  if (event.type === 'action' && event.action === 'stop') {
    client.player.disable()
    client.live.stopListening()
    client.notify('已结束本机收听，其他设备继续播放')
  }
})
setupTV()
const root = createRoot(document.getElementById('root')!)
root.render(<App client={client} />)
void client.start()
window.addEventListener('online', () => client.wake())
document.addEventListener('resume', () => client.wake())
observeVisibility(() => {
  if (!roomHidden()) client.wake()
})
window.addEventListener('pagehide', (event) => {
  if (event.persisted) client.pageCached()
  else {
    tvCleanup?.()
    client.dispose()
  }
})
window.addEventListener('pageshow', (event) => {
  if (event.persisted) client.wake()
})
