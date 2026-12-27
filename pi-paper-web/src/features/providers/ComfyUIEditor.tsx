import { useState } from 'react'
import { Check, CircleAlert, Loader2, Save, Trash2, Wifi } from 'lucide-react'
import { ComfyWorkflowLibrary } from './ComfyWorkflowLibrary'
import { ModelBrandIcon } from '@/components/ui/ModelBrandIcon'
import type { DesktopProvider } from '@/desktop/desktop-bridge'
import { t as uiText, useUiLanguage } from '@/lib/i18n'

type Props = {
  provider: DesktopProvider
  refresh: () => Promise<unknown>
  onCancel: () => void
}

export function ComfyUIEditor({ provider, refresh, onCancel }: Props) {
  useUiLanguage()
  const [library, setLibrary] = useState(Boolean(provider.workflows?.length))
  const [endpoint, setEndpoint] = useState(provider.baseUrl)
  const [models, setModels] = useState<string[]>(provider.checkpoint ? [provider.checkpoint] : [])
  const [selection, setSelection] = useState(provider.checkpoint ?? '')
  const [busy, setBusy] = useState<'probe' | 'save' | 'clear' | 'workflow' | null>(null)
  const [notice, setNotice] = useState<{ success: boolean; message: string } | null>(null)
  const bridge = window.vibepaperDesktop
  const configured = provider.configured
  const ready = !busy && Boolean(endpoint.trim())
  const status = notice ? notice.success ? 'success' : 'error' : 'neutral'

  async function run(action: 'probe' | 'save' | 'clear') {
    if (!bridge || busy) return
    setBusy(action)
    setNotice(null)
    try {
      if (action === 'probe') {
        const result = await bridge.probeComfyUI(endpoint)
        const checkpoints = result.checkpoints
        setEndpoint(result.endpoint)
        setModels(checkpoints)
        setSelection(checkpoints.includes(selection) ? selection : checkpoints[0] ?? '')
        setNotice(checkpoints.length
          ? { success: true, message: uiText("已连接，找到 {0} 个模型。请选择与工作流兼容的 checkpoint。", { 0: checkpoints.length }) }
          : { success: false, message: uiText("服务已连接。请把模型放入 ComfyUI 的 models/checkpoints 目录，再重新检测。") })
      } else {
        const expectedRevision = provider.revision ?? 0
        await bridge.saveComfyUI(action === 'clear'
          ? { expectedRevision, checkpoint: null }
          : { expectedRevision, endpoint, checkpoint: selection })
        if (action === 'clear') {
          setSelection('')
          setModels([])
          if (!provider.workflows?.length) setEndpoint('http://127.0.0.1:8188')
        }
        await refresh()
        setNotice({ success: true, message: action === 'clear'
          ? uiText("已停用内置文生图，生成结果仍保存在项目中。")
          : uiText("已启用。回到画布，在图片节点的模型菜单中选择 ComfyUI。") })
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : ''
      if (action === 'probe') { setModels([]); setSelection('') }
      if (/版本|revision|conflict/iu.test(detail)) await refresh()
      setNotice({ success: false, message: detail ? uiText(detail) : uiText("请检查本机 ComfyUI 服务。") })
    } finally {
      setBusy(null)
    }
  }

  const header = (
    <>
        <div className="provider-config-brand-header">
          <ModelBrandIcon model="comfyui" size={42} desktop />
          <div className="provider-config-brand-copy">
            <div className="provider-config-brand-title-row">
              <h2>ComfyUI</h2>
              {configured && <span className="provider-config-saved-badge">{uiText("已启用")}</span>}
            </div>
            <p>{uiText("在本机运行图片、视频和音频工作流，无需 API Key。")}</p>
          </div>
        </div>
        <section className="provider-config-fields">
          <div className="provider-config-field">
            <label htmlFor="comfyui-endpoint">{uiText("本机服务地址")}</label>
            <input id="comfyui-endpoint" type="url" autoComplete="off" spellCheck={false} value={endpoint}
              disabled={Boolean(busy)} placeholder="http://127.0.0.1:8188" maxLength={64}
              onChange={event => {
                setEndpoint(event.target.value)
                setModels([])
                setSelection('')
                setNotice(null)
              }} />
            <p>{uiText("启动 ComfyUI 后检测连接。仅访问本机，检测不会提交生成任务。")}</p>
          </div>
          <div className="comfy-switch">
            <button type="button" aria-pressed={!library} disabled={Boolean(busy)} onClick={() => setLibrary(false)}>{uiText('内置文生图')}</button>
            <button type="button" id="comfy-workflows" aria-pressed={library} disabled={Boolean(busy)} onClick={() => setLibrary(true)}>
              {uiText('API 工作流')} · {provider.workflows?.length ?? 0}
            </button>
          </div>
        </section>
    </>
  )
  return (
    <div className="provider-config-editor" data-testid="comfyui-editor">
      {library ? <ComfyWorkflowLibrary header={header} provider={provider} endpoint={endpoint}
        busy={Boolean(busy)} onBusy={value => setBusy(value ? 'workflow' : null)} refresh={refresh} onCancel={onCancel} /> : <>
      <div className="provider-config-scroll-content">
        {header}
        <section className="provider-config-fields">
          <div className="provider-config-field">
            <label htmlFor="comfyui-checkpoint">{uiText("模型文件")} · Checkpoint</label>
            <select id="comfyui-checkpoint" disabled={Boolean(busy) || !models.length} value={selection}
              onChange={event => { setSelection(event.target.value); setNotice(null) }}>
              {!models.length && <option value="">{uiText("检测连接后选择本机模型")}</option>}
              {models.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
            <p>{uiText("内置文生图工作流，每次生成一张 PNG。SD 1.5 推荐 512，SDXL 推荐 1K。")}</p>
          </div>
        </section>
        <div className={'provider-config-result is-' + status} role="status" aria-live="polite">
          <span className="provider-config-result-icon">
            {busy ? <Loader2 className="animate-spin" size={22} /> : !notice ? <Wifi size={22} /> : notice.success ? <Check size={22} /> : <CircleAlert size={22} />}
          </span>
          <span className="provider-config-result-copy">
            {busy ? uiText("正在更新本机连接…") : notice?.message ?? (provider.checkpoint
              ? uiText("已配置，可在画布的图片节点中使用。")
              : uiText("请先检测连接，选择模型后保存。"))}
          </span>
        </div>
      </div>
      <footer className="provider-config-footer">
        <div>
          {provider.checkpoint && <button type="button" onClick={() => void run('clear')} disabled={Boolean(busy)} className="provider-config-clear-button">
            <Trash2 size={16} />{uiText("停用内置文生图")}
          </button>}
        </div>
        <div className="provider-config-footer-actions">
          <button type="button" onClick={onCancel} disabled={Boolean(busy)} className="provider-config-secondary-button">{uiText("取消")}</button>
          <button type="button" onClick={() => void run('probe')} disabled={!ready} className="provider-config-secondary-button">
            <Wifi size={16} />{uiText("检测连接")}
          </button>
          <button type="button" onClick={() => void run('save')} disabled={!ready || !selection} className="provider-config-primary-button">
            <Save size={16} />{uiText("保存并启用")}
          </button>
        </div>
      </footer>
      </>}
    </div>
  )
}
