import type {
  DesktopMcpClientGrantInput,
  DesktopMcpClientGrantResult,
  DesktopMcpClientName,
  DesktopMcpPermission,
  DesktopMcpProviderGrantInput,
} from '@/desktop/desktop-bridge'

export const MCP_ALL_PERMISSIONS: DesktopMcpPermission[] = [
  'canvas.read', 'canvas.write', 'generation.propose', 'task.read', 'media.read', 'provider.read', 'provider.configure',
]
export const MCP_ALL_MEDIA_TYPES = ['image', 'video', 'audio', 'text'] as const
const CREDENTIAL_FIELD = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u

type ProviderScope = { providerId: string; credentialFields: Array<{ name: string }> }

/** Marketplace enable grants every current permission. Keys stay on the desktop input path. */
export function fullMcpProviderGrants(providers: ProviderScope[]): DesktopMcpProviderGrantInput[] {
  const seen = new Set<string>()
  const grants: DesktopMcpProviderGrantInput[] = []
  for (const provider of providers) {
    if (seen.has(provider.providerId)) continue
    seen.add(provider.providerId)
    const credentialFields: string[] = []
    for (const field of provider.credentialFields) {
      if (CREDENTIAL_FIELD.test(field.name) && !credentialFields.includes(field.name)) credentialFields.push(field.name)
    }
    grants.push({
      providerId: provider.providerId,
      credentialFields,
      credentialInputModes: credentialFields.length ? ['desktop_input'] : [],
      authorizedEnv: [],
    })
  }
  return grants
}

export function mcpGrantHasFullAccess(
  grant: { permissions: readonly string[]; mediaTypes: readonly string[]; providerGrants: ReadonlyArray<{ providerId: string; credentialFields: readonly string[] }> },
  providers: ProviderScope[],
): boolean {
  if (!MCP_ALL_PERMISSIONS.every((permission) => grant.permissions.includes(permission))) return false
  if (!MCP_ALL_MEDIA_TYPES.every((mediaType) => grant.mediaTypes.includes(mediaType))) return false
  return fullMcpProviderGrants(providers).every((entry) => {
    const actual = grant.providerGrants.find((item) => item.providerId === entry.providerId)
    return Boolean(actual && entry.credentialFields.every((field) => actual.credentialFields.includes(field)))
  })
}

const clientConfigKeys: Record<DesktopMcpClientName, keyof DesktopMcpClientGrantResult['config']> = {
  codex: 'codex',
  'claude-code': 'claudeCode',
  cursor: 'cursor',
  workbuddy: 'workbuddy',
  trae: 'trae',
  other: 'other',
}

export function getMcpClientConfigText(
  config: DesktopMcpClientGrantResult['config'],
  clientName: DesktopMcpClientName,
): string | null {
  const value = config[clientConfigKeys[clientName]]
  return typeof value === 'string' ? value : null
}

export function setMcpGrantPermission(
  current: DesktopMcpPermission[], permission: DesktopMcpPermission, enabled: boolean,
): DesktopMcpPermission[] {
  if (!enabled && permission === 'provider.read' && current.includes('provider.configure')) return current
  if (!enabled && permission === 'task.read' && current.includes('media.read')) return current
  const next = enabled ? [...new Set([...current, permission])] : current.filter((value) => value !== permission)
  if (next.includes('provider.configure') && !next.includes('provider.read')) next.push('provider.read')
  if (next.includes('media.read') && !next.includes('task.read')) next.push('task.read')
  return next
}

export function providerGrantForPermissions(
  grant: DesktopMcpProviderGrantInput, canConfigure: boolean,
): DesktopMcpProviderGrantInput {
  return canConfigure ? grant : { providerId: grant.providerId, credentialFields: [], credentialInputModes: [], authorizedEnv: [] }
}

export type McpGrantReadiness = {
  activeCanvas: boolean
  busy: boolean
  providerScopeNeeded: boolean
  selectedProviderCount: number
  mediaRead: boolean
  selectedMediaCount: number
  invalidProviderInput: boolean
}

export function canCreateMcpGrant(input: McpGrantReadiness): boolean {
  return input.activeCanvas
    && !input.busy
    && (!input.providerScopeNeeded || input.selectedProviderCount > 0)
    && (!input.mediaRead || input.selectedMediaCount > 0)
    && !input.invalidProviderInput
}

export function createMcpClientGrantInput(
  input: Omit<DesktopMcpClientGrantInput, 'accepted'>,
): DesktopMcpClientGrantInput {
  return { ...input, accepted: true }
}
