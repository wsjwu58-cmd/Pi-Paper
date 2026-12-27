const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createLocalProjectStore } = require('../src/project-store.cjs')
const { createExtensionHostManager } = require('../src/extension-host-manager.cjs')
const { createExtensionRpc, registerExtensionIpc } = require('../src/extension-ipc.cjs')
const { discoverModelBindings } = require('../src/model-capability-discovery.cjs')
const example = require('../src/marketplace-example.cjs')

const plugin = `
import fs from 'node:fs/promises'
import path from 'node:path'
export default vp => {
  vp.registerNodeType({ id: 'copy', title: 'Copy', baseType: 'image', category: 'local',
    schema: { type:'object', properties:{ label:{ type:'string' } }, required:['label'] },
    ports:{ inputs:[{ id:'photo', type:'image', required:true }, { id:'caption', type:'text', required:true }], outputs:[] },
    async execute({projectDir, inputs, params}) {
      if (!inputs.photo.assetId || inputs.photo.mimeType !== 'image/png' || inputs.caption.text !== params.label) throw Error('bad inputs')
      const outputFilePath = path.join(projectDir, 'result.png')
      await fs.copyFile(inputs.photo.filePath, outputFilePath)
      return { outputFilePath, summary: inputs.caption.text }
    }
  })
  vp.registerNodeType({id:'echo', title:'Echo', baseType:'text', ports:{inputs:[],outputs:[]},
    schema:{type:'object'}, execute:() => 'Hello'})
  vp.registerNodeType({id:'reuse', title:'Reuse', baseType:'image', ports:{inputs:[],outputs:[]},
    schema:{type:'object'}, execute:({params}) => ({outputAssetId:params.assetId})})
  vp.registerCanvasCommand({id:'edit',title:'Edit',async execute(params,ctx) {
    await ctx.ui.notify('Starting')
    const text = await ctx.ui.input('Name')
    const choice = await ctx.ui.select('Color',['red','blue'])
    const values = await ctx.ui.form('Options',{type:'object',properties:{size:{type:'number'}}})
    const {version} = await ctx.canvas.getSnapshot()
    return ctx.canvas.executeCommand('createNode',{type:'text',expectedVersion:version,params:{text,choice,values}})
  }})
  vp.registerCanvasCommand({id:'pick',title:'Choose',scope:'selection',async execute(params,ctx) {
    const selected = await ctx.canvas.getSelection()
    const canvas = await ctx.canvas.getSnapshot()
    const assets = await ctx.assets.list()
    return {selected,version:canvas.version,count:assets.length,ok:await ctx.ui.confirm('OK?')}
  }})
  vp.registerExporter({id:'export',title:'Export',formats:['json'],execute:()=>'done'})
  vp.registerMediaProvider({id:'demo',title:'Demo',kinds:['image'],schema:{secret:'hidden'},
    async execute(params,ctx) {
      if (params.apiKey || params.credentials || params.endpoint || params.extensionDigest || params.modality !== 'image') throw Error('unexpected context')
      return {outputFilePath:path.join(ctx.projectDir,'source.png')}
    }})
}`

async function fixture(t, media = {}, sourceCode = plugin) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pi-canvas-')))
  const store = createLocalProjectStore()
  const { directory, project: { projectId, canvasId } } = await store.createProject(root, 'canvas')
  const userDataDirectory = path.join(root, 'user')
  const source = path.join(root, 'demo.ts')
  await fs.writeFile(source, sourceCode)
  const handlers = new Map()
  const invoke = (name, ...args) => handlers.get('desktop:extensions:' + name)({}, ...args)
  const core = { request: async (method, input) => {
    switch (method) {
      case 'project:get-active': return store.getActiveProject()
      case 'canvas:load': return store.loadCanvas(input.projectId, input.canvasId)
      case 'canvas:create-node': return store.createNode(input)
      case 'canvas:save': return store.saveCanvas(input)
      case 'asset:import': return store.importAsset(input.sourcePath, input.projectId, input.assetKind)
      case 'task:create': return store.createTask(input)
      case 'task:claim-next': return store.claimNextTask(input.projectId)
      case 'task:succeeded': return store.recordTaskSucceeded(input.projectId, input.taskId, input.outputPath)
      case 'task:failed': return store.recordTaskFailed(input.projectId, input.taskId, input.errorCode, input.errorMessage)
      case 'task:get': return store.getTask(input.projectId, input.taskId)
      case 'task:resolve-output-preview': return store.resolveTaskOutputForPreview(input.projectId, input.taskId, input.outputIndex)
      case 'task:read-output': return store.readTaskOutputText(input.projectId, input.taskId)
      case 'asset:list': return store.listAssets(input.projectId)
      case 'asset:resolve': return store.resolveAsset(input.assetId)
      default: throw new Error(method)
    }
  } }
  const events = []
  const send = (name, event) => {
    events.push(name)
    if (name === 'ui-prompt' && event.method !== 'notify') {
      const value = { input: 'Alice', select: 'blue', form: { size: 10 }, confirm: true }[event.method]
      assert.equal(invoke('respond-ui-prompt', { requestId: event.requestId, value }), true)
      assert.equal(invoke('respond-ui-prompt', { requestId: event.requestId, value }), false)
    }
  }
  const rpc = createExtensionRpc({ core, activeDirectory: () => directory, send, ...media })
  const manager = createExtensionHostManager({ userDataDirectory, projectDirectory: directory, ...rpc })
  t.after(async () => { await manager.shutdown(); await store.close(); await fs.rm(root, { recursive: true, force: true }) })
  const dialog = { showMessageBox: async () => ({ response: 0 }), showOpenDialog: async () => ({ filePaths: [source] }) }
  registerExtensionIpc({ handle: (key, handler) => handlers.set(key, handler) }, {
    extensionHostManager: manager, core, userDataDirectory, send, respondUiPrompt: rpc.respondUiPrompt,
    withProject: (_, fn) => fn(directory), assertTrustedSender() {}, window: () => null,
    dialog,
  })
  const initial = await invoke('import-local', projectId)
  assert.equal(initial.extensions[0].status, 'untrusted')
  assert.deepEqual(initial.contributions.nodeTypes, [])
  const { extensionId, digest } = initial.extensions[0]
  const loaded = await invoke('trust', projectId, extensionId, digest)
  assert.equal(loaded.extensions[0].status, 'trusted')
  assert.deepEqual(loaded.diagnostics, [])
  return { root, directory, store, core, dialog, manager, events, invoke, loaded, extensionId, scope: { projectId, canvasId },
    filename: path.join(directory, '.vibepaper/extensions/demo.ts') }
}

function instance(def) {
  const { extensionId, id, title, ports, schema, baseType } = def
  return { schemaVersion: 1, extensionId, nodeTypeId: id, title, ports, schema, baseType, values: { label: '猫' },
    fallbackSnapshot: { capturedAt: new Date().toISOString(), summary: title, outputText: null, outputAssetId: null } }
}

test('real project and host collect ports, import output, enforce CAS and retain playable snapshots after removal', async t => {
  const { root, store, directory, filename, invoke, loaded, scope, extensionId } = await fixture(t)
  const { projectId, canvasId } = scope
  const source = path.join(root, 'photo.png')
  const bytes = Buffer.from(example.components.find(item => item.type === 'asset').data.base64, 'base64')
  await fs.writeFile(source, bytes)
  const asset = await store.importAsset(source, projectId)
  let version = 0
  const add = async (type, params) => (await store.createNode({
    ...scope, type, params, idempotencyKey: 'add-' + version, expectedVersion: version++,
  })).node.id
  const photo = await add('image', { assetId: asset.assetId })
  const caption = await add('text', { prompt: '猫' })
  const nodeId = await add('image', { customNode: instance(loaded.contributions.nodeTypes[0]) })
  for (const sourceNodeId of [photo, caption]) await store.connectEdge({ ...scope, sourceNodeId, targetNodeId: nodeId,
    idempotencyKey: 'edge-' + version, expectedVersion: version++ })
  const input = { ...scope, nodeId, expectedVersion: version }
  const saved = await invoke('execute-node', input)
  assert.equal(saved.version, ++version)
  const snapshot = saved.node.data.params.customNode.fallbackSnapshot
  assert.equal(snapshot.summary, '猫')
  assert.notEqual(snapshot.outputAssetId, asset.assetId)
  assert.equal(saved.node.data.params.url, 'vibe://app/assets/' + snapshot.outputAssetId)
  await assert.rejects(invoke('execute-node', input), /VERSION_CONFLICT/)
  const command = { ...scope, extensionId, commandId: 'pick' }
  await assert.rejects(invoke('execute-command', command), /INVALID_SELECTION/)
  assert.deepEqual(await invoke('execute-command', { ...command, selectedNodeIds: [photo] }),
    { selected: [photo], count: 2, version, ok: true })
  assert.equal(await invoke('execute-command', { ...command, commandId: 'export' }), 'done')
  const echo = await add('text', { customNode: instance(loaded.contributions.nodeTypes[1]) })
  const text = await invoke('execute-node', { ...scope, nodeId: echo, expectedVersion: version++ })
  assert.equal(text.node.data.params.customNode.fallbackSnapshot.outputText, 'Hello')
  const revoked = await invoke('revoke', projectId, extensionId)
  assert.equal(revoked.extensions[0].status, 'revoked')
  await assert.rejects(invoke('execute-node', { ...input, expectedVersion: version }), /扩展不可用/)
  await fs.unlink(filename)
  await fs.unlink(path.join(directory, 'result.png'))
  await store.close()
  await store.openProject(directory)
  const canvas = store.loadCanvas(projectId, canvasId)
  const node = canvas.nodes.find(item => item.id === nodeId)
  assert.equal(node.type, 'image')
  assert.deepEqual(node.data.params.customNode.fallbackSnapshot, snapshot)
  assert.deepEqual(await fs.readFile((await store.resolveAsset(snapshot.outputAssetId)).filePath), bytes)
  await store.saveCanvas({ ...scope, expectedVersion: version, nodes: canvas.nodes, edges: canvas.edges })
  const exported = await store.exportCanvas(projectId, canvasId)
  assert.deepEqual(exported.nodes.find(item => item.id === nodeId).params.customNode.fallbackSnapshot, snapshot)
})

test('existing output assets are project-bound and interactive commands use the authoritative canvas', async t => {
  const { root, store, invoke, loaded, scope, extensionId, events } = await fixture(t)
  const customNode = instance(loaded.contributions.nodeTypes.find(item => item.id === 'reuse'))
  const source = path.join(root, 'asset.png')
  await fs.writeFile(source, Buffer.from(example.components.find(item => item.type === 'asset').data.base64, 'base64'))
  const asset = await store.importAsset(source, scope.projectId)
  let version = 0
  async function run(assetId) {
    const result = await store.createNode({ ...scope, expectedVersion: version, type: 'image', idempotencyKey: assetId,
      params: { customNode: { ...customNode, values: { assetId } } } })
    return invoke('execute-node', { ...scope, nodeId: result.node.id, expectedVersion: ++version })
  }
  await assert.rejects(run('foreign'), /素材不存在/)
  const saved = await run(asset.assetId)
  assert.equal(saved.node.data.params.customNode.fallbackSnapshot.outputAssetId, asset.assetId)
  assert.equal((await store.listAssets(scope.projectId)).length, 1)
  const edit = await invoke('execute-command', { ...scope, commandId: 'edit', extensionId })
  assert.equal(edit.version, saved.version + 1)
  assert.deepEqual(edit.node.data.params, { text: 'Alice', choice: 'blue', values: { size: 10 } })
  assert.equal(events.filter(name => name === 'ui-prompt').length, 4)
})

test('global directory import remains inert until explicitly reviewed', async t => {
  const { root, dialog, scope, invoke } = await fixture(t)
  const bundle = path.join(root, 'bundle')
  await fs.mkdir(bundle)
  await fs.writeFile(path.join(bundle, 'index.js'), 'export default () => { throw Error("factory ran") }')
  dialog.showMessageBox = async () => ({ response: 1 })
  dialog.showOpenDialog = async () => ({ filePaths: [bundle] })
  const result = await invoke('import-local', scope.projectId, 'global')
  const entry = result.extensions.find(item => item.extensionId === 'global:bundle')
  assert.equal(entry.status, 'untrusted')
  assert.match(entry.sourcePreview, /factory ran/)
  assert.deepEqual(result.diagnostics, [])
  await assert.rejects(invoke('import-local', scope.projectId, 'global'), /同名扩展/)
  const trusted = await invoke('trust', scope.projectId, entry.extensionId, entry.digest)
  assert.equal(trusted.diagnostics[0].message, 'factory ran')
})

test('IPC import, digest review, reload, provider isolation, revocation and clean reinstall', async t => {
  const { invoke, loaded, filename, extensionId, events, scope: { projectId } } = await fixture(t)
  const catalog = { models: [], providers: [{ id: 'official', apiKey: 'private' }], extensionProviders: loaded.contributions.mediaProviders }
  const result = discoverModelBindings(catalog, { modality: 'image' })
  assert.equal(result.bindings[0].providerType, 'extension')
  assert.equal(result.bindings[0].source, 'extension')
  assert.doesNotMatch(JSON.stringify(result), /hidden|private/)
  await fs.appendFile(filename, '\n// revision')
  const changed = await invoke('list', projectId)
  assert.equal(changed.extensions[0].status, 'changed')
  assert.equal(changed.contributions.mediaProviders.length, 0)
  await assert.rejects(invoke('trust', projectId, extensionId, loaded.extensions[0].digest), /重新审阅/)
  await invoke('trust', projectId, extensionId)
  assert.equal((await invoke('reload', projectId)).contributions.mediaProviders.length, 1)
  assert.equal((await invoke('revoke', projectId, extensionId)).contributions.mediaProviders.length, 0)
  await fs.unlink(filename)
  assert.equal((await invoke('import-local', projectId)).extensions[0].status, 'untrusted')
  assert.ok(events.filter(name => name === 'changed').length >= 6)
})

test('Main creates and dispatches an isolated, digest-bound provider task through the SQLite ledger', async t => {
  const vm = require('node:vm')
  const { core, directory, manager, store, scope, extensionId, invoke } = await fixture(t)
  const file = path.resolve(__dirname, '../src/main.cjs')
  const source = await fs.readFile(file, 'utf8')
  const context = vm.createContext({
    localCore: core, activeProjectDirectory: directory, extensionHostManager: manager,
    extensionList: require('../src/extension-ipc.cjs').extensionList,
    nativeFs: require('node:fs'), fs, path, randomUUID: require('node:crypto').randomUUID,
    providerSettings: { credentials() { assert.fail('host credential request') } },
    stopping: false, activeGenerationExecution: null, notifyAgentTaskState() {},
    codedError: code => Object.assign(new Error(code), { code }),
  })
  vm.runInContext(source.slice(source.indexOf('async function createGenerationTaskInStore('),
    source.indexOf('function dramaRenderBatchScope(')) +
    source.slice(source.indexOf('async function drainTaskQueue('), source.indexOf('function scheduleTaskPump(')), context)
  const bytes = Buffer.from(example.components.find(item => item.type === 'asset').data.base64, 'base64')
  await fs.writeFile(path.join(directory, 'source.png'), bytes)
  const created = await store.createNode({ ...scope, type: 'image', expectedVersion: 0, idempotencyKey: 'target' })
  const input = { ...scope, nodeId: created.node.id, canvasVersion: created.version,
    providerType: 'extension', providerId: 'extension:' + extensionId, modelId: 'demo',
    modality: 'image', prompt: 'sample', idempotencyKey: 'sample-task' }
  const task = await context.createGenerationTaskInStore(input)
  assert.equal((await context.createGenerationTaskInStore(input)).taskId, task.taskId)
  await context.drainTaskQueue(scope.projectId)
  const saved = await store.getTask(scope.projectId, task.taskId)
  assert.equal(saved.status, 'succeeded', saved.errorMessage)
  const output = await store.resolveTaskOutputForPreview(scope.projectId, task.taskId)
  assert.deepEqual(await fs.readFile(output.filePath), bytes)
  const queued = await context.createGenerationTaskInStore({ ...input, idempotencyKey: 'revoked' })
  await invoke('revoke', scope.projectId, extensionId)
  await context.drainTaskQueue(scope.projectId)
  assert.equal((await store.getTask(scope.projectId, queued.taskId)).status, 'failed')
})

test('bundled ApprovalService refuses stale, rejected and consumed extension approvals', async t => {
  const { Worker } = require('node:worker_threads')
  const { directory, scope } = await fixture(t)
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads')
    process.parentPort = parentPort
    require(workerData)
  `, { eval: true, workerData: path.resolve(__dirname, '../dist/agent-worker.cjs') })
  t.after(() => worker.terminate())
  let id = 0
  function request(method, payload) {
    return new Promise((resolve, reject) => {
      worker.once('message', message => message.ok ? resolve(message.result) : reject(new Error(message.error)))
      worker.postMessage({ id: ++id, method, payload })
    })
  }
  await request('agent:open', { projectDirectory: directory })
  const input = { ...scope, extensionId: 'project:demo.ts', canvasVersion: 1, digest: 'a'.repeat(64) }
  const plan = await request('extension:plan-generation', input)
  const resolve = data => request('extension:resolve-generation', { ...input, accepted: true, ...data })
  await assert.rejects(resolve({ ...plan, canvasVersion: 2 }), /VERSION_CONFLICT/)
  assert.equal(await resolve(plan), true)
  await assert.rejects(resolve(plan), /CONFIRMATION_REQUIRED/)
  const rejected = await request('extension:plan-generation', input)
  assert.equal(await resolve({ ...rejected, accepted: false }), false)
  await assert.rejects(resolve(rejected), /CONFIRMATION_REQUIRED/)
  await request('agent:close', {})
})

test('host-video runs in the extension process with approval, real task storage, MP4 readback and fallback', async t => {
  const { mp4, png, wav } = require('../scripts/smoke-pi-extensions.cjs')
  const code = await fs.readFile(path.resolve(__dirname, '../../examples/extensions/digital-human/extensions/index.ts'), 'utf8')
  let approved = false
  let approvals = 0
  let submissions = 0
  let actual
  const { root, store, scope, invoke, loaded, directory, core } = await fixture(t, {
    listModels: async query => {
      assert.equal(query.modality, 'video')
      const model = { available: true, id: 'test-video', providerType: 'cloud', providerId: 'video-cloud',
        displayName: 'Test Video', inputModes: ['image', 'text', 'audio'], supportsInlineAudio: true,
        supportsGenerateAudio: true, apiKey: 'not-exposed' }
      return { bindings: [{ ...model, available: false, id: 'off' }, model] }
    },
    approve: async (ext, input) => {
      approvals++
      actual = input
      return approved ? { ...input, idempotencyKey: 'approved-task' } : null
    },
    submit: async input => {
      submissions++
      const task = await store.createTask({ ...input, parameters: { ...input.parameters, prompt: input.prompt } })
      const { outputDirectory } = await store.claimNextTask(scope.projectId)
      await fs.writeFile(path.join(outputDirectory, 'result.mp4'), mp4)
      await store.recordTaskSucceeded(scope.projectId, task.taskId, 'generated/' + task.taskId + '/result.mp4')
      return task
    },
  }, code)
  const photo = path.join(root, 'avatar.png')
  await fs.writeFile(photo, png)
  const asset = await store.importAsset(photo, scope.projectId, 'image')
  const avatar = await store.createNode({ ...scope, expectedVersion: 0, idempotencyKey: 'avatar', type: 'image', params: { assetId: asset.assetId } })
  const customNode = instance(loaded.contributions.nodeTypes[0])
  customNode.values = { engine: 'host-video', consentConfirmed: true, script: '你好', ratio: '9:16',
    endpointUrl: 'http://127.0.0.1:7860', voiceId: 'demo', motionScale: 1 }
  const target = await store.createNode({ ...scope, expectedVersion: 1, idempotencyKey: 'video', type: 'video', params: { customNode } })
  const nodeId = target.node.id
  await store.connectEdge({ ...scope, expectedVersion: 2, idempotencyKey: 'link', sourceNodeId: avatar.node.id, targetNodeId: nodeId, targetPort: 'avatar' })
  const run = () => invoke('execute-node', { ...scope, nodeId, expectedVersion: 3 })
  await assert.rejects(run(), /approval required/)
  assert.equal(submissions, 0)
  approved = true
  const saved = await run()
  assert.equal(approvals, 2)
  assert.equal(submissions, 1)
  assert.equal(actual.nodeId, nodeId)
  assert.equal(actual.canvasVersion, 3)
  assert.equal(actual.modelId, 'test-video')
  assert.match(actual.prompt, /你好/)
  assert.deepEqual(actual.parameters, { firstFrameUrl: 'vibe://app/assets/' + asset.assetId, ratio: '9:16', generate_audio: true })
  const fallback = saved.node.data.params.customNode.fallbackSnapshot
  assert.match(fallback.summary, /Test Video/)
  assert.equal(saved.node.data.params.lastOutputUrl, 'vibe://app/assets/' + fallback.outputAssetId)
  const video = await store.resolveAsset(fallback.outputAssetId)
  assert.equal(video.mimeType, 'video/mp4')
  assert.deepEqual(await fs.readFile(video.filePath), mp4)
  const track = path.join(root, 'voice.wav')
  await fs.writeFile(track, wav)
  const voice = await store.importAsset(track, scope.projectId, 'audio')
  const audio = await store.createNode({ ...scope, expectedVersion: saved.version, idempotencyKey: 'voice', type: 'audio',
    params: { assetId: voice.assetId } })
  await store.connectEdge({ ...scope, expectedVersion: saved.version + 1, idempotencyKey: 'voice-link',
    sourceNodeId: audio.node.id, targetNodeId: nodeId, targetPort: 'audio' })
  approved = false
  await assert.rejects(invoke('execute-node', { ...scope, nodeId, expectedVersion: saved.version + 2 }), /approval required/)
  assert.deepEqual(actual.parameters, { referenceImages: ['vibe://app/assets/' + asset.assetId], ratio: '9:16',
    referenceAudios: ['vibe://app/assets/' + voice.assetId] })
  const resolved = await require('../src/reference-media.cjs').resolveGenerationMediaReferences(actual.parameters,
    { localCore: core, projectId: scope.projectId, projectDirectory: directory, allowInlineAudio: true })
  assert.equal(resolved.referenceAudios[0], 'data:audio/wav;base64,' + wav.toString('base64'))
  assert.equal(submissions, 1)
})

test('media RPC projects metadata, verifies text, propagates failures and cancels polling', async () => {
  const controller = new AbortController()
  const scope = { projectId: 'p', canvasId: 'c' }
  const model = { providerType: 'cloud', id: 'video', available: true, endpoint: 'private', credentials: { apiKey: 'secret' } }
  const rpc = createExtensionRpc({ activeDirectory: () => '/p', listModels: async () => ({ bindings: [model] }),
    core: { async request(method, input) {
      if (method === 'project:get-active') return scope
      if (method === 'task:read-output') return 'ok'
      if (method === 'task:get') return { taskId: input.taskId, status: input.taskId, modality: 'text',
        ...(input.taskId === 'failed' ? { errorCode: 'CLOUD_FAILURE', errorMessage: '拒绝' } : {}) }
      throw Error(method)
    } } })
  const call = (method, ...args) => rpc.onMediaRpc({ method, args, signal: controller.signal, projectDir: '/p' })
  const models = await call('listModels')
  assert.equal(models.bindings.length, 4)
  assert.doesNotMatch(JSON.stringify(models), /private|secret|endpoint|apiKey/)
  assert.equal((await call('getTask', 'succeeded')).outputText, 'ok')
  assert.equal((await call('waitForTask', 'failed')).errorMessage, '拒绝')
  assert.equal((await call('waitForTask', 'cancelled')).status, 'cancelled')
  await assert.rejects(call('waitForTask', 'running', { timeoutMs: 10 }), /TASK_WAIT_TIMEOUT/)
  const waiting = call('waitForTask', 'queued')
  controller.abort()
  await assert.rejects(waiting, /abort/i)
})

test('generation approval is pinned to the executing node and its original canvas version', async () => {
  let approvals = 0
  const rpc = createExtensionRpc({ activeDirectory: () => '/project', approve: async () => { approvals++; return {} },
    core: { request: async method => method === 'project:get-active' ? { projectId: 'p', canvasId: 'c' }
      : { version: 3, nodes: [{ id: 'self', type: 'video' }, { id: 'other', type: 'video' }] } } })
  const input = { providerType: 'cloud', providerId: 'cloud', modelId: 'video', modality: 'video' }
  const ctx = { projectDir: '/project', nodeId: 'self', expectedVersion: 3, signal: new AbortController().signal }
  assert.equal(await rpc.approveHostGeneration({ ...ctx, args: [{ ...input, nodeId: 'other' }] }), false)
  await assert.rejects(rpc.approveHostGeneration({ ...ctx, args: [input], expectedVersion: 2 }), /CANVAS_VERSION_CONFLICT/)
  assert.equal(approvals, 0)
})

test('digital human selects only a compatible imported ComfyUI workflow and submits both project inputs after approval', async t => {
  const { mp4, png, wav } = require('../scripts/smoke-pi-extensions.cjs')
  const comfy = require('../src/comfyui.cjs')
  const { runComfyTask } = require('../src/generation-worker.cjs')
  const { resolveLocalMediaOperationSource } = require('../src/media-postprocess.cjs')
  const server = await require('./fixtures/comfyui-server.cjs').serveComfyFixture()
  t.after(server.close)
  Object.assign(server, { outputId: '9', extension: 'mp4', bytes: mp4 })
  const graph = {
    1: { class_type: 'LoadImage', inputs: { image: 'still.png' } },
    2: { class_type: 'LoadAudio', inputs: { audio: 'voice.wav' } },
    3: { class_type: 'Portrait', inputs: { image: ['1', 0], audio: ['2', 0], prompt: '', strength: 1, animate: true } },
    9: { class_type: 'SaveVideo', inputs: { video: ['3', 0], filename_prefix: 'result' } },
  }
  const saved = await comfy.changeConfig(comfy.readConfig({}), { endpoint: server.endpoint, workflow: {
    trusted: true, name: 'Local portrait', source: JSON.stringify(graph), promptField: '',
  } })
  const config = comfy.readConfig({ comfyui: saved, comfyuiRevision: 1 })
  const [workflow] = config.workflows
  const code = await fs.readFile(path.resolve(__dirname, '../../examples/extensions/digital-human/extensions/index.ts'), 'utf8')
  let approved = false
  const { root, store, scope, invoke, loaded, directory, core } = await fixture(t, {
    listModels: async () => ({ bindings: [
      { available: true, providerType: 'cloud', id: 'unrelated', inputModes: ['image', 'audio'] },
      { available: true, providerType: 'local', id: workflow.id, providerId: 'comfyui', displayName: workflow.name,
        inputModes: ['image', 'audio'], comfyWorkflow: { inputs: workflow.inputs, promptField: '', fields: [] } },
    ] }),
    approve: async (_ext, input) => {
      assert.equal(input.modelId, workflow.id)
      assert.equal(input.prompt, '')
      return approved ? { ...input, idempotencyKey: 'approved-comfy' } : null
    },
    submit: async input => {
      const parameters = comfy.snapshotParameters(input, config)
      const task = await store.createTask({ ...input, parameters })
      const { outputDirectory } = await store.claimNextTask(scope.projectId)
      const inputPaths = await Promise.all(workflow.inputs.map(({ kind, index }) =>
        resolveLocalMediaOperationSource(parameters[comfy.references[kind]][index], {
          localCore: core, projectDirectory: directory, projectId: scope.projectId, modality: kind,
        })))
      const result = await runComfyTask({ ...input, taskId: task.taskId, parameters, endpoint: server.endpoint,
        inputPaths, workflow, outputDirectory }, { checkpoint: cp => store.recordProviderCheckpoint(scope.projectId, task.taskId, cp) })
      await store.recordTaskSucceeded(scope.projectId, task.taskId, result.outputPath)
      return task
    },
  }, code)
  const customNode = instance(loaded.contributions.nodeTypes[0])
  customNode.values = { engine: 'comfyui-workflow', consentConfirmed: true, endpointUrl: 'http://127.0.0.1:7860', voiceId: 'demo', motionScale: 1 }
  const target = await store.createNode({ ...scope, expectedVersion: 0, idempotencyKey: 'video', type: 'video', params: { customNode } })
  const nodeId = target.node.id
  let version = target.version
  for (const [type, targetPort, name, bytes] of [['image', 'avatar', 'avatar.png', png], ['audio', 'audio', 'voice.wav', wav]]) {
    const file = path.join(root, name)
    await fs.writeFile(file, bytes)
    const { assetId } = await store.importAsset(file, scope.projectId, type)
    const source = await store.createNode({ ...scope, expectedVersion: version, idempotencyKey: name, type, params: { assetId } })
    const link = await store.connectEdge({ ...scope, expectedVersion: source.version, idempotencyKey: targetPort,
      sourceNodeId: source.node.id, targetNodeId: nodeId, targetPort })
    version = link.version
  }
  const run = () => invoke('execute-node', { ...scope, nodeId, expectedVersion: version })
  await assert.rejects(run(), /approval required/)
  assert.equal(server.uploads.length, 0)
  approved = true
  const result = await run()
  assert.equal(server.uploads.length, 2)
  assert.equal(server.submissions.length, 1)
  const fallback = result.node.data.params.customNode.fallbackSnapshot
  assert.match(fallback.summary, /Local portrait/)
  const asset = await store.resolveAsset(fallback.outputAssetId)
  assert.deepEqual(await fs.readFile(asset.filePath), mp4)
})
