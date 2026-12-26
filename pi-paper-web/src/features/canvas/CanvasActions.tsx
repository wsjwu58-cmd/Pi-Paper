import { useState } from 'react'
import { Download, Image, LayoutTemplate, Play, SlidersHorizontal, WandSparkles } from 'lucide-react'
import { Modal } from '@/components/ui/Modal'
import type { DesktopExtensionList, MarketplaceComponent, MarketplacePackage, RegisteredExtensionCommand } from '@/desktop/desktop-bridge'
import { t as uiText } from '@/lib/i18n'

export type CanvasAction = {
  key: string
  label: string
  description?: string
} & (
  | { kind: 'component'; packageId: string; componentId: string; type: MarketplaceComponent['type'] }
  | { kind: 'command' | 'exporter'; item: RegisteredExtensionCommand }
)

function matchesMenu(component: MarketplaceComponent, selection?: string[]) {
  if (!selection) return component.type === 'template' || component.type === 'asset'
  switch (component.type) {
    case 'preset': return selection.includes(component.data.nodeType)
    case 'poster_layout':
    case 'media_tool': return selection.length === 1 && selection[0] === 'image'
    case 'connector': return selection.length === 1 && selection[0] === 'text' && component.data.kind === 'local-mcp'
    case 'workflow_recipe': return selection.length > 0
    default: return false
  }
}

// Omit selection for the canvas menu. Node factories and director assets have their own native pickers.
export function canvasActions(packages: MarketplacePackage[], contributions?: DesktopExtensionList['contributions'], selection?: string[]) {
  const actions: CanvasAction[] = []
  for (const pkg of packages) {
    for (const component of pkg.components) {
      if (!component.installed || !component.enabled || !matchesMenu(component, selection)) continue
      actions.push({ key: JSON.stringify(['component', pkg.id, component.id]), kind: 'component',
        packageId: pkg.id, componentId: component.id, type: component.type, label: component.name, description: component.description })
    }
  }
  function addCommand(item: RegisteredExtensionCommand, kind: 'command' | 'exporter') {
    if ((item.scope === 'selection') !== Boolean(selection)) return
    actions.push({ key: JSON.stringify([kind, item.extensionId, item.id]), kind, item, label: item.title, description: item.description })
  }
  contributions?.canvasCommands.forEach(item => addCommand(item, 'command'))
  contributions?.exporters.forEach(item => addCommand(item, 'exporter'))
  return actions
}

function actionIcon(action: CanvasAction) {
  if (action.kind === 'component') {
    switch (action.type) {
      case 'template': return LayoutTemplate
      case 'asset': return Image
      case 'preset': return SlidersHorizontal
      case 'workflow_recipe': return Play
      default: return WandSparkles
    }
  }
  return action.kind === 'exporter' ? Download : Play
}

export function CanvasActionItems({ actions, busy, onChoose, dark }: {
  actions: CanvasAction[]; busy: boolean; onChoose: (action: CanvasAction) => void; dark?: boolean
}) {
  return actions.map(action => {
    const Icon = actionIcon(action)
    return <button key={action.key} type="button" disabled={busy} title={uiText(action.description || action.label)}
      onClick={() => onChoose(action)}
      className={dark
        ? 'flex w-full items-center gap-3 rounded-xl px-2 py-2.5 text-left text-sm font-semibold text-white hover:bg-white/8 disabled:opacity-50'
        : 'flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] font-semibold text-[#333] hover:bg-black/[0.05] disabled:opacity-50'}>
      <span className={dark ? 'flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-[#2d303a]' : 'shrink-0'}>
        <Icon size={dark ? 17 : 14} strokeWidth={1.6} />
      </span>
      <span className="truncate">{uiText(action.label)}</span>
    </button>
  })
}

export function SaveTemplateDialog({ busy, onSave, onClose }: {
  busy: boolean; onSave: (name: string) => Promise<boolean>; onClose: () => void
}) {
  const [name, setName] = useState('')
  return <Modal open onClose={onClose} title={uiText('将选中节点保存为本地模板')}>
    <p className="mb-4 text-sm leading-6 text-[#647086]">{uiText('保存可编辑文本、布局及选中节点之间的连线；素材、生成结果和模型参数不会保存。')}</p>
    <form className="flex gap-2" onSubmit={async event => {
      event.preventDefault()
      if (name.trim() && !busy && await onSave(name.trim())) onClose()
    }}>
      <input autoFocus aria-label={uiText('模板名称')} value={name} onChange={event => setName(event.target.value)} maxLength={64}
        placeholder={uiText('模板名称')} className="min-w-0 flex-1 rounded-lg border border-black/10 px-3 py-2 text-sm" />
      <button disabled={busy || !name.trim()} className="rounded-lg bg-[#222] px-3 py-2 text-sm text-white disabled:opacity-50">{uiText('保存模板')}</button>
    </form>
  </Modal>
}
