import { ArrowLeft, Check, ChevronRight, Cpu, SlidersHorizontal, Zap } from 'lucide-react'
import { useState, type CSSProperties, type PointerEvent } from 'react'
import { ModelBrandIcon } from '@/components/ui/ModelBrandIcon'
import type { AgentThinkingLevel, DesktopAgentModel } from '@/desktop/desktop-bridge'
import { t as uiText } from '@/lib/i18n'
import type { AgentPanelDesktopAdapter } from './AgentPanel'

export function AgentModelIcon({ model }: { model?: DesktopAgentModel }) {
  if (!model) return <Cpu size={16} />
  return <ModelBrandIcon desktop symbol="settings" size={16}
    model={{ name: model.apiModelId, displayName: model.displayName, provider: model.brandId || model.providerId }} />
}

function tokenCount(tokens: number) {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(2))}M`
  if (tokens >= 1_000) return `${Number((tokens / 1_000).toFixed(1))}K`
  return tokens.toLocaleString()
}

const effortLabel = (level?: AgentThinkingLevel) => {
  switch (level) {
    case 'low': return uiText('低')
    case 'medium': return uiText('中')
    case 'high': return uiText('高')
    case 'xhigh': return uiText('极高')
    default: return uiText('默认')
  }
}

export function ThinkingControl({ model, level, onChange }: {
  model: DesktopAgentModel; level?: AgentThinkingLevel; onChange?: (level?: AgentThinkingLevel) => void
}) {
  const [drag, setDrag] = useState<number | null>(null)
  const levels = model.thinkingLevels ?? []
  if (!levels.length || !onChange) {
    return <p className="vp-effort-fixed">{uiText('此模型使用默认思考设置')}</p>
  }
  const index = level ? levels.indexOf(level) + 1 : 0
  const label = effortLabel(levels[index - 1])
  const progress = drag ?? index / levels.length
  function followPointer(event: PointerEvent<HTMLInputElement>) {
    if (!event.isPrimary || !(event.buttons & 1)) return
    // The native slider reserves half of the 24px thumb at each end.
    const bounds = event.currentTarget.getBoundingClientRect()
    setDrag(Math.min(1, Math.max(0, (event.clientX - bounds.left - 12) / (bounds.width - 24))))
  }
  return (
    <label className="vp-effort" data-dragging={drag !== null} data-default={progress === 0}
      style={{ '--effort': progress } as CSSProperties}>
      <span className="vp-effort-label">{uiText('思考强度')}<span key={label}>{label}</span></span>
      <span className="vp-effort-track">
        <span className="vp-effort-stops" aria-hidden>
          <span className="vp-effort-fill" />
          {['default', ...levels].map((item, i) => <i key={item} data-lit={i / levels.length < progress} />)}
        </span>
        <span className="vp-effort-thumb" aria-hidden />
        <input type="range" min={0} max={levels.length} step={1} value={index}
          aria-label={uiText('思考强度')} aria-valuetext={label}
          onPointerDown={followPointer} onPointerMove={followPointer}
          onPointerCancel={() => setDrag(null)} onPointerUp={() => setDrag(null)}
          onLostPointerCapture={() => setDrag(null)} onBlur={() => setDrag(null)}
          onChange={event => onChange(levels[event.currentTarget.valueAsNumber - 1])} />
      </span>
    </label>
  )
}

export function AgentModelMenu({ adapter, current, list, onNavigate, onDismiss, onConfigure }: {
  adapter: Pick<AgentPanelDesktopAdapter, 'modelOptions' | 'providerNames' | 'onSelectModel' | 'thinkingLevel' | 'onSelectThinkingLevel'>
  current?: DesktopAgentModel; list: boolean
  onNavigate: (list: boolean) => void; onDismiss: () => void; onConfigure: () => void
}) {
  if (!list && current) {
    return (
      <div className="vp-model-summary">
        <button type="button" className="vp-model-current" aria-label={uiText('切换 Agent 模型')} onClick={() => onNavigate(true)}>
          <AgentModelIcon model={current} />
          <span className="truncate">{current.displayName}</span>
          <ChevronRight size={14} />
        </button>
        <ThinkingControl model={current} level={adapter.thinkingLevel} onChange={adapter.onSelectThinkingLevel} />
      </div>
    )
  }
  const models = adapter.modelOptions ?? []
  return <>
    <div className="vp-composer-menu-heading">
      <button type="button" aria-label={uiText('返回')} onClick={() => current ? onNavigate(false) : onDismiss()}>
        <ArrowLeft size={15} />
      </button>
      {uiText('Agent 模型')}
    </div>
    <div className="vp-model-choices" role="menu" aria-label={uiText('Agent 模型')}>
      {models.map(model => {
        const selected = model.id === current?.id
        const provider = adapter.providerNames?.[model.providerId] ?? model.providerId
        const info = model.thinkingLevels?.length
          ? uiText('{0} · 工具调用与可调节思考强度', { 0: provider })
          : uiText('{0} · 文本对话与工具调用', { 0: provider })
        return <button type="button" key={model.id} className="vp-model-choice" role="menuitemradio" aria-checked={selected}
          onClick={() => {
            if (!selected) void adapter.onSelectModel?.(model.id)
            onDismiss()
          }}>
          <AgentModelIcon model={model} />
          <span className="vp-model-info">
            <span className="vp-model-name">
              <span className="truncate" title={model.displayName}>{model.displayName}</span>
              {model.contextWindow && model.contextMetadataStatus !== 'application-budget' &&
                <span className="vp-model-window" title={uiText('上下文窗口')}>· {tokenCount(model.contextWindow)}</span>}
              {selected && <Check className="ml-auto" size={14} />}
            </span>
            <span className="truncate" title={info}>{info}</span>
            {model.maxTokens && <span className="vp-model-tokens" title={model.maxTokens.toLocaleString()}>
              <Zap size={11} fill="currentColor" />
              {model.maxTokensMetadataStatus === 'application-cap'
                ? uiText('应用输出上限 {0} Token', { 0: tokenCount(model.maxTokens) })
                : uiText('最大输出 {0} Token', { 0: tokenCount(model.maxTokens) })}
            </span>}
          </span>
        </button>
      })}
      {!models.length && <p className="vp-menu-hint">{uiText('请先配置支持工具调用的文本模型。')}</p>}
      <button type="button" className="vp-composer-option" role="menuitem" onClick={onConfigure}><SlidersHorizontal size={15} />{uiText('自定义配置')}</button>
    </div>
  </>
}
