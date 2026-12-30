'use strict'

const node = (id) => document.getElementById(id)
const action = (task, params = {}) => window.chrome.webview.postMessage(JSON.stringify({ task, ...params }))
const icons = 'http://www.w3.org/2000/svg'
const modes = {
  https: ['lock', '首次开房会生成本机证书。其他设备需要核对指纹并信任证书。'],
  http: ['warning', '配对码、文件和媒体可能被同网设备读取或篡改。只在可信网络使用。'],
  local: ['pc', '只在这台电脑上体验。可从「邀请设备」打开另一个访客窗口。'],
}
const roles = [
  ['stereo', '立体声'], ['mono', '单声道'], ['left', '左声道'], ['right', '右声道'],
  ['rear-left', '后左 · 模拟'], ['rear-right', '后右 · 模拟'],
]
let state = { connected: false }
let setup = { enabled: true, routes: [] }
let devices = []
let dirty = false
let toastTimer

function element(tag, className = '', text = '') {
  const result = document.createElement(tag)
  result.className = className
  result.textContent = text
  return result
}
function icon(id) {
  const result = document.createElementNS(icons, 'svg')
  const use = document.createElementNS(icons, 'use')
  use.setAttribute('href', '#' + id)
  result.setAttribute('aria-hidden', 'true')
  result.append(use)
  return result
}
function button(text, label, fn) {
  const result = element('button', '', text)
  result.title = label
  result.setAttribute('aria-label', label)
  result.onclick = fn
  return result
}
function toast(text) {
  clearTimeout(toastTimer)
  node('toast').textContent = text
  node('toast').hidden = false
  toastTimer = setTimeout(() => { node('toast').hidden = true }, 5300)
}
node('toast').onclick = () => { node('toast').hidden = true }

function page(name) {
  for (const key of ['home', 'outputs', 'busy']) node(key).hidden = name !== key
  document.body.classList.toggle('compact', name === 'room')
  node('settingsButton').hidden = name === 'outputs' || name === 'busy'
  node('leave').hidden = name !== 'room'
  node('toast').hidden = true
  window.scrollTo(0, 0)
}
function choose(join) {
  node('hosting').hidden = join
  node('joining').hidden = !join
  node('problem').hidden = true
  node('tabHost').setAttribute('aria-pressed', String(!join))
  node('tabJoin').setAttribute('aria-pressed', String(join))
  if (join) node('address').focus()
}
node('tabHost').onclick = () => choose(false)
node('tabJoin').onclick = () => choose(true)
node('mode').onchange = () => {
  const mode = node('mode').value
  const [symbol, hint] = modes[mode]
  node('modeHint').classList.toggle('warn', mode === 'http')
  node('modeHint').replaceChildren(icon(symbol), element('span', '', hint))
}
node('mode').onchange()
node('hosting').onsubmit = (event) => {
  event.preventDefault()
  action('host', { mode: node('mode').value, port: node('port').valueAsNumber })
}
node('joining').onsubmit = (event) => {
  event.preventDefault()
  action('join', { address: node('address').value.trim() })
}
if (node('forgetHost')) {
  node('forgetHost').onclick = () => action('forget', { address: node('address').value.trim() })
}
for (const control of document.querySelectorAll('[data-command]')) control.onclick = () => action(control.dataset.command)

function updateStatus() {
  node('version').hidden = state.connected
  node('connection').hidden = !state.connected
  node('connection').classList.toggle('insecure', state.mode === 'http' || (state.mode === 'guest' && state.caption.includes('http://')))
  node('addressLabel').textContent = state.caption
  node('addressLabel').title = state.caption
  node('audioSummary').textContent = !state.enabled ? '网页输出' : '音箱组 · ' + state.outputs + ' 路'
  node('leave').querySelector('span').textContent = state.hosting ? '关闭房间' : '断开'
  node('backButton').querySelector('span').textContent = state.connected ? '返回房间' : '返回'
  node('bridgeLabel').textContent = state.active ? state.active + ' 路音源正在输出' : state.bridge ? '已连接房间播放器' : ''
  node('bridgeLabel').classList.toggle('on', !!state.active)
  node('playback').hidden = !(state.connected && state.bridge)
  node('testGroup').querySelector('span').textContent = state.testing ? '停止试听' : '试听音箱组'
}
function markDirty() {
  dirty = true
  node('saveState').textContent = '更改尚未应用'
  node('saveState').className = ''
}
const previousRoutes = new Map()
function initialRoute(key, name) {
  return { role: 'stereo', volume: 100, delay: 0, ...previousRoutes.get(key), key, name }
}
function toggle(key, name, selected) {
  for (const route of setup.routes) previousRoutes.set(route.key, { ...route })
  if (!selected) {
    setup.routes = setup.routes.filter((route) => route.key !== key)
    if (!setup.routes.length) setup.routes = [initialRoute('default', '系统默认')]
  } else if (key === 'default') {
    setup.routes = [initialRoute('default', '系统默认')]
  } else {
    if (setup.routes.length >= 8) { toast('最多可同时选择 8 台音箱。'); return render() }
    setup.routes = setup.routes.filter((route) => route.key !== 'default')
    setup.routes.push(initialRoute(key, name))
  }
  markDirty()
  render(key)
}
function controls(route, disabled) {
  const group = element('div', 'controls')
  const channel = element('label', '', '声道')
  const selector = element('select')
  selector.setAttribute('aria-label', route.name + ' 声道')
  for (const [id, label] of roles) selector.add(new Option(label, id, false, id === route.role))
  selector.disabled = disabled
  selector.onchange = () => { route.role = selector.value; markDirty() }
  channel.append(selector)
  const volume = element('label', 'volume')
  const top = element('div', '', '音量')
  const percent = element('span', '', route.volume + '%')
  top.append(percent)
  const slider = element('input')
  slider.type = 'range'
  slider.min = 0
  slider.max = 100
  slider.value = route.volume
  slider.setAttribute('aria-label', route.name + ' 音量')
  slider.disabled = disabled
  slider.oninput = () => {
    route.volume = slider.valueAsNumber
    percent.textContent = route.volume + '%'
    markDirty()
  }
  volume.append(top, slider)
  const delay = element('div', 'compensate', '延时微调（毫秒）')
  const steps = element('div', 'adjust')
  const stepButtons = []
  function update() {
    stepButtons[2].textContent = (route.delay > 0 ? '+' : '') + route.delay
    stepButtons[2].setAttribute('aria-label', route.name + ' 当前延时 ' + route.delay + ' 毫秒，点击归零')
    stepButtons[0].disabled = stepButtons[1].disabled = disabled || route.delay === -1000
    stepButtons[3].disabled = stepButtons[4].disabled = disabled || route.delay === 1000
  }
  for (const delta of [-1000, -50, 0, 50, 1000]) {
    const label = delta === 0 ? '归零' : (delta < 0 ? '提前 ' : '延后 ') + Math.abs(delta) + ' 毫秒'
    const control = button((delta > 0 ? '+' : '') + (Math.abs(delta) === 1000 ? delta / 1000 + 's' : delta), route.name + ' ' + label, () => {
      route.delay = delta === 0 ? 0 : Math.max(-1000, Math.min(1000, route.delay + delta))
      update()
      markDirty()
    })
    control.disabled = disabled
    stepButtons.push(control)
    steps.append(control)
  }
  update()
  delay.append(steps)
  group.append(channel, volume, delay)
  return group
}
function deviceRow(device, index) {
  const current = setup.routes.find((item) => item.key === device.key)
  const row = element('article', 'device' + (current ? ' selected' : ''))
  const head = element('div', 'deviceName')
  const title = element('label', 'name')
  const checkbox = element('input')
  checkbox.type = 'checkbox'
  checkbox.checked = !!current
  checkbox.id = 'pick' + index
  checkbox.setAttribute('aria-label', device.name)
  checkbox.disabled = !setup.enabled
  checkbox.onchange = () => toggle(device.key, device.name, checkbox.checked)
  title.append(checkbox, icon('speaker'), element('span', '', device.name))
  head.append(title)
  if (device.offline) head.append(element('span', 'tag offline', '已断开'))
  else if (device.primary) head.append(element('span', 'tag', '当前默认'))
  if (current && setup.routes.length > 1) head.append(element('span', 'tag', '第 ' + (setup.routes.indexOf(current) + 1) + ' 路'))
  if (current && setup.enabled && !device.offline) {
    const listen = button('试听', '试听 ' + device.name, () => action('test', { enabled: true, routes: [current] }))
    listen.className = 'listen'
    listen.prepend(icon('sound'))
    head.append(listen)
  }
  row.append(head)
  if (current) row.append(controls(current, !setup.enabled || !!device.offline))
  return row
}
function render(focus) {
  const count = setup.routes.length
  const primary = devices.find((item) => item.primary)
  const defaultName = '系统默认' + (primary ? ' · ' + primary.name : '')
  const rows = [{ key: 'default', name: defaultName }, ...devices]
  for (const route of setup.routes) {
    if (!rows.some((row) => row.key === route.key)) rows.push({ key: route.key, name: route.name, offline: true })
  }
  const offline = rows.some((row) => row.offline)
  node('deviceList').replaceChildren(...rows.map(deviceRow))
  node('deviceList').setAttribute('aria-disabled', String(!setup.enabled))
  node('enabled').checked = setup.enabled
  node('deviceCount').textContent = setup.enabled ? '已选 ' + count + ' 路 · 最多 8 路' : '网页播放'
  node('description').textContent = setup.enabled
    ? '对本机的播放列表、应用声音和支持的投屏声音生效。选择具体设备后，将取消系统默认。'
    : '当前使用房间网页的默认播放方式。重新打开开关可恢复音箱组。'
  node('presetArea').hidden = !setup.enabled
  node('presetHelp').textContent = count === 2
    ? '按勾选顺序分为左、右声道。'
    : count === 4 ? '按勾选顺序分为前左、前右、后左、后右。' : '选择两台或四台设备，可按勾选顺序快速分配声道。'
  document.querySelector('[data-preset="pair"]').disabled = count !== 2
  document.querySelector('[data-preset="surround"]').disabled = count !== 4
  node('testGroup').disabled = !setup.enabled || offline
  node('save').disabled = setup.enabled && offline
  if (focus) node('pick' + rows.findIndex((row) => row.key === focus))?.focus({ preventScroll: true })
}
for (const control of document.querySelectorAll('[data-preset]')) control.onclick = () => {
  const preset = control.dataset.preset
  const channels = ['left', 'right', 'rear-left', 'rear-right']
  setup.routes.forEach((item, i) => { item.role = preset === 'stereo' ? 'stereo' : channels[i] })
  markDirty()
  render()
}
node('enabled').onchange = () => { setup.enabled = node('enabled').checked; markDirty(); render() }
node('testGroup').onclick = () => action('test', setup)
node('save').onclick = () => action('save', setup)
node('backButton').onclick = () => {
  if (!dirty || confirm('音箱组尚未应用更改。放弃本次更改并返回？')) action('back')
}
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !node('outputs').hidden) node('backButton').click()
})
window.chrome.webview.addEventListener('message', ({ data }) => {
  switch (data.type) {
    case 'home':
      page('home')
      node('problem').hidden = !data.error
      node('problem').textContent = data.error
      break
    case 'busy':
      page('busy')
      node('busyText').textContent = data.text
      break
    case 'room':
      page('room')
      break
    case 'settings':
      page('outputs')
      setup = data.settings
      dirty = false
      node('saveState').className = ''
      node('saveState').textContent = '设置仅保存在这台电脑上'
      break
    case 'devices':
      devices = data.devices
      node('noDevices').hidden = devices.length > 0
      node('noDevices').textContent = data.failed
        ? '暂时无法读取 Windows 输出设备。请检查系统声音设置，或关闭 Windows 输出使用网页播放。'
        : '尚未发现可用音箱。请在 Windows 连接设备后刷新。'
      render()
      break
    case 'saved':
      setup = data.settings
      dirty = false
      node('saveState').className = 'on'
      node('saveState').textContent = setup.enabled ? '已应用 ' + setup.routes.length + ' 路本机输出' : '已切换为网页播放'
      render()
      break
    case 'status': state = data; updateStatus(); break
    case 'notice': toast(data.text); break
  }
})
