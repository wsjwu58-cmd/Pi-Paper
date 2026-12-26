const { createJiti } = require('jiti')
const api = require('@vibepaper/extension-api')
const { cloudDeclaration } = require('../../pi-main/packages/ai/src/media/extension-cloud.ts')
const { inspectExtension } = require('./extension-discovery.cjs')

const typebox = require('typebox')
const virtualModules = {
  typebox,
  'typebox/value': require('typebox/value'),
  'typebox/compile': require('typebox/compile'),
  '@sinclair/typebox': typebox,
  '@vibepaper/extension-api': api,
}

const registrations = {
  registerTool: ['tools', 'invokeTool'],
  registerNodeType: ['nodeTypes', 'executeNode'],
  registerCanvasCommand: ['canvasCommands', 'executeCommand'],
  registerExporter: ['exporters', 'executeExporter'],
  registerMediaProvider: ['mediaProviders', 'invokeMediaProvider'],
  registerCloudProvider: ['cloudProviders'],
  registerMediaProcessor: ['mediaProcessors', 'invokeMediaProcessor'],
  registerPanel: ['panels'],
}
const handlers = new Map()
const active = new Map()
const callbacks = new Map()
let sequence = 0
let projectDir

function registry(extensionId) {
  const functions = new Map()
  const descriptors = { hooks: [] }
  const vp = {
    on(event, handler) {
      if (!api.lifecycleEvents.includes(event) || typeof handler !== 'function') throw new Error('Invalid lifecycle hook')
      const id = event + ':' + descriptors.hooks.length
      descriptors.hooks.push({ extensionId, event, id })
      functions.set('invokeHook:' + id, handler)
    },
  }
  for (const [method, [group, operation]] of Object.entries(registrations)) {
    const items = descriptors[group] = []
    vp[method] = ({ execute, ...metadata }) => {
      const key = group === 'tools' ? 'name' : 'id'
      const item = JSON.parse(JSON.stringify(metadata))
      const id = item?.[key]
      if (group === 'cloudProviders') {
        if (execute !== undefined) throw new Error('registerCloudProvider accepts data only')
        cloudDeclaration(item)
      }
      if (typeof id !== 'string' || !id.trim() || items.some(other => other[key] === id)) {
        throw new Error('Invalid or duplicate ' + group + ' identifier')
      }
      if (group !== 'tools' && (typeof item.title !== 'string' || !item.title.trim() ||
          (item.description != null && typeof item.description !== 'string'))) {
        const hint = typeof item.name === 'string' && !item.title ? ' (use "title" instead of "name")' : ''
        throw new Error('Missing or invalid title for ' + id + hint)
      }
      if (group === 'mediaProviders' && (extensionId.length > 150 || id.length > 200 || !Array.isArray(item.kinds) || !item.kinds.length ||
          item.kinds.some(kind => !['image', 'video', 'audio'].includes(kind)))) {
        throw new Error('Invalid media provider "' + id + '": kinds must be a non-empty array of "image" | "video" | "audio"')
      }
      if (group === 'nodeTypes') {
        if (!api.baseTypes.includes(item.baseType)) {
          throw new Error('Invalid node type "' + id + '": baseType must be one of ' + api.baseTypes.join(' | ') + ' (got ' + JSON.stringify(item.baseType) + ')')
        }
        if (!item.schema || typeof item.schema !== 'object' || Array.isArray(item.schema)) {
          throw new Error('Invalid node type "' + id + '": schema must be a TypeBox Type.Object(...) or JSON Schema object')
        }
        if (typeof item.category !== 'string' || !item.category.trim()) item.category = '扩展'
        if (typeof item.description !== 'string') item.description = item.title
        if (!item.ports || typeof item.ports !== 'object' || Array.isArray(item.ports)) {
          throw new Error('Invalid node type "' + id + '": ports must be { inputs: PortDef[], outputs: PortDef[] }')
        }
        if (item.ports.outputs === undefined) item.ports.outputs = [{ id: item.baseType, type: item.baseType }]
        for (const side of ['inputs', 'outputs']) {
          const list = item.ports[side]
          if (!Array.isArray(list)) {
            throw new Error('Invalid node type "' + id + '": ports.' + side + ' must be an array of { id, type, title?, required?, multiple? }')
          }
          const seen = new Set()
          for (let index = 0; index < list.length; index++) {
            const port = list[index]
            if (!port || typeof port !== 'object' || typeof port.id !== 'string' || !port.id.trim()) {
              throw new Error('Invalid node type "' + id + '": ports.' + side + '[' + index + '].id must be a non-empty string')
            }
            if (!api.baseTypes.includes(port.type)) {
              const acceptsHint = port.accepts !== undefined ? ' (use single "type" string instead of "accepts")' : ''
              throw new Error('Invalid node type "' + id + '": ports.' + side + '[' + index + '] ("' + port.id + '").type must be one of ' + api.baseTypes.join(' | ') + acceptsHint)
            }
            if (port.title != null && typeof port.title !== 'string') {
              throw new Error('Invalid node type "' + id + '": ports.' + side + '[' + index + '] ("' + port.id + '").title must be a string')
            }
            if (port.required != null && typeof port.required !== 'boolean') {
              throw new Error('Invalid node type "' + id + '": ports.' + side + '[' + index + '] ("' + port.id + '").required must be a boolean')
            }
            if (port.multiple != null && typeof port.multiple !== 'boolean') {
              throw new Error('Invalid node type "' + id + '": ports.' + side + '[' + index + '] ("' + port.id + '").multiple must be a boolean')
            }
            if (seen.has(port.id)) {
              throw new Error('Invalid node type "' + id + '": duplicate port id "' + port.id + '" in ports.' + side)
            }
            seen.add(port.id)
          }
        }
      }
      if (operation) {
        if (typeof execute !== 'function') throw new Error('Missing execute for ' + id)
        if (group === 'nodeTypes') {
          const run = execute
          execute = ctx => {
            if (!virtualModules['typebox/value'].Value.Check(item.schema, ctx.params)) throw new Error('节点参数不符合扩展定义。')
            return run(ctx)
          }
        }
        functions.set(operation + ':' + id, execute)
      }
      items.push({ ...item, extensionId })
    }
  }
  return { vp, functions, descriptors }
}

async function load({ extensions, projectDirectory }) {
  projectDir = projectDirectory
  const snapshot = { ...registry(null).descriptors, diagnostics: [] }
  for (const { extensionId, canonicalPath, digest, scope, status } of extensions) {
    try {
      if (status !== 'trusted') throw new Error('Extension not trusted')
      const found = await inspectExtension(canonicalPath, scope)
      if (found?.item.digest !== digest || found.item.extensionId !== extensionId ||
          found.item.canonicalPath !== canonicalPath) throw new Error('Extension changed before load')
      const { vp, functions, descriptors } = registry(extensionId)
      const jiti = createJiti(__filename, { virtualModules, tryNative: false, moduleCache: false, fsCache: false })
      for (const [index, filename] of found.item.entries.entries()) {
        const loaded = await jiti.evalModule(found.sources[index].toString('utf8'), {
          filename, async: true, forceTranspile: true,
        })
        const factory = loaded?.default ?? loaded
        if (typeof factory !== 'function') throw new Error('Expected a default extension factory: ' + filename)
        await factory(vp)
      }
      // Commit the package as a unit, including all of its entry points.
      handlers.set(extensionId, functions)
      for (const [group, items] of Object.entries(descriptors)) snapshot[group].push(...items)
    } catch (error) {
      snapshot.diagnostics.push({ extensionId, path: canonicalPath, message: String(error?.message ?? error) })
    }
  }
  return snapshot
}

function context(requestId, extensionId, signal) {
  const ctx = { projectDir, extensionId, signal }
  for (const [service, methods] of Object.entries(api.hostMethods)) {
    ctx[service] = {}
    for (const method of methods) {
      ctx[service][method] = (...args) => new Promise((resolve, reject) => {
        signal.throwIfAborted()
        if (!active.has(requestId)) throw new Error('Extension request ended')
        const id = ++sequence
        callbacks.set(id, { resolve, reject, requestId })
        process.send({ type: 'host', id, requestId, service, method, args })
      })
    }
  }
  return ctx
}

async function dispatch({ id, method, payload }, signal) {
  if (method === 'ping') return 'pong'
  if (method === 'shutdown') return true
  if (method === 'load') return load(payload)
  const { extensionId, params = {}, inputs = {} } = payload
  const key = method === 'invokeTool' ? payload.name : payload.id
  const execute = handlers.get(extensionId)?.get(method + ':' + key)
  if (!execute) throw new Error('Unknown extension contribution: ' + key)
  const ctx = context(id, extensionId, signal)
  if (method === 'executeNode') return execute({ ...ctx, nodeId: payload.nodeId, params, inputs })
  return execute(params, ctx)
}

process.on('disconnect', () => process.exit(0))
process.on('message', async message => {
  const { type, id } = message
  if (type === 'hostResult') {
    const pending = callbacks.get(id)
    callbacks.delete(id)
    if (message.error) pending?.reject(new Error(message.error))
    else pending?.resolve(message.result)
    return
  }
  if (type === 'cancel') {
    active.get(id)?.abort()
    return
  }
  if (type !== 'request') return
  const controller = new AbortController()
  active.set(id, controller)
  try {
    const result = await dispatch(message, controller.signal)
    process.send({ type: 'response', id, result }, () => {
      if (message.method === 'shutdown') process.exit(0)
    })
  } catch (error) {
    process.send({ type: 'response', id, error: String(error?.message || error) })
  } finally {
    active.delete(id)
    for (const [key, pending] of callbacks) {
      if (pending.requestId !== id) continue
      callbacks.delete(key)
      pending.reject(new Error('Extension request ended'))
    }
  }
})
