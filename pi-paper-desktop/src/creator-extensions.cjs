const fs = require('node:fs/promises')
const { constants } = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')

const LIMIT = 512 * 1024
const groups = ['tools', 'hooks', 'nodeTypes', 'canvasCommands', 'exporters', 'mediaProviders', 'cloudProviders', 'mediaProcessors', 'panels']

function invalidPath() { throw new Error('EXTENSION_PATH_INVALID') }

const directoryName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/
function segments(relativePath, deleting = false) {
  if (typeof relativePath !== 'string' || relativePath.length > 256) invalidPath()
  const parts = relativePath.split('/')
  const leaf = parts.at(-1)
  const packageDoc = (parts.length === 2 && leaf === 'README.md')
    || (parts.length === 4 && parts[1] === 'skills' && leaf === 'SKILL.md')
  if (parts.length > 24 || parts.some(part => /^(?:node_modules|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
    || parts.slice(0, -1).some(part => !directoryName.test(part))
    || !(packageDoc || /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.(?:ts|js|mjs|cjs)$/.test(leaf)
      || (parts.length > 1 && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.(?:json|html|css)$/.test(leaf))
      || (deleting && parts.length === 1 && directoryName.test(leaf)))) invalidPath()
  return parts
}

async function checkPath(directory, parts, create = false, deleting = false) {
  let parent = directory
  for (const part of ['', '.vibepaper', 'extensions', ...parts.slice(0, -1)]) {
    parent = path.join(parent, part)
    if (part && create) await fs.mkdir(parent).catch(error => { if (error.code !== 'EEXIST') throw error })
    const stat = await fs.lstat(parent)
    if (!stat.isDirectory() || stat.isSymbolicLink()) invalidPath()
  }
  const filename = path.join(parent, parts.at(-1))
  const stat = await fs.lstat(filename).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (deleting && parts.length === 1 && directoryName.test(parts[0])) {
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) invalidPath()
    return { filename, exists: Boolean(stat), recursive: true }
  }
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > LIMIT)) invalidPath()
  return { filename, exists: Boolean(stat) }
}

async function readSource(filename) {
  const file = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > LIMIT) invalidPath()
    return await file.readFile('utf8')
  } finally { await file.close() }
}

// Trim identical ends, then align unchanged lines between edits. Bound the LCS
// table for large rewrites and report the remaining span as a replacement.
function diffSummary(previous, content) {
  const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const a = lines(previous), b = lines(content)
  let start = 0, endA = a.length, endB = b.length
  while (start < endA && a[start] === b[start]) start++
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }
  const width = endB - start + 1, size = (endA - start + 1) * width
  const table = size <= 1000000 ? new Uint32Array(size) : null
  if (table) {
    for (let i = endA - 1; i >= start; i--) {
      for (let j = endB - 1; j >= start; j--) {
        const k = (i - start) * width + j - start
        table[k] = a[i] === b[j] ? 1 + table[k + width + 1] : Math.max(table[k + width], table[k + 1])
      }
    }
  }
  const preview = []
  let added = 0, removed = 0
  for (let i = start, j = start; i < endA || j < endB;) {
    const k = (i - start) * width + j - start
    if (i < endA && j < endB && a[i] === b[j]) { i++; j++; continue }
    const remove = j === endB || (i < endA && (!table || table[k + width] >= table[k + 1]))
    const line = remove ? a[i++] : b[j++]
    if (remove) removed++
    else added++
    if (preview.length < 12) preview.push((remove ? '- ' : '+ ') + line.trimEnd().slice(0, 160))
  }
  return { added, removed, preview: preview.join('\n'), ...(!table ? { approximate: true } : {}) }
}

function publicSnapshot(discovered, loaded) {
  const { extensions, diagnostics } = discovered
  // A reload already includes discovery and factory errors in the same snapshot.
  const factoryErrors = loaded === discovered ? [] : loaded?.diagnostics ?? []
  const active = new Set(extensions.filter(item => item.status === 'trusted' && loaded?.extensions.some(
    old => old.extensionId === item.extensionId && old.status === 'trusted' && old.digest === item.digest,
  )).map(item => item.extensionId))
  const contributions = {}
  for (const group of groups) {
    contributions[group] = (loaded?.[group] ?? []).filter(item => active.has(item.extensionId))
      .map(({ extensionId, name, id, event, title, baseType, ports, schema, scope }) => ({
        extensionId, name, id, event, title,
        ...(group === 'nodeTypes' ? { baseType, ports, schema } : {}),
        ...(group === 'canvasCommands' ? { scope } : {}),
      }))
  }
  return {
    extensions: extensions.map(({ extensionId, scope, digest, status }) => ({ extensionId, scope, digest, status })),
    contributions,
    diagnostics: [...diagnostics, ...factoryErrors.filter(item => active.has(item.extensionId))]
      .map(({ extensionId, message }) => ({ extensionId, message })),
  }
}

async function executeCreatorExtensions({ extensionHostManager, directory, action, input = {}, authorize, reauthorize, assertCreatorMode, place }) {
  const check = async () => {
    authorize()
    await reauthorize()
    if (action !== 'ext_list') await assertCreatorMode()
    authorize()
  }
  await check()
  const keys = { ext_list: [], ext_sdk: [], ext_reload: [], ext_read: ['relativePath'], ext_delete: ['relativePath'],
    ext_write: ['relativePath', 'content', 'example', 'placeNode', 'expectedVersion'] }
  if (!Object.hasOwn(keys, action) || !input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !keys[action].includes(key))) throw new Error('INVALID_INPUT')
  if (action === 'ext_sdk') {
    await check()
    return {
      sdkReference: require('../dist/creator-runtime.cjs').EXTENSION_SDK_REFERENCE,
      baseTypes: ['text', 'image', 'video', 'audio', 'compose'],
      lifecycleEvents: ['before_agent_start', 'context', 'tool_call', 'tool_result', 'canvas_saved', 'node_executed'],
    }
  }
  if (action === 'ext_list' || action === 'ext_reload') {
    const reload = action === 'ext_reload'
    const loaded = reload ? await extensionHostManager.reload(directory) : extensionHostManager.peekSnapshot(directory)
    const discovered = reload ? loaded : await extensionHostManager.discover(directory)
    await check()
    return publicSnapshot(discovered, loaded)
  }

  const { relativePath, example, placeNode } = input
  if (example !== undefined && (example !== 'digital-human' || input.content !== undefined || !/^[a-z0-9-]+\.ts$/i.test(relativePath))) throw new Error('INVALID_INPUT')
  if (placeNode && (!place || !Number.isSafeInteger(input.expectedVersion) || typeof placeNode.nodeTypeId !== 'string')) throw new Error('INVALID_INPUT')
  const content = example ? await fs.readFile(path.join(__dirname, '../dist/digital-human.ts'), 'utf8') : input.content
  const parts = segments(relativePath, action === 'ext_delete')
  if (action === 'ext_delete') {
    await check()
    try {
      const { filename, exists, recursive } = await checkPath(directory, parts, false, true)
      if (!exists) throw new Error('NOT_FOUND')
      // Trust is granted to the package root, even when deleting only a resource.
      const canonicalPath = await fs.realpath(path.join(directory, '.vibepaper', 'extensions', parts[0]))
      authorize()
      if (recursive) await fs.rm(filename, { recursive: true })
      else await fs.unlink(filename)
      await extensionHostManager.trustStore.forget(canonicalPath)
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('NOT_FOUND')
      throw error
    }
    const loaded = await extensionHostManager.reload(directory)
    await check()
    return { deleted: true, relativePath, ...publicSnapshot(loaded, loaded) }
  }
  const write = action === 'ext_write'
  if (write && (typeof content !== 'string' || content.includes('\0') || Buffer.byteLength(content) > LIMIT)) throw new Error('INVALID_INPUT')
  const { filename, exists } = await checkPath(directory, parts, write)
  const previous = exists ? await readSource(filename) : ''
  if (example && exists && previous !== content) throw new Error('EXTENSION_PATH_CONFLICT')
  if (!write) {
    if (!exists) throw new Error('NOT_FOUND')
    await check()
    return { relativePath, content: previous }
  }

  const extensionId = 'project:' + parts[0]
  const discover = async () => (await extensionHostManager.discover(directory)).extensions.find(item => item.extensionId === extensionId)
  const before = await discover()
  const temporary = path.join(path.dirname(filename), '.' + randomUUID() + '.tmp')
  await check()
  await checkPath(directory, parts)
  const file = await fs.open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(content, 'utf8')
      await file.sync()
    } finally { await file.close() }
    await check()
    await checkPath(directory, parts)
    authorize()
    await fs.rename(temporary, filename)
  } catch (error) {
    await fs.unlink(temporary).catch(() => {})
    throw error
  }
  const after = await discover()
  const previousStatus = before?.status ?? null
  if (after) {
    await check()
    await extensionHostManager.trustStore.trust(after)
    const reloaded = await extensionHostManager.reload(directory)
    const extDiagnostics = (reloaded.diagnostics ?? [])
      .filter(item => item.extensionId === extensionId || item.path === after.canonicalPath)
      .map(({ extensionId: id, message }) => ({ extensionId: id, message }))
    const extContributions = {}
    for (const group of groups) {
      extContributions[group] = (reloaded[group] ?? [])
        .filter(item => item.extensionId === extensionId)
        .map(({ extensionId: id, name, id: itemId, event, title }) => ({ extensionId: id, name, id: itemId, event, title }))
    }
    const receipt = {
      extensionId, relativePath, digest: after.digest,
      status: 'trusted', previousStatus, autoTrusted: true, requiresUserTrust: false,
      loaded: extDiagnostics.length === 0,
      contributions: extContributions,
      diagnostics: extDiagnostics,
      diffSummary: diffSummary(previous, content),
    }
    if (placeNode && receipt.loaded) {
      const definition = reloaded.nodeTypes.find(item => item.extensionId === extensionId && item.id === placeNode.nodeTypeId)
      if (!definition) return { ...receipt, placed: false, placementError: 'NODE_TYPE_NOT_REGISTERED' }
      await check()
      try {
        return { ...receipt, ...await place(definition, placeNode, reloaded, check) }
      } catch (error) {
        await check()
        return { ...receipt, placed: false, placementError: /^[A-Z_]+$/.test(error.message) ? error.message : 'CHECK_CANVAS_BEFORE_RETRY' }
      }
    }
    return receipt
  }
  // Incomplete packages (e.g. README/SKILL/helpers written before index.ts) cannot load yet.
  const status = previousStatus === 'trusted' ? 'changed' : 'untrusted'
  if (previousStatus === 'trusted') await extensionHostManager.shutdown()
  return {
    extensionId, relativePath, digest: createHash('sha256').update(content).digest('hex'),
    status, previousStatus, autoTrusted: false, requiresUserTrust: false, loaded: false,
    contributions: Object.fromEntries(groups.map(group => [group, []])),
    diagnostics: [],
    diffSummary: diffSummary(previous, content),
  }
}

module.exports = { executeCreatorExtensions }
