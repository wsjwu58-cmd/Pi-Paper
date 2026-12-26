// Run with this project's Electron after building the renderer and Agent worker.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { app, BrowserWindow, dialog, ipcMain, protocol } = require('electron')
const staged = process.argv.includes('--staged')
const resources = process.argv.find(arg => arg.startsWith('--resources='))?.slice('--resources='.length)
const appRoot = resources ? path.resolve(resources) : path.join(__dirname, staged ? '../dist/app' : '..')
if (staged || resources) Object.defineProperty(app, 'isPackaged', { value: true })

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-paper-marketplace-')))
const profile = path.join(root, 'profile')
fs.mkdirSync(profile)
app.commandLine.appendSwitch('user-data-dir', profile)
app.setPath('userData', profile)
protocol.registerSchemesAsPrivileged([{ scheme: 'vibe', privileges: {
  standard: true, secure: true, supportFetchAPI: true, stream: true,
} }])
protocol.registerSchemesAsPrivileged = () => {}
BrowserWindow.prototype.show = function () {}
dialog.showErrorBox = (title, message) => { console.error(title, message); app.exit(1) }
const { createLocalProjectStore } = require(path.join(appRoot, 'src/project-store.cjs'))
let window
app.on('browser-window-created', (_event, host) => {
  window = host
  host.webContents.setBackgroundThrottling(false)
})
function evaluate(code) {
  return window.webContents.executeJavaScript(code)
}
async function until(expression) {
  const deadline = Date.now() + 25000
  while (Date.now() < deadline) {
    if (window && !window.webContents.isLoading() && await evaluate(expression).catch(() => false)) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Missing: ${expression}\n${window ? await evaluate('document.body.innerText').catch(() => '') : 'No window'}`)
}
async function clickButton(label) {
  const lookup = `Array.from(document.querySelectorAll('button')).find(el => !el.disabled && (el.innerText.includes(${JSON.stringify(label)}) || el.title === ${JSON.stringify(label)}))`
  await until(lookup + ' !== undefined')
  await evaluate(lookup + '.click()')
}
async function selectComponents(components) {
  const names = components.map(component => component.name)
  const expected = JSON.stringify(names)
  const boxes = "Array.from(document.querySelectorAll('input[type=checkbox][aria-label^=\"选择组件 \"]'))"
  const hasTargets = `${expected}.every(name => ${boxes}.some(box => box.getAttribute('aria-label') === '选择组件 ' + name && !box.disabled))`
  try {
    await until(hasTargets)
  } catch (error) {
    const diagnostic = await evaluate(`({
      page: document.querySelector('h1')?.innerText,
      total: ${boxes}.length,
      enabled: ${boxes}.filter(box => !box.disabled).length,
      labels: ${boxes}.map(box => box.getAttribute('aria-label')),
      cards: Array.from(document.querySelectorAll('span.font-semibold')).map(span => span.innerText.trim()).filter(Boolean),
    })`).catch(() => null)
    throw new Error(`Component selection unavailable: ${JSON.stringify({ expected: names, diagnostic })}`, { cause: error })
  }
  await evaluate(`(() => {
    for (const name of ${expected}) {
      const box = ${boxes}.find(item => item.getAttribute('aria-label') === '选择组件 ' + name)
      if (!box || box.disabled) throw new Error('COMPONENT_SELECTION_MISSING')
      if (!box.checked) box.click()
    }
  })()`)
  await until(`${expected}.every(name => ${boxes}.some(box => box.getAttribute('aria-label') === '选择组件 ' + name && box.checked))`)
}
async function captureIfRequested(option = '--screenshot=') {
  const output = process.argv.find(arg => arg.startsWith(option))
  if (!output) return
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const image = await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })
  const destination = path.resolve(output.slice(option.length))
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  const snapshot = process.argv.includes('--theme') ? image.resize({ width: 1050 }) : image
  fs.writeFileSync(destination, snapshot.toPNG())
}
// Deterministic, offline fixtures for the two hub pages. Never refresh GitHub or start a task.
async function checkAppearance() {
  const tasks = ['failed', 'succeeded', 'queued', 'running', 'cancelled'].map((status, index) => ({
    taskId: String(index), createdAt: Date.now() - index * 60000, modality: 'text', providerType: 'local',
    status, errorMessage: status === 'failed' ? '连接超时，请稍后重试' : undefined,
  }))
  function fixture(channel, handler) {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, handler)
  }
  fixture('desktop:task:search', () => ({ items: tasks, total: tasks.length }))
  fixture('desktop:marketplace:online-cached', () => ({ repository: 'Pi-Paper', branch: 'local', commit: 'preview',
    entries: ['场景构图灵感', '访谈双机位'].map((name, i) => ({
      name, id: String(i), author: 'Pi-Paper', version: '1.0.0', compatible: true, unsupportedComponents: [],
      target: { minVersion: '0.1.0', maxVersion: '0.1.99999' }, size: 1024, sha256: 'a'.repeat(64),
      description: i ? '在导演台安排双机位，预览走位和运镜。' : '两个可编辑的图片构图提示词预设。',
    })),
  }))
  await evaluate("document.querySelector('.vp-theme-toggle').click()")
  await until("document.documentElement.dataset.theme === 'dark'")
  await evaluate("document.querySelector('a[href=\"/history\"]').click()")
  await until("document.querySelectorAll('tbody tr').length === 5")
  for (const selector of ['thead', 'tbody tr span.rounded-full', 'tbody tr .text-red-500']) {
    await verifyColors(selector)
  }
  await captureIfRequested('--history=')
  await evaluate("document.querySelector('a[href=\"/marketplace\"]').click()")
  await until("document.querySelectorAll('section article').length === 2")
  for (const selector of ['section:has(article)', 'section article', 'section article h3', 'section article p']) {
    await verifyColors(selector)
  }
  await captureIfRequested('--market=')
  await evaluate("document.querySelector('.vp-theme-toggle').click()")
  await until("document.documentElement.dataset.theme === 'light'")
  await verifyColors('section:has(article)', false)
  console.log('PASS: history and marketplace panels, headings, badges and captions')
  app.quit()
}
async function verifyColors(selector, dark = true) {
  const [bg, fg] = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    const color = getComputedStyle(el).color
    let parent = el
    while (getComputedStyle(parent).backgroundColor === 'rgba(0, 0, 0, 0)') parent = parent.parentElement
    return [getComputedStyle(parent).backgroundColor, color]
  })()`)
  const luminance = rgb => rgb.match(/\d+/g).slice(0, 3).reduce((sum, value, i) => {
    const c = Number(value) / 255
    return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  }, 0)
  const a = luminance(bg), b = luminance(fg)
  assert.equal(a < 0.2, dark, selector + ' ' + bg)
  assert.ok((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5, selector + ' ' + fg + ' on ' + bg)
}
async function main() {
  const store = createLocalProjectStore()
  const { project, directory } = await store.createProject(root, 'Marketplace smoke')
  await store.close()
  const skillFile = path.join(root, 'SKILL.md')
  fs.writeFileSync(skillFile, '---\nname: smoke-storyboard\ndescription: Write a short storyboard brief.\n---\n\nWrite one sentence for each shot.\n')
  dialog.showOpenDialog = async (_host, options) => {
    if (options.title === '导入独立 Pi Skill') return { canceled: false, filePaths: [skillFile] }
    return { canceled: true, filePaths: [] }
  }
  fs.writeFileSync(path.join(profile, 'recent-project.json'), JSON.stringify({ schemaVersion: 1, projectDirectory: directory }))
  fs.writeFileSync(path.join(profile, 'ui-settings.json'), JSON.stringify({ schemaVersion: 1, language: 'zh' }))
  require(path.join(appRoot, 'src/main.cjs'))
  await until(`document.querySelector('a[href="/marketplace"]') !== null`)
  if (process.argv.includes('--theme')) return checkAppearance()
  await evaluate(`document.querySelector('a[href="/marketplace"]').click()`)
  await clickButton('导入独立 Skill')
  await until("document.querySelector('h1')?.innerText === 'smoke-storyboard'")
  await clickButton('返回插件市场')
  if (process.argv.includes('--online')) {
    await clickButton('刷新在线目录')
    await clickButton('下载并导入')
    await until("document.querySelector('h1')?.innerText === '场景构图灵感'")
    await clickButton('返回插件市场')
  }
  await clickButton('MCP 与本地工具连接')
  await selectComponents(require(path.join(appRoot, 'src/marketplace-connector-example.cjs')).components)
  await clickButton('安装所选组件')
  await clickButton('开启')
  await until("document.body.innerText.includes('已开启全部权限')")
  const mcp = await evaluate('window.vibepaperDesktop.getMcpState()')
  assert.equal(mcp.enabled, true)
  assert.equal(mcp.clients.length, 1)
  for (const permission of ['canvas.read', 'canvas.write', 'generation.propose', 'task.read', 'media.read', 'provider.read', 'provider.configure']) {
    assert.ok(mcp.clients[0].permissions.includes(permission), permission)
  }
  for (const mediaType of ['image', 'video', 'audio', 'text']) assert.ok(mcp.clients[0].mediaTypes.includes(mediaType), mediaType)
  assert.equal(mcp.clients[0].providerGrants.length, mcp.providers.length)
  await window.loadURL('vibe://app/marketplace')
  await clickButton('创作工作室')
  const creativeComponents = require(path.join(appRoot, 'src/marketplace-creative-example.cjs')).components
  await selectComponents(creativeComponents)
  await clickButton('安装所选组件')
  await until("document.body.innerText.includes('组件已安装并启用')")
  await clickButton('返回插件市场')
  await clickButton('商品棚拍工作流')
  const studioComponents = require(path.join(appRoot, 'src/marketplace-example.cjs')).components
  await captureIfRequested()
  await selectComponents(studioComponents)
  await clickButton('安装所选组件')
  await until("document.querySelector('[role=status]')?.innerText.includes('已安装')")
  const pid = JSON.stringify(project.projectId)
  const skills = await evaluate(`window.vibepaperDesktop.listAgentSkills(${pid})`)
  assert.ok(skills.items.some(s => s.name === '商品棚拍策划' && s.enabled))
  await clickButton('返回画布')
  await until("location.pathname.startsWith('/canvas/') && document.querySelector('.react-flow')")
  assert.equal(await evaluate("Boolean(document.querySelector('button[title=插件组件]'))"), false)
  await clickButton('添加节点')
  await clickButton('商品主图三案')
  const readCanvas = `window.vibepaperDesktop.loadCanvas(${pid}, ${JSON.stringify(project.canvasId)})`
  await until(`${readCanvas}.then(canvas => canvas.nodes.length > 0 && canvas.edges.length > 0)`)
  const inserted = await evaluate(readCanvas)
  assert.equal(inserted.nodes.length, 7)
  assert.equal(inserted.edges.length, 6)
  assert.ok(inserted.edges.every(edge => edge.data.valid))
  await clickButton('添加节点')
  await clickButton('中性灰棚拍背景')
  await until(`${readCanvas}.then(canvas => canvas.nodes.length === ${inserted.nodes.length + 1})`)
  const expectedPrompt = '保留商品外观与品牌标识，使用柔和棚拍布光、浅灰背景，主体清晰，真实材质。'
  const referenceId = inserted.nodes.find(node => node.type === 'image' && inserted.edges.some(edge => edge.source === node.id)).id
  async function nodeAction(id, label) {
    const selector = JSON.stringify(`.react-flow__node[data-id="${id}"]`)
    await until(`Boolean(document.querySelector(${selector}))`)
    await evaluate(`document.querySelector(${selector}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`)
    const target = `[...document.querySelectorAll('[role=menu][data-open=true] button')].find(b => !b.disabled && b.innerText.trim() === ${JSON.stringify(label)})`
    await until(`Boolean(${target})`)
    await evaluate(target + '.click()')
  }
  await nodeAction(referenceId, '柔光商品棚拍')
  const confirmPreset = "[...document.querySelectorAll('[role=dialog] button')].find(button => button.innerText === '应用')"
  await until(confirmPreset + ' !== undefined')
  await evaluate(confirmPreset + '.click()')
  await until(`${readCanvas}.then(canvas => canvas.nodes.find(node => node.id === ${JSON.stringify(referenceId)}).data.node.params.prompt === ${JSON.stringify(expectedPrompt)})`)
  window.webContents.reload()
  await until(`document.querySelectorAll('.react-flow__node').length === ${inserted.nodes.length + 1}`)
  const source = (await evaluate(readCanvas)).nodes.find(node => node.data.node.params.assetId)
  await nodeAction(source.id, '商品标题海报')
  await until("document.querySelector('[role=dialog][aria-label=海报排版] canvas') !== null")
  await until("Array.from(document.querySelectorAll('button')).some(el => !el.disabled && el.innerText.includes('生成 PNG 并添加到画布'))")
  await captureIfRequested('--poster-screenshot=')
  await clickButton('生成 PNG 并添加到画布')
  await until(`${readCanvas}.then(canvas => canvas.nodes.length === 9 && canvas.nodes.some(node => node.data.node.params.posterLayout))`)
  const poster = await evaluate(readCanvas)
  assert.ok(poster.edges.some(edge => edge.source === source.id && poster.nodes.find(node => node.id === edge.target)?.data.node.params.assetId))
  await nodeAction(source.id, '分镜表')
  const csv = path.join(root, 'storyboard.csv')
  window.webContents.session.once('will-download', (_event, item) => item.setSavePath(csv))
  await clickButton('下载 CSV')
  const csvDeadline = Date.now() + 10000
  while (!fs.existsSync(csv) && Date.now() < csvDeadline) await new Promise(resolve => setTimeout(resolve, 50))
  assert.match(fs.readFileSync(csv, 'utf8'), /"序号"/)
  await evaluate("document.querySelector('[aria-label=导出分镜表] button').click()")
  const beforeDirector = await evaluate(readCanvas)
  await clickButton('添加节点')
  await clickButton('导演台')
  await until(`${readCanvas}.then(canvas => canvas.nodes.length === ${beforeDirector.nodes.length + 1} && canvas.nodes.some(node => node.type === 'director'))`)
  const withDirector = await evaluate(readCanvas)
  assert.deepEqual(withDirector.nodes.filter(node => node.type !== 'director'), beforeDirector.nodes)
  assert.deepEqual(withDirector.edges, beforeDirector.edges)
  await until("Boolean(document.querySelector('.react-flow__node-director'))")
  await evaluate("document.querySelector('.react-flow__node-director').click()")
  await until("Array.from(document.querySelectorAll('.react-flow__node-director button')).some(el => el.innerText === '编辑')")
  await evaluate("Array.from(document.querySelectorAll('.react-flow__node-director button')).find(el => el.innerText === '编辑').click()")
  await until("Array.from(document.querySelectorAll('button')).some(el => el.innerText === '商品棚拍场景')")
  await evaluate(`window.vibepaperDesktop.marketplace.setEnabled(${pid}, 'creative-studio', 'product-stage', false)`)
  await until("!Array.from(document.querySelectorAll('button')).some(el => el.innerText === '商品棚拍场景')")
  await evaluate(`window.vibepaperDesktop.marketplace.setEnabled(${pid}, 'creative-studio', 'product-stage', true)`)
  await until("Array.from(document.querySelectorAll('button')).some(el => el.innerText === '商品棚拍场景')")
  await clickButton('商品棚拍场景')
  await clickButton('商品三分之四机位')
  await clickButton('缓慢推近')
  await clickButton('播放')
  await until("Array.from(document.querySelectorAll('button')).some(el => el.innerText === '停止')")
  await clickButton('停止')
  await evaluate("Array.from(document.querySelectorAll('button[title=关闭]')).find(el => el.parentElement.innerText.includes('导演台')).click()")
  await until(`${readCanvas}.then(canvas => canvas.nodes.some(node => node.type === 'director' && node.data.node.params.sceneObjects?.length === 2 && node.data.node.params.motion?.duration === 4))`)
  await clickButton('添加节点')
  await clickButton('商品棚拍图')
  await until(`${readCanvas}.then(canvas => canvas.nodes.some(node => node.data.node.params.nodeDefinition?.ref?.componentId === 'studio-image'))`)
  const beforeTemplate = await evaluate(readCanvas)
  await nodeAction(inserted.nodes.find(node => node.type === 'text').id, '保存模板')
  await until("Boolean(document.querySelector('input[aria-label=模板名称]'))")
  await evaluate(`(() => {
    const input = document.querySelector('input[aria-label=模板名称]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '复用商品文案')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await until("Boolean(document.querySelector('form:has(input[aria-label=模板名称]) button:not(:disabled)'))")
  await evaluate("document.querySelector('form:has(input[aria-label=模板名称]) button').click()")
  await until("!document.querySelector('input[aria-label=模板名称]')")
  await clickButton('添加节点')
  await clickButton('复用商品文案')
  await until(`${readCanvas}.then(canvas => canvas.nodes.length === ${beforeTemplate.nodes.length + 1})`)
  assert.deepEqual(await evaluate(`window.vibepaperDesktop.listTasks(${pid})`), [])
  console.log('PASS: standalone Skill import, one-click MCP enable with all permissions, product studio components, local asset and preset, editable poster and PNG on canvas, storyboard CSV, director and custom node creation from native menus, saved scene and motion, saved and reused a template; zero generation tasks.')
  app.quit()
}
main().catch(async error => {
  console.error(error.stack)
  await captureIfRequested('--failure-screenshot=').catch(() => {})
  app.exit(1)
})
