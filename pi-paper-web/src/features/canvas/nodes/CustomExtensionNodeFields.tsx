import { createContext, useContext } from 'react'
import type { DesktopModelInfo } from '@/desktop/providerModels'
import type { DesktopCustomNodeInstance, RegisteredExtensionNodeType } from '@/desktop/desktop-bridge'
import { t as uiText } from '@/lib/i18n'
import { schemaFields } from '../customNodeExtensions'
import { NodeActivityContext } from './generation-progress'

export const ExtensionNodeContext = createContext<{
  catalog: RegisteredExtensionNodeType[]
  models?: DesktopModelInfo[]
  busy: boolean
  onExecuteCustomNode: (nodeId: string) => Promise<void>
} | null>(null)

type Values = Record<string, unknown>
export function ExtensionFields({ schema, values, onChange, disabled }: {
  schema: Values; values: Values; onChange: (values: Values) => void; disabled?: boolean
}) {
  const control = 'mt-1 block w-full rounded-lg border border-black/10 bg-white px-2 py-1.5 text-sm disabled:bg-gray-100'
  return <fieldset disabled={disabled} className="grid gap-2">{schemaFields(schema).map(field => {
    const value = values[field.id] ?? field.initial
    const change = (next: unknown) => onChange({ ...values, [field.id]: next })
    return <label key={field.id} className="text-xs text-[#555]">{field.label}
      {field.kind === 'enum' ? <select className={control} value={field.choices.indexOf(value)}
        onChange={e => change(field.choices[Number(e.target.value)])}>
        {field.choices.map((option, i) => <option key={i} value={i}>{String(option)}</option>)}
      </select> : field.kind === 'boolean' ? <input type="checkbox" className="ml-2" checked={Boolean(value)} onChange={e => change(e.target.checked)} />
        : <input type={field.kind === 'string' ? 'text' : 'number'} className={control} value={String(value)}
          min={field.min} max={field.max} step={field.kind === 'integer' ? 1 : 'any'}
          onChange={e => change(field.kind === 'string' || !e.target.value ? e.target.value : e.target.valueAsNumber)} />}
    </label>
  })}</fieldset>
}

export function CustomExtensionNodeFields({ nodeId, instance, onChange }: {
  nodeId: string; instance: DesktopCustomNodeInstance; onChange: (values: Values) => void
}) {
  const host = useContext(ExtensionNodeContext)
  const setNodeActivity = useContext(NodeActivityContext)
  const available = host?.catalog.some(item => item.extensionId === instance.extensionId
    && item.id === instance.nodeTypeId && item.baseType === instance.baseType)
  const snapshot = instance.fallbackSnapshot
  return <div className="nodrag nowheel max-h-96 space-y-3 overflow-auto rounded-xl bg-white p-4 text-xs text-[#444]"
    onMouseDown={e => e.stopPropagation()}>
    <strong className="text-sm">{instance.title}</strong>
    <p>{uiText('输入端口')} · {instance.ports.inputs.map(port =>
      (port.title ?? port.id) + ' (' + port.type + ')' + (port.required ? ' *' : '') + (port.multiple ? ' ×N' : '')).join(' / ') || '—'}</p>
    {!available && <p role="status" className="rounded-lg bg-amber-50 p-2 text-amber-900">{uiText('扩展未加载，当前为只读快照。可在插件市场检查信任状态。')}</p>}
    <ExtensionFields schema={instance.schema} values={instance.values} onChange={onChange} disabled={!available || host?.busy} />
    <div className="break-words text-[#777]">{snapshot.summary} · {new Date(snapshot.capturedAt).toLocaleString()}
      {snapshot.outputText && <p className="line-clamp-3 whitespace-pre-wrap">{snapshot.outputText}</p>}</div>
    {available && <button type="button" disabled={host?.busy} className="rounded-lg bg-[#222] px-3 py-2 text-white disabled:opacity-50"
      onClick={async () => {
        setNodeActivity?.('executing')
        try { await host?.onExecuteCustomNode(nodeId) }
        finally { setNodeActivity?.(null) }
      }}>{uiText('执行节点')}</button>}
  </div>
}
