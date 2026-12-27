const { createHash } = require('node:crypto')
const { parseLocalMediaReference } = require('./media-postprocess.cjs')

const references = { image: 'referenceImages', audio: 'referenceAudios', video: 'referenceVideos' }
const outputClasses = new Map([
  ['SaveImage', 'image'], ['SaveVideo', 'video'], ['SaveWEBM', 'video'], ['VHS_VideoCombine', 'video'],
  ['SaveAudioMP3', 'audio'], ['SaveAudioAdvanced', 'audio'],
])
const loaders = new Map([
  ['LoadImage.image', 'image'], ['LoadImageMask.image', 'image'], ['LoadAudio.audio', 'audio'],
  ['LoadVideo.file', 'video'], ['VHS_LoadVideo.video', 'video'], ['VHS_LoadAudio.audio', 'audio'],
])
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validKey = key => /^[\w.: -]{1,100}$/u.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key)
const secret = /api[-_ ]?key|password|authorization|access[-_ ]?token|auth[-_ ]?token|secret|credential|bearer\s+[\w.-]+|sk-[\w-]{16,}/iu
const unsafeString = value => value.length > 32_768 || secret.test(value)
  || /[\0]|[a-z][\w+.-]*:\/\/|data:\w+\/|(?:^|[\s"'=])(?:~?[\\/]|[a-z]:[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/iu.test(value)
const modelId = value => typeof value === 'string' && /^local-comfyui-[a-f0-9]{24}$/u.test(value)
function check(ok, message, code = 'WORKFLOW') {
  if (!ok) throw Object.assign(new Error(message), { code: 'COMFYUI_' + code })
}

function readGraph(source) {
  check(typeof source === 'string' && Buffer.byteLength(source) <= 1_048_576, '工作流需要是 1 MiB 以内的 API JSON。')
  let value
  try { value = JSON.parse(source.trim()) } catch { check(false, '工作流 JSON 无法解析。') }
  const graph = record(value?.prompt) && !value.prompt.class_type ? value.prompt : value
  check(record(graph) && !Array.isArray(graph.nodes) && !Array.isArray(graph.links),
    '请从 ComfyUI 的文件菜单导出 API 格式工作流，普通画布 JSON 无法执行。')
  const ids = Object.keys(graph)
  check(ids.length > 0 && ids.length <= 256, '工作流应包含 1–256 个节点。')
  const outputs = []
  for (const id of ids) {
    const node = graph[id]
    check(validKey(id) && record(node) && record(node.inputs) && typeof node.class_type === 'string'
      && /^[\w\p{L}][\w\p{L}.(): +&-]{0,127}$/u.test(node.class_type), '请检查 API 工作流的节点编号、class_type 和 inputs。')
    const modality = outputClasses.get(node.class_type)
    if (modality) outputs.push({ id, modality, label: '#' + id + ' · ' + node.class_type })
  }
  check(outputs.length, '请添加可用的保存节点，例如 SaveImage、SaveVideo、SaveWEBM、VHS_VideoCombine 或 SaveAudioMP3。音频请导出 WAV 或 MP3。')
  return { graph, outputs }
}

function parse(source, outputId) {
  const { graph, outputs } = readGraph(source)
  const selected = outputId === undefined ? outputs[0] : outputs.find(o => o.id === outputId)
  check(selected, '请选择工作流的保存节点。')
  const subgraph = {}
  const visiting = new Set()
  function visit(id) {
    check(Object.hasOwn(graph, id) && !visiting.has(id), '工作流包含断开的连接或循环。')
    if (Object.hasOwn(subgraph, id)) return
    visiting.add(id)
    const { class_type: type, inputs } = graph[id]
    check(!secret.test(type) && !/^(?:.*(?:shellcommand|executescript|pythonexec|httprequest|webhook|openai|stabilityapi|load.*url))/iu.test(type),
      '本机工作流不支持外部服务或脚本执行节点。')
    check(id === selected.id || !outputClasses.has(type), '选定分支中包含其他保存节点，请拆分工作流。')
    check(Object.keys(inputs).length <= 128, '节点输入数量超出限制。')
    const copy = {}
    for (const [key, input] of Object.entries(inputs)) {
      check(validKey(key) && !secret.test(key) && !/^(?:key|auth|token|url|uri|endpoint|host|command|script|code|path|directory|.*_path|.*_url)$/iu.test(key),
        '节点 #' + id + ' 包含不允许的密钥、地址、脚本或路径参数。')
      if (Array.isArray(input)) {
        check(input.length === 2 && typeof input[0] === 'string' && Number.isSafeInteger(input[1]) && input[1] >= 0,
          '节点 #' + id + ' 的输入连接格式无效。')
        visit(input[0])
      } else {
        check(typeof input === 'boolean' || Number.isFinite(input) || (typeof input === 'string' && !unsafeString(input)),
          '节点 #' + id + ' 的输入包含无效值、地址、路径或凭据。')
      }
      copy[key] = input
    }
    if (Object.hasOwn(copy, 'batch_size')) {
      check(copy.batch_size === 1, '工作流每次仅返回一个结果，请设置 batch_size 为 1。')
    }
    if (id === selected.id) {
      copy.filename_prefix = 'VibePaper/output'
      if (type === 'VHS_VideoCombine') {
        check(copy.save_output === true && typeof copy.format === 'string' && /(?:mp4|webm)$/iu.test(copy.format),
          'VHS_VideoCombine 需要开启保存输出，并选择 MP4 或 WebM。')
      }
      if (type === 'SaveAudioAdvanced') check(['wav', 'mp3'].includes(copy.format), '音频保存节点请选择 WAV 或 MP3。')
      if (type === 'SaveVideo') check(['auto', 'mp4', 'webm', undefined].includes(copy.format), '视频保存节点请选择 MP4 或 WebM。')
    } else {
      check(!Object.hasOwn(copy, 'filename_prefix'), '选定分支中包含额外文件输出。')
    }
    subgraph[id] = { class_type: type, inputs: copy }
    visiting.delete(id)
  }
  visit(selected.id)
  const nodeTypes = [...new Set(Object.values(subgraph).map(node => node.class_type))]
  check(nodeTypes.length <= 80, '当前分支的节点类型超过 80 种。')
  return { graph: subgraph, outputId: selected.id, outputs, modality: selected.modality, nodeTypes }
}

function validate(field, value) {
  let valid
  if (field.kind === 'select') valid = field.choices.includes(value)
  else if (field.kind === 'boolean') valid = typeof value === 'boolean'
  else if (field.kind === 'text') valid = typeof value === 'string' && !unsafeString(value)
  else valid = (field.kind === 'integer' ? Number.isSafeInteger(value) : Number.isFinite(value))
    && (field.min === undefined || value >= field.min) && (field.max === undefined || value <= field.max)
  check(valid, '请检查 ' + field.label + ' 的值、范围或本机模型是否可用。', 'INPUT')
  return value
}

// The V3 API exports the selected combo key plus dotted child names such as format.codec.
function inputSchema(id, spec, values) {
  const fields = new Map()
  function expand(inputs, prefix) {
    for (const group of ['required', 'optional']) {
      for (const [name, def] of Object.entries(inputs?.[group] ?? {})) {
        const key = prefix + name
        const present = Object.hasOwn(values, key)
        check(group !== 'required' || present, '节点 #' + id + ' 缺少必填项 ' + key + '。')
        fields.set(key, def)
        if (present && def?.[0] === 'COMFY_DYNAMICCOMBO_V3') {
          const selected = def[1]?.options?.find(option => option.key === values[key])
          check(selected, '节点 #' + id + ' 不支持当前 ' + key + ' 选项。')
          expand(selected.inputs, key + '.')
        }
      }
    }
  }
  expand(spec, '')
  return fields
}

function fieldFor(nodeId, type, key, value, definition) {
  const [kind, options] = definition
  const choices = Array.isArray(kind) ? kind : kind === 'COMBO' ? options?.options : undefined
  const field = { id: nodeId + '.' + key, nodeId, key, label: '#' + nodeId + ' ' + type + ' · ' + key, value }
  if (Array.isArray(choices)) {
    field.kind = 'select'
    field.choices = choices.filter(v => Number.isFinite(v) || (typeof v === 'string' && v.length <= 512 && !unsafeString(v)))
  } else if (kind === 'FLOAT' || kind === 'INT') {
    field.kind = kind === 'INT' ? 'integer' : 'number'
    if (Number.isFinite(options?.min)) field.min = options.min
    if (Number.isFinite(options?.max)) field.max = Math.min(options.max, Number.MAX_SAFE_INTEGER)
    if (options?.step > 0 && Number.isFinite(options.step)) field.step = options.step
  } else if (kind === 'STRING') field.kind = 'text'
  else if (kind === 'BOOLEAN') field.kind = 'boolean'
  else return
  validate(field, value)
  return field
}

// Request definitions once per class. Never install nodes, download models, or submit during inspection.
async function analyze(source, outputId, getDefinition) {
  const parsed = parse(source, outputId)
  const { graph, nodeTypes } = parsed
  const definitions = new Map()
  for (let start = 0; start < nodeTypes.length; start += 4) {
    await Promise.all(nodeTypes.slice(start, start + 4).map(async type => {
      const info = await getDefinition(type)
      check(record(info?.input), '本机 ComfyUI 未安装节点 ' + type + '，请安装后重新检测。')
      check(!info.api_node && !info.is_api_node && !/^comfy_api_nodes\b/u.test(info.python_module ?? ''),
        '本机工作流不允许云端 API 节点 ' + type + '。')
      definitions.set(type, info)
    }))
  }
  const inputs = []
  const fields = []
  const positive = new Set()
  const negative = new Set()
  for (const [id, node] of Object.entries(graph)) {
    const type = node.class_type
    const info = definitions.get(type)
    check(!info.output_node || id === parsed.outputId, '分支包含其他输出节点 ' + type + '。')
    const schema = inputSchema(id, info.input, node.inputs)
    for (const [key, value] of Object.entries(node.inputs)) {
      const spec = schema.get(key)
      // VHS codec-specific options are exported alongside the declared inputs.
      check(Array.isArray(spec) || type === 'VHS_VideoCombine', '本机节点 #' + id + ' 不支持输入 ' + key + '。')
      if (Array.isArray(value)) {
        check(!loaders.has(type + '.' + key) && !spec?.[1]?.image_upload && !spec?.[1]?.audio_upload && !spec?.[1]?.video_upload,
          '素材输入只能绑定当前项目的文件。')
        const output = definitions.get(graph[value[0]].class_type).output
        check(!Array.isArray(output) || value[1] < output.length, '节点 #' + id + ' 的连接端口无效。')
        if (key === 'positive') positive.add(value[0])
        if (key === 'negative') negative.add(value[0])
        continue
      }
      const upload = spec?.[1]
      const kind = loaders.get(type + '.' + key) ?? (upload?.image_upload ? 'image' : upload?.audio_upload ? 'audio' : upload?.video_upload ? 'video' : undefined)
      if (kind) {
        const index = inputs.filter(i => i.kind === kind).length
        inputs.push({ id: id + '.' + key, nodeId: id, key, kind, index, label: '#' + id + ' ' + type + ' · ' + key })
        node.inputs[key] = ''
      } else if (spec && !['filename_prefix', 'batch_size', 'format', 'save_output'].includes(key)) {
        const field = fieldFor(id, type, key, value, spec)
        if (field) fields.push(field)
      }
    }
  }
  check(fields.length <= 256 && new Set(fields.map(f => f.id)).size === fields.length && inputs.length <= 16
    && JSON.stringify(fields).length <= 1_048_576, '工作流参数过多或映射重复，请简化所选分支。')
  const texts = fields.filter(f => f.kind === 'text' && /^(?:text|prompt|positive|positive_prompt|text_[lg]|string)$/iu.test(f.key))
  parsed.promptField = (texts.find(f => positive.has(f.nodeId)) ?? texts.find(f => !negative.has(f.nodeId)))?.id ?? ''
  return { ...parsed, fields, inputs }
}

function bindingId(endpoint, { graph, outputId, modality, promptField, promptInput, inputs, fields }) {
  const mapped = fields.map(f => [f.id, f.kind, f.nodeId, f.key])
  return 'local-comfyui-' + createHash('sha256').update(JSON.stringify({ endpoint, graph, outputId, modality, promptField, promptInput, inputs, mapped })).digest('hex').slice(0, 24)
}

function bind(endpoint, analyzed, options) {
  const { graph, outputId, modality } = analyzed
  const { promptField = analyzed.promptField, exposedFields, inputOrder = {} } = options
  const name = typeof options.name === 'string' && options.name.trim()
  check(options.trusted === true && name && name.length <= 64 && !unsafeString(name), '请填写工作流名称并确认信任当前分支。')
  check(promptField === '' || analyzed.fields.some(f => f.kind === 'text' && f.id === promptField), '提示词映射无效。')
  check(!exposedFields || (Array.isArray(exposedFields) && exposedFields.every(id => analyzed.fields.some(f => f.id === id))),
    '工作流参数映射无效。')
  const fields = analyzed.fields.filter(f => f.id !== promptField && (!exposedFields || exposedFields.includes(f.id)))
  check(record(inputOrder) && Object.keys(inputOrder).every(key => analyzed.inputs.some(i => i.id === key)), '素材顺序无效。')
  const inputs = analyzed.inputs.map(i => ({ ...i, index: inputOrder[i.id] ?? i.index }))
  for (const kind of Object.keys(references)) {
    const indices = inputs.filter(i => i.kind === kind).map(i => i.index)
    check(new Set(indices).size === indices.length && indices.every(i => Number.isSafeInteger(i) && i >= 0 && i < indices.length),
      '同类素材的连线序号需要逐一对应，不能重复。')
  }
  const prompt = analyzed.fields.find(f => f.id === promptField)
  const workflow = { name, graph, outputId, modality, promptField, inputs, fields,
    ...(prompt ? { promptInput: { nodeId: prompt.nodeId, key: prompt.key } } : {}) }
  return { ...workflow, id: bindingId(endpoint, workflow) }
}

function model(workflow) {
  const { id, name, modality, promptField, fields, inputs } = workflow
  const inputModes = [...new Set([...(promptField ? ['text'] : []), ...inputs.map(i => i.kind)])]
  return {
    id, name: id, displayName: name, apiModelId: id, providerId: 'comfyui', providerType: 'local',
    modelType: modality, implemented: true, enabled: true, inputModes, defaults: {},
    constraints: { maximumOutputs: 1, maximumReferences: inputs.length, comfyWorkflow: { promptField, inputs, fields } },
  }
}

function snapshot(input, workflow, revision) {
  check(workflow && workflow.modality === input.modality && input.modelId === workflow.id,
    '此工作流未启用或输出类型不匹配，请重新选择。', 'DISABLED')
  const params = input.parameters ?? {}
  const values = params.workflowParameters ?? {}
  check(record(values) && Object.keys(values).every(key => workflow.fields.some(f => f.id === key))
    && Object.keys(params).every(key => ['referenceImages', 'referenceVideos', 'referenceAudios', 'firstFrameUrl',
      'workflowParameters', 'count', 'prompt', 'comfyuiRevision'].includes(key))
    && (params.count === undefined || params.count === 1), '工作流只接受已开放的参数，每次生成一个结果。', 'INPUT')
  const workflowParameters = Object.fromEntries(workflow.fields.map(f =>
    [f.id, validate(f, Object.hasOwn(values, f.id) ? values[f.id] : f.value)]))
  const prompt = workflow.promptField ? input.prompt : ''
  check(typeof prompt === 'string' && (!workflow.promptField || prompt.trim()) && !unsafeString(prompt), '请检查工作流提示词，不能包含外部地址、绝对路径或凭据。', 'INPUT')
  const result = { prompt, workflowParameters, comfyuiRevision: revision, count: 1 }
  for (const [kind, key] of Object.entries(references)) {
    const count = workflow.inputs.filter(i => i.kind === kind).length
    const refs = params[key] ?? (kind === 'image' && params.firstFrameUrl ? [params.firstFrameUrl] : [])
    if (kind === 'image' && params.firstFrameUrl) check(refs[0] === params.firstFrameUrl, '素材输入与首帧不一致。', 'INPUT')
    check(Array.isArray(refs) && refs.length === count && refs.every(ref => parseLocalMediaReference(ref)),
      '请按工作流输入连接 ' + count + ' 个当前项目内的' + ({ image: '图片', video: '视频', audio: '音频' })[kind] + '素材。', 'INPUT')
    if (count) result[key] = refs
  }
  return result
}

function prepare(job) {
  const { workflow, taskId, parameters } = job
  check(workflow && workflow.id === bindingId(job.endpoint, workflow), '工作流绑定已失效，请重新导入。')
  const params = snapshot(job, workflow, parameters.comfyuiRevision)
  const graph = structuredClone(workflow.graph)
  for (const field of workflow.fields) graph[field.nodeId].inputs[field.key] = params.workflowParameters[field.id]
  if (workflow.promptField) {
    const { nodeId, key } = workflow.promptInput
    graph[nodeId].inputs[key] = params.prompt
  }
  graph[workflow.outputId].inputs.filename_prefix = 'VibePaper/' + taskId
  return graph
}

module.exports = { references, modelId, readGraph, analyze, bind, model, snapshot, prepare, bindingId }
