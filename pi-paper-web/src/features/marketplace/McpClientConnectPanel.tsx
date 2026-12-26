import { useCallback, useEffect, useState } from 'react'
import { t as uiText } from '@/lib/i18n'
import type { DesktopMcpClientName, DesktopMcpState } from '@/desktop/desktop-bridge'
import { createMcpClientGrantInput, fullMcpProviderGrants, getMcpClientConfigText, MCP_ALL_MEDIA_TYPES, MCP_ALL_PERMISSIONS, mcpGrantHasFullAccess } from '@/features/mcp/mcpGrantPolicy'

const DISCLOSURE_VERSION = 'desktop-mcp-provider-disclosure-v1'
const clientNames: DesktopMcpClientName[] = ['codex', 'claude-code', 'cursor', 'workbuddy', 'trae', 'other']
const clientLabels: Record<DesktopMcpClientName, string> = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  cursor: 'Cursor',
  workbuddy: 'WorkBuddy',
  trae: 'TRAE',
  other: '其他 MCP 客户端',
}

function isClientName(value: string): value is DesktopMcpClientName {
  return clientNames.includes(value as DesktopMcpClientName)
}

function configText(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2)
  } catch {
    return value
  }
}

/** One click enables MCP and records every current permission for this client. */
export function McpClientConnectPanel({ clientName }: { clientName: string }) {
  const bridge = window.vibepaperDesktop
  const [state, setState] = useState<DesktopMcpState | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ tone: 'error' | 'success'; text: string } | null>(null)
  const [config, setConfig] = useState<{ clientName: DesktopMcpClientName; value: string | null } | null>(null)

  const refresh = useCallback(async () => {
    if (!bridge) throw new Error('MCP_UNAVAILABLE')
    setState(await bridge.getMcpState())
  }, [bridge])

  useEffect(() => {
    let live = true
    if (!bridge) {
      setMessage({ tone: 'error', text: uiText('桌面 MCP 接口尚未接入。') })
      return
    }
    void refresh().catch(() => {
      if (live) setMessage({ tone: 'error', text: uiText('读取 MCP 设置失败。') })
    })
    const unsubscribe = bridge.subscribeMcpEvents(() => { void refresh().catch(() => undefined) })
    return () => { live = false; unsubscribe?.() }
  }, [bridge, refresh])

  const knownClient = isClientName(clientName)
  const activeCanvas = state?.activeCanvas
  const fullGrant = Boolean(knownClient && activeCanvas && state?.clients.some((client) => (
    !client.revokedAt && client.clientName === clientName && client.projectId === activeCanvas.projectId
    && client.canvasId === activeCanvas.canvasId && mcpGrantHasFullAccess(client, state.providers)
  )))
  const connected = Boolean(fullGrant && state?.enabled)

  const enable = async () => {
    if (!bridge || !knownClient || busy || connected) return
    setBusy(true)
    setMessage(null)
    try {
      const current = await bridge.getMcpState()
      const canvas = current.activeCanvas
      if (!canvas) throw new Error('PROJECT_REQUIRED')
      const covered = current.clients.some((client) => (
        !client.revokedAt && client.clientName === clientName && client.projectId === canvas.projectId
        && client.canvasId === canvas.canvasId && mcpGrantHasFullAccess(client, current.providers)
      ))
      if (!covered) {
        const result = await bridge.createMcpClientGrant(createMcpClientGrantInput({
          clientName,
          displayName: '插件市场',
          permissions: MCP_ALL_PERMISSIONS,
          providerGrants: fullMcpProviderGrants(current.providers),
          mediaTypes: [...MCP_ALL_MEDIA_TYPES],
          disclosureVersion: current.connectionDisclosureVersion ?? DISCLOSURE_VERSION,
        }))
        setConfig({ clientName, value: getMcpClientConfigText(result.config, clientName) })
      }
      if (!current.enabled) await bridge.setMcpEnabled(true)
      setMessage({ tone: 'success', text: uiText('已开启全部权限。把下方配置粘贴到 {0} 后即可连接；配置不含密钥。', { 0: clientLabels[clientName] }) })
      await refresh()
    } catch {
      setMessage({ tone: 'error', text: uiText('开启连接失败，请确认当前项目后重试。') })
    } finally {
      setBusy(false)
    }
  }

  const copyConfig = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setMessage({ tone: 'success', text: uiText('{0} 配置已复制。', { 0: knownClient ? clientLabels[clientName] : clientName }) })
    } catch {
      setMessage({ tone: 'error', text: uiText('无法访问剪贴板，请手动复制配置。') })
    }
  }

  return (
    <div className="mt-3 space-y-3 rounded-xl border border-vp-divider bg-vp-panel p-4 text-sm text-vp-body" data-testid="marketplace-mcp-connect">
      <p className="font-semibold">{uiText('开启外部 Agent 连接')}</p>
      <p className="leading-6">{uiText('点击开启即启用本机 MCP，并为 {0} 授予当前画布的全部权限：读写画布、准备生成、读取任务、读取全部媒体，以及读取和配置全部已列出的模型提供方。不需要逐项选择。模型密钥只在本机配置页输入，不会写入连接配置。', { 0: knownClient ? clientLabels[clientName] : clientName })}</p>
      <p className="text-xs leading-5 text-vp-caption">{uiText('外部 Agent 读到的提示词、文本和媒体可能发给它自己的模型供应商。使用云端生成时，本次请求所需内容会发给所选提供方，供应商可能收费。生成仍由客户端表单确认一次。')}</p>
      {!knownClient && <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-amber-900">{uiText('此连接器的客户端不受支持。')}</p>}
      {knownClient && state && !activeCanvas && <p className="rounded-lg bg-amber-50 px-3 py-2 text-amber-900">{uiText('请先打开本地项目和画布，再开启连接。')}</p>}
      {message && <p role={message.tone === 'error' ? 'alert' : 'status'} className={`rounded-lg px-3 py-2 ${message.tone === 'error' ? 'bg-red-50 text-red-800' : 'bg-emerald-50 text-emerald-800'}`}>{message.text}</p>}
      {connected && !message && <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-emerald-800">{uiText('已开启全部权限。客户端可按此授权连接当前画布。')}</p>}
      {!connected && <button type="button" disabled={!knownClient || !activeCanvas || busy} onClick={() => void enable()} className="rounded-lg bg-vp-selected px-4 py-2 font-semibold text-white disabled:opacity-50">{busy ? uiText('正在开启…') : uiText('开启')}</button>}
      {config && <ConnectionConfig value={config.value} onCopy={copyConfig} />}
    </div>
  )
}

function ConnectionConfig({ value, onCopy }: { value: string | null; onCopy: (value: string) => void }) {
  if (!value) {
    return <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-amber-900">{uiText('当前路径无法生成该客户端的连接配置。请从不含空格的路径启动后再开启。')}</p>
  }
  const text = configText(value)
  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <p className="font-semibold">{uiText('客户端连接配置')}</p>
        <button type="button" onClick={() => void onCopy(text)} className="rounded-md border border-vp-divider bg-white px-2.5 py-1 text-xs">{uiText('复制')}</button>
      </div>
      <textarea readOnly value={text} rows={8} className="w-full resize-y rounded-lg border border-vp-divider bg-white p-3 font-mono text-xs text-vp-body" />
    </div>
  )
}
