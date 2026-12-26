import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowLeft, ArrowRight, Box, Check, ChevronRight, Download, FileInput, Layers3, PackageOpen, Puzzle, RefreshCw, Search, Sparkles, WandSparkles } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog, Modal } from '@/components/ui/Modal'
import { Spinner } from '@/components/ui/Spinner'
import type { DesktopProject, MarketplacePackage } from '@/desktop/desktop-bridge'
import { t as uiText, useUiLanguage } from '@/lib/i18n'
import { OnlineCatalog, catalogText } from './OnlineCatalog'

import { PresetPreferences } from './PresetPreferences'
import { LocalMcpConnectorPanel } from './LocalMcpConnectorPanel'
import { McpClientConnectPanel } from './McpClientConnectPanel'
import { extensionEntries, filterExtensions, ExtensionDetails, useMarketplaceExtensions } from './CodeExtensions'
import { NodeDefinitionEditor } from './NodeDefinitionEditor'
import { ModelCapabilityPreview } from './ModelCapabilityPreview'
import { basicNodeCatalog } from '@/features/canvas/nodeDefinitionCatalog'

type ComponentType = MarketplacePackage['components'][number]['type']
type MarketplaceComponent = MarketplacePackage['components'][number]
type Category = 'all' | 'installed' | 'project' | 'node' | 'workflow' | 'skill' | 'mcp' | 'asset'

const componentLabels: Record<ComponentType, string> = {
  director_scene: '导演场景', director_camera: '导演机位', director_motion: '运镜路径',
  poster_layout: '海报版式', selection_command: '选区命令', storyboard: '分镜表',
  media_tool: '媒体工具', connector: '连接器',
  node_definition: '节点',
  agent_role: 'Agent 角色',
  workflow_recipe: '创作流程',
  template: '画布模板',
  asset: '素材',
  preset: '节点预设',
  skill: 'Skill',
}

const componentCategory: Record<ComponentType, Exclude<Category, 'all' | 'installed' | 'project'>> = {
  node_definition: 'node', preset: 'node',
  template: 'workflow', workflow_recipe: 'workflow', director_scene: 'workflow', director_camera: 'workflow',
  director_motion: 'workflow', storyboard: 'workflow', selection_command: 'workflow',
  skill: 'skill', agent_role: 'skill',
  connector: 'mcp',
  asset: 'asset', poster_layout: 'asset', media_tool: 'asset',
}

const categoryLabels: Record<Exclude<Category, 'all' | 'installed' | 'project'>, string> = {
  node: '节点', workflow: '工作流', skill: 'Skill', mcp: 'MCP', asset: '素材',
}

const filters: { value: Category; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'installed', label: '已安装' },
  { value: 'project', label: '本项目创作' },
  { value: 'node', label: '节点' },
  { value: 'workflow', label: '工作流' },
  { value: 'skill', label: 'Skill' },
  { value: 'mcp', label: 'MCP' },
  { value: 'asset', label: '素材' },
]

const marketplaceErrors: Record<string, string> = {
  MARKETPLACE_IMPORT_FILE_INVALID: '无法读取此文件，或文件超过允许大小。请选择有效的插件包 JSON。',
  MARKETPLACE_PACKAGE_INVALID: '插件包无效或包含不支持的内容。',
  MARKETPLACE_VERSION_COLLISION: '目录中已有同一版本但内容不同的插件包，请更改包版本后重试。',
  MARKETPLACE_BUILTIN_COLLISION: '此包与内置插件的标识冲突，无法导入。',
  MARKETPLACE_UPDATE_COMPONENT_REMOVED: '新版本移除或改变了已安装组件。请先卸载受影响的组件再更新。',
  MARKETPLACE_SELECTION_INVALID: '组件选择无效，请刷新后重试。',
  MARKETPLACE_PACKAGE_NOT_FOUND: '插件包不存在，请刷新后重试。',
  MARKETPLACE_COMPONENT_NOT_FOUND: '组件不存在，请刷新后重试。',
  MARKETPLACE_PACKAGE_NOT_INSTALLED: '当前项目未安装此插件包。',
  MARKETPLACE_COMPONENT_NOT_INSTALLED: '当前项目未安装此组件。',
  MARKETPLACE_COMPONENT_NOT_AVAILABLE: '此组件已停用或不可用，请刷新后重试。',
  MARKETPLACE_ROLLBACK_UNAVAILABLE: '没有可恢复的上一版本。',
  MARKETPLACE_STORAGE_INVALID: '插件目录或项目组件数据无法读取。',
  MARKETPLACE_STORAGE_TOO_LARGE: '插件数据超过允许大小。',
  MARKETPLACE_CATALOG_FULL: '本地插件目录已满。',
  MARKETPLACE_PROJECT_FULL: '当前项目已安装的插件包达到上限。',
  MARKETPLACE_SYSTEM_REQUIRED: '此 Skill 是系统必需，不能停用。',
}

function marketplaceError(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  const code = Object.keys(marketplaceErrors).find((candidate) => message.includes(candidate))
  return code ? uiText(marketplaceErrors[code]) : message || uiText('操作失败，请重试。')
}

function componentLabel(type: ComponentType) {
  return uiText(componentLabels[type] ?? type)
}

function componentMatches(component: MarketplaceComponent, filter: Category) {
  if (filter === 'all' || filter === 'project') return true
  if (filter === 'installed') return component.installed
  return componentCategory[component.type] === filter
}

/** Search and filtering use the public package metadata; component content is never rendered here. */
export function filterMarketplacePackages(packages: MarketplacePackage[], filter: Category, keyword: string) {
  const query = keyword.trim().toLocaleLowerCase()
  return packages.filter((item) => {
    const matchingComponents = item.components.filter((component) => componentMatches(component, filter))
    const matchesFilter = filter === 'all' || (filter === 'project' ? item.source === 'project' : matchingComponents.length > 0)
    const text = [uiText(item.name), uiText(item.description), uiText(item.author), ...matchingComponents.flatMap((component) => [uiText(component.name), uiText(component.description), componentLabel(component.type), uiText(categoryLabels[componentCategory[component.type]])])]
      .join(' ').toLocaleLowerCase()
    return matchesFilter && (!query || text.includes(query))
  })
}

function packageCategories(item: MarketplacePackage) {
  return [...new Set(item.components.map((component) => componentCategory[component.type]))]
}

function skillGroup(component: MarketplaceComponent | undefined) {
  if (!component || component.type !== 'skill') return ''
  if (component.systemRequired) return uiText('系统必需')
  return uiText(({ canvas: '画布', text: '文本', image: '图片', video: '视频', general: '通用' })[component.data.category])
}

function packageSource(item: MarketplacePackage, language: ReturnType<typeof useUiLanguage>) {
  return item.officialSkillCatalog ? uiText('官方 Skill') : item.projectSkillCatalog ? uiText('本项目 Skill 文件')
    : item.source === 'builtin' ? uiText('内置目录') : item.source === 'online' ? catalogText(language, 'source')
      : item.source === 'project' ? uiText('本项目创作') : uiText('本地导入')
}

function getMarketplace() {
  const marketplace = window.vibepaperDesktop?.marketplace
  if (!marketplace) throw new Error(uiText('桌面插件市场接口不可用。'))
  return marketplace
}

function PackageMark({ type, small = false }: { type?: ComponentType; small?: boolean }) {
  const iconSize = small ? 19 : 25
  const icon = type === 'template' ? <Layers3 size={iconSize} /> : type === 'preset' ? <WandSparkles size={iconSize} /> : type === 'skill' ? <Sparkles size={iconSize} /> : type === 'asset' ? <Box size={iconSize} /> : <Puzzle size={iconSize} />
  return <span className={`inline-flex shrink-0 items-center justify-center rounded-2xl bg-vp-tint text-vp-accent ${small ? 'h-10 w-10' : 'h-14 w-14'}`}>{icon}</span>
}

export function MarketplacePage() {
  const language = useUiLanguage()
  const navigate = useNavigate()
  const [project, setProject] = useState<DesktopProject | null>(null)
  const [packages, setPackages] = useState<MarketplacePackage[]>([])
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [saving, setBusy] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [globalImport, setGlobalImport] = useState(false)
  const [extensionId, setExtensionId] = useState<string | null>(null)
  const extensions = useMarketplaceExtensions(project?.projectId, !loading && !loadFailed)
  const busy = saving || extensions.busy
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)
  const [filter, setFilter] = useState<Category>('all')
  const [keyword, setKeyword] = useState('')
  const [detailId, setDetailId] = useState<string | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [creatingNode, setCreatingNode] = useState(false)
  const [hiddenBasicNodes, setHiddenBasicNodes] = useState<string[]>([])
  const [removeTarget, setRemoveTarget] = useState<MarketplaceComponent | null>(null)

  const refresh = useCallback(async () => {
    const bridge = window.vibepaperDesktop
    if (!bridge?.marketplace) throw new Error(uiText('桌面插件市场接口不可用。'))
    const active = await bridge.getActiveProject()
    const [items, visibility] = await Promise.all([bridge.marketplace.list(active?.projectId), active ? bridge.marketplace.getBasicNodeVisibility(active.projectId) : Promise.resolve({ hidden: [] })])
    setHiddenBasicNodes(visibility.hidden)
    setProject(active)
    setPackages(items)
  }, [])

  useEffect(() => {
    let live = true
    const load = async () => {
      try { await refresh() }
      catch (error) {
        if (live) {
          setLoadFailed(true)
          setNotice({ tone: 'error', text: marketplaceError(error) })
        }
      } finally { if (live) setLoading(false) }
    }
    void load()
    return () => { live = false }
  }, [refresh])

  const retryLoad = async () => {
    setLoading(true)
    setNotice(null)
    try {
      await refresh()
      setLoadFailed(false)
    } catch (error) {
      setLoadFailed(true)
      setNotice({ tone: 'error', text: marketplaceError(error) })
    } finally { setLoading(false) }
  }

  const visible = useMemo(() => filterMarketplacePackages(packages, filter, keyword), [packages, filter, keyword, language])
  const entries = useMemo(() => extensionEntries(extensions.data), [extensions.data, language])
  const visibleExtensions = filterExtensions(entries, filter, keyword)
  const extension = entries.find(entry => entry.extensionId === extensionId)
  const visibleCount = visible.length + visibleExtensions.length
  const catalogErrors = extensions.data?.diagnostics.filter(issue => !entries.some(entry => entry.extensionId === issue.extensionId))
  const detail = packages.find((item) => item.id === detailId) ?? null
  const updateBlocked = Boolean(detail?.updateAvailable && detail.components.some((component) => component.updateConflict))
  const installedCount = entries.length + packages.reduce((count, item) => count + item.components.filter((component) => component.installed).length, 0)

  const run = async (action: () => Promise<boolean | void>, success: string) => {
    if (busy) return
    setBusy(true)
    setNotice(null)
    try {
      const completed = await action()
      if (completed === false) return
      await refresh()
      setLoadFailed(false)
      setNotice({ tone: 'success', text: success })
    } catch (error) {
      setNotice({ tone: 'error', text: marketplaceError(error) })
    } finally { setBusy(false) }
  }

  const setBasicVisibility = (type: string, visible: boolean) => {
    if (!project) return
    void run(async () => { await getMarketplace().setBasicNodeVisibility(project.projectId, type, visible) }, uiText('常用节点菜单已更新。'))
  }

  const openDetail = (item: MarketplacePackage) => {
    setDetailId(item.id)
    setSelected([])
    setNotice(null)
  }
  const importPackage = () => void run(async () => {
    const result = await getMarketplace().importPackage()
    if (!result) return false
    setDetailId(result.id)
    setSelected([])
  }, uiText('本地包已导入目录。选择需要的组件并安装到当前项目。'))
  const install = () => {
    if (!project || !detail || !selected.length || updateBlocked) return
    void run(async () => {
      await getMarketplace().install(project.projectId, detail.id, selected)
      setSelected([])
    }, uiText('组件已安装并启用。返回画布即可使用。'))
  }
  const setEnabled = (component: MarketplaceComponent, enabled: boolean) => {
    if (!project || !detail) return
    void run(async () => { await getMarketplace().setEnabled(project.projectId, detail.id, component.id, enabled) },
      enabled ? uiText('组件已启用。返回画布即可使用。') : uiText('组件已停用。'))
  }
  const remove = (component: MarketplaceComponent) => {
    if (!project || !detail) return
    void run(async () => { await getMarketplace().uninstall(project.projectId, detail.id, component.id) }, uiText('组件已从当前项目卸载。'))
  }
  const rollback = () => {
    if (!project || !detail) return
    void run(async () => { await getMarketplace().rollback(project.projectId, detail.id) }, uiText('已恢复上一版本，请检查当前项目的组件状态。'))
  }
  const updatePackage = () => {
    if (!project || !detail || !detail.updateAvailable || updateBlocked) return
    void run(async () => { await getMarketplace().install(project.projectId, detail.id, []) }, uiText('插件包已更新，原有组件的安装和启停状态已保留。'))
  }
  const exportPackage = () => {
    if (!project || !detail) return
    void run(() => getMarketplace().exportPackage(project.projectId, detail.id), uiText('插件包已导出。'))
  }

  return (
    <div className="mx-auto max-w-[1250px] pb-12 text-vp-heading">
      <div className="mb-7 flex flex-wrap items-start justify-between gap-4">
        <div>
          {detail && <button type="button" onClick={() => { setDetailId(null); setNotice(null) }} className="mb-4 inline-flex items-center gap-1.5 text-sm font-semibold text-vp-caption hover:text-vp-accent"><ArrowLeft size={16} />{uiText('返回插件市场')}</button>}
          <p className="mb-2 text-xs font-bold uppercase tracking-[0.16em] text-vp-caption">{uiText('创作工作区')}</p>
          <h1 className="text-[28px] font-bold tracking-tight">{detail ? uiText(detail.name) : uiText('插件市场')}</h1>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-vp-caption">{detail ? uiText(detail.description) : uiText('发现并安装适合当前项目的创作组件，让常用工作流随手可用。')}</p>
        </div>
        <div className="flex gap-2">{project && !detail && <Button variant="ghost" disabled={busy} onClick={() => setCreatingNode(true)}>{uiText('创建节点')}</Button>}<Button variant="ghost" className="shrink-0" leftIcon={<FileInput size={16} />} disabled={busy} onClick={() => extensions.service ? setImportOpen(true) : importPackage()}>{uiText('导入本地包')}</Button></div>
      </div>

      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-vp-divider bg-white px-5 py-4">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-vp-tint text-vp-accent"><Layers3 size={19} /></span>
          <div>
            <p className="text-sm font-bold">{project ? uiText('当前项目：{0}', { 0: project.name }) : uiText('尚未打开项目')}</p>
            <p className="mt-0.5 text-xs leading-5 text-vp-subtle">{project ? uiText('组件安装与启停仅作用于当前项目。') : uiText('可先浏览市场；打开项目后即可安装组件。')}</p>
          </div>
        </div>
        {!project && <Button variant="ghost" onClick={() => navigate('/workspace')}>{uiText('选择项目')}</Button>}
        {project && <button type="button" onClick={() => navigate(`/canvas/${encodeURIComponent(project.canvasId)}`)} className="inline-flex items-center gap-1 text-sm font-semibold text-vp-accent hover:text-vp-accent">{uiText('返回画布')}<ArrowRight size={15} /></button>}
      </div>

      <Modal open={importOpen} onClose={() => setImportOpen(false)} title={uiText('导入本地包')}>
        <div className="space-y-4">
          <Button className="w-full" variant="ghost" disabled={busy} onClick={() => { setImportOpen(false); importPackage() }}>{uiText('导入插件包 (.json)')}</Button>
          <div className="space-y-3 border-t border-black/10 pt-4">
            {project && <label className="flex items-center justify-between text-sm">{uiText('导入范围')}
              <select className="rounded-lg border p-2" value={globalImport ? 'global' : 'project'} onChange={event => setGlobalImport(event.target.value === 'global')}>
                <option value="project">{uiText('本项目')}</option><option value="global">{uiText('全局')}</option>
              </select>
            </label>}
            <Button className="w-full" variant="ghost" disabled={busy} onClick={() => {
              setImportOpen(false)
              setFilter('all')
              setKeyword('')
              setDetailId(null)
              void extensions.run(() => extensions.service!.importLocal(project?.projectId, !project || globalImport ? 'global' : 'project'))
            }}>{uiText('导入代码扩展 (.ts / 目录)')}</Button>
          </div>
        </div>
      </Modal>
      <Modal open={!!extension} onClose={() => setExtensionId(null)} title={extension?.name} size="lg">
        {extension && <ExtensionDetails entry={extension} busy={busy}
          trust={(id, digest) => void extensions.run(() => extensions.service!.trust(project?.projectId, id, digest))}
          revoke={id => void extensions.run(() => extensions.service!.revoke(project?.projectId, id))} />}
        {extensions.error && <p role="alert" className="mt-3 text-sm text-red-700">{extensions.error}</p>}
      </Modal>

      {creatingNode && project && !detail && <NodeDefinitionEditor projectId={project.projectId} onClose={() => setCreatingNode(false)} onSaved={async (item) => { await refresh(); setCreatingNode(false); setDetailId(item.id); setSelected([]); setNotice({ tone: 'success', text: uiText('节点定义已保存。选择组件安装并启用后可在画布新建。') }) }} />}

      {notice && <div role={notice.tone === 'error' ? 'alert' : 'status'} className={`mb-6 rounded-xl border px-4 py-3 text-sm leading-6 ${notice.tone === 'error' ? 'border-red-200 bg-red-50 text-red-700' : 'border-emerald-200 bg-emerald-50 text-emerald-800'}`}>{notice.text}</div>}

      {loading ? <div className="flex justify-center py-20"><Spinner /></div> : loadFailed ? <div className="rounded-2xl border border-vp-divider bg-white py-16 text-center"><p className="mb-4 text-sm text-vp-caption">{uiText('暂时无法显示插件目录。')}</p><Button variant="ghost" onClick={() => { void retryLoad() }}>{uiText('重试')}</Button></div> : detail ? (
        <>
          <div className="mb-5 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-2xl border border-vp-divider bg-white p-5 text-sm text-vp-caption">
            <PackageMark />
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-vp-heading">{uiText(detail.author)} <span className="font-normal text-vp-subtle">·</span> {uiText('目录版本 {0}', { 0: detail.version })}</p>
              <p className="mt-1">{packageSource(detail, language)}{detail.origin && ` · ${detail.origin.commit.slice(0, 12)}`}</p>
              {detail.installedVersion && <p className="mt-1">{uiText('当前项目已安装版本 {0}', { 0: detail.installedVersion })}</p>}
            </div>
            {detail.updateAvailable && <Button disabled={!project || busy || updateBlocked} onClick={updatePackage}>{uiText('更新至 {0}', { 0: detail.version })}</Button>}
            {!detail.officialSkillCatalog && !detail.projectSkillCatalog && <Button variant="ghost" disabled={!project || busy} leftIcon={<Download size={15} />} onClick={exportPackage}>{uiText('导出包')}</Button>}
            {detail.rollbackVersion && <Button variant="ghost" disabled={!project || busy} onClick={rollback}>{uiText('恢复版本 {0}', { 0: detail.rollbackVersion })}</Button>}
          </div>
          {detail.updateAvailable && <p className="mb-5 rounded-xl border border-vp-divider bg-vp-tint px-4 py-3 text-sm leading-6 text-vp-accent">{uiText('已安装组件预览当前版本，未安装组件预览目录新版本。更新保留已安装组件和启停状态；若新版本移除已安装组件或改变其类型，更新会被拒绝。')}</p>}
          <section className="rounded-2xl border border-vp-divider bg-white p-5 sm:p-6">
            <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
              <div><h2 className="text-lg font-bold">{uiText(detail.officialSkillCatalog || detail.projectSkillCatalog ? 'Skill 目录' : '选择组件')}</h2><p className="mt-1 text-sm text-vp-subtle">{uiText(detail.officialSkillCatalog ? '核心 Skill 始终可用，其他官方 Skill 可按当前项目启停。' : detail.projectSkillCatalog ? '返回画布，在 Skill 面板中编辑或停用项目文件。' : '按需安装；已安装的组件可单独启用、停用或卸载。')}</p></div>
              {!detail.officialSkillCatalog && !detail.projectSkillCatalog && <Button disabled={!project || busy || selected.length === 0 || updateBlocked} leftIcon={<Download size={16} />} onClick={install}>{uiText('安装所选组件（{0}）', { 0: selected.length })}</Button>}
            </div>
            <div className="divide-y divide-vp-divider">
              {detail.components.map((component, index) => (
                <div key={component.id} className="py-4 first:pt-1 last:pb-1">
                {detail.officialSkillCatalog && (index === 0 || skillGroup(component) !== skillGroup(detail.components[index - 1])) && <h3 className="mb-3 text-xs font-bold text-vp-caption">{skillGroup(component)}</h3>}
                <div className="flex flex-wrap items-center gap-3 sm:flex-nowrap">
                  {!component.installed && <input type="checkbox" aria-label={uiText('选择组件 {0}', { 0: uiText(component.name) })} checked={selected.includes(component.id)} disabled={!project || busy} onChange={(event) => setSelected((current) => event.target.checked ? [...current, component.id] : current.filter((id) => id !== component.id))} className="h-4 w-4 accent-[#315a96]" />}
                  <PackageMark type={component.type} small />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2"><span className="font-semibold text-vp-heading">{uiText(component.name)}</span><span className="rounded-md bg-vp-inset px-2 py-0.5 text-xs text-vp-caption">{componentLabel(component.type)}</span></div>
                    <p className="mt-1 text-sm leading-5 text-vp-subtle">{uiText(component.description)}</p>
                    {component.type === 'workflow_recipe' && <p className="mt-1 text-xs text-vp-subtle">{uiText('需一并安装并启用：{0}', { 0: [...new Set(component.data.steps.map((step) => step.componentId))].map((id) => detail.components.find((item) => item.id === id)?.name ?? id).join('、') })}</p>}
                    {component.type === 'agent_role' && component.data.skills.some((skill) => skill.startsWith('package:')) && <p className="mt-1 text-xs text-vp-subtle">{uiText('角色依赖的同包 Skill 须同时启用。')}</p>}
                    <UpdateConflictNotice component={component} />
                  </div>
                  {component.installed ? <div className="ml-auto flex items-center gap-2 text-sm">
                    <span className={component.enabled ? 'text-emerald-700' : 'text-vp-subtle'}>{component.enabled ? uiText('已启用') : uiText('已停用')}</span>
                    {component.systemRequired ? <span className="text-xs text-vp-caption">{uiText('系统必需')}</span> : !detail.projectSkillCatalog && <button type="button" disabled={!project || busy} onClick={() => setEnabled(component, !component.enabled)} className="rounded-lg px-2.5 py-2 font-semibold text-vp-accent hover:bg-vp-tint disabled:opacity-50">{component.enabled ? uiText('停用') : uiText('启用')}</button>}
                    {!detail.officialSkillCatalog && !detail.projectSkillCatalog && <button type="button" disabled={busy} onClick={() => setRemoveTarget(component)} className="rounded-lg px-2.5 py-2 text-vp-subtle hover:bg-red-50 hover:text-red-700 disabled:opacity-50">{uiText('卸载')}</button>}
                  </div> : <span className="ml-auto text-xs text-vp-subtle">{uiText('未安装')}</span>}
                </div>
                <details className="mt-2 ml-0 rounded-xl bg-vp-panel px-4 py-2 sm:ml-7">
                  <summary className="cursor-pointer py-1 text-sm font-semibold text-vp-accent">{uiText('预览组件内容')}</summary>
                  <ComponentPreview component={component} projectId={project?.projectId} />
                </details>
                {component.type === 'preset' && <PresetPreferences component={component} projectId={project?.projectId} packageId={detail.id}
                  version={component.installed ? detail.installedVersion! : detail.version} onSaved={refresh} />}
                {component.type === 'connector' && component.installed && component.enabled && project && (
                  component.data.kind === 'local-mcp'
                    ? <LocalMcpConnectorPanel projectId={project.projectId} packageId={detail.id} componentId={component.id} />
                    : <McpClientConnectPanel clientName={component.data.clientName} />
                )}
                </div>
              ))}
            </div>
          </section>
          <UsageGuide />
        </>
      ) : (
        <>
          <OnlineCatalog language={language} disabled={busy} onImported={async (item) => { await refresh(); setDetailId(item.id); setSelected([]); setNotice({ tone: 'success', text: catalogText(language, 'imported') }) }} />
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-1.5" aria-label={uiText('组件分类')}>
              {filters.map((item) => <button key={item.value} type="button" aria-pressed={filter === item.value} onClick={() => setFilter(item.value)} className={`rounded-full px-3.5 py-2 text-sm font-semibold transition ${filter === item.value ? 'bg-vp-selected text-white' : 'text-vp-caption hover:bg-vp-tint'}`}>{uiText(item.label)}</button>)}
            </div>
            <label className="vp-market-search flex h-10 w-full items-center gap-2 rounded-xl border border-vp-divider bg-white px-3 text-vp-subtle sm:w-64"><Search size={16} /><input value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder={uiText('搜索插件和组件')} aria-label={uiText('搜索插件和组件')} className="min-w-0 flex-1 bg-transparent text-sm text-vp-heading outline-none placeholder:text-vp-subtle" /></label>
          </div>
          {filter === 'node' && <div className="mb-5 rounded-2xl border border-vp-divider bg-white p-5 text-sm text-vp-caption"><strong>{uiText('基础节点')}</strong><p className="mt-1 text-xs">{uiText('选择本项目新建菜单中的基础节点；已有节点仍可编辑。')}</p><div className="mt-3 flex flex-wrap gap-3">{basicNodeCatalog(hiddenBasicNodes).map((node) => <label key={node.type} className="inline-flex items-center gap-1.5"><input type="checkbox" aria-label={uiText('新建菜单显示{0}', { 0: uiText(node.label) })} checked={node.visible} disabled={!project || busy} onChange={(event) => setBasicVisibility(node.type, event.target.checked)} />{uiText(node.label)}</label>)}</div><p className="mt-2 text-xs">{uiText('启用后可在画布的「添加节点」中直接选择。')}</p></div>}
          <div className="mb-4 flex items-center justify-between gap-2 text-sm text-vp-subtle">
            <span>{uiText('共 {0} 个插件包', { 0: visibleCount })}</span>
            <div className="flex items-center gap-3">
              {project && <span>{uiText('当前项目已安装 {0} 个组件', { 0: installedCount })}</span>}
              {extensions.service && <button type="button" className="rounded-lg p-1.5 hover:bg-vp-tint" disabled={busy}
                title={uiText('热重载')} aria-label={uiText('热重载')} onClick={() => void extensions.run(() => extensions.service!.reload(project?.projectId))}>
                <RefreshCw size={16} />
              </button>}
            </div>
          </div>
          {!extension && extensions.error && <p role="alert" className="mb-4 text-sm text-red-700">{extensions.error}</p>}
          {catalogErrors?.map((issue, i) => <p key={i} role="alert" className="mb-4 break-words text-sm text-red-700">{issue.message}</p>)}
          {visibleCount ? <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {visibleExtensions.map(entry => <CatalogCard key={entry.extensionId} name={entry.name} subtitle={entry.file}
              description={entry.description} tags={entry.tags} source={entry.scope === 'project' ? uiText('本项目') : uiText('全局')}
              status={<span className={entry.problems.length ? 'text-red-700' : entry.status === 'trusted' ? 'text-emerald-700' : 'text-amber-800'}>{entry.state}</span>}
              onOpen={() => setExtensionId(entry.extensionId)} />)}
            {visible.map(item => <PackageCard key={item.id} item={item} onOpen={() => openDetail(item)} />)}
          </div> : <div className="rounded-2xl border border-dashed border-vp-divider bg-white py-16 text-center text-vp-subtle"><PackageOpen size={30} className="mx-auto mb-3" /><p className="font-semibold text-vp-body">{uiText('没有找到匹配的插件包')}</p><p className="mt-1 text-sm">{uiText('试试其他分类或搜索词，也可以导入本地包。')}</p></div>}
          <UsageGuide />
        </>
      )}
      <ConfirmDialog open={Boolean(removeTarget)} onClose={() => setRemoveTarget(null)} onConfirm={() => { if (removeTarget) remove(removeTarget) }} title={uiText('卸载组件')} message={uiText('确定从当前项目卸载「{0}」？', { 0: removeTarget ? uiText(removeTarget.name) : '' })} danger />
    </div>
  )
}

export function PackageCard({ item, onOpen }: { item: MarketplacePackage; onOpen: () => void }) {
  const language = useUiLanguage()
  const installed = item.components.filter((component) => component.installed).length
  return <CatalogCard name={uiText(item.name)} subtitle={uiText(item.author) + ' · v' + item.version}
    description={uiText(item.description)} tags={packageCategories(item).map(category => uiText(categoryLabels[category]))}
    source={packageSource(item, language)} onOpen={onOpen}
    status={installed ? <span className="inline-flex items-center gap-1 text-emerald-700"><Check size={13} />{uiText('已安装 {0}/{1}', { 0: installed, 1: item.components.length })}</span> : uiText('查看详情')} />
}

function CatalogCard({ name, subtitle, description, tags, source, status, onOpen }: {
  name: string; subtitle: string; description: string; tags: string[]; source: string; status: React.ReactNode; onOpen: () => void
}) {
  return <button type="button" onClick={onOpen} className="group flex min-h-[216px] w-full flex-col rounded-2xl border border-vp-divider bg-white p-5 text-left transition hover:-translate-y-0.5 hover:border-vp-accent hover:shadow-[0_10px_28px_rgba(35,65,110,0.08)]">
    <div className="flex w-full items-start gap-3"><PackageMark /><div className="min-w-0 flex-1"><div className="flex items-center justify-between gap-2"><h3 className="truncate text-base font-bold text-vp-heading">{name}</h3><ChevronRight size={17} className="shrink-0 text-vp-subtle group-hover:text-vp-accent" /></div><p className="mt-1 truncate text-xs text-vp-subtle">{subtitle}</p></div></div>
    <p className="mt-4 line-clamp-2 break-words flex-1 text-sm leading-6 text-vp-caption">{description}</p>
    <div className="mt-4 flex flex-wrap items-center gap-1.5">{tags.map((tag) => <span key={tag} className="rounded-md bg-vp-inset px-2 py-1 text-xs text-vp-caption">{tag}</span>)}</div>
    <div className="mt-4 flex w-full items-center justify-between border-t border-vp-divider pt-3 text-xs text-vp-subtle"><span>{source}</span>{status}</div>
  </button>
}

export function UpdateConflictNotice({ component }: { component: MarketplaceComponent }) {
  if (!component.updateConflict) return null
  return <p className="mt-1 text-xs leading-5 text-amber-800">{component.updateConflict === 'removed'
    ? uiText('新版已移除此组件，请先卸载它再更新。')
    : uiText('新版更改了此组件的类型，请先卸载它再更新。')}</p>
}

function UsageGuide() {
  return <div className="mt-6 flex gap-3 rounded-2xl border border-vp-divider bg-vp-tint px-5 py-4 text-sm leading-6 text-vp-body"><Sparkles className="mt-0.5 shrink-0 text-vp-accent" size={18} /><div><p className="font-bold text-vp-accent">{uiText('安装后如何使用？')}</p><p className="mt-1">{uiText('在「添加节点」中选择节点、模板和素材。右键点击节点使用预设和工具，在 Agent 技能面板选择 Skill。')}</p><p className="mt-1">{uiText('生成前请配置并选择可用模型，再从画布或 Agent 发起；云端模型可能收取供应商费用。')}</p><p className="mt-1 text-xs text-vp-subtle">{uiText('导入的代码扩展需审阅并信任后才能运行。全局扩展适用于所有项目。')}</p></div></div>
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function previewNodeType(value: unknown) {
  if (value === 'text') return uiText('文字节点')
  if (value === 'image') return uiText('图片节点')
  if (value === 'video') return uiText('视频节点')
  if (value === 'audio') return uiText('音频节点')
  return typeof value === 'string' ? value : uiText('节点')
}

const previewParameterLabels: Record<string, string> = {
  prompt: '提示词', content: '内容', title: '标题', style: '风格', camera: '运镜', model: '模型', aspect: '比例',
  ratio: '比例', size: '尺寸', resolution: '分辨率', resKey: '分辨率', duration: '时长', count: '数量', generate_audio: '音频',
}

function PreviewParameters({ value }: { value: unknown }) {
  return <>{Object.entries(record(value)).map(([key, field]) => <p key={key} className="mt-1">{uiText(previewParameterLabels[key] ?? key)}：{typeof field === 'string' ? field : JSON.stringify(field)}</p>)}</>
}

/** Treat imported content as text and use image data only for validated, supported image types. */
export function ComponentPreview({ component, projectId }: { component: MarketplaceComponent; projectId?: string }) {
  const data = record(component.data)
  const contentClass = 'mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-white p-3 text-xs leading-5 text-vp-body'
  if (component.type === 'node_definition') {
    const definition = component.data
    return <div className="pb-2 text-sm text-vp-caption"><p className="mt-2">{uiText('基础类型：{0}', { 0: previewNodeType(definition.baseType) })}</p><p className="mt-1">{uiText('输入输出继承基础节点；模型由用户选择。')}</p><div className={contentClass}>{definition.fields.map((field) => <p key={field.id}>{field.label} · {field.kind === 'text' ? uiText('文本') : field.kind === 'number' ? uiText('数字') : uiText('枚举')} · {String(field.default)}</p>)}<p className="mt-2 whitespace-pre-wrap">{definition.promptTemplate}</p></div><ModelCapabilityPreview projectId={projectId} modality={definition.baseType} /></div>
  }
  if (component.type === 'template') {
    const nodes = Array.isArray(data.nodes) ? data.nodes.map(record) : []
    const edges = Array.isArray(data.edges) ? data.edges.map(record) : []
    const labels = new Map(nodes.map((node, index) => [String(node.id ?? index), uiText('节点 {0}：{1}', { 0: index + 1, 1: previewNodeType(node.type) })]))
    return <div className="pb-2 text-sm text-vp-caption">
      <p className="mt-2 font-semibold">{uiText('模板包含 {0} 个节点、{1} 条连线', { 0: nodes.length, 1: edges.length })}</p>
      <div className={contentClass}>{nodes.map((node, index) => <div key={String(node.id ?? index)} className="mb-2 last:mb-0"><strong>{labels.get(String(node.id ?? index))}</strong><PreviewParameters value={node.params} /></div>)}</div>
      {edges.length > 0 && <div className={contentClass}><strong>{uiText('连接关系')}</strong>{edges.map((edge, index) => <p key={index} className="mt-1">{labels.get(String(edge.source)) ?? uiText('节点')} → {labels.get(String(edge.target)) ?? uiText('节点')}</p>)}</div>}
    </div>
  }
  if (component.type === 'asset') {
    const mime = typeof data.mime === 'string' ? data.mime : ''
    const base64 = typeof data.base64 === 'string' ? data.base64 : ''
    const isImage = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime) && /^[A-Za-z0-9+/]+={0,2}$/.test(base64)
    return isImage ? <img src={`data:${mime};base64,${base64}`} alt={uiText(component.name)} className="mt-3 mb-2 max-h-56 max-w-full rounded-lg border border-vp-divider object-contain" /> : <p className="py-3 text-sm text-vp-subtle">{uiText('此素材暂无可显示的预览。')}</p>
  }
  if (component.type === 'preset') {
    return <div className="pb-2 text-sm text-vp-caption"><p className="mt-2">{uiText('适用节点：{0}', { 0: previewNodeType(data.nodeType) })}</p><div className={contentClass}><PreviewParameters value={data.params} /></div><ModelCapabilityPreview projectId={projectId} modality={component.data.nodeType} initialResolution={typeof component.data.params.resolution === 'string' ? component.data.params.resolution : typeof component.data.params.size === 'string' ? component.data.params.size : undefined} /></div>
  }
  if (component.type === 'skill') {
    return <div className="pb-2 text-sm text-vp-caption"><p className="mt-2 font-semibold">{uiText('Skill 指令')}</p><p className={contentClass}>{typeof data.instructions === 'string' ? data.instructions : uiText('暂无可预览内容。')}</p></div>
  }
  if (component.type === 'agent_role') {
    return <div className="pb-2 text-sm text-vp-caption"><p className="mt-2">{uiText('角色只使用宿主允许的工具和上下文；安装后可在 Agent 会话中选择。')}</p><p className={contentClass}>{component.data.instructions}</p></div>
  }
  if (component.type === 'workflow_recipe') {
    const labels = { check_missing_prompt: '检查缺少的提示词', arrange: '预览并排列镜头', storyboard_preview: '预览分镜表' }
    return <ol className="my-3 list-decimal space-y-1 pl-5 text-sm text-vp-caption">{component.data.steps.map((step) => <li key={step.kind}>{uiText(labels[step.kind])}</li>)}</ol>
  }
  if (component.type === 'poster_layout') {
    const layout = component.data
    return <svg viewBox={`0 0 ${layout.width} ${layout.height}`} className="my-3 h-48 max-w-full" role="img" aria-label={component.name}>
      <rect width={layout.width} height={layout.height} fill={layout.background} />
      <rect x={layout.image.x} y={layout.image.y} width={layout.image.width} height={layout.image.height} fill="#cad5df" />
      <text x={layout.title.x} y={layout.title.y} fontSize={layout.title.size} fill={layout.title.color}>{layout.title.text}</text>
    </svg>
  }
  if (component.type === 'connector') return <p className={contentClass}>{component.data.kind === 'mcp-client'
    ? uiText('安装并启用后，点击开启即可连接 {0}，并默认授予当前画布的全部权限。', { 0: component.data.clientName })
    : uiText('在本机选择可信的 MCP 程序和文本工具，发送时可查看输入。')}</p>
  if (component.type === 'director_scene') return <p className={contentClass}>{component.data.objects.map(o => o.name).join(' · ')}</p>
  if (component.type === 'director_motion' || component.type === 'director_camera') {
    const cameras = component.type === 'director_motion' ? [component.data.from, component.data.to] : [component.data]
    return <p className={contentClass}>{cameras.map(c => uiText('方向 {0}°，俯仰 {1}°，距离 {2}', { 0: c.yaw, 1: c.pitch, 2: c.distance })).join(' → ')}
      {component.type === 'director_motion' && uiText(' · {0} 秒', { 0: component.data.duration })}</p>
  }
  if (component.type === 'storyboard') return <p className={contentClass}>CSV · {component.data.fields.map(f => uiText(previewParameterLabels[f] ?? f)).join(' / ')}</p>
  if (component.type === 'selection_command') return <p className={contentClass}>{uiText(component.data.orientation === 'horizontal' ? '横向排列' : '纵向排列')} · {component.data.gap} px</p>
  return <p className={contentClass}>{uiText('图片裁剪')} · {{ single: '1 × 1', four: '2 × 2', nine: '3 × 3' }[component.data.mode]}</p>
}
