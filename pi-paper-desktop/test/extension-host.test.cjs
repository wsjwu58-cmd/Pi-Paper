const { test, before } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { discoverExtensions } = require('../src/extension-discovery.cjs')
const { createExtensionTrustStore } = require('../src/extension-trust.cjs')
const { createExtensionHostManager } = require('../src/extension-host-manager.cjs')

const bundle = path.resolve(__dirname, '../dist/extension-host-worker.cjs')
before(async () => {
  const built = await fs.stat(bundle).catch(() => null)
  for (const file of ['../src/extension-host-worker.cjs', '../src/extension-discovery.cjs',
    '../../pi-main/packages/vibepaper-agent-service/src/extensions/types.ts', '../scripts/build-agent-worker.cjs']) {
    if (!built || (await fs.stat(path.resolve(__dirname, file))).mtimeMs > built.mtimeMs) {
      execFileSync(process.execPath, [path.resolve(__dirname, '../scripts/build-agent-worker.cjs')])
      break
    }
  }
})

async function fixture(t, options = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vp-host-')))
  const userDataDirectory = path.join(root, 'user')
  const projectDirectory = path.join(root, 'project')
  const global = path.join(userDataDirectory, 'extensions')
  const project = path.join(projectDirectory, '.vibepaper/extensions')
  const workerPath = path.join(root, 'extension-host-worker.cjs')
  await fs.copyFile(bundle, workerPath)
  const config = { userDataDirectory, projectDirectory, workerPath, ...options }
  const host = createExtensionHostManager(config)
  t.after(async () => {
    await host.shutdown()
    await fs.rm(root, { recursive: true, force: true })
  })
  async function write(name, code) {
    await fs.mkdir(path.dirname(name), { recursive: true })
    await fs.writeFile(name, code)
    return name
  }
  async function trustedLoad() {
    for (const item of (await host.discover()).extensions) await host.trustStore.trust(item)
    const snapshot = await host.reload()
    assert.deepEqual(snapshot.diagnostics, [])
    return snapshot
  }
  return { root, config, host, global, project, write, trustedLoad }
}

test('global, project, local and Pi package discovery is bounded, deterministic and rejects escapes', async t => {
  const { config, global, project, root, write } = await fixture(t)
  const source = 'export default () => {}'
  await write(path.join(global, 'one.ts'), source)
  await write(path.join(project, 'two.ts'), source)
  await write(path.join(global, 'folder/index.js'), source)
  const pkg = path.join(project, 'pkg')
  const manifest = { pi: { extensions: ['./src/main.ts'] }, vibepaper: { extensions: ['second.cjs'] } }
  await write(path.join(pkg, 'package.json'), JSON.stringify(manifest))
  await write(path.join(pkg, 'src/main.ts'), source)
  await write(path.join(pkg, 'second.cjs'), 'module.exports = () => {}')
  const other = await write(path.join(root, 'more.mjs'), source)
  await write(path.join(root, 'extra/package.json'), '{}')
  await write(path.join(root, 'extra/extensions/index.ts'), source)
  config.extraSources = [other, path.join(root, 'extra')]
  await write(path.join(global, 'bad/package.json'), '{"pi":{"extensions":["../one.ts"]}}')
  await write(path.join(global, 'huge.ts'), Buffer.alloc(2 * 1024 * 1024 + 1))
  await fs.symlink(root, path.join(global, 'escape'), 'junction')
  await write(path.join(global, 'linked/index.ts'), source)
  await fs.symlink(root, path.join(global, 'linked/out'), 'junction')
  const { extensions, diagnostics } = await discoverExtensions(config)
  assert.deepEqual(extensions.map(item => item.extensionId), [
    'global:folder', 'global:one.ts', 'project:pkg', 'project:two.ts', 'extra:more.mjs', 'extra:extra',
  ])
  assert.equal(diagnostics.length, 4)
  assert.equal(diagnostics.filter(item => /symlink/.test(item.message)).length, 2)
  assert.equal(extensions[1].sourcePreview, source)
  const item = extensions[2]
  assert.equal(item.entries.length, 2)
  assert.match(item.digest, /^[a-f0-9]{64}$/)
  const digest = async () => (await discoverExtensions(config)).extensions[2].digest
  await write(path.join(pkg, 'node_modules/ignored.js'), 'ignored')
  await write(path.join(pkg, '.git/ignored.js'), 'ignored')
  assert.equal(await digest(), item.digest)
  await write(path.join(pkg, 'src/helper.ts'), source)
  const changed = await digest()
  assert.notEqual(changed, item.digest)
  await write(path.join(pkg, 'package.json'), JSON.stringify({ ...manifest, version: '2' }))
  assert.notEqual(await digest(), changed)
})

test('only the approved revision runs, including after hot reload and revocation', async t => {
  const { host, global, root, config, write } = await fixture(t)
  const marker = path.join(root, 'ran')
  const source = version => `
    import { writeFileSync } from 'node:fs'
    writeFileSync(${JSON.stringify(marker)}, '${version}')
    export default vp => vp.registerTool({name:'version', description:'version', parameters:{},
      execute: () => ['${version}', process.pid] })
  `
  const filename = await write(path.join(global, 'version.ts'), source('a'))
  const initial = await host.reload()
  assert.equal(initial.extensions[0].status, 'untrusted')
  assert.deepEqual(initial.tools, [])
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' })
  await host.trustStore.trust(initial.extensions[0])
  const store = createExtensionTrustStore(config.userDataDirectory)
  assert.equal((await store.load()).schemaVersion, 1)
  const trusted = await host.reload()
  assert.deepEqual(trusted.diagnostics, [])
  assert.equal(trusted.extensions[0].status, 'trusted')
  const tool = trusted.tools[0]
  const [a, firstPid] = await host.invokeTool(tool)
  assert.equal(a, 'a')
  await write(filename, source('b'))
  const changed = await host.reload()
  assert.equal(changed.extensions[0].status, 'changed')
  assert.deepEqual(changed.tools, [])
  await assert.rejects(host.invokeTool(tool), /Unknown extension/)
  assert.equal(await fs.readFile(marker, 'utf8'), 'a')
  await host.trustStore.trust(changed.extensions[0])
  await host.reload()
  const [b, nextPid] = await host.invokeTool(tool)
  assert.equal(b, 'b')
  assert.notEqual(firstPid, nextPid)
  await store.revoke(tool.extensionId)
  assert.equal((await host.reload()).extensions[0].status, 'revoked')
  await store.trust(changed.extensions[0])
  await store.revoke(filename)
  assert.deepEqual((await host.reload()).tools, [])
  await store.trust(changed.extensions[0])
  await host.reload()
  const cachedA = await host.getSnapshot()
  const cachedB = await host.getSnapshot()
  assert.equal(cachedA.tools[0].name, 'version')
  assert.equal(cachedA, cachedB)
  await fs.rm(filename)
  await assert.rejects(host.invokeTool(cachedA.tools[0]), /Extension trust expired/)
})

test('standalone jiti bundle runs TypeScript, virtual modules and every contribution RPC', async t => {
  const { host, project, write, trustedLoad } = await fixture(t)
  await write(path.join(project, 'demo/package.json'), '{"pi":{"extensions":["entry.ts","second.cjs"]}}')
  await write(path.join(project, 'demo/second.cjs'), "module.exports = vp => vp.registerPanel({id:'p',title:'Panel',html:'<p>Hi</p>'})")
  await write(path.join(project, 'demo/helper.ts'), 'export const title: string = "Demo"')
  await write(path.join(project, 'demo/entry.ts'), `
    import { Type } from 'typebox'
    import { Value } from 'typebox/value'
    import { Compile } from 'typebox/compile'
    import { Type as Legacy } from '@sinclair/typebox'
    import { defineExtension } from '@vibepaper/extension-api'
    import { title } from './helper.ts'
    export default defineExtension(async vp => {
      const schema = Type.Object({ value: Legacy.String() })
      const echo = (params: {value:string}) => params.value
      vp.registerTool({name:'check', description:title, parameters:schema,
        execute: params => Value.Check(schema, params) && Compile(schema).Check(params) })
      vp.on('tool_call', echo)
      vp.registerNodeType({id:'node', title, description:title, category:'test', baseType:'text',
        ports:{inputs:[],outputs:[]}, schema, execute: ({params,inputs}) => inputs.prefix + params.value })
      vp.registerCanvasCommand({id:'cmd',title,execute:echo})
      vp.registerExporter({id:'export',title,formats:['json'],execute:echo})
      vp.registerMediaProvider({id:'provider',title,kinds:['image'],execute:echo})
      vp.registerMediaProcessor({id:'processor',title,execute:echo})
    })
  `)
  const snapshot = await trustedLoad()
  const params = { value: 'ok' }
  assert.equal(snapshot.tools[0].parameters.properties.value.type, 'string')
  assert.equal('execute' in snapshot.tools[0], false)
  assert.equal(snapshot.panels[0].id, 'p')
  assert.equal(snapshot.nodeTypes[0].title, 'Demo')
  assert.equal(await host.invokeTool({ ...snapshot.tools[0], params }), true)
  assert.equal(await host.invokeTool(snapshot.tools[0]), false)
  assert.equal(await host.executeNode({ ...snapshot.nodeTypes[0], inputs: { prefix: '!' }, params }), '!ok')
  for (const [method, group] of [['invokeHook', 'hooks'], ['executeCommand', 'canvasCommands'],
    ['executeExporter', 'exporters'], ['invokeMediaProvider', 'mediaProviders'], ['invokeMediaProcessor', 'mediaProcessors']]) {
    assert.equal(await host[method]({ ...snapshot[group][0], params }), 'ok')
  }
})

test('a throwing factory publishes nothing and a crashed invocation is never replayed', async t => {
  const { host, global, write, root } = await fixture(t)
  const log = path.join(root, 'attempts')
  await write(path.join(global, 'bad.ts'), `
    export default vp => {
      vp.registerTool({name:'partial',execute:()=>1})
      throw new Error('bad factory')
    }
  `)
  await write(path.join(global, 'good.mjs'), `
    import { appendFileSync } from 'node:fs'
    export default vp => vp.registerTool({ name:'tool', description:'test', parameters:{},
      execute: ({ crash }) => {
        if (crash) {
          appendFileSync(${JSON.stringify(log)}, '1')
          process.exit(1)
        }
        return process.pid
      } })
  `)
  const { extensions } = await host.discover()
  await Promise.all(extensions.map(host.trustStore.trust))
  const { diagnostics, tools } = await host.reload()
  assert.equal(diagnostics.length, 1)
  assert.match(diagnostics[0].message, /bad factory/)
  assert.deepEqual(tools.map(tool => tool.name), ['tool'])
  const pid = await host.invokeTool(tools[0])
  await assert.rejects(host.invokeTool({ ...tools[0], params: { crash: true } }), /exited|disconnected/)
  assert.notEqual(await host.invokeTool(tools[0]), pid)
  assert.equal(await host.ping(), 'pong')
  assert.equal(await fs.readFile(log, 'utf8'), '1')
  await assert.rejects(host.call('load', { extensions }), /Unknown extension operation/)
})

test('worker environment excludes API keys, credentials and Node preload settings', async t => {
  const { host, global, write, trustedLoad } = await fixture(t)
  const names = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'AGNES_API_KEY', 'ARK_API_KEY',
    'CUSTOM_SECRET_TOKEN', 'DB_PASSWORD', 'private_key', 'NODE_OPTIONS', 'NPM_CONFIG_USERCONFIG']
  for (const name of names) {
    const previous = process.env[name]
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
    process.env[name] = 'sensitive'
  }
  await write(path.join(global, 'env.js'), `
    export default vp => vp.registerTool({name:'env', description:'env', parameters:{},
      execute: () => [process.env.ELECTRON_RUN_AS_NODE, ${JSON.stringify(names)}.filter(key => key in process.env)] })
  `)
  const { tools } = await trustedLoad()
  assert.deepEqual(await host.invokeTool(tools[0]), ['1', []])
})

test('context RPC binds project and extension, and denies generation without explicit host approval', async t => {
  const calls = []
  let approved = false
  const { host, project, write, config, trustedLoad } = await fixture(t, {
    onCanvasRpc: ({ method, projectDir }) => [method, projectDir],
    onAssetsRpc: ({ method, args }) => [method, args],
    onUiRpc: ({ method, args, extensionId }) => [method, args, extensionId],
    onMediaRpc: ({ method, args }) => { calls.push(method); return args },
    approveHostGeneration: ({ method, extensionId }) => {
      assert.equal(method, 'submitHostGeneration')
      assert.equal(extensionId, 'project:rpc.ts')
      return approved
    },
  })
  await write(path.join(project, 'rpc.ts'), `
    export default vp => vp.registerTool({name:'rpc', description:'rpc', parameters:{},
      execute: async ({ submit }, ctx) => {
        if (submit) return ctx.media.submitHostGeneration({ model:'demo', approved:true })
        return Promise.all([ctx.ui.confirm('ok?'), ctx.canvas.getSnapshot(), ctx.assets.get('a'),
          ctx.media.getTask('t'), typeof ctx.media.getApiKey, ctx.projectDir, ctx.extensionId])
      } })
  `)
  const { tools: [tool] } = await trustedLoad()
  const id = tool.extensionId
  assert.deepEqual(await host.invokeTool(tool), [
    ['confirm', ['ok?'], id], ['getSnapshot', config.projectDirectory], ['get', ['a']], ['t'],
    'undefined', config.projectDirectory, id,
  ])
  const submit = { ...tool, params: { submit: true } }
  await assert.rejects(host.invokeTool(submit), /approval required/)
  assert.deepEqual(calls, ['getTask'])
  approved = true
  assert.deepEqual(await host.invokeTool(submit), [{ model: 'demo', approved: true }])
  assert.deepEqual(calls, ['getTask', 'submitHostGeneration'])
  await assert.rejects(host.invokeTool(submit, { signal: AbortSignal.abort() }), /abort/i)
  assert.equal((await host.reload(null)).tools.length, 0)
})

test('aborting a pending approval prevents late submission, and timeout recovers from a stuck handler', async t => {
  const entered = Promise.withResolvers(), approve = Promise.withResolvers()
  let submitted = false
  const { host, global, write, trustedLoad } = await fixture(t, {
    approveHostGeneration: ({ signal }) => { entered.resolve(signal); return approve.promise },
    onMediaRpc: () => { submitted = true },
  })
  await write(path.join(global, 'wait.ts'), `
    export default vp => vp.registerTool({name:'wait', description:'wait', parameters:{},
      execute: ({ hang }, ctx) => {
        if (hang) { while (true) {} }
        return ctx.media.submitHostGeneration({})
      } })
  `)
  const { tools: [tool] } = await trustedLoad()
  const controller = new AbortController()
  const request = host.invokeTool(tool, { signal: controller.signal })
  const signal = await entered.promise
  controller.abort()
  await assert.rejects(request, /abort/i)
  assert.equal(signal.aborted, true)
  approve.resolve(true)
  assert.equal(await host.ping(), 'pong')
  assert.equal(submitted, false)
  await assert.rejects(host.invokeTool({ ...tool, params: { hang: true } }, { timeoutMs: 100 }), /timed out/)
  assert.equal(await host.ping(), 'pong')
})

