import { useRef, useState, type ReactNode } from 'react'
import { Check, FileJson, Loader2, Trash2, Workflow } from 'lucide-react'
import type { ComfyInspection, DesktopProvider } from '@/desktop/desktop-bridge'
import { t as uiText } from '@/lib/i18n'

type Props = {
  provider: DesktopProvider
  endpoint: string
  refresh: () => Promise<unknown>
  onCancel: () => void
  header: ReactNode
  busy: boolean
  onBusy: (busy: boolean) => void
}

export function ComfyWorkflowLibrary({ provider, endpoint, refresh, onCancel, header, busy, onBusy }: Props) {
  const file = useRef<HTMLInputElement>(null)
  const [source, setSource] = useState('')
  const [name, setName] = useState('')
  const [inspection, setPreview] = useState<ComfyInspection>()
  const [checkedEndpoint, setCheckedEndpoint] = useState('')
  const preview = endpoint === checkedEndpoint ? inspection : undefined
  const [promptField, setPromptField] = useState('')
  const [exposed, setExposed] = useState<string[]>([])
  const [order, setOrder] = useState<Record<string, number>>({})
  const [trusted, setTrusted] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState('')
  const [removing, setRemoving] = useState('')
  const media = { image: uiText('图片'), audio: uiText('音频'), video: uiText('视频') }
  const valid = preview && !('error' in preview) ? preview : undefined
  const bridge = window.vibepaperDesktop
  const expectedRevision = provider.revision ?? 0
  const reset = (value: string) => {
    setSource(value)
    setPreview(undefined)
    setTrusted(false)
    setError('')
    setSaved('')
    setRemoving('')
  }
  async function run(action: () => Promise<void>) {
    if (busy) return
    onBusy(true)
    setError('')
    setSaved('')
    try {
      await action()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : ''
      setError(message || uiText('请检查本机 ComfyUI 服务。'))
      if (/版本|revision|conflict/iu.test(message)) await refresh()
    } finally {
      onBusy(false)
    }
  }
  async function inspect(outputId?: string) {
    if (!bridge) return
    setTrusted(false)
    const result = await bridge.inspectComfyUIWorkflow({ endpoint, source, outputId })
    setCheckedEndpoint(endpoint)
    setPreview(result)
    if ('error' in result) return
    setPromptField(result.promptField)
    setExposed(result.fields.map(field => field.id))
    setOrder(Object.fromEntries(result.inputs.map(input => [input.id, input.index])))
  }
  async function save() {
    if (!valid || !bridge || !trusted) return
    await bridge.saveComfyUI({ endpoint, expectedRevision, workflow: {
      name: name.trim(), source, outputId: valid.outputId, promptField, trusted, inputOrder: order,
      exposedFields: exposed.filter(id => id !== promptField),
    } })
    await refresh()
    reset('')
    setName('')
    setSaved(uiText('已启用「{0}」，可在对应节点的模型菜单中选择。', { 0: name.trim() }))
  }
  const fields = valid?.fields.filter(f => f.id !== promptField) ?? []
  return <>
    <div className="provider-config-scroll-content">
    {header}
    <fieldset disabled={busy} className="comfy-library">
      {provider.workflows?.map(workflow => (
        <div key={workflow.id} className="comfy-row" data-workflow={workflow.id}>
          <Workflow size={18} />
          <div className="min-w-0 flex-1">
            <strong className="block truncate">{workflow.name}</strong>
            <small>{media[workflow.modality]} · {uiText('{0} 个素材输入 · {1} 个参数', { 0: workflow.inputs, 1: workflow.fields })}</small>
          </div>
          {removing === workflow.id ? <>
            <button type="button" onClick={() => setRemoving('')}>{uiText('取消')}</button>
            <button type="button" className="comfy-warning" onClick={() => void run(async () => {
              if (!bridge) return
              await bridge.saveComfyUI({ expectedRevision, removeWorkflowId: workflow.id })
              await refresh()
              setRemoving('')
              setSaved(uiText('工作流已移除，项目中的生成结果已保留。'))
            })}>{uiText('确认移除')}</button>
          </> : <button type="button" aria-label={uiText('移除工作流')} onClick={() => setRemoving(workflow.id)}><Trash2 size={16} /></button>}
        </div>
      ))}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{uiText('导入 API 工作流')}</strong>
        <input ref={file} hidden type="file" accept=".json,application/json" onChange={event => {
          const selected = event.target.files?.[0]
          event.target.value = ''
          if (selected) void run(async () => {
            if (selected.size > 1_048_576) throw new Error(uiText('工作流文件不能超过 1 MiB。'))
            reset(await selected.text())
            setName(selected.name.replace(/\.json$/i, '').slice(0, 64))
          })
        }} />
        <button type="button" onClick={() => file.current?.click()}><FileJson size={16} />{uiText('选择 JSON 文件')}</button>
      </div>
      <p>{uiText('在 ComfyUI 中选择「文件 → 导出（API）」。可直接粘贴 JSON，检查时不会运行工作流。')}</p>
      {!preview ? <textarea id="comfy-source" aria-label={uiText('工作流 JSON')} spellCheck={false}
        placeholder={uiText('粘贴 API 格式的 JSON…')} value={source} maxLength={1_048_576} onChange={e => reset(e.target.value)} />
        : <details><summary>{uiText('查看或更换 JSON')}</summary>
          <textarea aria-label={uiText('工作流 JSON')} value={source} onChange={e => reset(e.target.value)} spellCheck={false} />
          <button type="button" onClick={() => reset('')}>{uiText('重新导入')}</button>
        </details>}
      <div className="provider-config-connection-grid">
        <div className="provider-config-field">
          <label htmlFor="comfy-name">{uiText('工作流名称')}</label>
          <input id="comfy-name" value={name} maxLength={64} placeholder={uiText('例如，人像口播')} onChange={e => setName(e.target.value)} />
        </div>
        {preview && <div className="provider-config-field">
          <label htmlFor="comfy-output">{uiText('保存节点')}</label>
          <select id="comfy-output" value={preview.outputId} onChange={e => void run(() => inspect(e.target.value))}>
            {preview.outputs.map(o => <option key={o.id} value={o.id}>{media[o.modality]} · {o.label}</option>)}
          </select>
        </div>}
      </div>
      {valid && <>
        <div className="provider-config-field">
          <label htmlFor="comfy-prompt">{uiText('画布提示词映射')}</label>
          <select id="comfy-prompt" value={promptField} onChange={e => { setPromptField(e.target.value); setTrusted(false) }}>
            <option value="">{uiText('不使用画布提示词')}</option>
            {valid.fields.filter(f => f.kind === 'text').map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
          </select>
        </div>
        {valid.inputs.length > 0 && <div>
          <strong>{uiText('素材连线顺序')}</strong>
          {valid.inputs.map(input => <label className="comfy-row" key={input.id}>
            <span className="min-w-0 flex-1 truncate">{input.label}</span>
            <select value={order[input.id]} onChange={e => {
              setOrder({ ...order, [input.id]: Number(e.target.value) })
              setTrusted(false)
            }}>{valid.inputs.filter(i => i.kind === input.kind).map(i =>
              <option key={i.index} value={i.index}>{media[i.kind]} {i.index + 1}</option>)}</select>
          </label>)}
        </div>}
        {fields.length > 0 && <details open className="comfy-fields">
          <summary>{uiText('节点可调参数')} · {fields.filter(f => exposed.includes(f.id)).length}/{fields.length}</summary>
          <p>{uiText('取消勾选后，生成时固定使用导入值。')}</p>
          <div>{fields.map(field => <label key={field.id}>
            <input type="checkbox" checked={exposed.includes(field.id)} onChange={e => {
              setExposed(e.target.checked ? [...exposed, field.id] : exposed.filter(id => id !== field.id))
              setTrusted(false)
            }} />
            <span className="min-w-0 flex-1 truncate" title={field.label}>{field.label}</span>
            <small className="max-w-[40%] truncate" title={String(field.value)}>{String(field.value)}</small>
          </label>)}</div>
        </details>}
        <p>{uiText('只运行所选输出的上游节点，自定义节点由本机 ComfyUI 执行。请确认来源可信。')}</p>
        <p className="break-words">{valid.nodeTypes.join(' · ')}</p>
        <label className="flex items-center gap-2 font-medium"><input type="checkbox" id="comfy-trusted" checked={trusted}
          onChange={e => setTrusted(e.target.checked)} />{uiText('我已检查并信任此工作流')}</label>
      </>}
      {(error || (preview && 'error' in preview)) && <p role="alert" className="comfy-warning">{error || (preview && 'error' in preview && preview.error)}</p>}
      {saved && <p role="status" className="flex items-center gap-1"><Check size={16} />{saved}</p>}
    </fieldset>
    </div>
    <footer className="provider-config-footer">
      <button type="button" onClick={onCancel} disabled={busy}>{uiText('返回')}</button>
      <div className="provider-config-footer-actions">
        <button type="button" className="provider-config-primary-button" id="comfy-action"
          disabled={busy || !endpoint.trim() || !source.trim() || (valid && (!name.trim() || !trusted))}
          onClick={() => void run(valid ? save : () => inspect())}>
          {busy ? <Loader2 className="animate-spin" size={16} /> : <Workflow size={16} />}
          {valid ? uiText('保存并启用') : uiText('检查工作流')}
        </button>
      </div>
    </footer>
  </>
}
