const path = require('node:path')
const { fork } = require('node:child_process')
const { discoverExtensions, inspectExtension } = require('./extension-discovery.cjs')
const { createExtensionTrustStore } = require('./extension-trust.cjs')

class HostDenial extends Error {}

const operations = ['invokeTool', 'invokeHook', 'executeNode', 'executeCommand', 'executeExporter',
  'invokeMediaProvider', 'invokeMediaProcessor']
const allowedMethods = {
  canvas: ['getSnapshot', 'getSelection', 'executeCommand'],
  assets: ['list', 'get', 'importFile'],
  media: ['listModels', 'submitHostGeneration', 'getTask', 'waitForTask'],
  ui: ['notify', 'confirm', 'select', 'input', 'form'],
}

function workerEnvironment() {
  // Opt in only to ordinary OS/toolchain settings. Also excludes NODE_OPTIONS,
  // NODE_PATH, proxy credentials, npm config and custom provider key names.
  const keep = /^(path|home|user|username|userprofile|systemroot|windir|comspec|pathext|appdata|localappdata|temp|tmp|tmpdir|lang|lc_all|tz)$/i
  const env = { ELECTRON_RUN_AS_NODE: '1' }
  for (const [name, value] of Object.entries(process.env)) {
    if (keep.test(name)) env[name] = value
  }
  return env
}

function createExtensionHostManager({
  userDataDirectory, projectDirectory = null, extraSources = [],
  workerPath = path.join(__dirname, '../dist/extension-host-worker.cjs'),
  timeoutMs = 30000, onCanvasRpc, onAssetsRpc, onMediaRpc, onUiRpc, approveHostGeneration,
}) {
  const trustStore = createExtensionTrustStore(userDataDirectory)
  const callbacks = { canvas: onCanvasRpc, assets: onAssetsRpc, media: onMediaRpc, ui: onUiRpc }
  let current, lastSnapshot = null, sequence = 0
  let lifecycle = Promise.resolve()

  async function discover(dir = projectDirectory) {
    const { extensions, diagnostics } = await discoverExtensions({ userDataDirectory, projectDirectory: dir, extraSources })
    return { extensions: await trustStore.evaluate(extensions), diagnostics }
  }

  async function hostCall(host, message) {
    const { requestId, service, method, args } = message
    const request = host.pending.get(requestId)
    if (!request?.extensionId || typeof service !== 'string' || !Object.hasOwn(allowedMethods, service) ||
        !allowedMethods[service].includes(method) || !Array.isArray(args) || !callbacks[service]) {
      throw new HostDenial('Host method unavailable')
    }
    const { signal, extensionId } = request
    const context = { method, args, extensionId, projectDir: host.projectDir, selectedNodeIds: request.selectedNodeIds,
      nodeId: request.nodeId, expectedVersion: request.expectedVersion, signal }
    // These are Main-owned adapters: canvas mutations go through the transaction
    // service, paid submissions through ApprovalService and the TaskStore ledger.
    if (service === 'media' && method === 'submitHostGeneration') {
      if (await approveHostGeneration?.(context) !== true) throw new HostDenial('Host generation approval required')
      const item = host.trusted.get(extensionId)
      const found = await inspectExtension(item.canonicalPath, item.scope)
      const [record] = await trustStore.evaluate([item])
      if (record.status !== 'trusted' || found?.item.digest !== item.digest || found.item.canonicalPath !== item.canonicalPath) {
        throw new HostDenial('Extension trust expired')
      }
    }
    signal.throwIfAborted()
    return callbacks[service](context)
  }

  function start(trusted) {
    const child = fork(workerPath, [], {
      env: workerEnvironment(), execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    const host = {
      child, pending: new Map(), projectDir: projectDirectory,
      trusted: new Map(trusted.map(item => [item.extensionId, item])),
    }
    current = host
    function fail(error) {
      if (current === host) { current = undefined; lastSnapshot = null }
      for (const request of host.pending.values()) request.finish(error)
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    }
    child.on('error', fail)
    child.once('exit', (code, signal) => fail(new Error('Extension host exited: ' + (signal || code))))
    child.once('disconnect', () => fail(new Error('Extension host disconnected')))
    child.on('message', async message => {
      if (!Number.isSafeInteger(message?.id)) return
      if (message.type === 'response') {
        const request = host.pending.get(message.id)
        const error = typeof message.error === 'string'
          ? Object.assign(new Error(message.error), { code: 'EXTENSION_EXECUTION_FAILED' }) : null
        request?.finish(error, message.result)
      } else if (message.type === 'host') {
        const reply = { type: 'hostResult', id: message.id }
        try {
          reply.result = await hostCall(host, message)
          if (child.connected) child.send(reply, failIfError)
        } catch (error) {
          // Never forward raw provider or credential-store errors into plugin code.
          const reason = error instanceof HostDenial ? error.message
            : ['TASK_WAIT_TIMEOUT', 'CANVAS_VERSION_CONFLICT', 'PROJECT_CHANGED'].includes(error?.message)
              ? error.message : 'Host request failed'
          if (child.connected) child.send({ type: 'hostResult', id: message.id, error: reason }, failIfError)
        }
      }
    })
    function failIfError(error) {
      if (error) fail(error)
    }
    host.fail = fail
    return host
  }

  function request(host, method, payload, { signal, selectedNodeIds = [], timeoutMs: limit = timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      if (!host?.child.connected) throw new Error('Extension host unavailable')
      const id = ++sequence
      const controller = new AbortController()
      function finish(error, result) {
        if (!host.pending.delete(id)) return
        signal?.removeEventListener('abort', cancel)
        clearTimeout(timer)
        controller.abort()
        if (error) reject(error)
        else resolve(result)
      }
      function cancel() {
        // Give cooperative handlers a chance to clean up, but never reuse a
        // process that is still running an abandoned request.
        host.child.send({ type: 'cancel', id }, () => {})
        finish(signal.reason || new Error('Extension request cancelled'))
        if (current === host) { current = undefined; lastSnapshot = null }
        setTimeout(() => host.fail(new Error('Extension host cancelled')), 100).unref()
      }
      const timer = setTimeout(() => host.fail(new Error('Extension host timed out: ' + method)), limit)
      signal?.addEventListener('abort', cancel, { once: true })
      host.pending.set(id, { finish, selectedNodeIds, extensionId: payload.extensionId, signal: controller.signal,
        ...(method === 'executeNode' ? { nodeId: payload.nodeId, expectedVersion: payload.expectedVersion } : {}) })
      try {
        host.child.send({ type: 'request', id, method, payload }, error => {
          if (error) finish(error)
        })
      } catch (error) { finish(error) }
    })
  }

  async function stop() {
    const host = current
    if (!host) return
    const exited = new Promise(resolve => host.child.once('exit', resolve))
    try { await request(host, 'shutdown', {}, { timeoutMs: 500 }) } catch { /* already gone or hung */ }
    host.fail(new Error('Extension host stopped'))
    await exited
  }

  // Serialize project switches and first-use recovery, never replay an invocation.
  function schedule(action) {
    const task = lifecycle.then(action)
    lifecycle = task.catch(() => {})
    return task
  }

  async function load(dir) {
    await stop()
    projectDirectory = dir
    const { extensions, diagnostics } = await discover()
    const trusted = extensions.filter(item => item.status === 'trusted')
    const host = start(trusted)
    try {
      const snapshot = await request(host, 'load', { extensions: trusted, projectDirectory })
      lastSnapshot = { ...snapshot, extensions, diagnostics: [...diagnostics, ...snapshot.diagnostics] }
      return lastSnapshot
    } catch (error) {
      host.fail(error)
      throw error
    }
  }

  async function call(method, payload = {}, options = {}) {
    if (method !== 'ping' && !operations.includes(method)) throw new Error('Unknown extension operation')
    const host = await schedule(async () => {
      options.signal?.throwIfAborted()
      if (!current) await load(projectDirectory)
      const instance = current
      if (method !== 'ping') {
        if (options.snapshot && options.snapshot !== lastSnapshot) throw new Error('Extension reloaded')
        if (options.directory !== undefined && instance.projectDir !== options.directory) throw new Error('PROJECT_CHANGED')
        const item = instance.trusted.get(payload.extensionId)
        if (!item) throw new Error('Unknown extension contribution')
        // A stale descriptor cannot keep invoking a revoked or edited extension
        // between a trust-store update and the next explicit reload.
        const found = await inspectExtension(item.canonicalPath, item.scope).catch(() => null)
        const [record] = await trustStore.evaluate([item])
        if (record.status !== 'trusted' || found?.item.digest !== item.digest ||
            found.item.canonicalPath !== item.canonicalPath) {
          instance.fail(new Error('Extension trust expired'))
          throw new Error('Extension trust expired')
        }
      }
      return instance
    })
    return request(host, method, payload, options)
  }

  return {
    discover, trustStore, call,
    peekSnapshot: dir => dir === projectDirectory ? lastSnapshot : null,
    getSnapshot: dir => schedule(async () => {
      const target = dir === undefined ? projectDirectory : dir
      if (!current || !lastSnapshot || target !== projectDirectory) return load(target)
      return lastSnapshot
    }),
    reload: dir => schedule(() => load(dir === undefined ? projectDirectory : dir)),
    shutdown: () => schedule(stop),
    ping: () => call('ping'),
    ...Object.fromEntries(operations.map(method => [method, (payload, options) => call(method, payload, options)])),
  }
}

module.exports = { createExtensionHostManager }
