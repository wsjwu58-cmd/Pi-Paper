const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const test = require('node:test')
const { serveComfyFixture } = require('./fixtures/comfyui-server.cjs')
const comfy = require('../src/comfyui.cjs')
const { runImageTask } = require('../src/generation-worker.cjs')
const { createLocalProjectStore } = require('../src/project-store.cjs')

const identity = { providerType: 'local', providerId: comfy.PROVIDER_ID, modelId: comfy.MODEL_ID, modality: 'image' }
const checkpointName = 'sdxl/base.safetensors'
const task = { ...identity, taskId: randomUUID(), checkpointName, prompt: 'mountains', parameters: { ratio: '16:9', size: '1K' } }

test('ComfyUI only probes loopback, rejects redirects and filters unsafe file names', async t => {
  for (const endpoint of ['http://example.com:8188', 'http://127.0.0.1:8188/other', 'https://localhost:8188',
    'http://user:secret@localhost:80', 'http://localhost:70000', 'http://localhost:1234?token=abc', 'http://127.0.0.1.evil.test:8188']) {
    await assert.rejects(comfy.probe(endpoint), { code: 'COMFYUI_ADDRESS' })
  }
  const server = await serveComfyFixture()
  t.after(server.close)
  server.checkpoints.push('../../other', 'C:\\data', 'https://example.org', null)
  assert.deepEqual(await comfy.probe(server.endpoint.replace('127.0.0.1', 'localhost') + '/'), {
    endpoint: server.endpoint, checkpoints: ['sd15.safetensors', checkpointName],
  })
  assert.equal(server.submissions.length, 0)
  server.redirect = true
  await assert.rejects(comfy.probe(server.endpoint), { code: 'COMFYUI_HTTP' })
  assert.equal(server.requests.includes('/redirected'), false)
})

test('ComfyUI configuration and task snapshots keep generation local and repeatable', () => {
  const registry = { providers: [], models: [] }
  assert.equal(comfy.withComfyUI(registry, {}).models[0].enabled, false)
  const settings = { comfyuiRevision: 1, comfyui: { endpoint: 'http://localhost:8188', checkpoint: checkpointName } }
  const { models: [binding], providers: [provider] } = comfy.withComfyUI(registry, settings)
  assert.equal(binding.enabled, true)
  assert.equal(binding.providerType, 'local')
  assert.deepEqual(provider.enabledModelIds, [binding.id])
  assert.deepEqual(provider.credentialFields, [])
  const config = comfy.readConfig(settings)
  const parameters = comfy.snapshotParameters(task, config)
  assert.deepEqual(comfy.snapshotParameters(task, config), parameters)
  assert.equal(parameters.comfyuiRevision, 1)
  assert.ok(Number.isSafeInteger(parameters.seed))
  assert.equal(JSON.stringify(parameters).includes(config.endpoint), false)
  for (const invalid of [{ ratio: 'invalid' }, { size: '8K' }, { count: 2 }, { seed: -2 }, { referenceImages: ['url'] }]) {
    assert.throws(() => comfy.snapshotParameters({ ...task, parameters: invalid }, config), { code: 'COMFYUI_INPUT' })
  }
  assert.throws(() => comfy.snapshotParameters(task, comfy.readConfig({})), { code: 'COMFYUI_DISABLED' })
})

test('ComfyUI resumes submitted work through the project ledger without posting a second prompt', async t => {
  const server = await serveComfyFixture()
  t.after(server.close)
  const parent = await fs.mkdtemp(path.join(tmpdir(), 'vp-comfy-store-'))
  const store = createLocalProjectStore()
  t.after(async () => {
    await store.close()
    await fs.rm(parent, { recursive: true, force: true })
  })
  const { project, directory } = await store.createProject(parent, 'Test')
  const { projectId, canvasId } = project
  const node = await store.createNode({ projectId, canvasId, expectedVersion: 0, type: 'image', params: {}, idempotencyKey: 'image' })
  const parameters = comfy.snapshotParameters(task, { revision: 1, checkpoint: checkpointName })
  const create = key => store.createTask({ ...identity, parameters, nodeId: node.node.id, projectId, canvasId, canvasVersion: 1, idempotencyKey: key })
  const { taskId } = await create('generate')
  const { outputDirectory } = await store.claimNextTask(projectId)
  const job = { ...task, endpoint: server.endpoint, taskId, outputDirectory, parameters }
  await assert.rejects(runImageTask(job, { checkpoint: async checkpoint => {
    await store.recordProviderCheckpoint(projectId, taskId, checkpoint)
    if (checkpoint.phase === 'submitted') throw new Error('test restart')
  } }), /test restart/)
  await store.close()
  await store.openProject(directory)
  const claimed = await store.claimNextTask(projectId)
  assert.equal(claimed.providerCheckpoint.remoteTaskId, 'fixture-1')
  const restored = { ...job, parameters: claimed.parameters, remoteTaskId: claimed.providerCheckpoint.remoteTaskId }
  const { outputPath } = await runImageTask(restored, { checkpoint: () => assert.fail('duplicate submission') })
  await store.recordTaskSucceeded(projectId, taskId, outputPath)
  assert.deepEqual(await fs.readFile(path.join(directory, '.vibepaper', outputPath)), server.png)
  assert.equal(server.submissions.length, 1)
  const graph = server.submissions[0].prompt
  assert.deepEqual(graph['5'].inputs, { width: 1536, height: 864, batch_size: 1 })
  assert.equal(graph['4'].inputs.ckpt_name, checkpointName)
  assert.equal(graph['6'].inputs.text, task.prompt)
  assert.equal(graph['3'].inputs.seed, parameters.seed)
  const uncertain = await create('ambiguous')
  await store.claimNextTask(projectId)
  await store.recordProviderCheckpoint(projectId, uncertain.taskId, { phase: 'submitting' })
  await store.recordTaskFailed(projectId, uncertain.taskId, 'TIMEOUT', 'test')
  await assert.rejects(store.retryTask(projectId, uncertain.taskId), /提交结果待确认/)
})

test('ComfyUI rejects wrong task outputs, failed history, bad bytes and cancelled polling', async t => {
  const server = await serveComfyFixture()
  t.after(server.close)
  server.submissions.push({ client_id: task.taskId })
  const job = { ...task, endpoint: server.endpoint, remoteTaskId: 'fixture-1', outputDirectory: tmpdir() }
  const checkpoint = () => assert.fail('unexpected post')
  server.subfolder = '../unsafe'
  await assert.rejects(runImageTask(job, { checkpoint }), { code: 'COMFYUI_OUTPUT' })
  server.subfolder = 'VibePaper'
  server.failure = true
  await assert.rejects(runImageTask(job, { checkpoint }), { code: 'COMFYUI_EXECUTION' })
  server.failure = false
  server.bytes = Buffer.from('<html>bad response</html>')
  await assert.rejects(runImageTask(job, { checkpoint }), { code: 'COMFYUI_OUTPUT' })
  server.waiting = true
  await assert.rejects(runImageTask(job, { checkpoint, signal: AbortSignal.timeout(40) }), { code: 'COMFYUI_TIMEOUT' })
  assert.equal(server.requests.filter(url => url === '/prompt').length, 0)
})
