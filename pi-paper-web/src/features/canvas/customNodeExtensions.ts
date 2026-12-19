import type { DesktopCustomNodeInstance, DesktopExtensionList, RegisteredExtensionNodeType } from '@/desktop/desktop-bridge'
import type { DesktopModelInfo } from '@/desktop/providerModels'
import { isEdgeTypeCompatible } from './canvasEdges'

export function extensionNodeCatalog(list?: DesktopExtensionList) {
  return (list?.contributions.nodeTypes ?? []).filter(item =>
    list?.extensions.some(entry => entry.extensionId === item.extensionId && entry.status === 'trusted'))
}

export function extensionMediaModels(list?: DesktopExtensionList): DesktopModelInfo[] {
  return (list?.contributions.mediaProviders ?? []).flatMap(provider => {
    if (!list?.extensions.some(entry => entry.extensionId === provider.extensionId && entry.status === 'trusted')) return []
    const providerId = 'extension:' + provider.extensionId
    return provider.kinds.map(kind => {
      const name = providerId + '/' + encodeURIComponent(provider.id) + '/' + kind
      return { id: name, name, modelType: kind, displayName: provider.title, provider: providerId, providerId,
        brandId: providerId, apiModelId: provider.id, providerType: 'extension' as const,
        operation: kind === 'audio' ? 'speech' : undefined, inputModes: ['text'], enabled: true,
        constraints: { maximumOutputs: 1 }, basePrice: 0 }
    })
  })
}

export function compatibleExtensionNode(item: RegisteredExtensionNodeType, existing?: string, direction?: 'upstream' | 'downstream') {
  if (!existing || !direction) return true
  if (direction === 'upstream') return isEdgeTypeCompatible(item.baseType, existing)
    && (!item.ports.outputs.length || item.ports.outputs.some(port => port.type === item.baseType))
  return isEdgeTypeCompatible(existing, item.baseType)
    && (!item.ports.inputs.length || item.ports.inputs.some(port => port.type === existing))
}

export function schemaFields(schema: Record<string, unknown>) {
  const properties = schema.properties
  if (!properties || typeof properties !== 'object') return []
  return Object.entries(properties).flatMap(([id, field]) => {
    if (!field || typeof field !== 'object') return []
    const options: unknown[] = Array.isArray(field.enum) ? field.enum
      : Array.isArray(field.anyOf) ? field.anyOf.map((choice: { const?: unknown }) => choice?.const) : []
    const choices = options.filter((option): option is string | number | boolean => ['string', 'number', 'boolean'].includes(typeof option))
    const kind = choices.length ? 'enum' : String(field.type)
    if (!['enum', 'string', 'number', 'integer', 'boolean'].includes(kind)) return []
    return [{ id, kind, label: typeof field.title === 'string' ? field.title : id, choices,
      min: typeof field.minimum === 'number' ? field.minimum : undefined,
      max: typeof field.maximum === 'number' ? field.maximum : undefined,
      initial: field.default ?? choices[0] ?? (kind === 'boolean' ? false : kind === 'string' ? '' : field.minimum ?? 0) }]
  })
}

export function schemaDefaults(schema: Record<string, unknown>) {
  return Object.fromEntries(schemaFields(schema).map(field => [field.id, field.initial]))
}

export function createCustomNodeInstance(item: RegisteredExtensionNodeType): DesktopCustomNodeInstance {
  const { extensionId, id, title, baseType, schema, ports } = item
  return { schemaVersion: 1, extensionId, nodeTypeId: id, title, baseType, schema, ports, values: schemaDefaults(schema),
    fallbackSnapshot: { capturedAt: new Date().toISOString(), summary: title, outputAssetId: null, outputText: null } }
}
