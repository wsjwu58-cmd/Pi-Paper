const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')

const ENTRY = /\.(?:ts|js|mjs|cjs)$/i
const TRACKED = /\.(?:[cm]?[jt]sx?|json|node|wasm|html|css)$|(?:^|\/)SKILL\.md$/i
const INDEX = ['index.ts', 'index.js', 'index.mjs', 'index.cjs']
const LIMIT = 1024
const MAX_FILE = 2 * 1024 * 1024
const MAX_TOTAL = 16 * 1024 * 1024

async function children(dir) {
  const names = []
  for await (const entry of await fs.opendir(dir)) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue
    if (names.length >= LIMIT) throw new Error('Extension directory too large')
    names.push(entry.name)
  }
  return names.sort()
}

async function checkedStat(filename) {
  const stat = await fs.lstat(filename)
  if (stat.isSymbolicLink()) throw new Error('Extension symlink rejected: ' + filename)
  return stat
}

function entryFiles(files) {
  const manifest = files.has('package.json') ? JSON.parse(files.get('package.json').toString('utf8')) : {}
  const declared = [manifest.pi?.extensions, manifest.vibepaper?.extensions].filter(value => value !== undefined)
  function directoryEntries(prefix) {
    const entries = []
    for (const name of files.keys()) {
      if (!name.startsWith(prefix) || !ENTRY.test(name) || name.endsWith('.d.ts')) continue
      const parts = name.slice(prefix.length).split('/')
      if (parts.length === 1 || (parts.length === 2 && INDEX.includes(parts[1]))) entries.push(name)
    }
    return entries
  }
  if (!declared.length) {
    const conventional = directoryEntries('extensions/')
    if (conventional.length) return conventional
    return INDEX.filter(name => files.has(name)).slice(0, 1)
  }
  const entries = new Set()
  for (const list of declared) {
    if (!Array.isArray(list) || list.length > LIMIT) throw new Error('Invalid extensions manifest')
    for (const item of list) {
      if (typeof item !== 'string' || !item || item.includes('\\') || item.split('/').includes('..') || path.isAbsolute(item)) {
        throw new Error('Invalid extension entry path')
      }
      // Resolve against the enumerated files only. Never open a manifest-supplied path.
      const name = path.posix.normalize(item).replace(/\/$/, '')
      const matches = files.has(name) && ENTRY.test(name) ? [name] : directoryEntries(name === '.' ? '' : name + '/')
      if (!matches.length) throw new Error('Missing extension entry: ' + item)
      for (const match of matches) entries.add(match)
    }
  }
  return [...entries]
}

// Keep the entry bytes for the worker so it can evaluate exactly what it hashed.
async function inspectExtension(filename, scope) {
  const stat = await checkedStat(filename)
  const canonicalPath = await fs.realpath(filename)
  const single = stat.isFile()
  if (single && (!ENTRY.test(filename) || filename.endsWith('.d.ts'))) return
  const root = single ? path.dirname(canonicalPath) : canonicalPath
  const files = new Map()
  let count = 0, total = 0
  async function visit(name, info, depth) {
    if (++count > LIMIT || depth > 24) throw new Error('Extension file limit exceeded')
    const file = path.join(root, name)
    if (info.isDirectory()) {
      for (const child of await children(file)) {
        await visit(name ? name + '/' + child : child, await checkedStat(path.join(file, child)), depth + 1)
      }
    } else if (info.isFile() && TRACKED.test(name)) {
      if (info.size > MAX_FILE || (total += info.size) > MAX_TOTAL) throw new Error('Extension size limit exceeded')
      const bytes = await fs.readFile(file)
      if (bytes.length !== info.size) throw new Error('Extension changed while reading')
      files.set(name, bytes)
    }
  }
  const basename = path.basename(canonicalPath)
  await visit(single ? basename : '', stat, 0)
  const names = single ? [basename] : entryFiles(files)
  if (!names.length) return
  const hash = createHash('sha256')
  for (const [name, bytes] of files) {
    hash.update(JSON.stringify([name, bytes.length])).update(bytes)
  }
  const entries = names.map(name => path.join(root, name))
  const item = {
    extensionId: scope + ':' + basename,
    scope, canonicalPath, entries, digest: hash.digest('hex'),
    sourcePreview: single ? files.get(basename).toString('utf8', 0, 4096) : names.map(name => '// ' + name + '\n' + files.get(name).toString('utf8', 0, 4096)).join('\n').slice(0, 8192),
  }
  return { item, sources: names.map(name => files.get(name)), files }
}

async function discoverExtensions({ userDataDirectory, projectDirectory, extraSources = [], includeSkillFiles = false }) {
  const extensions = [], diagnostics = []
  const seen = new Set(), ids = new Set()
  function report(filename, error) {
    diagnostics.push({ path: filename, message: error.message })
  }
  async function add(filename, scope) {
    try {
      const found = await inspectExtension(filename, scope)
      if (!found || seen.has(found.item.canonicalPath)) return
      const { item } = found
      if (ids.has(item.extensionId)) throw new Error('Duplicate extension id: ' + item.extensionId)
      seen.add(item.canonicalPath)
      ids.add(item.extensionId)
      // Keep only the already-hashed bytes for the local Skill reader. Never
      // reopen manifest-supplied paths or send these files over host IPC.
      if (includeSkillFiles) {
        item.skillFiles = new Map([...found.files].filter(([name]) =>
          name === 'package.json' || path.posix.basename(name) === 'SKILL.md'))
      }
      extensions.push(item)
    } catch (error) { report(filename, error) }
  }
  async function scan(dir, scope) {
    try {
      if (scope === 'project') await checkedStat(path.dirname(dir))
      const stat = await checkedStat(dir)
      if (scope === 'extra' && stat.isFile()) return add(dir, scope)
      const names = await children(dir)
      if (scope === 'extra' && names.some(name => INDEX.includes(name) || name === 'extensions' || name === 'package.json')) {
        return add(dir, scope)
      }
      for (const name of names) await add(path.join(dir, name), scope)
    } catch (error) {
      if (scope === 'extra' || error.code !== 'ENOENT') report(dir, error)
    }
  }
  await scan(path.join(userDataDirectory, 'extensions'), 'global')
  if (projectDirectory) await scan(path.join(projectDirectory, '.vibepaper', 'extensions'), 'project')
  for (const source of extraSources) await scan(path.resolve(source), 'extra')
  return { extensions, diagnostics }
}

module.exports = { discoverExtensions, inspectExtension }
