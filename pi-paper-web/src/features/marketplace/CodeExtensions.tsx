import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/Button'
import type { DesktopExtensionList } from '@/desktop/desktop-bridge'
import { t as uiText } from '@/lib/i18n'

const statuses = { trusted: '已信任', untrusted: '待信任', changed: '代码已变更需重新信任', revoked: '已撤销' }
const groups = { tools: '工具', nodeTypes: '节点', canvasCommands: '命令', exporters: '导出器',
  mediaProviders: '提供方', mediaProcessors: '媒体处理器', hooks: '钩子' } as const

export function ExtensionCards({ data, busy, trust, revoke }: {
  data: DesktopExtensionList; busy: boolean
  trust: (id: string, digest: string) => void; revoke: (id: string) => void
}) {
  return <div className="mt-4 space-y-3">
    {data.diagnostics.map((problem, i) => <p key={i} role="alert" className="break-words text-sm text-red-700">{problem.extensionId} {problem.message}</p>)}
    {!data.extensions.length && <p className="text-xs text-[#69768a]">{uiText('暂无代码扩展。')}</p>}
    {data.extensions.map(({ extensionId, scope, digest, sourcePreview, status }) =>
      <article key={extensionId + digest} className="rounded-xl border border-[#e2e9f3] p-4">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-xs text-[#647086]">{scope === 'project' ? uiText('本项目') : uiText('全局')}</span>
          <strong className="break-all text-sm">{extensionId}</strong>
          <span className={'rounded-full px-3 py-1 text-xs ' + (status === 'trusted' ? 'bg-emerald-50 text-emerald-800' : 'bg-amber-50 text-amber-900')}>{uiText(statuses[status])}</span>
          {(status === 'trusted' || status === 'changed') &&
            <Button className="ml-auto" variant="ghost" disabled={busy} onClick={() => revoke(extensionId)}>{uiText('撤销信任')}</Button>}
        </div>
        <div className="flex flex-wrap gap-2">{(Object.keys(groups) as Array<keyof typeof groups>).map(key => {
          const count = data.contributions[key]?.filter(item => item.extensionId === extensionId).length
          return count ? <span key={key} className="mt-2 rounded-md bg-[#edf2fa] px-2 py-1 text-xs text-[#315a96]">{uiText(groups[key])} × {count}</span> : null
        })}</div>
        <details className="mt-3 text-xs text-[#647086]">
          <summary className="cursor-pointer">{uiText('源码预览')} · SHA-256 {digest.slice(0, 12)}</summary>
          <pre className="my-3 max-h-72 overflow-auto rounded-xl bg-[#172238] p-4 text-[#edf2fa]">{sourcePreview}</pre>
          <p className="mb-3">{uiText('这里只显示部分入口源码。信任后，整个扩展将能读写本机文件、访问网络并执行本地程序。请先检查完整代码和依赖。')}</p>
          {status !== 'trusted' && <Button disabled={busy} onClick={() => trust(extensionId, digest)}>{uiText('信任并加载')}</Button>}
        </details>
      </article>)}
  </div>
}

export function CodeExtensions({ projectId }: { projectId?: string }) {
  const service = window.vibepaperDesktop!.extensions
  const [global, setGlobal] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { data, refetch, error: loadError } = useQuery({
    queryKey: ['desktop-extensions', projectId], queryFn: () => service.list(projectId),
  })
  useEffect(() => service.subscribeChanges(() => { void refetch() }), [service, refetch])
  async function run(operation: () => Promise<DesktopExtensionList>) {
    setBusy(true)
    setError('')
    try { await operation() } catch (e) { setError((e as Error).message) }
    finally { await refetch(); setBusy(false) }
  }
  return <section className="mb-6 rounded-2xl border border-[#e2e9f3] bg-white p-5">
    <div className="flex flex-wrap items-center gap-3">
      <h2 className="mr-auto font-bold">{uiText('代码扩展')} (Pi Extensions)</h2>
      {projectId && <select aria-label={uiText('导入范围')} className="rounded-lg border p-2 text-sm" value={global ? 'global' : 'project'} onChange={e => setGlobal(e.target.value === 'global')}>
        <option value="project">{uiText('本项目')}</option><option value="global">{uiText('全局')}</option>
      </select>}
      <Button variant="ghost" disabled={busy} onClick={() => void run(() => service.importLocal(projectId, !projectId || global ? 'global' : 'project'))}>{uiText('导入代码扩展 (.ts / 目录)')}</Button>
      <Button disabled={busy} onClick={() => void run(() => service.reload(projectId))}>{uiText('热重载')}</Button>
    </div>
    {(error || loadError) && <p role="alert" className="mt-2 text-sm text-red-700">{error || loadError?.message}</p>}
    {data && <ExtensionCards data={data} busy={busy}
      trust={(id, digest) => void run(() => service.trust(projectId, id, digest))}
      revoke={id => void run(() => service.revoke(projectId, id))} />}
  </section>
}
