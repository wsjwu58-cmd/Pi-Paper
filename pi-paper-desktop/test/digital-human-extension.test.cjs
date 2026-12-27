const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { readFileSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { loadSkillsFromDir } = require('../../pi-main/packages/coding-agent/src/core/skill-loader.ts')
const { withExtension, startEngine, runSmoke, png, wav, mp4, workerPath } = require('../scripts/smoke-pi-extensions.cjs')

test('Creator writes the Pi package, trust loads TypeScript, and invalid inputs fail before media I/O', () =>
  withExtension(async ({ creator, packageDir, definition, manager, load, pipeline }) => {
    const { skills, diagnostics } = loadSkillsFromDir({ dir: path.join(packageDir, 'skills'), source: 'project' })
    assert.deepEqual(diagnostics, [])
    assert.deepEqual(skills.map(skill => skill.name), ['digital-human'])
    assert.equal(skills[0].filePath, path.resolve(packageDir, require(path.join(packageDir, 'package.json')).pi.skills[0]))
    for (const file of ['README.md', 'x/arbitrary.md', 'x/SKILL.md', 'x/skills/../SKILL.md', 'x/other/y/SKILL.md']) {
      await assert.rejects(creator('ext_write', { relativePath: file, content: 'bad' }), /EXTENSION_PATH_INVALID/)
    }
    const { id, extensionId, schema } = definition
    assert.deepEqual(schema.properties.engine.enum, ['host-video', 'comfyui-workflow', 'local-musetalk', 'local-liveportrait', 'local-comfyui'])
    const params = Object.fromEntries(Object.entries(schema.properties).map(([key, field]) => [key, field.default]))
    const run = (inputs, patch) => manager.executeNode({ id, extensionId, inputs, params: { ...params, ...patch } })
    const avatar = { filePath: 'unreadable', mimeType: 'image/png' }
    await assert.rejects(run({}, { engine: 'comfyui-workflow' }), /肖像和声音授权/)
    await assert.rejects(run({}, { engine: 'comfyui-workflow', consentConfirmed: true }), /驱动配音/)
    await assert.rejects(run({}), /人物形象图/)
    await assert.rejects(run({ avatar }), /驱动配音或填写口播台词/)
    await assert.rejects(run({ avatar, script: { text: '  ' } }), /驱动配音或填写口播台词/)
    await assert.rejects(run({ avatar, script: { text: '播报' } }, { endpointUrl: 'file:///tmp' }), /HTTP/)
    await assert.rejects(run({}, { motionScale: 1.6 }), /节点参数/)
    await assert.rejects(pipeline({ endpointUrl: 'invalid' }), /HTTP/)
    assert.equal(load().version, 0)
  }))

test('Agent tool creates a default pipeline and the command summarizes only the selection', () =>
  withExtension(async ({ pipeline, brief, load, events }) => {
    const { avatarNodeId, scriptNodeId, videoNodeId } = await pipeline({ script: '开场白' })
    const canvas = load()
    assert.equal(canvas.nodes.length, 3)
    assert.equal(canvas.edges.length, 2)
    assert.deepEqual(canvas.nodes.find(n => n.id === videoNodeId).data.params.customNode.values,
      { script: '', ratio: '9:16', avatarId: '', consentConfirmed: false, engine: 'local-musetalk', endpointUrl: 'http://127.0.0.1:7860', voiceId: 'zh-warm-female', motionScale: 1 })
    await assert.rejects(brief([]), /INVALID_SELECTION/)
    assert.deepEqual(await brief([scriptNodeId]), { count: 1, scripts: ['开场白'], avatars: [] })
    assert.deepEqual(await brief([avatarNodeId]), { count: 1, scripts: [], avatars: ['人物形象图'] })
    assert.equal(events.filter(e => e.method === 'notify').length, 2)
  }))

// Replace fetch only inside the forked worker. Keep jiti, trust checks, IPC and storage unchanged.
async function offlineEngine(t, alternateFormats = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vp-engine-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const entry = path.join(root, 'worker.cjs')
  const requests = path.join(root, 'requests.jsonl')
  await fs.writeFile(entry, `
    const { appendFileSync } = require('node:fs')
    const { engineResponse, wav, mp4 } = require(${JSON.stringify(require.resolve('../scripts/smoke-pi-extensions.cjs'))})
    globalThis.fetch = async (url, { method, body, signal }) => {
      signal.throwIfAborted()
      const { origin, pathname } = new URL(url)
      if (origin !== 'http://127.0.0.1:19783') throw new Error('Unexpected endpoint')
      appendFileSync(${JSON.stringify(requests)}, JSON.stringify({ method, path: pathname, body: JSON.parse(body) }) + '\\n')
      if (!${alternateFormats}) return engineResponse(pathname)
      if (pathname === '/tts') return new Response(wav, { headers: { 'Content-Type': 'audio/wav' } })
      if (pathname === '/render') return Response.json({ videoBase64: mp4.toString('base64') })
      throw new Error('Unexpected route')
    }
    require(${JSON.stringify(workerPath)})
  `)
  return {
    workerPath: entry, endpointUrl: 'http://127.0.0.1:19783',
    get requests() { return readFileSync(requests, 'utf8').trim().split('\n').map(line => JSON.parse(line)) },
  }
}

test('connected audio bypasses TTS and a JSON MP4 response is decoded', async t => {
  const engine = await offlineEngine(t, true)
  await withExtension(async ({ root, manager, definition: { id, extensionId } }) => {
    const avatar = { filePath: path.join(root, 'avatar.png'), mimeType: 'image/png' }
    const audio = { filePath: path.join(root, 'audio.wav'), mimeType: 'audio/wav' }
    await fs.writeFile(avatar.filePath, png)
    await fs.writeFile(audio.filePath, wav)
    const params = { engine: 'local-comfyui', endpointUrl: engine.endpointUrl + '/', voiceId: 'test', motionScale: 0.5 }
    const result = await manager.executeNode({ id, extensionId, inputs: { avatar, audio }, params })
    try {
      assert.deepEqual(await fs.readFile(result.outputFilePath), mp4)
      assert.equal(result.filename, 'digital-human.mp4')
      assert.equal(result.summary, '数字人播报（local-comfyui）')
      assert.deepEqual(engine.requests.map(r => [r.path, r.body.script, r.body.audioBase64]),
        [['/render', '', wav.toString('base64')]])
    } finally { await fs.unlink(result.outputFilePath) }
  }, engine.workerPath)
})

test('binary TTS and JSON video also survive project import and uninstall', async t => {
  await runSmoke(await offlineEngine(t, true))
})

test('TTS, render, CAS, asset import and fallback after removal and project reopen', async t => {
  let engine
  try { engine = await startEngine() } catch (error) {
    if (error.syscall !== 'listen' || !['EPERM', 'EACCES'].includes(error.code)) throw error
    t.diagnostic('Loopback bind denied. Testing the same JSON TTS and binary MP4 responses via worker-local fetch.')
    engine = await offlineEngine(t)
  }
  try { await runSmoke(engine) } finally { await engine.server?.[Symbol.asyncDispose]() }
})
