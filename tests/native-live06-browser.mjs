// Isolated React interaction check. A stub room acknowledges subscriptions
// locally, without contacting a server or starting an application capture.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const result = await build({
  bundle: true,
  write: false,
  outdir: 'artifacts',
  define: { __NEARCAST_NATIVE_PREVIEW__: 'true', 'process.env.NODE_ENV': '"production"' },
  jsx: 'automatic',
  stdin: {
    resolveDir: process.cwd(),
    loader: 'jsx',
    contents: [
      'import {createRoot} from "react-dom/client"',
      'import {RoomContext} from "./client/ui/context.ts"',
      'import {LiveController} from "./client/live/controller.ts"',
      'import {AudioPage} from "./client/ui/live.tsx"',
      'import "./client/ui/base.css"',
      'import "./client/ui/features.css"',
      'import "./client/ui/mobile.css"',
      'const self={id:"listener",name:"本机"}',
      'const entries=[{ownerId:"other",id:"a",label:"客厅电视"},{ownerId:self.id,id:"b",label:"本机测试"}]',
      'const sources=entries.map(s=>({...s,source:"app",listeners:[],centerMs:3000}))',
      'const room={live:sources,members:[self,{id:"other",name:"共享设备"}]}',
      'const info={nativeSync:true,cinema:true}',
      'const view={info,liveDelay:150,liveCenter:3000,clock:{samples:5},sound:{phase:"idle"}}',
      'const live=new LiveController({now:Date.now,send(message){',
      '  if(message.type!=="live.listen")throw new Error("unexpected request")',
      '  queueMicrotask(()=>{',
      '    sources.find(s=>s.id===message.id).listeners=message.enabled?[self.id]:[]',
      '    live.observe(sources,self.id)',
      '  })',
      '  return true',
      '}})',
      'live.observe(sources,self.id)',
      'const client={live,run:task=>task()}',
      'const go=page=>window.testPage=page',
      'const ctx={room,self,client,view,info,go,selectedAddress:""}',
      'createRoot(document.getElementById("root")).render(<RoomContext.Provider value={ctx}><AudioPage/></RoomContext.Provider>)',
    ].join('\n'),
  },
})
const browser = await chromium.launch({
  ...(process.env.NEARCAST_CHROME
    ? { executablePath: process.env.NEARCAST_CHROME }
    : { channel: 'msedge' }),
  headless: true,
  chromiumSandbox: true,
  args: ['--mute-audio', '--disable-background-networking'],
})
try {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: width < 500 })
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(5000)
    await page.route('**/*', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html lang="zh-CN"><div id="root" style="padding:16px"></div></html>',
      }),
    )
    await page.goto('http://127.0.0.1/')
    await page.evaluate(() => {
      window.chrome.webview = { postMessage() {} }
    })
    await page.addStyleTag({ content: result.outputFiles.find((f) => f.path.endsWith('.css')).text })
    await page.addScriptTag({ content: result.outputFiles.find((f) => f.path.endsWith('.js')).text })
    const button = (name) => page.getByRole('button', { name, exact: true })
    const control = page.getByRole('slider', { name: '本机声音补偿' })
    await button('低延迟').click()
    assert.ok(await control.isDisabled())
    await button('收听').click()
    await button('停止收听').waitFor()
    assert.equal(await control.inputValue(), '0')
    assert.ok(await button('本机声音补偿 −50ms').isDisabled())
    for (const [step, value] of [
      ['+50ms', 50],
      ['+1s', 1050],
      ['−50ms', 1000],
      ['−1s', 0],
    ]) {
      await button('本机声音补偿 ' + step).click()
      assert.equal(await control.inputValue(), String(value))
      assert.equal(await page.locator('.live-target strong').innerText(), String(300 + value) + ' ms')
    }
    const gain = page.getByRole('slider', { name: '客厅电视 音量' })
    await gain.fill('0')
    await button('停止收听').click()
    await button('收听').click()
    assert.equal(await gain.inputValue(), '0')
    assert.equal(await page.evaluate(() => localStorage.getItem('nearcast.native.live.fast')), '1')
    assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth))
    if (process.argv.includes('--screenshots'))
      await page.screenshot({
        path: 'artifacts/native-0.7/qa-results/live-' + width + '.png',
        fullPage: true,
      })
    await button('标准同步').click()
    assert.equal(await control.inputValue(), '150')
    await button('停止收听').click()
    await button('邻享观影').click()
    assert.equal(await page.evaluate(() => window.testPage), 'cinema')
    assert.deepEqual(errors, [])
    await page.close()
    console.log('PASS live receiver controls at width', width)
  }
} finally {
  await browser.close()
}
