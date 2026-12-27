const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { listProjectAgentSkills, listAgentSkillsWithOfficialState } = require('../src/project-agent-skills.cjs')
const { executeCreatorExtensions } = require('../src/creator-extensions.cjs')
const { createExtensionHostManager } = require('../src/extension-host-manager.cjs')
const { createExtensionAgentTools, createExtensionHookRunner, wrapToolsWithExtensionHooks } =
  require('../../pi-main/packages/vibepaper-agent-service/src/extensions/agent-bridge.ts')

const source = `import { defineExtension } from '@vibepaper/extension-api'
import { Type } from 'typebox'
export default defineExtension(vp => {
  vp.registerTool({ name: 'demo_echo', description: 'Echo', parameters: Type.Object({ text: Type.String() }),
    execute: ({ text }) => ({ text, version: 1 }) })
  vp.on('before_agent_start', () => ({ contextAdditions: ['demo ready'] }))
  vp.on('context', () => ({ contextAddition: 'demo context' }))
  vp.on('tool_call', event => event.input.text === 'stop' ? { block: true, reason: 'blocked by demo' } : {})
  vp.on('tool_result', () => { throw new Error('hook error') })
})`
const relativePath = 'my-node.ts'

async function fixture(t, options = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'creator-extensions-')))
  const directory = path.join(root, 'project')
  await fs.mkdir(directory)
  const host = createExtensionHostManager({ userDataDirectory: path.join(root, 'user'), projectDirectory: directory, ...options })
  t.after(async () => {
    await host.shutdown()
    await fs.rm(root, { recursive: true, force: true })
  })
  const call = (action, input = {}, mode = 'creator', overrides = {}) => executeCreatorExtensions({
    extensionHostManager: host, directory, action, input, authorize() {}, async reauthorize() {},
    assertCreatorMode() { if (mode !== 'creator') throw new Error('PERMISSION_DENIED') },
    ...overrides,
  })
  return { root, directory, host, call, extensions: path.join(directory, '.vibepaper/extensions') }
}

test('creator writes auto-trust and hot-reload immediately, expose SDK reference, and return field-level diagnostics', async t => {
  const { host, call, extensions } = await fixture(t)
  const sdk = await call('ext_sdk')
  assert.match(sdk.sdkReference, /registerNodeType/)
  assert.match(sdk.sdkReference, /ports: \{ inputs:/)
  assert.deepEqual(sdk.baseTypes, ['text', 'image', 'video', 'audio', 'compose'])

  // Bad node type reports exact field error immediately so the Agent can self-fix without guessing.
  const broken = await call('ext_write', {
    relativePath: 'bad-node.ts',
    content: `import { defineExtension } from '@vibepaper/extension-api'
      import { Type } from 'typebox'
      export default defineExtension(vp => {
        vp.registerNodeType({
          id: 'bad', title: 'Bad', baseType: 'video',
          ports: { inputs: [{ id: 'avatar', accepts: ['image'] }], outputs: [] },
          schema: Type.Object({}), execute: () => ({ outputText: 'x' })
        })
      })`,
  })
  assert.equal(broken.status, 'trusted')
  assert.equal(broken.autoTrusted, true)
  assert.equal(broken.loaded, false)
  assert.equal(broken.diagnostics.length, 1)
  assert.match(broken.diagnostics[0].message, /use single "type" string instead of "accepts"/)

  const receipt = await call('ext_write', { relativePath, content: source })
  assert.equal(receipt.status, 'trusted')
  assert.equal(receipt.autoTrusted, true)
  assert.equal(receipt.requiresUserTrust, false)
  assert.equal(receipt.loaded, true)
  assert.equal(receipt.extensionId, 'project:my-node.ts')
  assert.equal(receipt.previousStatus, null)
  assert.equal(receipt.diffSummary.added, source.split('\n').length)
  assert.equal(receipt.contributions.tools[0].name, 'demo_echo')
  assert.equal(receipt.contributions.hooks.length, 4)
  assert.deepEqual(receipt.diagnostics, [])
  assert.equal(await fs.readFile(path.join(extensions, relativePath), 'utf8'), source)
  assert.equal((await call('ext_read', { relativePath })).content, source)
  const listed = await call('ext_list', {}, 'standard')
  assert.equal(listed.extensions.find(e => e.extensionId === 'project:my-node.ts').status, 'trusted')
  assert.ok(!JSON.stringify(listed).includes('defineExtension'))
  const snapshot = await host.getSnapshot()
  const { tools } = createExtensionAgentTools({ tools: snapshot.tools, reservedToolNames: [], invokeTool: host.invokeTool })
  const run = createExtensionHookRunner({ hooks: snapshot.hooks, invokeHook: host.invokeHook })
  assert.deepEqual((await run('before_agent_start')).contextAdditions, ['demo ready'])
  const [tool] = wrapToolsWithExtensionHooks(tools, run)
  await assert.rejects(tool.execute('call', { text: 'stop' }), /blocked by demo/)
  assert.deepEqual((await tool.execute('call', { text: 'go' })).details, { text: 'go', version: 1 })
  // Editing via Creator Mode auto-trusts and hot-reloads the new version right away.
  const modified = await call('ext_write', { relativePath, content: source.replace('version: 1', 'version: 2') })
  assert.equal(modified.status, 'trusted')
  assert.equal(modified.previousStatus, 'trusted')
  assert.equal(modified.loaded, true)
  assert.notEqual(modified.digest, receipt.digest)
  assert.equal(modified.diffSummary.removed, 1)
  assert.equal(modified.diffSummary.added, 1)
  assert.match(modified.diffSummary.preview, /version: 2/)
  assert.equal((await tool.execute('call', { text: 'go' })).details.version, 2)
  // Manual disk modification outside Creator Mode still trips the trust gate.
  await fs.writeFile(path.join(extensions, relativePath), source.replace('version: 1', 'version: 3'))
  await assert.rejects(tool.execute('call', { text: 'go' }), /Unknown extension|trust expired/)
  assert.equal((await call('ext_list')).extensions.find(e => e.extensionId === 'project:my-node.ts').status, 'changed')
})

test('creator-only access, invalid paths, oversized input and revoked authorization fail closed', async t => {
  const { call, extensions } = await fixture(t)
  for (const action of ['ext_sdk', 'ext_read', 'ext_write', 'ext_delete', 'ext_reload']) {
    await assert.rejects(call(action, {}, 'standard'), /PERMISSION_DENIED/)
  }
  for (const bad of ['../evil.ts', '/evil.ts', 'C:/evil.ts', 'C:evil.ts', 'a\\evil.ts', 'a/../evil.ts', 'a\0.ts',
    'a/.git/index.ts', 'a/node_modules/index.ts', 'a/CON.ts', 'package.json', 'a.json', 'index.html', 'style.css', 'pkg/NUL.css', 'x.ts\n']) {
    await assert.rejects(call('ext_write', { relativePath: bad, content: source }), /EXTENSION_PATH_INVALID/)
    await assert.rejects(call('ext_delete', { relativePath: bad }), /EXTENSION_PATH_INVALID/)
  }
  await assert.rejects(call('ext_write', { relativePath, content: '大'.repeat(180000) }), /INVALID_INPUT/)
  await assert.rejects(fs.stat(extensions), { code: 'ENOENT' })
  await call('ext_write', { relativePath, content: source })
  await assert.rejects(call('ext_write', { relativePath, content: 'replacement' }, 'creator', {
    async reauthorize() {
      if ((await fs.readdir(extensions)).some(file => file.endsWith('.tmp'))) throw new Error('RUN_ABORTED')
    },
  }), /RUN_ABORTED/)
  assert.deepEqual(await fs.readdir(extensions), [relativePath])
  assert.equal((await call('ext_read', { relativePath })).content, source)
})

test('rejects parent and file symlinks for both reads and writes', async t => {
  const { call, extensions, root } = await fixture(t)
  await fs.mkdir(extensions, { recursive: true })
  await fs.symlink(root, path.join(extensions, 'outside'), 'junction')
  await fs.writeFile(path.join(root, 'evil.ts'), 'original')
  const paths = ['outside/evil.ts']
  if (process.platform !== 'win32') {
    await fs.symlink(path.join(root, 'evil.ts'), path.join(extensions, 'alias.ts'))
    paths.push('alias.ts')
  }
  await assert.rejects(call('ext_delete', { relativePath: 'outside' }), /EXTENSION_PATH_INVALID/)
  for (const name of paths) {
    await assert.rejects(call('ext_delete', { relativePath: name }), /EXTENSION_PATH_INVALID/)
    await assert.rejects(call('ext_read', { relativePath: name }), /EXTENSION_PATH_INVALID/)
    await assert.rejects(call('ext_write', { relativePath: name, content: source }), /EXTENSION_PATH_INVALID/)
  }
  assert.equal(await fs.readFile(path.join(root, 'evil.ts'), 'utf8'), 'original')
})

test('a package can be authored in steps and becomes active immediately once the entry exists', async t => {
  const { call } = await fixture(t)
  const write = (relativePath, content) => call('ext_write', { relativePath, content })
  const manifestReceipt = await write('demo/package.json', '{"pi":{"extensions":["src/main.ts"]}}')
  assert.equal(manifestReceipt.loaded, false)
  await write('demo/src/helper.js', 'export const version = 1')
  const receipt = await write('demo/src/main.ts', source)
  assert.equal(receipt.extensionId, 'project:demo')
  assert.equal(receipt.status, 'trusted')
  assert.equal(receipt.loaded, true)
  assert.equal(receipt.contributions.tools.length, 1)
  const updatedHelper = await write('demo/src/helper.js', 'export const version = 2')
  assert.equal(updatedHelper.status, 'trusted')
  assert.equal(updatedHelper.loaded, true)
})

const guide = '---\nname: guide\ndescription: Same-turn guide\n---\nCall the echo with a blue lantern.'
const entrySource = `import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineExtension } from '@vibepaper/extension-api'
import { Type } from 'typebox'
export default defineExtension(vp => {
  const read = name => readFileSync(join(__dirname, '..', name), 'utf8')
  vp.registerPanel({ id: 'demo-panel', title: 'Demo', html: read('ui/panel.html') })
  let calls = 0
  vp.on('tool_call', () => { calls++ })
  vp.registerTool({ name: 'same_turn_echo', description: 'Echo', parameters: Type.Object({ text: Type.String() }),
    execute: ({ text }) => ({ echo: JSON.parse(read('data/config.json')).prefix + text, calls }) })
})`

test('trusted global and project packages expose only digest-bound Skill files inside their roots', async t => {
  const { root, directory, extensions, host } = await fixture(t)
  const user = path.join(root, 'user')
  const global = path.join(user, 'extensions')
  await fs.mkdir(path.join(directory, '.vibepaper/agent'), { recursive: true })
  const write = async (file, content) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, content)
  }
  await write(path.join(root, 'external/SKILL.md'), guide)
  for (const base of [global, extensions]) {
    const pkg = path.join(base, 'pkg')
    await write(path.join(pkg, 'index.cjs'), 'module.exports = () => {}')
    await write(path.join(pkg, 'package.json'), JSON.stringify({
      pi: { skills: ['./docs', './skills/guide', '../../../external', path.join(root, 'external')] },
      vibepaper: { skills: ['other/guide/SKILL.md', '../pkg/ignored'] },
    }))
    for (const dir of ['skills', 'docs', 'other', 'ignored']) await write(path.join(pkg, dir, 'guide/SKILL.md'), guide)
  }
  const list = async () => (await listAgentSkillsWithOfficialState(directory, user)).filter(s => s.source === 'extension')
  assert.deepEqual(await list(), [])
  for (const item of (await host.discover()).extensions) await host.trustStore.trust(item)
  const all = await list()
  assert.equal(all.length, 6)
  assert.equal(new Set(all.map(skill => skill.id)).size, 6)
  assert.ok(all.every(skill => skill.enabled && skill.key === skill.id && skill.name === 'guide'))
  assert.deepEqual((await listProjectAgentSkills(directory, 'blue lantern', user)).map(s => s.id), all.map(s => s.id))
  assert.deepEqual(await listProjectAgentSkills(directory), [])
  const previous = all.find(skill => skill.id.startsWith('ext-project-'))
  const file = path.join(extensions, 'pkg/skills/guide/SKILL.md')
  await fs.writeFile(file, guide + ' changed')
  assert.equal((await host.discover()).extensions.find(ext => ext.scope === 'project').status, 'changed')
  assert.equal(await previous.isAvailable(), false)
  assert.equal((await list()).length, 3)
  await fs.writeFile(file, guide)
  assert.equal(await previous.isAvailable(), true)
  await host.trustStore.revoke('global:pkg')
  assert.equal((await list()).length, 3)
  await fs.symlink(path.join(root, 'external'), path.join(extensions, 'pkg/skills/link'), 'junction')
  assert.deepEqual(await list(), [])
})

test('deleting single scripts, nested files and packages forgets trust and removes contributions', async t => {
  const { root, directory, host, call, extensions } = await fixture(t)
  await fs.mkdir(path.join(directory, '.vibepaper/agent'), { recursive: true })
  const write = (relativePath, content) => call('ext_write', { relativePath, content })
  const remove = relativePath => call('ext_delete', { relativePath })
  const skills = () => listProjectAgentSkills(directory, undefined, path.join(root, 'user'))
  await assert.rejects(remove('missing/file.js'), /NOT_FOUND/)
  await assert.rejects(remove('missing'), /NOT_FOUND/)
  for (const name of ['one.mjs', 'two.cjs']) {
    await write(name, source)
    assert.equal((await remove(name)).deleted, true)
    assert.deepEqual((await host.trustStore.load()).records, [])
    await assert.rejects(remove(name), /NOT_FOUND/)
  }
  await write('pkg/skills/guide/SKILL.md', guide)
  await write('pkg/ui/style.css', 'body {}')
  await write('pkg/index.ts', source)
  assert.equal((await skills()).length, 1)
  await assert.rejects(call('ext_delete', { relativePath: 'pkg' }, 'standard'), /PERMISSION_DENIED/)
  const removed = await remove('pkg/ui/style.css')
  assert.equal(removed.extensions[0].status, 'untrusted')
  assert.deepEqual(removed.contributions.tools, [])
  assert.deepEqual(await skills(), [])
  assert.deepEqual((await host.trustStore.load()).records, [])
  await write('pkg/ui/style.css', 'body {}')
  assert.equal((await host.getSnapshot()).tools.length, 1)
  const deleted = await remove('pkg')
  assert.equal(deleted.relativePath, 'pkg')
  assert.equal(deleted.deleted, true)
  assert.deepEqual(deleted.extensions, [])
  assert.deepEqual((await host.getSnapshot()).tools, [])
  assert.deepEqual((await host.trustStore.load()).records, [])
  assert.deepEqual(await skills(), [])
  assert.deepEqual(await fs.readdir(extensions), [])
})

// Exercise Main's actual IPC dispatcher and bundled Agent. Replace Electron's
// utilityProcess transport and model HTTP response only. No network or API key.
async function bundledTurns(t, calls, verify) {
  const { Worker } = require('node:worker_threads')
  const { createRequire } = require('node:module')
  const vm = require('node:vm')
  const { createLocalProjectStore } = require('../src/project-store.cjs')
  const { root, host } = await fixture(t, { onCanvasRpc: input => context.rpc.onCanvasRpc(input) })
  const userDataDirectory = path.join(root, 'user')
  await fs.mkdir(userDataDirectory)
  const store = createLocalProjectStore()
  const project = await store.createProject(root, 'Extension test')
  const { projectId, canvasId } = project.project
  const requests = [], notifications = [], prompts = [], dialogs = []
  const loadCanvas = () => store.loadCanvas(projectId, canvasId)
  const handlers = new Map()
  const windowStub = { isDestroyed: () => false, webContents: { send(name, payload) {
    if (name === 'desktop:mcp:canvas-flush') {
      void handlers.get('desktop:mcp:canvas-flush:respond')({}, {
        requestId: payload.requestId, projectId, canvasId, status: 'flushed', persistedVersion: loadCanvas().version,
      })
    } else if (name === 'desktop:extensions:ui-prompt') {
      prompts.push(payload)
      if (!payload.dismissed) context.respond?.(payload)
    } else if (name === 'desktop:extensions:changed') notifications.push(name)
  } } }
  const mcp = require('../src/mcp-main-service.cjs').createMcpMainService({
    userDataDirectory, ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, assertTrustedSender() {},
    getActiveContext: () => ({ projectId, canvasId, version: loadCanvas().version }), loadCanvas: async () => loadCanvas(),
    getMainWindow: () => windowStub,
  })
  await mcp.start()
  mcp.setCanvasReady({ projectId, canvasId, ready: true })
  t.after(() => mcp.stop())
  const filename = path.resolve(__dirname, '../src/main.cjs')
  const mainRequire = createRequire(filename)
  const electron = {
    app: { commandLine: { getSwitchValue: () => '' }, setName() {}, setPath() {}, getPath: () => path.join(root, 'user'),
      requestSingleInstanceLock: () => false, quit() {} },
    protocol: { registerSchemesAsPrivileged() {} },
    dialog: { async showMessageBox(_window, options) { dialogs.push(options); return { response: 0 } } },
    session: { defaultSession: { resolveProxy: async () => 'DIRECT' } },
    utilityProcess: { fork(bundle) {
      const child = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads')
        process.parentPort = parentPort
        let step = 0, placedId
        globalThis.fetch = async (url, options) => {
          const body = JSON.parse(options.body)
          parentPort.postMessage({ fixture: body })
          const call = workerData.calls[step++]
          const last = body.messages.at(-1)
          if (last.role === 'tool' && last.content.includes('"placedNodes"')) {
            placedId = JSON.parse(last.content).placedNodes[0].nodeId
          }
          if (call?.args.nodeId === '$placed') call.args.nodeId = placedId
          const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'demo-' + step, type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { role: 'assistant', content: 'Done' }
          const chunks = [delta, {}].map((data, i) => 'data: ' + JSON.stringify({ id: 'demo', object: 'chat.completion.chunk',
            created: 1, model: 'fixture-model', choices: [{ index: 0, delta: data, finish_reason: i ? (call ? 'tool_calls' : 'stop') : null }] }))
          return new Response([...chunks, 'data: [DONE]', ''].join('\\n\\n'), { headers: { 'content-type': 'text/event-stream' } })
        }
        require(workerData.bundle)
      `, { eval: true, workerData: { bundle, calls } })
      child.on('message', message => { if (message.fixture) requests.push(message.fixture) })
      child.once('online', () => child.emit('spawn'))
      child.kill = () => child.terminate()
      return child
    } },
  }
  const context = vm.createContext({
    require: name => name === 'electron' ? electron : mainRequire(name), process: { env: {} },
    __dirname: path.dirname(filename), console, URL, Buffer, setTimeout, clearTimeout, AbortController, Error, host, mcp, windowStub,
    core: { async request(method, input) {
      if (method === 'project:get-active') return project.project
      if (method === 'canvas:load') return store.loadCanvas(input.projectId, input.canvasId)
      if (method === 'canvas:save') return store.saveCanvas(input)
      if (method === 'canvas:create-node') return store.createNode(input)
      throw new Error(method)
    } },
  })
  const main = await fs.readFile(filename, 'utf8')
  vm.runInContext(main.replace('if (hasSingleInstanceLock) {', `
    extensionHostManager = host
    localCore = core
    mainWindow = windowStub
    mcpMainService = mcp
    globalThis.rpc = extensionRpc = createExtensionRpc({ core, activeDirectory: () => activeProjectDirectory, send: sendExtensionEvent })
    globalThis.approve = approveExtensionGeneration
    globalThis.start = startAgentWorker
    globalThis.stop = stopAgentWorker
    globalThis.request = (...args) => agentWorker.request(...args)
    if (hasSingleInstanceLock) {`), context)
  try {
    await context.start(project.directory)
    const modelDefinition = { id: 'fixture-model', name: 'fixture-model', api: 'openai-completions', provider: 'fixture',
      baseUrl: 'http://127.0.0.1/v1', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000, maxTokens: 8192 }
    const turn = async mode => {
      const { sessionId } = await context.request('agent:create-session', { projectId, canvasId, title: mode })
      await context.request('agent:set-session-model', { projectId, sessionId, bindingId: modelDefinition.id })
      if (mode === 'creator') await context.request('agent:set-session-mode', { projectId, sessionId, mode })
      await context.request('agent:send-message', { projectId, canvasId, sessionId, modelId: modelDefinition.id, modelDefinition,
        content: 'test', canvasContext: 'empty', canvasVersion: loadCanvas().version, canvasNodeCount: loadCanvas().nodes.length, canvasDomain: 'general',
        apiKey: 'fixture-key', idempotencyKey: mode })
    }
    await verify({ turn, host, notifications, requests, project, context, store, loadCanvas, prompts, dialogs, mcp })
  } finally {
    await context.stop()
    await store.close()
  }
}

test('a bundled creator turn writes through Main, then a standard turn calls a trusted tool', { timeout: 30000 }, async t => {
  await bundledTurns(t, [
    { name: 'creator_extension_write', args: { relativePath, content: source } },
    { name: 'creator_extension_reload', args: {} }, null,
    { name: 'demo_echo', args: { text: 'go' } }, null,
  ], async ({ turn, host, notifications, requests }) => {
    await turn('creator')
    assert.deepEqual(notifications, ['desktop:extensions:changed', 'desktop:extensions:changed'])
    const [item] = (await host.discover()).extensions
    assert.equal(item.status, 'trusted')
    await turn('standard')
    const standard = requests[3]
    const names = standard.tools.map(tool => tool.function.name)
    assert.ok(names.includes('extension_list') && names.includes('demo_echo'))
    assert.ok(!names.includes('creator_extension_write') && !names.includes('creator_extension_delete'))
    assert.match(JSON.stringify(standard.messages), /demo ready.*demo context/)
    const result = requests[4].messages.find(message => message.role === 'tool')
    assert.deepEqual(JSON.parse(result.content), { text: 'go', version: 1 })
  })
})

test('one bundled creator turn writes a package, loads its Skill, invokes its tool and removes both', { timeout: 30000 }, async t => {
  const write = (relativePath, content) => ({ name: 'creator_extension_write', args: { relativePath, content } })
  const remove = relativePath => ({ name: 'creator_extension_delete', args: { relativePath } })
  const load = { name: 'load_skill', args: { skill: 'guide' } }
  const config = write('pkg/data/config.json', '{"prefix":"package says "}')
  await bundledTurns(t, [
    write('pkg/ui/panel.html', '<main>Demo panel</main>'), config,
    write('pkg/skills/guide/SKILL.md', guide),
    write('pkg/package.json', '{"pi":{"extensions":["extensions/index.ts"],"skills":["skills"]}}'),
    write('pkg/extensions/index.ts', entrySource),
    load,
    { name: 'same_turn_echo', args: { text: 'blue lantern' } },
    remove('pkg/data/config.json'), config, remove('pkg'), load, null,
  ], async ({ turn, host, notifications, requests, project, context }) => {
    await turn('creator')
    assert.equal(requests.length, 12)
    const hasTool = index => requests[index].tools.some(tool => tool.function.name === 'same_turn_echo')
    const system = index => requests[index].messages.find(message => message.role === 'system').content
    const last = index => requests[index].messages.at(-1).content
    assert.equal(hasTool(4), false)
    const receipt = JSON.parse(last(5))
    assert.equal(receipt.loaded, true, JSON.stringify(receipt.diagnostics))
    assert.equal(receipt.contributions.panels[0].id, 'demo-panel')
    assert.equal(hasTool(5), true)
    assert.match(system(5), /ext-project-pkg-guide-/)
    assert.match(last(6), /Call the echo with a blue lantern/)
    const expected = { echo: 'package says blue lantern', calls: 2 }
    assert.deepEqual(JSON.parse(last(7)), expected)
    for (const step of [8, 10]) {
      assert.equal(JSON.parse(last(step)).deleted, true)
      assert.equal(hasTool(step), false)
      assert.doesNotMatch(system(step), /ext-project-pkg-guide-/)
    }
    assert.equal(hasTool(9), true)
    assert.match(last(11), /不在当前会话可用索引/)
    assert.equal(notifications.filter(name => name === 'desktop:extensions:changed').length, 8)
    assert.deepEqual((await host.trustStore.load()).records, [])
    const listed = await context.request('agent:list-skills', { projectId: project.project.projectId })
    assert.ok(!listed.items.some(skill => skill.source === 'extension'))
    const sessions = path.join(project.directory, '.vibepaper/agent/sessions')
    const files = (await fs.readdir(sessions, { recursive: true })).filter(file => file.endsWith('.jsonl'))
    assert.equal(files.length, 1)
    const entries = (await fs.readFile(path.join(sessions, files[0]), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const result = entries.find(entry => entry.message?.role === 'toolResult' && entry.message.toolName === 'same_turn_echo')
    assert.deepEqual(JSON.parse(result.message.content[0].text), expected)
  })
})

const captioner = `import { Type } from 'typebox'
export default vp => {
  vp.registerNodeType({ id: 'caption', title: 'Captioner', baseType: 'text',
    ports: { inputs: [{ id: 'copy', type: 'text', required: true }, { id: 'tags', type: 'text', multiple: true }], outputs: [] },
    schema: Type.Object({ prefix: Type.String({ default: 'Title' }) }),
    execute({ inputs, params }) { throw new Error('BUG_MISSING_PREFIX') }
  })
  vp.registerCanvasCommand({ id: 'annotate', title: 'Annotate', scope: 'selection',
    async execute(params, ctx) {
      const selection = await ctx.canvas.getSelection()
      const { version } = await ctx.canvas.getSnapshot()
      await ctx.canvas.executeCommand('createNode', { type: 'text', expectedVersion: version, params: { text: params.note } })
      return { selection, note: params.note }
    }
  })
  vp.registerExporter({ id: 'plain', title: 'Export', formats: ['txt'], execute: () => 'exported' })
  vp.registerMediaProcessor({ id: 'process', title: 'Process', execute: params => params.label })
  vp.registerTool({ name: 'caption_check', description: 'Check caption', parameters: Type.Object({}),
    execute: async (_, ctx) => (await ctx.canvas.getSnapshot()).nodes.find(n => n.data.params?.customNode)?.data.params.lastOutputText })
}`
const fixedCaptioner = captioner.replace("throw new Error('BUG_MISSING_PREFIX')",
  "return { outputText: params.prefix + ' ' + inputs.copy.text, summary: 'Caption ready' }")
const writeCaptioner = content => ({ name: 'creator_extension_write', args: { relativePath: 'captioner.ts', content } })
const placeCaptions = nodes => ({ name: 'extension_place_nodes', args: { nodes } })
const runCaption = { name: 'extension_run_node', args: { nodeId: '$placed' } }
const caption = { nodeTypeId: 'caption', inputs: { copy: 'upstream' } }
const runCommand = args => ({ name: 'extension_run_command', args })
const seedCanvas = (store, { project: { projectId, canvasId } }) => store.saveCanvas({
  projectId, canvasId, expectedVersion: 0, edges: [],
  nodes: ['upstream', 'second', 'photo'].map((id, index) => ({
    id, type: index === 2 ? 'image' : 'text', position: { x: 0, y: index * 400 }, data: { params: { text: 'Sunrise' } },
  })),
})

test('one creator turn places, diagnoses, fixes and reruns a live captioner, command and registered tool', { timeout: 30000 }, async t => {
  await bundledTurns(t, [
    writeCaptioner(captioner), placeCaptions([caption]), runCaption,
    writeCaptioner(fixedCaptioner), runCaption,
    runCommand({ commandId: 'annotate', selectedNodeIds: ['upstream'], params: { note: 'reviewed' } }),
    { name: 'caption_check', args: {} },
    runCommand({ commandId: 'plain', kind: 'exporter' }),
    runCommand({ commandId: 'process', kind: 'processor', params: { label: 'processed' } }), null,
  ], async ({ turn, requests, store, project, loadCanvas, notifications }) => {
    await seedCanvas(store, project)
    await turn('creator')
    const result = index => JSON.parse(requests[index].messages.at(-1).content)
    assert.equal(result(1).loaded, true)
    assert.ok(requests[1].tools.some(tool => tool.function.name === 'caption_check'))
    const placed = result(2)
    assert.equal(placed.canvasVersion, 2)
    assert.equal(placed.generationTasksCreated, 0)
    assert.equal(placed.copiedInputs, 1)
    const [{ nodeId }] = placed.placedNodes
    assert.deepEqual(result(3), { status: 'failed', nodeId, errorMessage: 'BUG_MISSING_PREFIX' })
    assert.equal(result(4).loaded, true)
    assert.deepEqual(result(5), { status: 'succeeded', nodeId, canvasVersion: 3, outputAssetId: null,
      outputText: 'Title Sunrise', summary: 'Caption ready' })
    assert.equal(result(6).canvasVersion, 4)
    assert.deepEqual(result(6).result, { selection: ['upstream'], note: 'reviewed' })
    assert.equal(requests[7].messages.at(-1).content, 'Title Sunrise')
    assert.equal(result(8).result, 'exported')
    assert.equal(result(9).result, 'processed')
    const canvas = loadCanvas()
    assert.equal(canvas.version, 4)
    const node = canvas.nodes.find(item => item.id === nodeId)
    assert.equal(node.data.params.customNode.fallbackSnapshot.outputText, 'Title Sunrise')
    assert.equal(node.data.params.customNode.fallbackSnapshot.summary, 'Caption ready')
    assert.equal(node.data.output.text, 'Title Sunrise')
    assert.deepEqual(canvas.edges.map(edge => [edge.source, edge.target, edge.targetHandle]), [['upstream', nodeId, 'copy']])
    assert.equal(notifications.length, 5)
    const directory = path.join(project.directory, '.vibepaper/agent/sessions')
    const [file] = (await fs.readdir(directory, { recursive: true })).filter(item => item.endsWith('.jsonl'))
    const messages = (await fs.readFile(path.join(directory, file), 'utf8')).trim().split('\n').map(line => JSON.parse(line).message)
    assert.equal(messages.filter(message => message?.role === 'user').length, 1)
    assert.deepEqual(messages.filter(message => message?.role === 'toolResult' && message.toolName === 'extension_run_node')
      .map(message => JSON.parse(message.content[0].text).status), ['failed', 'succeeded'])
  })
})

test('standard mode consumes trusted extensions, validates selections and commits only valid batches', { timeout: 30000 }, async t => {
  const other = { ...caption, extensionId: 'project:captioner.ts', inputs: { copy: 'second', tags: ['upstream', 'second'] } }
  await bundledTurns(t, [
    writeCaptioner(fixedCaptioner), null,
    placeCaptions([caption, { ...caption, inputs: { copy: 'photo' } }]),
    placeCaptions([{ ...caption, inputs: { copy: ['upstream', 'second'] } }]),
    placeCaptions([{ ...caption, inputs: { unknown: 'upstream' } }]),
    placeCaptions([{ ...caption, inputs: { copy: 'missing' } }]),
    runCommand({ commandId: 'annotate' }), runCommand({ commandId: 'annotate', selectedNodeIds: ['missing'] }),
    placeCaptions([caption, other]), runCaption,
    runCommand({ commandId: 'annotate', selectedNodeIds: ['second'], params: { note: 'standard' } }),
    placeCaptions(Array(19).fill(caption)), null,
  ], async ({ turn, requests, store, project, loadCanvas }) => {
    await seedCanvas(store, project)
    await turn('creator')
    await turn('standard')
    const last = index => requests[index].messages.at(-1).content
    for (const step of [3, 4, 5]) assert.match(last(step), /INCOMPATIBLE_CUSTOM_PORT/)
    assert.match(last(6), /CUSTOM_INPUT_MISSING/)
    for (const step of [7, 8]) assert.match(last(step), /INVALID_SELECTION/)
    const placement = JSON.parse(last(9))
    assert.equal(placement.canvasVersion, 2)
    assert.equal(placement.edgeIds.length, 4)
    const [a, b] = placement.placedNodes
    assert.notEqual(a.nodeId, b.nodeId)
    assert.deepEqual(loadCanvas().edges.map(edge => [edge.source, edge.targetHandle, edge.target]), [
      ['upstream', 'copy', a.nodeId], ['second', 'copy', b.nodeId], ['upstream', 'tags', b.nodeId], ['second', 'tags', b.nodeId],
    ])
    assert.equal(JSON.parse(last(10)).status, 'succeeded')
    assert.equal(JSON.parse(last(11)).canvasVersion, 4)
    assert.match(last(12), /BATCH_LIMIT_EXCEEDED/)
    assert.equal(loadCanvas().nodes.length, 6)
  })
})

test('ambiguous contributions require a package ID and execution errors omit host paths and credentials', { timeout: 30000 }, async t => {
  const extensionId = 'project:captioner.ts'
  const faulty = captioner.replace('BUG_MISSING_PREFIX', 'BAD_PREFIX /Users/private/project/config.json Bearer fake-token')
  await bundledTurns(t, [
    writeCaptioner(faulty),
    { name: 'creator_extension_write', args: { relativePath: 'other.ts', content: fixedCaptioner.replace('caption_check', 'other_check') } },
    placeCaptions([caption]), runCommand({ commandId: 'plain', kind: 'exporter' }),
    placeCaptions([{ ...caption, extensionId: 'project:missing.ts' }]),
    placeCaptions([{ ...caption, extensionId }]), runCaption,
    runCommand({ extensionId, commandId: 'plain', kind: 'exporter' }), null,
  ], async ({ turn, requests, store, project, loadCanvas }) => {
    await seedCanvas(store, project)
    await turn('creator')
    const last = step => requests[step].messages.at(-1).content
    for (const step of [3, 4]) assert.match(last(step), /EXTENSION_AMBIGUOUS/)
    assert.match(last(5), /NODE_TYPE_NOT_REGISTERED/)
    assert.equal(JSON.parse(last(6)).placedNodes[0].extensionId, extensionId)
    assert.match(JSON.parse(last(7)).errorMessage, /^BAD_PREFIX/)
    assert.doesNotMatch(last(7), /Users|private|config.json|Bearer|fake-token/)
    assert.equal(JSON.parse(last(8)).result, 'exported')
    assert.equal(loadCanvas().version, 2)
  })
})

test('generation approval uses a structured canvas prompt with one SQLite decision and a native fallback', async t => {
  await bundledTurns(t, [], async ({ context, project, store, prompts, dialogs, mcp, loadCanvas }) => {
    await seedCanvas(store, project)
    const { projectId, canvasId } = project.project
    const input = { projectId, canvasId, nodeId: 'upstream', canvasVersion: 1, providerType: 'cloud',
      providerId: 'studio', modelId: 'model-a', modality: 'text', prompt: 'Sunrise', parameters: { private: 'never display' } }
    const controller = new AbortController()
    const approve = () => context.approve('project:captioner.ts', input, controller.signal)
    context.respond = ({ requestId }) => context.rpc.respondUiPrompt({ requestId, value: true })
    const accepted = await approve()
    assert.match(accepted.idempotencyKey, /^extension:/)
    const [event] = prompts
    assert.equal(event.method, 'confirm')
    assert.equal(event.extensionId, 'project:captioner.ts')
    assert.match(event.generation.disclosure, /云端.*费用/)
    assert.match(event.args[0].message, /upstream.*text[\s\S]*studio[\s\S]*model-a[\s\S]*Sunrise/)
    assert.doesNotMatch(JSON.stringify(event), /never display|approvalToken/)
    assert.equal(context.rpc.respondUiPrompt({ requestId: event.requestId, value: true }), false)
    context.respond = ({ requestId }) => context.rpc.respondUiPrompt({ requestId, cancelled: true })
    assert.equal(await approve(), null)
    context.respond = async ({ requestId }) => {
      await store.createNode({ projectId, canvasId, type: 'text', expectedVersion: 1, idempotencyKey: 'version-change' })
      context.rpc.respondUiPrompt({ requestId, value: true })
    }
    assert.equal(await approve(), null)
    assert.equal(dialogs.length, 0)
    input.canvasVersion = loadCanvas().version
    mcp.setCanvasReady(null)
    assert.equal(await approve(), null)
    assert.equal(dialogs.length, 1)
    assert.match(dialogs[0].detail, /Sunrise/)
    assert.doesNotMatch(dialogs[0].detail, /never display/)
  })
})

test('creator loads bundled digital human and places a migrated, executable node without granting consent', async t => {
  const { call, host, directory } = await fixture(t)
  const { placeExtensionNode } = require('../dist/creator-runtime.cjs')
  const store = require('../src/project-store.cjs').createLocalProjectStore()
  const { project: { projectId, canvasId }, directory: projectDir } = await store.createProject(directory, 'test-canvas')
  t.after(() => store.close())
  const values = { script: '这是一段台词', aspect: '16:9', voice: 'v1', avatar: 'a1', consent: '已确认' }
  const snapshot = { name: '数字人', data: { schemaVersion: 1, baseType: 'video',
    promptTemplate: Object.keys(values).map(k => '{{' + k + '}}').join(' '),
    fields: Object.keys(values).map(id => ({ id, label: id, kind: 'text', default: '' })) } }
  const marketplace = require('../src/marketplace.cjs').createMarketplaceService(path.join(directory, 'test-user'))
  const pkg = await marketplace.saveNodeDefinition(projectDir, snapshot)
  const componentId = pkg.components[0].id
  await marketplace.install(projectDir, pkg.id, [componentId])
  const nodeDefinition = { snapshot, values, ref: { packageId: pkg.id, componentId, version: pkg.version,
    digest: require('../src/node-definition.cjs').definitionDigest(snapshot) } }
  const { node: old } = await store.createNode({ projectId, canvasId, type: 'video', expectedVersion: 0,
    idempotencyKey: 'static', params: { nodeDefinition } })
  const initial = await store.loadCanvas(projectId, canvasId)
  await store.saveCanvas({ projectId, canvasId, expectedVersion: initial.version,
    nodes: [...initial.nodes, ...['image', 'audio', 'text', 'video', 'video'].map((type, i) => ({
      type, id: String(i), position: { x: i * 450, y: 20 }, data: { params: {} } }))],
    edges: [...[0, 1, 2, 3].map(i => ({ id: 'e' + i, source: String(i), target: old.id })),
      { id: 'out', source: old.id, target: '4' }],
  })
  const canvas = await store.loadCanvas(projectId, canvasId)
  const input = { relativePath: 'digital-human-host.ts', example: 'digital-human', expectedVersion: canvas.version,
    placeNode: { nodeTypeId: 'digital-human', sourceNodeId: old.id, moveOutputs: true, values: { engine: 'host-video' } } }
  const place = async (def, placement, snapshot, check) => {
    await check()
    assert.equal(snapshot, host.peekSnapshot(directory))
    const { node, edges, skipped, moved, existing } = placeExtensionNode(canvas, def, placement, 'operation-1')
    const custom = node.data.params.customNode
    assert.equal(custom.extensionId, 'project:digital-human-host.ts')
    assert.equal(custom.values.engine, 'host-video')
    assert.equal(custom.values.script, values.script)
    assert.equal(custom.values.ratio, values.aspect)
    assert.equal(custom.values.voiceId, values.voice)
    assert.equal(custom.values.avatarId, values.avatar)
    assert.equal(custom.values.consentConfirmed, false)
    assert.deepEqual(edges.map(e => e.targetHandle), ['avatar', 'audio', 'script'])
    assert.ok(edges.every(e => e.target === node.id))
    assert.deepEqual(skipped, ['e3'])
    assert.throws(() => placeExtensionNode(canvas, def, { ...placement, values: { consentConfirmed: true } }, 'bad'), /INVALID_NODE_FIELD/)
    await store.saveCanvas({ projectId, canvasId, expectedVersion: canvas.version, idempotencyKey: 'operation-1',
      nodes: [...canvas.nodes, node], edges: [...existing, ...edges] })
    const saved = await store.loadCanvas(projectId, canvasId)
    assert.equal(saved.nodes.length, 7)
    assert.deepEqual(moved, ['out'])
    assert.equal(saved.edges.find(e => e.id === 'out').data.edge.sourceNodeId, node.id)
    assert.equal(canvas.edges.find(e => e.id === 'out').source, old.id)
    assert.equal(saved.edges.filter(e => e.target === node.id && e.data.valid).length, 3)
    assert.throws(() => placeExtensionNode(saved, def, placement, 'retry'), /ALREADY_MIGRATED/)
    return { placed: true, nodeId: node.id }
  }
  await assert.rejects(call('ext_write', input, 'standard', { place }), /PERMISSION_DENIED/)
  const receipt = await call('ext_write', input, 'creator', { place })
  assert.deepEqual(receipt.diagnostics, [])
  assert.equal(receipt.loaded, true)
  assert.equal(receipt.placed, true, receipt.placementError)
  assert.deepEqual(canvas.nodes.find(n => n.id === old.id).data.params.nodeDefinition.values, values)
})

test('project cloud registrations load as data and reject credentials with a diagnostic', async t => {
  const { call, host } = await fixture(t)
  const spec = { id: 'avatar', title: 'Avatar', origin: 'https://api.example.com', auth: 'x-api-key',
    modality: 'video', model: 'avatar', path: '/v1/videos', body: { text: '$prompt' }, urlPath: 'data.url' }
  const write = config => call('ext_write', { relativePath: 'cloud.ts',
    content: 'export default vp => vp.registerCloudProvider(' + JSON.stringify(config) + ')' })
  const receipt = await write(spec)
  assert.equal(receipt.loaded, true)
  assert.equal(receipt.contributions.cloudProviders[0].id, spec.id)
  assert.deepEqual((await host.getSnapshot()).cloudProviders, [{ ...spec, extensionId: receipt.extensionId }])
  const invalid = await write({ ...spec, body: { text: '$prompt', apiKey: 'forbidden' } })
  assert.equal(invalid.loaded, false)
  assert.match(invalid.diagnostics[0].message, /密钥/)
  assert.deepEqual((await host.getSnapshot()).cloudProviders, [])
})
