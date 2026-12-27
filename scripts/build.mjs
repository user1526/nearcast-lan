import { build, context } from 'esbuild'
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, rm } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

export async function buildClient(watch = false) {
  await mkdir(root + 'dist', { recursive: true })
  await cp(root + 'public', root + 'dist', { recursive: true })
  const { version } = JSON.parse(await readFile(root + 'package.json', 'utf8'))
  const apk = root + 'release/Nearcast-Android-' + version + '.apk'
  if (existsSync(apk)) await cp(apk, root + 'dist/nearcast-android.apk')
  else await rm(root + 'dist/nearcast-android.apk', { force: true })
  const options = {
    absWorkingDir: root,
    entryPoints: { app: 'client/main.tsx' },
    outdir: 'dist',
    bundle: true,
    target: ['es2022', 'safari16', 'ios16'],
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
    metafile: true,
    minify: !watch,
    sourcemap: watch ? 'inline' : false,
    define: { 'process.env.NODE_ENV': JSON.stringify(watch ? 'development' : 'production') },
    logLevel: 'info',
    legalComments: 'eof',
  }
  if (watch) {
    const client = await context(options)
    await client.rebuild()
    await client.watch()
    return client
  }
  return build(options)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await buildClient()
