// Run after staging. Real Electron UI and worker, isolated profile, loopback transport only.
const assert = require('node:assert/strict')
const { realpathSync, mkdtempSync, mkdirSync } = require('node:fs')
const fs = require('node:fs/promises')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { app, BrowserWindow, dialog, protocol } = require('electron')
const staged = path.resolve(__dirname, '../dist/app')
const output = process.argv.find(arg => arg.startsWith('--evidence='))?.slice('--evidence='.length)
const speech = process.argv.find(arg => arg.startsWith('--speech='))?.slice('--speech='.length)
// Never use a physical microphone, even when optional test audio is omitted.
app.commandLine.appendSwitch('use-fake-device-for-media-stream')
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vp-composer-')))
const profile = path.join(root, 'profile')
mkdirSync(profile)
app.commandLine.appendSwitch('user-data-dir', profile)
app.setPath('userData', profile)
Object.defineProperty(app, 'isPackaged', { value: true })
protocol.registerSchemesAsPrivileged([{ scheme: 'vibe', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }])
protocol.registerSchemesAsPrivileged = () => {}
BrowserWindow.prototype.show = function () {}
dialog.showErrorBox = (title, message) => { console.error(title, message); app.exit(1) }
let window
app.on('browser-window-created', (_event, host) => { window = host; host.webContents.setBackgroundThrottling(false) })
const evaluate = code => window.webContents.executeJavaScript(code)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const el = selector => `document.querySelector(${JSON.stringify(selector)})`
async function until(expression, timeout = 15000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (window && !window.webContents.isLoading() && await evaluate(expression).catch(() => false)) return
    await sleep(80)
  }
  throw new Error('Missing ' + expression + '\n' + await evaluate('document.body.innerText.slice(-600)'))
}
async function click(selector) {
  await until(`Boolean(${el(selector)}) && !${el(selector)}.disabled && !${el(selector)}.closest('[inert]')`)
  await evaluate(el(selector) + '.click()')
}
async function pointer(type, x, y) {
  const driver = window.webContents.debugger
  if (!driver.isAttached()) driver.attach('1.3')
  await driver.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left',
    buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
}
function center(selector) {
  return evaluate(`(() => {
    const r = ${el(selector)}.getBoundingClientRect()
    return {x: r.x + r.width / 2, y: r.y + r.height / 2}
  })()`)
}
async function pointerClick(selector) {
  const { x, y } = await center(selector)
  await pointer('mousePressed', x, y)
  await pointer('mouseReleased', x, y)
}
async function checkPanel(width) {
  const panel = el('.vp-agent-motion')
  const { x, delta } = await evaluate(`(() => {
    const handle = ${panel}.querySelector('[role=separator]').getBoundingClientRect()
    return {x: handle.x + handle.width / 2, delta: ${panel}.getBoundingClientRect().width - ${width}}
  })()`)
  if (delta) {
    await pointer('mousePressed', x, 155)
    await pointer('mouseMoved', x + delta, 155)
    await pointer('mouseReleased', x + delta, 155)
  }
  await until(`${panel}.getBoundingClientRect().width === ${width}`)
  assert.equal(await evaluate(`(() => {
    const buttons = [...document.querySelectorAll('.vp-agent-tools > button')]
    const panel = ${panel}.getBoundingClientRect()
    return buttons.length === 7 && buttons.every(button => {
      const r = button.getBoundingClientRect()
      return r.left >= panel.left && r.right <= panel.right && [r.left + 5, r.right - 5].every(x =>
        button.contains(document.elementFromPoint(x, r.y + r.height / 2)))
    })
  })()`), true, 'toolbar hit targets at ' + width)
}
async function capture(name, height = 240, fromTop = false) {
  if (!output) return
  await sleep(340)
  const rect = await evaluate(`(() => {
    const panel = document.querySelector('.vp-agent-motion').getBoundingClientRect()
    return {x: Math.round(panel.left), y: ${fromTop} ? 0 : innerHeight - ${height}, width: Math.round(panel.width), height: ${height}}
  })()`)
  const image = await window.webContents.capturePage(rect, { stayHidden: true, stayAwake: true })
  await fs.writeFile(path.join(output, name + '.png'), image.toPNG())
}
async function checkIcons(theme) {
  await until("Boolean(document.querySelector('button[title=Agent] [data-agent-cat]')) && Boolean(document.querySelector('[data-testid=desktop-agent-header] [data-agent-cat]'))")
  if (!output) return
  await sleep(340)
  const rect = await evaluate('({x: innerWidth - 680, y: 0, width: 680, height: 108})')
  const image = await window.webContents.capturePage(rect, { stayHidden: true, stayAwake: true })
  await fs.writeFile(path.join(output, 'cats-' + theme + '.png'), image.toPNG())
}

async function main() {
  if (output) await fs.mkdir(output, { recursive: true })
  const store = require(path.join(staged, 'src/project-store.cjs')).createLocalProjectStore()
  const { project, directory } = await store.createProject(root, '创作画布')
  const params = { title: '第一镜', content: '产品特写' }
  const node = { id: 'first', type: 'text', x: 0, y: 0, status: 'idle', params }
  await store.saveCanvas({ projectId: project.projectId, canvasId: project.canvasId, expectedVersion: 0, edges: [],
    nodes: [{ id: node.id, type: node.type, width: 200, height: 120, position: { x: 0, y: 0 }, data: { node, params } }] })
  await store.close()
  await fs.writeFile(path.join(profile, 'recent-project.json'), JSON.stringify({ schemaVersion: 1, projectDirectory: directory }))
  await fs.writeFile(path.join(profile, 'ui-settings.json'), JSON.stringify({ schemaVersion: 1, language: 'zh' }))
  const requests = []
  let reply
  const readyToReply = new Promise(resolve => { reply = resolve })
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const request = JSON.parse(Buffer.concat(chunks).toString())
    requests.push({ model: request.model, level: request.reasoning_effort })
    await readyToReply
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id: 'local-test', object: 'chat.completion.chunk',
      created: 1, model: request.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    send({ role: 'assistant', content: '本地界面验收完成' }, null)
    send({}, 'stop')
    res.end('data: [DONE]\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${server.address().port}/v1`
  const settings = require(path.join(staged, 'src/provider-settings.cjs'))
  const createSettings = settings.createProviderSettings
  const order = ['gemini-3.8-flash', 'claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-6-sol', 'grok-4.7', 'deepseek-flash']
  settings.createProviderSettings = (...args) => {
    const original = createSettings(...args)
    return { ...original,
      snapshot: async () => {
        const data = await original.snapshot()
        const models = order.map(id => ({ ...data.models.find(m => m.apiModelId === id), enabled: true }))
        return { models, providers: data.providers }
      },
      resolve: async (providerId, id) => {
        const { apiModelId } = (await original.snapshot()).models.find(m => m.id === id)
        return { providerId, apiModelId, apiKey: 'local-test', credentials: {}, endpoint }
      },
    }
  }
  const mediaPath = require.resolve(path.join(staged, 'dist/pi-official-media.cjs'))
  const media = require(mediaPath)
  require.cache[mediaPath].exports = { ...media,
    resolveOfficialTextModel: input => ({ model: {
      id: input.modelId, name: input.modelId, provider: input.providerId, baseUrl: endpoint,
      api: 'openai-completions', compat: { supportsReasoningEffort: true }, reasoning: true, input: ['text'],
      contextWindow: 128000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } }),
  }
  require(path.join(staged, 'src/main.cjs'))
  await click('a[href="/marketplace"]')
  const back = "[...document.querySelectorAll('button')].find(b => b.innerText.includes('返回画布'))"
  await until(`Boolean(${back})`)
  await evaluate(back + '.click()')
  const mode = '.vp-agent-tools [data-agent-composer-control=mode]'
  const model = '.vp-agent-tools [data-agent-composer-control=model]'
  const slider = '.vp-effort input'
  const list = '.vp-model-choices'
  const footer = '.vp-agent-tools'
  const current = '.vp-model-current'
  const brand = name => `.vp-model-choice:has([data-brand="${name}"])`
  await until(`Boolean(${el(model + ' [data-brand=google]')})`)
  await click('.vp-theme-toggle')
  await until("document.documentElement.dataset.theme === 'dark'")
  await until("document.querySelector('.vp-agent-motion').getBoundingClientRect().width === 380")
  await checkPanel(380)
  await checkIcons('dark')
  await capture('input')
  await checkPanel(300)
  await pointerClick(model)
  await until(`${el(slider)}?.max === '3'`)
  await capture('narrow')
  await pointerClick(model)
  await checkPanel(380)
  await pointerClick(mode)
  await until("document.querySelectorAll('[data-menu=mode] [role=menuitemradio]').length === 2")
  await capture('mode')
  await pointerClick('[data-menu=mode] button:nth-child(2)')
  await until(`${el(mode)}.innerText === '创造'`)
  await click(mode)
  await click('[data-menu=mode] button:first-child')
  await until(`${el(mode)}.innerText === '普通'`)
  await click(model)
  await until(`${el(slider)}?.max === '3'`)
  await capture('effort')
  const rail = await evaluate(`${el(slider)}.getBoundingClientRect().toJSON()`)
  const x = fraction => rail.x + 12 + (rail.width - 24) * fraction
  const y = rail.y + rail.height / 2
  await pointer('mousePressed', x(0), y)
  await pointer('mouseMoved', x(.76), y)
  await until("document.querySelector('.vp-effort')?.dataset.dragging === 'true'")
  assert.ok(Math.abs((await center('.vp-effort-thumb')).x - x(.76)) < 2)
  await capture('effort-drag')
  await pointer('mouseReleased', x(.76), y)
  await until(`${el(slider)}.value === '2' && document.querySelector('.vp-effort').dataset.dragging === 'false'`)
  await until(`Math.abs(${el('.vp-effort-thumb')}.getBoundingClientRect().x + 12 - ${x(2 / 3)}) < 1`)
  await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 })
  await until(`${el(slider)}.value === '0'`)
  await click(current)
  await until(`${el(list)}?.querySelectorAll('.vp-model-choice').length === ${order.length}`)
  const third = '.vp-model-choice:nth-child(3)'
  await window.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await center(third) })
  await until(`${el(third)}.matches(':hover')`)
  assert.equal(await evaluate(`${el(third)}.getAttribute('aria-checked')`), 'false')
  await capture('models', 420)
  await click('.vp-composer-menu-heading button')
  await until(`Boolean(${el(slider)})`)
  await click(current)
  await click(brand('deepseek'))
  await until(`Boolean(${el(model + ' [data-brand=deepseek]')})`)
  await click(model)
  await until("Boolean(document.querySelector('.vp-effort-fixed'))")
  assert.equal(await evaluate(`Boolean(${el(slider)})`), false)
  await click(current)
  await click(brand('xai'))
  await until(`Boolean(${el(model + ' [data-brand=xai]')})`)
  await click(model)
  await click(current)
  await capture('brands-dark', 420)
  await click(model)
  await click('.vp-theme-toggle')
  await until("document.documentElement.dataset.theme === 'light'")
  await checkIcons('light')
  await click(model)
  await click(current)
  await capture('brands-light', 420)
  await click(brand('openai'))
  await until(`Boolean(${el(model + ' [data-brand=openai]')})`)
  const mic = '[data-agent-composer-control=dictation]'
  const field = el('.vp-agent-textarea')
  const external = []
  window.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
    const remote = new URL(details.url).hostname !== '127.0.0.1'
    if (remote) external.push(details.resourceType)
    callback({ cancel: remote })
  })
  await pointerClick('.vp-agent-textarea')
  await window.webContents.debugger.sendCommand('Input.insertText', { text: '原草稿 ' })
  await pointerClick(mic)
  await until(`${el(mic)}.getAttribute('aria-pressed') === 'true' && ${field}.readOnly`)
  await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await until(`!${field}.readOnly && ${field}.value === '原草稿 '`)
  await evaluate(`navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('', 'NotAllowedError') }; true`)
  await pointerClick(mic)
  await until(`document.querySelector('.vp-agent-scope [role=alert]')?.innerText.includes('麦克风') && !${field}.readOnly`)
  assert.equal(await evaluate(field + '.value'), '原草稿 ')
  await click('.vp-agent-scope button')
  if (speech) {
    // Feed a synthesized Chinese phrase into a real MediaRecorder. The sandboxed
    // audio service cannot directly open arbitrary WAV files on macOS.
    const wav = (await fs.readFile(speech)).toString('base64')
    await evaluate(`(async () => {
      const context = new AudioContext()
      const source = context.createBufferSource()
      source.buffer = await context.decodeAudioData(Uint8Array.from(atob('${wav}'), ch => ch.charCodeAt(0)).buffer)
      const sink = context.createMediaStreamDestination()
      source.connect(sink)
      navigator.mediaDevices.getUserMedia = async () => {
        await context.resume()
        source.start(context.currentTime + 0.15)
        return sink.stream
      }
      window.testStream = sink.stream
    })()`)
    await pointerClick(mic)
    await until(`${el(mic)}.getAttribute('aria-pressed') === 'true'`)
    await sleep(3500)
    await capture('recording')
    await pointerClick(mic)
    await until(`!${field}.readOnly`, 95000)
    const value = await evaluate(field + '.value')
    assert.equal(await evaluate('window.testStream.getTracks()[0].readyState'), 'ended')
    assert.match(value, /^原草稿 .+/, await evaluate("document.querySelector('.vp-agent-scope').innerText"))
    assert.match(value, /小[貓猫]/)
    await capture('dictated')
    console.log('Synthetic speech transcript:', value)
  }
  assert.deepEqual(external, [], 'dictation must not contact an external server')
  assert.equal(requests.length, 0)
  await pointerClick('.vp-agent-textarea')
  await evaluate(field + '.select()')
  await window.webContents.debugger.sendCommand('Input.insertText', { text: '参考 @' })
  await until("document.querySelector('[data-menu=mention] button')?.innerText.includes('第一镜')")
  await click('[data-menu=mention] button')
  await until("document.activeElement.matches('.vp-agent-textarea') && document.activeElement.value === '参考 ' && Boolean(document.querySelector('button[aria-label=移除参考]'))")
  await click('[data-agent-header-control=skills]')
  await click('button[aria-label=返回对话]')
  await until(`${field}?.value === '参考 ' && Boolean(document.querySelector('button[aria-label=移除参考]'))`)
  await click('[data-agent-header-control=skills]')
  await click('button[title="新建 Skill"]')
  await until("Boolean(document.querySelector('.vp-agent-motion textarea'))")
  await click('button[aria-label=返回对话]')
  await until(`${field}?.value === '参考 ' && Boolean(document.querySelector('button[aria-label=移除参考]'))`)
  await click('button[aria-label=移除参考]')
  await until("!document.querySelector('button[aria-label=移除参考]')")
  await click('.vp-agent-tools [data-agent-composer-control=preferences]')
  await click('.vp-composer-menu [data-agent-composer-control=role]')
  await click('[data-menu=roles] [role=menuitemradio]')
  await click('.vp-agent-tools [data-agent-composer-control=skill]')
  await until("document.querySelector('[data-menu=attachments]')?.innerText.includes('添加 Skill')")
  await click(model)
  await until(`Boolean(${el(slider)})`)
  await evaluate(`(() => { const s = ${el(slider)}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(s, '3')
    s.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await until(`${el(slider)}?.getAttribute('aria-valuetext') === '高'`)
  await capture('effort-light')
  await click(model)
  await evaluate(`(() => { const t = document.querySelector('.vp-agent-textarea')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, '你好')
    t.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await click(footer + ' button[type=submit]')
  await until("document.querySelector('[data-agent-message=user]')?.innerText === '你好' && Boolean(document.querySelector('.vp-agent-wait img'))")
  await until("document.querySelector('[data-agent-message=user] > div').getAnimations().length === 1")
  await sleep(550)
  await until("document.querySelector('.vp-agent-wait img')?.getAnimations().length === 1")
  assert.equal(await evaluate("document.querySelectorAll('[data-agent-message=user]').length"), 1)
  await capture('waiting', 292, true)
  await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await until("document.querySelector('.vp-agent-wait').getAnimations({subtree:true}).length === 0")
  reply()
  await until("document.body.innerText.includes('本地界面验收完成')")
  await until("!document.querySelector('.vp-agent-wait') && Boolean(document.querySelector('[data-agent-composer-control=send]'))")
  await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] })
  await click('[data-agent-header-control=skills]')
  await click('button[aria-label=返回对话]')
  await until("document.querySelector('[data-agent-message=user]')?.innerText === '你好'")
  assert.equal(await evaluate("document.querySelector('[data-agent-message=user] > div').getAnimations().length"), 0, 'restored history should not replay')
  assert.deepEqual(requests, [{ model: 'gpt-6-sol', level: 'high' }])
  assert.deepEqual(await evaluate(`window.vibepaperDesktop.listTasks(${JSON.stringify(project.projectId)})`), [])
  server.close()
  console.log('PASS: 300px/380px controls, modes, models, cats, dictation, Skills return, draft, references and reply motion. High effort reached loopback, no generation.')
  app.quit()
}
main().catch(error => { console.error(error); app.exit(1) })
