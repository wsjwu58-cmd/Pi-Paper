const { EDGE_COMPATIBLE_TARGET_TYPES } = require('./canvas-edge-types.cjs')
const { executeExtensionNode } = require('./extension-node-runtime.cjs')
const { extensionList } = require('./extension-ipc.cjs')

const commands = {
  command: ['canvasCommands', 'executeCommand'],
  exporter: ['exporters', 'executeExporter'],
  processor: ['mediaProcessors', 'invokeMediaProcessor'],
}

// Return only a short plugin diagnostic. Never send stack traces, provider
// credentials, or the paths supplied by the host into a model transcript.
function executionMessage(message) {
  return message.split(/[\r\n]/, 1)[0].slice(0, 1024)
    .replace(/(?:authorization|bearer|api[ _-]?key|access[ _-]?key|token|secret|password|credential|cookie)\b.*|(?:sk-|ghp_|eyJ)[\w.-]+/gi, '[redacted]')
    .replace(/(?:file:|https?:|[A-Za-z]:)?[\\/][^\r\n]*/gi, '[path]')
    .trim() || 'EXTENSION_EXECUTION_FAILED'
}

async function executeAgentExtension({
  action, input, projectId, canvasId, operationKey, directory, extensionHostManager, core, barrier, trackApply,
  check, send, signal,
}) {
  const { validateExtensionAction, placeExtensionNodes, resolveContribution } = require('../dist/creator-runtime.cjs')
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Number.isSafeInteger(input.expectedVersion)) {
    throw new Error('INVALID_INPUT')
  }
  const { expectedVersion, ...args } = input
  validateExtensionAction(action, args)
  const scope = { projectId, canvasId }
  await check()
  if (action === 'ext_run_node') {
    const { nodeId } = args
    try {
      const { node, version } = await executeExtensionNode({
        core, extensionHostManager, directory, send, check, signal, timeoutMs: 300_000,
      }, { ...scope, expectedVersion, nodeId })
      const output = (node?.data.params ?? node?.data.node?.params)?.customNode?.fallbackSnapshot
      if (!output || version !== expectedVersion + 1) throw new Error('OPERATION_UNCERTAIN')
      return { status: 'succeeded', nodeId, canvasVersion: version, outputAssetId: output.outputAssetId,
        outputText: output.outputText, summary: output.summary }
    } catch (error) {
      await check()
      if (error.code === 'EXTENSION_EXECUTION_FAILED') {
        return { status: 'failed', nodeId, errorMessage: executionMessage(error.message) }
      }
      if (error.message === 'Extension trust expired') throw new Error('EXTENSION_NOT_TRUSTED')
      throw error
    }
  }

  const snapshot = await extensionHostManager.getSnapshot(directory)
  // Only contributions still matching both the loaded and the on-disk digest
  // are eligible. Selection by bare ID must never choose an arbitrary package.
  const { contributions } = await extensionList(extensionHostManager, directory)
  const checkSnapshot = async () => {
    await check()
    if (extensionHostManager.peekSnapshot(directory) !== snapshot) throw new Error('EXTENSION_CHANGED')
  }
  await checkSnapshot()
  if (action === 'ext_place_nodes') {
    return barrier({ ...scope, expectedVersion }, async version => {
      const previous = await core.request('canvas:load', scope)
      if (previous.version !== version || version !== expectedVersion) throw new Error('CANVAS_VERSION_CONFLICT')
      const { nodes, edges, receipt, movedIds } = placeExtensionNodes(previous, contributions.nodeTypes, args.nodes, operationKey)
      const changed = new Set([...receipt.edgeIds, ...movedIds])
      const changedEdges = edges.filter(edge => changed.has(edge.id))
      const types = new Map(nodes.map(node => [node.id, node.type]))
      for (const edge of changedEdges) {
        if (!EDGE_COMPATIBLE_TARGET_TYPES[types.get(edge.source)]?.has(types.get(edge.target))) {
          throw new Error('INCOMPATIBLE_CUSTOM_PORT')
        }
      }
      await checkSnapshot()
      const current = await extensionHostManager.discover(directory)
      for (const { extensionId } of receipt.placedNodes) {
        const loaded = snapshot.extensions.find(item => item.extensionId === extensionId)
        if (!current.extensions.some(item => item.extensionId === extensionId && item.status === 'trusted'
          && item.digest === loaded?.digest && item.canonicalPath === loaded.canonicalPath)) throw new Error('EXTENSION_NOT_TRUSTED')
      }
      await checkSnapshot()
      trackApply(operationKey, receipt.placedNodes.length)
      const saved = await core.request('canvas:save', { ...scope, expectedVersion, idempotencyKey: operationKey, nodes, edges })
      const actual = await core.request('canvas:load', scope)
      if (actual.version !== saved.version || receipt.placedNodes.some(placed => !actual.nodes.some(node => {
        const custom = (node.data.params ?? node.data.node?.params)?.customNode
        return node.id === placed.nodeId && node.type === placed.baseType && custom?.extensionId === placed.extensionId
          && custom.nodeTypeId === placed.nodeTypeId
      })) || changedEdges.some(edge => !actual.edges.some(item => item.id === edge.id && item.source === edge.source
        && item.target === edge.target && item.targetHandle === edge.targetHandle && item.data?.edge?.valid === true))) {
        throw new Error('OPERATION_UNCERTAIN')
      }
      send('changed', { ...scope, canvasChanged: true, previous, version: saved.version })
      return { ...receipt, canvasVersion: saved.version }
    })
  }

  const { kind = 'command', commandId, selectedNodeIds = [], params = {} } = args
  const [group, method] = commands[kind]
  const definition = resolveContribution(contributions[group], commandId, args.extensionId, 'UNKNOWN_EXTENSION_COMMAND')
  const canvas = await core.request('canvas:load', scope)
  if (canvas.version !== expectedVersion) throw new Error('CANVAS_VERSION_CONFLICT')
  const nodeIds = new Set(canvas.nodes.map(node => node.id))
  if ((definition.scope === 'selection' && !selectedNodeIds.length) || selectedNodeIds.some(id => !nodeIds.has(id))
    || new Set(selectedNodeIds).size !== selectedNodeIds.length) throw new Error('INVALID_SELECTION')
  await checkSnapshot()
  const { extensionId } = definition
  const result = await extensionHostManager[method]({ extensionId, id: commandId, params: { ...params, selectedNodeIds } },
    { directory, snapshot, selectedNodeIds, signal, timeoutMs: 300_000 })
  await check()
  const latest = await core.request('canvas:load', scope)
  return { status: 'succeeded', extensionId, commandId, kind, canvasVersion: latest.version, result: result ?? null }
}

module.exports = { executeAgentExtension }
