import { useEffect, useRef, useState } from 'react'
import { toastError, toastSuccess } from '@/components/ui/Toast'
import type { DesktopExtensionPrompt } from '@/desktop/desktop-bridge'
import { t as uiText } from '@/lib/i18n'
import { schemaDefaults } from './customNodeExtensions'
import { ExtensionFields } from './nodes/CustomExtensionNodeFields'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function Prompt({ request, respond }: { request: DesktopExtensionPrompt; respond: (value: unknown, cancelled?: boolean) => void }) {
  const [first, second, third] = request.args
  const options = record(first)
  const schema = record(options.schema ?? (options.properties ? first : second))
  const choices = options.options ?? second
  const [values, setValues] = useState(() => ({ ...schemaDefaults(schema), ...record(options.values ?? third) }))
  const [input, setInput] = useState(String(options.defaultValue ?? ''))
  const { method, generation } = request
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  return <dialog ref={dialog} aria-labelledby="extension-prompt-title"
    className="m-auto max-h-[85vh] w-[min(30rem,92vw)] overflow-auto rounded-2xl border border-vp-line bg-vp-paper p-0 text-sm text-vp-body shadow-2xl backdrop:bg-black/50"
    onCancel={event => { event.preventDefault(); respond(null, true) }}
    onKeyDown={event => event.stopPropagation()}>
    <div className="space-y-4 p-6 [overflow-wrap:anywhere]">
      <header className="space-y-1">
        <p className="text-xs font-medium text-vp-caption">{request.extensionId}</p>
        <h3 id="extension-prompt-title" className="text-lg font-semibold text-vp-heading">{String(options.title ?? (typeof first === 'string' ? first : method))}</h3>
      </header>
      {generation ? <>
        <dl className="divide-y divide-vp-divider rounded-xl bg-vp-panel px-4">
          {generation.fields.map(([label, value]) => <div key={label} className="grid grid-cols-[6rem_minmax(0,1fr)] gap-3 py-3">
            <dt className="text-vp-caption">{label}</dt>
            <dd className="max-h-40 overflow-auto whitespace-pre-wrap text-vp-ink">{value}</dd>
          </div>)}
        </dl>
        <p className="rounded-xl bg-vp-tint px-4 py-3 leading-relaxed text-vp-accent">{generation.disclosure}</p>
      </> : <p className="whitespace-pre-wrap">{String(options.message ?? (method === 'confirm' ? second ?? '' : ''))}</p>}
      {method === 'form' && <ExtensionFields schema={schema} values={values} onChange={setValues} />}
      {method === 'input' && <input autoFocus className="w-full rounded-lg border border-vp-line-strong bg-vp-panel p-2 text-vp-ink" placeholder={String(options.placeholder ?? second ?? '')} value={input} onChange={e => setInput(e.target.value)} />}
      {method === 'select' && Array.isArray(choices) && choices.map((item, i) =>
        <button key={i} className="block w-full rounded-lg border border-vp-line p-2 text-left hover:bg-vp-inset" onClick={() => respond(record(item).value ?? item)}>{String(record(item).label ?? item)}</button>)}
    </div>
    <footer className="sticky bottom-0 flex justify-end gap-2 border-t border-vp-line bg-vp-paper px-6 py-4">
      <button autoFocus={method === 'confirm'} className="rounded-lg px-4 py-2 hover:bg-vp-inset" onClick={() => respond(null, true)}>{uiText('取消')}</button>
      {method !== 'select' && <button className="rounded-lg bg-vp-selected px-4 py-2 font-medium text-white hover:brightness-110"
        onClick={() => respond(method === 'form' ? values : method === 'confirm' ? true : input)}>{generation?.confirmLabel ?? uiText('确认')}</button>}
    </footer>
  </dialog>
}

export function ExtensionPrompts({ projectId }: { projectId: string }) {
  const [queue, setQueue] = useState<DesktopExtensionPrompt[]>([])
  const outstanding = useRef(new Set<string>())
  useEffect(() => {
    const bridge = window.vibepaperDesktop?.extensions
    if (!bridge) return
    const pending = outstanding.current
    const unsubscribe = bridge.subscribeUiPrompt(event => {
      if (event.projectId !== projectId) return
      if (event.method === 'notify') {
        const [message, kind] = event.args
        const notify = kind === 'error' ? toastError : toastSuccess
        notify(event.extensionId + ' · ' + String(record(message).message ?? message))
      } else if (event.dismissed) {
        pending.delete(event.requestId)
        setQueue(items => items.filter(item => item.requestId !== event.requestId))
      } else {
        pending.add(event.requestId)
        setQueue(items => [...items, event])
      }
    })
    return () => {
      unsubscribe()
      for (const requestId of pending) void bridge.respondUiPrompt({ requestId, cancelled: true })
      pending.clear()
    }
  }, [projectId])
  const current = queue[0]
  return current ? <Prompt key={current.requestId} request={current} respond={(value, cancelled) => {
    if (!outstanding.current.delete(current.requestId)) return
    setQueue(items => items.slice(1))
    void window.vibepaperDesktop?.extensions.respondUiPrompt({ requestId: current.requestId, value, cancelled })
  }} /> : null
}
