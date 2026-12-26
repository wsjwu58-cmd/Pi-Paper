import { useEffect, useId, useRef, useState } from 'react'
import { ArrowLeft, ArrowUp, BookOpen, Check, ChevronDown, ChevronRight, Circle, FilePlus2, Mic, Paperclip, SlidersHorizontal, Square, UserRound, WandSparkles } from 'lucide-react'
import { t as uiText } from '@/lib/i18n'
import { AgentModelIcon, AgentModelMenu } from './AgentModelMenu'
import { useSoftValue } from './canvasMotion'
import type { FlowNode } from './canvasStore'
import type { AgentPanelDesktopAdapter, AgentPanelDesktopSession } from './AgentPanel'
import type { ComposerRef } from './agentNodeReferences'
import './agent-composer.css'

type Menu = 'mode' | 'attachments' | 'mention' | 'settings' | 'roles' | 'model' | 'models' | 'dictation'
type Tab = 'skills' | 'pref' | 'usage'
type Props = {
  adapter: AgentPanelDesktopAdapter
  session?: AgentPanelDesktopSession
  nodes: FlowNode[]
  references: ComposerRef[]
  onToggleNode: (id: string) => void
  onShow: (tab: Tab) => void
  onConfigure: () => void
  canSend: boolean
  open: boolean
}

function Crane() {
  return <svg viewBox="0 0 24 22" width="16" height="16" fill="currentColor" aria-hidden>
    <path d="M1.7 1.3 14 10.8 10.4 19.4ZM.8 10l5.5 3.7 2.3 5.1ZM11.6 20.2 18.7 5l1.9-.2 2.7 4-3.9-1.3-2.5 9.4Z" />
  </svg>
}

function dictationHint() {
  const platform = navigator.platform
  if (/Mac/i.test(platform)) return uiText('输入框已聚焦。按键盘上的听写键，或使用系统设置中的听写快捷键。')
  if (/Win/i.test(platform)) return uiText('输入框已聚焦。按 Windows + H 开始语音输入。')
  return uiText('输入框已聚焦。请使用系统输入法的语音输入功能。')
}

export function AgentComposerToolbar({ adapter, session, nodes, references, onToggleNode, onShow, onConfigure, canSend, open }: Props) {
  const [menu, setMenu] = useState<Menu | null>(null)
  const { value: view, visible } = useSoftValue(menu)
  const container = useRef<HTMLDivElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement | HTMLTextAreaElement | null>(null)
  const id = useId()
  const current = adapter.modelOptions?.find(model => model.id === adapter.selectedModelId)
  const frozen = adapter.creating || adapter.sending || session?.status === 'archived'
  const creator = session?.mode === 'creator'
  const ModeIcon = creator ? WandSparkles : Crane
  const roles = (adapter.roleOptions ?? []).map(({ binding, name, description }) => ({
    key: [binding.packageId, binding.componentId, binding.digest].join('/'), name, description,
  }))
  const activeRole = roles.find(role => role.key === adapter.selectedRoleKey)
  const close = () => setMenu(null)
  const dismiss = () => { close(); trigger.current?.focus() }
  const showTab = (tab: Tab) => { close(); onShow(tab) }
  const triggerProps = (target: Menu, label: string) => {
    const expanded = menu === target || (target === 'model' && menu === 'models') || (target === 'settings' && menu === 'roles')
    return {
      type: 'button' as const, 'aria-expanded': expanded, 'aria-label': label, title: label, 'aria-controls': expanded ? id : undefined,
      onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
        trigger.current = event.currentTarget
        setMenu(expanded ? null : target)
      },
    }
  }
  useEffect(() => { setMenu(null) }, [open, session?.sessionId, frozen])
  useEffect(() => {
    const field = container.current?.closest('form')?.querySelector('textarea')
    if (field && field === document.activeElement && /(?:^|\s)@$/.test(adapter.draft)) {
      trigger.current = field
      setMenu('mention')
    } else {
      setMenu(previous => previous === 'mention' || previous === 'dictation' ? null : previous)
    }
  }, [adapter.draft])
  useEffect(() => {
    if (!menu) return
    const outside = (event: Event) => {
      if (!container.current?.contains(event.target as Node)) close()
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing) return
      if (menu === 'mention' && event.key === 'ArrowDown' && event.target === trigger.current) {
        event.preventDefault()
        popup.current?.querySelector('button')?.focus()
        return
      }
      if (event.key !== 'Escape') return
      event.stopPropagation()
      if (menu === 'models' && current) setMenu('model')
      else if (menu === 'roles') setMenu('settings')
      else dismiss()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', keydown, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', keydown, true)
    }
  }, [menu, current])
  useEffect(() => {
    if (!menu || menu === 'mention') return
    if (menu === 'dictation') {
      trigger.current?.form?.querySelector('textarea')?.focus()
      return
    }
    const active = popup.current?.querySelector<HTMLElement>('[aria-checked=true]')
    const target = active || popup.current?.querySelector<HTMLElement>('button:not(:disabled)')
    target?.focus({ preventScroll: true })
    active?.scrollIntoView({ block: 'nearest' })
  }, [menu])

  const items = () => {
    switch (view) {
      case 'mode': return (['standard', 'creator'] as const).map(mode => {
        const selected = (session?.mode ?? 'standard') === mode
        return <button key={mode} type="button" className="vp-composer-option" role="menuitemradio" aria-checked={selected}
          onClick={() => { if (!selected) void adapter.onSelectMode?.(mode); dismiss() }}>
          {mode === 'standard' ? <Crane /> : <WandSparkles size={16} />}
          {mode === 'standard' ? uiText('普通') : uiText('创造')}
          {selected && <Check className="ml-auto" size={16} />}
        </button>
      })
      case 'mention':
      case 'attachments': return <>
        {view === 'attachments' && <button type="button" className="vp-composer-option" onClick={() => showTab('skills')}><BookOpen size={16} />{uiText('添加 Skill')}</button>}
        <p className="vp-menu-caption">{uiText('引用画布节点')}</p>
        {!nodes.length && <p className="vp-menu-hint">{uiText('画布上还没有可引用的节点')}</p>}
        {nodes.map(({ data: { node } }) => {
          const key = String(node.id)
          const selected = references.some(ref => ref.kind === 'node' && ref.id === key)
          const label = String(node.params?.title || node.params?.name || node.params?.content || node.params?.prompt || node.type).slice(0, 240)
          return <button key={key} type="button" className="vp-composer-option" aria-pressed={selected}
            onClick={() => {
              if (view === 'attachments') return onToggleNode(key)
              if (!selected) onToggleNode(key)
              adapter.onDraftChange(adapter.draft.slice(0, -1))
              dismiss()
            }}>
            <FilePlus2 size={15} /><span className="truncate">{label}</span>{selected && <Check className="ml-auto" size={15} />}
          </button>
        })}
      </>
      case 'settings': return <>
        {adapter.onSelectRole && <button type="button" className="vp-composer-option" data-agent-composer-control="role"
          aria-label={uiText('会话角色')} onClick={() => setMenu('roles')}>
          <UserRound size={15} />{uiText('会话角色')}
          <span className="ml-auto truncate text-xs opacity-70">
            {activeRole ? uiText(activeRole.name) : adapter.selectedRoleKey ? uiText('已选角色不可用') : uiText('通用角色')}
          </span><ChevronRight size={14} />
        </button>}
        <button type="button" className="vp-composer-option" onClick={() => showTab('pref')}>
          <SlidersHorizontal size={15} />{uiText('生成偏好')}
        </button>
      </>
      case 'roles': return <>
        <div className="vp-composer-menu-heading">
          <button type="button" aria-label={uiText('返回')} onClick={() => setMenu('settings')}><ArrowLeft size={15} /></button>
          {uiText('会话角色')}
        </div>
        {[{ key: '', name: uiText('通用角色'), description: '' }, ...roles].map(role => {
          const selected = (adapter.selectedRoleKey ?? '') === role.key
          return <button type="button" className="vp-composer-option" key={role.key} title={role.description} role="menuitemradio"
            aria-checked={selected} onClick={() => { if (!selected) void adapter.onSelectRole?.(role.key); dismiss() }}>
            <UserRound size={15} /><span className="truncate">{uiText(role.name)}</span>{selected && <Check className="ml-auto" size={15} />}
          </button>
        })}
      </>
      case 'model':
      case 'models': return <AgentModelMenu adapter={adapter} current={current} list={view === 'models'}
        onNavigate={list => setMenu(list ? 'models' : 'model')} onDismiss={dismiss} onConfigure={() => { close(); onConfigure() }} />
      case 'dictation': return <p className="vp-menu-hint" role="status">{dictationHint()}</p>
    }
  }
  return (
    <div className="vp-agent-tools" data-testid="desktop-agent-composer-footer" ref={container}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget) && menu !== 'dictation') close()
      }}>
      {adapter.onSelectMode && <button {...triggerProps('mode', uiText('会话模式'))} data-agent-composer-control="mode" disabled={frozen}>
        <ModeIcon size={16} /><span>{creator ? uiText('创造') : uiText('普通')}</span><ChevronDown className="vp-mode-caret" size={14} />
      </button>}
      <button {...triggerProps('attachments', uiText('添加参考'))} data-agent-composer-control="skill" disabled={frozen}><Paperclip size={16} /></button>
      <button {...triggerProps('settings', uiText('对话设置'))} data-agent-composer-control="preferences" disabled={frozen}><SlidersHorizontal size={16} /></button>
      <span className="min-w-0 flex-1" />
      <button type="button" title={uiText('用量')} aria-label={uiText('用量')} onClick={() => showTab('usage')}>
        <Circle size={14} strokeWidth={2.6} className="opacity-40" />
      </button>
      <button {...triggerProps('model', uiText('选择 Agent 思考模型'))}
        title={adapter.modelLabel} disabled={frozen} data-agent-composer-control="model">
        <AgentModelIcon model={current} />
      </button>
      <button {...triggerProps('dictation', uiText('系统听写'))} disabled={frozen}><Mic size={16} /></button>
      {adapter.sending && adapter.onStop
        ? <button type="button" className="vp-agent-send" data-agent-composer-control="stop" aria-label={uiText('停止')} onClick={() => { close(); void adapter.onStop?.() }}>
          <Square size={12} fill="currentColor" />
        </button>
        : <button type="submit" className="vp-agent-send" data-agent-composer-control="send" aria-label={uiText('发送')}
          disabled={!canSend || frozen} onClick={close}><ArrowUp size={17} /></button>}
      {view && <div id={id} ref={popup} data-open={visible} inert={!menu} aria-hidden={!menu}
        className="vp-soft-popover vp-composer-menu" data-menu={view}
        role={view === 'mode' || view === 'roles' ? 'menu' : 'group'}
        onKeyDown={event => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' || !(event.target instanceof HTMLButtonElement)) return
          event.preventDefault()
          const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
          const offset = event.key === 'ArrowDown' ? 1 : -1
          buttons[(buttons.indexOf(event.target) + buttons.length + offset) % buttons.length]?.focus()
        }}>
        {items()}
      </div>}
    </div>
  )
}
