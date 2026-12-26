import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/Button'
import type { DesktopExtensionList } from '@/desktop/desktop-bridge'
import { t as uiText } from '@/lib/i18n'

const statuses = { trusted: '已信任', untrusted: '待信任', changed: '代码已变更需重新信任', revoked: '已撤销' }
const groups = {
  nodeTypes: ['节点', 'node'], canvasCommands: ['命令', 'workflow'], exporters: ['导出器', 'workflow'],
  mediaProviders: ['提供方', 'node'], cloudProviders: ['云服务', 'node'], mediaProcessors: ['媒体处理器', 'asset'],
  tools: ['工具', 'workflow'], hooks: ['钩子', 'workflow'],
} as const
type Group = keyof typeof groups

export function extensionEntries(data?: DesktopExtensionList) {
  if (!data) return []
  return data.extensions.map(extension => {
    const { extensionId, status } = extension
    const problems = data.diagnostics.filter(issue => issue.extensionId === extensionId)
    const capabilities = (Object.keys(groups) as Group[]).flatMap(key => {
      const items = data.contributions[key]?.filter(item => item.extensionId === extensionId) ?? []
      if (!items.length || status !== 'trusted') return []
      const [label, category] = groups[key]
      const names = items.map(item => 'title' in item ? item.title : 'name' in item ? item.name : item.event)
      const first = items[0]
      return [{ label: uiText(label), category, names, description: 'description' in first ? first.description : undefined }]
    })
    const tags = capabilities.map(group => group.label + ' × ' + group.names.length)
    const file = extensionId.slice(extensionId.indexOf(':') + 1)
    const name = capabilities[0]?.names[0] || file.replace(/\.[cm]?[jt]s$/i, '')
    const state = problems.length ? uiText('加载失败') : uiText(statuses[status])
    const description = problems.length ? uiText('打开详情查看加载错误。')
      : capabilities[0]?.description || capabilities.flatMap(group => group.names).join(' · ') || uiText('打开详情查看源码和信任状态。')
    return { ...extension, file, name, description, state, capabilities, tags, problems }
  })
}
export type ExtensionEntry = ReturnType<typeof extensionEntries>[number]

export function filterExtensions(entries: ExtensionEntry[], filter: string, keyword: string) {
  const query = keyword.trim().toLocaleLowerCase()
  return entries.filter(entry => {
    if (filter === 'project' && entry.scope !== 'project') return false
    const capabilities = ['all', 'installed', 'project'].includes(filter)
      ? entry.capabilities : entry.capabilities.filter(group => group.category === filter)
    if (!['all', 'installed', 'project'].includes(filter) && !capabilities.length) return false
    return !query || [entry.file, entry.name, entry.description, entry.state,
      ...capabilities.flatMap(group => [group.label, ...group.names])].join(' ').toLocaleLowerCase().includes(query)
  })
}

export function useMarketplaceExtensions(projectId: string | undefined, enabled: boolean) {
  const service = window.vibepaperDesktop?.extensions
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { data, refetch, error: loadError } = useQuery({
    queryKey: ['desktop-extensions', projectId], queryFn: () => service!.list(projectId),
    enabled: enabled && !!service,
  })
  useEffect(() => {
    if (!enabled) return
    return service?.subscribeChanges(event => {
      if (!event.canvasChanged && (!event.projectId || event.projectId === projectId)) void refetch()
    })
  }, [service, refetch, enabled, projectId])
  async function run(operation: () => Promise<DesktopExtensionList>) {
    setBusy(true)
    setError('')
    try { await operation() } catch (e) { setError((e as Error).message) }
    finally { await refetch(); setBusy(false) }
  }
  return { service, busy, error: error || loadError?.message, data: enabled && service ? data : undefined, run }
}

export function ExtensionDetails({ entry, busy, trust, revoke }: {
  entry: ExtensionEntry; busy: boolean
  trust: (id: string, digest: string) => void; revoke: (id: string) => void
}) {
  const { extensionId, digest, sourcePreview, status, problems, capabilities } = entry
  return <div className="space-y-4 text-sm text-[#647086]">
    <div className="flex flex-wrap items-center gap-3">
      <strong className="break-all text-[#23324a]">{extensionId}</strong>
      <span className="rounded-full bg-[#edf2fa] px-3 py-1 text-xs">{uiText(statuses[status])}</span>
      {(status === 'trusted' || status === 'changed') &&
        <Button className="ml-auto" variant="ghost" disabled={busy} onClick={() => revoke(extensionId)}>{uiText('撤销信任')}</Button>}
    </div>
    {problems.map((problem, i) => <p key={i} role="alert" className="break-words rounded-xl bg-red-50 p-3 text-red-700">{problem.message}</p>)}
    {capabilities.map(group => <p key={group.label} className="break-words">
      <strong>{group.label} × {group.names.length}</strong> · {group.names.join('、')}
    </p>)}
    <details key={digest} open={status !== 'trusted'} className="text-xs">
      <summary className="cursor-pointer">{uiText('源码预览')} · SHA-256 {digest.slice(0, 12)}</summary>
      <pre className="my-3 max-h-72 overflow-auto rounded-xl bg-[#172238] p-4 text-[#edf2fa]">{sourcePreview}</pre>
      <p className="mb-3">{uiText('这里只显示部分入口源码。信任后，整个扩展将能读写本机文件、访问网络并执行本地程序。请先检查完整代码和依赖。')}</p>
      {status !== 'trusted' && <Button disabled={busy} onClick={() => trust(extensionId, digest)}>{uiText('信任并加载')}</Button>}
    </details>
  </div>
}
