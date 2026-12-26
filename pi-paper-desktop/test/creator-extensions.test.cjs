const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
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

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'creator-extensions-')))
  const directory = path.join(root, 'project')
  await fs.mkdir(directory)
  const host = createExtensionHostManager({ userDataDirectory: path.join(root, 'user'), projectDirectory: directory })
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
  for (const action of ['ext_sdk', 'ext_read', 'ext_write', 'ext_reload']) {
    await assert.rejects(call(action, {}, 'standard'), /PERMISSION_DENIED/)
  }
  for (const bad of ['../evil.ts', '/evil.ts', 'C:/evil.ts', 'C:evil.ts', 'a\\evil.ts', 'a/../evil.ts', 'a\0.ts',
    'a/.git/index.ts', 'a/node_modules/index.ts', 'a/CON.ts', 'package.json', 'a/a.json', 'x.ts\n']) {
    await assert.rejects(call('ext_write', { relativePath: bad, content: source }), /EXTENSION_PATH_INVALID/)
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
  for (const name of paths) {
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

// Exercise Main's actual IPC dispatcher and bundled Agent. Replace Electron's
// utilityProcess transport and model HTTP response only. No network or API key.
test('a bundled creator turn writes through Main, then a standard turn calls a trusted tool', { timeout: 30000 }, async t => {
  const { Worker } = require('node:worker_threads')
  const { createRequire } = require('node:module')
  const vm = require('node:vm')
  const { createLocalProjectStore } = require('../src/project-store.cjs')
  const { root, host } = await fixture(t)
  await fs.mkdir(path.join(root, 'user'))
  const store = createLocalProjectStore()
  const project = await store.createProject(root, 'Extension test')
  const { projectId, canvasId } = project.project
  const requests = [], notifications = []
  const filename = path.resolve(__dirname, '../src/main.cjs')
  const mainRequire = createRequire(filename)
  const electron = {
    app: { commandLine: { getSwitchValue: () => '' }, setName() {}, setPath() {}, getPath: () => path.join(root, 'user'),
      requestSingleInstanceLock: () => false, quit() {} },
    protocol: { registerSchemesAsPrivileged() {} },
    session: { defaultSession: { resolveProxy: async () => 'DIRECT' } },
    utilityProcess: { fork(bundle) {
      const child = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads')
        process.parentPort = parentPort
        let step = 0
        globalThis.fetch = async (url, options) => {
          const body = JSON.parse(options.body)
          parentPort.postMessage({ fixture: body })
          const call = workerData.calls[step++]
          const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'demo-' + step, type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { role: 'assistant', content: 'Done' }
          const chunks = [delta, {}].map((data, i) => 'data: ' + JSON.stringify({ id: 'demo', object: 'chat.completion.chunk',
            created: 1, model: 'fixture-model', choices: [{ index: 0, delta: data, finish_reason: i ? (call ? 'tool_calls' : 'stop') : null }] }))
          return new Response([...chunks, 'data: [DONE]', ''].join('\\n\\n'), { headers: { 'content-type': 'text/event-stream' } })
        }
        require(workerData.bundle)
      `, { eval: true, workerData: { bundle, calls: [
        { name: 'creator_extension_write', args: { relativePath, content: source } },
        { name: 'creator_extension_reload', args: {} }, null,
        { name: 'demo_echo', args: { text: 'go' } }, null,
      ] } })
      child.on('message', message => { if (message.fixture) requests.push(message.fixture) })
      child.once('online', () => child.emit('spawn'))
      child.kill = () => child.terminate()
      return child
    } },
  }
  const context = vm.createContext({
    require: name => name === 'electron' ? electron : mainRequire(name), process: { env: {} },
    __dirname: path.dirname(filename), console, URL, Buffer, setTimeout, clearTimeout, host,
    windowStub: { isDestroyed: () => false, webContents: { send: name => notifications.push(name) } },
    core: { async request(method, input) {
      if (method === 'project:get-active') return project.project
      if (method === 'canvas:load') return store.loadCanvas(input.projectId, input.canvasId)
      throw new Error(method)
    } },
  })
  const main = await fs.readFile(filename, 'utf8')
  vm.runInContext(main.replace('if (hasSingleInstanceLock) {', `
    extensionHostManager = host
    localCore = core
    mainWindow = windowStub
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
        content: 'test', canvasContext: 'empty', canvasVersion: 0, canvasNodeCount: 0, canvasDomain: 'general',
        apiKey: 'fixture-key', idempotencyKey: mode })
    }
    await turn('creator')
    assert.deepEqual(notifications, ['desktop:extensions:changed', 'desktop:extensions:changed'])
    const [item] = (await host.discover()).extensions
    assert.equal(item.status, 'trusted')
    await turn('standard')
    const standard = requests[3]
    const names = standard.tools.map(tool => tool.function.name)
    assert.ok(names.includes('extension_list') && names.includes('demo_echo'))
    assert.ok(!names.includes('creator_extension_write'))
    assert.match(JSON.stringify(standard.messages), /demo ready.*demo context/)
    const result = requests[4].messages.find(message => message.role === 'tool')
    assert.deepEqual(JSON.parse(result.content), { text: 'go', version: 1 })
  } finally {
    await context.stop()
    await store.close()
  }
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
