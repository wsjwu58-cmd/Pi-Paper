const http = require('node:http')
const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const workflows = require('./comfyui-workflow.cjs')
const { setTimeout: delay } = require('node:timers/promises')

const PROVIDER_ID = 'comfyui'
const MODEL_ID = 'local-comfyui-image'
const DEFAULT_ENDPOINT = 'http://127.0.0.1:8188'
const TIMEOUT_MS = 600_000
const dimensions = {
  '1:1': [512, 512], '4:3': [640, 480], '3:4': [480, 640],
  '16:9': [768, 432], '9:16': [432, 768], '3:2': [624, 416], '2:3': [416, 624],
}
function failure(code, message) {
  return Object.assign(new Error(message), { code: 'COMFYUI_' + code })
}

function normalizeEndpoint(value) {
  // Use a literal loopback address for the actual connection. No DNS or proxy.
  if (typeof value !== 'string' || !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9]\d{0,4}\/?$/iu.test(value.trim())) {
    throw failure('ADDRESS', '请填写本机 ComfyUI 地址，例如 http://127.0.0.1:8188。')
  }
  try {
    const endpoint = new URL(value.trim().replace(/localhost/iu, '127.0.0.1'))
    return 'http://' + endpoint.hostname + ':' + (endpoint.port || '80')
  } catch { throw failure('ADDRESS', 'ComfyUI 端口号无效。') }
}

function isCheckpoint(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 512 && !/[:\u0000-\u001f]/u.test(name)
    && name.split(/[\\/]/u).every(part => part && part !== '..' && part !== '.')
}

function readConfig(settings) {
  const revision = settings.comfyuiRevision ?? 0
  if (!Number.isSafeInteger(revision) || revision < 0) throw failure('INVALID', 'ComfyUI 配置版本无效。')
  const { endpoint = DEFAULT_ENDPOINT, checkpoint = '', workflows: saved = [] } = settings.comfyui ?? {}
  if ((checkpoint !== '' && !isCheckpoint(checkpoint)) || !Array.isArray(saved)
    || saved.some(w => !workflows.modelId(w?.id) || w.id !== workflows.bindingId(normalizeEndpoint(endpoint), w))) {
    throw failure('INVALID', 'ComfyUI 模型或工作流配置无效。')
  }
  return { revision, endpoint: normalizeEndpoint(endpoint), checkpoint, workflows: saved }
}

function withComfyUI(registry, settings) {
  const { revision, endpoint, checkpoint, workflows: saved } = readConfig(settings)
  const enabled = Boolean(checkpoint)
  const provider = {
    id: PROVIDER_ID, name: 'ComfyUI', providerType: 'local', revision, baseUrl: endpoint,
    modalities: ['image', 'video', 'audio'], configured: enabled || saved.length > 0, credentialFields: [], checkpoint, timeoutSeconds: TIMEOUT_MS / 1000,
    workflows: saved.map(({ id, name, modality, inputs, fields }) => ({ id, name, modality, inputs: inputs.length, fields: fields.length })),
    enabledModelIds: [...(enabled ? [MODEL_ID] : []), ...saved.map(w => w.id)], defaultModelIds: {},
  }
  const model = {
    id: MODEL_ID, name: MODEL_ID, displayName: 'ComfyUI', providerId: PROVIDER_ID, providerType: 'local',
    apiModelId: MODEL_ID, modelType: 'image', inputModes: ['text'], implemented: true, enabled,
    defaults: { ratio: '1:1', size: '512', count: 1 },
    constraints: { acceptedSizes: ['512', '1K'], acceptedAspectRatios: Object.keys(dimensions), maximumReferences: 0, maximumOutputs: 1 },
  }
  return { ...registry, providers: [...registry.providers, provider], models: [...registry.models, model, ...saved.map(workflows.model)] }
}

async function request(endpoint, path, signal, { body, binary = false, multipart } = {}) {
  const limit = binary ? 256 * 1024 * 1024 : 4 * 1024 * 1024
  const response = await new Promise((resolve, reject) => {
    const req = http.request(normalizeEndpoint(endpoint) + path, {
      method: body ? 'POST' : 'GET', signal, agent: false,
      headers: multipart ? { 'Content-Type': 'multipart/form-data; boundary=' + multipart, 'Content-Length': body.length }
        : body ? { 'Content-Type': 'application/json' } : {},
    }, resolve)
    req.on('error', () => reject(failure('CONNECTION', '无法连接 ComfyUI，请确认本机服务已启动并检查端口。')))
    req.end(multipart ? body : body ? JSON.stringify(body) : undefined)
  })
  // node:http never follows redirects. Reject error pages and boundedly consume the response.
  if (response.statusCode !== 200) {
    response.destroy()
    throw Object.assign(failure('HTTP', 'ComfyUI 请求失败（HTTP ' + response.statusCode + '），请检查模型和工作流。'),
      { statusCode: response.statusCode })
  }
  const chunks = []
  let length = 0
  for await (const chunk of response) {
    length += chunk.length
    if (length > limit) throw failure('SIZE', 'ComfyUI 响应过大。')
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks)
  if (binary) return bytes
  try { return JSON.parse(bytes.toString('utf8')) }
  catch { throw failure('RESPONSE', '本机服务未返回有效的 ComfyUI 数据。') }
}

async function connect(endpoint, signal) {
  // Negotiate once with a read-only request. Never retry uploads or prompts at another route.
  let prefix = '/api'
  const api = (path, options) => request(endpoint, prefix + path, signal, options)
  const stats = await api('/system_stats').catch(error => {
    if (error.statusCode !== 404) throw error
    prefix = ''
    return api('/system_stats')
  })
  if (!stats?.system || !Array.isArray(stats.devices)) throw failure('RESPONSE', '此地址没有返回 ComfyUI 系统信息。')
  return api
}

async function checkpoints(api) {
  const info = await api('/object_info/CheckpointLoaderSimple')
  const [type, options] = info?.CheckpointLoaderSimple?.input?.required?.ckpt_name ?? []
  const names = Array.isArray(type) ? type : options?.options
  if (!Array.isArray(names)) throw failure('RESPONSE', '无法读取 ComfyUI 的 checkpoint 列表。')
  return [...new Set(names.filter(isCheckpoint))]
}

async function probe(endpoint, parentSignal) {
  endpoint = normalizeEndpoint(endpoint)
  const timeout = AbortSignal.timeout(8000)
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout
  return { endpoint, checkpoints: await checkpoints(await connect(endpoint, signal)) }
}

function checkpointFingerprint({ endpoint, checkpoint }) {
  return createHash('sha256').update(JSON.stringify([endpoint, checkpoint])).digest('hex')
}

function snapshotParameters(input, config) {
  if (workflows.modelId(input.modelId)) return workflows.snapshot(input, config.workflows.find(w => w.id === input.modelId), config.revision)
  if (input.modality !== 'image' || (input.modelId !== undefined && input.modelId !== MODEL_ID)) throw failure('INPUT', 'ComfyUI 模型无效。')
  if (!config.checkpoint) throw failure('DISABLED', '请先在 API 配置中启用 ComfyUI。')
  const params = input.parameters ?? {}
  if (['firstFrameUrl', 'lastFrameUrl', 'imageUrl', 'sourceUrl', 'referenceImages', 'referenceUrls', 'referenceVideos',
    'referenceAudios', 'reference_images', 'reference_videos', 'reference_audios', 'maskUrl', 'operation'].some(key =>
    Array.isArray(params[key]) ? params[key].length : Boolean(params[key]))) {
    throw failure('INPUT', 'ComfyUI 内置工作流仅支持文生图，请移除参考素材。')
  }
  const ratio = params.ratio ?? params.aspect ?? params.aspectRatio ?? params.aspect_ratio ?? '1:1'
  const size = params.size ?? params.resolution ?? params.resKey ?? '512'
  // Duplicate creates for the same logical task must result in the same snapshot.
  const seed = params.seed === undefined || params.seed === -1
    ? createHash('sha256').update(input.idempotencyKey ?? input.taskId).digest().readUInt32BE() : params.seed
  if (typeof ratio !== 'string' || !Object.hasOwn(dimensions, ratio) || !['512', '1K'].includes(size)
    || !Number.isSafeInteger(seed) || seed < 0 || [params.count, params.n, params.num_images].some(n => n !== undefined && n !== 1)) {
    throw failure('INPUT', '请检查 ComfyUI 画幅、尺寸和随机种子，每次仅支持一张图片。')
  }
  const negative = params.negativePrompt ?? params.negative_prompt ?? ''
  if (typeof negative !== 'string' || negative.length > 10_000) throw failure('INPUT', 'ComfyUI 负面提示词无效。')
  const text = [input.prompt, params.style, params.camera].filter(s => typeof s === 'string' && s.trim()).join('\n')
  return { prompt: text, negativePrompt: negative, seed, ratio, size, count: 1, comfyuiRevision: config.revision,
    comfyuiCheckpoint: checkpointFingerprint(config) }
}

function buildWorkflow(taskId, checkpoint, params) {
  const [width, height] = dimensions[params.ratio].map(length => length * (params.size === '1K' ? 2 : 1))
  return {
    3: { class_type: 'KSampler', inputs: { seed: params.seed, steps: 22, cfg: 7, sampler_name: 'euler', scheduler: 'normal',
      denoise: 1, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] } },
    4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: checkpoint } },
    5: { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } },
    6: { class_type: 'CLIPTextEncode', inputs: { text: params.prompt, clip: ['4', 1] } },
    7: { class_type: 'CLIPTextEncode', inputs: { text: params.negativePrompt, clip: ['4', 1] } },
    8: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    9: { class_type: 'SaveImage', inputs: { filename_prefix: 'VibePaper/' + taskId, images: ['8', 0] } },
  }
}

async function analyzeWorkflow(api, source, outputId) {
  return workflows.analyze(source, outputId, async type => {
    try {
      const info = await api('/object_info/' + encodeURIComponent(type))
      return info?.[type]
    } catch (error) {
      if (error.statusCode === 404) return undefined
      throw error
    }
  })
}

async function inspectWorkflow({ endpoint, source, outputId }) {
  const { outputs } = workflows.readGraph(source)
  const selected = outputId ?? outputs[0].id
  try {
    const api = await connect(endpoint, AbortSignal.timeout(20_000))
    const { graph, ...preview } = await analyzeWorkflow(api, source, outputId)
    return preview
  } catch (error) {
    if (outputs.length === 1) throw error
    return { outputs, outputId: selected, error: error.message }
  }
}

async function changeConfig(config, input) {
  let { checkpoint, workflows: saved, endpoint } = config
  if (input.removeWorkflowId !== undefined) {
    if (!saved.some(w => w.id === input.removeWorkflowId)) throw failure('INVALID', '工作流已移除。')
    saved = saved.filter(w => w.id !== input.removeWorkflowId)
  } else if (input.checkpoint === null) {
    checkpoint = ''
  } else {
    const next = normalizeEndpoint(input.endpoint)
    if (endpoint !== next && (saved.length || (input.workflow && checkpoint))) {
      throw failure('ADDRESS', '已启用的工作流绑定了当前端口。请先移除原有配置后再更换地址。')
    }
    endpoint = next
    if (input.workflow) {
      const { source, outputId } = input.workflow
      const api = await connect(endpoint, AbortSignal.timeout(20_000))
      const analysis = await analyzeWorkflow(api, source, outputId)
      const workflow = workflows.bind(endpoint, analysis, input.workflow)
      saved = saved.filter(w => w.id !== workflow.id)
      if (saved.length >= 32 || saved.some(w => w.name === workflow.name)) throw failure('INVALID', '工作流名称已使用或数量已达到 32 个。')
      saved.push(workflow)
    } else {
      const { checkpoints } = await probe(endpoint)
      if (!checkpoints.includes(input.checkpoint)) throw failure('CHECKPOINT', '请重新检测并选择可用的模型。')
      checkpoint = input.checkpoint
    }
  }
  return checkpoint || saved.length ? { checkpoint, endpoint, workflows: saved } : null
}

async function importedGraph(job, signal, api) {
  const graph = workflows.prepare(job)
  const { inputs, outputId } = job.workflow
  // Recheck the installed classes and model choices even if the local installation changed since import.
  const live = await analyzeWorkflow(api, JSON.stringify(graph), outputId)
  if (live.inputs.length !== inputs.length || live.inputs.some((value, i) =>
    value.kind !== inputs[i].kind || value.nodeId !== inputs[i].nodeId || value.key !== inputs[i].key)) {
    throw failure('INPUT', '工作流的素材输入已变化，请重新导入。')
  }
  if ((job.inputPaths?.length ?? 0) !== inputs.length) throw failure('INPUT', '工作流素材数量不符。')
  let remaining = 128 * 1024 * 1024
  for (const [index, input] of inputs.entries()) {
    const file = job.inputPaths[index]
    const stat = await fs.stat(file)
    if (!stat.isFile() || stat.size < 1 || stat.size > remaining) throw failure('SIZE', '工作流输入素材总大小不能超过 128 MiB。')
    remaining -= stat.size
    const extension = path.extname(file).slice(1).toLowerCase()
    const formats = { image: ['png', 'jpg', 'jpeg', 'webp', 'gif'], video: ['mp4', 'webm', 'mov'], audio: ['wav', 'mp3', 'm4a', 'ogg'] }
    if (!formats[input.kind].includes(extension)) throw failure('INPUT', '工作流素材类型不匹配。')
    const name = job.taskId + '-' + index + '.' + extension
    const boundary = 'VibePaper-' + randomUUID()
    const body = Buffer.concat([
      Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="type"\r\n\r\ninput\r\n--' + boundary
        + '\r\nContent-Disposition: form-data; name="image"; filename="' + name + '"\r\nContent-Type: application/octet-stream\r\n\r\n'),
      await fs.readFile(file, { signal }), Buffer.from('\r\n--' + boundary + '--\r\n'),
    ])
    const result = await api('/upload/image', { body, multipart: boundary })
    if (result?.type !== 'input' || result.subfolder || result.name !== name) throw failure('INPUT', 'ComfyUI 素材上传结果无效。')
    graph[input.nodeId].inputs[input.key] = name
  }
  return graph
}

async function generate(job, checkpoint, signal = AbortSignal.timeout(TIMEOUT_MS)) {
  const { endpoint, checkpointName, parameters, taskId } = job
  const imported = workflows.modelId(job.modelId)
  if (job.providerId !== PROVIDER_ID || job.providerType !== 'local' || typeof checkpoint !== 'function'
    || (imported ? job.workflow?.id !== job.modelId || job.workflow.modality !== job.modality
      : job.modelId !== MODEL_ID || job.modality !== 'image' || !isCheckpoint(checkpointName) || !job.prompt?.trim())) {
    throw failure('INPUT', 'ComfyUI 任务参数无效。')
  }
  normalizeEndpoint(endpoint)
  const params = snapshotParameters(job, { checkpoint: checkpointName, workflows: [job.workflow], revision: parameters.comfyuiRevision })
  let id = job.remoteTaskId
  const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/u.test(value)
  try {
    const api = await connect(endpoint, signal)
    if (id === undefined) {
      // Check reachability before persisting the uncertain-submission boundary.
      let prompt
      if (imported) prompt = await importedGraph(job, signal, api)
      else {
        if (!(await checkpoints(api)).includes(checkpointName)) throw failure('CHECKPOINT', '本机模型已变更，请在 API 配置中重新选择。')
        prompt = buildWorkflow(taskId, checkpointName, params)
      }
      signal.throwIfAborted()
      await checkpoint({ phase: 'submitting' })
      const result = await api('/prompt', { body: { client_id: taskId, prompt } })
      id = result?.prompt_id
      if (!validId(id)) throw failure('RESPONSE', 'ComfyUI 没有返回有效的任务标识，请在本机队列中核实。')
      await checkpoint({ phase: 'submitted', remoteTaskId: id })
    }
    if (!validId(id)) throw failure('INPUT', 'ComfyUI 任务标识无效。')
    for (;;) {
      const entry = (await api('/history/' + id))?.[id]
      if (entry) {
        if (entry.status?.status_str === 'error') throw failure('EXECUTION', 'ComfyUI 生成失败，请检查本机工作流、模型和显存。')
        const output = entry.outputs?.[job.workflow?.outputId ?? '9']
        const keys = { image: ['images'], video: ['videos', 'gifs', 'images'], audio: ['audio', 'audios'] }
        const file = keys[job.modality].flatMap(key => output?.[key] ?? [])[0]
        const extension = typeof file?.filename === 'string' ? path.extname(file.filename).slice(1).toLowerCase() : ''
        const allowed = { image: ['png'], video: ['mp4', 'webm'], audio: ['wav', 'mp3'] }
        if (file?.type !== 'output' || file.subfolder !== 'VibePaper' || typeof file.filename !== 'string'
          || !file.filename.startsWith(taskId + '_') || !/^[\w-]+\.\w+$/u.test(file.filename) || !allowed[job.modality].includes(extension)) {
          throw failure('OUTPUT', 'ComfyUI 未返回与本任务匹配的输出文件。')
        }
        const query = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder, type: 'output' })
        const bytes = await api('/view?' + query, { binary: true })
        return { bytes, extension }
      }
      await delay(1000, undefined, { signal })
    }
  } catch (error) {
    if (signal.aborted) throw failure('TIMEOUT', '等待 ComfyUI 超时或已取消，可在本机队列中查看任务。')
    throw error
  }
}

module.exports = { PROVIDER_ID, MODEL_ID, TIMEOUT_MS, readConfig, checkpointFingerprint, inspectWorkflow, changeConfig, isWorkflowId: workflows.modelId, references: workflows.references, withComfyUI, probe, snapshotParameters, generate }
