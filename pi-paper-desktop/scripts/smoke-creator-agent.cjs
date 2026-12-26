// Exercise the packaged Renderer → Main → Worker → Main → Local Core round trip.
// Only the text provider is replaced. The OS profile and project are isolated.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { app, BrowserWindow, dialog, protocol } = require('electron')
const { startCreatorModelFixture } = require('../test/fixtures/creator-model.cjs')

const resources = path.resolve(__dirname, '../dist/app')
const sourceRoot = process.argv.find((arg) => arg.startsWith('--resources='))?.slice('--resources='.length)
const staged = sourceRoot ? path.resolve(sourceRoot) : resources
Object.defineProperty(app, 'isPackaged', { value: true })
protocol.registerSchemesAsPrivileged([{ scheme: 'vibe', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }])
protocol.registerSchemesAsPrivileged = () => {}
BrowserWindow.prototype.show = function () {}
dialog.showErrorBox = (title, message) => { console.error(title, message); app.exit(1) }
let window
app.on('browser-window-created', (_event, host) => { window = host; host.webContents.setBackgroundThrottling(false) })
const evaluate = (code) => window.webContents.executeJavaScript(code)
async function until(expression) {
  const deadline = Date.now() + 25000
  while (Date.now() < deadline) {
    if (window && !window.webContents.isLoading() && await evaluate(expression).catch(() => false)) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('Creator smoke timed out waiting for ' + expression)
}

async function capture(option) {
  const file = process.argv.find(arg => arg.startsWith(option))?.slice(option.length)
  if (!file) return
  await evaluate('Promise.all(document.getAnimations().filter(a => a.effect.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))).then(() => true)')
  await fs.writeFile(file, (await window.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG())
}

async function main() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pi-creator-agent-')))
  const profile = path.join(root, 'profile')
  await fs.mkdir(profile)
  app.commandLine.appendSwitch('user-data-dir', profile)
  app.setPath('userData', profile)
  const store = require(path.join(staged, 'src/project-store.cjs')).createLocalProjectStore()
  const { project, directory } = await store.createProject(root, 'Creator integration')
  await store.close()
  await fs.writeFile(path.join(profile, 'recent-project.json'), JSON.stringify({ schemaVersion: 1, projectDirectory: directory }))
  await fs.writeFile(path.join(profile, 'ui-settings.json'), JSON.stringify({ schemaVersion: 1, language: 'zh' }))
  const digitalHuman = process.argv.includes('--digital-human')
  const fixture = await startCreatorModelFixture({ digitalHuman })
  try {
    const model = { id: 'fixture-model', apiModelId: 'fixture-model', name: 'fixture-model', displayName: 'Fixture',
      providerId: 'fixture', provider: 'fixture', api: 'openai-completions', modelType: 'text', implemented: true,
      toolCalling: true, enabled: true, inputModes: ['text'], reasoning: false, input: ['text'],
      baseUrl: 'http://127.0.0.1:' + fixture.server.address().port + '/v1', contextWindow: 128000, maxTokens: 8192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
    const settings = require(path.join(staged, 'src/provider-settings.cjs'))
    const createSettings = settings.createProviderSettings
    settings.createProviderSettings = (...args) => {
      const original = createSettings(...args)
      return { ...original,
        snapshot: async () => {
          const data = await original.snapshot()
          return { ...data, models: [...data.models, model], providers: [...data.providers, { id: 'fixture', name: 'Fixture' }] }
        },
        resolve: async (providerId, ...rest) => providerId === 'fixture'
          ? { providerId, apiModelId: model.id, apiKey: 'fixture-only', credentials: {}, endpoint: model.baseUrl }
          : original.resolve(providerId, ...rest),
      }
    }
    const mediaPath = require.resolve(path.join(staged, 'dist/pi-official-media.cjs'))
    const media = require(mediaPath)
    require.cache[mediaPath].exports = { ...media, resolveOfficialTextModel: (input, options) => input.providerId === 'fixture'
      ? { model } : media.resolveOfficialTextModel(input, options) }
    let dockIcon
    if (process.platform === 'darwin') {
      const setIcon = app.dock.setIcon.bind(app.dock)
      app.dock.setIcon = (icon) => {
        setIcon(icon)
        dockIcon = icon
      }
    }
    require(path.join(staged, 'src/main.cjs'))
    await until('Boolean(document.querySelector(\'a[href="/marketplace"]\'))')
    if (process.platform === 'darwin') assert.equal(dockIcon, path.join(staged, 'assets/app-icon.mac.png'))
    await evaluate('document.querySelector(\'a[href="/marketplace"]\').click()')
    const back = "Array.from(document.querySelectorAll('button')).find((el) => !el.disabled && el.innerText.includes('返回画布'))"
    await until(back + ' !== undefined')
    await evaluate(back + '.click()')
    await until("location.pathname.startsWith('/canvas/') && !!document.querySelector('.react-flow')")
    const pid = JSON.stringify(project.projectId), cid = JSON.stringify(project.canvasId)
    const session = await evaluate(`window.vibepaperDesktop.createAgentSession(${pid}, '商品三视图')`)
    const sid = JSON.stringify(session.sessionId)
    await evaluate(`window.vibepaperDesktop.setAgentSessionModel(${pid}, ${sid}, 'fixture-model')`)
    await evaluate(`window.vibepaperDesktop.setAgentSessionMode(${pid}, ${sid}, 'creator')`)
    const prompt = digitalHuman ? '添加测试数字人服务，并放置一个可执行的数字人节点。' : '做一个商品三视图插件，分别写好正面、侧面和背面的拍摄要求，保存下来，在当前画布用一次。'
    await evaluate(`window.vibepaperDesktop.sendAgentMessage(${pid}, ${sid}, ${JSON.stringify(prompt)}, undefined, 'fixture-model')`)
    const graph = await evaluate(`window.vibepaperDesktop.loadCanvas(${pid}, ${cid})`)
    assert.equal((await evaluate(`window.vibepaperDesktop.listTasks(${pid})`)).length, 0)
    if (digitalHuman) {
      assert.deepEqual(fixture.calls, ['creator_extension_sdk', 'creator_extension_write', 'creator_extension_write'])
      const registry = await evaluate('window.vibepaperDesktop.getProviderConfiguration()')
      const provider = registry.providers.find(item => item.name === 'Avatar Fixture')
      assert.equal(provider?.baseUrl, 'https://api.example.com')
      assert.equal(provider.configured, false)
      assert.equal(graph.nodes.length, 1)
      const custom = graph.nodes[0].data.params.customNode
      assert.equal(custom.values.engine, 'host-video')
      assert.equal(custom.values.consentConfirmed, false)
      assert.equal(custom.values.script, '你好')
      await until("document.querySelectorAll('.react-flow__node').length === 1")
      assert.equal(await evaluate("!!document.querySelector('button[title=插件组件], aside[aria-label=插件组件]')"), false)
      await evaluate("document.querySelector('button[title=添加节点]').click()")
      const menu = "document.querySelector('button[title=添加节点]').parentElement"
      await until(`${menu}.innerText.includes('数字人播报') && ${menu}.innerText.includes('视频')`)
      const rows = await evaluate(`[...${menu}.querySelectorAll('button')].filter(b => b.innerText.includes('数字人播报') || b.title === '视频').map(b => b.className)`)
      assert.equal(rows.length, 2)
      assert.equal(rows[0], rows[1])
      assert.doesNotMatch(await evaluate(menu + '.innerText'), /本项目|代码扩展/)
      await until(`Boolean(${menu}.querySelector('[data-open=true]'))`)
      await capture('--menu-screenshot=')
      await evaluate(`[...${menu}.querySelectorAll('button')].find(b => b.innerText.includes('数字人播报')).click()`)
      await until(`window.vibepaperDesktop.loadCanvas(${pid}, ${cid}).then(c => c.nodes.length === 2 && c.nodes.every(n => n.data.node.params.customNode?.nodeTypeId === 'digital-human'))`)
      assert.deepEqual(await evaluate(`window.vibepaperDesktop.listTasks(${pid})`), [])
      await window.loadURL('vibe://app/marketplace')
      const card = "[...document.querySelectorAll('button h3')].find(el => el.innerText === '数字人播报')?.closest('button')"
      await until(`Boolean(${card}) && ${card}.parentElement.innerText.includes('Avatar Fixture') && ${card}.parentElement.innerText.includes('商品棚拍工作流')`)
      assert.doesNotMatch(await evaluate('document.body.innerText'), /Pi Extensions|源码预览/)
      await capture('--market-screenshot=')
      await evaluate(card + '.click()')
      await until("document.body.innerText.includes('撤销信任') && document.body.innerText.includes('源码预览')")
      console.log('PASS: Electron creator registered the provider and placed a host-video node. Verified unified node menu, marketplace grid and trust details without generation.')
    } else {
      assert.equal(graph.nodes.length, 6)
      assert.equal(graph.edges.length, 3)
      assert.equal(new Set(graph.edges.flatMap((edge) => [edge.source, edge.target])).size, 6)
      await until("document.querySelectorAll('.react-flow__node').length === 6")
      console.log('PASS: real Electron Main, packaged Agent Worker, loopback model, project plugin, six live canvas nodes, three independent edges and zero generation tasks.')
    }
    await capture('--screenshot=')
  } finally {
    fixture.server.closeAllConnections()
    await new Promise((resolve) => fixture.server.close(resolve))
  }
  app.quit()
}
main().catch((error) => { console.error(error); app.exit(1) })
