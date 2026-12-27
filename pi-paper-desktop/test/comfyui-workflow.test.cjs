const test = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { tmpdir } = require('node:os')
const { serveComfyFixture } = require('./fixtures/comfyui-server.cjs')
const { mp4, wav } = require('../scripts/smoke-pi-extensions.cjs')
const { createLocalProjectStore } = require('../src/project-store.cjs')
const { resolveLocalMediaOperationSource } = require('../src/media-postprocess.cjs')
const comfy = require('../src/comfyui.cjs')
const { runComfyTask } = require('../src/generation-worker.cjs')
const { discoverModelBindings } = require('../src/model-capability-discovery.cjs')
const resize = require('../../examples/comfyui/resize-image-api.json')

const portrait = {
  1: { class_type: 'LoadImage', inputs: { image: 'avatar.png' } },
  2: { class_type: 'LoadAudio', inputs: { audio: 'sample.wav' } },
  3: { class_type: 'Portrait', inputs: { image: ['1', 0], audio: ['2', 0], prompt: 'private', strength: 0.4, animate: true } },
  4: { class_type: 'SaveVideo', inputs: { video: ['3', 0], filename_prefix: 'video/test' } },
  5: { class_type: 'SaveAudioAdvanced', inputs: { audio: ['2', 0], format: 'wav', filename_prefix: 'test' } },
}
const input = (server, graph, options = {}) => ({ endpoint: server.endpoint, workflow: {
  name: 'Local', trusted: true, source: JSON.stringify(graph), ...options,
} })
async function fixture(t) {
  const server = await serveComfyFixture()
  t.after(server.close)
  return server
}

test('prefer /api and fall back only for a missing read-only probe, never after submitting a prompt', async t => {
  const server = await fixture(t)
  await comfy.probe(server.endpoint)
  assert.deepEqual(server.requests.splice(0), ['/api/system_stats', '/system_stats', '/object_info/CheckpointLoaderSimple'])
  server.apiPrefix = true
  server.prompt404 = true
  const saved = await comfy.changeConfig(comfy.readConfig({}), input(server, resize))
  const [workflow] = saved.workflows
  const parent = await fs.mkdtemp(path.join(tmpdir(), 'vp-comfy-api-'))
  t.after(() => fs.rm(parent, { recursive: true, force: true }))
  const file = path.join(parent, 'input.png')
  await fs.writeFile(file, server.png)
  const job = { providerType: 'local', providerId: 'comfyui', modelId: workflow.id, workflow, modality: 'image',
    taskId: randomUUID(), prompt: '', endpoint: server.endpoint, inputPaths: [file],
    parameters: { referenceImages: ['vibe://app/assets/' + randomUUID()] } }
  const phases = []
  await assert.rejects(comfy.generate(job, event => phases.push(event.phase)), { code: 'COMFYUI_HTTP', statusCode: 404 })
  assert.deepEqual(phases, ['submitting'])
  assert.ok(server.requests.every(url => url.startsWith('/api/')))
  assert.deepEqual(server.requests.slice(-2), ['/api/upload/image', '/api/prompt'])
  assert.equal(server.requests.filter(url => url.endsWith('/prompt')).length, 1)
})

test('inspect and activate only the selected upstream graph without a checkpoint, leaking no paths or prompt', async t => {
  const server = await fixture(t)
  const { endpoint } = server
  const source = JSON.stringify({ prompt: portrait })
  const info = await comfy.inspectWorkflow({ endpoint, source })
  assert.deepEqual(info.outputs.map(o => o.modality), ['video', 'audio'])
  assert.deepEqual(info.inputs.map(i => i.kind), ['image', 'audio'])
  assert.equal(info.promptField, '3.prompt')
  assert.equal(info.graph, undefined)
  assert.equal(server.requests.includes('/object_info/SaveAudioAdvanced'), false)
  const enable = input(server, portrait, { exposedFields: ['3.strength'] })
  const saved = await comfy.changeConfig(comfy.readConfig({}), enable)
  const config = comfy.readConfig({ comfyui: saved, comfyuiRevision: 1 })
  const [workflow] = config.workflows
  assert.equal(workflow.graph[5], undefined)
  assert.equal(workflow.graph[2].inputs.audio, '')
  const catalog = comfy.withComfyUI({ providers: [], models: [] }, { comfyui: saved })
  assert.equal(catalog.models[0].enabled, false)
  assert.equal(catalog.providers[0].configured, true)
  assert.deepEqual(catalog.providers[0].enabledModelIds, [workflow.id])
  assert.doesNotMatch(JSON.stringify(catalog.models), /private|avatar.png|class_type|sample.wav|127\.0\.0\.1/)
  const { bindings } = discoverModelBindings(catalog, { modality: 'video', referenceInputs: ['image', 'audio'] })
  assert.equal(bindings[0].available, true)
  assert.equal(bindings[0].id, workflow.id)
  const again = await comfy.changeConfig(config, enable)
  assert.deepEqual(again, saved)
  const additional = await comfy.changeConfig(config, input(server, portrait, { name: 'Audio', outputId: '5' }))
  assert.equal(additional.workflows.length, 2)
  const builtIn = await comfy.changeConfig(additional, { endpoint, checkpoint: server.checkpoints[0] })
  assert.deepEqual(await comfy.changeConfig(builtIn, { checkpoint: null }), additional)
  const removed = await comfy.changeConfig(config, { removeWorkflowId: workflow.id })
  assert.equal(removed, null)
  assert.equal(server.submissions.length, 0)
})

test('unsafe or incomplete workflow imports, cloud nodes, ambiguous ports and invalid bindings fail closed', async t => {
  const server = await fixture(t)
  const save = (graph, options) => comfy.changeConfig(comfy.readConfig({}), input(server, graph, options))
  await assert.rejects(save({ nodes: [], links: [] }), /API/)
  await assert.rejects(save(resize, { trusted: false }), /信任/)
  await assert.rejects(save(resize, { promptField: '2.width' }), /映射/)
  await assert.rejects(save(resize, { inputOrder: { '1.image': 1 } }), /序号/)
  await assert.rejects(save(resize, { outputId: '1' }), /保存节点/)
  await assert.rejects(save({ ...resize, 1: { class_type: 'MissingNode', inputs: {} } }), /MissingNode/)
  for (const image of [['2', 0], ['404', 0], 'https://example.org', '/tmp/avatar.png', '../private', 'C:\\secret']) {
    await assert.rejects(save({ ...resize, 1: { class_type: 'LoadImage', inputs: { image } } }))
  }
  for (const key of ['api_key', 'auth_token', 'url', 'file_path', '__proto__']) {
    await assert.rejects(save({ ...resize, 1: { class_type: 'LoadImage', inputs: { image: 'x', [key]: 'x' } } }))
  }
  server.definitions.ImageScale.api_node = true
  await assert.rejects(save(resize), /云端/)
  assert.equal(server.submissions.length, 0)
  assert.equal(server.uploads.length, 0)
})

test('only mapped fields and project media reach a local task, respecting value types and numeric bounds', async t => {
  const server = await fixture(t)
  const saved = await comfy.changeConfig(comfy.readConfig({}), input(server, resize, { exposedFields: ['2.width', '2.crop'] }))
  const config = comfy.readConfig({ comfyui: saved, comfyuiRevision: 7 })
  const referenceImages = ['vibe://app/assets/' + randomUUID()]
  const snapshot = (values, params = {}) => comfy.snapshotParameters({ modelId: config.workflows[0].id, modality: 'image', prompt: '',
    parameters: { referenceImages, workflowParameters: values, ...params } }, config)
  const result = snapshot({ '2.width': 600 })
  assert.equal(result.comfyuiRevision, 7)
  assert.deepEqual(result.workflowParameters, { '2.width': 600, '2.crop': 'center' })
  for (const values of [{ '2.width': 8193 }, { '2.width': 10.5 }, { '2.width': '55' }, { '2.crop': 'evil' }, { '2.height': 700 }]) {
    assert.throws(() => snapshot(values), { code: 'COMFYUI_INPUT' })
  }
  for (const params of [{ workflow: portrait }, { count: 2 }, { referenceImages: [] }, { referenceImages: ['file:///tmp/a.png'] },
    { referenceImages: ['http://localhost:8000'] }, { referenceAudios: referenceImages }]) {
    assert.throws(() => snapshot({}, params), { code: 'COMFYUI_INPUT' })
  }
})

for (const [modality, outputId, extension, key, bytes] of [['video', '4', 'mp4', 'images', mp4], ['audio', '5', 'wav', 'audio', wav]]) {
  test('project ' + modality + ' uploads, snapshot, restart and output persist without duplicate submission', async t => {
    const server = await fixture(t)
    Object.assign(server, { key, extension, bytes, outputId })
    const saved = await comfy.changeConfig(comfy.readConfig({}), input(server, portrait, { outputId }))
    const config = comfy.readConfig({ comfyui: saved, comfyuiRevision: 1 })
    const [workflow] = config.workflows
    const store = createLocalProjectStore()
    const root = await fs.mkdtemp(path.join(tmpdir(), 'vp-workflow-'))
    t.after(async () => {
      await store.close()
      await fs.rm(root, { recursive: true, force: true })
    })
    const { project, directory } = await store.createProject(root, 'Project')
    const { projectId, canvasId } = project
    const { node } = await store.createNode({ projectId, canvasId, expectedVersion: 0, type: modality, params: {}, idempotencyKey: 'target' })
    const inputPaths = []
    const parameters = {}
    const isVideo = modality === 'video'
    if (isVideo) parameters.workflowParameters = { '3.strength': 0.8, '3.animate': false }
    for (const { kind } of workflow.inputs) {
      const file = path.join(root, kind === 'image' ? 'input.png' : 'input.wav')
      await fs.writeFile(file, kind === 'image' ? server.png : wav)
      const { assetId } = await store.importAsset(file, projectId, kind)
      const ref = 'vibe://app/assets/' + assetId
      parameters[comfy.references[kind]] = [ref]
      inputPaths.push(await resolveLocalMediaOperationSource(ref, { localCore: { request: () => store.resolveAsset(assetId) },
        projectId, projectDirectory: directory, modality: kind }))
    }
    const identity = { providerId: 'comfyui', providerType: 'local', modelId: workflow.id, modality, idempotencyKey: 'run' }
    const prompt = isVideo ? '大家好' : ''
    const snapshot = comfy.snapshotParameters({ ...identity, prompt, parameters }, config)
    const { taskId } = await store.createTask({ ...identity, nodeId: node.id, canvasVersion: 1, canvasId, projectId, parameters: snapshot })
    const { outputDirectory } = await store.claimNextTask(projectId)
    const job = { ...identity, taskId, prompt, parameters: snapshot, endpoint: server.endpoint, outputDirectory, workflow }
    await assert.rejects(runComfyTask({ ...job, inputPaths }, { checkpoint: async checkpoint => {
      await store.recordProviderCheckpoint(projectId, taskId, checkpoint)
      if (checkpoint.phase === 'submitted') throw new Error('restart')
    } }), /restart/)
    const graph = server.submissions[0].prompt
    assert.equal(graph[outputId].inputs.filename_prefix, 'VibePaper/' + taskId)
    if (isVideo) {
      assert.equal(graph[3].inputs.prompt, prompt)
      assert.equal(graph[3].inputs.strength, 0.8)
      assert.equal(graph[3].inputs.animate, false)
      assert.equal(graph[5], undefined)
      assert.ok(server.uploads[0].bytes.includes(server.png))
    } else assert.equal(graph[4], undefined)
    assert.ok(server.uploads.at(-1).bytes.includes(wav))
    assert.equal(graph[2].inputs.audio, server.uploads.at(-1).name)
    await store.close()
    await store.openProject(directory)
    const claimed = await store.claimNextTask(projectId)
    const result = await runComfyTask({ ...job, parameters: claimed.parameters, remoteTaskId: claimed.providerCheckpoint.remoteTaskId },
      { checkpoint: () => assert.fail('duplicate') })
    await store.recordTaskSucceeded(projectId, taskId, result.outputPath)
    assert.deepEqual(await fs.readFile(path.join(directory, '.vibepaper', result.outputPath)), bytes)
    assert.equal(server.submissions.length, 1)
    assert.equal(server.uploads.length, workflow.inputs.length)
  })
}

test('select another output when the first branch is invalid and validate dynamic format options', async t => {
  const server = await fixture(t)
  const graph = structuredClone(portrait)
  graph[3].inputs.image = ['missing', 0]
  server.definitions.SaveAudioAdvanced.input.required.format = ['COMFY_DYNAMICCOMBO_V3', {
    options: [{ key: 'mp3', inputs: { required: { quality: ['COMBO', { options: ['128k', '320k'] }] } } }],
  }]
  graph[5].inputs.format = 'mp3'
  graph[5].inputs['format.quality'] = '320k'
  const request = { endpoint: server.endpoint, source: JSON.stringify(graph) }
  const first = await comfy.inspectWorkflow(request)
  assert.equal(first.outputs.length, 2)
  assert.match(first.error, /连接/)
  const audio = await comfy.inspectWorkflow({ ...request, outputId: '5' })
  assert.equal(audio.error, undefined)
  assert.equal(audio.fields[0].id, '5.format.quality')
  assert.deepEqual(audio.fields[0].choices, ['128k', '320k'])
  graph[5].inputs['format.quality'] = 'invalid'
  await assert.rejects(comfy.changeConfig(comfy.readConfig({}), input(server, graph, { outputId: '5' })), /quality/)
  assert.equal(server.submissions.length, 0)
})

test('input order is explicit, validation is repeated before upload and paths cannot be substituted', async t => {
  const server = await fixture(t)
  const graph = structuredClone(resize)
  graph[7] = { class_type: 'LoadImage', inputs: { image: 'second.png' } }
  graph[2].inputs.second = ['7', 0]
  server.definitions.ImageScale.input.required.second = ['IMAGE']
  const config = await comfy.changeConfig(comfy.readConfig({}), input(server, graph, { inputOrder: { '1.image': 1, '7.image': 0 } }))
  const [workflow] = config.workflows
  assert.deepEqual(workflow.inputs.map(i => i.index), [1, 0])
  const params = { referenceImages: [1, 2].map(() => 'vibe://app/assets/' + randomUUID()) }
  const job = { taskId: randomUUID(), outputDirectory: tmpdir(), modality: 'image', endpoint: server.endpoint, workflow,
    prompt: '', parameters: params, modelId: workflow.id, providerId: 'comfyui', providerType: 'local', inputPaths: ['x', 'y'] }
  const checkpoint = () => assert.fail('must not submit')
  server.definitions.ImageScale.api_node = true
  await assert.rejects(runComfyTask(job, { checkpoint }), /云端/)
  assert.equal(server.uploads.length, 0)
  server.definitions.ImageScale.api_node = false
  const parent = await fs.mkdtemp(path.join(tmpdir(), 'vp-input-'))
  t.after(() => fs.rm(parent, { recursive: true, force: true }))
  const photo = path.join(parent, 'frame.png')
  await fs.writeFile(photo, server.png)
  server.uploadFolder = '../unsafe'
  await assert.rejects(runComfyTask({ ...job, inputPaths: [photo, photo] }, { checkpoint }), /上传/)
  assert.equal(server.submissions.length, 0)
})
