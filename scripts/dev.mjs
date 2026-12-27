import { buildClient } from './build.mjs'
import { spawn } from 'node:child_process'
import { watch } from 'node:fs'
import { cp } from 'node:fs/promises'

const bundle = await buildClient(true)
const assets = watch('public', () => {
  void cp('public', 'dist', { recursive: true })
})
const server = spawn(process.execPath, ['--watch', 'server/main.ts', ...process.argv.slice(2)], {
  stdio: 'inherit',
})
const stop = () => server.kill('SIGTERM')
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
server.once('exit', async (code) => {
  assets.close()
  await bundle.dispose()
  process.exitCode = code ?? 0
})
