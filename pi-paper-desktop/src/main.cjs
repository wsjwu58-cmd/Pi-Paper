if (process.argv?.includes('--mcp-stdio')) {
  const mcpPath = require('node:path')
  const { app: mcpApp } = require('electron')
  const launcherPath = mcpApp.isPackaged
    ? mcpPath.join(__dirname, '..', 'dist', 'mcp-launcher.cjs')
    : mcpPath.join(__dirname, 'mcp-launcher.cjs')
  const { runMcpLauncher } = require(launcherPath)
  void runMcpLauncher({ argv: process.argv, stdin: process.stdin, stdout: process.stdout,
    stderr: process.stderr, env: process.env, appDataPath: mcpApp.getPath('appData') })
    .then((code) => mcpApp.exit(Number.isInteger(code) ? code : 0))
    .catch(() => {
      try { process.stderr.write('VibePaper MCP bridge startup failed.\n') } catch {}
      mcpApp.exit(1)
    })
} else {
const path = require('node:path')
const fs = require('node:fs/promises')
const nativeFs = require('node:fs')
const { Readable } = require('node:stream')
const { createHash, randomUUID } = require('node:crypto')
const { createProviderNetworkProbe } = require('./provider-network.cjs')
const { workerProxyEnvironment } = require('./worker-network.cjs')
const { pathToFileURL } = require('node:url')
const {
  discoverLocalModels,
  normalizeLocalTextModelConfig,
} = require('./local-model-catalog.cjs')
const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  net,
  protocol,
  safeStorage,
  session,
  shell,
  utilityProcess,
} = require('electron')
const { AGNES_MODELS, AGNES_PROVIDER_ID, getAgnesModelCatalog } = require('./agnes-model-catalog.cjs')
const { ARK_PROVIDER_ID, getArkModelCatalog, resolveArkVideoModelConfig } = require('./ark-model-catalog.cjs')
const { COMPOSE_MODEL_ID, COMPOSE_PROVIDER_ID } = require('./compose-provider.cjs')
const { MODEL_ID: SAPI_MODEL_ID, PROVIDER_ID: SAPI_PROVIDER_ID } = require('./sapi-tts.cjs')
const {
  LOCAL_MEDIA_MODEL_ID,
  LOCAL_MEDIA_PROVIDER_ID,
  isLocalMediaOperation,
  parseLocalMediaReference,
  resolveLocalMediaOperationSource,
} = require('./media-postprocess.cjs')
const { buildAgentCanvasContext } = require('./agent-canvas-context.cjs')
const { buildDesktopAgentModelDirectory, isDesktopAgentGenerationTarget } = require('./agent-model-directory.cjs')
const { ALLOWED_AGENT_CORE_METHODS, getAgentCanvasDomain, safeAgentCoreErrorCode } = require('./agent-local-tools.cjs')
const { deleteAgentNodes } = require('./agent-node-deletion.cjs')
const { readAgentTaskAuthority } = require('./agent-task-authority.cjs')
const { resolveCanvasNodeDefinitionGeneration } = require('./node-definition.cjs')
const { createRecentProjectCatalog } = require('./recent-project-catalog.cjs')
const { isDesktopRendererRoute, isTrustedRendererUrl: checkRendererUrl, allowRendererPermission } = require('./renderer-trust.cjs')
const { resolveGenerationMediaReferences } = require('./reference-media.cjs')
const { createDramaBatchTaskInput } = require('./drama-render-batch.cjs')
const { exportNodeOutput } = require('./node-export.cjs')
const { registerCanvasMediaIpc } = require('./canvas-media.cjs')
const { createProviderSettings } = require('./provider-settings.cjs')
const comfyui = require('./comfyui.cjs')
const { createMcpMainService } = require('./mcp-main-service.cjs')
const { registerMarketplaceIpc } = require('./marketplace-ipc.cjs')
const { createExtensionRpc, registerExtensionIpc, extensionList } = require('./extension-ipc.cjs')
const { createExtensionHostManager } = require('./extension-host-manager.cjs')
const { executeCreatorExtensions } = require('./creator-extensions.cjs')
const { executeAgentExtension } = require('./agent-extension-runtime.cjs')
const { executeCreatorMarketplace } = require('./creator-marketplace.cjs')
const { executeCreatorCommand } = require('./creator-command.cjs')
const { executeCreatorPreset } = require('./creator-preset.cjs')
const { discoverModelBindings } = require('./model-capability-discovery.cjs')
const { executeCreatorWorkflow } = require('./creator-workflow.cjs')
const { listMarketplaceSkillIds } = require('./marketplace-storage.cjs')
const { assertMarketplaceSkillCollisions } = require('./marketplace-skill-collisions.cjs')
const { isOfficialDocumentationUrl } = require('./official-documentation.cjs')
const { createUiLanguageSettings } = require('./ui-language.cjs')
const uiEnglish = require('./ui-english.cjs')
let uiLanguageSettings = null
function uiText(source) {
  return uiLanguageSettings?.get().language === 'en' ? uiEnglish[source] || source : source
}
function formatUiText(source, values = {}) {
  return uiText(source).replace(/\{(\d+)\}/gu, (match, key) => Object.hasOwn(values, key) ? String(values[key] ?? '') : match)
}

// Keep the existing settings, credentials and Chromium profile after rebranding.
// Electron's standard switch also lets isolated package checks use a separate profile.
const userDataOverride = app.commandLine.getSwitchValue('user-data-dir')
if (userDataOverride && !path.isAbsolute(userDataOverride)) {
  throw new Error('The --user-data-dir switch must use an absolute path.')
}
const userDataDirectory = userDataOverride || path.join(app.getPath('appData'), 'VibePaper')
if (userDataOverride) nativeFs.mkdirSync(userDataDirectory, { recursive: true })
app.setPath('userData', userDataDirectory)
app.setName('Pi-Paper')
protocol.registerSchemesAsPrivileged([{
  scheme: 'vibe',
  // Local video/audio responses use file streams, including byte-range requests.
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
}])

const hasSingleInstanceLock = app.requestSingleInstanceLock()
let mainWindow = null
let localCore = null
let recentProjectFile = null
let recentProjectsFile = null
let recentProjectCatalog = null
let desktopSettingsFile = null
let agnesCredentialFile = null
let arkCredentialFile = null
let providerSettings = null
let mcpMainService = null
let marketplaceService = null
let extensionHostManager = null
let extensionRpc = null

function notifyProviderConfigurationChanged(snapshot, providerId) {
  const provider = snapshot?.providers?.find((entry) => entry?.id === providerId)
  if (Number.isSafeInteger(provider?.revision)) {
    mcpMainService?.notifyProviderConfigurationChanged(providerId, provider.revision)
  }
}
let quittingAfterCoreClose = false
let stopping = false
let generationWorker = null
let activeGenerationExecution = null
let agentWorker = null
let agentProjectId = null
let activeProjectDirectory = null
let taskPumpPromise = null
let taskPumpRequestedProjectId = null
let pendingTaskCreations = 0
let projectTransitionCount = 0
const taskCreationWaiters = []
const desktopRoot = path.resolve(__dirname, '..')
const webRoot = path.resolve(desktopRoot, '..', 'pi-paper-web')
const rendererRoot = app.isPackaged ? path.join(desktopRoot, 'renderer') : path.join(webRoot, 'dist')
const rendererIndex = path.join(rendererRoot, 'index.html')
const developmentUrl = process.env.VITE_DEV_SERVER_URL

function supportsInlineAudio(model) {
  if (!model?.inputModes?.includes('audio')) return false
  if (model.route === 'extension-cloud' || model.providerId === comfyui.PROVIDER_ID) return true
  if (model.providerId === 'elevenlabs' && model.operation === 'voice-change') return true
  const { SEEDANCE_20_MODELS } = require(path.join(desktopRoot, 'dist', 'pi-official-media.cjs'))
  return SEEDANCE_20_MODELS[model.apiModelId]?.providerId === model.providerId
}

async function discoverDesktopModelBindings(query, includeCapabilities = false) {
  const registry = await desktopProviderSnapshot()
  const models = await getUnifiedAgentModelDirectory(registry)
  const { contributions } = await extensionList(extensionHostManager, activeProjectDirectory)
  const result = discoverModelBindings({ models, providers: registry.providers, extensionProviders: contributions.mediaProviders }, query)
  if (includeCapabilities) {
    for (const binding of result.bindings) {
      const model = models.find(m => m.id === binding.id && m.providerId === binding.providerId)
      binding.supportsGenerateAudio = model?.constraints?.supportsGenerateAudio === true
      binding.supportsInlineAudio = supportsInlineAudio(model)
      binding.ratios = model?.constraints?.acceptedAspectRatios ?? []
      binding.fields = model?.constraints?.cloudFields ?? []
      if (model?.constraints?.comfyWorkflow) binding.comfyWorkflow = model.constraints.comfyWorkflow
    }
  }
  return result
}

function getOfficialCatalog() {
  const api = require(path.join(desktopRoot, 'dist', 'pi-official-media.cjs'))
  const catalog = api.getOfficialProviderCatalog()
  const snapshot = extensionHostManager?.peekSnapshot(activeProjectDirectory)
  if (agentProjectId && snapshot) {
    for (const spec of snapshot.cloudProviders ?? []) {
      if (!snapshot.extensions.some(item => item.status === 'trusted' && item.extensionId === spec.extensionId)) continue
      const { provider, model } = api.cloudBinding(spec, agentProjectId, spec.extensionId)
      catalog.providers.push(provider)
      catalog.models.push(model)
    }
  }
  return catalog
}

async function activeCloudService(projectId, providerId) {
  const dir = activeProjectDirectory
  const snapshot = extensionHostManager.peekSnapshot(dir)
  const { cloudBinding } = require(path.join(desktopRoot, 'dist', 'pi-official-media.cjs'))
  const spec = snapshot?.cloudProviders?.find(item => cloudBinding(item, projectId, item.extensionId).provider.id === providerId)
  const loaded = snapshot?.extensions.find(item => item.extensionId === spec?.extensionId)
  if (!spec || loaded?.status !== 'trusted') throw codedError('MODEL_UNAVAILABLE')
  const discovered = await extensionHostManager.discover(dir)
  if (projectId !== agentProjectId || snapshot !== extensionHostManager.peekSnapshot(activeProjectDirectory) ||
      !discovered.extensions.some(item => item.status === 'trusted' && item.extensionId === spec.extensionId &&
        item.digest === loaded.digest && item.canonicalPath === loaded.canonicalPath)) throw codedError('MODEL_UNAVAILABLE')
  return spec
}

async function desktopProviderSnapshot() {
  const [catalog, settings] = await Promise.all([providerSettings.snapshot(), readDesktopSettings()])
  return comfyui.withComfyUI(catalog, settings)
}

async function getUnifiedAgentModelDirectory(registrySnapshot) {
  const [registry, localTextModel] = await Promise.all([
    registrySnapshot ?? desktopProviderSnapshot(), getLocalTextModelConfig(),
  ])
  const agnes = getAgnesModelCatalog(registry.providers.find((provider) => provider.id === AGNES_PROVIDER_ID)?.configured === true)
  const old = buildDesktopAgentModelDirectory(agnes, localTextModel, getLocalAudioModel())
  return [...old.filter((model) => model.providerId !== AGNES_PROVIDER_ID || model.modelType === 'text').map((model) => ({
    ...model,
    id: model.modelType === 'text' && model.providerId === AGNES_PROVIDER_ID ? AGNES_MODELS.text : model.name,
    ...(model.modelType === 'text' && model.providerId === AGNES_PROVIDER_ID ? { apiModelId: AGNES_MODELS.text } : {}),
    displayName: model.modelType === 'text' && model.providerId === AGNES_PROVIDER_ID ? 'Agnes 2.5 Flash' : model.displayName,
    toolCalling: model.modelType === 'text' && model.providerId === AGNES_PROVIDER_ID,
  })), ...registry.models.map((m) => ({
    ...m, name: m.id, displayName: m.displayName || m.name || m.id,
    ...(m.constraints?.comfyWorkflow ? { constraints: { ...m.constraints, comfyWorkflow: {
      ...m.constraints.comfyWorkflow, fields: m.constraints.comfyWorkflow.fields.map(({ id, label, kind, min, max, choices }) =>
        ({ id, label, kind, min, max, ...(choices ? { choices: choices.slice(0, 64) } : {}) })),
    } } } : {}),
    modalities: [m.modelType], toolCalling: m.toolCalling === true,
    streaming: m.streaming === true, cancellation: false,
  }))]
}

async function resolveAgentOfficialConnection(modelId) {
  if (modelId !== undefined && (typeof modelId !== 'string' || modelId.length > 256)) throw codedError('AGENT_MODEL_INVALID')
  const bindingId = modelId ?? AGNES_MODELS.text
  if (bindingId === AGNES_MODELS.text) {
    const apiKey = (await providerSettings.credentials(AGNES_PROVIDER_ID)).apiKey
    if (!apiKey) throw codedError('CLOUD_CREDENTIAL_MISSING')
    return { bindingId, apiKey }
  }
  const registry = await providerSettings.snapshot()
  const binding = registry.models.find((m) => m.id === bindingId)
  if (!binding || binding.modelType !== 'text' || binding.implemented !== true
    || binding.toolCalling !== true || binding.enabled !== true) {
    throw codedError('MODEL_UNAVAILABLE', '请先配置并启用支持工具调用的文本模型。')
  }
  const config = await providerSettings.resolve(binding.providerId, binding.id, 'text')
  const { model } = require(path.join(desktopRoot, 'dist', 'pi-official-media.cjs')).resolveOfficialTextModel({
    providerId: config.providerId, modelId: config.apiModelId, modality: 'text', prompt: '',
  }, { apiKey: config.apiKey, credentials: config.credentials, baseUrl: config.endpoint })
  return { bindingId, apiKey: config.apiKey, modelDefinition: model }
}

async function getAgentModelCatalog() {
  const registry = await providerSettings.snapshot()
  const { getOfficialThinkingLevels } = require(path.join(desktopRoot, 'dist', 'pi-official-media.cjs'))
  const providerNames = Object.fromEntries(registry.providers.map((provider) => [provider.id, provider.name]))
  const agnesConfigured = Boolean((await providerSettings.credentials(AGNES_PROVIDER_ID)).apiKey)
  providerNames[AGNES_PROVIDER_ID] = providerNames[AGNES_PROVIDER_ID] || 'Agnes'
  const legacy = {
    id: AGNES_MODELS.text,
    name: AGNES_MODELS.text,
    displayName: 'Agnes 2.5 Flash',
    providerId: AGNES_PROVIDER_ID,
    providerType: 'cloud',
    modelType: 'text',
    apiModelId: AGNES_MODELS.text,
    implemented: true,
    enabled: agnesConfigured,
    inputModes: ['text'],
    toolCalling: true,
    streaming: false,
    cancellation: false,
  }
  const selectable = registry.models
    .filter((model) => model.modelType === 'text' && model.implemented === true
      && model.toolCalling === true && model.enabled === true)
    .map((model) => ({ ...model, providerType: 'cloud',
      thinkingLevels: getOfficialThinkingLevels(model.providerId, model.apiModelId) }))
  if (legacy.enabled) selectable.unshift(legacy)
  const unique = [...new Map(selectable.map((model) => [model.id, model])).values()]
  const configuredDefault = registry.providers
    .map((provider) => provider.defaultModelIds?.text)
    .find((id) => unique.some((model) => model.id === id))
  const defaultModelId = configuredDefault ?? (unique.some((model) => model.id === AGNES_MODELS.text)
    ? AGNES_MODELS.text : unique[0]?.id ?? null)
  return { models: unique, providerNames, defaultModelId }
}

async function resolveAgentSessionConnection(worker, projectId, sessionId, requestedModelId) {
  const session = await worker.request('agent:get-session-model', { projectId, sessionId })
  const bindingId = requestedModelId ?? session?.bindingId
  if (typeof bindingId !== 'string' || bindingId !== session?.bindingId) {
    throw codedError('AGENT_SESSION_MODEL_MISMATCH')
  }
  return { bindingId, ...(await resolveAgentOfficialConnection(bindingId)) }
}

function isTrustedRendererUrl(value) {
  return checkRendererUrl(value, developmentUrl)
}

function assertTrustedSender(event) {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame
    || !isTrustedRendererUrl(event.senderFrame.url)) {
    throw new Error('此本地请求未通过桌面宿主校验。')
  }
}

function isCanvasDomainId(value) {
  return (typeof value === 'string' && value.length > 0 && value.length <= 256)
    || (typeof value === 'number' && Number.isSafeInteger(value))
}

function assertGroupStackRequest(input, label, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || typeof input.projectId !== 'string' || input.projectId.length === 0 || input.projectId.length > 200
    || typeof input.canvasId !== 'string' || input.canvasId.length === 0 || input.canvasId.length > 200) {
    throw new Error(`${label}请求无效。`)
  }
  if (options.idField && !isCanvasDomainId(input[options.idField])) throw new Error(`${label}标识无效。`)
  if (options.nodeIdsRequired || input.nodeIds !== undefined && input.nodeIds !== null) {
    const minimum = options.nodeIdsRequired ? 2 : 0
    if (!Array.isArray(input.nodeIds) || input.nodeIds.length < minimum || input.nodeIds.length > 10_000
      || input.nodeIds.some((nodeId) => !isCanvasDomainId(nodeId))) {
      throw new Error(`${label}节点列表无效。`)
    }
  }
  for (const field of options.stringFields ?? []) {
    if (input[field] !== undefined && input[field] !== null && typeof input[field] !== 'string') {
      throw new Error(`${label}数据无效。`)
    }
  }
  if (options.booleanFields?.some((field) => input[field] !== undefined && input[field] !== null
    && typeof input[field] !== 'boolean')) {
    throw new Error(`${label}数据无效。`)
  }
  let serialized
  try {
    serialized = JSON.stringify(input)
  } catch {
    throw new Error(`${label}请求无效。`)
  }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > 32 * 1024 * 1024) {
    throw new Error(`${label}请求超过本地画布数据上限。`)
  }
}

function startLocalCore() {
  const child = utilityProcess.fork(path.join(__dirname, 'local-core.cjs'), [], {
    serviceName: 'Pi-Paper Local Core',
    stdio: 'ignore',
  })
  const pending = new Map()
  let nextRequestId = 1
  let exitError = null
  let markStarted
  const started = new Promise((resolve) => { markStarted = resolve })

  child.once('spawn', markStarted)

  child.on('message', (message) => {
    if (!message || !Number.isSafeInteger(message.id)) return
    const request = pending.get(message.id)
    if (!request) return
    clearTimeout(request.timer)
    pending.delete(message.id)
    if (message.ok) request.resolve(message.result)
    else {
      const error = new Error(typeof message.error === 'string' ? message.error : '本地项目操作失败。')
      if (typeof message.errorCode === 'string' && /^[A-Z0-9_]{1,120}$/u.test(message.errorCode)) {
        error.code = message.errorCode
      }
      request.reject(error)
    }
  })

  child.on('exit', (code) => {
    exitError = new Error(`本地核心进程已停止（${code}）。`)
    markStarted()
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(exitError)
    }
    pending.clear()
    if (mainWindow && !quittingAfterCoreClose) {
      void dialog.showErrorBox(uiText("本地核心已停止"), uiText("本地项目服务意外退出。请重新启动 Pi-Paper 后继续。"))
      app.quit()
    }
  })

  return {
    child,
    async request(method, payload = {}, timeoutMs = 60_000) {
      await started
      if (exitError) throw exitError
      const id = nextRequestId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error('本地核心响应超时。'))
        }, timeoutMs)
        pending.set(id, { resolve, reject, timer })
        try {
          child.postMessage({ id, method, payload })
        } catch (error) {
          clearTimeout(timer)
          pending.delete(id)
          reject(error)
        }
      })
    },
  }
}

function codedError(code, message = code) {
  const error = new Error(message)
  error.code = code
  return error
}

async function startGenerationWorker() {
  if (generationWorker) return generationWorker
  const proxy = await session.defaultSession.resolveProxy('https://api.openai.com/v1')
  if (generationWorker) return generationWorker
  const child = utilityProcess.fork(path.join(__dirname, 'generation-worker.cjs'), [], {
    serviceName: 'Pi-Paper Local Generation Worker',
    stdio: 'ignore',
    env: workerProxyEnvironment(process.env, proxy),
  })
  const pending = new Map()
  let nextRequestId = 1
  let exitError = null
  let markStarted
  let markExited
  let exitedSettled = false
  const started = new Promise((resolve) => { markStarted = resolve })
  const exited = new Promise((resolve) => { markExited = resolve })

  const worker = {
    child,
    async request(method, payload, onCheckpoint) {
      await started
      if (exitError) throw exitError
      const id = nextRequestId++
      return new Promise((resolve, reject) => {
        const composeInputCount = payload?.modality === 'compose' && Array.isArray(payload?.parameters?.inputNodeIds)
          ? payload.parameters.inputNodeIds.length : 0
        const imageCount = payload?.modality === 'image' && Number.isSafeInteger(payload?.parameters?.count)
          ? Math.max(1, Math.min(4, payload.parameters.count)) : 1
        const timeout = payload?.modality === 'compose'
          ? Math.min(24 * 60 * 60 * 1000, composeInputCount * 4 * 60 * 1000 + 8 * 60 * 1000)
          : payload?.providerId === comfyui.PROVIDER_ID ? comfyui.TIMEOUT_MS + 60_000
          : payload?.modality === 'video' ? 17 * 60 * 1000
          : payload?.providerType === 'cloud' && payload?.modality === 'image' ? imageCount * 10 * 60 * 1000
            : payload?.providerType === 'cloud' ? 8 * 60 * 1000
            : 4 * 60 * 1000
        const timer = setTimeout(() => {
          pending.delete(id)
          child.kill()
          reject(codedError(payload?.providerType === 'cloud' ? 'CLOUD_REQUEST_TIMEOUT' : 'LOCAL_MODEL_UNAVAILABLE'))
        }, timeout)
        pending.set(id, { resolve, reject, timer, apiKey: payload?.apiKey, credentials: payload?.credentials, onCheckpoint })
        try {
          child.postMessage({ id, method, payload })
        } catch {
          clearTimeout(timer)
          pending.delete(id)
          reject(codedError('LOCAL_MODEL_UNAVAILABLE'))
        }
      })
    },
    async stop() {
      child.kill()
      await exited
    },
  }

  const failWorker = (error) => {
    exitError = error
    markStarted()
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(exitError)
    }
    pending.clear()
    if (!exitedSettled) {
      exitedSettled = true
      markExited()
    }
    if (generationWorker === worker) generationWorker = null
  }

  child.once('spawn', markStarted)
  child.on('message', (message) => {
    if (!message || !Number.isSafeInteger(message.id)) return
    const request = pending.get(message.id)
    if (!request) return
    if (message.type === 'provider-checkpoint') {
      Promise.resolve().then(() => {
        if (typeof request.onCheckpoint !== 'function') throw codedError('TASK_CHECKPOINT_UNAVAILABLE')
        return request.onCheckpoint(message.checkpoint)
      }).then(
        () => child.postMessage({ type: 'provider-checkpoint-ack', id: message.id, sequence: message.sequence, ok: true }),
        () => child.postMessage({ type: 'provider-checkpoint-ack', id: message.id, sequence: message.sequence, ok: false }),
      )
      return
    }
    clearTimeout(request.timer)
    pending.delete(message.id)
    if (message.ok) request.resolve(message.result)
    else {
      const errorCode = typeof message.errorCode === 'string' ? message.errorCode : 'LOCAL_MODEL_EXECUTION_FAILED'
      let errorMessage = typeof message.errorMessage === 'string' ? message.errorMessage : errorCode
      const apiKey = typeof request.apiKey === 'string' ? request.apiKey : ''
      if (apiKey) errorMessage = errorMessage.split(apiKey).join('[已隐藏凭据]')
      for (const secret of Object.values(request.credentials || {})) {
        if (typeof secret === 'string' && secret) errorMessage = errorMessage.split(secret).join('[已隐藏凭据]')
      }
      errorMessage = errorMessage.replace(/\bBearer\s+[^\s"'<>]+/giu, 'Bearer [已隐藏凭据]')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, ' ')
        .replace(/\s+/gu, ' ').trim().slice(0, 800)
      request.reject(codedError(errorCode, errorMessage || errorCode))
    }
  })
  child.on('error', () => {
    failWorker(codedError('LOCAL_MODEL_UNAVAILABLE'))
  })
  child.on('exit', () => {
    failWorker(codedError('LOCAL_MODEL_UNAVAILABLE'))
  })

  generationWorker = worker
  return worker
}

async function createAgentWorker() {
  const proxy = await session.defaultSession.resolveProxy('https://api.openai.com/v1')
  const child = utilityProcess.fork(path.join(desktopRoot, 'dist', 'agent-worker.cjs'), [], {
    serviceName: 'Pi-Paper Agent Worker',
    stdio: 'ignore',
    env: workerProxyEnvironment(process.env, proxy),
  })
  const pending = new Map()
  let nextRequestId = 1
  let exitError = null
  let markStarted
  let markExited
  let exitedSettled = false
  const started = new Promise((resolve) => { markStarted = resolve })
  const exited = new Promise((resolve) => { markExited = resolve })
  let workerReference = null
  const coreRequests = new Map()
  const executeAgentCoreRequest = async (method, input, signal) => {
    if (!ALLOWED_AGENT_CORE_METHODS.has(method)) throw new Error('AGENT_LOCAL_CORE_METHOD_UNSUPPORTED')
    const isExtensionRpc = method === 'agent:core:extensions'
    if (isExtensionRpc || method === 'agent:core:marketplace') {
      const actions = isExtensionRpc ? ['get_snapshot', 'invoke_tool', 'invoke_hook']
        : ['inspect', 'result', 'validate', 'save', 'install', 'enable', 'apply', 'command_inspect', 'command_preview',
          'command_apply', 'command_undo', 'preset_preview', 'preset_undo', 'model_inspect', 'ext_list', 'ext_sdk', 'ext_read', 'ext_write', 'ext_delete', 'ext_reload',
          'ext_place_nodes', 'ext_run_node', 'ext_run_command']
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some((key) => !['projectId', 'canvasId', 'sessionId', 'runId', 'modeVersion', 'action', 'input', 'operationKey'].includes(key))
        || typeof input.projectId !== 'string' || typeof input.canvasId !== 'string'
        || typeof input.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(input.sessionId)
        || typeof input.runId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(input.runId)
        || !Number.isSafeInteger(input.modeVersion) || input.modeVersion < 0
        || (!isExtensionRpc && (typeof input.operationKey !== 'string' || !/^[a-f0-9]{64}$/u.test(input.operationKey)))
        || !actions.includes(input.action)) throw new Error('INVALID_INPUT')
      const epoch = workerReference.marketplaceEpochs.get(input.sessionId) ?? 0
      const directory = activeProjectDirectory
      const authorize = () => {
        if (signal?.aborted || stopping || projectTransitionCount > 0 || agentWorker !== workerReference || agentProjectId !== input.projectId
          || !directory || directory !== activeProjectDirectory || workerReference.cancelledRunIds.has(input.runId)
          || (workerReference.marketplaceEpochs.get(input.sessionId) ?? 0) !== epoch) throw new Error('RUN_ABORTED')
      }
      authorize()
      const active = await localCore.request('project:get-active')
      if (!active || active.projectId !== input.projectId || active.canvasId !== input.canvasId) throw new Error('AGENT_PROJECT_CHANGED')
      let mode
      const reauthorize = async () => {
        authorize()
        const authorization = await workerReference.request('agent:authorize-marketplace', { projectId: input.projectId, canvasId: input.canvasId,
          sessionId: input.sessionId, runId: input.runId, modeVersion: input.modeVersion, action: input.action })
        if (!authorization?.authorized) throw new Error('PERMISSION_DENIED')
        mode = authorization.mode
        authorize()
      }
      const trackApply = (key, count) => {
        const state = workerReference.marketplaceEffects.get(input.runId) ?? new Map()
        if (!state.has(key) && [...state.values()].reduce((sum, value) => sum + value, 0) + count > 20) throw new Error('BATCH_LIMIT_EXCEEDED')
        state.set(key, count); workerReference.marketplaceEffects.set(input.runId, state)
      }
      if (input.action.startsWith('ext_')) {
        beginTaskCreation()
        try {
          if (['ext_place_nodes', 'ext_run_node', 'ext_run_command'].includes(input.action)) {
            const receipt = await executeAgentExtension({ ...input, directory, extensionHostManager, core: localCore,
              check: reauthorize, signal, send: sendExtensionEvent, trackApply,
              barrier: (scope, operation) => mcpMainService.runHostCanvasMutation(scope, operation) })
            authorize()
            return receipt
          }
          const result = await executeCreatorExtensions({ ...input, directory, extensionHostManager, authorize, reauthorize,
            place: (definition, placement, snapshot, check) => {
              const { projectId, canvasId, operationKey } = input
              const scope = { projectId, canvasId, expectedVersion: input.input.expectedVersion }
              return mcpMainService.runHostCanvasMutation(scope, async version => {
                const previous = await localCore.request('canvas:load', scope)
                if (previous.version !== version) throw new Error('CANVAS_VERSION_CONFLICT')
                const { node, edges, skipped, existing, moved } = require('../dist/creator-runtime.cjs')
                  .placeExtensionNode(previous, definition, placement, operationKey)
                trackApply(operationKey, 1)
                await check()
                if (extensionHostManager.peekSnapshot(directory) !== snapshot) throw new Error('EXTENSION_CHANGED')
                const saved = await localCore.request('canvas:save', { ...scope, expectedVersion: version,
                  idempotencyKey: operationKey, nodes: [...previous.nodes, node], edges: [...existing, ...edges] })
                const readback = await localCore.request('canvas:load', { projectId, canvasId })
                if (!readback.nodes.some(item => item.id === node.id) ||
                    edges.some(edge => !readback.edges.some(item => item.id === edge.id && item.target === node.id)) ||
                    moved.some(id => !readback.edges.some(item => item.id === id && item.source === node.id))) throw new Error('OPERATION_UNCERTAIN')
                sendExtensionEvent('changed', { projectId, canvasId, canvasChanged: true, previous, version: saved.version })
                return { placed: true, nodeId: node.id, canvasVersion: saved.version,
                  copiedInputs: edges.length, movedOutputs: moved.length, skippedEdgeIds: skipped, generationTasksCreated: 0 }
              })
            },
            assertCreatorMode() { if (mode !== 'creator') throw new Error('PERMISSION_DENIED') } })
          if (['ext_write', 'ext_delete', 'ext_reload'].includes(input.action) && mainWindow && !mainWindow.isDestroyed()) {
            try { mainWindow.webContents.send('desktop:extensions:changed', { projectId: input.projectId }) } catch { /* already applied */ }
          }
          return result
        } finally { finishTaskCreation() }
      }
      await reauthorize()
      if (isExtensionRpc) {
        if (input.action === 'get_snapshot') {
          const { tools, hooks, diagnostics } = await extensionHostManager.getSnapshot(directory)
          authorize()
          return { tools, hooks, diagnostics }
        }
        const { extensionId, name, id, params } = input.input ?? {}
        const tool = input.action === 'invoke_tool'
        if (typeof extensionId !== 'string' || typeof (tool ? name : id) !== 'string'
          || !params || typeof params !== 'object' || Array.isArray(params)) throw new Error('INVALID_INPUT')
        const snapshot = await extensionHostManager.getSnapshot(directory)
        authorize()
        const registered = tool ? snapshot?.tools.some(item => item.extensionId === extensionId && item.name === name)
          : snapshot?.hooks.some(item => item.extensionId === extensionId && item.id === id && item.event === params.type)
        if (!registered) throw new Error('EXTENSION_NOT_TRUSTED')
        try {
          const result = tool ? await extensionHostManager.invokeTool({ extensionId, name, params }, { directory, snapshot, signal, timeoutMs: 300_000 })
            : await extensionHostManager.invokeHook({ extensionId, id, params }, { directory, snapshot, signal, timeoutMs: 5000 })
          authorize()
          return result
        } catch (error) {
          authorize()
          throw new Error(error.message === 'Extension trust expired' ? 'EXTENSION_NOT_TRUSTED' : 'EXTENSION_TOOL_FAILED')
        }
      }
      if (!marketplaceService || !mcpMainService) throw new Error('CANVAS_NOT_READY')
      beginTaskCreation()
      try {
        const common = { service: marketplaceService, directory, ...input, authorize, reauthorize,
          core: (command, payload) => localCore.request(command, payload, 30_000),
          barrier: (request, operation) => mcpMainService.runHostCanvasMutation(request, operation) }
        const commands = require('../dist/plugin-template-graph.cjs')
        if (input.action.startsWith('command_')) {
          return await executeCreatorCommand({ ...common, commands, format: formatUiText,
            previewBarrier: (request, operation) => mcpMainService.runHostCanvasPreview(request, operation) })
        }
        if (input.action === 'preset_preview' || input.action === 'preset_undo'
          || (input.action === 'apply' && typeof input.input?.targetNodeId === 'string')) {
          return await executeCreatorPreset({ ...common, action: input.action === 'apply' ? 'preset_apply' : input.action,
            preset: require('../dist/plugin-preset.cjs'), providerConfiguration: () => providerSettings.snapshot(),
            withProviderConfiguration: (callback) => providerSettings.withSnapshot(callback),
            previewBarrier: (request, operation) => mcpMainService.runHostCanvasPreview(request, operation) })
        }
        const result = await executeCreatorMarketplace({ ...common, graph: commands.portableTemplateGraph,
          basicNodeCatalog: commands.basicNodeCatalog, discoverModels: discoverDesktopModelBindings, trackApply })
        if (['save', 'install', 'enable'].includes(input.action) && mainWindow && !mainWindow.isDestroyed()) {
          try { mainWindow.webContents.send('desktop:marketplace:changed', { projectId: input.projectId }) } catch { /* mutation is already durable */ }
        }
        return result
      } finally { finishTaskCreation() }
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.projectId !== 'string' || input.projectId.length < 1 || input.projectId.length > 128) {
      throw new Error('AGENT_LOCAL_CORE_INPUT_INVALID')
    }
    const allowedKeys = {
      'agent:core:load-canvas': ['projectId', 'canvasId', 'generationNodeId', 'canvasVersion'],
      'agent:core:create-node': ['projectId', 'canvasId', 'expectedVersion', 'idempotencyKey', 'type', 'creativeType', 'prompt', 'params', 'x', 'y', 'width', 'height', 'modelRef'],
      'agent:core:update-node': ['projectId', 'canvasId', 'expectedVersion', 'idempotencyKey', 'nodeId', 'x', 'y', 'width', 'height', 'params', 'prompt', 'modelRef', 'creativeType', 'status', 'execStatus', 'output', 'currentOutputId', 'groupId', 'stackId', 'stale'],
      'agent:core:delete-nodes': ['projectId', 'canvasId', 'expectedVersion', 'idempotencyKey', 'nodeIds'],
      'agent:core:lookup-operation': ['projectId', 'canvasId', 'method', 'idempotencyKey'],
      'agent:core:connect-edge': ['projectId', 'canvasId', 'expectedVersion', 'idempotencyKey', 'sourceNodeId', 'targetNodeId', 'sourcePort', 'targetPort', 'dependencyType'],
      'agent:core:save-canvas': ['projectId', 'canvasId', 'expectedVersion', 'idempotencyKey', 'nodes', 'edges', 'groups', 'stacks'],
      'agent:core:get-task': ['projectId', 'taskId'],
      'agent:core:list-assets': ['projectId'],
      'agent:core:list-models': ['projectId'],
      'agent:core:create-generation-task': ['projectId', 'canvasId', 'canvasVersion', 'nodeId', 'modality', 'providerType', 'providerId', 'modelId', 'idempotencyKey', 'prompt', 'parameters'],
      'agent:core:create-render-review': ['projectId', 'canvasId', 'canvasVersion', 'targetNodeId', 'shotDurationSeconds', 'expectedDurationSeconds', 'characterConsistent', 'audioDurationMs', 'videoDurationMs', 'previousCamera', 'currentCamera'],
    }[method]
    const mutating = ['agent:core:create-node', 'agent:core:update-node', 'agent:core:delete-nodes', 'agent:core:connect-edge', 'agent:core:save-canvas', 'agent:core:create-generation-task'].includes(method)
    if (mutating) allowedKeys.push('runId')
    if (input.mcpCommandId !== undefined) allowedKeys.push('mcpCommandId')
    if (Object.keys(input).some((key) => !allowedKeys.includes(key))
      || (input.runId !== undefined && (typeof input.runId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(input.runId)))
      || (input.mcpCommandId !== undefined && (typeof input.mcpCommandId !== 'string' || !/^[0-9a-f-]{36}$/iu.test(input.mcpCommandId)))) throw new Error('AGENT_LOCAL_CORE_INPUT_INVALID')
    const mcpCommandId = input.mcpCommandId
    const reauthorizeMcp = () => mcpCommandId === undefined ? undefined
      : mcpMainService?.authorizeAgentCoreRequest(mcpCommandId, method, input)
    if (mcpCommandId !== undefined) {
      if (!mcpMainService) throw codedError('PERMISSION_DENIED')
      await reauthorizeMcp()
    }
    if (input.runId && workerReference?.cancelledRunIds.has(input.runId)) throw new Error('RUN_ABORTED')
    if (stopping || projectTransitionCount > 0 || agentWorker !== workerReference || agentProjectId !== input.projectId) {
      throw new Error('AGENT_PROJECT_CHANGED')
    }
    const active = await localCore.request('project:get-active', undefined, 15_000)
    if (!active || active.projectId !== input.projectId
      || (input.canvasId !== undefined && input.canvasId !== active.canvasId)
      || stopping || projectTransitionCount > 0 || agentWorker !== workerReference || agentProjectId !== input.projectId) {
      throw new Error('AGENT_PROJECT_CHANGED')
    }
    if (mcpCommandId !== undefined) await reauthorizeMcp()
    const coreInput = { ...input }
    delete coreInput.runId
    delete coreInput.mcpCommandId
    if (mutating && input.runId && workerReference.cancelledRunIds.has(input.runId)) throw new Error('RUN_ABORTED')
    switch (method) {
      case 'agent:core:load-canvas': {
        const canvas = await localCore.request('canvas:load', { projectId: input.projectId, canvasId: active.canvasId }, 15_000)
        if (input.generationNodeId === undefined && input.canvasVersion === undefined) return canvas
        if (typeof input.generationNodeId !== 'string' || !input.generationNodeId || input.generationNodeId.length > 200
          || !Number.isSafeInteger(input.canvasVersion) || input.canvasVersion < 0) throw codedError('INVALID_INPUT')
        try {
          return { canvasId: canvas.canvasId, version: canvas.version,
            definitionGeneration: resolveCanvasNodeDefinitionGeneration(canvas, input.generationNodeId, input.canvasVersion) }
        } catch (error) {
          if (error?.message?.startsWith('NODE_DEFINITION_')) {
            throw codedError('INVALID_INPUT', '请检查节点字段和参考内容，确保生成提示词有效。')
          }
          throw error
        }
      }
      case 'agent:core:create-node':
        return localCore.request('canvas:create-node', coreInput, 30_000)
      case 'agent:core:update-node':
        return localCore.request('canvas:update-node', coreInput, 30_000)
      case 'agent:core:lookup-operation':
        return localCore.request('agent:lookup-operation', coreInput, 15_000)
      case 'agent:core:delete-nodes':
        return deleteAgentNodes(input, {
          loadCanvas: () => localCore.request('canvas:load', { projectId: input.projectId, canvasId: active.canvasId }, 15_000),
          assertActive: async () => {
            const current = await localCore.request('project:get-active', undefined, 15_000)
            if (stopping || projectTransitionCount > 0 || agentWorker !== workerReference
              || agentProjectId !== input.projectId || current?.projectId !== input.projectId) throw new Error('AGENT_PROJECT_CHANGED')
            if (input.runId && workerReference.cancelledRunIds.has(input.runId)) throw new Error('RUN_ABORTED')
            if (mcpCommandId !== undefined) await reauthorizeMcp()
          },
          // This private Worker RPC is dispatched only after the original TS
          // approval service consumes the canvas-bound confirmation token.
          confirm: async () => true,
          deleteNode: (payload) => localCore.request('canvas:delete-node', payload, 30_000),
          lookupDeletedNode: (payload) => localCore.request('canvas:get-delete-command', payload, 15_000),
        })
      case 'agent:core:connect-edge':
        return localCore.request('canvas:connect', coreInput, 30_000)
      case 'agent:core:save-canvas':
        return localCore.request('canvas:save', coreInput, 60_000)
      case 'agent:core:get-task':
        return readAgentTaskAuthority(localCore, input)
      case 'agent:core:list-assets':
        return localCore.request('asset:list', { projectId: input.projectId }, 15_000)
      case 'agent:core:list-models': {
        return getUnifiedAgentModelDirectory()
      }
      case 'agent:core:create-generation-task': {
        const modalities = ['text', 'image', 'video', 'audio', 'compose']
        if (typeof input.canvasId !== 'string' || !input.canvasId
          || !Number.isSafeInteger(input.canvasVersion) || input.canvasVersion < 0
          || typeof input.nodeId !== 'string' || !input.nodeId
          || !modalities.includes(input.modality)
          || !['local', 'cloud'].includes(input.providerType)
          || typeof input.providerId !== 'string' || !input.providerId
          || typeof input.modelId !== 'string' || !input.modelId
          || typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length < 1 || input.idempotencyKey.length > 255
          || typeof input.prompt !== 'string' || (!['compose', 'audio'].includes(input.modality) && !isWorkflowRequest(input) && !input.prompt.trim()) || input.prompt.length > 200_000
          || !input.parameters || typeof input.parameters !== 'object' || Array.isArray(input.parameters)) {
          throw new Error('AGENT_GENERATION_INPUT_INVALID')
        }
        const canvas = await localCore.request('canvas:load', { projectId: input.projectId, canvasId: active.canvasId }, 15_000)
        if (!canvas || canvas.canvasId !== input.canvasId || canvas.version !== input.canvasVersion
          || !Array.isArray(canvas.nodes) || !canvas.nodes.some((node) => node.id === input.nodeId)) {
          throw new Error('AGENT_CANVAS_CHANGED')
        }
        const targetNode = canvas.nodes.find((node) => node.id === input.nodeId)
        if (!isDesktopAgentGenerationTarget(targetNode, input.modality)) {
          throw new Error('AGENT_GENERATION_TARGET_MISMATCH')
        }
        const model = (await getUnifiedAgentModelDirectory()).find((entry) =>
          entry.enabled === true && entry.name === input.modelId && entry.modelType === input.modality
          && entry.providerType === input.providerType && entry.providerId === input.providerId)
        if (!model) throw new Error('AGENT_GENERATION_MODEL_UNAVAILABLE')
        if (!input.prompt.trim() && input.modality !== 'compose' && !isWorkflowRequest(input) && model.operation !== 'voice-change') {
          throw new Error('AGENT_GENERATION_INPUT_INVALID')
        }
        if (input.providerType === 'local' && !['text', 'audio', 'compose'].includes(input.modality)
          && input.providerId !== comfyui.PROVIDER_ID) {
          throw new Error(input.providerType === 'cloud' ? 'CLOUD_CREDENTIAL_MISSING' : 'UNSUPPORTED_MODALITY')
        }
        if (mcpCommandId !== undefined) await reauthorizeMcp()
        beginTaskCreation()
        try {
          const task = input.modality === 'compose' ? await localCore.request('task:create', {
            projectId: input.projectId,
            canvasId: input.canvasId,
            canvasVersion: input.canvasVersion,
            nodeId: input.nodeId,
            modality: input.modality,
            providerType: input.providerType,
            providerId: input.providerId,
            modelId: input.modelId,
            idempotencyKey: input.idempotencyKey,
            parameters: { ...input.parameters, prompt: input.prompt },
          }, 30_000) : await createGenerationTaskInStore(input, { assertAuthorized: reauthorizeMcp })
          void scheduleTaskPump(input.projectId)
          return task
        } finally {
          finishTaskCreation()
        }
      }
      case 'agent:core:create-render-review': {
        const durations = [input.shotDurationSeconds, input.expectedDurationSeconds, input.audioDurationMs, input.videoDurationMs]
        if (!Number.isSafeInteger(input.canvasVersion) || input.canvasVersion < 0
          || typeof input.targetNodeId !== 'string' || !input.targetNodeId
          || durations.some((duration) => !Number.isSafeInteger(duration) || duration < 0)
          || typeof input.characterConsistent !== 'boolean'
          || typeof input.previousCamera !== 'string' || !input.previousCamera
          || typeof input.currentCamera !== 'string' || !input.currentCamera) {
          throw new Error('AGENT_RENDER_AUDIT_INPUT_INVALID')
        }
        const canvas = await localCore.request('canvas:load', { projectId: input.projectId, canvasId: active.canvasId }, 15_000)
        if (!canvas || canvas.canvasId !== input.canvasId || canvas.version !== input.canvasVersion) {
          throw new Error('AGENT_CANVAS_CHANGED')
        }
        if (!Array.isArray(canvas.nodes) || !canvas.nodes.some((node) => node.id === input.targetNodeId)) {
          throw new Error('AGENT_RENDER_AUDIT_TARGET_INVALID')
        }
        return localCore.request('render-reviews:create', {
          projectId: input.projectId,
          canvasId: input.canvasId,
          canvasVersion: input.canvasVersion,
          targetNodeId: input.targetNodeId,
          shotDurationSeconds: input.shotDurationSeconds,
          expectedDurationSeconds: input.expectedDurationSeconds,
          characterConsistent: input.characterConsistent,
          audioDurationMs: input.audioDurationMs,
          videoDurationMs: input.videoDurationMs,
          previousCamera: input.previousCamera,
          currentCamera: input.currentCamera,
        }, 30_000)
      }
    }
  }

  const worker = {
    child,
    cancelledRunIds: new Set(),
    marketplaceEpochs: new Map(),
    marketplaceEffects: new Map(),
    async request(method, payload, timeoutMs = 30_000) {
      await started
      if (exitError) throw exitError
      const id = nextRequestId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(codedError('AGENT_WORKER_TIMEOUT'))
        }, timeoutMs)
        pending.set(id, { resolve, reject, timer })
        try {
          child.postMessage({ id, method, payload })
        } catch {
          clearTimeout(timer)
          pending.delete(id)
          reject(codedError('AGENT_WORKER_UNAVAILABLE'))
        }
      })
    },
    async stop() {
      await worker.request('agent:close', {}, 275_000).catch(() => undefined)
      if (!exitedSettled) child.kill()
      await exited
    },
  }
  workerReference = worker

  const failWorker = (error) => {
    exitError = error
    for (const request of coreRequests.values()) request.abort()
    markStarted()
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    pending.clear()
    if (!exitedSettled) {
      exitedSettled = true
      markExited()
    }
    if (agentWorker === worker) {
      agentWorker = null
      agentProjectId = null
    }
  }

  child.once('spawn', markStarted)
  child.on('message', (message) => {
    if (message?.kind === 'agent-local-core-cancel') {
      coreRequests.get(message.requestId)?.abort()
      return
    }
    if (message?.kind === 'agent-local-core-request') {
      if (typeof message.requestId !== 'string' || !/^agent-core-\d{1,12}$/u.test(message.requestId)) return
      const controller = new AbortController()
      coreRequests.set(message.requestId, controller)
      void executeAgentCoreRequest(message.method, message.payload, controller.signal).then((result) => {
        child.postMessage({ kind: 'agent-local-core-response', requestId: message.requestId, ok: true, result })
      }).catch((error) => {
        const errorCode = safeAgentCoreErrorCode(error)
        try {
          child.postMessage({ kind: 'agent-local-core-response', requestId: message.requestId, ok: false, errorCode })
        } catch {
          // The Worker may exit while its read-only Local Core request is settling.
        }
      }).finally(() => coreRequests.delete(message.requestId))
      return
    }
    if (!message || !Number.isSafeInteger(message.id)) return
    const request = pending.get(message.id)
    if (!request) return
    clearTimeout(request.timer)
    pending.delete(message.id)
    if (message.ok) request.resolve(message.result)
    else request.reject(new Error(typeof message.error === 'string' ? message.error : 'Agent 本地会话操作失败。'))
  })
  child.on('error', () => failWorker(codedError('AGENT_WORKER_UNAVAILABLE')))
  child.on('exit', () => failWorker(codedError('AGENT_WORKER_UNAVAILABLE')))
  return worker
}

async function startAgentWorker(projectDirectory) {
  await stopAgentWorker()
  const worker = await createAgentWorker()
  agentWorker = worker
  try {
    const opened = await worker.request('agent:open', {
      projectDirectory,
      userDataDirectory: app.getPath('userData'),
    })
    agentProjectId = opened.projectId
    activeProjectDirectory = projectDirectory
    await extensionHostManager.reload(projectDirectory).catch(() => undefined)
    void notifyAgentTaskState(opened.projectId)
    return opened
  } catch (error) {
    await worker.stop()
    throw error
  }
}

async function stopAgentWorker() {
  const worker = agentWorker
  if (!worker) return
  agentWorker = null
  agentProjectId = null
  await worker.stop()
}

async function notifyAgentTaskState(projectId) {
  const worker = agentWorker
  if (stopping || !worker || typeof projectId !== 'string' || !projectId || agentProjectId !== projectId) return
  try {
    const sessions = await worker.request('agent:list-continuation-models', { projectId })
    if (stopping || agentWorker !== worker || agentProjectId !== projectId) return
    if (!Array.isArray(sessions)) throw new Error('AGENT_CONTINUATION_MODELS_INVALID')
    const connectionsBySession = {}
    const unavailableSessionIds = []
    for (const session of sessions) {
      if (!session || typeof session.sessionId !== 'string') continue
      if (typeof session.bindingId !== 'string') {
        unavailableSessionIds.push(session.sessionId)
        continue
      }
      try {
        connectionsBySession[session.sessionId] = await resolveAgentOfficialConnection(session.bindingId)
      } catch {
        unavailableSessionIds.push(session.sessionId)
      }
    }
    if (stopping || agentWorker !== worker || agentProjectId !== projectId) return
    await worker.request('agent:reconcile-tasks', { projectId, connectionsBySession, unavailableSessionIds })
  } catch {
    // Snapshot polling retries reconciliation; task results remain authoritative.
    console.warn('AGENT_TASK_RECONCILIATION_UNAVAILABLE')
  }
}

async function drainTaskQueue(projectId) {
  if (stopping || !localCore) return

  while (!stopping) {
    const claimed = await localCore.request('task:claim-next', { projectId })
    if (!claimed) return
    if (stopping) return
    const { task, parameters, outputDirectory, providerCheckpoint } = claimed
    let taskWorker = null
    let taskCredential = ''
    let workerMethod = null
    try {
      let model
      let inputPaths
      let workerParameters = parameters
      if (task.providerType === 'local' && task.providerId.startsWith('extension:')) {
        const directory = activeProjectDirectory
        const extensionId = task.providerId.slice('extension:'.length)
        const { extensionDigest, ...params } = parameters
        const snapshot = await extensionHostManager.getSnapshot(directory)
        if (!snapshot.extensions.some(item => item.extensionId === extensionId && item.status === 'trusted' && item.digest === extensionDigest)
          || !snapshot.mediaProviders.some(item => item.extensionId === extensionId && item.id === task.modelId && item.kinds.includes(task.modality))) {
          throw codedError('MODEL_UNAVAILABLE')
        }
        const result = await extensionHostManager.invokeMediaProvider({ extensionId, id: task.modelId,
          params: { ...params, modality: task.modality, outputDirectory } }, { directory, snapshot, timeoutMs: 300000 })
        const source = result?.outputFilePath
        if (!path.isAbsolute(source) || !(await fs.lstat(source)).isFile()) throw codedError('INVALID_EXTENSION_OUTPUT')
        const name = 'result-' + randomUUID() + path.extname(source)
        await fs.copyFile(source, path.join(outputDirectory, name), nativeFs.constants.COPYFILE_EXCL)
        await localCore.request('task:succeeded', { projectId, taskId: task.taskId, outputPath: 'generated/' + task.taskId + '/' + name })
        continue
      }
      if (task.modality === 'compose') {
        if (task.providerType !== 'local' || task.providerId !== COMPOSE_PROVIDER_ID
          || task.modelId !== COMPOSE_MODEL_ID) throw codedError('MODEL_UNAVAILABLE')
        inputPaths = await localCore.request('task:resolve-compose-inputs', {
          projectId,
          taskId: task.taskId,
        })
        model = {
          providerId: COMPOSE_PROVIDER_ID,
          providerType: 'local',
          modelId: COMPOSE_MODEL_ID,
        }
      } else if (task.providerType === 'local' && task.providerId === LOCAL_MEDIA_PROVIDER_ID) {
        if (task.modelId !== LOCAL_MEDIA_MODEL_ID || !isLocalMediaOperation(task.modality, parameters?.operation)) {
          throw codedError('UNSUPPORTED_MEDIA_OPERATION')
        }
        model = {
          providerId: LOCAL_MEDIA_PROVIDER_ID,
          providerType: 'local',
          modelId: LOCAL_MEDIA_MODEL_ID,
        }
        const taskProjectDirectory = activeProjectDirectory
        const activeProject = await localCore.request('project:get-active')
        if (!taskProjectDirectory || activeProject?.projectId !== projectId
          || activeProjectDirectory !== taskProjectDirectory) {
          throw codedError('TASK_PROJECT_CONTEXT_CHANGED')
        }
        const sourcePath = await resolveLocalMediaOperationSource(parameters?.sourceUrl, {
          localCore,
          projectId,
          projectDirectory: taskProjectDirectory,
          modality: task.modality,
        })
        workerMethod = `postprocess:${task.modality}`
        workerParameters = { ...parameters, sourcePath }
      } else if (task.providerType === 'local' && task.providerId === comfyui.PROVIDER_ID) {
        const config = comfyui.readConfig(await readDesktopSettings())
        const workflow = config.workflows.find(w => w.id === task.modelId && w.modality === task.modality)
        const checkpointChanged = parameters.comfyuiCheckpoint
          ? comfyui.checkpointFingerprint(config) !== parameters.comfyuiCheckpoint
          : config.revision !== parameters.comfyuiRevision
        if (!workflow && (!config.checkpoint || checkpointChanged
          || task.modelId !== comfyui.MODEL_ID || task.modality !== 'image')) {
          throw codedError('LOCAL_MODEL_CONFIGURATION_CHANGED', 'ComfyUI 配置已更改，请重新创建任务。')
        }
        model = { providerId: comfyui.PROVIDER_ID, modelId: task.modelId, endpoint: config.endpoint,
          ...(workflow ? { workflow } : { checkpointName: config.checkpoint }) }
        if (workflow?.inputs.length && !providerCheckpoint?.remoteTaskId) {
          const projectDirectory = activeProjectDirectory
          await assertActiveAssetProject(projectId)
          inputPaths = await Promise.all(workflow.inputs.map(({ kind, index }) =>
            resolveLocalMediaOperationSource(parameters[comfyui.references[kind]][index], {
              localCore, projectId, projectDirectory, modality: kind,
            })))
          if (activeProjectDirectory !== projectDirectory) throw codedError('TASK_PROJECT_CONTEXT_CHANGED')
        }
      } else if (task.providerType === 'local' && task.modality === 'audio') {
        if (task.providerId !== SAPI_PROVIDER_ID || task.modelId !== SAPI_MODEL_ID) {
          throw codedError('MODEL_UNAVAILABLE')
        }
        model = {
          providerId: SAPI_PROVIDER_ID,
          providerType: 'local',
          modelId: SAPI_MODEL_ID,
        }
      } else if (task.providerType === 'local') {
        model = await getLocalTextModelConfig()
        if (!model) throw codedError('LOCAL_MODEL_CONFIGURATION_MISSING')
        if (task.modality !== 'text') throw codedError('UNSUPPORTED_MODALITY')
        if (task.providerId !== model.providerId || task.modelId !== model.modelId) {
          throw codedError('LOCAL_MODEL_CONFIGURATION_CHANGED')
        }
      } else if (task.providerType === 'cloud') {
        const binding = (await providerSettings.snapshot()).models.find((m) => m.id === task.modelId && m.providerId === task.providerId)
        if (binding) {
          model = await providerSettings.resolve(task.providerId, task.modelId, task.modality)
          if (binding.route === 'extension-cloud') model.cloudService = await activeCloudService(projectId, task.providerId)
          taskCredential = model.apiKey || ''
          if (binding.route === 'legacy-agnes' && AGNES_MODELS[task.modality] === model.apiModelId) {
            model = { ...model, modelId: model.apiModelId, officialPi: false }
            workerMethod = `generate:${task.modality}`
          } else workerMethod = 'generate:official'
        } else if (task.providerId === ARK_PROVIDER_ID) {
          const apiKey = (await providerSettings.credentials(ARK_PROVIDER_ID)).apiKey
          let arkModel
          try {
            arkModel = resolveArkVideoModelConfig({
              providerId: task.providerId,
              modality: task.modality,
              modelId: task.modelId,
              apiKey,
            })
          } catch (error) {
            throw codedError(error.code || 'CLOUD_MODEL_CONFIGURATION_INVALID', error.message)
          }
          taskCredential = apiKey
          model = arkModel
        } else {
          if (task.providerId !== AGNES_PROVIDER_ID || AGNES_MODELS[task.modality] !== task.modelId) {
            throw codedError('CLOUD_MODEL_CONFIGURATION_INVALID')
          }
          const apiKey = (await providerSettings.credentials(AGNES_PROVIDER_ID)).apiKey
          if (!apiKey) throw codedError('CLOUD_CREDENTIAL_MISSING')
          taskCredential = apiKey
          model = {
            providerId: AGNES_PROVIDER_ID,
            providerType: 'cloud',
            endpoint: 'https://apihub.agnes-ai.com/v1',
            modelId: task.modelId,
            apiKey,
          }
        }
      } else {
        throw codedError('PROVIDER_TYPE_UNSUPPORTED')
      }
      if (task.providerType === 'cloud') {
        const references = parameters && typeof parameters === 'object' ? parameters : {}
        const videos = references.referenceVideos ?? references.reference_videos ?? []
        const audios = references.referenceAudios ?? references.reference_audios ?? []
        const hasNonImageReferences = (Array.isArray(videos) ? videos.length > 0 : Boolean(videos))
          || (Array.isArray(audios) ? audios.length > 0 : Boolean(audios))
        if (task.providerId === AGNES_PROVIDER_ID && hasNonImageReferences) {
          throw codedError('UNSUPPORTED_REFERENCE_MEDIA', 'Agnes 模型不支持视频或音频参考；请移除这些参考素材。')
        }
        if (task.providerId === ARK_PROVIDER_ID && task.modality !== 'video') {
          throw codedError('UNSUPPORTED_REFERENCE_MEDIA', '火山方舟 Seedance 当前仅接入视频生成。')
        }
      }
      if (task.providerType === 'cloud' && ['image', 'video', 'audio'].includes(task.modality)) {
        const taskProjectDirectory = activeProjectDirectory
        const activeProject = await localCore.request('project:get-active')
        if (!taskProjectDirectory || activeProject?.projectId !== projectId
          || activeProjectDirectory !== taskProjectDirectory) {
          throw codedError('TASK_PROJECT_CONTEXT_CHANGED')
        }
        workerParameters = await resolveGenerationMediaReferences(parameters, {
          localCore,
          projectId,
          projectDirectory: taskProjectDirectory,
          allowInlineAudio: model.officialPi === true && supportsInlineAudio(model.model),
          validateProvider(value, field) {
            const hasValue = Array.isArray(value[field]) ? value[field].length > 0 : Boolean(value[field])
            if (!hasValue || task.providerId !== AGNES_PROVIDER_ID) return
            if (field === 'referenceVideos' || field === 'reference_videos'
              || field === 'referenceAudios' || field === 'reference_audios') {
              throw codedError('UNSUPPORTED_REFERENCE_MEDIA', 'Agnes 模型不支持视频或音频参考；请移除这些参考素材。')
            }
          },
        })
        if (activeProjectDirectory !== taskProjectDirectory) throw codedError('TASK_PROJECT_CONTEXT_CHANGED')
      }
      taskWorker = await startGenerationWorker()
      if (stopping) return
      const beforeSubmit = await localCore.request('task:get', { projectId, taskId: task.taskId })
      if (beforeSubmit?.status === 'cancelled') continue
      if (model.cloudService) model.cloudService = await activeCloudService(projectId, task.providerId)
      activeGenerationExecution = { projectId, taskId: task.taskId, worker: taskWorker }
      const result = await taskWorker.request(workerMethod ?? `generate:${task.modality}`, {
        taskId: task.taskId,
        modality: task.modality,
        providerType: task.providerType,
        providerId: model.providerId,
        prompt: parameters?.prompt,
        endpoint: model.endpoint,
        modelId: model.modelId,
        apiKey: model.apiKey,
        remoteTaskId: providerCheckpoint?.remoteTaskId,
        ...(model.checkpointName ? { checkpointName: model.checkpointName } : {}),
        ...(model.workflow ? { workflow: model.workflow } : {}),
        ...(model.cloudService ? { cloudService: model.cloudService } : {}),
        ...(model.officialPi ? { apiModelId: model.apiModelId, credentials: model.credentials, timeoutMs: model.timeoutMs,
          operation: model.model.operation, pluginKey: model.model.pluginKey,
          inputModes: model.model.inputModes,
        } : {}),
        parameters: workerParameters,
        ...(inputPaths ? { inputPaths } : {}),
        outputDirectory,
      }, (checkpoint) => localCore.request('task:provider-checkpoint', { projectId, taskId: task.taskId, checkpoint }))
      if (stopping) return
      await localCore.request('task:succeeded', {
        projectId,
        taskId: task.taskId,
        outputPath: result?.outputPath,
        outputMeta: result?.outputMeta,
        outputPaths: result?.outputPaths,
      })
    } catch (error) {
      if (stopping) return
      const currentTask = await localCore.request('task:get', { projectId, taskId: task.taskId }).catch(() => null)
      if (currentTask?.status === 'cancelled') continue
      const errorCode = typeof error?.code === 'string' && /^[A-Z0-9_]{1,120}$/u.test(error.code)
        ? error.code
        : 'LOCAL_MODEL_EXECUTION_FAILED'
      let errorMessage = typeof error?.message === 'string' ? error.message : errorCode
      if (taskCredential) errorMessage = errorMessage.split(taskCredential).join('[已隐藏凭据]')
      errorMessage = errorMessage.replace(/\bBearer\s+[^\s"'<>]+/giu, 'Bearer [已隐藏凭据]')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, ' ')
        .replace(/\s+/gu, ' ').trim().slice(0, 800) || errorCode
      try {
        await localCore.request('task:failed', { projectId, taskId: task.taskId, errorCode, errorMessage })
      } catch {
        return
      }
    } finally {
      if (activeGenerationExecution?.taskId === task.taskId && activeGenerationExecution.projectId === projectId) {
        activeGenerationExecution = null
      }
      void notifyAgentTaskState(projectId)
    }
  }
}

function scheduleTaskPump(projectId) {
  if (stopping || typeof projectId !== 'string' || !projectId) return Promise.resolve()
  taskPumpRequestedProjectId = projectId
  if (taskPumpPromise) return taskPumpPromise

  const pump = (async () => {
    while (!stopping && taskPumpRequestedProjectId) {
      const nextProjectId = taskPumpRequestedProjectId
      taskPumpRequestedProjectId = null
      await drainTaskQueue(nextProjectId)
    }
  })()
  taskPumpPromise = pump.catch(() => undefined).finally(() => {
    taskPumpPromise = null
    if (!stopping && taskPumpRequestedProjectId) void scheduleTaskPump(taskPumpRequestedProjectId)
  })
  return taskPumpPromise
}

function beginTaskCreation() {
  pendingTaskCreations += 1
}

function finishTaskCreation() {
  pendingTaskCreations -= 1
  if (pendingTaskCreations === 0) {
    for (const resolve of taskCreationWaiters.splice(0)) resolve()
  }
}

async function waitForTaskCreations() {
  while (pendingTaskCreations > 0) {
    await new Promise((resolve) => taskCreationWaiters.push(resolve))
  }
}

async function runProjectTransition(operation) {
  projectTransitionCount += 1
  mcpMainService?.invalidateForProjectTransition()
  const previousDirectory = activeProjectDirectory
  let projectSwitched = false
  try {
    await waitForTaskCreations()
    if (taskPumpPromise) await taskPumpPromise
    await stopAgentWorker()
    await extensionHostManager?.shutdown()
    const result = await operation()
    if (result?.project && typeof result.directory === 'string') {
      activeProjectDirectory = result.directory
      projectSwitched = true
      await startAgentWorker(result.directory)
    } else if (previousDirectory) {
      await startAgentWorker(previousDirectory)
    }
    return result
  } catch (error) {
    if (!projectSwitched && previousDirectory) await startAgentWorker(previousDirectory).catch(() => undefined)
    throw error
  } finally {
    projectTransitionCount -= 1
  }
}

async function openProjectForNavigation(directory, expectedIdentity = {}) {
  if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
  const resolvedDirectory = await fs.realpath(path.resolve(directory))
  if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
  const input = { directory: resolvedDirectory, ...expectedIdentity }
  // Returning from the showcase to the active canvas is navigation, not a
  // project switch. Keep the live Agent and generation queue running. The
  // core still verifies the requested project/canvas identity before returning.
  if (activeProjectDirectory === resolvedDirectory) {
    return localCore.request('project:open', input)
  }
  return runProjectTransition(() => localCore.request('project:open', input))
}

async function writeRecentProjectDirectory(directory) {
  if (!recentProjectCatalog) throw new Error('桌面设置尚未初始化。')
  return recentProjectCatalog.record(directory)
}

async function readDesktopSettings() {
  let settings
  try {
    settings = JSON.parse(await fs.readFile(desktopSettingsFile, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return { schemaVersion: 1 }
    throw error
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) || settings.schemaVersion !== 1) {
    throw new Error('桌面设置文件格式无效。')
  }
  if (Object.keys(settings).some((key) => !['schemaVersion', 'localTextModel', 'localTextModelRevision', 'comfyui', 'comfyuiRevision'].includes(key))) {
    throw new Error('桌面设置文件包含当前版本不支持的字段。')
  }
  return settings
}

async function writeDesktopSettings(settings) {
  const temporaryPath = path.join(path.dirname(desktopSettingsFile), `.settings.${randomUUID()}.tmp`)
  let handle
  try {
    await fs.mkdir(path.dirname(desktopSettingsFile), { recursive: true })
    handle = await fs.open(temporaryPath, 'wx', 0o600)
    await handle.writeFile(`${JSON.stringify(settings, null, 2)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await fs.rename(temporaryPath, desktopSettingsFile)
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined)
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
    throw error
  }
}

async function assertCredentialVaultAvailable() {
  if (!await safeStorage.isAsyncEncryptionAvailable()) {
    throw new Error('此设备的系统凭据存储当前不可用，未保存云端 API Key。')
  }
  if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') {
    throw new Error('Linux 系统未提供安全凭据库。请启用 Secret Service、KWallet 或 Secret Portal 后再配置 API Key。')
  }
}

async function writeAgnesCredentialCiphertext(ciphertext) {
  const temporaryPath = path.join(path.dirname(agnesCredentialFile), `.agnes-credential.${randomUUID()}.tmp`)
  let handle
  try {
    await fs.mkdir(path.dirname(agnesCredentialFile), { recursive: true })
    handle = await fs.open(temporaryPath, 'wx', 0o600)
    await handle.writeFile(ciphertext)
    await handle.sync()
    await handle.close()
    handle = undefined
    await fs.rename(temporaryPath, agnesCredentialFile)
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined)
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
    throw error
  }
}

async function getAgnesApiKey() {
  let ciphertext
  try {
    ciphertext = await fs.readFile(agnesCredentialFile)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw new Error('无法读取系统保护的 Agnes 凭据。')
  }
  await assertCredentialVaultAvailable()
  try {
    const decrypted = await safeStorage.decryptStringAsync(ciphertext)
    if (decrypted.shouldReEncrypt) {
      const reencrypted = await safeStorage.encryptStringAsync(decrypted.result)
      await writeAgnesCredentialCiphertext(reencrypted)
    }
    return decrypted.result
  } catch {
    throw new Error('无法解密系统保护的 Agnes 凭据；请重新配置 API Key。')
  }
}

async function saveAgnesApiKey(input) {
  if (typeof input !== 'string') throw new Error('Agnes API Key 格式无效。')
  const apiKey = input.trim()
  if (apiKey.length < 16 || apiKey.length > 1024 || /\s|[\u0000-\u001f\u007f]/u.test(apiKey)) {
    throw new Error('Agnes API Key 格式无效。')
  }
  await assertCredentialVaultAvailable()
  const ciphertext = await safeStorage.encryptStringAsync(apiKey)
  await writeAgnesCredentialCiphertext(ciphertext)
  return getAgnesModelCatalog(true)
}

async function clearAgnesApiKey() {
  try {
    await fs.rm(agnesCredentialFile, { force: true })
  } catch {
    throw new Error('无法移除 Agnes 凭据。')
  }
  return getAgnesModelCatalog(false)
}

async function getAgnesModelSettings() {
  const apiKey = providerSettings ? (await providerSettings.credentials(AGNES_PROVIDER_ID)).apiKey : await getAgnesApiKey()
  return getAgnesModelCatalog(Boolean(apiKey))
}

async function writeArkCredentialCiphertext(ciphertext) {
  const temporaryPath = path.join(path.dirname(arkCredentialFile), `.ark-credential.${randomUUID()}.tmp`)
  let handle
  try {
    await fs.mkdir(path.dirname(arkCredentialFile), { recursive: true })
    handle = await fs.open(temporaryPath, 'wx', 0o600)
    await handle.writeFile(ciphertext)
    await handle.sync()
    await handle.close()
    handle = undefined
    await fs.rename(temporaryPath, arkCredentialFile)
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined)
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
    throw error
  }
}

async function getArkApiKey() {
  let ciphertext
  try {
    ciphertext = await fs.readFile(arkCredentialFile)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw new Error('无法读取系统保护的火山方舟凭据。')
  }
  await assertCredentialVaultAvailable()
  try {
    const decrypted = await safeStorage.decryptStringAsync(ciphertext)
    if (decrypted.shouldReEncrypt) {
      const reencrypted = await safeStorage.encryptStringAsync(decrypted.result)
      await writeArkCredentialCiphertext(reencrypted)
    }
    return decrypted.result
  } catch {
    throw new Error('无法解密系统保护的火山方舟凭据；请重新配置 API Key。')
  }
}

async function saveArkApiKey(input) {
  if (typeof input !== 'string') throw new Error('火山方舟 API Key 格式无效。')
  const apiKey = input.trim()
  if (apiKey.length < 16 || apiKey.length > 1024 || /\s|[\u0000-\u001f\u007f]/u.test(apiKey)) {
    throw new Error('火山方舟 API Key 格式无效。')
  }
  await assertCredentialVaultAvailable()
  const ciphertext = await safeStorage.encryptStringAsync(apiKey)
  await writeArkCredentialCiphertext(ciphertext)
  return getArkModelCatalog(true)
}

async function clearArkApiKey() {
  try {
    await fs.rm(arkCredentialFile, { force: true })
  } catch {
    throw new Error('无法移除火山方舟凭据。')
  }
  return getArkModelCatalog(false)
}

async function getArkModelSettings() {
  const apiKey = providerSettings ? (await providerSettings.credentials(ARK_PROVIDER_ID)).apiKey : await getArkApiKey()
  return getArkModelCatalog(Boolean(apiKey))
}

async function getLocalTextModelConfig() {
  const settings = await readDesktopSettings()
  if (settings.localTextModel === undefined || settings.localTextModel === null) return null
  return normalizeLocalTextModelConfig(settings.localTextModel)
}

async function getLocalTextModelRevision() {
  const settings = await readDesktopSettings()
  return Number.isSafeInteger(settings.localTextModelRevision) && settings.localTextModelRevision >= 0
    ? settings.localTextModelRevision : settings.localTextModel === undefined ? 0 : 1
}

async function getMcpProviderRevisions() {
  const [snapshot, localTextRevision] = await Promise.all([
    providerSettings?.snapshot?.() ?? Promise.resolve({ providers: [] }),
    getLocalTextModelRevision(),
  ])
  const revisions = Object.fromEntries((snapshot.providers || []).map((provider) => [provider.id, provider.revision || 0]))
  revisions['local-openai-compatible'] = localTextRevision
  revisions[comfyui.PROVIDER_ID] = comfyui.readConfig(await readDesktopSettings()).revision
  return revisions
}

function getLocalAudioModel() {
  const available = process.platform === 'win32'
  return {
    providerId: SAPI_PROVIDER_ID,
    providerType: 'local',
    modelId: SAPI_MODEL_ID,
    modalities: ['audio'],
    inputModes: ['text'],
    toolCalling: false,
    cancellation: false,
    available,
    unavailableReason: available ? null : 'local-sapi-tts 仅支持 Windows。',
  }
}

// Local providers share one atomic settings file. Serialize read/modify/write across providers.
let localSettingsWrite = Promise.resolve()
function updateLocalSettings(change) {
  const result = localSettingsWrite.then(async () => {
    const settings = await readDesktopSettings()
    const value = change(settings)
    await writeDesktopSettings(settings)
    return value
  })
  localSettingsWrite = result.catch(() => {})
  return result
}

async function saveLocalTextModelConfig(input) {
  const config = normalizeLocalTextModelConfig(input)
  return updateLocalSettings(settings => {
    const revision = Number.isSafeInteger(settings.localTextModelRevision) ? settings.localTextModelRevision : settings.localTextModel ? 1 : 0
    settings.localTextModel = config
    settings.localTextModelRevision = revision + 1
    return config
  })
}

async function clearLocalTextModelConfig() {
  return updateLocalSettings(settings => {
    if (settings.localTextModel !== undefined) {
      const revision = Number.isSafeInteger(settings.localTextModelRevision) ? settings.localTextModelRevision : 1
      delete settings.localTextModel
      settings.localTextModelRevision = revision + 1
    }
    return null
  })
}

async function saveComfyUI(input) {
  if (!input || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0
    || Object.keys(input).some(key => !['expectedRevision', 'endpoint', 'checkpoint', 'workflow', 'removeWorkflowId'].includes(key))
    || ['workflow', 'checkpoint', 'removeWorkflowId'].filter(key => Object.hasOwn(input, key)).length !== 1) throw codedError('INVALID_INPUT')
  const current = comfyui.readConfig(await readDesktopSettings())
  if (current.revision !== input.expectedRevision) throw codedError('PROVIDER_REVISION_CONFLICT', '配置版本已变化，请刷新后重试。')
  const config = await comfyui.changeConfig(current, input)
  const revision = await updateLocalSettings(settings => {
    if (comfyui.readConfig(settings).revision !== input.expectedRevision) throw codedError('PROVIDER_REVISION_CONFLICT', '配置版本已变化，请刷新后重试。')
    if (config) settings.comfyui = config
    else delete settings.comfyui
    settings.comfyuiRevision = input.expectedRevision + 1
    return settings.comfyuiRevision
  })
  mcpMainService?.notifyProviderConfigurationChanged(comfyui.PROVIDER_ID, revision)
  void notifyAgentTaskState(agentProjectId)
  return revision
}

async function stopGenerationWorker() {
  const worker = generationWorker
  if (!worker) return
  generationWorker = null
  await worker.stop()
}

async function restoreRecentProject() {
  try {
    const recent = JSON.parse(await fs.readFile(recentProjectFile, 'utf8'))
    if (!recent || recent.schemaVersion !== 1 || typeof recent.projectDirectory !== 'string') return null
    const opened = await localCore.request('project:open', { directory: recent.projectDirectory })
    await writeRecentProjectDirectory(opened.directory)
    await startAgentWorker(opened.directory)
    return opened.project
  } catch {
    // Preserve recent-project.json even when the path is stale; a future open can repair it.
    return null
  }
}

function registerContentSecurityPolicy() {
  const allowed = (contents, permission, details) => Boolean(contents && contents === mainWindow?.webContents
    && allowRendererPermission(permission, details, contents.getURL(), developmentUrl))
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    allowed(contents, permission, details))
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(allowed(contents, permission, details)))

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (details.resourceType !== 'mainFrame' || !isTrustedRendererUrl(details.url)) {
      callback({ responseHeaders: details.responseHeaders })
      return
    }

    const policy = developmentUrl
      ? "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: vibe:; media-src 'self' data: blob: vibe:; connect-src 'self' vibe: http://127.0.0.1:5173 ws://127.0.0.1:5173; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-src 'none'"
      : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: vibe:; media-src 'self' data: blob: vibe:; connect-src 'self' vibe:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-src 'none'"
    const responseHeaders = Object.fromEntries(
      Object.entries(details.responseHeaders ?? {}).filter(([name]) => name.toLowerCase() !== 'content-security-policy'),
    )
    responseHeaders['Content-Security-Policy'] = [policy]
    callback({ responseHeaders })
  })
}

function registerRendererProtocol() {
  protocol.handle('vibe', async (request) => {
    const url = new URL(request.url)
    if (url.host !== 'app' || request.method !== 'GET') {
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } })
    }

    let requestedPath
    try {
      requestedPath = decodeURIComponent(url.pathname)
    } catch {
      return new Response('Bad path', { status: 400, headers: { 'content-type': 'text/plain' } })
    }
    const taskOutputMatch = /^\/tasks\/([a-f0-9-]{36})\/output$/iu.exec(requestedPath)
    const coverMatch = /^[/]projects[/]([a-f0-9-]{36})[/]cover$/iu.exec(requestedPath)
    if (coverMatch && !url.hash && (!url.search || /^[?]v=[a-f0-9]{64}$/u.test(url.search))) {
      try {
        const selected = await recentProjectCatalog.resolve(coverMatch[1])
        const cover = await localCore.request('project:resolve-cover', {
          directory: selected.directory, projectId: selected.project.projectId, canvasId: selected.project.canvasId,
        })
        if (!cover) throw new Error('No canvas cover')
        return new Response(Readable.toWeb(nativeFs.createReadStream(cover.filePath)), {
          headers: { 'content-type': cover.mimeType, 'content-length': String(cover.sizeBytes),
            'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' },
        })
      } catch {
        return new Response('Canvas cover not found', { status: 404 })
      }
    }
    // Chromium forwards media fragments to custom protocols. The original video
    // player uses #t=0.001 to load its first frame; this does not change the file.
    const hasValidMediaFragment = !url.hash || url.hash.length <= 80
      && /^#t=\d+(?:\.\d+)?(?:,\d+(?:\.\d+)?)?$/u.test(url.hash)
    const hasValidTaskOutputQuery = !url.search
      || url.searchParams.size === 1 && url.searchParams.has('index')
        && /^[0-3]$/u.test(url.searchParams.get('index') ?? '')
    if (taskOutputMatch && hasValidTaskOutputQuery && hasValidMediaFragment) {
      try {
        const activeProject = await localCore.request('project:get-active')
        if (!activeProject) throw new Error('NO_ACTIVE_PROJECT')
        const output = await localCore.request('task:resolve-output-preview', {
          projectId: activeProject.projectId,
          taskId: taskOutputMatch[1],
          outputIndex: url.search ? Number(url.searchParams.get('index')) : 0,
        })
        const rangeHeader = request.headers.get('range')
        let start = 0
        let end = output.sizeBytes - 1
        let status = 200
        const headers = new Headers({
          'content-type': output.mimeType,
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, no-store',
          'accept-ranges': 'bytes',
        })
        if (rangeHeader) {
          const match = /^bytes=(\d*)-(\d*)$/iu.exec(rangeHeader.trim())
          if (!match || (!match[1] && !match[2])) {
            return new Response(null, { status: 416, headers: { 'content-range': `bytes */${output.sizeBytes}` } })
          }
          if (!match[1]) {
            const suffixLength = Number(match[2])
            if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
              return new Response(null, { status: 416, headers: { 'content-range': `bytes */${output.sizeBytes}` } })
            }
            start = Math.max(0, output.sizeBytes - suffixLength)
          } else {
            start = Number(match[1])
            end = match[2] ? Number(match[2]) : end
          }
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
            || start < 0 || end < start || start >= output.sizeBytes) {
            return new Response(null, { status: 416, headers: { 'content-range': `bytes */${output.sizeBytes}` } })
          }
          end = Math.min(end, output.sizeBytes - 1)
          status = 206
          headers.set('content-range', `bytes ${start}-${end}/${output.sizeBytes}`)
        }
        headers.set('content-length', String(end - start + 1))
        const fileStream = nativeFs.createReadStream(output.filePath, { start, end })
        return new Response(Readable.toWeb(fileStream), { status, headers })
      } catch {
        return new Response('Task output not found', { status: 404, headers: { 'content-type': 'text/plain' } })
      }
    }
    const assetMatch = /^\/assets\/([a-f0-9-]{36})(\/thumbnail)?$/iu.exec(requestedPath)
    if (assetMatch && !url.search && hasValidMediaFragment) {
      try {
        const asset = await localCore.request(assetMatch[2] ? 'asset:resolve-thumbnail' : 'asset:resolve', { assetId: assetMatch[1] })
        const sizeBytes = asset.sizeBytes
        if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) throw new Error('Invalid asset size')
        const rangeHeader = request.headers.get('range')
        let start = 0
        let end = sizeBytes - 1
        let status = 200
        const headers = new Headers({
          'content-type': asset.mimeType,
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, no-store',
          'accept-ranges': 'bytes',
        })
        if (rangeHeader) {
          const match = /^bytes=(\d*)-(\d*)$/iu.exec(rangeHeader.trim())
          if (!match || (!match[1] && !match[2])) {
            return new Response(null, { status: 416, headers: { 'content-range': `bytes */${sizeBytes}` } })
          }
          if (!match[1]) {
            const suffixLength = Number(match[2])
            if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
              return new Response(null, { status: 416, headers: { 'content-range': `bytes */${sizeBytes}` } })
            }
            start = Math.max(0, sizeBytes - suffixLength)
          } else {
            start = Number(match[1])
            end = match[2] ? Number(match[2]) : end
          }
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
            || start < 0 || end < start || start >= sizeBytes) {
            return new Response(null, { status: 416, headers: { 'content-range': `bytes */${sizeBytes}` } })
          }
          end = Math.min(end, sizeBytes - 1)
          status = 206
          headers.set('content-range', `bytes ${start}-${end}/${sizeBytes}`)
        }
        headers.set('content-length', String(end - start + 1))
        const fileStream = nativeFs.createReadStream(asset.filePath, { start, end })
        return new Response(Readable.toWeb(fileStream), { status, headers })
      } catch {
        return new Response('Asset not found', { status: 404, headers: { 'content-type': 'text/plain' } })
      }
    }
    const relativePath = isTrustedRendererUrl(request.url) && isDesktopRendererRoute(requestedPath)
      ? 'index.html' : requestedPath.replace(/^\/+/, '')
    const targetPath = path.resolve(rendererRoot, relativePath)
    const relativeToRoot = path.relative(rendererRoot, targetPath)
    if (!relativeToRoot || relativeToRoot === '.' || relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) {
      return new Response('Bad path', { status: 400, headers: { 'content-type': 'text/plain' } })
    }

    try {
      return await net.fetch(pathToFileURL(targetPath).toString())
    } catch {
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } })
    }
  })
}

function assertAssetProjectId(projectId) {
  if (typeof projectId !== 'string' || projectId.length === 0 || projectId.length > 200) {
    throw new Error('素材项目标识无效。')
  }
}

function assertAssetId(assetId) {
  if (typeof assetId !== 'string'
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(assetId)) {
    throw new Error('素材标识无效。')
  }
}

const MAX_DIRECTOR_CAPTURE_BYTES = 64 * 1024 * 1024
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function normalizeDirectorCaptureBytes(value) {
  if (!(Buffer.isBuffer(value)
    || (ArrayBuffer.isView(value) && value.BYTES_PER_ELEMENT === 1))) {
    throw new Error('导演台照片数据无效。')
  }
  const bytes = Buffer.isBuffer(value)
    ? value
    : Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  if (bytes.byteLength <= PNG_SIGNATURE.byteLength || bytes.byteLength > MAX_DIRECTOR_CAPTURE_BYTES) {
    throw new Error('导演台照片为空或超过 64 MB 上限。')
  }
  if (!bytes.subarray(0, PNG_SIGNATURE.byteLength).equals(PNG_SIGNATURE)) {
    throw new Error('导演台照片必须是有效 PNG 图像。')
  }
  return bytes
}

async function assertActiveAssetProject(projectId) {
  assertAssetProjectId(projectId)
  if (stopping || projectTransitionCount > 0 || !localCore) throw new Error('项目正在切换，请稍后重试。')
  const active = await localCore.request('project:get-active')
  if (!active || active.projectId !== projectId) throw new Error('当前项目已更改，无法操作素材。')
  if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
}

async function createGenerationTaskInStore(input, { assertAuthorized } = {}) {
  const modalities = ['text', 'image', 'audio', 'video']
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || typeof input.projectId !== 'string' || typeof input.canvasId !== 'string'
    || !Number.isSafeInteger(input.canvasVersion) || input.canvasVersion < 0
    || typeof input.nodeId !== 'string' || !input.nodeId
    || typeof input.prompt !== 'string' || (input.modality !== 'audio' && input.prompt.trim().length === 0 && !isWorkflowRequest(input))
    || input.prompt.length > 200_000 || typeof input.idempotencyKey !== 'string'
    || input.idempotencyKey.length < 1 || input.idempotencyKey.length > 255
    || !modalities.includes(input.modality)
    || !['local', 'cloud', 'extension'].includes(input.providerType)
    || input.providerId !== undefined && (typeof input.providerId !== 'string' || input.providerId.length > (input.providerType === 'extension' ? 160 : 80))
    || input.modelId !== undefined && (typeof input.modelId !== 'string' || !input.modelId.trim() || input.modelId.length > 256)
    || (input.parameters !== undefined && (!input.parameters || typeof input.parameters !== 'object' || Array.isArray(input.parameters)))) {
    throw codedError('INVALID_INPUT', '生成任务请求无效。')
  }
  let providerId
  let modelId
  let modelDefaults = {}
  let modelConstraints = {}
  // The existing SQLite ledger records the local execution process. Reserve
  // a separate provider namespace and pin the approved package for queued work.
  if (input.providerType === 'extension') {
    const snapshot = await extensionList(extensionHostManager, activeProjectDirectory)
    const provider = snapshot.contributions.mediaProviders.find(item =>
      'extension:' + item.extensionId === input.providerId && item.id === input.modelId && item.kinds.includes(input.modality))
    if (!provider || input.modality === 'text' || (input.parameters?.count ?? 1) !== 1) throw codedError('MODEL_UNAVAILABLE')
    const descriptor = snapshot.extensions.find(item => item.extensionId === provider.extensionId)
    await assertAuthorized?.()
    return localCore.request('task:create', {
      projectId: input.projectId, canvasId: input.canvasId, canvasVersion: input.canvasVersion,
      nodeId: input.nodeId, modality: input.modality, providerType: 'local',
      providerId: input.providerId, modelId: input.modelId, idempotencyKey: input.idempotencyKey,
      parameters: { ...input.parameters, prompt: input.prompt, extensionDigest: descriptor.digest },
    })
  }
  if (input.providerType === 'local') {
    const assertLocalBinding = (expectedProviderId, expectedModelId) => {
      if ((input.providerId !== undefined && input.providerId !== expectedProviderId)
        || (input.modelId !== undefined && input.modelId !== expectedModelId)) {
        throw codedError('MODEL_UNAVAILABLE')
      }
    }
    if (input.providerId === comfyui.PROVIDER_ID) {
      providerId = comfyui.PROVIDER_ID
      modelId = isWorkflowRequest(input) ? input.modelId : comfyui.MODEL_ID
      assertLocalBinding(providerId, modelId)
      const parameters = comfyui.snapshotParameters(input, comfyui.readConfig(await readDesktopSettings()))
      input = { ...input, prompt: parameters.prompt, parameters }
    } else if (input.modality === 'audio') {
      providerId = SAPI_PROVIDER_ID
      modelId = SAPI_MODEL_ID
      assertLocalBinding(providerId, modelId)
    } else if (['image', 'video'].includes(input.modality)
      && isLocalMediaOperation(input.modality, input.parameters?.operation)) {
      if (!parseLocalMediaReference(input.parameters?.sourceUrl)) {
        throw codedError('LOCAL_MEDIA_SOURCE_INVALID')
      }
      providerId = LOCAL_MEDIA_PROVIDER_ID
      modelId = LOCAL_MEDIA_MODEL_ID
      assertLocalBinding(providerId, modelId)
    } else {
      if (input.modality !== 'text') throw codedError('UNSUPPORTED_MODALITY')
      const model = await getLocalTextModelConfig()
      if (!model) throw codedError('LOCAL_MODEL_CONFIGURATION_MISSING', '请先配置本地文本模型。')
      providerId = model.providerId
      modelId = model.modelId
      assertLocalBinding(providerId, modelId)
    }
  } else {
    const officialBinding = (await providerSettings.snapshot()).models.find((m) => m.id === input.modelId && m.providerId === input.providerId)
    if (officialBinding) {
      if (officialBinding.route === 'extension-cloud') await activeCloudService(input.projectId, input.providerId)
      const resolved = await providerSettings.resolve(input.providerId, input.modelId, input.modality)
      providerId = resolved.providerId
      modelId = resolved.modelId
      modelDefaults = { ...resolved.model.defaults }
      modelConstraints = resolved.model.constraints || {}
    } else if (input.providerId === ARK_PROVIDER_ID) {
      if (input.modality !== 'video') throw codedError('MODEL_UNAVAILABLE', '火山方舟当前仅接入视频生成。')
      const catalog = await getArkModelSettings()
      if (!catalog.apiKeyConfigured) throw codedError('CLOUD_CREDENTIAL_MISSING', '尚未配置火山方舟 API Key。')
      modelId = input.modelId ?? catalog.models.video
      if (modelId !== catalog.models.video) throw codedError('CLOUD_MODEL_CONFIGURATION_INVALID')
      providerId = ARK_PROVIDER_ID
    } else {
      if (input.providerId !== undefined && input.providerId !== AGNES_PROVIDER_ID) throw codedError('MODEL_UNAVAILABLE')
      if (input.modality === 'audio') throw codedError('MODEL_UNAVAILABLE')
      const catalog = await getAgnesModelSettings()
      if (!catalog.apiKeyConfigured) throw codedError('CLOUD_CREDENTIAL_MISSING')
      modelId = AGNES_MODELS[input.modality]
      if (input.modelId !== undefined && input.modelId !== modelId) throw codedError('CLOUD_MODEL_CONFIGURATION_INVALID')
      providerId = AGNES_PROVIDER_ID
    }
  }
  // Snapshot user defaults when the task is created, so later settings changes
  // cannot change an already submitted task's recovery parameters.
  const suppliedParameters = input.parameters ?? {}
  // Explicit canvas/Agent aliases must replace the configured default as a
  // group, otherwise e.g. resolution=4K can conflict with a default size=2K.
  for (const aliases of [
    ['ratio', 'aspect', 'aspectRatio', 'aspect_ratio'],
    ['size', 'resolution', 'resKey'],
    ...(input.modality === 'video' ? [['duration', 'seconds']] : []),
  ]) {
    if (aliases.some((alias) => suppliedParameters[alias] !== undefined)) {
      for (const alias of aliases) if (suppliedParameters[alias] === undefined) delete modelDefaults[alias]
    }
  }
  const hasImageInput = Boolean(suppliedParameters.firstFrameUrl || suppliedParameters.imageUrl || suppliedParameters.referenceImages?.length || suppliedParameters.referenceUrls?.length)
  const hasDerivedAspect = modelConstraints.imageAspectRatio && hasImageInput
    || modelConstraints.firstLastFrameAspectRatio && suppliedParameters.firstFrameUrl && suppliedParameters.lastFrameUrl
  if (hasDerivedAspect && suppliedParameters.ratio === undefined && suppliedParameters.aspect === undefined) delete modelDefaults.ratio
  if (suppliedParameters.aspect !== undefined && suppliedParameters.ratio === undefined) delete modelDefaults.ratio
  if (input.modality === 'video' && suppliedParameters.size !== undefined && suppliedParameters.resolution === undefined) delete modelDefaults.resolution
  const parameters = { ...modelDefaults, ...suppliedParameters }
  // Poster typography and layout belong to the local editor, not a provider request.
  delete parameters.posterLayout
  if (input.providerType === 'cloud' && input.modality === 'image') {
    const counts = [parameters.count, parameters.n, parameters.num_images].filter((value) => value !== undefined)
    const count = counts[0] ?? 1
    if (!Number.isInteger(count) || count < 1 || count > 4 || counts.some((value) => value !== count)) {
      throw codedError('INVALID_IMAGE_COUNT', '每次图片任务须生成 1–4 张，数量参数须一致。')
    }
    parameters.count = count
  }
  if (input.modality !== 'audio' || input.prompt.trim() || !String(parameters.prompt ?? '').trim()) {
    parameters.prompt = input.prompt
  }
  // Provider resolution and parameter normalization can await while the MCP
  // client disconnects or its command is revoked. Recheck immediately before
  // dispatch; once task:create has started, callers must reconcile a lost result
  // through the existing idempotency ledger instead of blindly replaying it.
  await assertAuthorized?.()
  return localCore.request('task:create', {
    projectId: input.projectId,
    canvasId: input.canvasId,
    canvasVersion: input.canvasVersion,
    nodeId: input.nodeId,
    modality: input.modality,
    providerType: input.providerType,
    providerId,
    modelId,
    idempotencyKey: input.idempotencyKey,
    parameters,
  })
}

function isWorkflowRequest(input) {
  return input.providerType === 'local' && input.providerId === comfyui.PROVIDER_ID && comfyui.isWorkflowId(input.modelId)
}

function dramaRenderBatchScope(input, label) {
  assertGroupStackRequest(input, label, { stringFields: [
    'batchId', 'idempotencyKey', 'seriesId', 'operation', 'jobId', 'actionId', 'token',
  ] })
}

function dramaBatchFailureCode(error) {
  return typeof error?.code === 'string' && /^[A-Z0-9_]{1,120}$/u.test(error.code)
    ? error.code
    : 'GENERATION_UNAVAILABLE'
}

const SAFE_LOCAL_ASSET_IMPORT_ERRORS = new Set([
  '当前项目已更改，无法导入素材。',
  '所选素材文件无效。',
  '请选择一个可读取的素材文件。',
  '素材文件必须大于 0 字节且不超过 200 MB。',
  '素材文件超过 200 MB 的本地素材上限。',
  '素材文件写入失败。',
  '所选素材文件为空。',
  '当前本地素材切片只支持 PNG、JPEG、GIF 和 WebP 图片。',
  '素材类型必须是 PNG/JPEG/GIF/WebP 图片、MP4/MOV/WebM 视频、WAV/MP3/OGG/M4A 音频或 TXT/MD 文本。',
  '本地 WAV 素材大小无效。',
  '本地 WAV 素材格式无效。',
  '本地 WAV 素材块长度无效。',
  '本地 WAV 素材块已截断。',
  '本地 WAV 音频格式块无效。',
  '本地 WAV 音频参数无效。',
  '本地 WAV 音频数据为空。',
  '本地 WAV 素材缺少音频格式或数据块。',
  '本地 MP3 素材大小无效。',
  '本地 MP3 ID3v2 标记已截断。',
  '本地 MP3 ID3v2 标记无效。',
  '本地 MP3 ID3v2 尾标记无效。',
  '本地 MP3 MPEG 音频帧已截断。',
  '本地 MP3 素材缺少有效 MPEG 音频帧。',
  '本地 OGG 音频素材格式无效。',
  '本地视频或 M4A 素材大小无效。',
  '本地 M4A 音频素材格式无效。',
  '本地 MP4/MOV 视频素材格式无效。',
  '本地 MP4/MOV 素材容器长度无效。',
  '本地视频素材大小无效。',
  '本地 WebM 视频素材格式无效。',
  '文本素材只支持 TXT 和 Markdown 文件。',
  '本地文本素材大小无效。',
  '本地文本素材包含二进制数据。',
  '本地文本素材不是有效的 UTF-8 文件。',
])

function safeLocalAssetImportError(error) {
  const message = error && typeof error.message === 'string' ? error.message : ''
  return SAFE_LOCAL_ASSET_IMPORT_ERRORS.has(message) ? message : '文件读取或导入失败。'
}

function localAssetImportName(sourcePath) {
  const name = typeof sourcePath === 'string' ? path.basename(sourcePath) : ''
  return name.replace(/[\u0000-\u001f]/gu, '_').slice(0, 255) || '未命名文件'
}

function sendExtensionEvent(name, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('desktop:extensions:' + name, payload)
}

async function withExtensionProject(projectId, operation) {
  if (stopping || projectTransitionCount) throw new Error('PROJECT_CHANGED')
  beginTaskCreation()
  try {
    const active = await localCore.request('project:get-active')
    if (projectId != null && (!active || active.projectId !== projectId)) throw new Error('PROJECT_CHANGED')
    return await operation(activeProjectDirectory)
  } finally { finishTaskCreation() }
}

async function approveExtensionGeneration(extensionId, input, signal) {
  const worker = agentWorker
  const { projectId, canvasId, canvasVersion } = input
  if (!worker || projectId !== agentProjectId || stopping || projectTransitionCount) return null
  const service = input.providerId.startsWith('plugin-') ? await activeCloudService(projectId, input.providerId) : null
  const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex')
  const plan = await worker.request('extension:plan-generation', { projectId, extensionId, canvasId, canvasVersion, digest })
  const title = uiText('允许扩展使用宿主模型生成内容？')
  const provider = service ? service.title + ' · ' + service.origin : input.providerId
  const disclosure = uiText(input.providerType === 'cloud'
    ? '提示词和参考素材将发送至云端，可能产生费用。' : '使用本地模型。')
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
  const preview = prompt.length > 480 ? prompt.slice(0, 480) + '…' : prompt
  const fields = [
    [uiText('目标节点'), input.nodeId + ' · ' + input.modality],
    [uiText('提供方'), provider], [uiText('模型'), input.modelId],
    ...(preview ? [[uiText('提示词预览'), preview]] : []),
  ]
  const detail = [extensionId, ...fields.map(([label, value]) => label + '  ' + value), disclosure].join('\n')
  const ready = mcpMainService?.getCanvasReady?.()
  const canPrompt = extensionRpc?.onUiRpc && mainWindow && !mainWindow.isDestroyed()
    && !mainWindow.webContents.isDestroyed?.() && !mainWindow.isMinimized?.() && mainWindow.isVisible?.() !== false
    && ready?.ready && ready.projectId === projectId && ready.canvasId === canvasId
  let accepted
  if (canPrompt && !signal.aborted) {
    try {
      accepted = await extensionRpc.onUiRpc({
        extensionId, projectDir: activeProjectDirectory, signal, method: 'confirm',
        args: [{ title, message: detail }], generation: { fields, disclosure, confirmLabel: uiText('确认生成') },
      }) === true
    } catch (error) {
      if (error.message === 'PROJECT_CHANGED' || signal.aborted) accepted = false
    }
  }
  if (accepted === undefined && !signal.aborted && worker === agentWorker && !stopping && !projectTransitionCount) {
    const options = { type: 'warning', message: title, detail,
      buttons: [uiText('取消'), uiText('确认生成')], defaultId: 0, cancelId: 0 }
    const result = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showMessageBox(mainWindow, options) : await dialog.showMessageBox(options)
    accepted = result.response === 1
  }
  if (worker !== agentWorker) return null
  const canvas = await localCore.request('canvas:load', { projectId, canvasId })
  const ok = await worker.request('extension:resolve-generation', { ...plan, projectId, digest,
    canvasVersion: canvas.version, accepted: accepted === true && !signal.aborted && canvas.version === canvasVersion })
  return ok ? { ...input, idempotencyKey: 'extension:' + plan.actionId } : null
}

async function submitExtensionGeneration(input, signal) {
  return withExtensionProject(input.projectId, async () => {
    const task = await createGenerationTaskInStore(input, { assertAuthorized: () => signal.throwIfAborted() })
    void scheduleTaskPump(input.projectId)
    return task
  })
}

function registerProjectIpc() {
  marketplaceService = registerMarketplaceIpc(ipcMain, {
    assertTrustedSender,
    uiText,
    notifyChanged: (projectId) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        try { mainWindow.webContents.send('desktop:marketplace:changed', { projectId }) } catch { /* mutation is already durable */ }
      }
    },
    window: () => mainWindow,
    dialog,
    userDataDirectory,
    tempDirectory: () => app.getPath('temp'),
    importImage: (projectId, sourcePath) => localCore.request('asset:import', { projectId, sourcePath, assetKind: 'image' }, 5 * 60 * 1000),
    withProject: async (projectId, operation) => {
      await assertActiveAssetProject(projectId)
      beginTaskCreation()
      try {
        await assertActiveAssetProject(projectId)
        if (!activeProjectDirectory) throw codedError('AGENT_PROJECT_CHANGED')
        return await operation(activeProjectDirectory)
      } finally { finishTaskCreation() }
    },
    checkSkills: async (directory, state) => {
      const active = await localCore.request('project:get-active')
      if (!active || directory !== activeProjectDirectory) throw codedError('AGENT_PROJECT_CHANGED')
      if (!agentWorker || agentProjectId !== active.projectId) throw codedError('AGENT_PROJECT_CHANGED')
      await assertMarketplaceSkillCollisions(directory, state, userDataDirectory)
      if (directory !== activeProjectDirectory || agentProjectId !== active.projectId) throw codedError('AGENT_PROJECT_CHANGED')
    },
  })
  ipcMain.handle('desktop:marketplace:discover-models', async (event, projectId, query) => {
    assertTrustedSender(event)
    await assertActiveAssetProject(projectId)
    const result = await discoverDesktopModelBindings(query)
    await assertActiveAssetProject(projectId)
    return result
  })

  ipcMain.handle('desktop:marketplace:run-command', async (event, projectId, canvasId, action, input, operationKey) => {
    assertTrustedSender(event)
    if (typeof projectId !== 'string' || typeof canvasId !== 'string'
      || !['command_inspect', 'command_preview', 'command_apply', 'command_undo', 'workflow_preview', 'workflow_apply'].includes(action)
      || !input || typeof input !== 'object' || Array.isArray(input)
      || typeof operationKey !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(operationKey)) throw codedError('INVALID_INPUT')
    const directory = activeProjectDirectory
    const authorize = () => {
      if (stopping || projectTransitionCount > 0 || !directory || directory !== activeProjectDirectory
        || agentProjectId !== projectId || !marketplaceService || !mcpMainService) throw codedError('AGENT_PROJECT_CHANGED')
    }
    const reauthorize = async () => {
      authorize()
      const active = await localCore.request('project:get-active')
      if (!active || active.projectId !== projectId || active.canvasId !== canvasId) throw codedError('AGENT_PROJECT_CHANGED')
      authorize()
    }
    await reauthorize()
    beginTaskCreation()
    try {
      const common = { service: marketplaceService, directory, projectId, canvasId, action, input, operationKey,
        authorize, reauthorize, core: (method, payload) => localCore.request(method, payload, 30_000),
        barrier: (request, operation) => mcpMainService.runHostCanvasMutation(request, operation),
        previewBarrier: (request, operation) => mcpMainService.runHostCanvasPreview(request, operation),
        commands: require('../dist/plugin-template-graph.cjs'), format: formatUiText }
      return action.startsWith('workflow_') ? await executeCreatorWorkflow(common) : await executeCreatorCommand(common)
    } finally { finishTaskCreation() }
  })

  ipcMain.handle('desktop:ui-language:get', (event) => {
    assertTrustedSender(event)
    return uiLanguageSettings.get()
  })
  ipcMain.handle('desktop:ui-language:set', async (event, preference) => {
    assertTrustedSender(event)
    return uiLanguageSettings.set(preference)
  })
  registerCanvasMediaIpc(ipcMain, {
    assertTrustedSender,
    assertActive: async (projectId, canvasId) => {
      await assertActiveAssetProject(projectId)
      const active = await localCore.request('project:get-active')
      if (active?.canvasId !== canvasId) throw new Error('当前画布已更改，无法处理媒体。')
    },
    projectDirectory: () => activeProjectDirectory,
    tempDirectory: () => app.getPath('temp'),
    loadCanvas: (projectId, canvasId) => localCore.request('canvas:load', { projectId, canvasId }),
    getTask: (projectId, taskId) => localCore.request('task:get', { projectId, taskId }),
    resolveTask: (projectId, taskId, outputIndex) => localCore.request('task:resolve-output-preview', { projectId, taskId, outputIndex }),
    resolveAsset: (assetId) => localCore.request('asset:resolve', { assetId }),
    importImage: (sourcePath, projectId) => localCore.request('asset:import', { sourcePath, projectId, assetKind: 'image' }, 5 * 60 * 1000),
    renameAsset: (projectId, assetId, name) => localCore.request('asset:rename', { projectId, assetId, name }),
    showDirectoryDialog: () => dialog.showOpenDialog(mainWindow, { title: uiText("选择编组下载位置"), properties: ['openDirectory', 'createDirectory'] }),
  })
  for (const [channel, method] of Object.entries({
    get: 'snapshot', save: 'save', clear: 'clear', test: 'test',
  })) {
    ipcMain.handle(`desktop:model:providers:${channel}`, async (event, ...args) => {
      assertTrustedSender(event)
      let result
      if (method === 'clear') {
        const [providerId, expectedRevision, ...extra] = args
        if (extra.length || typeof providerId !== 'string' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
          throw codedError('INVALID_INPUT')
        }
        result = await providerSettings.clear(providerId, { expectedRevision })
          notifyProviderConfigurationChanged(result, providerId)
      } else {
        const [input, ...extra] = args
        if (extra.length) throw codedError('INVALID_INPUT')
        if (method === 'save' && input?.mcpProposalId !== undefined) {
          if (!mcpMainService) throw codedError('MCP_UNAVAILABLE')
          const authorization = await mcpMainService.authorizeProviderInputSave(input)
          result = await providerSettings.save(authorization.cleanInput, { assertAuthorized: authorization.assertAuthorized })
            notifyProviderConfigurationChanged(result, authorization.cleanInput.providerId)
          const provider = result.providers?.find((entry) => entry.id === authorization.cleanInput.providerId)
          const models = (result.models || []).filter((entry) => entry.providerId === authorization.cleanInput.providerId)
          const recorded = await mcpMainService.recordProviderUiSave({ proposalId: authorization.action.proposalId,
            clientId: authorization.client.clientId, grantId: authorization.client.grantId,
            operationId: authorization.action.payload.operationId,
            providerId: authorization.cleanInput.providerId, publicResult: { provider, models } })
          if (!recorded) throw codedError('MCP_PROVIDER_OPERATION_MISMATCH')
        } else {
          result = await providerSettings[method](input)
            if (method === 'save') notifyProviderConfigurationChanged(result, input?.providerId)
            if (method === 'test' && typeof input?.providerId === 'string') {
              const snapshot = typeof providerSettings.snapshotProvider === 'function'
                ? await providerSettings.snapshotProvider(input.providerId) : await providerSettings.snapshot()
              notifyProviderConfigurationChanged(snapshot, input.providerId)
            }
        }
      }
      if (method === 'save' || method === 'clear') void notifyAgentTaskState(agentProjectId)
      return method === 'test' ? result : comfyui.withComfyUI(result, await readDesktopSettings())
    })
  }
  ipcMain.handle('desktop:node:export-output', async (event, input) => {
    assertTrustedSender(event)
    return exportNodeOutput(input, {
      assertActive: async (projectId, canvasId) => {
        await assertActiveAssetProject(projectId)
        const active = await localCore.request('project:get-active')
        if (active?.canvasId !== canvasId) throw new Error('当前画布已更改，无法下载结果。')
      },
      projectDirectory: () => activeProjectDirectory,
      loadCanvas: (projectId, canvasId) => localCore.request('canvas:load', { projectId, canvasId }),
      getTask: (projectId, taskId) => localCore.request('task:get', { projectId, taskId }),
      listTasks: (projectId) => localCore.request('task:list', { projectId, limit: 100 }),
      readTextTask: (projectId, taskId) => localCore.request('task:read-output', { projectId, taskId }),
      resolveTask: (projectId, taskId, outputIndex) => localCore.request('task:resolve-output-preview', { projectId, taskId, outputIndex }),
      resolveAsset: (assetId) => localCore.request('asset:resolve', { assetId }),
      showSaveDialog: (options) => dialog.showSaveDialog(mainWindow, { ...options,
        title: uiText(options.title),
        filters: options.filters?.map((filter) => ({ ...filter, name: uiText(filter.name) })),
      }),
    })
  })
  ipcMain.handle('desktop:project:get-active', (event) => {
    assertTrustedSender(event)
    return localCore.request('project:get-active')
  })
  ipcMain.handle('desktop:project:list-recent', async (event) => {
    assertTrustedSender(event)
    const entries = await recentProjectCatalog.listRecentProjectEntries()
    return Promise.all(entries.map(async (selected) => {
      const project = selected.project
      try {
        const cover = await localCore.request('project:resolve-cover', {
          directory: selected.directory, projectId: project.projectId, canvasId: project.canvasId,
        })
        return cover ? { ...project, thumbnailUrl: `vibe://app/projects/${project.projectId}/cover?v=${cover.sha256}` } : project
      } catch {
        return project
      }
    }))
  })
  ipcMain.handle('desktop:project:open-recent', async (event, projectId) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    const selected = await recentProjectCatalog.resolve(projectId)
    const opened = await openProjectForNavigation(selected.directory, {
      expectedProjectId: selected.project.projectId,
      expectedCanvasId: selected.project.canvasId,
    })
    if (opened.project.projectId !== selected.project.projectId
      || opened.project.canvasId !== selected.project.canvasId) {
      throw new Error('最近项目身份已变化，请从项目目录重新打开。')
    }
    await writeRecentProjectDirectory(opened.directory)
    void scheduleTaskPump(opened.project.projectId)
    return opened.project
  })
  ipcMain.handle('desktop:project:create', async (event, name) => {
    assertTrustedSender(event)
    const result = await dialog.showOpenDialog(mainWindow, {
      title: uiText("选择新项目的保存位置"),
      properties: ['openDirectory', 'createDirectory'],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    const created = await runProjectTransition(() => localCore.request('project:create', {
      parentDirectory: result.filePaths[0],
      name,
    }))
    await writeRecentProjectDirectory(created.directory)
    return created.project
  })
  ipcMain.handle('desktop:project:rename', async (event, projectId, name) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (typeof projectId !== 'string' || !projectId || projectId.length > 200
      || typeof name !== 'string' || !name.trim() || name.length > 60) {
      throw new Error('项目重命名请求无效。')
    }
    projectTransitionCount += 1
    try {
      const selected = await recentProjectCatalog.resolve(projectId)
      const renamed = await localCore.request('project:rename', {
        directory: selected.directory,
        projectId,
        name,
      })
      await writeRecentProjectDirectory(renamed.directory)
      return renamed.project
    } finally {
      projectTransitionCount -= 1
    }
  })
  ipcMain.handle('desktop:project:delete', async (event, projectId) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (typeof projectId !== 'string' || !projectId || projectId.length > 200) throw new Error('项目标识无效。')
    projectTransitionCount += 1
    try {
      const selected = await recentProjectCatalog.resolve(projectId)
      const activeProject = await localCore.request('project:get-active')
      if (activeProject?.projectId === projectId) throw new Error('当前打开的项目不能删除，请先切换到其他项目。')
      const directory = await fs.realpath(selected.directory)
      if (directory === path.parse(directory).root) throw new Error('系统根目录不能作为项目移除。')
      await shell.trashItem(directory)
      await recentProjectCatalog.forget(projectId)
      return true
    } finally {
      projectTransitionCount -= 1
    }
  })
  ipcMain.handle('desktop:project:open', async (event) => {
    assertTrustedSender(event)
    const result = await dialog.showOpenDialog(mainWindow, {
      title: uiText("打开 Pi-Paper 本地项目"),
      properties: ['openDirectory'],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    const opened = await openProjectForNavigation(result.filePaths[0])
    await writeRecentProjectDirectory(opened.directory)
    void scheduleTaskPump(opened.project.projectId)
    return opened.project
  })
  ipcMain.handle('desktop:project:backup', async (event, projectId) => {
    assertTrustedSender(event)
    const result = await dialog.showOpenDialog(mainWindow, {
      title: uiText("选择项目备份保存位置"),
      properties: ['openDirectory', 'createDirectory'],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    const backup = await runProjectTransition(() => localCore.request('project:backup', {
      parentDirectory: result.filePaths[0],
      projectId,
    }))
    await dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: uiText("项目备份完成"),
      message: uiText("本地项目备份已创建，包含支持的 Agent 会话与记忆文件。"),
      detail: backup.directory,
    })
    return { name: backup.name }
  })
  ipcMain.handle('desktop:project:restore-backup', async (event) => {
    assertTrustedSender(event)
    const sourceResult = await dialog.showOpenDialog(mainWindow, {
      title: uiText("选择要恢复的 Pi-Paper 项目备份"),
      properties: ['openDirectory'],
    })
    if (sourceResult.canceled || sourceResult.filePaths.length === 0) return null
    const destinationResult = await dialog.showOpenDialog(mainWindow, {
      title: uiText("选择恢复副本的保存位置"),
      properties: ['openDirectory', 'createDirectory'],
    })
    if (destinationResult.canceled || destinationResult.filePaths.length === 0) return null

    const restored = await runProjectTransition(() => localCore.request('project:restore-backup', {
      sourceDirectory: sourceResult.filePaths[0],
      parentDirectory: destinationResult.filePaths[0],
    }, 30 * 60 * 1000))
    await writeRecentProjectDirectory(restored.directory)
    void scheduleTaskPump(restored.project.projectId)
    await dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: uiText("备份恢复完成"),
      message: uiText("已创建并打开恢复副本。"),
      detail: `${restored.project.name}\n${restored.directory}`,
    })
    return restored.project
  })
  ipcMain.handle('desktop:asset:import-image', async (event, projectId) => {
    assertTrustedSender(event)
    await assertActiveAssetProject(projectId)
    const result = await dialog.showOpenDialog(mainWindow, {
      title: uiText("导入本地图片素材"),
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    await assertActiveAssetProject(projectId)
    return localCore.request('asset:import', { sourcePath: result.filePaths[0], projectId, assetKind: 'image' }, 5 * 60 * 1000)
  })
  ipcMain.handle('desktop:asset:import-local', async (event, projectId) => {
    assertTrustedSender(event)
    await assertActiveAssetProject(projectId)
    const result = await dialog.showOpenDialog(mainWindow, {
      title: uiText("导入本地素材"),
      properties: ['openFile'],
      filters: [{ name: '图片、视频、音频和文本', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'mp4', 'mov', 'webm', 'wav', 'mp3', 'ogg', 'm4a', 'txt', 'md'] }],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    await assertActiveAssetProject(projectId)
    return localCore.request('asset:import', { sourcePath: result.filePaths[0], projectId, assetKind: 'local' }, 5 * 60 * 1000)
  })
  ipcMain.handle('desktop:asset:import-local-assets', async (event, projectId) => {
    assertTrustedSender(event)
    await assertActiveAssetProject(projectId)
    const result = await dialog.showOpenDialog(mainWindow, {
      title: uiText("批量导入本地素材"),
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片、视频、音频和文本', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'mp4', 'mov', 'webm', 'wav', 'mp3', 'ogg', 'm4a', 'txt', 'md'] }],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    await assertActiveAssetProject(projectId)

    const assets = []
    const errors = []
    for (const sourcePath of result.filePaths) {
      try {
        const asset = await localCore.request('asset:import', {
          sourcePath,
          projectId,
          assetKind: 'local',
        }, 5 * 60 * 1000)
        assets.push(asset)
      } catch (error) {
        errors.push({ name: localAssetImportName(sourcePath), message: safeLocalAssetImportError(error) })
      }
    }
    return { assets, errors }
  })
  ipcMain.handle('desktop:asset:list', async (event, projectId) => {
    assertTrustedSender(event)
    await assertActiveAssetProject(projectId)
    return localCore.request('asset:list', { projectId })
  })
  ipcMain.handle('desktop:asset:save-task-output', async (event, projectId, taskId) => {
    assertTrustedSender(event)
    assertAssetProjectId(projectId)
    if (typeof taskId !== 'string'
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(taskId)) {
      throw new Error('任务标识无效。')
    }
    await assertActiveAssetProject(projectId)
    return localCore.request('asset:save-task-output', { projectId, taskId }, 5 * 60 * 1000)
  })
  ipcMain.handle('desktop:asset:save-director-capture', async (event, input) => {
    assertTrustedSender(event)
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.projectId !== 'string' || input.projectId.length === 0 || input.projectId.length > 200
      || typeof input.canvasId !== 'string' || input.canvasId.length === 0 || input.canvasId.length > 256
      || typeof input.nodeId !== 'string' || input.nodeId.length === 0 || input.nodeId.length > 256) {
      throw new Error('导演台拍照请求无效。')
    }
    const bytes = normalizeDirectorCaptureBytes(input.pngBytes)
    await assertActiveAssetProject(input.projectId)
    const project = await localCore.request('project:get-active')
    if (!project || project.projectId !== input.projectId || project.canvasId !== input.canvasId) {
      throw new Error('当前项目或画布已更改，无法保存导演台照片。')
    }
    const canvas = await localCore.request('canvas:load', {
      projectId: input.projectId,
      canvasId: input.canvasId,
    })
    const target = canvas?.nodes?.find((node) => node?.id === input.nodeId)
    if (!target || target.type !== 'director') throw new Error('导演台节点已不存在，无法保存照片。')

    const tempPath = path.join(app.getPath('temp'), `vibepaper-director-capture-${randomUUID()}.png`)
    let handle
    try {
      handle = await fs.open(tempPath, 'wx', 0o600)
      await handle.writeFile(bytes)
      await handle.sync()
      await handle.close()
      handle = null
      await assertActiveAssetProject(input.projectId)
      const asset = await localCore.request('asset:import', {
        sourcePath: tempPath,
        projectId: input.projectId,
        assetKind: 'image',
      }, 5 * 60 * 1000)
      assertAssetId(asset?.assetId)
      return { assetId: asset.assetId, url: `vibe://app/assets/${asset.assetId}` }
    } finally {
      if (handle) await handle.close().catch(() => undefined)
      await fs.rm(tempPath, { force: true }).catch(() => undefined)
    }
  })
  ipcMain.handle('desktop:asset:rename', async (event, projectId, assetId, name) => {
    assertTrustedSender(event)
    assertAssetId(assetId)
    if (typeof name !== 'string' || name.length === 0 || name.length > 255 || !name.trim()) {
      throw new Error('素材名称需为 1-255 个字符。')
    }
    await assertActiveAssetProject(projectId)
    return localCore.request('asset:rename', { projectId, assetId, name })
  })
  ipcMain.handle('desktop:asset:replace-image', async (event, projectId, assetId) => {
    assertTrustedSender(event)
    assertAssetId(assetId)
    await assertActiveAssetProject(projectId)
    const result = await dialog.showOpenDialog(mainWindow, {
      title: uiText("替换本地图片素材"),
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    await assertActiveAssetProject(projectId)
    return localCore.request('asset:replace', {
      projectId,
      assetId,
      sourcePath: result.filePaths[0],
    }, 5 * 60 * 1000)
  })
  ipcMain.handle('desktop:asset:replace-audio', async (event, projectId, assetId) => {
    assertTrustedSender(event)
    assertAssetId(assetId)
    await assertActiveAssetProject(projectId)
    const result = await dialog.showOpenDialog(mainWindow, {
      title: uiText("替换本地音频素材"),
      properties: ['openFile'],
      filters: [{ name: 'WAV、MP3、OGG 和 M4A 音频', extensions: ['wav', 'mp3', 'ogg', 'm4a'] }],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    await assertActiveAssetProject(projectId)
    return localCore.request('asset:replace-audio', {
      projectId,
      assetId,
      sourcePath: result.filePaths[0],
    }, 5 * 60 * 1000)
  })
  ipcMain.handle('desktop:asset:replace', async (event, projectId, assetId) => {
    assertTrustedSender(event)
    assertAssetId(assetId)
    await assertActiveAssetProject(projectId)
    const result = await dialog.showOpenDialog(mainWindow, {
      title: uiText("替换本地素材"),
      properties: ['openFile'],
      filters: [{ name: '图片、视频、音频和文本', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'mp4', 'mov', 'webm', 'wav', 'mp3', 'ogg', 'm4a', 'txt', 'md'] }],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    await assertActiveAssetProject(projectId)
    return localCore.request('asset:replace-file', {
      projectId,
      assetId,
      sourcePath: result.filePaths[0],
    }, 5 * 60 * 1000)
  })
  ipcMain.handle('desktop:asset:delete', async (event, projectId, assetId) => {
    assertTrustedSender(event)
    assertAssetId(assetId)
    await assertActiveAssetProject(projectId)
    return localCore.request('asset:delete', { projectId, assetId })
  })
  ipcMain.handle('desktop:canvas:load', (event, projectId, canvasId) => {
    assertTrustedSender(event)
    return localCore.request('canvas:load', { projectId, canvasId })
  })
  ipcMain.handle('desktop:canvas:drama-assets:list', (event, projectId, canvasId, filters = {}) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (typeof projectId !== 'string' || projectId.length === 0 || projectId.length > 200
      || typeof canvasId !== 'string' || canvasId.length === 0 || canvasId.length > 200
      || !filters || typeof filters !== 'object' || Array.isArray(filters)
      || Object.entries(filters).some(([key, value]) => !['assetType', 'episodeId', 'sceneId', 'shotId'].includes(key)
        || (value !== undefined && value !== null && typeof value !== 'string'))) {
      throw new Error('短剧资产查询请求无效。')
    }
    return localCore.request('canvas:drama-assets:list', { projectId, canvasId, filters })
  })
  ipcMain.handle('desktop:canvas:drama-assets:upsert', (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.projectId !== 'string' || input.projectId.length === 0 || input.projectId.length > 200
      || typeof input.canvasId !== 'string' || input.canvasId.length === 0 || input.canvasId.length > 200
      || !Number.isSafeInteger(input.canvasVersion) || input.canvasVersion < 0 || input.canvasVersion > 2_147_483_647
      || typeof input.idempotencyKey !== 'string' || input.idempotencyKey.trim().length < 1 || input.idempotencyKey.length > 128) {
      throw new Error('短剧资产写入请求无效。')
    }
    // Keep body validation in ProjectStore. It checks the idempotency ledger
    // first, matching the original service's replay semantics for any body.
    return localCore.request('canvas:drama-assets:upsert', input)
  })
  const dramaStateMethods = Object.freeze({
    createSeries: 'drama:series:create',
    createCharacter: 'drama:characters:create',
    addReferencePack: 'drama:reference-packs:add',
    createShot: 'drama:shots:create',
    prepareKeyframeNode: 'drama:keyframes:prepare',
    recordKeyframe: 'drama:keyframes:record',
    prepareVideoNode: 'drama:videos:prepare',
    recordLineage: 'drama:lineages:record',
    staleLineagesForCharacter: 'drama:lineages:stale-for-character',
  })
  ipcMain.handle('desktop:drama:state', async (event, operation, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (typeof operation !== 'string' || !Object.hasOwn(dramaStateMethods, operation)) {
      throw new Error('短剧状态操作无效。')
    }
    assertGroupStackRequest(input, '短剧状态', { stringFields: ['idempotencyKey'] })
    await assertActiveAssetProject(input.projectId)
    return localCore.request(dramaStateMethods[operation], input)
  })
  ipcMain.handle('desktop:drama:render-batches:list', async (event, projectId, canvasId) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (typeof projectId !== 'string' || projectId.length === 0 || projectId.length > 200
      || typeof canvasId !== 'string' || canvasId.length === 0 || canvasId.length > 200) {
      throw new Error('渲染批次查询请求无效。')
    }
    await assertActiveAssetProject(projectId)
    return localCore.request('drama:render-batches:list', { projectId, canvasId })
  })
  ipcMain.handle('desktop:drama:render-batches:get', async (event, projectId, canvasId, batchId) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (typeof projectId !== 'string' || projectId.length === 0 || projectId.length > 200
      || typeof canvasId !== 'string' || canvasId.length === 0 || canvasId.length > 200
      || typeof batchId !== 'string' || batchId.length === 0 || batchId.length > 200) {
      throw new Error('渲染批次查询请求无效。')
    }
    await assertActiveAssetProject(projectId)
    return localCore.request('drama:render-batches:get', { projectId, canvasId, batchId })
  })
  ipcMain.handle('desktop:drama:render-batches:candidates:list', async (event, projectId, canvasId) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (typeof projectId !== 'string' || projectId.length === 0 || projectId.length > 200
      || typeof canvasId !== 'string' || canvasId.length === 0 || canvasId.length > 200) {
      throw new Error('渲染候选查询请求无效。')
    }
    await assertActiveAssetProject(projectId)
    return localCore.request('drama:render-batches:candidates:list', { projectId, canvasId })
  })
  ipcMain.handle('desktop:drama:render-batches:create', async (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    dramaRenderBatchScope(input, '渲染批次创建')
    if (typeof input.seriesId !== 'string' || input.seriesId.length === 0 || input.seriesId.length > 200
      || !Number.isSafeInteger(input.episodeNo) || input.episodeNo < 1
      || !Number.isSafeInteger(input.canvasVersion) || input.canvasVersion < 0
      || typeof input.idempotencyKey !== 'string' || input.idempotencyKey.trim().length < 1
      || input.idempotencyKey.length > 128 || !Array.isArray(input.jobs) || input.jobs.length < 1 || input.jobs.length > 90) {
      throw codedError('INVALID_INPUT', '渲染批次创建请求无效。')
    }
    await assertActiveAssetProject(input.projectId)
    return localCore.request('drama:render-batches:create', input)
  })
  ipcMain.handle('desktop:drama:render-batches:confirmation:prepare', async (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    dramaRenderBatchScope(input, '渲染批次确认')
    if (typeof input.batchId !== 'string' || input.batchId.length === 0 || input.batchId.length > 200
      || (input.operation !== undefined && !['submit', 'rerun'].includes(input.operation))
      || (input.jobId !== undefined && (typeof input.jobId !== 'string' || input.jobId.length === 0 || input.jobId.length > 200))) {
      throw codedError('INVALID_INPUT', '渲染批次确认请求无效。')
    }
    await assertActiveAssetProject(input.projectId)
    return localCore.request('drama:render-batches:confirmation:prepare', input)
  })
  ipcMain.handle('desktop:drama:render-batches:confirmation:reject', async (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    dramaRenderBatchScope(input, '渲染确认拒绝')
    if (typeof input.batchId !== 'string' || input.batchId.length === 0 || input.batchId.length > 200
      || typeof input.actionId !== 'string' || input.actionId.length === 0 || input.actionId.length > 200
      || typeof input.token !== 'string' || input.token.length === 0 || input.token.length > 4096) {
      throw codedError('INVALID_INPUT', '渲染确认拒绝请求无效。')
    }
    await assertActiveAssetProject(input.projectId)
    return localCore.request('drama:render-batches:confirmation:reject', input)
  })
  ipcMain.handle('desktop:drama:render-batches:rerun', async (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    dramaRenderBatchScope(input, '局部重跑')
    if (typeof input.batchId !== 'string' || input.batchId.length === 0 || input.batchId.length > 200
      || typeof input.jobId !== 'string' || input.jobId.length === 0 || input.jobId.length > 200) {
      throw codedError('INVALID_INPUT', '局部重跑请求无效。')
    }
    await assertActiveAssetProject(input.projectId)
    return localCore.request('drama:render-batches:rerun', input)
  })
  ipcMain.handle('desktop:drama:render-batches:submit', async (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    dramaRenderBatchScope(input, '渲染批次提交')
    if (typeof input.batchId !== 'string' || input.batchId.length === 0 || input.batchId.length > 200
      || typeof input.actionId !== 'string' || input.actionId.length === 0 || input.actionId.length > 200
      || typeof input.token !== 'string' || input.token.length === 0 || input.token.length > 4096
      || !Number.isSafeInteger(input.canvasVersion) || input.canvasVersion < 0) {
      throw codedError('INVALID_INPUT', '渲染批次提交请求无效。')
    }
    beginTaskCreation()
    try {
      await assertActiveAssetProject(input.projectId)
      const consumed = await localCore.request('drama:render-batches:confirmation:consume', input)
      if (!consumed || !Array.isArray(consumed.jobs) || consumed.jobs.length === 0
        || !Number.isSafeInteger(consumed.confirmation?.canvasVersion)) {
        throw codedError('CONFIRMATION_INVALID', '本地渲染确认没有可提交的任务。')
      }
      let createdTask = false
      let markerError = null
      for (const job of consumed.jobs) {
        try {
          const taskInput = createDramaBatchTaskInput({
            projectId: input.projectId,
            canvasId: input.canvasId,
            batchId: input.batchId,
            canvasVersion: consumed.confirmation.canvasVersion,
            job,
          })
          if (job.taskIdempotencyKey !== undefined && job.taskIdempotencyKey !== taskInput.idempotencyKey) {
            throw codedError('TASK_ASSOCIATION_MISMATCH', '已确认的任务幂等键与批次不匹配。')
          }
          const task = await createGenerationTaskInStore(taskInput)
          if (!task?.taskId) throw codedError('TASK_CREATE_FAILED', '本地视频任务没有创建成功。')
          createdTask = true
          await localCore.request('drama:render-batches:mark-task', {
            projectId: input.projectId,
            canvasId: input.canvasId,
            batchId: input.batchId,
            jobId: job.id,
            taskId: task.taskId,
          })
        } catch (error) {
          const errorCode = dramaBatchFailureCode(error)
          try {
            await localCore.request('drama:render-batches:mark-job-failure', {
              projectId: input.projectId,
              canvasId: input.canvasId,
              batchId: input.batchId,
              jobId: job.id,
              errorCode,
            })
          } catch (markError) {
            markerError ??= markError
          }
        }
      }
      if (createdTask) void scheduleTaskPump(input.projectId)
      if (markerError) throw codedError('BATCH_STATUS_WRITE_FAILED', '部分镜头任务已提交，但批次状态写入失败；刷新批次可从本地任务账本恢复状态。')
      return localCore.request('drama:render-batches:get', {
        projectId: input.projectId,
        canvasId: input.canvasId,
        batchId: input.batchId,
      })
    } finally {
      finishTaskCreation()
    }
  })
  ipcMain.handle('desktop:render-reviews:list', async (event, projectId, canvasId, targetNodeId) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (typeof projectId !== 'string' || projectId.length === 0 || projectId.length > 200
      || typeof canvasId !== 'string' || canvasId.length === 0 || canvasId.length > 200
      || (targetNodeId != null && (typeof targetNodeId !== 'string' || targetNodeId.length > 200))) {
      throw new Error('审校查询请求无效。')
    }
    await assertActiveAssetProject(projectId)
    return localCore.request('render-reviews:list', { projectId, canvasId, targetNodeId })
  })
  ipcMain.handle('desktop:render-reviews:create', async (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.projectId !== 'string' || input.projectId.length === 0 || input.projectId.length > 200
      || typeof input.canvasId !== 'string' || input.canvasId.length === 0 || input.canvasId.length > 200) {
      throw new Error('审校写入请求无效。')
    }
    await assertActiveAssetProject(input.projectId)
    return localCore.request('render-reviews:create', input)
  })
  ipcMain.handle('desktop:canvas:export', (event, projectId, canvasId) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (typeof projectId !== 'string' || projectId.length === 0 || projectId.length > 200
      || typeof canvasId !== 'string' || canvasId.length === 0 || canvasId.length > 200) {
      throw new Error('画布导出请求无效。')
    }
    return localCore.request('canvas:export', { projectId, canvasId })
  })
  ipcMain.handle('desktop:canvas:import', async (event, document) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    let serialized
    try {
      serialized = JSON.stringify(document)
    } catch {
      throw new Error('画布 JSON 格式错误。')
    }
    if (!document || typeof document !== 'object' || Array.isArray(document)
      || typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > 32 * 1024 * 1024) {
      throw new Error('画布导入请求无效或超过本地画布数据上限。')
    }
    const result = await dialog.showOpenDialog(mainWindow, {
      title: uiText("选择导入画布的新项目保存位置"),
      properties: ['openDirectory', 'createDirectory'],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    const created = await runProjectTransition(() => localCore.request('canvas:import', {
      parentDirectory: result.filePaths[0],
      document,
    }, 5 * 60 * 1000))
    await writeRecentProjectDirectory(created.directory)
    void scheduleTaskPump(created.project.projectId)
    return { project: created.project, warnings: created.warnings }
  })
  ipcMain.handle('desktop:canvas:create-node', (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.projectId !== 'string' || input.projectId.length === 0 || input.projectId.length > 200
      || typeof input.canvasId !== 'string' || input.canvasId.length === 0 || input.canvasId.length > 200
      || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 || input.expectedVersion > 2_147_483_647
      || typeof input.idempotencyKey !== 'string' || !input.idempotencyKey.trim() || input.idempotencyKey.length > 128
      || !['text', 'image', 'video', 'audio', 'compose', 'director'].includes(input.type)
      || typeof input.x !== 'number' || !Number.isFinite(input.x)
      || typeof input.y !== 'number' || !Number.isFinite(input.y)
      || (input.width !== undefined && (typeof input.width !== 'number' || !Number.isFinite(input.width)))
      || (input.height !== undefined && (typeof input.height !== 'number' || !Number.isFinite(input.height)))
      || (input.params !== undefined && (!input.params || typeof input.params !== 'object' || Array.isArray(input.params)))
      || (input.prompt !== undefined && (typeof input.prompt !== 'string' || input.prompt.length > 20_000))
      || (input.modelRef !== undefined && input.modelRef !== null && typeof input.modelRef !== 'string')
      || (input.creativeType !== undefined && input.creativeType !== null && typeof input.creativeType !== 'string')) {
      throw new Error('节点创建请求无效。')
    }
    const params = input.params ?? (typeof input.prompt === 'string' ? { prompt: input.prompt } : {})
    let paramsJson
    try {
      paramsJson = JSON.stringify(params)
    } catch {
      throw new Error('节点参数必须是有效的 JSON 对象。')
    }
    if (typeof paramsJson !== 'string' || Buffer.byteLength(paramsJson, 'utf8') > 32 * 1024 * 1024) {
      throw new Error('节点参数超过本地画布数据上限。')
    }
    return localCore.request('canvas:create-node', {
      projectId: input.projectId,
      canvasId: input.canvasId,
      expectedVersion: input.expectedVersion,
      idempotencyKey: input.idempotencyKey,
      type: input.type,
      x: input.x,
      y: input.y,
      ...(input.width === undefined ? {} : { width: input.width }),
      ...(input.height === undefined ? {} : { height: input.height }),
      params,
      ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
      ...(input.modelRef === undefined ? {} : { modelRef: input.modelRef }),
      ...(input.creativeType === undefined ? {} : { creativeType: input.creativeType }),
    })
  })
  ipcMain.handle('desktop:canvas:update-node', (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.projectId !== 'string' || input.projectId.length === 0 || input.projectId.length > 200
      || typeof input.canvasId !== 'string' || input.canvasId.length === 0 || input.canvasId.length > 200
      || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 || input.expectedVersion > 2_147_483_647
      || typeof input.idempotencyKey !== 'string' || !input.idempotencyKey.trim() || input.idempotencyKey.length > 128
      || typeof input.nodeId !== 'string' || input.nodeId.length === 0 || input.nodeId.length > 256
      || (input.prompt !== undefined && (typeof input.prompt !== 'string' || input.prompt.length > 20_000))
      || (input.params !== undefined && (!input.params || typeof input.params !== 'object' || Array.isArray(input.params)))
      || (input.prompt === undefined && input.params === undefined)) {
      throw new Error('节点更新请求无效。')
    }
    let paramsJson
    if (input.params !== undefined) {
      try {
        paramsJson = JSON.stringify(input.params)
      } catch {
        throw new Error('节点参数必须是有效的 JSON 对象。')
      }
      if (typeof paramsJson !== 'string' || Buffer.byteLength(paramsJson, 'utf8') > 32 * 1024 * 1024) {
        throw new Error('节点参数超过本地画布数据上限。')
      }
    }
    return localCore.request('canvas:update-node', {
      projectId: input.projectId,
      canvasId: input.canvasId,
      expectedVersion: input.expectedVersion,
      idempotencyKey: input.idempotencyKey,
      nodeId: input.nodeId,
      ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
      ...(input.params === undefined ? {} : { params: input.params }),
    })
  })
  ipcMain.handle('desktop:canvas:delete-node', (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.projectId !== 'string' || input.projectId.length === 0 || input.projectId.length > 200
      || typeof input.canvasId !== 'string' || input.canvasId.length === 0 || input.canvasId.length > 200
      || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 || input.expectedVersion > 2_147_483_647
      || typeof input.idempotencyKey !== 'string' || !input.idempotencyKey.trim() || input.idempotencyKey.length > 128
      || typeof input.nodeId !== 'string' || input.nodeId.length === 0 || input.nodeId.length > 256) {
      throw new Error('节点删除请求无效。')
    }
    return localCore.request('canvas:delete-node', {
      projectId: input.projectId,
      canvasId: input.canvasId,
      expectedVersion: input.expectedVersion,
      idempotencyKey: input.idempotencyKey,
      nodeId: input.nodeId,
    })
  })
  ipcMain.handle('desktop:canvas:save', (event, input) => {
    assertTrustedSender(event)
    return localCore.request('canvas:save', input)
  })
  ipcMain.handle('desktop:canvas:connect', (event, input) => {
    assertTrustedSender(event)
    return localCore.request('canvas:connect', input)
  })
  ipcMain.handle('desktop:canvas:delete-edge', (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.projectId !== 'string' || input.projectId.length === 0 || input.projectId.length > 200
      || typeof input.canvasId !== 'string' || input.canvasId.length === 0 || input.canvasId.length > 200
      || typeof input.edgeId !== 'string' || input.edgeId.length === 0 || input.edgeId.length > 256) {
      throw new Error('连线删除请求无效。')
    }
    return localCore.request('canvas:delete-edge', {
      projectId: input.projectId,
      canvasId: input.canvasId,
      edgeId: input.edgeId,
    })
  })
  ipcMain.handle('desktop:canvas:group:add', (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    assertGroupStackRequest(input, '编组', { nodeIdsRequired: true, stringFields: ['color'] })
    return localCore.request('canvas:group:add', input)
  })
  ipcMain.handle('desktop:canvas:group:update', (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    assertGroupStackRequest(input, '编组', {
      idField: 'groupId',
      stringFields: ['name', 'color', 'layout'],
    })
    return localCore.request('canvas:group:update', input)
  })
  ipcMain.handle('desktop:canvas:group:delete', (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    assertGroupStackRequest(input, '编组', { idField: 'groupId' })
    return localCore.request('canvas:group:delete', input)
  })
  ipcMain.handle('desktop:canvas:stack:add', (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    assertGroupStackRequest(input, '堆叠', { nodeIdsRequired: true })
    return localCore.request('canvas:stack:add', input)
  })
  ipcMain.handle('desktop:canvas:stack:update', (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    assertGroupStackRequest(input, '堆叠', { idField: 'stackId', booleanFields: ['collapsed'] })
    return localCore.request('canvas:stack:update', input)
  })
  ipcMain.handle('desktop:canvas:stack:extract', (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    assertGroupStackRequest(input, '堆叠', { idField: 'stackId' })
    if (!isCanvasDomainId(input.nodeId)) throw new Error('节点标识无效。')
    return localCore.request('canvas:stack:extract', input)
  })
  ipcMain.handle('desktop:canvas:stack:delete', (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    assertGroupStackRequest(input, '堆叠', { idField: 'stackId' })
    return localCore.request('canvas:stack:delete', input)
  })
  ipcMain.handle('desktop:task:list', (event, projectId, limit) => {
    assertTrustedSender(event)
    return localCore.request('task:list', { projectId, limit })
  })
  ipcMain.handle('desktop:task:search', async (event, projectId, query) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (typeof projectId !== 'string' || projectId.length === 0 || projectId.length > 200
      || !query || typeof query !== 'object' || Array.isArray(query)) {
      throw new Error('任务搜索请求无效。')
    }
    const allowedFields = new Set(['page', 'pageSize', 'keyword', 'model', 'modality', 'status', 'fromTime', 'toTime'])
    if (Object.keys(query).some((key) => !allowedFields.has(key))) throw new Error('任务搜索条件无效。')
    const page = query.page ?? 1
    const pageSize = query.pageSize ?? 20
    if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000
      || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new Error('任务搜索分页参数无效。')
    }
    for (const key of ['keyword', 'model']) {
      const value = query[key]
      if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > 200)) {
        throw new Error('任务搜索条件无效。')
      }
    }
    if (query.modality !== undefined && query.modality !== null && query.modality !== ''
      && !['text', 'image', 'audio', 'video', 'compose'].includes(query.modality)) {
      throw new Error('任务模态筛选无效。')
    }
    if (query.status !== undefined && query.status !== null && query.status !== ''
      && !['queued', 'running', 'succeeded', 'failed', 'cancelled', 'interrupted'].includes(query.status)) {
      throw new Error('任务状态筛选无效。')
    }
    for (const key of ['fromTime', 'toTime']) {
      const value = query[key]
      if (value !== undefined && value !== null
        && (!Number.isSafeInteger(value) || Math.abs(value) > 8_640_000_000_000_000)) {
        throw new Error('任务日期筛选无效。')
      }
    }
    if (query.fromTime != null && query.toTime != null && query.fromTime > query.toTime) {
      throw new Error('任务日期范围无效。')
    }

    const result = await localCore.request('task:search', { projectId, query })
    const outputSummaries = (task) => task.outputs.map((output) => ({
      index: output.index,
      url: `vibe://app/tasks/${task.taskId}/output${output.index === 0 ? '' : `?index=${output.index}`}`,
      outputMeta: output.outputMeta,
    }))
    return {
      items: result.items.map((task) => ({
        taskId: task.taskId,
        nodeId: task.nodeId,
        modality: task.modality,
        providerType: task.providerType,
        status: task.status,
        attemptCount: task.attemptCount,
        errorCode: task.errorCode,
        errorMessage: task.errorMessage,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        startedAt: task.startedAt,
        completedAt: task.completedAt,
        outputs: outputSummaries(task),
        ...(task.outputMeta ? { outputMeta: task.outputMeta } : {}),
      })),
      total: result.total,
      page: result.page,
      pageSize: result.pageSize,
    }
  })
  ipcMain.handle('desktop:task:get', async (event, projectId, taskId) => {
    assertTrustedSender(event)
    if (typeof projectId !== 'string' || projectId.length === 0 || projectId.length > 200
      || typeof taskId !== 'string' || taskId.length === 0 || taskId.length > 200) {
      throw new Error('任务查询请求无效。')
    }
    const task = await localCore.request('task:get', { projectId, taskId })
    if (!task) return null
    // Expose only the task summary used by the renderer; keep input hashes,
    // output paths, and internal provider/model identifiers in the main process.
    return {
      taskId: task.taskId,
      nodeId: task.nodeId,
      modality: task.modality,
      providerType: task.providerType,
      status: task.status,
      attemptCount: task.attemptCount,
      errorCode: task.errorCode,
      errorMessage: task.errorMessage,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
      outputs: task.outputs.map((output) => ({
        index: output.index,
        url: `vibe://app/tasks/${task.taskId}/output${output.index === 0 ? '' : `?index=${output.index}`}`,
        outputMeta: output.outputMeta,
      })),
      ...(task.outputMeta ? { outputMeta: task.outputMeta } : {}),
    }
  })
  ipcMain.handle('desktop:task:get-input', async (event, projectId, taskId) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (typeof projectId !== 'string' || projectId.length === 0 || projectId.length > 200
      || typeof taskId !== 'string' || taskId.length === 0 || taskId.length > 200) {
      throw new Error('任务输入查询请求无效。')
    }
    const result = await localCore.request('task:get-input', { projectId, taskId })
    if (!result) return null
    const task = result.task
    return {
      task: {
        taskId: task.taskId,
        canvasId: task.canvasId,
        canvasVersion: task.canvasVersion,
        nodeId: task.nodeId,
        modality: task.modality,
        providerType: task.providerType,
        providerId: task.providerId,
        modelId: task.modelId,
        status: task.status,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        startedAt: task.startedAt,
        completedAt: task.completedAt,
      },
      parameters: result.parameters,
    }
  })
  ipcMain.handle('desktop:task:cancel', async (event, projectId, taskId) => {
    assertTrustedSender(event)
    const task = await localCore.request('task:cancel', { projectId, taskId })
    if (task?.status === 'cancelled' && activeGenerationExecution?.projectId === projectId
      && activeGenerationExecution.taskId === taskId) {
      await stopGenerationWorker()
      await localCore.request('task:cleanup-cancelled-output', { projectId, taskId })
    }
    void notifyAgentTaskState(projectId)
    return task
  })
  ipcMain.handle('desktop:task:retry', async (event, projectId, taskId) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (typeof projectId !== 'string' || !projectId || projectId.length > 200
      || typeof taskId !== 'string' || !taskId || taskId.length > 200) {
      throw new Error('任务重试请求无效。')
    }
    beginTaskCreation()
    try {
      const task = await localCore.request('task:retry', { projectId, taskId })
      if (task?.status === 'queued') void scheduleTaskPump(projectId)
      return task
    } finally {
      finishTaskCreation()
    }
  })
  ipcMain.handle('desktop:task:create-generation', async (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    beginTaskCreation()
    try {
      const task = await createGenerationTaskInStore(input)
      void scheduleTaskPump(input.projectId)
      return task
    } finally {
      finishTaskCreation()
    }
  })
  ipcMain.handle('desktop:task:compose', async (event, input) => {
    assertTrustedSender(event)
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['projectId', 'canvasId', 'canvasVersion', 'nodeId', 'idempotencyKey', 'inputNodeIds'].includes(key))
      || typeof input.projectId !== 'string' || !input.projectId
      || typeof input.canvasId !== 'string' || !input.canvasId
      || !Number.isSafeInteger(input.canvasVersion) || input.canvasVersion < 0
      || typeof input.nodeId !== 'string' || !input.nodeId
      || typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length < 1 || input.idempotencyKey.length > 255
      || !Array.isArray(input.inputNodeIds) || input.inputNodeIds.length < 2 || input.inputNodeIds.length > 10_000
      || input.inputNodeIds.some((nodeId) => typeof nodeId !== 'string' || !nodeId.trim() || nodeId.length > 256)) {
      throw codedError('INVALID_INPUT')
    }
    beginTaskCreation()
    try {
      const task = await localCore.request('task:create', {
        projectId: input.projectId,
        canvasId: input.canvasId,
        canvasVersion: input.canvasVersion,
        nodeId: input.nodeId,
        modality: 'compose',
        providerType: 'local',
        providerId: COMPOSE_PROVIDER_ID,
        modelId: COMPOSE_MODEL_ID,
        idempotencyKey: input.idempotencyKey,
        parameters: { operation: 'compose', inputNodeIds: input.inputNodeIds, count: 1 },
      })
      void scheduleTaskPump(input.projectId)
      return task
    } finally {
      finishTaskCreation()
    }
  })
  ipcMain.handle('desktop:task:read-output', (event, projectId, taskId) => {
    assertTrustedSender(event)
    return localCore.request('task:read-output', { projectId, taskId })
  })
  ipcMain.handle('desktop:model:get-agnes', async (event) => {
    assertTrustedSender(event)
    return getAgnesModelSettings()
  })
  ipcMain.handle('desktop:model:save-agnes-key', async (event, apiKey) => {
    assertTrustedSender(event)
    const provider = (await providerSettings.snapshot()).providers.find((item) => item.id === AGNES_PROVIDER_ID)
    if (!provider) throw codedError('PROVIDER_NOT_FOUND')
    const providerSnapshot = await providerSettings.save({ providerId: AGNES_PROVIDER_ID, credentials: { apiKey },
      enabledModelIds: provider.enabledModelIds, defaultModelIds: provider.defaultModelIds,
      expectedRevision: provider.revision })
    notifyProviderConfigurationChanged(providerSnapshot, AGNES_PROVIDER_ID)
    const settings = await saveAgnesApiKey(apiKey)
    void notifyAgentTaskState(agentProjectId)
    return settings
  })
  ipcMain.handle('desktop:model:clear-agnes-key', async (event) => {
    assertTrustedSender(event)
    const provider = (await providerSettings.snapshot()).providers.find((item) => item.id === AGNES_PROVIDER_ID)
    if (provider) {
      const providerSnapshot = await providerSettings.clear(AGNES_PROVIDER_ID, { expectedRevision: provider.revision })
      notifyProviderConfigurationChanged(providerSnapshot, AGNES_PROVIDER_ID)
    }
    const settings = await clearAgnesApiKey()
    void notifyAgentTaskState(agentProjectId)
    return settings
  })
  ipcMain.handle('desktop:model:get-ark', async (event) => {
    assertTrustedSender(event)
    return getArkModelSettings()
  })
  ipcMain.handle('desktop:model:save-ark-key', async (event, apiKey) => {
    assertTrustedSender(event)
    const provider = (await providerSettings.snapshot()).providers.find((item) => item.id === ARK_PROVIDER_ID)
    if (!provider) throw codedError('PROVIDER_NOT_FOUND')
    const providerSnapshot = await providerSettings.save({ providerId: ARK_PROVIDER_ID, credentials: { apiKey },
      enabledModelIds: provider.enabledModelIds, defaultModelIds: provider.defaultModelIds,
      expectedRevision: provider.revision })
    notifyProviderConfigurationChanged(providerSnapshot, ARK_PROVIDER_ID)
    const settings = await saveArkApiKey(apiKey)
    return settings
  })
  ipcMain.handle('desktop:model:clear-ark-key', async (event) => {
    assertTrustedSender(event)
    const provider = (await providerSettings.snapshot()).providers.find((item) => item.id === ARK_PROVIDER_ID)
    if (provider) {
      const providerSnapshot = await providerSettings.clear(ARK_PROVIDER_ID, { expectedRevision: provider.revision })
      notifyProviderConfigurationChanged(providerSnapshot, ARK_PROVIDER_ID)
    }
    const settings = await clearArkApiKey()
    return settings
  })
  ipcMain.handle('desktop:model:probe-comfyui', (event, endpoint) => {
    assertTrustedSender(event)
    return comfyui.probe(endpoint)
  })
  ipcMain.handle('desktop:model:inspect-comfyui-workflow', (event, input) => {
    assertTrustedSender(event)
    return comfyui.inspectWorkflow(input)
  })
  ipcMain.handle('desktop:model:save-comfyui', (event, input) => {
    assertTrustedSender(event)
    return saveComfyUI(input)
  })
  ipcMain.handle('desktop:model:get-local-text', (event) => {
    assertTrustedSender(event)
    return getLocalTextModelConfig()
  })
  ipcMain.handle('desktop:model:get-local-audio', (event) => {
    assertTrustedSender(event)
    return getLocalAudioModel()
  })
  ipcMain.handle('desktop:model:discover-local', (event, endpoint) => {
    assertTrustedSender(event)
    return discoverLocalModels(endpoint)
  })
  ipcMain.handle('desktop:model:save-local-text', (event, config) => {
    assertTrustedSender(event)
    return saveLocalTextModelConfig(config).then(async (model) => {
      if (!projectTransitionCount) {
        const active = await localCore.request('project:get-active')
        if (active) void scheduleTaskPump(active.projectId)
      }
      return model
    })
  })
  ipcMain.handle('desktop:model:clear-local-text', (event) => {
    assertTrustedSender(event)
    return clearLocalTextModelConfig()
  })
}

function registerAgentIpc() {
  async function getAgentWorker(projectId) {
    if (stopping || projectTransitionCount > 0) throw new Error('项目正在切换，请稍后重试。')
    const active = await localCore.request('project:get-active')
    if (!active || active.projectId !== projectId || !agentWorker || agentProjectId !== projectId) {
      throw new Error('当前项目的本地 Agent 会话不可用。')
    }
    if (projectTransitionCount > 0 || agentProjectId !== projectId) {
      throw new Error('项目正在切换，请稍后重试。')
    }
    return agentWorker
  }

  ipcMain.handle('desktop:agent:get-model-catalog', async (event) => {
    assertTrustedSender(event)
    return getAgentModelCatalog()
  })

  ipcMain.handle('desktop:agent:set-session-model', async (event, projectId, sessionId, bindingId) => {
    assertTrustedSender(event)
    if (typeof projectId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/u.test(projectId)
      || typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)
      || typeof bindingId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(bindingId)) {
      throw codedError('AGENT_MODEL_INVALID')
    }
    const connection = await resolveAgentOfficialConnection(bindingId)
    const worker = await getAgentWorker(projectId)
    const active = await localCore.request('project:get-active')
    if (!active || active.projectId !== projectId) throw codedError('AGENT_PROJECT_CHANGED')
    const result = await worker.request('agent:set-session-model', { projectId, sessionId, bindingId })
    if (connection.bindingId !== result.bindingId) throw codedError('AGENT_SESSION_MODEL_MISMATCH')
    void notifyAgentTaskState(projectId)
    return result
  })

  ipcMain.handle('desktop:agent:set-session-mode', async (event, projectId, sessionId, mode) => {
    assertTrustedSender(event)
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)
      || !['standard', 'creator'].includes(mode)) throw codedError('AGENT_MODE_INVALID')
    const worker = await getAgentWorker(projectId)
    worker.marketplaceEpochs.set(sessionId, (worker.marketplaceEpochs.get(sessionId) ?? 0) + 1)
    const active = await localCore.request('project:get-active')
    if (active?.projectId !== projectId) throw codedError('AGENT_PROJECT_CHANGED')
    return worker.request('agent:set-session-mode', { projectId, sessionId, mode })
  })

  ipcMain.handle('desktop:agent:list-roles', async (event, projectId) => {
    assertTrustedSender(event)
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:list-roles', { projectId })
  })
  for (const action of ['get-role', 'set-role']) {
    ipcMain.handle(`desktop:agent:${action}`, async (event, projectId, sessionId, binding) => {
      assertTrustedSender(event)
      if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)) throw codedError('AGENT_SESSION_INPUT_INVALID')
      const worker = await getAgentWorker(projectId)
      const active = await localCore.request('project:get-active')
      if (active?.projectId !== projectId) throw codedError('AGENT_PROJECT_CHANGED')
      return worker.request(`agent:${action}`, { projectId, sessionId, ...(action === 'set-role' ? { binding } : {}) })
    })
  }

  ipcMain.handle('desktop:agent:list-sessions', async (event, projectId, filter) => {
    assertTrustedSender(event)
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:list-sessions', { projectId, filter })
  })
  const sessionCommands = {
    'get-session': 'agent:get-session',
    'update-session': 'agent:update-session',
    'delete-session': 'agent:delete-session',
    'copy-session': 'agent:copy-session',
    'set-session-skills': 'agent:set-session-skills',
    'attach-session-skill': 'agent:attach-session-skill',
  }
  for (const [channel, method] of Object.entries(sessionCommands)) {
    ipcMain.handle(`desktop:agent:${channel}`, async (event, projectId, sessionId, input) => {
      assertTrustedSender(event)
      if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)) throw codedError('AGENT_SESSION_INPUT_INVALID')
      const worker = await getAgentWorker(projectId)
      const active = await localCore.request('project:get-active')
      if (active?.projectId !== projectId) throw codedError('AGENT_PROJECT_CHANGED')
      return worker.request(method, { projectId, sessionId, input, canvasId: active.canvasId })
    })
  }
  for (const action of ['create', 'get', 'ready-set', 'rerun', 'execute', 'execution', 'cancel']) {
    ipcMain.handle(`desktop:agent:plan:${action}`, async (event, projectId, id, input) => {
      assertTrustedSender(event)
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(id)) throw codedError('INVALID_INPUT')
      const worker = await getAgentWorker(projectId)
      const active = await localCore.request('project:get-active')
      if (active?.projectId !== projectId) throw codedError('AGENT_PROJECT_CHANGED')
      return worker.request(`agent:plan:${action}`, { projectId, id, input, canvasId: active.canvasId }, action === 'execute' ? 60_000 : 30_000)
    })
  }
  ipcMain.handle('desktop:agent:list-fragments', async (event, projectId) => {
    assertTrustedSender(event)
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:list-fragments', { projectId })
  })
  ipcMain.handle('desktop:agent:save-fragment', async (event, projectId, sessionId, title) => {
    assertTrustedSender(event)
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)
      || (title !== undefined && (typeof title !== 'string' || title.length > 120))) {
      throw codedError('AGENT_SESSION_FRAGMENT_INPUT_INVALID')
    }
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:save-session-fragment', { projectId, sessionId, title })
  })
  ipcMain.handle('desktop:agent:import-fragment', async (event, projectId, fragmentId, canvasId) => {
    assertTrustedSender(event)
    if (typeof fragmentId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(fragmentId)
      || (canvasId !== undefined && (typeof canvasId !== 'string' || canvasId.length > 128))) {
      throw codedError('AGENT_SESSION_FRAGMENT_INPUT_INVALID')
    }
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:import-fragment', { projectId, fragmentId, canvasId })
  })
  const memoryScopes = new Set(['session', 'canvas', 'project', 'global', 'daily'])
  const validateMemoryScope = (scope, optional = false) => {
    if (optional && scope === undefined) return undefined
    if (typeof scope !== 'string' || !memoryScopes.has(scope)) throw codedError('AGENT_MEMORY_SCOPE_INVALID')
    return scope
  }
  const validateMemoryId = (memoryId) => {
    if (typeof memoryId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(memoryId)) {
      throw codedError('AGENT_MEMORY_INPUT_INVALID')
    }
    return memoryId
  }
  const validateMemoryContent = (content) => {
    if (typeof content !== 'string' || !content.trim() || content.length > 2_000) {
      throw codedError('AGENT_MEMORY_INPUT_INVALID')
    }
    return content.trim()
  }
  ipcMain.handle('desktop:agent:memory:list', async (event, projectId, scope, sessionId) => {
    assertTrustedSender(event)
    const normalizedScope = validateMemoryScope(scope, true)
    if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId.length < 1 || sessionId.length > 128)) {
      throw codedError('AGENT_SESSION_INPUT_INVALID')
    }
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:memory:list', {
      projectId,
      ...(normalizedScope ? { scope: normalizedScope } : {}),
      ...(sessionId ? { sessionId } : {}),
    })
  })
  ipcMain.handle('desktop:agent:memory:create', async (event, projectId, content, scope, sessionId) => {
    assertTrustedSender(event)
    const normalizedScope = validateMemoryScope(scope, true) || 'project'
    if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId.length < 1 || sessionId.length > 128)) {
      throw codedError('AGENT_SESSION_INPUT_INVALID')
    }
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:memory:create', {
      projectId,
      content: validateMemoryContent(content),
      scope: normalizedScope,
      ...(sessionId ? { sessionId } : {}),
    })
  })
  ipcMain.handle('desktop:agent:memory:update', async (event, projectId, memoryId, content, scope, sessionId) => {
    assertTrustedSender(event)
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId))) {
      throw codedError('AGENT_SESSION_INPUT_INVALID')
    }
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:memory:update', {
      projectId,
      memoryId: validateMemoryId(memoryId),
      content: validateMemoryContent(content),
      scope: validateMemoryScope(scope, true) || 'project',
      ...(sessionId ? { sessionId } : {}),
    })
  })
  ipcMain.handle('desktop:agent:memory:delete', async (event, projectId, memoryId, scope, sessionId) => {
    assertTrustedSender(event)
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId))) {
      throw codedError('AGENT_SESSION_INPUT_INVALID')
    }
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:memory:delete', {
      projectId,
      memoryId: validateMemoryId(memoryId),
      scope: validateMemoryScope(scope, true) || 'project',
      ...(sessionId ? { sessionId } : {}),
    })
  })
  ipcMain.handle('desktop:agent:memory:export', async (event, projectId) => {
    assertTrustedSender(event)
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:memory:export', { projectId })
  })
  ipcMain.handle('desktop:agent:memory-candidates:list', async (event, projectId) => {
    assertTrustedSender(event)
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:memory-candidates:list', { projectId })
  })
  ipcMain.handle('desktop:agent:memory-candidates:review', async (event, projectId, candidateId, action) => {
    assertTrustedSender(event)
    const worker = await getAgentWorker(projectId)
    const method = action === 'accept'
      ? 'agent:memory-candidates:accept'
      : action === 'reject'
        ? 'agent:memory-candidates:reject'
        : null
    if (!method) throw codedError('AGENT_MEMORY_CANDIDATE_ACTION_INVALID')
    return worker.request(method, { projectId, candidateId: validateMemoryId(candidateId) })
  })
  ipcMain.handle('desktop:agent:list-skills', async (event, projectId, sessionId, keyword) => {
    assertTrustedSender(event)
    if ((typeof sessionId !== 'undefined' && (typeof sessionId !== 'string' || sessionId.length < 1 || sessionId.length > 128))
      || (typeof keyword !== 'undefined' && (typeof keyword !== 'string' || keyword.length > 160))) {
      throw codedError('AGENT_SKILL_QUERY_INVALID')
    }
    const worker = await getAgentWorker(projectId)
    const directory = activeProjectDirectory
    const result = await worker.request('agent:list-skills', { projectId, sessionId, keyword })
    if (!directory || worker !== agentWorker || directory !== activeProjectDirectory || agentProjectId !== projectId) {
      throw codedError('AGENT_PROJECT_CHANGED')
    }
    const marketIds = await listMarketplaceSkillIds(directory)
    const items = await Promise.all(result.items.map(async (skill) => {
      if (!marketIds.has(skill.id)) return skill
      // Preserve manually owned project skills even if an old marketplace ID was retired.
      const file = path.join(directory, '.vibepaper', 'agent', 'skills', `${skill.id}.md`)
      const ownFile = await fs.lstat(file).catch(() => null)
      return ownFile?.isFile() ? skill : { ...skill, source: 'marketplace' }
    }))
    return { ...result, items }
  })
  ipcMain.handle('desktop:agent:skill:create', async (event, projectId, draft) => {
    assertTrustedSender(event)
    if (typeof projectId !== 'string' || !projectId || !draft || typeof draft !== 'object' || Array.isArray(draft)
      || typeof draft.name !== 'string' || draft.name.length > 64
      || (draft.description !== undefined && (typeof draft.description !== 'string' || draft.description.length > 1024))
      || typeof draft.instructions !== 'string' || Buffer.byteLength(draft.instructions, 'utf8') > 512 * 1024
      || (draft.category !== undefined && typeof draft.category !== 'string')) {
      throw codedError('AGENT_SKILL_INPUT_INVALID')
    }
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:create-skill', { projectId, draft })
  })
  ipcMain.handle('desktop:agent:skill:update', async (event, projectId, skillId, patch) => {
    assertTrustedSender(event)
    if (typeof projectId !== 'string' || !projectId
      || typeof skillId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,159}$/u.test(skillId)
      || !patch || typeof patch !== 'object' || Array.isArray(patch)
      || (patch.name !== undefined && (typeof patch.name !== 'string' || patch.name.length > 64))
      || (patch.description !== undefined && (typeof patch.description !== 'string' || patch.description.length > 1024))
      || (patch.instructions !== undefined && (typeof patch.instructions !== 'string'
        || Buffer.byteLength(patch.instructions, 'utf8') > 512 * 1024))
      || (patch.category !== undefined && typeof patch.category !== 'string')
      || (patch.enabled !== undefined && typeof patch.enabled !== 'boolean')) {
      throw codedError('AGENT_SKILL_INPUT_INVALID')
    }
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:update-skill', { projectId, skillId, patch })
  })
  ipcMain.handle('desktop:agent:skill:delete', async (event, projectId, skillId) => {
    assertTrustedSender(event)
    if (typeof projectId !== 'string' || !projectId
      || typeof skillId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,159}$/u.test(skillId)) {
      throw codedError('AGENT_SKILL_INPUT_INVALID')
    }
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:delete-skill', { projectId, skillId })
  })
  ipcMain.handle('desktop:agent:skill:import', async (event, projectId) => {
    assertTrustedSender(event)
    const worker = await getAgentWorker(projectId)
    const result = await dialog.showOpenDialog(mainWindow, {
      title: uiText("导入本地 Markdown Skill"),
      properties: ['openFile'],
      filters: [{ name: 'Markdown Skill', extensions: ['md', 'markdown'] }],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    const sourcePath = result.filePaths[0]
    const sourceInfo = await fs.lstat(sourcePath).catch(() => null)
    if (!sourceInfo?.isFile() || sourceInfo.isSymbolicLink() || sourceInfo.size <= 0 || sourceInfo.size > 512 * 1024) {
      throw codedError('AGENT_SKILL_IMPORT_FILE_INVALID')
    }
    const contents = await fs.readFile(sourcePath, 'utf8')
    if (!contents.trim() || Buffer.byteLength(contents, 'utf8') > 512 * 1024) throw codedError('AGENT_SKILL_IMPORT_FILE_INVALID')
    const latestWorker = await getAgentWorker(projectId)
    if (worker !== latestWorker) throw codedError('AGENT_PROJECT_CHANGED')
    return worker.request('agent:import-skill', {
      projectId,
      fileName: path.basename(sourcePath),
      contents,
    })
  })
  ipcMain.handle('desktop:agent:create-session', async (event, projectId, title) => {
    assertTrustedSender(event)
    const worker = await getAgentWorker(projectId)
    const active = await localCore.request('project:get-active')
    if (active?.projectId !== projectId) throw codedError('AGENT_PROJECT_CHANGED')
    return worker.request('agent:create-session', { projectId, title, canvasId: active.canvasId })
  })
  ipcMain.handle('desktop:agent:get-messages', async (event, projectId, sessionId) => {
    assertTrustedSender(event)
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:get-messages', { projectId, sessionId })
  })
  ipcMain.handle('desktop:agent:get-usage', async (event, projectId, sessionId) => {
    assertTrustedSender(event)
    if (typeof sessionId !== 'string' || sessionId.length < 1 || sessionId.length > 128) {
      throw codedError('AGENT_SESSION_INPUT_INVALID')
    }
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:get-usage', { projectId, sessionId })
  })
  ipcMain.handle('desktop:agent:get-snapshot', async (event, projectId, sessionId) => {
    assertTrustedSender(event)
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:get-snapshot', { projectId, sessionId })
  })
  ipcMain.handle('desktop:agent:list-events', async (event, projectId, sessionId, afterSeq) => {
    assertTrustedSender(event)
    if (typeof sessionId !== 'string' || sessionId.length > 128
      || !Number.isSafeInteger(afterSeq) || afterSeq < 0) throw codedError('AGENT_SESSION_INPUT_INVALID')
    const worker = await getAgentWorker(projectId)
    return worker.request('agent:list-events', { projectId, sessionId, afterSeq })
  })
  ipcMain.handle('desktop:agent:start-run', async (event, input) => {
    assertTrustedSender(event)
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.projectId !== 'string' || typeof input.canvasId !== 'string'
      || typeof input.sessionId !== 'string' || input.sessionId.length > 128
      || typeof input.content !== 'string' || !input.content.trim() || input.content.length > 20_000
      || !Number.isSafeInteger(input.canvasVersion) || input.canvasVersion < 0
      || typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length < 1 || input.idempotencyKey.length > 255
      || (input.modelId !== undefined && (typeof input.modelId !== 'string' || input.modelId.length > 256))
      || (input.selectedSkillId !== undefined && (typeof input.selectedSkillId !== 'string'
        || input.selectedSkillId.length < 1 || input.selectedSkillId.length > 160))
      || (input.selectedNodeIds !== undefined && (!Array.isArray(input.selectedNodeIds)
        || input.selectedNodeIds.length > 20 || input.selectedNodeIds.some((id) => typeof id !== 'string' || !id)))) {
      throw codedError('AGENT_RUN_INPUT_INVALID')
    }
    const worker = await getAgentWorker(input.projectId)
    const agentConnection = await resolveAgentSessionConnection(worker, input.projectId, input.sessionId, input.modelId)
    if (input.thinkingLevel !== undefined) {
      const { getOfficialThinkingLevels } = require(path.join(desktopRoot, 'dist', 'pi-official-media.cjs'))
      const model = agentConnection.modelDefinition
      if (!model || !getOfficialThinkingLevels(model.provider, model.id).includes(input.thinkingLevel)) {
        throw codedError('AGENT_RUN_INPUT_INVALID')
      }
    }
    const active = await localCore.request('project:get-active')
    if (!active || active.projectId !== input.projectId || active.canvasId !== input.canvasId) throw codedError('AGENT_PROJECT_CHANGED')
    const canvas = await localCore.request('canvas:load', { projectId: input.projectId, canvasId: input.canvasId })
    if (canvas.version !== input.canvasVersion) throw codedError('AGENT_CANVAS_CHANGED')
    const canvasContext = buildAgentCanvasContext(canvas)
    const latestWorker = await getAgentWorker(input.projectId)
    const latestProject = await localCore.request('project:get-active')
    if (latestWorker !== worker || !latestProject || latestProject.projectId !== input.projectId
      || latestProject.canvasId !== input.canvasId) throw codedError('AGENT_PROJECT_CHANGED')
    const latestCanvas = await localCore.request('canvas:load', { projectId: input.projectId, canvasId: input.canvasId })
    if (latestCanvas.version !== input.canvasVersion) throw codedError('AGENT_CANVAS_CHANGED')
    const canvasDomain = getAgentCanvasDomain(latestCanvas)
    return worker.request('agent:start-run', {
      ...input,
      modelId: agentConnection.bindingId,
      content: input.content.trim(),
      canvasContext,
      canvasDomain,
      canvasNodeCount: latestCanvas.nodes.length,
      ...agentConnection,
    }, 30_000)
  })
  ipcMain.handle('desktop:agent:confirm-action', async (event, input) => {
    assertTrustedSender(event)
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.projectId !== 'string' || typeof input.canvasId !== 'string'
      || typeof input.sessionId !== 'string' || input.sessionId.length > 128
      || typeof input.actionId !== 'string' || input.actionId.length > 128
      || typeof input.approvalToken !== 'string' || input.approvalToken.length > 4096
      || typeof input.accept !== 'boolean'
      || !Number.isSafeInteger(input.canvasVersion) || input.canvasVersion < 0) {
      throw codedError('AGENT_CONFIRMATION_INPUT_INVALID')
    }
    const worker = await getAgentWorker(input.projectId)
    const active = await localCore.request('project:get-active')
    if (!active || active.projectId !== input.projectId || active.canvasId !== input.canvasId) throw codedError('AGENT_PROJECT_CHANGED')
    const canvas = await localCore.request('canvas:load', { projectId: input.projectId, canvasId: input.canvasId })
    return worker.request('agent:confirm-action', { ...input, currentCanvasVersion: canvas.version }, 60_000)
  })
  ipcMain.handle('desktop:agent:cancel-run', async (event, projectId, sessionId, runId) => {
    assertTrustedSender(event)
    if (typeof projectId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/u.test(projectId)
      || typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)
      || typeof runId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(runId)) {
      throw codedError('AGENT_RUN_INPUT_INVALID')
    }
    const active = await localCore.request('project:get-active')
    if (!active || active.projectId !== projectId) throw codedError('AGENT_PROJECT_CHANGED')
    const worker = await getAgentWorker(projectId)
    worker.cancelledRunIds.add(runId)
    while (worker.cancelledRunIds.size > 512) {
      const oldestRunId = worker.cancelledRunIds.values().next().value
      if (oldestRunId === undefined) break
      worker.cancelledRunIds.delete(oldestRunId)
    }
    return worker.request('agent:cancel-run', { projectId, sessionId, runId })
  })
  ipcMain.handle('desktop:agent:send-message', async (event, projectId, sessionId, content, selectedSkillId, modelId) => {
    assertTrustedSender(event)
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)
      || (modelId !== undefined && (typeof modelId !== 'string' || modelId.length > 256))) {
      throw codedError('AGENT_SESSION_INPUT_INVALID')
    }
    if (typeof content !== 'string' || !content.trim() || content.length > 20_000) {
      throw codedError('AGENT_MESSAGE_INVALID')
    }
    if (selectedSkillId !== undefined && (typeof selectedSkillId !== 'string'
      || selectedSkillId.length < 1 || selectedSkillId.length > 160)) throw codedError('AGENT_SKILL_ID_INVALID')
    const worker = await getAgentWorker(projectId)
    const agentConnection = await resolveAgentSessionConnection(worker, projectId, sessionId, modelId)
    const active = await localCore.request('project:get-active')
    if (!active || active.projectId !== projectId) throw codedError('AGENT_PROJECT_CHANGED')
    const canvas = await localCore.request('canvas:load', { projectId, canvasId: active.canvasId })
    const canvasContext = buildAgentCanvasContext(canvas)
    const latestWorker = await getAgentWorker(projectId)
    const latestProject = await localCore.request('project:get-active')
    if (latestWorker !== worker || !latestProject || latestProject.projectId !== projectId) {
      throw codedError('AGENT_PROJECT_CHANGED')
    }
    const latestCanvas = await localCore.request('canvas:load', { projectId, canvasId: latestProject.canvasId })
    if (latestCanvas.version !== canvas.version) throw codedError('AGENT_CANVAS_CHANGED')
    return worker.request('agent:send-message', {
      projectId,
      sessionId,
      content,
      selectedSkillId,
      modelId: agentConnection.bindingId,
      canvasId: latestProject.canvasId,
      canvasVersion: latestCanvas.version,
      canvasNodeCount: latestCanvas.nodes.length,
      canvasContext,
      apiKey: agentConnection.apiKey,
      ...(agentConnection.modelDefinition ? { modelDefinition: agentConnection.modelDefinition } : {}),
      idempotencyKey: randomUUID(),
    }, 900_000)
  })
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    title: 'Pi-Paper',
    icon: require('./application-icon.cjs').applicationIcon(require('electron').nativeImage, path.join(__dirname, '..', 'assets')),
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 640,
    autoHideMenuBar: true,
    backgroundColor: '#f7f7f8',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
    },
  })

  const providerDocumentation = require(path.join(developmentUrl ? path.join(webRoot, 'public') : rendererRoot, 'provider-documentation.json'))
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isOfficialDocumentationUrl(url, providerDocumentation)) {
      void shell.openExternal(url).catch(() => console.warn('OFFICIAL_DOCUMENTATION_OPEN_FAILED'))
    }
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isTrustedRendererUrl(url)) event.preventDefault()
  })
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault())
  mainWindow.once('ready-to-show', () => mainWindow?.show())
  mainWindow.on('closed', () => {
    mcpMainService?.handleWindowClosed()
    mainWindow = null
  })

  if (developmentUrl) {
    await mainWindow.loadURL(developmentUrl)
  } else {
    await mainWindow.loadURL('vibe://app/')
  }
}

if (hasSingleInstanceLock) {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  app.whenReady().then(async () => {
    if (process.platform === 'win32') app.setAppUserModelId('com.vibepaper.desktop')
    // Staged tests load the packaged renderer inside the stock Electron host.
    // Use the product artwork in the Dock regardless of which host launched Main.
    if (process.platform === 'darwin') app.dock.setIcon(require('./application-icon.cjs').applicationIcon(require('electron').nativeImage, path.join(__dirname, '..', 'assets')))
    if (!developmentUrl) await fs.access(rendererIndex)
    recentProjectFile = path.join(app.getPath('userData'), 'recent-project.json')
    recentProjectsFile = path.join(app.getPath('userData'), 'recent-projects.json')
    desktopSettingsFile = path.join(app.getPath('userData'), 'settings.json')
    uiLanguageSettings = createUiLanguageSettings({
      file: path.join(app.getPath('userData'), 'ui-settings.json'), locale: app.getLocale(),
    })
    await uiLanguageSettings.load()
    agnesCredentialFile = path.join(app.getPath('userData'), 'credentials', 'agnes-api-key.bin')
    arkCredentialFile = path.join(app.getPath('userData'), 'credentials', 'ark-api-key.bin')
    providerSettings = createProviderSettings({
      directory: app.getPath('userData'), safeStorage, catalog: getOfficialCatalog,
      testOfficialProviderConnection: createProviderNetworkProbe({
        catalog: getOfficialCatalog,
        probe: (providerId, options) => require(path.join(desktopRoot, 'dist', 'pi-official-media.cjs')).testOfficialProviderConnection(providerId, options),
        fetch: (input, init) => net.fetch(input, init),
      }),
      legacyCredentials: {
        agnes: { read: getAgnesApiKey, clear: clearAgnesApiKey },
        volcengine: { read: getArkApiKey, clear: clearArkApiKey },
      },
    })
    localCore = startLocalCore()
    extensionRpc = createExtensionRpc({ core: localCore, activeDirectory: () => activeProjectDirectory,
      send: sendExtensionEvent, approve: approveExtensionGeneration, submit: submitExtensionGeneration,
      listModels: query => discoverDesktopModelBindings(query, true) })
    extensionHostManager = createExtensionHostManager({ userDataDirectory, ...extensionRpc })
    registerExtensionIpc(ipcMain, { core: localCore, assertTrustedSender, extensionHostManager, userDataDirectory,
      withProject: withExtensionProject, dialog, window: () => mainWindow, send: sendExtensionEvent,
      respondUiPrompt: extensionRpc.respondUiPrompt })
    recentProjectCatalog = createRecentProjectCatalog({
      catalogFile: recentProjectsFile,
      legacyFile: recentProjectFile,
      inspectProject: (directory, expectedIdentity) => localCore.request('project:inspect', {
        directory,
        ...(expectedIdentity ? {
          expectedProjectId: expectedIdentity.projectId,
          expectedCanvasId: expectedIdentity.canvasId,
        } : {}),
      }),
    })
    const restoredProject = await restoreRecentProject()
    if (restoredProject) void scheduleTaskPump(restoredProject.projectId)
    registerRendererProtocol()
    registerContentSecurityPolicy()
    registerProjectIpc()
    registerAgentIpc()
    mcpMainService = createMcpMainService({
      userDataDirectory: app.getPath('userData'), ipcMain, dialog,
      getMainWindow: () => mainWindow,
      assertTrustedSender,
      getActiveContext: async () => {
        const active = await localCore.request('project:get-active', undefined, 15_000)
        if (!active || typeof active.projectId !== 'string' || typeof active.canvasId !== 'string') return null
        const canvas = await localCore.request('canvas:load', { projectId: active.projectId, canvasId: active.canvasId }, 15_000)
        if (!canvas || canvas.projectId !== active.projectId || canvas.canvasId !== active.canvasId
          || !Number.isSafeInteger(canvas.version)) return null
        return { projectId: active.projectId, canvasId: active.canvasId,
          name: canvas.name || active.project?.name, version: canvas.version }
      },
      getWorker: () => agentWorker,
      getProviderSettings: () => providerSettings,
      getProviderRevisions: getMcpProviderRevisions,
      getModelDirectory: () => getUnifiedAgentModelDirectory(),
      loadCanvas: (projectId, canvasId) => localCore.request('canvas:load', { projectId, canvasId }, 15_000),
      getLocalCore: () => localCore,
    })
    await mcpMainService.start()
    await createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) void createWindow()
    })
  }).catch((error) => {
    const message = error instanceof Error ? error.message : '桌面应用启动失败。'
    void dialog.showErrorBox(uiText("Pi-Paper 启动失败"), message)
    app.quit()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', (event) => {
    if (!localCore || quittingAfterCoreClose) return
    event.preventDefault()
    quittingAfterCoreClose = true
      stopping = true
      taskPumpRequestedProjectId = null
      void (async () => {
        await mcpMainService?.stop().catch(() => undefined)
        await waitForTaskCreations()
        await stopAgentWorker().catch(() => undefined)
        await extensionHostManager?.shutdown().catch(() => undefined)
        await stopGenerationWorker().catch(() => undefined)
      await taskPumpPromise?.catch(() => undefined)
      await localCore.request('core:close', {}, 5_000).catch(() => undefined)
      localCore.child.kill()
      app.quit()
    })()
  })
} else {
  app.quit()
}
}
