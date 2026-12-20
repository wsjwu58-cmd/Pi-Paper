const fs = require('node:fs/promises')
const { constants } = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')

const LIMIT = 512 * 1024
const groups = ['tools', 'hooks', 'nodeTypes', 'canvasCommands', 'exporters', 'mediaProviders', 'mediaProcessors', 'panels']
const EXTENSION_SDK_REFERENCE = `# VibePaper Pi 代码扩展 SDK 规范（jiti 零构建加载）

## 可用导入
- import { defineExtension } from "@vibepaper/extension-api"
- import { Type } from "typebox" / import { Value } from "typebox/value"
- Node.js 内置模块（node:fs/promises、node:path、node:os、node:crypto、node:child_process 等）与全局 fetch

## 1. 注册自定义可编程节点：vp.registerNodeType(definition)
必填字段与精确类型：
- id: string（唯一标识，如 "digital-human"）
- title: string（节点标题，注意字段名是 title 不是 name）
- description: string（节点说明）
- category: string（分类，如 "数字人"）
- baseType: "text" | "image" | "video" | "audio" | "compose"
- ports: { inputs: PortDef[], outputs: PortDef[] }
  - 每个 PortDef：{ id: string, type: "text" | "image" | "video" | "audio" | "compose", title?: string, required?: boolean, multiple?: boolean }
  - 注意：端口类型字段名是单个字符串 type，不能写成 accepts 数组！
- schema: TypeBox Type.Object({ ... })（支持 Type.String / Type.Number / Type.Integer / Type.Boolean / Type.Enum）
- execute({ inputs, params, projectDir, extensionId, canvas, assets, media, ui, signal }):
  - inputs[portId]：text 端口含 { nodeId, baseType, text, content, prompt }；image/video/audio 端口含 { nodeId, baseType, assetId, filePath, mimeType }（multiple: true 时为数组）
  - 返回值：文本节点返回 string 或 { outputText, summary? }；媒体节点返回 { outputFilePath, filename?, summary? } 或 { outputAssetId, summary? }

### 可运行示例（数字人播报节点）
\`\`\`ts
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineExtension } from "@vibepaper/extension-api";
import { Type } from "typebox";

const schema = Type.Object({
  engine: Type.Enum(["local-musetalk", "local-liveportrait", "local-comfyui"], { title: "本地引擎", default: "local-musetalk" }),
  endpointUrl: Type.String({ title: "本地引擎地址", default: "http://127.0.0.1:7860" }),
  voiceId: Type.String({ title: "自动配音音色", default: "zh-warm-female" }),
  motionScale: Type.Number({ title: "神态动作幅度", minimum: 0.5, maximum: 1.5, default: 1.0 }),
});

export default defineExtension((vp) => {
  vp.registerNodeType({
    id: "digital-human",
    title: "数字人播报",
    description: "结合人物形象图与驱动配音或口播台词生成数字人视频",
    category: "数字人",
    baseType: "video",
    ports: {
      inputs: [
        { id: "avatar", type: "image", title: "人物形象图", required: true },
        { id: "audio", type: "audio", title: "驱动配音", required: false },
        { id: "script", type: "text", title: "口播台词", required: false },
      ],
      outputs: [{ id: "video", type: "video", title: "数字人视频" }],
    },
    schema,
    async execute({ inputs, params, signal }) {
      const avatar = inputs.avatar as { filePath?: string; mimeType?: string } | undefined;
      const audio = inputs.audio as { filePath?: string; mimeType?: string } | undefined;
      const script = inputs.script as { text?: string } | undefined;
      if (!avatar?.filePath) throw new Error("请连接人物形象图。");
      if (!audio?.filePath && !script?.text?.trim()) throw new Error("请连接驱动配音或填写口播台词。");
      const baseUrl = String(params.endpointUrl).replace(/\\/+$/, "");
      const avatarBase64 = await readFile(avatar.filePath, { encoding: "base64", signal });
      const audioBase64 = audio?.filePath
        ? await readFile(audio.filePath, { encoding: "base64", signal })
        : (await (await fetch(baseUrl + "/tts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: script?.text, voiceId: params.voiceId }),
            signal,
          })).json()).audioBase64;
      const res = await fetch(baseUrl + "/render", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ engine: params.engine, motionScale: params.motionScale, avatarBase64, audioBase64, script: script?.text ?? "" }),
        signal,
      });
      if (!res.ok) throw new Error("本地引擎请求失败: HTTP " + res.status);
      const outputFilePath = join(tmpdir(), "digital-human-" + randomUUID() + ".mp4");
      await writeFile(outputFilePath, Buffer.from(await res.arrayBuffer()), { flag: "wx", mode: 0o600, signal });
      return { outputFilePath, filename: "digital-human.mp4", summary: "数字人播报（" + params.engine + "）" };
    },
  });
});
\`\`\`

## 2. 其他注册 API 与 ctx 宿主能力
- vp.registerTool({ name, label?, description, parameters: Type.Object(...), execute: async (params, ctx) => result })
- vp.registerCanvasCommand({ id, title, description?, scope?: "canvas" | "selection", execute: async (params, ctx) => result })
- vp.registerExporter({ id, title, description?, formats: string[], execute: async (params, ctx) => result })
- vp.registerMediaProvider({ id, title, description?, kinds: ("image" | "video" | "audio")[], schema?, execute: async (params, ctx) => ({ outputFilePath }) })
- vp.registerMediaProcessor({ id, title, description?, schema?, execute: async (params, ctx) => result })
- vp.on("before_agent_start" | "context" | "tool_call" | "tool_result" | "canvas_saved" | "node_executed", async (event, ctx) => ...)
- ctx.canvas: getSnapshot(), getSelection(), executeCommand("createNode" | "updateNode" | "connectEdge", payload)
- ctx.assets: list(), get(assetId), importFile({ filePath, filename? })
- ctx.media: submitHostGeneration(req), getTask(taskId)
- ctx.ui: notify(msg), confirm(title, msg), select(title, options), input(title, placeholder), form(title, schema)`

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
  const keys = { ext_list: [], ext_sdk: [], ext_reload: [], ext_read: ['relativePath'], ext_write: ['relativePath', 'content'] }
  if (!Object.hasOwn(keys, action) || !input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !keys[action].includes(key))) throw new Error('INVALID_INPUT')
  if (action === 'ext_sdk') {
    await check()
    return {
      sdkReference: EXTENSION_SDK_REFERENCE,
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
    return {
      extensionId, relativePath, digest: after.digest,
      status: 'trusted', previousStatus, autoTrusted: true, requiresUserTrust: false,
      loaded: extDiagnostics.length === 0,
      contributions: extContributions,
      diagnostics: extDiagnostics,
      diffSummary: diffSummary(previous, content),
    }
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
