// Never target a user's device. Both imported suites enforce QA AVDs and private ADB ports.
if (!process.argv.includes('--qa'))
  throw new Error('Preview tests require --qa and the disposable emulators')
if (process.argv.includes('--prepare-https')) throw new Error('Never provision a CA for preview tests')
globalThis.__NEARCAST_NATIVE_PREVIEW__ = true
if (process.argv.includes('--sender')) await import('./device.mjs')
else await import('./receiver-device.mjs')
