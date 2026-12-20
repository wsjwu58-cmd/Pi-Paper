const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { createExtensionAgentTools } = require('../../pi-main/packages/vibepaper-agent-service/src/extensions/agent-bridge.ts')
const runtime = process.argv.includes('--staged') ? '../dist/app/src/' : '../src/'
const { createLocalProjectStore } = require(runtime + 'project-store.cjs')
const { createExtensionHostManager } = require(runtime + 'extension-host-manager.cjs')
const { createExtensionRpc, registerExtensionIpc } = require(runtime + 'extension-ipc.cjs')
const { executeCreatorExtensions } = require(runtime + 'creator-extensions.cjs')

const sample = path.resolve(__dirname, '../../examples/extensions/digital-human')
const extensionId = 'project:digital-human'
const toolName = 'create_digital_human_pipeline'
const commandId = 'digital-human.export-brief'
const script = '大家好，今天我们来体验数字人播报。'
const png = Buffer.from(require(runtime + 'marketplace-example.cjs').components.find(c => c.type === 'asset').data.base64, 'base64')
// One second of 8 kHz mono PCM silence.
const wav = Buffer.concat([Buffer.from('52494646a43e000057415645666d74201000000001000100401f0000803e00000200100064617461803e0000', 'hex'), Buffer.alloc(16000)])
// One gray 16x16 H.264 baseline IDR frame, duration 1 s. A complete MP4 (ftyp, mdat, moov).
const mp4 = Buffer.from(`
AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAQbWRhdAAAAARluEk8AAACSG1vb3YAAABsbXZoZAAAAAAAAAAA
AAAAAAAAA+gAAAPoAAEAAAEAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAIAAAHUdHJhawAAAFx0a2hkAAAAAwAAAAAAAAAAAAAAAQAAAAAAAAPoAAAAAAAAAAAAAAAA
AAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAQAAAAEAAAAAABcG1kaWEAAAAgbWRoZAAAAAAAAAAA
AAAAAAAAA+gAAAPoVcQAAAAAACFoZGxyAAAAAAAAAAB2aWRlAAAAAAAAAAAAAAAAAAAAASdtaW5mAAAAFHZtaGQAAAABAAAA
AAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAADnc3RibAAAAINzdHNkAAAAAAAAAAEAAABzYXZj
MQAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAQABAASAAAAEgAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAABj//wAAAB1hdmNDAULACv/hAAZnQsAK2nkBAARozjiAAAAAGHN0dHMAAAAAAAAAAQAAAAEAAAPoAAAAHHN0c2MAAAAA
AAAAAQAAAAEAAAABAAAAAQAAABRzdHN6AAAAAAAAAAgAAAABAAAAFHN0Y28AAAAAAAAAAQAAACg=
`, 'base64')

function engineResponse(route) {
  if (route === '/tts') return Response.json({ audioMimeType: 'audio/wav', audioBase64: wav.toString('base64') })
  if (route === '/render') return new Response(mp4, { headers: { 'Content-Type': 'video/mp4' } })
  return new Response(null, { status: 404 })
}

async function startEngine() {
  const requests = []
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      requests.push({ method: req.method, path: req.url, body: JSON.parse(Buffer.concat(chunks)) })
      const response = engineResponse(req.url)
      res.writeHead(response.status, Object.fromEntries(response.headers))
      res.end(Buffer.from(await response.arrayBuffer()))
    } catch {
      res.writeHead(400).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { requests, endpointUrl: 'http://127.0.0.1:' + server.address().port, server }
}

// Adapt Electron's local-core message names to the actual in-process project store.
function projectCore(store) {
  return { async request(method, input) {
    switch (method) {
      case 'project:get-active': return store.getActiveProject()
      case 'canvas:load': return store.loadCanvas(input.projectId, input.canvasId)
      case 'canvas:create-node': return store.createNode(input)
      case 'canvas:connect': return store.connectEdge(input)
      case 'canvas:save': return store.saveCanvas(input)
      case 'asset:resolve': return store.resolveAsset(input.assetId)
      case 'asset:rename': return store.renameAsset(input.projectId, input.assetId, input.name)
      case 'asset:import': {
        const asset = await store.importAsset(input.sourcePath, input.projectId, input.assetKind)
        // Remove the sample's scratch file before checking the project-owned copy.
        assert.equal(path.dirname(input.sourcePath), path.resolve(os.tmpdir()))
        assert.match(path.basename(input.sourcePath), /^digital-human-[a-f0-9-]{36}\.mp4$/)
        await fs.unlink(input.sourcePath)
        return asset
      }
      default: throw new Error('Unexpected core request ' + method)
    }
  } }
}

async function withExtension(run, workerPath) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vp-digital-human-')))
  const store = createLocalProjectStore()
  let manager
  try {
    const { directory, project: { projectId, canvasId } } = await store.createProject(root, 'broadcast')
    const scope = { projectId, canvasId }
    const core = projectCore(store)
    const events = []
    const send = (name, event) => events.push({ name, ...event })
    const rpc = createExtensionRpc({ core, activeDirectory: () => directory, send })
    const userDataDirectory = path.join(root, 'user')
    manager = createExtensionHostManager({ workerPath, userDataDirectory, projectDirectory: directory, ...rpc })
    const handlers = new Map()
    const sender = {}
    registerExtensionIpc({ handle: (key, fn) => handlers.set(key, fn) }, {
      core, extensionHostManager: manager, userDataDirectory, send, respondUiPrompt: rpc.respondUiPrompt,
      assertTrustedSender: event => assert.equal(event, sender),
      withProject(id, fn) { assert.equal(id, projectId); return fn(directory) },
    })
    const invoke = (method, ...args) => handlers.get('desktop:extensions:' + method)(sender, ...args)
    const authorize = () => assert.equal(store.getActiveProject().projectId, projectId)
    const creator = (action, input) => executeCreatorExtensions({
      extensionHostManager: manager, directory, action, input, authorize, reauthorize: authorize, assertCreatorMode: authorize,
    })
    const packageDir = path.join(directory, '.vibepaper/extensions/digital-human')
    let lastReceipt
    for (const file of ['README.md', 'skills/digital-human/SKILL.md', 'extensions/index.ts', 'package.json']) {
      const content = await fs.readFile(path.join(sample, file), 'utf8')
      lastReceipt = await creator('ext_write', { relativePath: 'digital-human/' + file, content })
      assert.equal(lastReceipt.requiresUserTrust, false)
      assert.equal(await fs.readFile(path.join(packageDir, file), 'utf8'), content)
    }
    // Creator Mode auto-trusts and hot-reloads as soon as the entry exists.
    assert.equal(lastReceipt.status, 'trusted')
    assert.equal(lastReceipt.autoTrusted, true)
    assert.equal(lastReceipt.loaded, true)
    assert.deepEqual(lastReceipt.diagnostics, [])
    const loaded = await invoke('list', projectId)
    assert.deepEqual(loaded.diagnostics, [])
    assert.equal(loaded.extensions.length, 1)
    const [entry] = loaded.extensions
    assert.equal(entry.extensionId, extensionId)
    assert.equal(entry.status, 'trusted')
    assert.match(entry.sourcePreview, /defineExtension/)
    assert.equal(loaded.contributions.nodeTypes[0].id, 'digital-human')
    assert.equal(loaded.contributions.tools[0].name, toolName)
    assert.equal(loaded.contributions.canvasCommands[0].id, commandId)
    // Manual revoke still blocks execution and stale digest trust is rejected.
    const revokedOnce = await invoke('revoke', projectId, extensionId)
    assert.equal(revokedOnce.extensions[0].status, 'revoked')
    await assert.rejects(manager.invokeTool({ extensionId, name: toolName }), /Unknown extension contribution/)
    await assert.rejects(invoke('trust', projectId, extensionId, 'stale'), /代码已变更/)
    const reTrusted = await invoke('trust', projectId, extensionId, entry.digest)
    assert.equal(reTrusted.extensions[0].status, 'trusted')
    assert.deepEqual((await invoke('reload', projectId)).contributions, loaded.contributions)
    const bridge = createExtensionAgentTools({
      tools: loaded.contributions.tools, reservedToolNames: [], invokeTool: payload => manager.invokeTool(payload),
    })
    assert.deepEqual(bridge.diagnostics, [])
    const load = () => store.loadCanvas(projectId, canvasId)
    const pipeline = async params => (await bridge.tools[0].execute('setup', params)).details
    const brief = selectedNodeIds => invoke('execute-command', { ...scope, extensionId, commandId, selectedNodeIds })
    return await run({ root, directory, packageDir, scope, store, load, manager, creator, invoke, events,
      pipeline, brief, definition: loaded.contributions.nodeTypes[0] })
  } finally {
    await manager?.shutdown()
    await store.close()
    await fs.rm(root, { recursive: true, force: true })
  }
}

async function runSmoke(engine) {
  await withExtension(async ({ root, directory, packageDir, scope, store, load, invoke, events, pipeline, brief, definition }) => {
    const { projectId } = scope
    const { avatarNodeId, scriptNodeId, videoNodeId, canvasVersion } = await pipeline({ script, endpointUrl: engine.endpointUrl })
    const canvas = load()
    assert.equal(canvasVersion, 5)
    assert.equal(canvas.version, canvasVersion)
    assert.deepEqual(events.filter(e => e.canvasChanged).map(e => e.version), [1, 2, 3, 4, 5])
    assert.deepEqual(canvas.nodes.map(n => [n.id, n.type]), [[avatarNodeId, 'image'], [scriptNodeId, 'text'], [videoNodeId, 'video']])
    assert.deepEqual(canvas.edges.map(e => [e.source, e.target, e.targetHandle]),
      [[avatarNodeId, videoNodeId, 'avatar'], [scriptNodeId, videoNodeId, 'script']])
    const custom = canvas.nodes.find(n => n.id === videoNodeId).data.params.customNode
    assert.deepEqual(custom.ports, definition.ports)
    assert.deepEqual(custom.schema, definition.schema)
    const source = path.join(root, 'avatar.png')
    await fs.writeFile(source, png)
    const avatar = await store.importAsset(source, projectId, 'image')
    await fs.unlink(source)
    const { version } = await store.updateNode({ ...scope, nodeId: avatarNodeId, expectedVersion: canvasVersion,
      idempotencyKey: 'attach-avatar', params: { name: '主持人', assetId: avatar.assetId } })
    const input = { ...scope, nodeId: videoNodeId, expectedVersion: version }
    const saved = await invoke('execute-node', input)
    assert.equal(saved.version, version + 1)
    await assert.rejects(invoke('execute-node', input), /CANVAS_VERSION_CONFLICT/)
    const voiceId = 'zh-warm-female'
    assert.deepEqual(engine.requests, [
      { method: 'POST', path: '/tts', body: { text: script, voiceId } },
      { method: 'POST', path: '/render', body: { engine: 'local-musetalk', motionScale: 1, voiceId, script,
        avatarMimeType: 'image/png', avatarBase64: png.toString('base64'),
        audioMimeType: 'audio/wav', audioBase64: wav.toString('base64') } },
    ])
    const snapshot = saved.node.data.params.customNode.fallbackSnapshot
    assert.equal(snapshot.summary, '数字人播报（local-musetalk）')
    assert.ok(snapshot.outputAssetId)
    assert.equal(snapshot.outputText, null)
    assert.ok(Number.isFinite(Date.parse(snapshot.capturedAt)))
    assert.equal(saved.node.data.params.lastOutputUrl, 'vibe://app/assets/' + snapshot.outputAssetId)
    const asset = (await store.listAssets(projectId)).find(a => a.assetId === snapshot.outputAssetId)
    assert.equal(asset.name, 'digital-human.mp4')
    assert.equal(asset.mimeType, 'video/mp4')
    async function verifyVideo() {
      const { filePath, mimeType } = await store.resolveAsset(snapshot.outputAssetId)
      assert.equal(mimeType, 'video/mp4')
      assert.equal(path.extname(filePath), '.mp4')
      assert.ok(filePath.startsWith(path.join(directory, '.vibepaper', 'assets') + path.sep))
      assert.deepEqual(await fs.readFile(filePath), mp4)
    }
    await verifyVideo()
    assert.deepEqual(await brief([avatarNodeId, scriptNodeId, videoNodeId]), { count: 3, scripts: [script], avatars: ['主持人'] })
    assert.equal(events.at(-1).method, 'notify')
    assert.match(events.at(-1).args[0], /3 个节点/)
    const revoked = await invoke('revoke', projectId, extensionId)
    assert.equal(revoked.extensions[0].status, 'revoked')
    assert.deepEqual(revoked.contributions.nodeTypes, [])
    await assert.rejects(invoke('execute-node', { ...input, expectedVersion: saved.version }), /扩展不可用/)
    await fs.rm(packageDir, { recursive: true })
    await store.close()
    await store.openProject(directory)
    assert.deepEqual((await invoke('reload', projectId)).extensions, [])
    const reopened = load()
    assert.equal(reopened.version, saved.version)
    const node = reopened.nodes.find(n => n.id === videoNodeId)
    assert.equal(node.type, 'video')
    assert.deepEqual(node.data.params.customNode, saved.node.data.params.customNode)
    assert.equal(node.data.params.lastOutputUrl, 'vibe://app/assets/' + snapshot.outputAssetId)
    await verifyVideo()
  }, engine.workerPath)
}

module.exports = {
  withExtension, startEngine, engineResponse, runSmoke, png, wav, mp4,
  workerPath: require.resolve(runtime + '../dist/extension-host-worker.cjs'),
}
if (require.main === module) {
  startEngine().then(async engine => {
    try {
      await runSmoke(engine)
      console.log('Digital human passed: Creator write, trust/reload, Agent pipeline, TTS/render, MP4 import, brief and uninstall/reopen.')
    } finally { await engine.server[Symbol.asyncDispose]() }
  }).catch(error => { console.error(error); process.exitCode = 1 })
}
