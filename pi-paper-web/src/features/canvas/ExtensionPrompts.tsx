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
  const { method } = request
  return <div className="fixed inset-0 z-[500] grid place-items-center bg-black/40 p-6" onKeyDown={e => {
    e.stopPropagation()
    if (e.key === 'Escape') respond(null, true)
  }}>
    <section role="dialog" aria-modal="true" className="max-h-full w-full max-w-md space-y-4 overflow-auto rounded-2xl bg-white p-5 text-sm shadow-xl">
      <p className="text-xs text-[#777]">{request.extensionId}</p>
      <h3 className="font-bold">{String(options.title ?? (typeof first === 'string' ? first : method))}</h3>
      <p className="whitespace-pre-wrap">{String(options.message ?? (method === 'confirm' ? second ?? '' : ''))}</p>
      {method === 'form' && <ExtensionFields schema={schema} values={values} onChange={setValues} />}
      {method === 'input' && <input autoFocus className="w-full rounded-lg border p-2" placeholder={String(options.placeholder ?? second ?? '')} value={input} onChange={e => setInput(e.target.value)} />}
      {method === 'select' && Array.isArray(choices) && choices.map((item, i) =>
        <button key={i} className="block w-full rounded-lg border p-2 text-left hover:bg-gray-50" onClick={() => respond(record(item).value ?? item)}>{String(record(item).label ?? item)}</button>)}
      <div className="flex justify-end gap-3">
        <button onClick={() => respond(null, true)}>{uiText('取消')}</button>
        {method !== 'select' && <button className="rounded-lg bg-black px-4 py-2 text-white"
          onClick={() => respond(method === 'form' ? values : method === 'confirm' ? true : input)}>{uiText('确认')}</button>}
      </div>
    </section>
  </div>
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
    }
  }, [projectId])
  const current = queue[0]
  return current ? <Prompt key={current.requestId} request={current} respond={(value, cancelled) => {
    outstanding.current.delete(current.requestId)
    setQueue(items => items.slice(1))
    void window.vibepaperDesktop?.extensions.respondUiPrompt({ requestId: current.requestId, value, cancelled })
  }} /> : null
}
