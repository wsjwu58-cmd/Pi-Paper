import { t as uiText, useUiLanguage } from '@/lib/i18n'
import { useRef, useState, type ReactNode } from 'react'
import { Handle, Position } from '@xyflow/react'
import { ArrowUpFromLine } from 'lucide-react'
import type { NodeIconComponent } from './NodeTypeIcons'
import type { NodePayload } from '@/lib/types'
import { sid } from '@/lib/ids'
import { statusBadge } from './NodeShell'
import { GenerationProgress } from './GenerationProgress'
import { NodeActivityContext, resolveGenerationProgressStatus, type GenerationModality, type GenerationProgressInput, type NodeActivity } from './generation-progress'
import './generation-progress.css'
import { SoftCollapse, useAnimatedNodeGeometry, useNodeArrival } from '../canvasMotion'
import { readNodeDefinition } from '../nodeDefinitionCatalog'

export function SplitNodeLayout({
  node,
  selected,
  busy = false,
  submitting = false,
  accentColor,
  label,
  icon: Icon,
  topContent,
  topUpload,
  bottom,
  extra,
  topMinHeight = 'min-h-[72px]',
  topMinHeightCollapsed = 'min-h-0',
  mediaFrame,
  collapsedWidth = 280,
  generationProgress,
  cropEditing = false,
}: {
  node: NodePayload
  selected: boolean
  /** Older workspace callers only expose the active flag. */
  busy?: boolean
  submitting?: boolean
  accentColor: string
  label: string
  icon: NodeIconComponent
  topContent: ReactNode
  topUpload?: {
    accept: string
    onUpload: (file: File) => void | Promise<void>
    onDesktopImport?: () => void | Promise<void>
    unavailableReason?: string
  }
  bottom: ReactNode
  extra?: ReactNode
  topMinHeight?: string
  topMinHeightCollapsed?: string
  /** Media outputs size the node from the media's own aspect ratio; 'fill' renders a flush placeholder card. */
  mediaFrame?: 'natural' | 'fill'
  /** Optional compact card width; selected cards retain their editor width. */
  collapsedWidth?: number
  /** A real queued/running task from the node task feed. */
  generationProgress?: GenerationProgressInput | null
  /** Inline crop controls extend the selected image frame and need to remain visible. */
  cropEditing?: boolean
}) {
  useUiLanguage()
  const nodeId = sid(node.id)
  const badge = statusBadge(node.status)
  const ringCls = selected ? 'ring-[#111]/35' : 'ring-black/5'
  const custom = node.params.customNode as { title?: string } | undefined
  const expanded = selected
  const shellRef = useRef<HTMLDivElement>(null)
  const [activity, setActivity] = useState<NodeActivity | null>(null)
  useAnimatedNodeGeometry(nodeId, shellRef)
  const arrivalClass = useNodeArrival(nodeId)
  const nodeExecutionStatus = String(node.execStatus || node.status || '').toLowerCase()
  const progressStatus = !cropEditing && generationProgress
    ? resolveGenerationProgressStatus(
        generationProgress.status,
        nodeExecutionStatus,
        generationProgress.taskId,
        node.currentOutputId,
      )
    : null
  const localActivity: NodeActivity | null = submitting ? 'submitting' : busy ? 'executing' : activity
  const progress = generationProgress && progressStatus
    ? { ...generationProgress, status: progressStatus }
    : !cropEditing && localActivity
      ? { modality: node.type as GenerationModality, status: localActivity }
      : null
  const fullPreview = Boolean(mediaFrame || progress)

  const showStatusBadge = expanded || ['queued', 'running', 'failed'].includes(nodeExecutionStatus)
  const displayTitle =
    custom?.title
    ?? (typeof node.params.title === 'string' && node.params.title.trim() ? node.params.title.trim() : undefined)
    ?? (typeof node.params.name === 'string' && node.params.name.trim() ? node.params.name.trim() : undefined)
    ?? uiText(readNodeDefinition(node.params.nodeDefinition)?.snapshot.name ?? label)

  return (
    <div
      ref={shellRef}
      className={`vp-node-shell relative flex flex-col items-center ${arrivalClass}`}
      style={{ width: expanded ? 440 : collapsedWidth }}
    >
      <div className="vp-node-preview relative" style={{ width: cropEditing ? '100%' : expanded ? 240 : collapsedWidth }}>
        <div className="mb-1.5 flex items-center gap-1.5 px-0.5 text-[12px] font-medium text-[#8e8e93]">
          <Icon size={14} className="shrink-0" />
          <span className="truncate">{displayTitle}</span>
          {showStatusBadge && (
            <span className={`ml-auto shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-bold ${badge.cls}`}>
              {uiText(badge.text)}
            </span>
          )}
        </div>
        <div
          className={`relative w-full ${cropEditing ? 'overflow-visible' : 'overflow-hidden'} rounded-[16px] bg-white shadow-[0_8px_28px_rgba(15,23,42,0.10)] ring-1 ${ringCls}`}
          style={{ outline: progress ? '1px solid rgb(140 145 156 / 28%)' : node.status === 'running' ? `2px solid ${accentColor}` : undefined }}
        >
          <Handle
            type="target"
            position={Position.Left}
            id="input"
            className="!h-3.5 !w-3.5 !border-2 !border-white !bg-[#c0c0c4]"
            onClick={(e) => {
              e.stopPropagation()
              window.dispatchEvent(
                new CustomEvent('vp-create-downstream-node', {
                  detail: { nodeId, x: e.clientX, y: e.clientY, direction: 'upstream' },
                }),
              )
            }}
          />
          <div className={fullPreview ? 'p-0' : expanded ? 'px-3 py-2.5' : 'px-3.5 py-3'}>
            {expanded && !custom && topUpload && (
              <div className={fullPreview ? 'absolute right-2 top-2 z-10' : 'mb-1.5 flex justify-end'}>
                <label
                  className={`nodrag nowheel flex h-6 w-6 items-center justify-center rounded-lg bg-[#f0f0f2] ring-1 ring-black/6 ${topUpload.unavailableReason ? 'cursor-not-allowed text-[#b0b0b8]' : 'cursor-pointer text-[#888] hover:bg-[#e8e8ec]'}`}
                  title={topUpload.unavailableReason || uiText("上传素材")}
                  aria-disabled={Boolean(topUpload.unavailableReason)}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    if (topUpload.unavailableReason) {
                      e.preventDefault()
                      return
                    }
                    if ((window.vibepaperDesktop || window.location.protocol === 'vibe:') && topUpload.onDesktopImport) {
                      e.preventDefault()
                      void topUpload.onDesktopImport()
                    }
                  }}
                >
                  <ArrowUpFromLine size={12} />
                  <input
                    type="file"
                    accept={topUpload.accept}
                    className="hidden"
                    disabled={Boolean(topUpload.unavailableReason)}
                    onChange={(e) => {
                      const f = e.target.files?.[0]
                      if (f) void topUpload.onUpload(f)
                      e.target.value = ''
                    }}
                  />
                </label>
              </div>
            )}
            <div
              className={
                mediaFrame === 'natural'
                  ? `relative flex w-full items-start justify-center ${cropEditing ? 'overflow-visible' : 'overflow-hidden'}`
                  : mediaFrame === 'fill'
                    ? 'relative flex w-full items-center justify-center overflow-hidden'
                    : progress
                      ? 'relative flex aspect-video w-full min-h-[120px] max-h-none items-start justify-center overflow-hidden'
                      : `relative flex ${expanded ? topMinHeight : topMinHeightCollapsed} max-h-[160px] items-start justify-center overflow-hidden`
              }
            >
              {topContent}
              {progress && <GenerationProgress {...progress} />}
            </div>
          </div>
          <Handle
            type="source"
            position={Position.Right}
            id="output"
            className="!h-3.5 !w-3.5 !border-2 !border-white !bg-[#c0c0c4]"
            onClick={(e) => {
              e.stopPropagation()
              window.dispatchEvent(
                new CustomEvent('vp-create-downstream-node', {
                  detail: { nodeId, x: e.clientX, y: e.clientY, direction: 'downstream' },
                }),
              )
            }}
          />
        </div>
      </div>

      <SoftCollapse open={expanded} className="w-full">
          <div className="flex h-5 w-full items-center justify-center">
            <div className="h-full w-px bg-[#c0c0c4]" />
          </div>

          <div className={`w-full rounded-[20px] bg-white shadow-[0_8px_28px_rgba(15,23,42,0.12)] ring-1 ${ringCls}`}>
            <NodeActivityContext.Provider value={setActivity}>{bottom}</NodeActivityContext.Provider>
          </div>

          {extra}
      </SoftCollapse>
    </div>
  )
}
