import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { DesktopExtensionList, MarketplacePackage } from '@/desktop/desktop-bridge'
import { canvasActions, CanvasActionItems } from './CanvasActions'
import { projectNodeCatalog } from './nodeDefinitionCatalog'
import { nodeMenuItems } from './nodeMenu'

const packages: MarketplacePackage[] = [{
  id: 'bundle', name: 'Product', description: '', version: '1', author: 'Local', source: 'builtin',
  installed: true, enabled: true, installedVersion: '1', updateAvailable: false, rollbackVersion: null,
  components: [
    { id: 'template', type: 'template', name: 'Template', description: '', installed: true, enabled: true, updateConflict: null, data: { nodes: [], edges: [] } },
    { id: 'image-preset', type: 'preset', name: 'Image preset', description: '', installed: true, enabled: true, updateConflict: null, data: { nodeType: 'image', params: { prompt: 'photo' } } },
    { id: 'video-preset', type: 'preset', name: 'Video preset', description: '', installed: true, enabled: true, updateConflict: null, data: { nodeType: 'video', params: { prompt: 'clip' } } },
    { id: 'disabled', type: 'preset', name: 'Disabled preset', description: '', installed: true, enabled: false, updateConflict: null, data: { nodeType: 'image', params: {} } },
    { id: 'asset', type: 'asset', name: 'Asset', description: '', installed: true, enabled: true, updateConflict: null, data: { kind: 'image', mime: 'image/png', base64: 'private-data' } },
    { id: 'skill', type: 'skill', name: 'Private skill name', description: '', installed: true, enabled: true, updateConflict: null, data: { category: 'general', instructions: 'private-instructions' } },
    { id: 'node', type: 'node_definition', name: 'Product node', description: '', installed: true, enabled: true, updateConflict: null, data: { schemaVersion: 1, baseType: 'image', promptTemplate: '{{product}}', fields: [{ id: 'product', label: 'Product', kind: 'text', default: '' }] } },
    { id: 'product-stage', type: 'director_scene', name: '商品棚拍场景', description: '', installed: true, enabled: true, updateConflict: null, data: { objects: [], camera: { yaw: 35, pitch: 25, distance: 8 } } },
    { id: 'client', type: 'connector', name: 'Client template', description: '', installed: true, enabled: true, updateConflict: null, data: { kind: 'mcp-client', clientName: 'Test', permissions: [] } },
    { id: 'role', type: 'agent_role', name: 'Private role', description: '', installed: true, enabled: true, updateConflict: null, data: { profile: 'canvas-general', tools: [], skills: [], contexts: [], instructions: '' } },
    { id: 'workflow', type: 'workflow_recipe', name: 'Workflow', description: '', installed: true, enabled: true, updateConflict: null, data: { steps: [{ kind: 'storyboard_preview', componentId: 'shots' }] } },
  ],
}]

const contributions: DesktopExtensionList['contributions'] = {
  canvasCommands: [{ extensionId: 'p', id: 'sync', title: 'Sync', scope: 'canvas' }],
  exporters: [{ extensionId: 'p', id: 'export', title: 'Export', formats: ['png'], scope: 'selection' }],
  nodeTypes: [{ extensionId: 'p', id: 'digital-human', title: '数字人', category: 'video',
    schema: {}, ports: { inputs: [], outputs: [] }, baseType: 'video' }],
  tools: [], hooks: [], mediaProcessors: [], mediaProviders: [],
}

describe('native canvas menus', () => {
  it('routes nodes from all sources through one list with distinct factories', () => {
    const projects = projectNodeCatalog(packages)
    const menu = nodeMenuItems(undefined, contributions.nodeTypes, projects)
    expect(menu.map(item => item.label)).toEqual(['文本', '图片', '视频', '音频', '合成', '导演台', '数字人', 'Product node'])
    expect(menu[6].extension).toBe(contributions.nodeTypes[0])
    expect(menu[7].project).toBe(projects[0])
    expect(new Set(menu.map(item => item.key)).size).toBe(menu.length)
  })
  it('only inserts enabled templates, assets and canvas commands alongside the node list', () => {
    const actions = canvasActions(packages, contributions)
    expect(actions.map(item => item.label)).toEqual(['Template', 'Asset', 'Sync'])
    const html = renderToStaticMarkup(<CanvasActionItems actions={actions} busy onChoose={() => {}} />)
    expect(html).toContain('disabled')
    expect(html).not.toMatch(/private-|<aside|插件组件/)
  })
  it('filters presets by selection and keeps selection commands on nodes', () => {
    const labels = (types: string[]) => canvasActions(packages, contributions, types).map(item => item.label)
    expect(labels(['image'])).toEqual(['Image preset', 'Workflow', 'Export'])
    expect(labels(['video'])).toEqual(['Video preset', 'Workflow', 'Export'])
    expect(labels(['text'])).toEqual(['Workflow', 'Export'])
  })
})
