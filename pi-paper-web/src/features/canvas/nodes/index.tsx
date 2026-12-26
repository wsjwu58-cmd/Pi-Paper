import { t as uiText, useUiLanguage } from '@/lib/i18n'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { X, Clapperboard, RotateCcw, Square, Play } from 'lucide-react'
import type { NodeProps } from '@xyflow/react'
import { api, uploadAsset } from '@/lib/api'
import { fetchAuthedBlob, resolveMediaUrl, useAuthedMediaUrl } from '@/lib/media'
import { sid } from '@/lib/ids'
import type { GenerationTask, Id, ModelInfo, NodePayload, PageResult } from '@/lib/types'
import type { DesktopTask } from '@/desktop/desktop-bridge'
import { useCanvasStore, nodeMediaUrl, type FlowNode } from '../canvasStore'
import { NODE_COLORS, statusBadge } from './NodeShell'
import { AudioNodeIcon, ImageNodeIcon, VideoNodeIcon } from './NodeTypeIcons'
import { NodeEditorDialog, NodeFloatingToolbar, useUpstreamRefs, type UpstreamRef } from './NodeEditorPanel'
import { SplitNodeLayout } from './SplitNodeLayout'
import { textNodeContent } from './textContent'
import { persistNodeExec, submitComposeNodeTask, submitNodeTask, syncExecFields } from './taskActions'
import { toastError, toastSuccess } from '@/components/ui/Toast'
import { DirectorNodeView } from '../director'
import { desktopAssetView, isDesktopRuntime } from '../canvasPort'
import { downloadNodeOutput } from './nodeDownloads'
import { ImageCropOverlay } from './ImageCropOverlay'
import { saveCropArtifactsAsNodes, type CropSourceSnapshot } from './cropActions'
import type { CropMode } from './cropGeometry'
import { AgentMarkdown } from '../AgentMarkdown'
import { isGenerationInFlight, type GenerationReferencePreview } from './generation-progress'
import { generationProgressForNode, pickLatestTask } from './generation-task-selection'

function useNodeData(nodeId: string) {
  return useCanvasStore((s) => s.nodes.find((n) => sid(n.id) === sid(nodeId))?.data.node)
}

export function useNodeTasks(nodeId = '') {
  const qc = useQueryClient()
  const canvasId = useCanvasStore((s) => s.canvas?.canvas.id)
  const canvasKey = canvasId == null ? '' : sid(canvasId)
  const isDesktop = isDesktopRuntime()
  const { data: activeProject } = useQuery({
    queryKey: ['desktop-active-project'],
    queryFn: () => window.vibepaperDesktop?.getActiveProject() ?? Promise.resolve(null),
    enabled: isDesktop,
    staleTime: 1_000,
  })
  const projectId = activeProject?.projectId
  const queryKey = useMemo(
    () => ['canvas-tasks', isDesktop ? projectId ?? 'desktop-no-project' : canvasKey] as const,
    [canvasKey, isDesktop, projectId],
  )
  const { data = [] } = useQuery<GenerationTask[]>({
    // All cards on a canvas share one task feed. Previously every visible node
    // opened its own two-second poll, which multiplied traffic as a workflow
    // grew and could trip the gateway's global limiter.
    queryKey,
    queryFn: async () => {
      if (isDesktop) {
        const bridge = window.vibepaperDesktop
        if (!bridge || !projectId) return []
        const localTasks = await bridge.listTasks(projectId, 100)
        return Promise.all(localTasks.map((task) => loadDesktopTask(bridge, projectId, canvasKey, task)))
      }
      return api<PageResult<GenerationTask>>(
        `/tasks?canvas_id=${encodeURIComponent(canvasKey)}&canvasId=${encodeURIComponent(canvasKey)}&page=1&pageSize=100`,
      ).then((r) => r.items ?? [])
    },
    enabled: Boolean(canvasKey && (!isDesktop || projectId)),
    refetchInterval: (query) => {
      const items = query.state.data
      if (items?.some((t) => ['queued', 'running'].includes(t.status))) return 2000
      const hasActiveNode = useCanvasStore.getState().nodes.some((n) => {
        const state = String(n.data.node.execStatus || n.data.node.status || '')
        return ['queued', 'running'].includes(state)
      })
      if (hasActiveNode) return 2000
      return false
    },
  })

  useEffect(() => {
    if (!nodeId) return
    const items = data.filter((t) => sid(t.nodeId) === sid(nodeId))
    const latest = pickLatestTask(items)
    if (!latest) return
    const node = useCanvasStore.getState().nodes.find((n) => sid(n.id) === sid(nodeId))
    if (!node) return
    if (isGenerationInFlight(latest.status)) {
      if (sid(node.data.node.currentOutputId) !== sid(latest.taskId) || node.data.node.status !== latest.status || node.data.node.execStatus !== latest.status) {
        useCanvasStore.getState().updateNodePayload(nodeId, { currentOutputId: latest.taskId, ...syncExecFields(latest.status) })
      }
      return
    }
    if (['succeeded', 'failed', 'cancelled', 'expired'].includes(latest.status)) {
      const out = latest.outputs?.[0]
      const url = resolveMediaUrl(out?.url, out?.meta as Record<string, unknown>)
      const text = out?.meta?.text != null ? String(out.meta.text) : undefined
      const patch: Record<string, unknown> = {}
      const exec = String(node.data.node.execStatus || '')
      if (
        node.data.node.status !== latest.status ||
        exec !== latest.status ||
        ['queued', 'running', 'ready'].includes(exec)
      ) {
        Object.assign(patch, syncExecFields(latest.status))
      }
      if (latest.status === 'succeeded' && (url || text)) {
        patch.params = {
          ...node.data.node.params,
          ...(url ? { url, lastOutputUrl: url } : {}),
          ...(text ? { lastOutputText: text } : {}),
        }
      }
      if (Object.keys(patch).length) {
        useCanvasStore.getState().updateNodePayload(nodeId, patch as never)
        // generation-service already writes terminal task state to canvas-service
        // with an optimistic version retry. Do not duplicate that write once per
        // rendered card; the local full save remains a fallback for UI-only data.
      }
    }
  }, [data, nodeId])

  useEffect(() => {
    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent<{ nodeId?: string; taskId?: string; status?: string }>).detail
      if (nodeId && (!detail?.nodeId || sid(detail.nodeId) !== sid(nodeId))) return
      if (detail?.taskId && detail.status) {
        qc.setQueryData<GenerationTask[]>(queryKey, (current) => current?.map((task) => (
          sid(task.taskId) === sid(detail.taskId)
            ? { ...task, status: detail.status! }
            : task
        )))
      }
      void qc.invalidateQueries({ queryKey })
    }
    window.addEventListener('vp-task-updated', handler)
    return () => window.removeEventListener('vp-task-updated', handler)
  }, [canvasKey, nodeId, qc, queryKey])

  const latest = useMemo(() => {
    if (!nodeId) return null
    const items = data.filter((t) => sid(t.nodeId) === sid(nodeId))
    return pickLatestTask(items)
  }, [data, nodeId])

  return { tasks: data, latest }
}

async function loadDesktopTask(
  bridge: NonNullable<Window['vibepaperDesktop']>,
  projectId: string,
  canvasId: string,
  task: DesktopTask,
): Promise<GenerationTask> {
  const snapshot = await bridge.getTaskInput(projectId, task.taskId).catch(() => null)
  const parameters = snapshot?.parameters ?? {}
  const status = task.status === 'interrupted' ? 'failed' : task.status
  let outputs: GenerationTask['outputs'] = []
  if (status === 'succeeded') {
    if (task.modality === 'text') {
      const text = await bridge.readTaskOutput(projectId, task.taskId).catch(() => '')
      outputs = [{ id: task.taskId, outputType: 'text', meta: { text } }]
    } else if (task.modality === 'audio') {
      outputs = [{
        id: task.taskId,
        outputType: 'audio',
        contentType: 'audio/wav',
        url: `vibe://app/tasks/${task.taskId}/output`,
        meta: { ...task.outputMeta, outputType: 'audio' },
      }]
    } else if (task.modality === 'image' || task.modality === 'video' || task.modality === 'compose') {
      const taskOutputs = task.outputs?.length
        ? [...task.outputs].sort((a, b) => a.index - b.index)
        : [{ index: 0, url: undefined, outputMeta: task.outputMeta ?? null }]
      outputs = taskOutputs.map((output) => {
        const outputType = typeof output.outputMeta?.outputType === 'string'
          ? output.outputMeta.outputType
          : task.modality === 'video' && parameters.operation === '提帧'
            ? 'image'
            : task.modality === 'compose' ? 'video' : task.modality
        const index = output.index
        return {
          id: `${task.taskId}-${index}`,
          outputType,
          url: output.url ?? `vibe://app/tasks/${task.taskId}/output${index > 0 ? `?index=${index}` : ''}`,
          meta: { ...(output.outputMeta ?? {}), outputType },
        }
      })
    }
  }
  return {
    taskId: task.taskId,
    userId: 'local',
    nodeId: task.nodeId ?? undefined,
    canvasId,
    modelType: task.modelId ?? task.modality,
    modelParams: parameters,
    estimatedCost: 0,
    actualCost: 0,
    status,
    errorCode: task.errorCode ?? undefined,
    errorMessage: task.status === 'interrupted' && task.providerType === 'cloud'
      ? uiText("云端请求中断，结果未知。请确认结果后再手动重试。")
      : task.errorMessage || (task.errorCode === 'CLOUD_RATE_LIMITED'
      ? uiText("Agnes 请求过于频繁，请稍后重试。")
      : task.errorCode === 'CLOUD_REFERENCE_UNAVAILABLE'
        ? uiText("本地参考媒体暂不可用于当前模型。")
        : task.errorCode ? uiText("本地任务失败：{0}", { 0: task.errorCode }) : undefined),
    retryable: task.status === 'failed' || (task.status === 'interrupted' && task.providerType === 'local'),
    source: 'desktop',
    outputs,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  }
}

async function saveOutputToLibrary(taskId: string | number, url?: string, remoteUrl?: string) {
  try {
    if (isDesktopRuntime()) {
      const bridge = window.vibepaperDesktop
      if (!bridge?.saveTaskOutputToLibrary) throw new Error(uiText("桌面本地素材服务尚未就绪。"))
      const project = await bridge.getActiveProject()
      if (!project) throw new Error(uiText("没有打开的本地项目，无法存入素材库。"))
      const asset = await bridge.saveTaskOutputToLibrary(project.projectId, sid(taskId))
      if (!asset?.assetId) throw new Error(uiText("本地音频素材未保存成功。"))
      window.dispatchEvent(new Event('vp-assets-updated'))
      toastSuccess(uiText("已存入素材库"))
      return
    }

    let blob: Blob
    if (remoteUrl?.startsWith('http')) {
      blob = await (await fetch(remoteUrl)).blob()
    } else {
      blob = await fetchAuthedBlob(url)
    }
    const type = blob.type.startsWith('image')
      ? 'image'
      : blob.type.startsWith('video')
        ? 'video'
        : blob.type.startsWith('audio')
          ? 'audio'
          : 'text'
    const file = new File(
      [blob],
      `task-${sid(taskId)}-output.${type === 'image' ? 'jpg' : type === 'audio' ? 'wav' : 'mp4'}`,
      { type: blob.type || 'application/octet-stream' },
    )
    await uploadAsset(file, type)
    toastSuccess(uiText("已存入素材库"))
    window.dispatchEvent(new Event('vp-assets-updated'))
  } catch (e) {
    toastError((e as Error).message)
  }
}

function MediaContent({
  url,
  meta,
  large = false,
  outputType,
  naturalSize = false,
}: {
  url?: string
  meta?: Record<string, unknown>
  large?: boolean
  outputType?: string
  /** Preserve the media's dimensions and let the node match its aspect ratio. */
  naturalSize?: boolean
}) {
  useUiLanguage()
  const resolvedMeta = { ...meta, outputType: meta?.outputType ?? outputType }
  const raw = resolveMediaUrl(url, resolvedMeta)
  const src = useAuthedMediaUrl(raw)
  const [videoError, setVideoError] = useState(false)
  useEffect(() => {
    setVideoError(false)
  }, [src])
  if (!src) return null
  const box = naturalSize ? 'h-auto w-full' : large ? 'h-full max-h-[108px] min-h-[72px] w-full' : 'max-h-[72px] w-full'
  const isImage =
    outputType === 'image' ||
    /\.(jpg|jpeg|png|webp|gif)(\?|$)/i.test(raw ?? '') ||
    Boolean(raw?.includes('/assets/file') && outputType !== 'video' && outputType !== 'audio')
  if (isImage || (!outputType && raw)) {
    return <img src={src} alt="" className={`${box} ${naturalSize ? '' : 'rounded-xl'} bg-[#f4f4f9] object-contain`} />
  }
  if (outputType === 'video' || /\.(mp4|webm|mov)(\?|$)/i.test(raw ?? '')) {
    if (videoError) {
      return (
        <div className={`${box} flex items-center justify-center ${naturalSize ? '' : 'rounded-xl'} bg-[#1a1a2e] px-3 text-center text-[11px] font-semibold text-[#f87171]`}>
          {uiText("视频无法播放，请重新生成")}</div>
      )
    }
    const videoSrc = src.startsWith('blob:') || src.includes('#') ? src : `${src}#t=0.001`
    return (
      <video
        src={videoSrc}
        controls
        playsInline
        preload="metadata"
        className={`${box} ${naturalSize ? '' : 'rounded-xl'} bg-black/5 object-contain`}
        onError={() => setVideoError(true)}
      />
    )
  }
  if (outputType === 'audio' || /\.(wav|mp3|ogg)(\?|$)/i.test(raw ?? '')) {
    return <audio src={src} controls className="w-full" />
  }
  return (
    <div className="rounded-xl bg-slate-50 p-3 text-[13px] leading-relaxed text-[#333]">
      {String(meta?.text ?? '')}
    </div>
  )
}

function OutputGrid({
  outputs,
}: {
  outputs: Array<{ url?: string; outputType?: string; meta?: Record<string, unknown> }>
}) {
  useUiLanguage()
  if (outputs.length <= 1) {
    const o = outputs[0]
    return (
      <MediaContent
        url={o?.url}
        meta={o?.meta}
        outputType={o?.outputType}
        naturalSize
      />
    )
  }
  const cols = outputs.length <= 4 ? 2 : 3
  return (
    <div className={`grid w-full gap-1 ${cols === 2 ? 'grid-cols-2' : 'grid-cols-3'}`}>
      {outputs.map((o, i) => (
        <div key={i} className="overflow-hidden rounded-lg bg-[#f4f4f9]">
          <MediaContent url={o.url} meta={o.meta} outputType={o.outputType} naturalSize />
        </div>
      ))}
    </div>
  )
}

function MediaNodePlaceholder({
  type,
  compact = false,
}: {
  type: 'image' | 'video' | 'audio'
  compact?: boolean
}) {
  const Icon = type === 'video' ? VideoNodeIcon : type === 'audio' ? AudioNodeIcon : ImageNodeIcon
  const heightClass =
    type === 'image'
      ? compact
        ? 'h-[196px]'
        : 'h-[144px]'
      : compact
        ? 'h-[156px]'
        : 'h-[124px]'
  return (
    <div className={`vp-node-placeholder flex w-full items-center justify-center ${heightClass}`}>
      <Icon size={compact ? 46 : 38} />
    </div>
  )
}

/** 多结果历史 + 重试/取消（P0 F-34 / AC-13） */
function TaskHistoryBar({
  nodeId,
  tasks,
  latest,
}: {
  nodeId: Id
  tasks: GenerationTask[]
  latest: GenerationTask | null
}) {
  useUiLanguage()
  const succeeded = tasks.filter((t) => t.status === 'succeeded' && (t.outputs?.length ?? 0) > 0)
  const busy = latest && ['queued', 'running'].includes(latest.status)
  const failed = latest?.status === 'failed'

  const setCurrent = (taskId: Id) => {
    useCanvasStore.getState().updateNodePayload(nodeId, {
      currentOutputId: taskId,
      ...syncExecFields('succeeded'),
      params: {
        ...(useCanvasStore.getState().nodes.find((n) => sid(n.id) === sid(nodeId))?.data.node.params ?? {}),
      },
    })
    window.dispatchEvent(new CustomEvent('vp-task-updated', { detail: { nodeId: sid(nodeId), taskId: sid(taskId) } }))
  }

  const cancel = async () => {
    if (!latest) return
    try {
      if (isDesktopRuntime()) {
        const bridge = window.vibepaperDesktop
        if (!bridge) throw new Error(uiText("本地任务接口不可用。"))
        const project = await bridge.getActiveProject()
        if (!project) throw new Error(uiText("没有打开的本地项目，无法取消任务。"))
        await bridge.cancelTask(project.projectId, sid(latest.taskId))
      } else {
        await api(`/tasks/${latest.taskId}/cancel`, { method: 'POST' })
      }
      useCanvasStore.getState().updateNodePayload(nodeId, syncExecFields('cancelled'))
      void persistNodeExec(nodeId, syncExecFields('cancelled'))
      toastSuccess(uiText("任务已取消"))
      window.dispatchEvent(new CustomEvent('vp-task-updated', { detail: { nodeId: sid(nodeId), taskId: sid(latest.taskId), status: 'cancelled' } }))
    } catch (e) {
      toastError((e as Error).message)
    }
  }

  const retry = async () => {
    if (!latest) return
    if (isDesktopRuntime()) {
      try {
        const bridge = window.vibepaperDesktop
        if (!bridge) throw new Error(uiText("本地任务接口不可用。"))
        const project = await bridge.getActiveProject()
        if (!project) throw new Error(uiText("没有打开的本地项目，无法重试任务。"))
        const retried = await bridge.retryTask(project.projectId, sid(latest.taskId))
        if (sid(retried.taskId) !== sid(latest.taskId)) throw new Error(uiText("本地重试返回了不同的任务，画布状态未更新。"))
        useCanvasStore.getState().updateNodePayload(nodeId, {
          ...syncExecFields(retried.status),
          currentOutputId: latest.taskId,
        })
        toastSuccess(uiText("已重新提交"))
        window.dispatchEvent(new CustomEvent('vp-task-updated', { detail: { nodeId: sid(nodeId), taskId: sid(latest.taskId), status: retried.status } }))
      } catch (e) {
        toastError((e as Error).message)
      }
      return
    }
    try {
      await api(`/tasks/${latest.taskId}/retry`, { method: 'POST' })
      useCanvasStore.getState().updateNodePayload(nodeId, {
        ...syncExecFields('queued'),
        currentOutputId: latest.taskId,
      })
      void persistNodeExec(nodeId, { ...syncExecFields('queued'), currentOutputId: latest.taskId })
      toastSuccess(uiText("已重新提交"))
      window.dispatchEvent(new CustomEvent('vp-task-updated', { detail: { nodeId: sid(nodeId), taskId: sid(latest.taskId), status: 'queued' } }))
    } catch {
      try {
        await submitNodeTask(
          nodeId,
          latest.modelType,
          (latest.modelParams as Record<string, unknown>) ?? {},
          latest.estimatedCost || 8,
        )
        const currentOutputId = useCanvasStore.getState().nodes.find((n) => sid(n.id) === sid(nodeId))?.data.node.currentOutputId
        if (currentOutputId != null) {
          window.dispatchEvent(new CustomEvent('vp-task-updated', {
            detail: { nodeId: sid(nodeId), taskId: sid(currentOutputId), status: 'queued' },
          }))
        }
        toastSuccess(uiText("已重新提交"))
      } catch (e) {
        toastError((e as Error).message)
      }
    }
  }

  if (!succeeded.length && !busy && !failed) return null

  return (
    <div className="mt-2 space-y-1.5">
      {failed && (
        <div className="flex flex-wrap items-start gap-x-2 gap-y-1 rounded-lg bg-red-50 px-2 py-1.5 text-[11px] font-semibold text-red-700">
          <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {latest?.errorMessage || latest?.errorCode || uiText("生成失败")}
          </span>
          {latest?.retryable !== false && (
            <button type="button" onClick={() => void retry()} className="inline-flex shrink-0 items-center gap-0.5 underline">
              <RotateCcw size={11} /> {uiText("重试")}</button>
          )}
        </div>
      )}
      {busy && (
        <button
          type="button"
          onClick={() => void cancel()}
          className="inline-flex h-7 items-center gap-1 rounded-lg bg-black/5 px-2 text-[11px] font-bold text-[#555] hover:bg-black/10"
        >
          <Square size={10} /> {uiText("取消任务")}</button>
      )}
      {succeeded.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {succeeded.slice(0, 9).map((t) => {
            const thumb = resolveMediaUrl(t.outputs?.[0]?.url, t.outputs?.[0]?.meta as Record<string, unknown>)
            const active = latest && sid(t.taskId) === sid(latest.taskId)
            return (
              <button
                key={sid(t.taskId)}
                type="button"
                title={uiText("设为当前输出")}
                onClick={() => setCurrent(t.taskId)}
                className={`h-10 w-10 overflow-hidden rounded-md border-2 ${active ? 'border-[#111]' : 'border-transparent opacity-70 hover:opacity-100'}`}
              >
                {thumb && (t.outputs?.[0]?.outputType === 'image' || /\.(jpg|png|webp)/i.test(thumb)) ? (
                  <HistoryThumb url={thumb} />
                ) : (
                  <span className="flex h-full items-center justify-center bg-slate-100 text-[9px] font-bold text-[#888]">
                    {String(t.outputs?.[0]?.outputType ?? 'out')[0]}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

function HistoryThumb({ url }: { url: string }) {
  useUiLanguage()
  const src = useAuthedMediaUrl(url)
  if (!src) return <div className="h-full w-full bg-slate-200" />
  return <img src={src} alt="" className="h-full w-full object-cover" />
}

async function uploadNodeOutput(nodeId: Id, node: NodePayload, file: File) {
  try {
    if (isDesktopRuntime()) {
      throw new Error(uiText("桌面版请使用本地图片导入；视频和音频素材导入尚未接入。"))
    }
    const canvasId = useCanvasStore.getState().canvas?.canvas.id
    const assetType = node.type === 'audio' ? 'audio' : node.type === 'video' ? 'video' : 'image'
    const asset = (await uploadAsset(file, assetType, canvasId, nodeId)) as { url?: string }
    const current = useCanvasStore.getState().nodes.find((n) => sid(n.id) === sid(nodeId))?.data.node
    useCanvasStore.getState().updateNodePayload(nodeId, {
      params: {
        ...(current?.params ?? node.params),
        url: asset.url,
        lastOutputUrl: asset.url,
        ...(assetType === 'image' ? { thumbnailUrl: asset.url } : {}),
      },
    })
    toastSuccess(uiText("素材已上传"))
  } catch (e) {
    toastError((e as Error).message)
  }
}

async function importDesktopImageToNode(nodeId: Id, fallbackNode: NodePayload) {
  try {
    const bridge = window.vibepaperDesktop
    const project = await bridge?.getActiveProject()
    if (!bridge || !project) throw new Error(uiText("请先打开本地项目，再导入图片。"))

    const asset = await bridge.importImage(project.projectId)
    if (!asset) return

    const current = useCanvasStore.getState().nodes.find((n) => sid(n.id) === sid(nodeId))?.data.node
    if (!current) {
      window.dispatchEvent(new Event('vp-assets-updated'))
      throw new Error(uiText("节点已不存在，图片已导入本地素材库。"))
    }

    const view = desktopAssetView(asset)
    useCanvasStore.getState().updateNodePayload(nodeId, {
      params: {
        ...(current.params ?? fallbackNode.params),
        assetId: view.id,
        name: view.name,
        url: view.url,
        lastOutputUrl: view.url,
        thumbnailUrl: view.url,
      },
    })
    window.dispatchEvent(new Event('vp-assets-updated'))
    toastSuccess(uiText("图片已导入本地素材库并应用到节点"))
  } catch (e) {
    toastError((e as Error).message)
  }
}

function nodeHasPreview(node: NodePayload, latest: GenerationTask | null): boolean {
  if ((latest?.outputs?.length ?? 0) > 0) return true
  const p = node.params || {}
  return Boolean(p.url || p.lastOutputUrl || p.thumbnailUrl || p.lastOutputText)
}

function nodeBusy(node: NodePayload, latest: GenerationTask | null) {
  const inFlight =
    node.status === 'queued' ||
    node.status === 'running' ||
    latest?.status === 'queued' ||
    latest?.status === 'running'
  if (!inFlight) return false
  // 已有画面时不要整图盖「生成中」
  return !nodeHasPreview(node, latest)
}

function isCanvasEdgeUsable(edge: { data?: unknown }): boolean {
  const data = edge.data && typeof edge.data === 'object' && !Array.isArray(edge.data)
    ? edge.data as { valid?: unknown; edge?: { valid?: unknown } }
    : undefined
  return data?.valid !== false && data?.edge?.valid !== false
}

function useNodeGenerationReferences(nodeId: string, node?: NodePayload): GenerationReferencePreview[] {
  const upstream = useUpstreamRefs(nodeId)
  const excluded = new Set(
    [node?.params.excludedRefIds, node?.params.excludedInputIds]
      .flatMap((value) => Array.isArray(value) ? value.map(String) : []),
  )
  return useGenerationReferencePreviews(upstream.filter((reference) => (
    !excluded.has(reference.id) && !excluded.has(reference.sourceNodeId)
  )))
}

function useGenerationReferencePreviews(
  references: readonly Pick<UpstreamRef, 'kind' | 'url'>[],
): GenerationReferencePreview[] {
  const previews = references
    .filter((reference) => (reference.kind === 'image' || reference.kind === 'video') && Boolean(reference.url))
    .slice(0, 4)
  const first = useAuthedMediaUrl(previews[0]?.url)
  const second = useAuthedMediaUrl(previews[1]?.url)
  const third = useAuthedMediaUrl(previews[2]?.url)
  const fourth = useAuthedMediaUrl(previews[3]?.url)
  const sources = [first, second, third, fourth]
  return previews.flatMap((reference, index) => {
    const src = sources[index]
    return src ? [{ src, type: reference.kind as 'image' | 'video' }] : []
  })
}

function SplitNodeEditor({
  node,
  models,
  latest,
  selected,
}: {
  node: NodePayload
  models: ModelInfo[]
  latest: GenerationTask | null
  selected: boolean
}) {
  useUiLanguage()
  return (
    <NodeEditorDialog
      node={node}
      models={models}
      latest={latest}
      autoFocusPrompt={selected && node.type === 'text'}
      layout="split"
    />
  )
}

const TextNodeView = memo(function TextNodeView(props: NodeProps<FlowNode>) {
  useUiLanguage()
  const nodeId = sid(props.id)
  const selected = useCanvasStore((state) => state.selectedNodeId === nodeId) && !props.dragging
  const node = useNodeData(nodeId)
  const generationReferences = useNodeGenerationReferences(nodeId, node)
  const { tasks, latest } = useNodeTasks(nodeId)
  const [outputDraft, setOutputDraft] = useState('')
  const lastReaderPointerRef = useRef<{ timestamp: number; x: number; y: number } | null>(null)

  const outputText = textNodeContent(latest?.outputs?.[0]?.meta?.text, node?.params)

  useEffect(() => {
    setOutputDraft(textNodeContent(latest?.outputs?.[0]?.meta?.text, node?.params))
  }, [latest?.outputs, node?.params, nodeId])

  if (!node) return null

  const displayOutput = selected ? outputDraft || outputText : outputText
  const busy = nodeBusy(node, latest)
  const generationProgress = generationProgressForNode(node, latest, generationReferences)
  const meta = NODE_COLORS.text

  const persistOutput = (value: string) => {
    setOutputDraft(value)
    const current = useCanvasStore.getState().nodes.find((n) => sid(n.id) === nodeId)?.data.node
    useCanvasStore.getState().updateNodePayload(nodeId, {
      params: { ...(current?.params ?? node.params), lastOutputText: value },
    })
  }

  return (
    <div
      className="relative"
      onPointerDownCapture={(event) => {
        if (event.button !== 0 || !event.isPrimary) {
          lastReaderPointerRef.current = null
          return
        }
        const target = event.target
        if (!(target instanceof Element) || !target.closest('[data-text-output-area]') || target.closest('button, [role="button"], .react-flow__handle')) {
          lastReaderPointerRef.current = null
          return
        }

        const now = performance.now()
        const previous = lastReaderPointerRef.current
        const sameSpot = previous
          && now - previous.timestamp < 350
          && Math.hypot(event.clientX - previous.x, event.clientY - previous.y) <= 6
        if (sameSpot && node.type === 'text' && displayOutput.trim()) {
          lastReaderPointerRef.current = null
          event.preventDefault()
          event.stopPropagation()
          window.dispatchEvent(new CustomEvent('vp-read-text-node', { detail: { nodeId } }))
          return
        }
        lastReaderPointerRef.current = { timestamp: now, x: event.clientX, y: event.clientY }
      }}
      onMouseDownCapture={(event) => {
        if (event.button !== 0 || event.detail < 2) return
        const target = event.target
        if (!(target instanceof Element) || !target.closest('[data-text-output-area]') || target.closest('button, [role="button"], .react-flow__handle')) return
        if (node.type !== 'text' || !displayOutput.trim()) return
        lastReaderPointerRef.current = null
        event.preventDefault()
        event.stopPropagation()
        window.dispatchEvent(new CustomEvent('vp-read-text-node', { detail: { nodeId } }))
      }}
      onDoubleClick={(event) => {
        if (node.type !== 'text' || !displayOutput.trim()) return
        if (!(event.target instanceof Element) || !event.target.closest('[data-text-output-area]')) return
        event.stopPropagation()
        window.dispatchEvent(new CustomEvent('vp-read-text-node', { detail: { nodeId } }))
      }}
    >
      {selected && displayOutput && (
        <NodeFloatingToolbar
          node={node}
          models={props.data.models ?? []}
          onDownload={() => downloadNodeOutput({ node, textContent: displayOutput })}
        />
      )}
      <SplitNodeLayout
        node={node}
        selected={selected}
        busy={busy}
        generationProgress={generationProgress}
        generationTaskStatus={latest?.status ?? null}
        accentColor={meta.color}
        label="Text"
        icon={meta.icon}
        collapsedWidth={268}
        topMinHeight="min-h-[88px]"
        topMinHeightCollapsed={displayOutput ? 'min-h-0' : 'min-h-[128px]'}
        topContent={
          selected ? (
            <textarea
              data-text-output-area
              className="nodrag nowheel h-full max-h-[108px] w-full resize-none whitespace-pre-wrap bg-transparent px-0 py-0 text-[12px] leading-relaxed text-[#222] outline-none placeholder:text-[#b0b0b8]"
              readOnly={Boolean(node.params.customNode)}
              value={displayOutput}
              placeholder={uiText("生成结果…")}
              onMouseDown={(e) => e.stopPropagation()}
              onChange={(e) => persistOutput(e.target.value)}
            />
          ) : displayOutput ? (
            <div data-text-output-area className="w-full max-h-[120px] overflow-hidden"><AgentMarkdown text={displayOutput} className="!text-[12px] !leading-relaxed" compact /></div>
          ) : (
            <div data-text-output-area className="w-full px-0 py-0 text-left text-[12px] text-[#b0b0b8]">{uiText("点击编辑文本")}</div>
          )
        }
        bottom={<SplitNodeEditor node={node} models={props.data.models ?? []} latest={latest} selected={selected} />}
        extra={selected ? <TaskHistoryBar nodeId={node.id} tasks={tasks} latest={latest} /> : null}
      />
    </div>
  )
})

const ImageNodeView = memo(function ImageNodeView(props: NodeProps<FlowNode>) {
  useUiLanguage()
  const nodeId = sid(props.id)
  const selected = useCanvasStore((state) => state.selectedNodeId === nodeId) && !props.dragging
  const node = useNodeData(nodeId)
  const generationReferences = useNodeGenerationReferences(nodeId, node)
  const { tasks, latest } = useNodeTasks(nodeId)
  const assetFallback = nodeMediaUrl(node) || undefined
  const outputs = latest?.outputs ?? []
  const mediaUrl =
    resolveMediaUrl(outputs[0]?.url, outputs[0]?.meta as Record<string, unknown>) ?? assetFallback
  const remote = typeof outputs[0]?.meta?.remoteUrl === 'string' ? String(outputs[0].meta.remoteUrl) : undefined
  const authedMediaUrl = useAuthedMediaUrl(mediaUrl)
  const [cropRequest, setCropRequest] = useState<{ mode: CropMode; source: CropSourceSnapshot } | null>(null)
  useEffect(() => {
    const open = (event: Event) => {
      const detail = (event as CustomEvent<{ nodeId?: string; mode?: CropMode }>).detail
      if (!window.vibepaperDesktop || !node || detail?.nodeId !== nodeId || !['single', 'four', 'nine'].includes(String(detail.mode))) return
      const lockedUrl = authedMediaUrl ?? mediaUrl
      if (!lockedUrl?.startsWith('vibe://')) { toastError(uiText('桌面本地裁剪需要已保存在当前项目中的图片。')); return }
      setCropRequest({ mode: detail.mode!, source: { nodeId, mediaUrl: lockedUrl, sourceNodeMediaUrl: nodeMediaUrl(node),
        outputId: node.currentOutputId, assetId: node.params.assetId as string | number | undefined,
        sourceName: String(node.params.name ?? node.params.title ?? uiText('图片')) } })
    }
    window.addEventListener('vp-plugin-crop', open)
    return () => window.removeEventListener('vp-plugin-crop', open)
  }, [nodeId, node, authedMediaUrl, mediaUrl])
  if (!node) return null
  const busy = nodeBusy(node, latest)
  const generationProgress = generationProgressForNode(node, latest, generationReferences)
  const meta = NODE_COLORS.image

  return (
    <div className="relative">
      {selected && (
        <NodeFloatingToolbar
          node={node}
          models={props.data.models ?? []}
          mediaUrl={authedMediaUrl ?? mediaUrl}
          onDownload={mediaUrl ? () => downloadNodeOutput({ node, mediaUrl }) : undefined}
          onSaveToLibrary={
            latest?.status === 'succeeded'
              ? () => void saveOutputToLibrary(latest.taskId, outputs[0]?.url, remote)
              : undefined
          }
          onCropModeSelect={(mode) => {
            const lockedUrl = authedMediaUrl ?? mediaUrl
            if (!lockedUrl?.startsWith('vibe://')) {
              toastError(uiText("桌面本地裁剪需要已保存在当前项目中的图片。"))
              return
            }
            setCropRequest({
              mode,
              source: {
                nodeId,
                mediaUrl: lockedUrl,
                sourceNodeMediaUrl: nodeMediaUrl(node),
                outputId: node.currentOutputId,
                assetId: node.params.assetId as string | number | undefined,
                sourceName: String(node.params.name ?? node.params.title ?? uiText("图片")),
              },
            })
          }}
        />
      )}
      <SplitNodeLayout
        node={node}
        selected={selected}
        busy={busy}
        generationProgress={generationProgress}
        generationTaskStatus={latest?.status ?? null}
        cropEditing={Boolean(cropRequest)}
        collapsedWidth={Number(node.params.cropPreviewWidth) || (outputs.length > 0 || mediaUrl ? 280 : 204)}
        accentColor={meta.color}
        label="Image"
        icon={meta.icon}
        topUpload={{
          accept: 'image/*',
          onUpload: (f) => uploadNodeOutput(node.id, node, f),
          onDesktopImport: () => importDesktopImageToNode(node.id, node),
        }}
        mediaFrame={outputs.length > 0 || mediaUrl ? 'natural' : 'fill'}
        topMinHeight="min-h-[72px]"
        topMinHeightCollapsed="min-h-[72px]"
        topContent={
          cropRequest ? (
            <ImageCropOverlay
              key={`${nodeId}:${cropRequest.source.mediaUrl}`}
              mediaUrl={cropRequest.source.mediaUrl}
              currentMediaUrl={authedMediaUrl ?? mediaUrl ?? ''}
              mode={cropRequest.mode}
              onModeChange={(mode) => setCropRequest((current) => current ? { ...current, mode } : current)}
              onClose={() => setCropRequest(null)}
              onConfirm={async (artifacts) => {
                const created = await saveCropArtifactsAsNodes(cropRequest.source, cropRequest.mode, artifacts)
                toastSuccess(uiText("已保存 {0} 张裁剪图片并自动编组", { 0: created }))
              }}
            />
          ) : (
            <div className="w-full">
              {Number(node.params.cropIndex) > 0 && (
                <div className="flex h-7 items-center justify-center bg-white text-[11px] font-bold text-[#555]">
                  Crop {Number(node.params.cropIndex)}
                </div>
              )}
              {outputs.length > 0 ? (
                <div className="relative flex h-full w-full items-center justify-center overflow-hidden bg-[#f4f4f9]">
                  <OutputGrid outputs={outputs} />
                </div>
              ) : mediaUrl ? (
                <div className="relative flex h-full w-full items-center justify-center overflow-hidden bg-[#f4f4f9]">
                  <MediaContent url={mediaUrl} outputType="image" naturalSize />
                </div>
              ) : (
                <MediaNodePlaceholder type="image" compact={!selected} />
              )}
            </div>
          )
        }
        bottom={<SplitNodeEditor node={node} models={props.data.models ?? []} latest={latest} selected={selected} />}
        extra={selected ? <TaskHistoryBar nodeId={node.id} tasks={tasks} latest={latest} /> : null}
      />
    </div>
  )
})

const VideoNodeView = memo(function VideoNodeView(props: NodeProps<FlowNode>) {
  useUiLanguage()
  const nodeId = sid(props.id)
  const selected = useCanvasStore((state) => state.selectedNodeId === nodeId) && !props.dragging
  const node = useNodeData(nodeId)
  const generationReferences = useNodeGenerationReferences(nodeId, node)
  const { tasks, latest } = useNodeTasks(nodeId)
  const assetFallback = nodeMediaUrl(node) || undefined
  const out = latest?.outputs?.[0]
  const mediaUrl = resolveMediaUrl(out?.url, out?.meta as Record<string, unknown>) ?? assetFallback
  const remote = typeof out?.meta?.remoteUrl === 'string' ? String(out.meta.remoteUrl) : undefined
  const authedMediaUrl = useAuthedMediaUrl(mediaUrl)
  if (!node) return null
  const busy = nodeBusy(node, latest)
  const generationProgress = generationProgressForNode(node, latest, generationReferences)
  const meta = NODE_COLORS.video

  return (
    <div className="relative">
      {selected && (
        <NodeFloatingToolbar
          node={node}
          models={props.data.models ?? []}
          mediaUrl={authedMediaUrl ?? mediaUrl}
          onDownload={mediaUrl ? () => downloadNodeOutput({ node, mediaUrl }) : undefined}
          onSaveToLibrary={
            latest?.status === 'succeeded'
              ? () => void saveOutputToLibrary(latest.taskId, out?.url, remote)
              : undefined
          }
        />
      )}
      <SplitNodeLayout
        node={node}
        selected={selected}
        busy={busy}
        generationProgress={generationProgress}
        generationTaskStatus={latest?.status ?? null}
        accentColor={meta.color}
        label="Video"
        icon={meta.icon}
        collapsedWidth={mediaUrl ? 280 : 268}
        topUpload={{
          accept: 'video/*',
          onUpload: (f) => uploadNodeOutput(node.id, node, f),
          unavailableReason: isDesktopRuntime() ? uiText("桌面本地暂不支持导入视频素材") : undefined,
        }}
        mediaFrame={mediaUrl ? 'natural' : 'fill'}
        topMinHeight="min-h-[72px]"
        topMinHeightCollapsed="min-h-[72px]"
        topContent={
          mediaUrl ? (
            <div className="relative flex h-full w-full items-center justify-center overflow-hidden bg-[#111]/90">
              <MediaContent
                url={out?.url ?? assetFallback}
                meta={out?.meta as Record<string, unknown>}
                outputType={out?.outputType === 'image' ? 'image' : 'video'}
                naturalSize
              />
            </div>
          ) : (
            <MediaNodePlaceholder type="video" compact={!selected} />
          )
        }
        bottom={<SplitNodeEditor node={node} models={props.data.models ?? []} latest={latest} selected={selected} />}
        extra={selected ? <TaskHistoryBar nodeId={node.id} tasks={tasks} latest={latest} /> : null}
      />
    </div>
  )
})

const AudioNodeView = memo(function AudioNodeView(props: NodeProps<FlowNode>) {
  useUiLanguage()
  const nodeId = sid(props.id)
  const selected = useCanvasStore((state) => state.selectedNodeId === nodeId) && !props.dragging
  const node = useNodeData(nodeId)
  const generationReferences = useNodeGenerationReferences(nodeId, node)
  const { tasks, latest } = useNodeTasks(nodeId)
  const out = latest?.outputs?.[0]
  const assetFallback = nodeMediaUrl(node) || (node?.params.referenceUrl as string) || undefined
  const mediaUrl = resolveMediaUrl(out?.url, out?.meta as Record<string, unknown>) ?? assetFallback
  if (!node) return null
  const busy = nodeBusy(node, latest)
  const generationProgress = generationProgressForNode(node, latest, generationReferences)
  const meta = NODE_COLORS.audio

  return (
    <div className="relative">
      {selected && mediaUrl && (
        <NodeFloatingToolbar
          node={node}
          models={props.data.models ?? []}
          mediaUrl={mediaUrl}
          onDownload={() => downloadNodeOutput({ node, mediaUrl })}
        />
      )}
      <SplitNodeLayout
        node={node}
        selected={selected}
        busy={busy}
        generationProgress={generationProgress}
        generationTaskStatus={latest?.status ?? null}
        accentColor={meta.color}
        label="Audio"
        icon={meta.icon}
        collapsedWidth={mediaUrl || out ? 280 : 268}
        mediaFrame={mediaUrl || out ? undefined : 'fill'}
        topMinHeight="min-h-[72px]"
        topMinHeightCollapsed="min-h-[48px]"
        topUpload={{
          accept: 'audio/*',
          onUpload: (f) => uploadNodeOutput(node.id, node, f),
          unavailableReason: isDesktopRuntime() ? uiText("桌面本地暂不支持导入音频素材") : undefined,
        }}
        topContent={
          mediaUrl || out ? (
            <MediaContent url={out?.url ?? assetFallback} meta={out?.meta as Record<string, unknown>} outputType="audio" />
          ) : (
            <MediaNodePlaceholder type="audio" compact={!selected} />
          )
        }
        bottom={<SplitNodeEditor node={node} models={props.data.models ?? []} latest={latest} selected={selected} />}
        extra={
          selected ? (
            <>
              {latest?.status === 'succeeded' && out?.url ? (
                <div className="mt-2 flex justify-end">
                  <button
                    type="button"
                    onClick={() => void saveOutputToLibrary(latest.taskId, out.url)}
                    className="rounded-lg bg-black/5 px-2.5 py-1.5 text-[11px] font-bold text-[#333] hover:bg-black/10"
                  >
                    {uiText("存入素材库")}</button>
                </div>
              ) : null}
              <TaskHistoryBar nodeId={node.id} tasks={tasks} latest={latest} />
            </>
          ) : null
        }
      />
    </div>
  )
})

const ComposeNodeView = memo(function ComposeNodeView(props: NodeProps<FlowNode>) {
  useUiLanguage()
  const nodeId = sid(props.id)
  const selected = useCanvasStore((state) => state.selectedNodeId === nodeId) && !props.dragging
  const node = useNodeData(nodeId)
  const edges = useCanvasStore((s) => s.edges)
  const allNodes = useCanvasStore((s) => s.nodes)
  const { tasks, latest } = useNodeTasks(nodeId)
  const [busySubmit, setBusySubmit] = useState(false)
  const [estimate, setEstimate] = useState<number | null>(null)
  const [err, setErr] = useState('')

  const excluded = useMemo(() => {
    const raw = (node?.params.excludedInputIds as string[] | undefined) ?? []
    return new Set(raw.map(String))
  }, [node?.params.excludedInputIds])

  const videoInputs = useMemo(() => {
    if (!node) return [] as Array<{ id: string; payload: NodePayload; url?: string; status: string }>
    const desktopMode = isDesktopRuntime()
    const incoming = edges
      .filter((e) => sid(e.target) === sid(node.id) && (!desktopMode || isCanvasEdgeUsable(e)))
      .map((e) => allNodes.find((n) => sid(n.id) === sid(e.source)))
      .filter((n): n is FlowNode => !!n && n.data.node.type === 'video')

    const savedOrder = ((node.params.inputOrder as string[]) ?? []).map(String)
    const byId = new Map(incoming.map((n) => [sid(n.id), n]))
    const orderedIds = [
      ...savedOrder.filter((id) => byId.has(id)),
      ...incoming.map((n) => sid(n.id)).filter((id) => !savedOrder.includes(id)),
    ]

    return orderedIds
      .filter((id) => !excluded.has(id))
      .map((id) => {
        const payload = byId.get(id)!.data.node
        const p = payload.params ?? {}
        const localVideoTask = desktopMode
          ? pickLatestTask(tasks.filter((task) => sid(task.nodeId) === id))
          : null
        const url = desktopMode
          ? localVideoTask?.status === 'succeeded' && localVideoTask.outputs?.[0]?.outputType === 'video'
            ? resolveMediaUrl(localVideoTask.outputs[0].url, localVideoTask.outputs[0].meta as Record<string, unknown>) || undefined
            : undefined
          : resolveMediaUrl((p.lastOutputUrl as string) || (p.url as string) || undefined, undefined) || undefined
        return { id, payload, url, status: desktopMode ? localVideoTask?.status ?? payload.status : payload.status }
      })
  }, [allNodes, edges, excluded, node, tasks])
  const generationReferences = useGenerationReferencePreviews(
    videoInputs.filter((clip) => Boolean(clip.url)).map((clip) => ({ kind: 'video' as const, url: clip.url })),
  )

  useEffect(() => {
    if (!node) return
    const ids = videoInputs.map((c) => c.id)
    const prev = ((node.params.inputOrder as string[]) ?? []).map(String)
    if (ids.length === prev.length && ids.every((id, i) => id === prev[i])) return
    useCanvasStore.getState().updateNodePayload(nodeId, {
      params: { ...node.params, inputOrder: ids },
    })
  }, [node, nodeId, videoInputs])

  useEffect(() => {
    if (isDesktopRuntime()) {
      setEstimate(null)
      return
    }
    let cancelled = false
    void api<{ estimatedCost: number }>('/models/estimate', {
      method: 'POST',
      body: JSON.stringify({
        modelType: 'compose',
        modelParams: { operation: 'compose', count: 1 },
        count: 1,
      }),
    })
      .then((res) => {
        if (!cancelled && typeof res.estimatedCost === 'number') setEstimate(res.estimatedCost)
      })
      .catch(() => {
        if (!cancelled) setEstimate(15)
      })
    return () => {
      cancelled = true
    }
  }, [])

  if (!node) return null

  const out = latest?.outputs?.[0]
  const mediaUrl =
    resolveMediaUrl(out?.url, out?.meta as Record<string, unknown>) ||
    (node.params.url as string | undefined) ||
    (node.params.lastOutputUrl as string | undefined)
  const busy = nodeBusy(node, latest) || busySubmit
  const generationProgress = generationProgressForNode(node, latest, generationReferences)
  const meta = NODE_COLORS.compose
  const readyClips = videoInputs.filter((c) => Boolean(c.url))
  const desktopMode = isDesktopRuntime()
  const desktopComposeReady = !desktopMode || typeof window.vibepaperDesktop?.composeVideos === 'function'
  const canCompose = readyClips.length >= 2 && !busy && desktopComposeReady
  const cost = estimate ?? 15

  const removeClip = (clipId: string) => {
    const current = useCanvasStore.getState().nodes.find((n) => sid(n.id) === nodeId)?.data.node
    const prev = ((current?.params.excludedInputIds as string[]) ?? []).map(String)
    if (prev.includes(clipId)) return
    useCanvasStore.getState().updateNodePayload(nodeId, {
      params: {
        ...(current?.params ?? node.params),
        excludedInputIds: [...prev, clipId],
        inputOrder: ((current?.params.inputOrder as string[]) ?? []).filter((id) => sid(id) !== clipId),
      },
    })
  }

  const doCompose = async () => {
    if (!canCompose) {
      setErr(readyClips.length < 2 ? uiText("至少需要 2 个就绪的视频输入") : uiText("任务进行中"))
      return
    }
    setBusySubmit(true)
    setErr('')
    try {
      if (desktopMode) {
        await submitComposeNodeTask(node.id, readyClips.map((c) => c.id))
      } else {
        await submitNodeTask(
          node.id,
          'compose-1.0',
          {
            operation: 'compose',
            inputNodeIds: readyClips.map((c) => c.id),
            inputUrls: readyClips.map((c) => c.url).filter(Boolean),
            count: 1,
          },
          cost,
        )
      }
      toastSuccess(uiText("合成任务已提交"))
    } catch (e) {
      const message = (e as Error).message
      setErr(message)
      toastError(message)
    } finally {
      setBusySubmit(false)
    }
  }

  return (
    <div className="relative">
      {selected && mediaUrl && (
        <NodeFloatingToolbar
          node={node}
          models={props.data.models ?? []}
          mediaUrl={mediaUrl}
          onDownload={() => downloadNodeOutput({ node, mediaUrl })}
        />
      )}
      <SplitNodeLayout
        node={node}
        selected={selected}
        busy={busy}
        generationProgress={generationProgress}
        generationTaskStatus={latest?.status ?? null}
        accentColor={meta.color}
        label="Compose"
        icon={Clapperboard}
        topMinHeight="min-h-[88px]"
        topMinHeightCollapsed="min-h-[72px]"
        mediaFrame={mediaUrl ? 'natural' : undefined}
        topContent={
          <div className="relative flex h-full w-full items-center justify-center overflow-hidden rounded-xl bg-[#111]/90">
            {mediaUrl ? (
              <MediaContent
                url={out?.url ?? (node.params.url as string | undefined)}
                meta={out?.meta as Record<string, unknown>}
                outputType="video"
                naturalSize
              />
            ) : (
              <div className="flex flex-col items-center gap-1 text-[#b0b0b8]">
                <Clapperboard size={22} />
                <span className="text-[11px] font-semibold">{uiText("连接视频后合成")}</span>
              </div>
            )}
            {videoInputs.length > 0 && (
              <span className="absolute right-1.5 top-1.5 rounded-md bg-black/70 px-1.5 py-0.5 text-[10px] font-bold text-white">
                {videoInputs.length}
              </span>
            )}
          </div>
        }
        bottom={node.params.customNode ? <SplitNodeEditor node={node} models={props.data.models ?? []} latest={latest} selected={selected} /> :
          <div className="nodrag nowheel flex flex-col">
            <div className="flex items-center justify-between border-b border-black/6 px-3.5 py-2.5">
              <span className="text-[13px] font-bold text-[#222]">{uiText("时间线")}</span>
              <div className="flex items-center gap-2 text-[11px] font-semibold text-[#888]">
                <Play size={12} />
                <span>
                  {readyClips.length}/{Math.max(videoInputs.length, 2)}
                </span>
              </div>
            </div>

            <div className="max-h-[280px] space-y-2 overflow-y-auto px-3 py-2.5">
              {videoInputs.length === 0 && (
                <p className="py-4 text-center text-[12px] text-[#999]">{uiText("将至少 2 个视频节点连到本节点")}</p>
              )}
              {videoInputs.map((clip, i) => (
                <ComposeClipRow key={clip.id} index={i} url={clip.url} status={clip.status} onRemove={() => removeClip(clip.id)} />
              ))}
            </div>

            {err && (
              <div className="mx-3 mb-2 rounded-lg bg-red-50 px-2 py-1.5 text-[11px] font-semibold text-red-700">{err}</div>
            )}

            <div className="flex items-center gap-2 border-t border-black/6 px-3.5 py-2.5">
              <span className={`flex-1 text-[12px] font-semibold ${canCompose ? 'text-emerald-600' : 'text-[#999]'}`}>
                {desktopMode && !desktopComposeReady
                  ? uiText("桌面本地合成服务尚未接入")
                  : canCompose
                    ? uiText("可以合成")
                    : readyClips.length < 2
                      ? uiText("还差 {0} 个就绪视频", { 0: 2 - readyClips.length })
                      : uiText("请稍候…")}
              </span>
              {!desktopMode && <span className="text-[11px] font-bold text-[#888]">~{cost}</span>}
              <button
                type="button"
                disabled={!canCompose}
                onClick={() => void doCompose()}
                className="h-9 min-w-[72px] rounded-xl bg-[#111] px-4 text-[13px] font-bold text-white disabled:cursor-not-allowed disabled:bg-[#ccc]"
              >
                {busy ? uiText("合成中") : uiText("合成")}
              </button>
            </div>
          </div>
        }
        extra={selected ? <TaskHistoryBar nodeId={node.id} tasks={tasks} latest={latest} /> : null}
      />
    </div>
  )
})

function ComposeClipRow({
  index,
  url,
  status,
  onRemove,
}: {
  index: number
  url?: string
  status: string
  onRemove: () => void
}) {
  useUiLanguage()
  const src = useAuthedMediaUrl(url)
  const [duration, setDuration] = useState<number | null>(null)
  const ready = Boolean(url)
  const badge = statusBadge(status)

  useEffect(() => {
    if (!src) {
      setDuration(null)
      return
    }
    const video = document.createElement('video')
    video.preload = 'metadata'
    video.src = src
    const onMeta = () => {
      if (Number.isFinite(video.duration)) setDuration(video.duration)
    }
    video.addEventListener('loadedmetadata', onMeta)
    return () => {
      video.removeEventListener('loadedmetadata', onMeta)
      video.src = ''
    }
  }, [src])

  return (
    <div className="rounded-xl bg-[#f7f7f9] px-2.5 py-2">
      <div className="mb-1.5 flex items-center gap-2">
        <span className="flex h-5 w-5 items-center justify-center rounded-md bg-white text-[11px] font-bold text-[#555] ring-1 ring-black/6">
          {index + 1}
        </span>
        <span className="text-[12px] font-bold text-[#333]">Video</span>
        <span
          className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
            ready ? 'bg-emerald-100 text-emerald-700' : badge.cls
          }`}
        >
          {ready ? uiText("就绪") : badge.text}
        </span>
        <span className="ml-auto text-[11px] font-semibold text-[#888]">
          {duration != null ? `${duration.toFixed(1)}s` : '—'}
        </span>
        <button
          type="button"
          className="nodrag rounded-md p-0.5 text-[#aaa] hover:bg-black/5 hover:text-[#666]"
          title={uiText("从时间线移除")}
          onClick={onRemove}
        >
          <X size={13} />
        </button>
      </div>
      <ComposeFilmstrip url={url} />
    </div>
  )
}

function ComposeFilmstrip({ url }: { url?: string }) {
  useUiLanguage()
  const src = useAuthedMediaUrl(url)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    setReady(false)
    if (!src) return
    let cancelled = false
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.preload = 'auto'
    video.src = src

    const drawFrames = async () => {
      const canvas = canvasRef.current
      if (!canvas || cancelled) return
      const count = 6
      const fw = 72
      const fh = 40
      canvas.width = fw * count
      canvas.height = fh
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 1
      try {
        for (let i = 0; i < count; i++) {
          const t = Math.min(duration * ((i + 0.15) / count), Math.max(0, duration - 0.05))
          await new Promise<void>((resolve) => {
            const onSeeked = () => {
              video.removeEventListener('seeked', onSeeked)
              resolve()
            }
            video.addEventListener('seeked', onSeeked)
            try {
              video.currentTime = t
            } catch {
              resolve()
            }
          })
          if (cancelled) return
          ctx.drawImage(video, i * fw, 0, fw, fh)
        }
        if (!cancelled) setReady(true)
      } catch {
        /* canvas may be tainted; fall through to video fallback */
      }
    }

    const onLoaded = () => {
      void drawFrames()
    }
    video.addEventListener('loadeddata', onLoaded)
    video.load()
    return () => {
      cancelled = true
      video.removeEventListener('loadeddata', onLoaded)
      video.src = ''
    }
  }, [src])

  if (!src) return <div className="h-10 w-full rounded-lg bg-[#e8e8ec]" />
  return (
    <div className="relative h-10 w-full overflow-hidden rounded-lg bg-[#111]">
      <canvas ref={canvasRef} className={`h-full w-full object-cover ${ready ? 'opacity-100' : 'opacity-0'}`} />
      {!ready && <video src={src} muted playsInline className="absolute inset-0 h-full w-full object-cover opacity-80" />}
    </div>
  )
}

export const nodeTypes = {
  text: TextNodeView,
  image: ImageNodeView,
  video: VideoNodeView,
  audio: AudioNodeView,
  compose: ComposeNodeView,
  director: DirectorNodeView,
}
