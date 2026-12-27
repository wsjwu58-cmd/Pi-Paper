const fs = require('node:fs/promises')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')

const types = ['text', 'image', 'video', 'audio', 'compose']
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const label = value => typeof value === 'string' && value.trim().length > 0
const paramsOf = node => node.data.params ?? node.data.node?.params ?? {}

// Pure snapshot validation. No package lookup during project reads or saves.
function normalizeCustomNode(value, type) {
  const snapshot = value?.fallbackSnapshot
  if (!record(value) || value.schemaVersion !== 1 || !types.includes(type) || value.baseType !== type ||
      ![value.extensionId, value.nodeTypeId, value.title].every(label) ||
      !record(value.schema) || !record(value.values) || !record(value.ports) ||
      !record(snapshot) || !label(snapshot.capturedAt) || !Number.isFinite(Date.parse(snapshot.capturedAt)) ||
      typeof snapshot.summary !== 'string' || (snapshot.outputAssetId != null && !label(snapshot.outputAssetId)) ||
      (snapshot.outputText != null && typeof snapshot.outputText !== 'string')) throw new Error('INVALID_CUSTOM_NODE')
  for (const list of [value.ports.inputs, value.ports.outputs]) {
    if (!Array.isArray(list) || list.some(port => !label(port?.id) || !types.includes(port.type)
      || (port.title != null && typeof port.title !== 'string')
      || (port.multiple != null && typeof port.multiple !== 'boolean') || (port.required != null && typeof port.required !== 'boolean'))
      || new Set(list.map(port => port.id)).size !== list.length) throw new Error('INVALID_CUSTOM_PORT')
  }
  return { ...value, fallbackSnapshot: { outputAssetId: null, outputText: null, ...snapshot } }
}

function inputPort(ports, sourceType, handle, used) {
  const named = handle && handle !== 'input'
  const matches = ports.filter(port => port.type === sourceType && (!named || port.id === handle))
  const port = matches.find(port => !used.has(port.id)) ?? matches.find(port => port.multiple)
  if (!port && (ports.length || (named && handle !== sourceType))) throw new Error('INCOMPATIBLE_CUSTOM_PORT')
  return port
}

async function collectInputs(core, canvas, node, ports) {
  const inputs = Object.create(null)
  const used = new Set()
  for (const edge of canvas.edges) {
    if (edge.target !== node.id || edge.data?.valid === false || edge.data?.edge?.valid === false) continue
    const source = canvas.nodes.find(item => item.id === edge.source)
    if (!source) throw new Error('CUSTOM_INPUT_MISSING')
    const params = paramsOf(source)
    const port = inputPort(ports, source.type, edge.targetHandle ?? edge.data?.edge?.targetPort, used)
    const key = port?.id ?? source.type
    const output = source.data.output ?? source.data.node?.output
    const prompt = params.prompt ?? source.data.prompt ?? source.data.node?.prompt
    const item = { nodeId: source.id, baseType: source.type, prompt }
    if (source.type === 'text') {
      item.text = [params.lastOutputText, output?.text, params.text, params.content, prompt].find(label) ?? ''
      item.content = item.text
    } else {
      const url = params.lastOutputUrl || output?.url || params.url
      const task = /^vibe:\/\/app\/tasks\/([^/]+)\/output(?:\?index=(\d+))?$/.exec(url)
      if (task) {
        Object.assign(item, await core.request('task:resolve-output-preview',
          { projectId: canvas.projectId, taskId: task[1], outputIndex: Number(task[2] ?? 0) }))
      } else {
        item.assetId = /^vibe:\/\/app\/assets\/([^/?]+)/.exec(url)?.[1] ?? params.assetId ?? source.data.assetId ?? output?.assetId
        Object.assign(item, await core.request('asset:resolve', { assetId: item.assetId }))
      }
      await fs.access(item.filePath, fs.constants.R_OK)
      item.url = task ? url : 'vibe://app/assets/' + item.assetId
    }
    if (port?.multiple) (inputs[key] ??= []).push(item)
    else if (used.has(key)) inputs[key] = [inputs[key], item].flat()
    else inputs[key] = item
    used.add(key)
  }
  for (const port of ports) if (port.required && !used.has(port.id)) throw new Error('缺少输入端口 ' + port.id)
  return inputs
}

async function importAssetFile(core, projectId, sourcePath, assetKind = 'local', filename) {
  if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath) || !(await fs.lstat(sourcePath)).isFile()) throw new Error('INVALID_OUTPUT_FILE')
  await fs.access(sourcePath, fs.constants.R_OK)
  const asset = await core.request('asset:import', { projectId, sourcePath, assetKind })
  if (label(filename)) await core.request('asset:rename', { projectId, assetId: asset.assetId, name: path.basename(filename) })
  return asset
}

async function executeExtensionNode({ core, extensionHostManager, directory, send, signal, timeoutMs = 1_020_000, check },
  { projectId, canvasId, nodeId, expectedVersion }) {
  const scope = { projectId, canvasId }
  const canvas = await core.request('canvas:load', scope)
  if (canvas.version !== expectedVersion) throw new Error('CANVAS_VERSION_CONFLICT')
  const node = canvas.nodes.find(item => item.id === nodeId)
  if (!node) throw new Error('NODE_NOT_FOUND')
  const params = paramsOf(node)
  const custom = normalizeCustomNode(params.customNode, node.type)
  const { extensionId, nodeTypeId: id, values, ports } = custom
  const snapshot = await extensionHostManager.getSnapshot(directory)
  const definition = snapshot.nodeTypes.find(item => item.extensionId === extensionId && item.id === id)
  if (!definition || definition.baseType !== node.type || !isDeepStrictEqual(definition.ports, ports)
      || !isDeepStrictEqual(definition.schema, custom.schema)) throw new Error('扩展不可用或节点定义已变更，请重新创建节点。')
  const inputs = await collectInputs(core, canvas, node, ports.inputs)
  await check?.()
  const result = await extensionHostManager.executeNode({ extensionId, id, nodeId, expectedVersion, inputs, params: values },
    { directory, snapshot, signal, timeoutMs })
  await check?.()
  const text = typeof result === 'string' ? result : result?.outputText
  const previous = await core.request('canvas:load', scope)
  if (previous.version !== expectedVersion) throw new Error('CANVAS_VERSION_CONFLICT')
  const next = { ...params, customNode: custom }
  const fallback = custom.fallbackSnapshot = { capturedAt: new Date().toISOString(),
    summary: label(result?.summary) ? result.summary : custom.title, outputText: null, outputAssetId: null }
  const patch = { params: next, status: 'succeeded', execStatus: 'succeeded', stale: false }
  if (typeof text === 'string') {
    next.lastOutputText = next.text = fallback.outputText = text
    patch.output = { text }
  } else {
    const kind = node.type === 'compose' ? 'video' : node.type
    const assetId = result?.outputFilePath
      ? (await importAssetFile(core, projectId, result.outputFilePath, kind, result.filename)).assetId
      : result?.outputAssetId
    if (!label(assetId)) throw new Error('INVALID_EXTENSION_RESULT')
    const asset = await core.request('asset:resolve', { assetId })
    await fs.access(asset.filePath, fs.constants.R_OK)
    if (!asset.mimeType.startsWith(kind + '/')) throw new Error('CUSTOM_OUTPUT_TYPE_MISMATCH')
    next.assetId = patch.assetId = fallback.outputAssetId = assetId
    const url = next.lastOutputUrl = next.url = patch.url = 'vibe://app/assets/' + assetId
    patch.output = { assetId, url, mimeType: asset.mimeType }
  }
  Object.assign(node.data, patch)
  if (node.data.node) Object.assign(node.data.node, patch)
  await check?.()
  const { version } = await core.request('canvas:save', { ...scope, expectedVersion, nodes: canvas.nodes, edges: canvas.edges })
  send?.('changed', { ...scope, canvasChanged: true, previous, version })
  const saved = await core.request('canvas:load', scope)
  return { version: saved.version, node: saved.nodes.find(item => item.id === nodeId), canvas: saved }
}

module.exports = { executeExtensionNode, normalizeCustomNode, inputPort, importAssetFile }
