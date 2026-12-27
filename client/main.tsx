import { createRoot } from 'react-dom/client'
import { Nearcast } from './controller.ts'
import { App } from './ui/shell.tsx'
import './ui/base.css'
import './ui/space.css'
import './ui/features.css'
import './ui/playlist.css'
import './ui/mobile.css'

const client = new Nearcast()
const root = createRoot(document.getElementById('root')!)
root.render(<App client={client} />)
void client.start()
window.addEventListener('online', () => client.wake())
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) client.wake()
})
window.addEventListener('pagehide', () => client.dispose(), { once: true })
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload()
})
