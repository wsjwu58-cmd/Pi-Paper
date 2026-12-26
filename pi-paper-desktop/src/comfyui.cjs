const http = require('node:http')
const { createHash } = require('node:crypto')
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
  if (!settings.comfyui) return { revision, endpoint: DEFAULT_ENDPOINT, checkpoint: '' }
  const { endpoint, checkpoint } = settings.comfyui
  if (!isCheckpoint(checkpoint)) throw failure('INVALID', 'ComfyUI 模型名称无效。')
  return { revision, endpoint: normalizeEndpoint(endpoint), checkpoint }
}

function withComfyUI(registry, settings) {
  const { revision, endpoint, checkpoint } = readConfig(settings)
  const enabled = Boolean(checkpoint)
  const provider = {
    id: PROVIDER_ID, name: 'ComfyUI', providerType: 'local', revision, baseUrl: endpoint,
    modalities: ['image'], configured: enabled, credentialFields: [], checkpoint, timeoutSeconds: TIMEOUT_MS / 1000,
    enabledModelIds: enabled ? [MODEL_ID] : [], defaultModelIds: {},
  }
  const model = {
    id: MODEL_ID, name: MODEL_ID, displayName: 'ComfyUI', providerId: PROVIDER_ID, providerType: 'local',
    apiModelId: MODEL_ID, modelType: 'image', inputModes: ['text'], implemented: true, enabled,
    defaults: { ratio: '1:1', size: '512', count: 1 },
    constraints: { acceptedSizes: ['512', '1K'], acceptedAspectRatios: Object.keys(dimensions), maximumReferences: 0, maximumOutputs: 1 },
  }
  return { ...registry, providers: [...registry.providers, provider], models: [...registry.models, model] }
}

async function request(endpoint, path, signal, { body, binary = false } = {}) {
  const limit = binary ? 32 * 1024 * 1024 : 4 * 1024 * 1024
  const response = await new Promise((resolve, reject) => {
    const req = http.request(normalizeEndpoint(endpoint) + path, {
      method: body ? 'POST' : 'GET', signal, agent: false,
      headers: body ? { 'Content-Type': 'application/json' } : {},
    }, resolve)
    req.on('error', () => reject(failure('CONNECTION', '无法连接 ComfyUI，请确认本机服务已启动并检查端口。')))
    req.end(body ? JSON.stringify(body) : undefined)
  })
  // node:http never follows redirects. Reject error pages and boundedly consume the response.
  if (response.statusCode !== 200) {
    response.destroy()
    throw failure('HTTP', 'ComfyUI 请求失败（HTTP ' + response.statusCode + '），请检查模型和工作流。')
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

async function probe(endpoint, parentSignal) {
  endpoint = normalizeEndpoint(endpoint)
  const timeout = AbortSignal.timeout(8000)
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout
  const stats = await request(endpoint, '/system_stats', signal)
  if (!stats?.system || !Array.isArray(stats.devices)) throw failure('RESPONSE', '此地址没有返回 ComfyUI 系统信息。')
  const info = await request(endpoint, '/object_info/CheckpointLoaderSimple', signal)
  const [type, options] = info?.CheckpointLoaderSimple?.input?.required?.ckpt_name ?? []
  const names = Array.isArray(type) ? type : options?.options
  if (!Array.isArray(names)) throw failure('RESPONSE', '无法读取 ComfyUI 的 checkpoint 列表。')
  return { endpoint, checkpoints: [...new Set(names.filter(isCheckpoint))] }
}

function snapshotParameters(input, config) {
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
  return { prompt: text, negativePrompt: negative, seed, ratio, size, count: 1, comfyuiRevision: config.revision }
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

async function generate(job, checkpoint, signal = AbortSignal.timeout(TIMEOUT_MS)) {
  const { endpoint, checkpointName, parameters, taskId } = job
  if (job.providerId !== PROVIDER_ID || job.modelId !== MODEL_ID || job.providerType !== 'local' || job.modality !== 'image'
    || !isCheckpoint(checkpointName) || typeof checkpoint !== 'function' || !job.prompt?.trim()) {
    throw failure('INPUT', 'ComfyUI 任务参数无效。')
  }
  normalizeEndpoint(endpoint)
  const params = snapshotParameters(job, { checkpoint: checkpointName, revision: parameters.comfyuiRevision })
  let id = job.remoteTaskId
  const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/u.test(value)
  try {
    if (id === undefined) {
      // Check reachability before persisting the uncertain-submission boundary.
      const info = await probe(endpoint, signal)
      if (!info.checkpoints.includes(checkpointName)) throw failure('CHECKPOINT', '本机模型已变更，请在 API 配置中重新选择。')
      signal.throwIfAborted()
      await checkpoint({ phase: 'submitting' })
      const result = await request(endpoint, '/prompt', signal, { body: { client_id: taskId, prompt: buildWorkflow(taskId, checkpointName, params) } })
      id = result?.prompt_id
      if (!validId(id)) throw failure('RESPONSE', 'ComfyUI 没有返回有效的任务标识，请在本机队列中核实。')
      await checkpoint({ phase: 'submitted', remoteTaskId: id })
    }
    if (!validId(id)) throw failure('INPUT', 'ComfyUI 任务标识无效。')
    for (;;) {
      const entry = (await request(endpoint, '/history/' + id, signal))?.[id]
      if (entry) {
        if (entry.status?.status_str === 'error') throw failure('EXECUTION', 'ComfyUI 生成失败，请检查本机工作流、模型和显存。')
        const file = entry.outputs?.['9']?.images?.[0]
        if (file?.type !== 'output' || file.subfolder !== 'VibePaper' || typeof file.filename !== 'string'
          || !file.filename.startsWith(taskId) || !/^[\w.-]+\.png$/iu.test(file.filename)) {
          throw failure('OUTPUT', 'ComfyUI 未返回与本任务匹配的 PNG 图片。')
        }
        const query = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder, type: 'output' })
        return await request(endpoint, '/view?' + query, signal, { binary: true })
      }
      await delay(1000, undefined, { signal })
    }
  } catch (error) {
    if (signal.aborted) throw failure('TIMEOUT', '等待 ComfyUI 超时或已取消，可在本机队列中查看任务。')
    throw error
  }
}

module.exports = { PROVIDER_ID, MODEL_ID, TIMEOUT_MS, readConfig, withComfyUI, probe, snapshotParameters, generate }
