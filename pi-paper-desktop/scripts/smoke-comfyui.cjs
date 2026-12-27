// Staged Electron, isolated settings and project. Only the local ComfyUI service is simulated.
const assert = require('node:assert/strict')
const { realpathSync, mkdtempSync, mkdirSync } = require('node:fs')
const fs = require('node:fs/promises')
const { serveComfyFixture } = require('../test/fixtures/comfyui-server.cjs')
const os = require('node:os')
const path = require('node:path')
const { app, BrowserWindow, dialog, protocol } = require('electron')
const staged = path.resolve(__dirname, '../dist/app')
const output = process.argv.find(arg => arg.startsWith('--evidence='))?.slice('--evidence='.length)
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vp-comfy-')))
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
async function until(expression) {
  const deadline = Date.now() + 15000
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
async function checkComfyIcon(scope, count = 1) {
  const selector = scope + ' [data-brand="comfyui"] img[src="/provider-icons/comfyui.svg"]'
  await until(`(() => {
    const icons = [...document.querySelectorAll(${JSON.stringify(selector)})]
    return icons.length === ${count} && icons.every(icon => icon.complete && icon.naturalWidth > 0 &&
      icon.getBoundingClientRect().width > 0 && getComputedStyle(icon).filter === 'none')
  })()`)
}
async function checkProgress() {
  const progress = el('.react-flow__node[data-id="first"] .vp-generation-progress--visible')
  const driver = window.webContents.debugger
  const motion = value => driver.sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  })
  driver.attach('1.3')
  try {
    await motion('no-preference')
    await until(`${progress}?.classList.contains('vp-generation-progress--running')`)
    const animations = `${progress}.getAnimations({subtree:true})`
    await until(`${animations}.some(a => a.animationName === 'vp-generation-sweep' && a.playState === 'running')`)
    const phases = await evaluate(`${animations}.filter(a => a.animationName === 'vp-generation-sparkle')
      .map(a => a.effect.getTiming().duration)`)
    assert.equal(new Set(phases).size, 3)
    // Sample the real CSS timeline independently of host refresh rate.
    const sample = time => evaluate(`(() => {
      for (const a of ${animations}) { a.pause(); a.currentTime = ${time} }
      const scan = ${progress}.querySelector('.vp-generation-progress__scan')
      return new DOMMatrix(getComputedStyle(scan).transform).m41
    })()`)
    const left = await sample(700)
    if (output) {
      await sample(870)
      await sleep(350)
      const rect = await evaluate(`(() => {
        const r = ${progress}.getBoundingClientRect()
        return { x: Math.round(r.x) - 12, y: Math.round(r.y) - 12, width: Math.round(r.width) + 24, height: Math.round(r.height) + 24 }
      })()`)
      const image = await window.webContents.capturePage(rect, { stayHidden: true, stayAwake: true })
      await fs.writeFile(path.join(output, 'generation.png'), image.toPNG())
    }
    const right = await sample(1400)
    assert.ok(left < 0 && right > 0, 'white light sweeps left to right')
    await motion('reduce')
    await until(`${animations}.length === 0 && ${progress}.innerText.includes('生成中')`)
  } finally {
    driver.detach()
  }
}
async function capture(name) {
  if (!output) return
  await sleep(350)
  const image = await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })
  await fs.writeFile(path.join(output, name + '.png'), image.resize({ width: 1150 }).toPNG())
}
async function main() {
  if (output) await fs.mkdir(output, { recursive: true })
  const store = require(path.join(staged, 'src/project-store.cjs')).createLocalProjectStore()
  const { project, directory } = await store.createProject(root, '创作画布')
  const params = { title: '第一镜', prompt: '山间云雾', model: 'local-comfyui-image', ratio: '1:1', aspect: '1:1' }
  const node = { id: 'first', type: 'image', x: 0, y: 0, status: 'idle', params }
  await store.saveCanvas({ projectId: project.projectId, canvasId: project.canvasId, expectedVersion: 0, edges: [],
    nodes: [{ id: node.id, type: node.type, width: 360, height: 360, position: { x: 0, y: 0 }, data: { node, params } }] })
  await store.close()
  await fs.writeFile(path.join(profile, 'recent-project.json'), JSON.stringify({ schemaVersion: 1, projectDirectory: directory }))
  await fs.writeFile(path.join(profile, 'ui-settings.json'), JSON.stringify({ schemaVersion: 1, language: 'zh' }))
  const fixture = await serveComfyFixture()
  require(path.join(staged, 'src/main.cjs'))
  await click('a[href="/settings/providers"]')
  const choose = "[...document.querySelectorAll('.provider-config-provider-button')].find(b => b.innerText.includes('ComfyUI'))"
  await until('Boolean(' + choose + ')')
  await evaluate(choose + '.scrollIntoView({block:"center"})')
  await evaluate(choose + '.click()')
  await until("document.querySelector('#comfyui-endpoint')?.value === 'http://127.0.0.1:8188'")
  await checkComfyIcon('.provider-config-provider-button')
  await checkComfyIcon('[data-testid="comfyui-editor"]')
  await click('.vp-theme-toggle')
  await until("document.documentElement.dataset.theme === 'dark'")
  await checkComfyIcon('[data-testid="comfyui-editor"]')
  await evaluate(`(() => { const t = document.querySelector('#comfyui-endpoint')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(t, ${JSON.stringify(fixture.endpoint)})
    t.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await click('.provider-config-footer-actions button:has(svg.lucide-wifi)')
  await until("document.querySelector('#comfyui-checkpoint')?.options.length === 2")
  assert.equal(fixture.submissions.length, 0)
  await click('.provider-config-primary-button')
  await until("Boolean(document.querySelector('.provider-config-saved-badge'))")
  const projectId = JSON.stringify(project.projectId)
  const binding = await evaluate(`window.vibepaperDesktop.marketplace.discoverModels(${projectId}, { modality: 'image' }).then(result => result.bindings.find(m => m.providerId === 'comfyui'))`)
  assert.equal(binding.available, true)
  assert.equal(binding.providerType, 'local')
  assert.ok(!JSON.stringify(binding).includes(fixture.endpoint))
  if (output) {
    await sleep(360)
    const image = await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })
    await fs.writeFile(path.join(output, 'comfyui.png'), image.resize({ width: 1050 }).toPNG())
  }
  await click('#comfy-workflows')
  const source = await fs.readFile(path.resolve(__dirname, '../../examples/comfyui/resize-image-api.json'), 'utf8')
  await evaluate(`(() => {
    const input = document.querySelector('.comfy-library input[type="file"]')
    const dt = new DataTransfer()
    dt.items.add(new File([${JSON.stringify(source)}], '图片缩放.json', {type: 'application/json'}))
    input.files = dt.files
    input.dispatchEvent(new Event('change', {bubbles:true}))
  })()`)
  await click('#comfy-action')
  await until("document.querySelector('#comfy-trusted') && document.querySelector('#comfy-action').disabled")
  await evaluate("document.querySelector('#comfy-trusted').scrollIntoView({block:'end'})")
  await click('#comfy-trusted')
  await capture('workflow-mapping')
  await click('#comfy-action')
  await until("document.querySelector('[data-workflow]')?.innerText.includes('图片缩放')")
  const modelId = await evaluate("document.querySelector('[data-workflow]').dataset.workflow")
  assert.equal(fixture.submissions.length, 0)
  await click('.vp-theme-toggle')
  await evaluate("document.querySelector('.provider-config-scroll-content').scrollTop = 0")
  await capture('workflow-settings')
  await click('a[href="/marketplace"]')
  const back = "[...document.querySelectorAll('button')].find(b => b.innerText.includes('返回画布'))"
  await until('Boolean(' + back + ')')
  await evaluate(back + '.click()')
  await click('.react-flow__node[data-id="first"]')
  await until("document.body.innerText.includes('ComfyUI')")
  if (output && await evaluate("Boolean(document.querySelector('.vp-agent-motion [aria-label=关闭对话]'))")) {
    await click('.vp-agent-motion [aria-label=关闭对话]')
  }
  const picker = '.react-flow__node[data-id="first"] button[aria-expanded]:has([data-brand="comfyui"])'
  await checkComfyIcon(picker)
  await click(picker)
  await checkComfyIcon('.vp-soft-popover[data-open="true"]', 3)
  await click('.vp-soft-popover[data-open="true"] button[title="ComfyUI"]')
  fixture.waiting = true
  await click('button[title="生成"]')
  await checkProgress()
  fixture.waiting = false
  const tasks = 'window.vibepaperDesktop.listTasks(' + projectId + ')'
  await until(tasks + ".then(list => list.length && !['queued','running'].includes(list[0].status))")
  const [task] = await evaluate(tasks)
  assert.equal(task.status, 'succeeded', task.errorMessage || task.errorCode)
  assert.equal(task.providerType, 'local')
  assert.equal(task.modelId, binding.id)
  assert.equal(fixture.submissions.length, 1)
  assert.equal(fixture.submissions[0].prompt['4'].inputs.ckpt_name, 'sd15.safetensors')
  assert.deepEqual(await fs.readFile(path.join(directory, '.vibepaper', 'generated', task.taskId, 'result.png')), fixture.png)
  assert.ok(fixture.submissions[0].prompt['6'].inputs.text.includes('山间云雾'))
  await until(`window.vibepaperDesktop.loadCanvas(${projectId}, ${JSON.stringify(project.canvasId)})
    .then(c => JSON.stringify(c.nodes).includes(${JSON.stringify(task.taskId)}) && JSON.stringify(c.nodes).includes('succeeded'))`)
  await until("!document.querySelector('.vp-generation-progress')")
  const asset = path.join(root, 'input.png')
  await fs.writeFile(asset, fixture.png)
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [asset] })
  await click(picker)
  await click('.vp-soft-popover[data-open="true"] button[title="图片缩放"]')
  await click('[data-testid="comfy-parameters"] summary')
  await click('[aria-label="添加参考媒体"]')
  await until("document.querySelector('.react-flow__node img[src^=\"vibe://app/assets/\"]')")
  await evaluate(`(() => {
    const width = document.querySelector('[data-field="2.width"] input')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(width, '768')
    width.dispatchEvent(new Event('input', {bubbles:true}))
  })()`)
  if (output) {
    await evaluate(`(() => {
      const controls = document.querySelector('[data-testid="comfy-parameters"]')
      const rect = controls.getBoundingClientRect()
      document.querySelector('.react-flow__pane').dispatchEvent(new WheelEvent('wheel', {
        clientX: 180, clientY: 360, deltaY: (rect.top + rect.height / 2 - innerHeight / 2) * 2, bubbles: true, cancelable: true
      }))
    })()`)
    await capture('workflow-node')
  }
  fixture.outputId = '3'
  await click('button[title="生成"]')
  await until(tasks + ".then(list => list.length === 2 && !['queued','running'].includes(list[0].status))")
  const [second] = await evaluate(tasks)
  assert.equal(second.status, 'succeeded', second.errorMessage || second.errorCode)
  assert.equal(second.modelId, modelId)
  assert.equal(fixture.uploads.length, 1)
  assert.equal(fixture.submissions[1].prompt['2'].inputs.width, 768)
  assert.equal(fixture.submissions[1].prompt['1'].inputs.image, fixture.uploads[0].name)
  assert.deepEqual(await fs.readFile(path.join(directory, '.vibepaper', 'generated', second.taskId, 'result.png')), fixture.png)
  await until(`window.vibepaperDesktop.loadCanvas(${projectId}, ${JSON.stringify(project.canvasId)})
    .then(c => JSON.stringify(c.nodes).includes(${JSON.stringify(second.taskId)}) && JSON.stringify(c.nodes).includes('succeeded'))`)
  fixture.close()
  console.log('PASS: ComfyUI built-in, import, workflow controls, project upload, worker, PNG and canvas persistence')
  app.quit()
}
main().catch(error => { console.error(error); app.exit(1) })
