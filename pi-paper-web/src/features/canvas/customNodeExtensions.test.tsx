import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { DesktopExtensionList, RegisteredExtensionNodeType } from '@/desktop/desktop-bridge'
import { compatibleExtensionNode, createCustomNodeInstance, extensionMediaModels, extensionNodeCatalog, schemaFields } from './customNodeExtensions'
import { CustomExtensionNodeFields, ExtensionNodeContext } from './nodes/CustomExtensionNodeFields'

const item: RegisteredExtensionNodeType = {
  extensionId: 'project:demo.ts', id: 'narrator', title: '播报', category: 'local', baseType: 'video',
  ports: { inputs: [{ id: 'avatar', type: 'image', required: true }], outputs: [{ id: 'video', type: 'video' }] },
  schema: { type: 'object', properties: {
    script: { type: 'string', default: '开场' }, speed: { type: 'number', default: 1.2 },
    count: { type: 'integer', minimum: 1 }, enabled: { type: 'boolean', default: false },
    quality: { enum: ['HD', 'SD'] }, style: { anyOf: [{ const: 'A' }, { const: 'B' }] },
  } },
}

describe('programmable extension nodes', () => {
  it('limits creation to trusted contributions and compatible ports', () => {
    const list: DesktopExtensionList = { diagnostics: [],
      extensions: [{ extensionId: item.extensionId, status: 'trusted', scope: 'project', digest: '1', sourcePreview: '' }],
      contributions: { nodeTypes: [item], tools: [], hooks: [], mediaProcessors: [], mediaProviders: [], exporters: [], canvasCommands: [] } }
    expect(extensionNodeCatalog(list)).toEqual([item])
    list.contributions.mediaProviders = [{ extensionId: item.extensionId, id: 'demo', title: 'Demo', kinds: ['image'] }]
    expect(extensionMediaModels(list)[0]).toMatchObject({ providerType: 'extension', providerId: 'extension:project:demo.ts', apiModelId: 'demo' })
    list.extensions[0].status = 'changed'
    expect(extensionNodeCatalog(list)).toEqual([])
    expect(extensionMediaModels(list)).toEqual([])
    expect(compatibleExtensionNode(item, 'image', 'downstream')).toBe(true)
    expect(compatibleExtensionNode(item, 'text', 'downstream')).toBe(false)
    expect(compatibleExtensionNode(item, 'compose', 'upstream')).toBe(true)
    expect(compatibleExtensionNode(item, 'audio', 'upstream')).toBe(false)
  })

  it('extracts TypeBox literals and native field defaults, keeping a self-contained snapshot', () => {
    expect(schemaFields(item.schema).map(field => field.kind)).toEqual(['string', 'number', 'integer', 'boolean', 'enum', 'enum'])
    const instance = createCustomNodeInstance(item)
    expect(instance.values).toEqual({ script: '开场', speed: 1.2, count: 1, enabled: false, quality: 'HD', style: 'A' })
    expect(instance.fallbackSnapshot).toMatchObject({ summary: item.title, outputAssetId: null, outputText: null })
    expect(Date.parse(instance.fallbackSnapshot.capturedAt)).toBeGreaterThan(0)
    const editor = <CustomExtensionNodeFields instance={instance} nodeId="node" onChange={() => {}} />
    const available = renderToStaticMarkup(<ExtensionNodeContext.Provider value={{ catalog: [item], busy: false, onExecuteCustomNode: async () => {} }}>{editor}</ExtensionNodeContext.Provider>)
    expect(available).toContain('执行节点')
    expect(available).toContain('avatar')
    expect(available).toContain('checkbox')
    instance.fallbackSnapshot.summary = '已保存的播报'
    const offline = renderToStaticMarkup(editor)
    expect(offline).toContain('只读快照')
    expect(offline).toContain('已保存的播报')
    expect(offline).toContain('disabled')
    expect(offline).not.toContain('执行节点')
  })
})
