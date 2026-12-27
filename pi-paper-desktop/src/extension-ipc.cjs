const path = require('node:path')
const fs = require('node:fs/promises')
const { randomUUID } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { inspectExtension } = require('./extension-discovery.cjs')
const { executeExtensionNode, importAssetFile } = require('./extension-node-runtime.cjs')

const groups = ['nodeTypes', 'tools', 'hooks', 'canvasCommands', 'exporters', 'mediaProviders', 'mediaProcessors']

async function extensionList(manager, directory) {
  const { extensions, diagnostics } = await manager.discover(directory)
  let loaded
  try { loaded = await manager.getSnapshot(directory) }
  catch (error) { diagnostics.push({ message: error.message }) }
  const active = new Set(extensions.filter(item => item.status === 'trusted' && loaded?.extensions.some(old =>
    old.status === 'trusted' && old.extensionId === item.extensionId && old.digest === item.digest)).map(item => item.extensionId))
  const contributions = Object.fromEntries(groups.map(group =>
    [group, (loaded?.[group] ?? []).filter(item => active.has(item.extensionId))]))
  contributions.cloudProviders = (loaded?.cloudProviders ?? []).filter(item => active.has(item.extensionId))
    .map(({ extensionId, id, title, description }) => ({ extensionId, id, title, description }))
  return {
    extensions: extensions.map(({ extensionId, scope, status, digest, sourcePreview }) =>
      ({ extensionId, scope, status, digest, sourcePreview })),
    contributions,
    diagnostics: [...diagnostics, ...(loaded?.diagnostics ?? []).filter(item => active.has(item.extensionId))],
  }
}

async function copyExtension(source, root, scope, manager) {
  const found = await inspectExtension(source, scope)
  if (!found) throw new Error('未找到扩展入口。')
  if (scope === 'project' && !(await fs.lstat(root)).isDirectory()) throw new Error('INVALID_EXTENSION_ROOT')
  const folder = path.join(root, 'extensions')
  await fs.mkdir(folder, { recursive: true })
  if (!(await fs.lstat(folder)).isDirectory()) throw new Error('INVALID_EXTENSION_ROOT')
  const destination = path.join(await fs.realpath(folder), path.basename(source))
  if (await fs.lstat(destination).catch(error => { if (error.code !== 'ENOENT') throw error })) {
    throw new Error('同名扩展已存在，请先重命名。')
  }
  // A previously removed package may still have a trust record for this path.
  await manager.trustStore.forget(destination)
  await fs.cp(source, destination, {
    recursive: true, force: false, errorOnExist: true,
    filter: async filename => {
      if (['.git', 'node_modules'].includes(path.basename(filename))) return false
      const stat = await fs.lstat(filename)
      if (!stat.isFile() && !stat.isDirectory()) throw new Error('INVALID_EXTENSION_SOURCE')
      return true
    },
  })
}

function createExtensionRpc({ core, activeDirectory, send, approve, submit, listModels }) {
  const prompts = new Map()
  async function scope(ctx) {
    const project = await core.request('project:get-active')
    ctx.signal.throwIfAborted()
    if (!project || !ctx.projectDir || activeDirectory() !== ctx.projectDir) throw new Error('PROJECT_CHANGED')
    return { projectId: project.projectId, canvasId: project.canvasId }
  }
  async function taskView(project, task) {
    const { taskId, status, modality, errorCode, errorMessage } = task
    const view = { taskId, status, modality }
    if (errorCode) view.errorCode = errorCode
    if (errorMessage) view.errorMessage = errorMessage
    if (status === 'succeeded') {
      if (modality === 'text') view.outputText = await core.request('task:read-output', { ...project, taskId })
      else {
        const output = await core.request('task:resolve-output-preview', { ...project, taskId, outputIndex: 0 })
        view.outputFilePath = output.filePath
        view.mimeType = output.mimeType
      }
    }
    return view
  }
  return {
    respondUiPrompt({ requestId, value, cancelled }) {
      const finish = prompts.get(requestId)
      if (!finish) return false
      finish(value, cancelled)
      return true
    },
    async onUiRpc(ctx) {
      const project = await scope(ctx)
      const { method, args, extensionId, signal } = ctx
      const requestId = randomUUID()
      const event = { ...project, requestId, method, args, extensionId,
        ...(ctx.generation ? { generation: ctx.generation } : {}) }
      if (method === 'notify') { send('ui-prompt', event); return null }
      return new Promise((resolve, reject) => {
        const abort = () => {
          finish(null, true)
          send('ui-prompt', { ...event, dismissed: true })
        }
        function finish(value, cancelled) {
          signal.removeEventListener('abort', abort)
          prompts.delete(requestId)
          resolve(cancelled ? (method === 'confirm' ? false : null) : value)
        }
        signal.throwIfAborted()
        prompts.set(requestId, finish)
        signal.addEventListener('abort', abort, { once: true })
        try { send('ui-prompt', event) } catch (error) {
          prompts.delete(requestId)
          signal.removeEventListener('abort', abort)
          reject(error)
        }
      })
    },
    async onCanvasRpc(ctx) {
      const project = await scope(ctx)
      if (ctx.method === 'getSnapshot') return core.request('canvas:load', project)
      if (ctx.method === 'getSelection') return ctx.selectedNodeIds
      const [command, payload] = ctx.args
      const input = typeof command === 'string' ? payload : command?.input ?? command
      const name = typeof command === 'string' ? command : command?.action ?? command?.type
      const methods = { createNode: 'canvas:create-node', updateNode: 'canvas:update-node', connectEdge: 'canvas:connect' }
      if (!Object.hasOwn(methods, name) || !Number.isSafeInteger(input?.expectedVersion)) throw new Error('INVALID_COMMAND')
      const previous = await core.request('canvas:load', project)
      if (previous.version !== input.expectedVersion) throw new Error('CANVAS_VERSION_CONFLICT')
      ctx.signal.throwIfAborted()
      const result = await core.request(methods[name], { ...input, ...project, idempotencyKey: randomUUID() })
      send('changed', { ...project, canvasChanged: true, previous, version: result.version })
      return result
    },
    async onAssetsRpc(ctx) {
      const { projectId } = await scope(ctx)
      const [arg] = ctx.args
      if (ctx.method === 'list') return core.request('asset:list', { projectId })
      if (ctx.method === 'get') {
        const assetId = arg?.assetId ?? arg
        return { assetId, ...await core.request('asset:resolve', { assetId }) }
      }
      return importAssetFile(core, projectId, arg?.filePath ?? arg, 'local', arg?.filename)
    },
    async approveHostGeneration(ctx) {
      const project = await scope(ctx)
      const [input] = ctx.args
      if (!input || !['cloud', 'local'].includes(input.providerType) || !input.modelId || !input.providerId) return false
      const canvas = await core.request('canvas:load', project)
      if (ctx.expectedVersion !== undefined && ctx.expectedVersion !== canvas.version) throw new Error('CANVAS_VERSION_CONFLICT')
      const nodeId = input.nodeId ?? ctx.nodeId
      if (ctx.nodeId && nodeId !== ctx.nodeId) return false
      if (!canvas.nodes.some(node => node.id === nodeId && node.type === input.modality)) return false
      const request = { ...project, nodeId, canvasVersion: canvas.version, modality: input.modality,
        providerType: input.providerType, providerId: input.providerId, modelId: input.modelId,
        parameters: input.parameters ?? {}, prompt: input.prompt }
      ctx.approved = await approve(ctx.extensionId, request, ctx.signal)
      return Boolean(ctx.approved)
    },
    async onMediaRpc(ctx) {
      const project = await scope(ctx)
      const [arg, options] = ctx.args
      if (ctx.method === 'listModels') {
        const modalities = arg == null ? ['video', 'image', 'audio', 'text'] : [arg]
        const bindings = []
        for (const modality of modalities) {
          const result = await listModels({ modality })
          for (const model of result.bindings) {
            if (!model.available || !['local', 'cloud'].includes(model.providerType)) continue
            const { id, displayName, providerId, providerName, providerType, inputModes, supportedResolutions } = model
            bindings.push({ id, displayName, providerId, providerName, providerType, modality, inputModes, supportedResolutions,
              supportsInlineAudio: model.supportsInlineAudio === true,
              ...(model.comfyWorkflow ? { comfyWorkflow: model.comfyWorkflow } : {}),
              supportsGenerateAudio: model.supportsGenerateAudio === true, ratios: model.ratios ?? [], fields: model.fields ?? [] })
          }
        }
        await scope(ctx)
        return { bindings }
      }
      if (ctx.method === 'getTask' || ctx.method === 'waitForTask') {
        const taskId = arg?.taskId ?? arg
        if (typeof taskId !== 'string' || !taskId) throw new Error('INVALID_TASK_ID')
        const timeout = options?.timeoutMs ?? arg?.timeoutMs ?? 900_000
        const interval = options?.pollIntervalMs ?? arg?.pollIntervalMs ?? 750
        if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 960_000 ||
            !Number.isSafeInteger(interval) || interval < 1) throw new Error('INVALID_INPUT')
        const deadline = Date.now() + timeout
        for (;;) {
          ctx.signal.throwIfAborted()
          const task = await core.request('task:get', { ...project, taskId })
          if (ctx.method === 'getTask' || !['running', 'queued'].includes(task.status)) {
            const view = await taskView(project, task)
            await scope(ctx)
            return view
          }
          const remaining = deadline - Date.now()
          if (remaining <= 0) throw new Error('TASK_WAIT_TIMEOUT')
          await delay(Math.min(remaining, Math.max(interval, 100), 5000), undefined, { signal: ctx.signal })
          await scope(ctx)
        }
      }
      if (!ctx.approved || ctx.approved.projectId !== project.projectId) throw new Error('CONFIRMATION_REQUIRED')
      return taskView(project, await submit(ctx.approved, ctx.signal))
    },
  }
}

function registerExtensionIpc(ipcMain, { assertTrustedSender, core, extensionHostManager: manager, userDataDirectory,
  withProject, dialog, window, send, respondUiPrompt }) {
  const handle = (method, fn) => ipcMain.handle('desktop:extensions:' + method, (event, ...args) => {
    assertTrustedSender(event)
    return fn(...args)
  })
  const list = directory => extensionList(manager, directory)
  const changed = async (projectId, directory) => {
    try { await manager.reload(directory) } finally { send('changed', { projectId }) }
    return list(directory)
  }
  handle('list', projectId => withProject(projectId, list))
  for (const action of ['trust', 'revoke', 'reload']) {
    handle(action, (projectId, extensionId, reviewedDigest) => withProject(projectId, async directory => {
      if (action !== 'reload') {
        const item = (await manager.discover(directory)).extensions.find(entry => entry.extensionId === extensionId)
        if (!item || (reviewedDigest !== undefined && reviewedDigest !== item.digest)) throw new Error('代码已变更，请刷新后重新审阅。')
        if (action === 'trust') await manager.trustStore.trust(item)
        else await manager.trustStore.revoke(item.canonicalPath)
      }
      return changed(projectId, directory)
    }))
  }
  handle('import-local', async (projectId, scope = projectId ? 'project' : 'global') => {
    if (!['project', 'global'].includes(scope)) throw new Error('INVALID_SCOPE')
    // Windows and Linux cannot combine openFile and openDirectory.
    const { response } = await dialog.showMessageBox(window(), { message: '导入代码扩展', buttons: ['文件', '目录', '取消'], cancelId: 2 })
    if (response === 2) return withProject(projectId, list)
    const result = await dialog.showOpenDialog(window(), { properties: [response ? 'openDirectory' : 'openFile'],
      ...(!response ? { filters: [{ name: 'Pi Extensions', extensions: ['ts', 'js'] }] } : {}) })
    return withProject(projectId, async directory => {
      if (result.canceled) return list(directory)
      if (scope === 'project' && (!projectId || !directory)) throw new Error('PROJECT_REQUIRED')
      await copyExtension(result.filePaths[0], scope === 'project' ? path.join(directory, '.vibepaper') : userDataDirectory, scope, manager)
      send('changed', { projectId })
      return list(directory)
    })
  })
  handle('execute-node', input => withProject(input.projectId, directory =>
    executeExtensionNode({ core, extensionHostManager: manager, directory, send }, input)))
  handle('execute-command', input => withProject(input.projectId, async directory => {
    const { projectId, canvasId, extensionId, commandId: id, selectedNodeIds = [], params = {} } = input
    const canvas = await core.request('canvas:load', { projectId, canvasId })
    const snapshot = await manager.getSnapshot(directory)
    const matches = item => item.extensionId === extensionId && item.id === id
    const command = input.kind !== 'exporter' && snapshot.canvasCommands.find(matches)
    if (!command && (input.kind === 'command' || !snapshot.exporters.some(matches))) throw new Error('UNKNOWN_EXTENSION_COMMAND')
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('INVALID_PARAMS')
    if (!Array.isArray(selectedNodeIds) || selectedNodeIds.length > canvas.nodes.length ||
        new Set(selectedNodeIds).size !== selectedNodeIds.length || (command?.scope === 'selection' && !selectedNodeIds.length) ||
        selectedNodeIds.some(value => !canvas.nodes.some(node => node.id === value))) throw new Error('INVALID_SELECTION')
    return manager[command ? 'executeCommand' : 'executeExporter']({
      extensionId, id, params: { ...params, selectedNodeIds },
    }, { directory, snapshot, selectedNodeIds, timeoutMs: 300000 })
  }))
  handle('respond-ui-prompt', respondUiPrompt)
}

module.exports = { registerExtensionIpc, createExtensionRpc, extensionList }
