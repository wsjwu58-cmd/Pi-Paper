import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineExtension, type ExtensionNodeTypeDefinition, type JsonValue } from '@vibepaper/extension-api'
import { Type } from 'typebox'
import { Value } from 'typebox/value'

const schema = Type.Object({
  engine: Type.Enum(['local-musetalk', 'local-liveportrait', 'local-comfyui'], {
    title: '本地引擎', default: 'local-musetalk',
  }),
  endpointUrl: Type.String({ default: 'http://127.0.0.1:7860', title: '本地引擎地址' }),
  voiceId: Type.String({ default: 'zh-warm-female', title: '自动配音音色' }),
  motionScale: Type.Number({ minimum: 0.5, maximum: 1.5, default: 1.0, title: '神态动作幅度' }),
})

const definition = {
  id: 'digital-human',
  title: '数字人播报',
  description: '结合人物形象图与驱动配音/口播台词生成口型同步数字人视频',
  category: '数字人',
  baseType: 'video',
  ports: {
    inputs: [
      { id: 'avatar', type: 'image', required: true, title: '人物形象图' },
      { id: 'audio', type: 'audio', required: false, title: '驱动配音' },
      { id: 'script', type: 'text', required: false, title: '口播台词' },
    ],
    outputs: [{ id: 'video', type: 'video', title: '数字人视频' }],
  },
  schema,
} satisfies Omit<ExtensionNodeTypeDefinition, 'execute'>

type MediaInput = { filePath: string, mimeType: string }
type CanvasNode = {
  id: string, type: string, position: { x: number }, width: number,
  data: { params?: Record<string, JsonValue>, prompt?: string, output?: { text?: string } }
}
type Canvas = { version: number, nodes: CanvasNode[] }

function engineUrl(value: JsonValue) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || !URL.canParse(value)) {
    throw new Error('本地引擎地址必须是有效的 HTTP 或 HTTPS 地址。')
  }
  const url = new URL(value)
  if (url.username || url.password || url.search || url.hash) throw new Error('引擎地址不能包含凭据、查询参数或片段。')
  return url.href.replace(/\/+$/, '')
}

async function postMedia(baseUrl: string, route: 'tts' | 'render', body: object, signal: AbortSignal) {
  const response = await fetch(baseUrl + '/' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal, redirect: 'error',
  })
  if (!response.ok) throw new Error('本地引擎 /' + route + ' 请求失败，HTTP ' + response.status)
  let mimeType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  let bytes: Buffer
  if (mimeType === 'application/json') {
    const result = await response.json()
    const encoded = route === 'tts' ? result?.audioBase64 : result?.videoBase64
    if (typeof encoded !== 'string') throw new Error('本地引擎未返回所需的 Base64 媒体字段。')
    bytes = Buffer.from(encoded, 'base64')
    mimeType = route === 'tts' ? result.audioMimeType ?? 'audio/wav' : 'video/mp4'
  } else {
    bytes = Buffer.from(await response.arrayBuffer())
    if (route === 'tts' && (!mimeType || mimeType === 'application/octet-stream')) mimeType = 'audio/wav'
  }
  if (!bytes.length || typeof mimeType !== 'string' || (route === 'tts' ? !mimeType.startsWith('audio/') : mimeType !== 'video/mp4')) {
    throw new Error('本地引擎 /' + route + ' 返回的媒体为空或类型不正确。')
  }
  return { bytes, mimeType }
}

export default defineExtension(vp => {
  vp.registerNodeType({
    ...definition,
    async execute({ inputs, params, signal }) {
      const { avatar, audio, script } = inputs as { avatar?: MediaInput, audio?: MediaInput, script?: { text: string } }
      if (!avatar?.filePath) throw new Error('请连接人物形象图。')
      if (!audio?.filePath && !script?.text?.trim()) throw new Error('请连接驱动配音或填写口播台词。')
      const baseUrl = engineUrl(params.endpointUrl)
      const { engine, motionScale, voiceId } = params
      const avatarBase64 = await readFile(avatar.filePath, { encoding: 'base64', signal })
      const track = audio?.filePath
        ? { bytes: await readFile(audio.filePath, { signal }), mimeType: audio.mimeType }
        : await postMedia(baseUrl, 'tts', { text: script?.text, voiceId }, signal)
      const video = await postMedia(baseUrl, 'render', {
        engine, motionScale, voiceId, script: script?.text ?? '',
        avatarMimeType: avatar.mimeType, avatarBase64,
        audioMimeType: track.mimeType, audioBase64: track.bytes.toString('base64'),
      }, signal)
      // Main validates the container and copies it to the project's asset store after execute returns.
      const outputFilePath = join(tmpdir(), 'digital-human-' + randomUUID() + '.mp4')
      await writeFile(outputFilePath, video.bytes, { flag: 'wx', mode: 0o600, signal })
      return { outputFilePath, filename: 'digital-human.mp4', summary: '数字人播报（' + engine + '）' }
    },
  })

  vp.registerTool({
    name: 'create_digital_human_pipeline',
    description: '在当前画布创建并连接人物形象图、口播台词和数字人播报节点。可指定项目图片素材，稍后手动执行。',
    parameters: Type.Object({
      script: Type.Optional(Type.String()),
      avatarAssetId: Type.Optional(Type.String({ minLength: 1 })),
      endpointUrl: Type.Optional(schema.properties.endpointUrl),
    }, { additionalProperties: false }),
    async execute({ script, avatarAssetId, endpointUrl }, ctx) {
      const values = Value.Default(schema, {}) as Record<string, JsonValue>
      if (endpointUrl !== undefined) values.endpointUrl = engineUrl(endpointUrl)
      const image: Record<string, JsonValue> = { name: '人物形象图' }
      if (typeof avatarAssetId === 'string') {
        const asset = await ctx.assets.get(avatarAssetId) as MediaInput
        if (!asset.mimeType.startsWith('image/')) throw new Error('请选择项目内的图片素材。')
        image.assetId = avatarAssetId
        image.url = 'vibe://app/assets/' + avatarAssetId
      }
      const canvas = await ctx.canvas.getSnapshot() as Canvas
      const x = canvas.nodes.reduce((left, node) => Math.max(left, node.position.x + (node.width ?? 280) + 100), 120)
      let expectedVersion = canvas.version
      async function command(action: string, payload: Record<string, JsonValue>) {
        const result = await ctx.canvas.executeCommand(action, { ...payload, expectedVersion }) as {
          version: number, node?: { id: string }
        }
        expectedVersion = result.version
        return result
      }
      async function createNode(type: string, x: number, y: number, params: Record<string, JsonValue>) {
        const { node } = await command('createNode', { type, x, y, params })
        if (!node) throw new Error('创建节点失败，请检查当前画布。')
        return node.id
      }
      const avatarNodeId = await createNode('image', x, 100, image)
      const scriptNodeId = await createNode('text', x, 460, {
        name: '口播台词', prompt: typeof script === 'string' ? script : '大家好，欢迎收看今天的播报。',
      })
      const customNode = {
        schemaVersion: 1, extensionId: ctx.extensionId, nodeTypeId: definition.id, title: definition.title,
        baseType: definition.baseType, ports: definition.ports, schema: JSON.parse(JSON.stringify(schema)), values,
        fallbackSnapshot: { capturedAt: new Date().toISOString(), summary: definition.title, outputAssetId: null, outputText: null },
      }
      const videoNodeId = await createNode('video', x + 440, 260, { name: definition.title, customNode })
      await command('connectEdge', { sourceNodeId: avatarNodeId, targetNodeId: videoNodeId, targetPort: 'avatar' })
      await command('connectEdge', { sourceNodeId: scriptNodeId, targetNodeId: videoNodeId, targetPort: 'script' })
      return { avatarNodeId, scriptNodeId, videoNodeId, canvasVersion: expectedVersion }
    },
  })

  vp.registerCanvasCommand({
    id: 'digital-human.export-brief', title: '生成数字人口播简报', scope: 'selection',
    async execute(_, ctx) {
      const selected = new Set(await ctx.canvas.getSelection() as string[])
      const canvas = await ctx.canvas.getSnapshot() as Canvas
      const nodes = canvas.nodes.filter(node => selected.has(node.id))
      const scripts: string[] = []
      const avatars: string[] = []
      for (const { type, data } of nodes) {
        const p = data.params ?? {}
        if (type === 'text') {
          const text = [p.lastOutputText, data.output?.text, p.text, p.content, p.prompt, data.prompt]
            .find((s): s is string => typeof s === 'string' && s.trim().length > 0)
          if (text) scripts.push(text)
        }
        if (type === 'image') avatars.push(typeof p.name === 'string' && p.name ? p.name : data.prompt || '人物形象图')
      }
      await ctx.ui.notify('已选 ' + nodes.length + ' 个节点，含 ' + scripts.length + ' 段台词、' + avatars.length + ' 张形象图。')
      return { count: nodes.length, scripts, avatars }
    },
  })
})
