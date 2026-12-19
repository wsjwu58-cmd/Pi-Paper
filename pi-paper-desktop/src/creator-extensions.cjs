const fs = require('node:fs/promises')
const { constants } = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')

const LIMIT = 512 * 1024
const groups = ['tools', 'hooks', 'nodeTypes', 'canvasCommands', 'exporters', 'mediaProviders', 'mediaProcessors', 'panels']

function invalidPath() { throw new Error('EXTENSION_PATH_INVALID') }

function segments(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length > 256) invalidPath()
  const parts = relativePath.split('/')
  const leaf = parts.at(-1)
  const packageDoc = (parts.length === 2 && leaf === 'README.md')
    || (parts.length === 4 && parts[1] === 'skills' && leaf === 'SKILL.md')
  if (parts.length > 24 || parts.some(part => /^(?:node_modules|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
    || parts.slice(0, -1).some(part => !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(part))
    || !(packageDoc || /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.(?:ts|js)$/.test(leaf) || (parts.length > 1 && leaf === 'package.json'))) invalidPath()
  return parts
}

async function checkPath(directory, parts, create = false) {
  let parent = directory
  for (const part of ['', '.vibepaper', 'extensions', ...parts.slice(0, -1)]) {
    parent = path.join(parent, part)
    if (part && create) await fs.mkdir(parent).catch(error => { if (error.code !== 'EEXIST') throw error })
    const stat = await fs.lstat(parent)
    if (!stat.isDirectory() || stat.isSymbolicLink()) invalidPath()
  }
  const filename = path.join(parent, parts.at(-1))
  const stat = await fs.lstat(filename).catch(error => { if (error.code !== 'ENOENT') throw error })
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
      .map(({ extensionId, name, id, event, title }) => ({ extensionId, name, id, event, title }))
  }
  return {
    extensions: extensions.map(({ extensionId, scope, digest, status }) => ({ extensionId, scope, digest, status })),
    contributions,
    diagnostics: [...diagnostics, ...factoryErrors.filter(item => active.has(item.extensionId))]
      .map(({ extensionId, message }) => ({ extensionId, message })),
  }
}

async function executeCreatorExtensions({ extensionHostManager, directory, action, input = {}, authorize, reauthorize, assertCreatorMode }) {
  const check = async () => {
    authorize()
    await reauthorize()
    if (action !== 'ext_list') await assertCreatorMode()
    authorize()
  }
  await check()
  const keys = { ext_list: [], ext_reload: [], ext_read: ['relativePath'], ext_write: ['relativePath', 'content'] }
  if (!Object.hasOwn(keys, action) || !input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !keys[action].includes(key))) throw new Error('INVALID_INPUT')
  if (action === 'ext_list' || action === 'ext_reload') {
    const reload = action === 'ext_reload'
    const loaded = reload ? await extensionHostManager.reload(directory) : extensionHostManager.peekSnapshot(directory)
    const discovered = reload ? loaded : await extensionHostManager.discover(directory)
    await check()
    return publicSnapshot(discovered, loaded)
  }

  const { relativePath, content } = input
  const parts = segments(relativePath)
  const write = action === 'ext_write'
  if (write && (typeof content !== 'string' || content.includes('\0') || Buffer.byteLength(content) > LIMIT)) throw new Error('INVALID_INPUT')
  const { filename, exists } = await checkPath(directory, parts, write)
  const previous = exists ? await readSource(filename) : ''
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
  // Incomplete packages (e.g. helpers written before index.ts) cannot load yet.
  const previousStatus = before?.status ?? null
  const status = after?.status ?? (previousStatus === 'trusted' ? 'changed' : 'untrusted')
  if (previousStatus === 'trusted' && status !== 'trusted') await extensionHostManager.shutdown()
  return {
    extensionId, relativePath, digest: after?.digest ?? createHash('sha256').update(content).digest('hex'),
    status, previousStatus, requiresUserTrust: true, diffSummary: diffSummary(previous, content),
  }
}

module.exports = { executeCreatorExtensions }
