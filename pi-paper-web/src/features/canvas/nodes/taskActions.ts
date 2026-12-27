import { t as uiText } from '@/lib/i18n'
import { api, apiUrl } from '@/lib/api'
import { sid } from '@/lib/ids'
import type { Id, NodePayload } from '@/lib/types'
import { useCanvasStore } from '../canvasStore'
import { isDesktopRuntime } from '../canvasPort'

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'expired'])

export function syncExecFields(status: string): Pick<NodePayload, 'status' | 'execStatus'> {
  return { status, execStatus: status }
}

/** 立刻把节点执行态写回画布服务，避免只改本地 store、Agent 摘要仍读到 running。 */
export async function persistNodeExec(nodeId: Id, patch: Partial<NodePayload>): Promise<void> {
  // Desktop node changes are persisted by CanvasPage through the local canvas bridge.
  if (isDesktopRuntime()) return
  const canvasId = useCanvasStore.getState().canvas?.canvas.id
  if (canvasId == null) return
  try {
    await api(`/canvases/${sid(canvasId)}/nodes/${sid(nodeId)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    })
  } catch {
    /* 整表防抖保存仍会带上；这里失败不打断生成回写 */
  }
}

export async function submitNodeTask(
  nodeId: Id,
  modelType: string,
  modelParams: Record<string, unknown>,
  estimatedCost = 8,
  desktopOptions?: { providerType?: 'local' | 'cloud' | 'extension'; providerId?: string; modelId?: string },
) {
  if (isDesktopRuntime()) {
    const bridge = window.vibepaperDesktop
    if (!bridge) throw new Error(uiText("桌面本地服务尚未就绪，无法创建生成任务。"))
    const activeProject = await bridge.getActiveProject()
    if (!activeProject) throw new Error(uiText("没有打开的本地项目，无法创建生成任务。"))
    const initialCanvas = useCanvasStore.getState().canvas
    if (!initialCanvas) throw new Error(uiText("画布尚未加载，无法创建本地任务。"))
    const initialNode = useCanvasStore.getState().nodes.find((item) => sid(item.id) === sid(nodeId))?.data.node
    const localWorkflow = desktopOptions?.providerType === 'local' && desktopOptions.providerId === 'comfyui'
      && /^local-comfyui-[a-f0-9]{24}$/.test(modelType)
    if (initialNode?.params.nodeDefinition || desktopOptions?.providerType === 'extension' || localWorkflow) {
      const { flushCanvasPersistence } = await import('../canvasPersistence')
      await flushCanvasPersistence(activeProject.projectId, sid(initialCanvas.canvas.id))
    }
    const canvas = useCanvasStore.getState().canvas
    if (!canvas) throw new Error(uiText("画布尚未加载，无法创建本地任务。"))
    const node = useCanvasStore.getState().nodes.find((item) => sid(item.id) === sid(nodeId))?.data.node
    const modality = node?.type
    if (modality !== 'text' && modality !== 'image' && modality !== 'video' && modality !== 'audio') {
      throw new Error(uiText("此节点类型尚未接入桌面本地生成。"))
    }
    if (modality === 'audio' && !localWorkflow) {
      if (desktopOptions?.providerType === 'local' && modelType === 'local-sapi-tts') {
        if (typeof bridge.getLocalAudioModel !== 'function') {
          throw new Error(uiText("桌面本地语音服务尚未接入。"))
        }
        const audioModel = await bridge.getLocalAudioModel()
        if (!audioModel?.available || audioModel.modelId !== 'local-sapi-tts') {
          throw new Error(uiText("Windows SAPI 本地语音模型在当前平台不可用。"))
        }
      } else if ((desktopOptions?.providerType !== 'cloud' && desktopOptions?.providerType !== 'extension') || !desktopOptions.providerId || !desktopOptions.modelId) {
        throw new Error(uiText("请选择已配置并启用的官方音频模型。"))
      }
    }
    const rawPrompt = typeof modelParams.prompt === 'string' ? modelParams.prompt.trim() : ''
    const operation = typeof modelParams.operation === 'string' ? modelParams.operation.trim() : ''
    const imageOperationPrompt = modality === 'image' && (operation === '扩图' || operation === 'outpaint_image')
      ? uiText("扩展画面边缘，保持主体完整")
      : modality === 'image' && (operation === '超分' || operation === 'upscale_image')
        ? uiText("提升清晰度与细节")
        : ''
    const localOperationPrompt = modality === 'image' && operation === '裁剪'
      ? uiText("对输入图片执行裁剪")
      : modality === 'image' && operation === '三视图'
        ? uiText("基于输入图片制作三视图")
        : modality === 'video' && operation === '剪辑'
          ? uiText("按指定起止时间剪辑输入视频")
          : modality === 'video' && operation === '提帧'
            ? uiText("从输入视频提取指定时间的画面")
            : modality === 'video' && operation === '超分'
              ? uiText("将输入视频缩放到指定分辨率")
              : ''
    const prompt = rawPrompt || imageOperationPrompt || localOperationPrompt
    if (!prompt && !localWorkflow) throw new Error(uiText("请先填写生成提示词。"))

    const { prompt: _prompt, ...parameters } = modelParams
    const task = await bridge.createGenerationTask({
      projectId: activeProject.projectId,
      canvasId: sid(canvas.canvas.id),
      canvasVersion: canvas.canvas.version,
      nodeId: sid(nodeId),
      prompt,
      idempotencyKey: crypto.randomUUID(),
      providerType: desktopOptions?.providerType ?? 'cloud',
      ...(desktopOptions?.providerId ? { providerId: desktopOptions.providerId } : {}),
      ...(desktopOptions?.modelId ? { modelId: desktopOptions.modelId } : {}),
      modality,
      parameters,
    })
    if (!task) throw new Error(uiText("本地生成任务没有创建成功。"))
    const queued = {
      ...syncExecFields('queued'),
      params: {
        ...(useCanvasStore.getState().nodes.find((item) => sid(item.id) === sid(nodeId))?.data.node.params ?? {}),
        ...modelParams,
        model: modelType,
      },
      currentOutputId: task.taskId,
    }
    useCanvasStore.getState().updateNodePayload(nodeId, queued)
    window.dispatchEvent(new CustomEvent('vp-task-updated', { detail: { taskId: task.taskId, nodeId: sid(nodeId) } }))
    return task.taskId
  }

  const { useAuth } = await import('@/lib/auth')
  const canvas = useCanvasStore.getState().canvas
  const user = useAuth.getState().user
  const res = await api<{ taskId: string }>('/tasks', {
    method: 'POST',
    idempotencyKey: crypto.randomUUID().replace(/-/g, ''),
    body: JSON.stringify({
      userId: user?.id,
      nodeId,
      canvasId: canvas?.canvas.id,
      modelType,
      modelParams,
      estimatedCost,
      source: 'user',
    }),
  })
  const queued = {
    ...syncExecFields('queued'),
    params: {
      ...(useCanvasStore.getState().nodes.find((n) => sid(n.id) === sid(nodeId))?.data.node.params ?? {}),
      ...modelParams,
    },
    currentOutputId: res.taskId,
  }
  useCanvasStore.getState().updateNodePayload(nodeId, queued)
  void persistNodeExec(nodeId, queued)
  useAuth.getState().refreshAccount()
  window.dispatchEvent(new CustomEvent('vp-task-updated', { detail: { taskId: res.taskId, nodeId: sid(nodeId) } }))
  const es = new EventSource(apiUrl(`/tasks/${res.taskId}/events`))
  es.onmessage = (ev) => {
    try {
      const d = JSON.parse(ev.data)
      const status = d.status as string | undefined
      if (!status) return
      const patch: Record<string, unknown> = { ...syncExecFields(status) }
      if (status === 'succeeded' && d.outputs?.[0]) {
        const out = d.outputs[0] as { url?: string; meta?: Record<string, unknown> }
        const node = useCanvasStore.getState().nodes.find((n) => sid(n.id) === sid(nodeId))?.data.node
        const url = out.url || (typeof out.meta?.remoteUrl === 'string' ? out.meta.remoteUrl : undefined)
        if (node && url) {
          patch.params = { ...node.params, url, lastOutputUrl: url }
        }
      }
      useCanvasStore.getState().updateNodePayload(nodeId, patch as never)
      if (TERMINAL.has(status)) {
        void persistNodeExec(nodeId, patch as Partial<NodePayload>)
        es.close()
        useAuth.getState().refreshAccount()
        window.dispatchEvent(
          new CustomEvent('vp-task-updated', { detail: { taskId: res.taskId, nodeId: sid(nodeId) } }),
        )
      }
    } catch {
      /* ignore */
    }
  }
  es.onerror = () => {
    window.dispatchEvent(new CustomEvent('vp-task-updated', { detail: { taskId: res.taskId, nodeId: sid(nodeId) } }))
  }
  return res.taskId
}

/** Submit the original Compose node through the local FFmpeg task bridge. */
export async function submitComposeNodeTask(nodeId: Id, inputNodeIds: string[]): Promise<string> {
  if (!isDesktopRuntime()) throw new Error(uiText("本地视频合成接口仅适用于桌面项目。"))
  const bridge = window.vibepaperDesktop
  if (!bridge?.composeVideos) throw new Error(uiText("桌面本地视频合成服务尚未就绪。"))
  const canvas = useCanvasStore.getState().canvas
  if (!canvas) throw new Error(uiText("画布尚未加载，无法创建本地合成任务。"))
  const activeProject = await bridge.getActiveProject()
  if (!activeProject) throw new Error(uiText("没有打开的本地项目，无法创建本地合成任务。"))
  const node = useCanvasStore.getState().nodes.find((item) => sid(item.id) === sid(nodeId))?.data.node
  if (!node || node.type !== 'compose') throw new Error(uiText("合成节点已不存在。"))
  if (inputNodeIds.length < 2 || new Set(inputNodeIds).size !== inputNodeIds.length) {
    throw new Error(uiText("合成至少需要 2 个不重复的视频输入。"))
  }

  const task = await bridge.composeVideos({
    projectId: activeProject.projectId,
    canvasId: sid(canvas.canvas.id),
    canvasVersion: canvas.canvas.version,
    nodeId: sid(nodeId),
    idempotencyKey: crypto.randomUUID(),
    inputNodeIds,
  })
  if (!task?.taskId) throw new Error(uiText("本地合成任务没有创建成功。"))

  const current = useCanvasStore.getState().nodes.find((item) => sid(item.id) === sid(nodeId))?.data.node
  useCanvasStore.getState().updateNodePayload(nodeId, {
    ...syncExecFields(task.status),
    params: {
      ...(current?.params ?? node.params),
      operation: 'compose',
      count: 1,
      inputNodeIds,
      model: task.modelId ?? 'compose-1.0',
    },
    currentOutputId: task.taskId,
  })
  window.dispatchEvent(new CustomEvent('vp-task-updated', { detail: { taskId: task.taskId, nodeId: sid(nodeId) } }))
  return task.taskId
}
