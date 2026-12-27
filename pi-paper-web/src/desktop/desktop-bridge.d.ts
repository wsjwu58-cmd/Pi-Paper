import type { Edge, Node } from '@xyflow/react'
import type { NodePayload } from '@/lib/types'
import type { AgentChatMsg } from '@/features/canvas/agentTypes'
import type { AgentEventEnvelope } from '@/features/canvas/agentEventEnvelope'

export interface DesktopProject {
  projectId: string
  canvasId: string
  name: string
  updatedAt?: string | null
  thumbnailUrl?: string | null
}

export type MarketplaceNodeField =
  | { id: string; label: string; kind: 'text'; default: string }
  | { id: string; label: string; kind: 'number'; default: number; min: number; max: number }
  | { id: string; label: string; kind: 'enum'; default: string; options: string[] }
export interface MarketplaceNodeDefinition {
  schemaVersion: 1
  baseType: 'text' | 'image' | 'video' | 'audio'
  promptTemplate: string
  fields: MarketplaceNodeField[]
}
export interface DesktopNodeDefinitionInstance {
  ref: { packageId: string; componentId: string; version: string; digest: string }
  snapshot: { name: string; data: MarketplaceNodeDefinition }
  values: Record<string, string | number>
}

export interface MarketplaceTemplateData {
  nodes: Array<{ id: string; type: 'text' | 'image' | 'video' | 'audio' | 'compose' | 'director'; x: number; y: number; params: Record<string, unknown> }>
  edges: Array<{ source: string; target: string; sourcePort?: string; targetPort?: string }>
}

import type * as Creative from '@/features/canvas/creativePluginTypes'
import type { DirectorCamera } from '@/features/canvas/director/types'
export type MarketplaceConnectorData =
  | { kind: 'mcp-client'; clientName: string; permissions: DesktopMcpPermission[] }
  | { kind: 'local-mcp'; capability: 'text-transform' }

export type MarketplaceComponent = {
  id: string
  name: string
  description: string
  installed: boolean
  enabled: boolean
  systemRequired?: boolean
  updateConflict: 'removed' | 'type_changed' | null
} & (
  | { type: 'director_scene'; data: Creative.CreativeScene }
  | { type: 'director_camera'; data: DirectorCamera }
  | { type: 'director_motion'; data: Creative.CreativeMotion }
  | { type: 'poster_layout'; data: Creative.PosterLayout }
  | { type: 'selection_command'; data: Creative.CreativeSelectionCommand }
  | { type: 'storyboard'; data: Creative.CreativeStoryboard }
  | { type: 'media_tool'; data: Creative.CreativeMediaTool }
  | { type: 'connector'; data: MarketplaceConnectorData }
  | { type: 'template'; data: MarketplaceTemplateData }
  | { type: 'node_definition'; data: MarketplaceNodeDefinition }
  | { type: 'agent_role'; data: { profile: DesktopAgentProfile; tools: string[]; skills: string[]; contexts: Array<'canvas' | 'selection' | 'memory' | 'history'>; instructions: string } }
  | { type: 'workflow_recipe'; data: { steps: Array<{ kind: 'check_missing_prompt' | 'arrange' | 'storyboard_preview'; componentId: string }> } }
  | { type: 'asset'; data: { kind: 'image'; mime: 'image/png'; base64: string } }
  | { type: 'preset'; data: { nodeType: 'text' | 'image' | 'video' | 'audio'; params: Record<string, unknown> }; preferences?: Record<'original' | 'personal' | 'project', Record<string, unknown>> }
  | { type: 'skill'; data: { category: 'general' | 'image' | 'video' | 'text' | 'canvas'; instructions: string } }
)

export interface MarketplacePackage {
  id: string
  name: string
  description: string
  version: string
  author: string
  source: 'builtin' | 'local' | 'online' | 'project'
  officialSkillCatalog?: boolean
  projectSkillCatalog?: boolean
  origin?: { source: 'online'; commit: string; sha256: string; path: string } | null
  installed: boolean
  enabled: boolean
  installedVersion: string | null
  installedDigest?: string | null
  digest?: string
  updateAvailable: boolean
  rollbackVersion: string | null
  components: MarketplaceComponent[]
}

export interface DesktopModelCapabilityQuery {
  modality: 'text' | 'image' | 'video' | 'audio'
  referenceInputs?: Array<'text' | 'image' | 'video' | 'audio'>
  resolution?: string
  aspect?: string
}
export interface DesktopModelCapabilityResult {
  query: DesktopModelCapabilityQuery
  bindings: Array<{ id: string; displayName: string; providerId: string; providerName: string; providerType: 'local' | 'cloud' | 'extension'; source?: 'extension';
    modality: DesktopModelCapabilityQuery['modality']; inputModes: string[]; supportedResolutions: string[];
    available: boolean; reason: string | null; reasonMessage: string | null }>
}

export interface DesktopCreativeCommandResult {
  canvasVersion: number
  capabilityId?: 'storyboard.preview' | 'selection.arrange'
  previewDigest?: string
  packageDigest?: string
  operationKey?: string
  fields?: Creative.StoryboardField[]
  rows?: Array<{ id: string; values: Record<Creative.StoryboardField, string> }>
  missing?: Array<{ id: string; fields: Creative.StoryboardField[] }>
  orientation?: 'horizontal' | 'vertical'
  moves?: Array<{ id: string; from: { x: number; y: number }; to: { x: number; y: number } }>
  commands?: Array<Record<string, unknown>>
  replayed?: boolean
}

export type DesktopWorkflowStep =
  | { kind: 'check_missing_prompt'; componentId: string; result: { missing: Array<{ id: string; title: string }> } }
  | { kind: 'arrange' | 'storyboard_preview'; componentId: string; result: DesktopCreativeCommandResult }
export interface DesktopWorkflowResult {
  status: 'preview' | 'applied' | 'completed'
  canvasVersion: number
  previewDigest?: string
  operationKey?: string
  replayed?: boolean
  steps?: DesktopWorkflowStep[]
}

export interface MarketplaceOnlineCatalog {
  repository: string
  branch: string
  commit: string
  entries: Array<{
    id: string
    version: string
    name: string
    description: string
    author: string
    kind: string
    components: string[]
    size: number
    sha256: string
    target: { product: string; minVersion: string; maxVersion: string }
    compatible: boolean
    unsupportedKind: boolean
    unsupportedComponents: string[]
  }>
}

export interface DesktopProviderCredentialField {
  name: string
  label: string
  required: boolean
  secret: boolean
}

export type ComfyValue = number | string | boolean
export interface ComfyField {
  id: string
  label: string
  key: string
  value: ComfyValue
  kind: 'integer' | 'number' | 'boolean' | 'select' | 'text'
  min?: number
  max?: number
  step?: number
  choices?: (string | number)[]
}
export interface ComfyMapping {
  promptField: string
  fields: ComfyField[]
  inputs: { id: string; label: string; kind: 'image' | 'video' | 'audio'; index: number }[]
}
export type ComfyInspection = {
  outputId: string
  outputs: { id: string; label: string; modality: 'image' | 'video' | 'audio' }[]
} & ({ error: string } | (ComfyMapping & { nodeTypes: string[] }))

export interface DesktopProvider {
  id: string
  name: string
  /** Monotonic public configuration revision used by compare-and-swap saves. */
  revision?: number
  providerType?: 'local' | 'cloud'
  baseUrl: string
  modalities?: string[]
  configurable?: boolean
  unavailableReason?: string | null
  credentialFields: DesktopProviderCredentialField[]
  configured: boolean
  enabledModelIds: string[]
  defaultModelIds: Record<string, string>
  modelDefaults?: Record<string, Record<string, unknown>>
  timeoutSeconds: number
  /** Public probe capability; contains no credentials. */
  connectionTest?: { kind: string }
  checkpoint?: string
  workflows?: { id: string; name: string; modality: 'image' | 'video' | 'audio'; inputs: number; fields: number }[]
}

/** Public model metadata only; credential values are never returned here. */
export interface DesktopProviderModel {
  /** Stable registry binding ID, independent of display name and API model ID. */
  id: string
  name: string
  displayName: string
  providerId: string
  providerType?: 'local' | 'cloud'
  modelType: 'text' | 'image' | 'video' | 'audio' | string
  apiModelId: string
  /** Brand identity is presentation metadata, separate from the routing provider ID. */
  brandId?: string
  brandName?: string
  operation?: string
  implemented: boolean
  enabled: boolean
  inputModes: string[]
  toolCalling?: boolean
  streaming?: boolean
  cancellation?: boolean
  constraints?: Record<string, unknown>
  defaults?: Record<string, unknown>
  unavailableReason?: string | null
}

export interface DesktopProviderConfiguration {
  providers: DesktopProvider[]
  models: DesktopProviderModel[]
}

export type AgentThinkingLevel = 'low' | 'medium' | 'high' | 'xhigh'
export interface DesktopAgentModel extends DesktopProviderModel {
  contextWindow?: number
  contextMetadataStatus?: 'verified' | 'application-budget'
  maxTokens?: number
  maxTokensMetadataStatus?: 'verified' | 'application-cap'
  thinkingLevels?: AgentThinkingLevel[]
}

export interface DesktopAgentModelCatalog {
  /** Only configured, enabled, implemented text models with tool calling. */
  models: DesktopAgentModel[]
  providerNames: Record<string, string>
  defaultModelId: string | null
}

export interface DesktopProviderConfigurationInput {
  providerId: string
  /** Required by desktop provider settings to reject stale edits. */
  expectedRevision: number
  /** Links a desktop-input submission back to its durable MCP operation. */
  operationId?: string
  /** Exact pending MCP proposal authorized to receive this desktop-input save. */
  mcpProposalId?: string
  baseUrl: string
  credentials?: Record<string, string>
  enabledModelIds: string[]
  defaultModelIds?: Record<string, string>
  modelDefaults?: Record<string, Record<string, unknown>>
  timeoutSeconds: number
}

export interface DesktopProviderTestResult {
  status: string
  success: boolean
  message: string
}

export interface DesktopCanvas {
  projectId: string
  canvasId: string
  version: number
  nodes: Node[]
  edges: Edge[]
  groups: DesktopCanvasGroup[]
  stacks: DesktopCanvasStack[]
}

export type DesktopDramaAssetType =
  | 'series_bible'
  | 'episode'
  | 'scene'
  | 'character_profile'
  | 'character_look'
  | 'shot_spec'
  | 'continuity_constraint'
  | 'audio_cue'
  | 'subtitle_cue'

export interface DesktopDramaAsset {
  id: string
  assetId: string
  canvasId: string
  assetType: DesktopDramaAssetType
  assetVersion: number
  canvasVersion: number
  currentCanvasVersion: number
  data: Record<string, unknown>
  replayed: boolean
  createdAt: string
  updatedAt: string
}

export interface DesktopDramaSeries {
  id: string
  canvasId: string
  activeCanonRevision: number
  format: {
    id: string
    aspectRatio: '9:16'
    targetDurationSeconds: number
    minShotCount: number
    maxShotCount: number
    minShotDurationSeconds: number
    maxShotDurationSeconds: number
    keyframeFirst: true
  }
}

export interface DesktopDramaCharacter {
  id: string
  seriesId: string
  name: string
  identityAnchors: string[]
  activeLookRevision: number
  voiceId: string
}

export interface DesktopDramaReferencePack {
  id: string
  characterId: string
  lookRevision: number
  status: 'draft' | 'approved' | 'retired'
  frontAssetId: string
  sideAssetId: string
  backAssetId: string
  expressionAssetIds: string[]
}

export interface DesktopDramaShotCharacterBinding {
  characterId: string
  lookRevision: number
}

export interface DesktopDramaShot {
  id: string
  seriesId: string
  episodeNo: number
  shotNo: number
  durationSeconds: number
  characterBindings: DesktopDramaShotCharacterBinding[]
  promptRevision: number
}

export interface DesktopDramaKeyframeNodeDraft {
  nodeType: 'image'
  creativeType: 'keyframe'
  shotId: string
  referenceAssetIds: string[]
  referencePackIds: string[]
}

export interface DesktopDramaVideoNodeDraft {
  nodeType: 'video'
  creativeType: 'clip'
  shotId: string
  keyframeRenderId: string
  referencePackIds: string[]
}

export interface DesktopDramaSeriesInput extends DesktopCanvasScope {
  idempotencyKey: string
  series: {
    id?: string
    activeCanonRevision?: number
    format?: DesktopDramaSeries['format']
  }
}

export interface DesktopDramaCharacterInput extends DesktopCanvasScope {
  idempotencyKey: string
  character: Omit<DesktopDramaCharacter, 'id'> & { id?: string }
}

export interface DesktopDramaReferencePackInput extends DesktopCanvasScope {
  idempotencyKey: string
  pack: Omit<DesktopDramaReferencePack, 'id'> & { id?: string }
}

export interface DesktopDramaShotInput extends DesktopCanvasScope {
  idempotencyKey: string
  shot: Omit<DesktopDramaShot, 'id'> & { id?: string }
}

export interface DesktopDramaKeyframeInput extends DesktopCanvasScope {
  idempotencyKey: string
  render: {
    id?: string
    shotId: string
    status: 'draft' | 'accepted' | 'rejected' | 'stale'
    referencePackIds: string[]
  }
}

export interface DesktopDramaLineageInput extends DesktopCanvasScope {
  idempotencyKey: string
  lineage: {
    id?: string
    shotId: string
    keyframeRenderId: string
    status: 'draft' | 'ready_for_video' | 'submitted' | 'stale'
  }
}

export interface DesktopDramaRenderJob {
  id: string
  shotId: string
  keyframeRenderId: string
  canvasNodeId?: string
  durationSeconds: number
  modelType: 'video'
  providerType: 'local' | 'cloud'
  providerId: string
  modelId: string
  modelParams: Record<string, unknown>
  estimatedCost: number
  inputHash: string
  status: 'draft' | 'running' | 'completed' | 'failed'
  taskId?: string
  errorCode?: string
  attempt: number
}

export interface DesktopDramaRenderCandidate {
  seriesId: string
  episodeNo: number
  shotId: string
  shotNo: number
  durationSeconds: number
  keyframeRenderId: string
  canvasNodeId: string
  prompt: string
  providerType: 'local' | 'cloud'
  providerId: string
  modelId: string
  modelParams: Record<string, unknown>
  available: boolean
  unavailableReasonCode?: string | null
  unavailableReason?: string | null
}

export interface DesktopDramaRenderConfirmationJob {
  id: string
  shotId: string
  canvasNodeId: string
  keyframeRenderId: string
  durationSeconds: number
  providerType: 'local' | 'cloud'
  providerId: string
  modelId: string
  prompt: string
}

export interface DesktopDramaRenderConfirmation {
  actionId: string
  token: string
  expiresAt: string
  operation: 'submit' | 'rerun'
  batchId: string
  canvasVersion: number
  contentHash: string
  jobs: DesktopDramaRenderConfirmationJob[]
}

export interface DesktopDramaRenderBatchCreateInput extends DesktopCanvasScope {
  idempotencyKey: string
  seriesId: string
  episodeNo: number
  canvasVersion: number
  jobs: Array<Pick<DesktopDramaRenderCandidate,
    'shotId' | 'keyframeRenderId' | 'canvasNodeId' | 'durationSeconds' | 'providerType' | 'providerId' | 'modelId' | 'modelParams'
  > & { modelType: 'video' }>
}

export interface DesktopDramaRenderBatchConfirmationInput extends DesktopCanvasScope {
  batchId: string
  operation?: 'submit' | 'rerun'
  jobId?: string
}

export interface DesktopDramaRenderBatchActionInput extends DesktopCanvasScope {
  batchId: string
  actionId: string
  token: string
  canvasVersion: number
}

export interface DesktopDramaRenderBatch {
  id: string
  canvasId: string
  seriesId: string
  episodeNo: number
  estimatedCost: number
  status: 'draft' | 'awaiting_approval' | 'running' | 'partial' | 'completed' | 'failed'
  sessionId?: string
  canvasVersion?: number
  approvalActionId?: string
  jobs: DesktopDramaRenderJob[]
  createdAt: string
  updatedAt: string
}

export interface DesktopRenderReview {
  id: string
  canvas_id: string
  user_id: string
  target_node_id: string
  target_kind: string
  scores: Record<string, unknown>
  failures: Array<{ ruleId: string; severity: 'error' | 'warning'; evidence: string }>
  recommended_action: string
  evidence: Record<string, unknown>
  retry_count: number
  status: 'pass' | 'fail'
  source_task_id?: string
  created_at: string
}

export interface DesktopUpsertDramaAssetInput extends DesktopCanvasScope {
  canvasVersion: number
  idempotencyKey: string
  assetType: DesktopDramaAssetType
  assetId?: string | number
  data: Record<string, unknown>
}

export interface DesktopAgentUsage {
  sessionId: string
  tokenTotal: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  summaryTokens: number
  toolResultTokens: number
  modelCallCount: number
  summaryCallCount: number
  toolCallCount: number
  modelUsage: Record<string, number>
  modelCalls: Record<string, number>
}

export type DesktopMemoryScope = 'session' | 'canvas' | 'project' | 'global' | 'daily'

export interface DesktopAgentMemory {
  id: string
  content: string
  memoryType: string
  scope: DesktopMemoryScope
  sessionId?: string
  canvasId?: string
  confidence: number
  source: string
  version: number
  createdAt: string
  expiresAt?: string
}

export interface DesktopAgentMemoryCandidate {
  id: string
  content: string
  memoryType: string
  scope: DesktopMemoryScope
  sessionId?: string
  canvasId?: string
  confidence: number
  createdAt: string
}

export interface DesktopAgentSessionFragment {
  id: string
  title: string
  canvasId: string | null
  agentModelId?: string
  createdAt: string
}

export interface DesktopCanvasExportDocument {
  schema_version: string
  schemaVersion: string
  canvas: {
    id: string
    name: string
    description: string | null
    schemaVersion: string
    version: number
    createdAt: string
    updatedAt: string | null
  }
  nodes: NodePayload[]
  edges: Array<Omit<DesktopEdgePayload, 'dependencyType'> & { dependencyType: string }>
  groups: DesktopCanvasGroup[]
  stacks: DesktopCanvasStack[]
}

export interface DesktopCanvasImportResult {
  project: DesktopProject
  warnings: string[]
}

export interface DesktopCanvasGroup {
  id: string
  name: string
  color: string
  layout: string
  nodeIds: string[]
}

export interface DesktopCanvasStack {
  id: string
  collapsed: boolean
  nodeIds: string[]
}

export interface DesktopCanvasScope {
  projectId: string
  canvasId: string
}

export interface DesktopAddGroupInput extends DesktopCanvasScope {
  nodeIds: Array<string | number>
  color?: string | null
}

export interface DesktopUpdateGroupInput extends DesktopCanvasScope {
  groupId: string | number
  name?: string | null
  color?: string | null
  layout?: string | null
  nodeIds?: Array<string | number> | null
}

export interface DesktopDeleteGroupInput extends DesktopCanvasScope {
  groupId: string | number
}

export interface DesktopAddStackInput extends DesktopCanvasScope {
  nodeIds: Array<string | number>
}

export interface DesktopUpdateStackInput extends DesktopCanvasScope {
  stackId: string | number
  collapsed?: boolean | null
}

export interface DesktopExtractFromStackInput extends DesktopCanvasScope {
  stackId: string | number
  nodeId: string | number
}

export interface DesktopDeleteStackInput extends DesktopCanvasScope {
  stackId: string | number
}

export interface DesktopEdgePayload {
  id: string
  sourceNodeId: string
  sourcePort: string
  targetNodeId: string
  targetPort: string
  valid: boolean
  dependencyType: 'reference' | 'input' | 'control'
}

export interface DesktopConnectEdgeResult {
  edge: DesktopEdgePayload
  version: number
  replayed: boolean
}

export interface DesktopCreateNodeInput {
  projectId: string
  canvasId: string
  expectedVersion: number
  idempotencyKey: string
  type: 'text' | 'image' | 'video' | 'audio' | 'compose' | 'director'
  x: number
  y: number
  width?: number
  height?: number
  params?: Record<string, unknown>
  prompt?: string
  modelRef?: string | null
  creativeType?: string | null
  copySourceNodeId?: string
}

export interface DesktopCreateNodeResult {
  node: Node
  version: number
  replayed: boolean
}

export interface DesktopUpdateNodeInput {
  projectId: string
  canvasId: string
  expectedVersion: number
  idempotencyKey: string
  nodeId: string
  prompt?: string
  params?: Record<string, unknown>
}

export interface DesktopUpdateNodeResult {
  node: Node
  staleNodes: Array<{
    id: string
    stale: boolean
    execStatus?: string
    nested?: { stale: boolean; execStatus?: string }
  }>
  version: number
  replayed: boolean
}

export interface DesktopDeleteNodeResult {
  deletedNodeId: string
  connectedEdges: string[]
  downstreamNodes: Array<{ id: string; type: string; name: string }>
  canvas: DesktopCanvas
  version: number
}

export interface DesktopAsset {
  assetId: string
  assetType: 'image' | 'video' | 'audio' | 'text'
  name: string
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
    | 'video/mp4' | 'video/quicktime' | 'video/webm'
    | 'audio/wav' | 'audio/mpeg' | 'audio/ogg' | 'audio/mp4'
    | 'text/plain' | 'text/markdown'
  sizeBytes: number
  createdAt: string
  updatedAt?: string
  referenceCount: number
}

export type DesktopNodeOutputSource =
  | { kind: 'task'; taskId: string; outputIndex?: number }
  | { kind: 'asset'; assetId: string }
  | { kind: 'text'; content: string }

export interface DesktopNodeOutputExportInput {
  projectId: string
  canvasId: string
  nodeId: string
  nodeType: 'text' | 'image' | 'video' | 'audio' | 'compose' | 'director'
  source: DesktopNodeOutputSource
  suggestedName: string
}

export type DesktopNodeOutputExportResult = { status: 'saved' } | { status: 'cancelled' }

export interface DesktopAssetImportResult {
  assets: DesktopAsset[]
  errors: Array<{ name: string; message: string }>
}

export interface DesktopAssetDeleteImpact {
  deletedAssetId: string
  references: Array<{ canvasId: string; nodeId: string; type: 'canvas' }>
}

export type DesktopTaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
export type DesktopTaskModality = 'text' | 'image' | 'audio' | 'video' | 'compose'

export interface DesktopTaskSearchQuery {
  page?: number
  pageSize?: number
  keyword?: string
  model?: string
  modality?: '' | DesktopTaskModality
  status?: '' | DesktopTaskStatus
  fromTime?: number
  toTime?: number
}

export interface DesktopTaskSearchResult {
  items: DesktopTask[]
  total: number
  page: number
  pageSize: number
}

export interface DesktopTask {
  taskId: string
  nodeId: string | null
  modality: DesktopTaskModality
  providerType: 'local' | 'cloud'
  providerId?: string
  modelId?: string
  status: DesktopTaskStatus
  attemptCount: number
  errorCode: string | null
  errorMessage: string | null
  createdAt: string
  updatedAt: string
  startedAt: string | null
  completedAt: string | null
  outputPath?: string | null
  outputSizeBytes?: number | null
  outputMeta?: DesktopAudioOutputMeta
  outputs?: DesktopTaskOutput[]
}

export interface DesktopTaskOutput {
  index: number
  url?: string
  outputMeta: Record<string, unknown> | null
}

export interface DesktopAudioOutputMeta {
  index: 0
  outputType: 'audio'
  voiceId: string
  language: string
  rate: number
  toneApplied: boolean
  textHash: string
  durationMs: number
  sampleRate: number
  provider: 'local-sapi-tts'
}

export interface DesktopTaskInputSnapshot {
  task: Pick<DesktopTask, 'taskId' | 'nodeId' | 'modality' | 'providerType' | 'status' | 'createdAt' | 'updatedAt' | 'startedAt' | 'completedAt'> & {
    canvasId?: string
    canvasVersion?: number
    providerId?: string
    modelId?: string
  }
  parameters: Record<string, unknown>
}

export interface DesktopAgentSession {
  sessionId: string
  /** Stable session model binding; never contains provider credentials. */
  agentModelId?: string
  mode: 'standard' | 'creator'
  modeVersion: number
  title: string
  createdAt: number
  modifiedAt: number
  status?: 'active' | 'archived'
  canvasId?: string | null
  copiedFrom?: string | null
}

export type DesktopAgentProfile = 'canvas-general' | 'vertical-short-drama' | 'asset-assistant' | 'audit-readonly'
export type DesktopAgentRoleBinding = { packageId: string; componentId: string; digest: string }
export type DesktopAgentRoleOption = { binding: DesktopAgentRoleBinding; name: string; description: string; version: string }

export interface DesktopAgentPlanStep {
  id: string
  tool: string
  dependsOn: string[]
  status: 'pending' | 'running' | 'completed' | 'failed' | 'stale'
  inputHash: string
  input?: Record<string, unknown>
  batchSize?: number
  effect?: 'read' | 'write_canvas' | 'create_task'
  concurrencyKey?: string
  idempotencyKey?: string
  taskId?: string
  leaseUntil?: string
  attemptCount?: number
  outputRef?: string
  lastError?: string
}

export interface DesktopAgentPlan {
  id: string
  sessionId: string
  version: number
  canvasVersion: number
  steps: DesktopAgentPlanStep[]
}

export interface DesktopCompiledAgentPlan {
  plan: DesktopAgentPlan
  readySet: string[]
  executionPartitions: Array<{ effect: 'read' | 'write_canvas' | 'create_task'; concurrencyKey: string; stepIds: string[]; maxParallelism: number; requiresConfirmation: boolean }>
}

export interface DesktopAgentPlanExecution {
  planId: string
  state: 'running' | 'waiting_confirmation' | 'waiting_task' | 'completed' | 'failed' | 'cancelled' | 'reconciliation_required'
  executions: DesktopAgentPlanStepExecution[]
  runId?: string
  stepId?: string
  actionId?: string
  taskIds?: string[]
  lastEventSeq?: number
  errorCode?: string
  plan: DesktopAgentPlan
  stopRequested: boolean
}

export interface DesktopAgentPlanStepExecution {
  planId: string
  stepId: string
  canvasId: string
  profile: DesktopAgentProfile
  runId: string
  state: DesktopAgentPlanExecution['state']
  actionId?: string
  errorCode?: string
  updatedAt: string
}

export interface DesktopAgentSkill {
  id: string
  key: string
  name: string
  description: string
  instructions: string
  source: 'builtin' | 'system_dynamic' | 'project' | 'marketplace' | 'extension'
  category: string
  version: number
  enabled: boolean
}

export interface DesktopAgentMessage {
  role: 'user' | 'assistant'
  content: string
  createdAt: number
  id?: string | number
  type?: string
  meta?: NonNullable<AgentChatMsg['meta']> & { runId?: string }
}

export interface DesktopAgentSessionSnapshot {
  messages: DesktopAgentMessage[]
  events: AgentEventEnvelope[]
  lastEventSeq: number
}

export interface DesktopStartAgentRunInput {
  projectId: string
  canvasId: string
  canvasVersion: number
  sessionId: string
  content: string
  selectedNodeIds?: string[]
  selectedSkillId?: string
  thinkingLevel?: AgentThinkingLevel
  modelId?: string
  idempotencyKey: string
}

export interface DesktopConfirmAgentActionInput {
  projectId: string
  canvasId: string
  sessionId: string
  actionId: string
  approvalToken: string
  accept: boolean
  canvasVersion: number
}

export interface DesktopConfirmAgentActionResult {
  actionId: string
  status: 'accepted' | 'rejected'
  lastEventSeq: number
}

export interface DesktopCreateGenerationTaskInput {
  projectId: string
  canvasId: string
  canvasVersion: number
  nodeId: string
  prompt: string
  idempotencyKey: string
  providerType: 'local' | 'cloud' | 'extension'
  providerId?: string
  modelId?: string
  modality: 'text' | 'image' | 'audio' | 'video'
  parameters?: Record<string, unknown>
}

export interface DesktopComposeTaskInput {
  projectId: string
  canvasId: string
  canvasVersion: number
  nodeId: string
  idempotencyKey: string
  /** Ordered IDs of connected, locally generated video nodes. */
  inputNodeIds: string[]
}

export interface DesktopLocalTextModel {
  providerId: 'local-openai-compatible'
  providerType: 'local'
  endpoint: string
  modelId: string
  modalities: ['text']
  inputModes: ['text']
  toolCalling: false
  streaming: false
  cancellation: false
}

export interface DesktopLocalAudioModel {
  providerId: 'local-sapi-tts'
  providerType: 'local'
  modelId: 'local-sapi-tts'
  modalities: ['audio']
  inputModes: ['text']
  toolCalling: false
  cancellation: false
  available: boolean
  unavailableReason: string | null
}

export interface DesktopAgnesModelCatalog {
  providerId: 'agnes'
  providerType: 'cloud'
  apiBaseUrl: 'https://apihub.agnes-ai.com/v1'
  models: { text: 'agnes-2.5-flash'; image: 'agnes-image-2.5-flash'; video: 'agnes-video-2.5-flash' }
  apiKeyConfigured: boolean
  modalities: ['text', 'image', 'video']
  inputModes: { text: ['text']; image: ['text']; video: ['text'] }
  toolCalling: false
  streaming: false
  cancellation: false
}

export interface DesktopArkModelCatalog {
  providerId: 'volcengine-ark'
  providerType: 'cloud'
  apiBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3'
  models: { video: 'doubao-seedance-2-5-260628' }
  apiKeyConfigured: boolean
  modalities: ['video']
  inputModes: { video: ['text', 'image', 'video', 'audio'] }
  toolCalling: false
  streaming: false
  cancellation: false
}

export type DesktopMcpPermission =
  | 'canvas.read'
  | 'canvas.write'
  | 'generation.propose'
  | 'task.read'
  | 'media.read'
  | 'provider.read'
  | 'provider.configure'

export type DesktopMcpCredentialInputMode = 'authorized_env' | 'desktop_input' | 'inline'

export interface DesktopMcpAuthorizedEnvField {
  fieldName: string
  /** Variable name only. The environment value is never sent to Renderer. */
  envVariableName: string
}

export interface DesktopMcpProviderGrantInput {
  providerId: string
  credentialFields: string[]
  credentialInputModes: DesktopMcpCredentialInputMode[]
  authorizedEnv: DesktopMcpAuthorizedEnvField[]
}

export type DesktopMcpClientName = 'codex' | 'claude-code' | 'cursor' | 'workbuddy' | 'trae' | 'other'

export interface DesktopMcpClientGrantInput {
  clientName: DesktopMcpClientName
  displayName?: string
  permissions: DesktopMcpPermission[]
  providerGrants: DesktopMcpProviderGrantInput[]
  mediaTypes: string[]
  disclosureVersion: string
  accepted: boolean
}

export interface DesktopMcpProviderDescriptor {
  providerId: string
  name: string
  credentialFields: DesktopProviderCredentialField[]
  modalities: string[]
  revision?: number
  enabledModelNames?: string[]
  disclosureVersion?: string
}

export interface DesktopMcpClientProviderGrant {
  providerId: string
  credentialFields: string[]
  credentialInputModes: DesktopMcpCredentialInputMode[]
  authorizedEnv: DesktopMcpAuthorizedEnvField[]
}

export interface DesktopMcpClientGrant {
  clientId: string
  clientName: DesktopMcpClientName | string
  displayName?: string
  permissions: DesktopMcpPermission[]
  projectId: string
  canvasId: string
  providerGrants: DesktopMcpClientProviderGrant[]
  mediaTypes: string[]
  disclosureVersion?: string
  createdAt: string
  expiresAt?: string
  revokedAt?: string | null
  connected?: boolean
}

export interface DesktopMcpState {
  enabled: boolean
  status: 'ready' | 'disabled' | 'desktop_unavailable' | string
  /** Main-owned version of the provider data-sharing disclosure accepted by client grants. */
  connectionDisclosureVersion?: string
  /** True only while the original CanvasPage and its persistence registration are ready. */
  canvasReady: boolean
  activeCanvas?: { projectId: string; canvasId: string; name?: string; version: number }
  clients: DesktopMcpClientGrant[]
  providers: DesktopMcpProviderDescriptor[]
}

export interface DesktopMcpClientGrantResult {
  clientId: string
  grant: DesktopMcpClientGrant
  /** Client-specific snippets contain launcher and opaque client ID only, never credentials. */
  config: {
    codex: string
    claudeCode: string
    cursor: string
    workbuddy: string
    trae: string | null
    traeCommandCompatible: boolean
    other: string
  }
}

export interface DesktopMcpPendingAction {
  proposalId: string
  kind: 'pairing' | 'generation' | 'provider_disclosure' | string
  clientId?: string
  clientName?: string
  displayName?: string
  status: string
  projectId?: string
  canvasId?: string
  createdAt?: string
  expiresAt?: string
  target?: string
  model?: string
  input?: string
  impact?: string
  /** Generation proposals may contain several targets; show each in desktop confirmation. */
  payload?: DesktopMcpGenerationPayload[]
  shortCode?: string
  grant?: Partial<DesktopMcpClientGrant>
  providerId?: string
  providerConfig?: {
    providerId?: string
    providerName?: string
    baseUrl?: string
    enabledModelIds?: string[]
    defaultModelIds?: Record<string, string>
    modelDefaults?: Record<string, Record<string, unknown>>
    timeoutSeconds?: number
    dataTypes?: string[]
    estimatedCost?: string | number
    expectedRevision?: number
  }
}

export interface DesktopMcpGenerationPayload {
  target: string
  model: string
  input: string
  impact: string
}

export interface DesktopMcpPendingActions {
  actions: DesktopMcpPendingAction[]
}

export type DesktopMcpEvent =
  | { type: 'pending-action.created' | 'pending-action.updated'; action: DesktopMcpPendingAction }
  | { type: 'provider.configuration.changed'; providerId: string; revision: number }
  | { type: 'canvas.changed'; projectId: string; canvasId: string; version: number; operationId: string; source: 'external_mcp' }
  | { type: 'canvas.write-settled'; requestId: string; projectId: string; canvasId: string; status: 'committed' | 'aborted'; version?: number; errorCode?: string }
  | { type: 'task.changed'; projectId: string; canvasId: string; taskId: string; status: string }
  | { type: 'state.changed'; state?: DesktopMcpState }

export interface DesktopMcpCanvasFlushRequest {
  requestId: string
  projectId: string
  canvasId: string
  expectedVersion: number
}

export interface DesktopMcpCanvasFlushResponse {
  requestId: string
  projectId: string
  canvasId: string
  status: 'flushed' | 'failed'
  persistedVersion?: number
  errorCode?: string
}

export interface DesktopMcpCanvasReadyInput {
  projectId: string
  canvasId: string
  ready: boolean
  version?: number
}

export interface DesktopMcpProviderInputRequest {
  proposalId: string
  providerId: string
  operationId: string
  projectId: string
  canvasId: string
  publicConfig: Partial<Pick<DesktopProviderConfigurationInput,
    'baseUrl' | 'enabledModelIds' | 'defaultModelIds' | 'modelDefaults' | 'timeoutSeconds'
  >>
  expectedRevision: number
  credentialFields: string[]
}

export type ExtensionBaseType = 'text' | 'image' | 'video' | 'audio' | 'compose'
export interface ExtensionPort { id: string; type: ExtensionBaseType; title?: string; required?: boolean; multiple?: boolean }
export interface RegisteredExtensionCommand {
  extensionId: string
  id: string
  title: string
  description?: string
  scope?: 'selection' | 'canvas'
}
export interface RegisteredExtensionNodeType extends RegisteredExtensionCommand {
  category: string
  baseType: ExtensionBaseType
  schema: Record<string, unknown>
  ports: { inputs: ExtensionPort[]; outputs: ExtensionPort[] }
}
export interface DesktopCustomNodeInstance extends Pick<RegisteredExtensionNodeType, 'title' | 'baseType' | 'extensionId' | 'schema' | 'ports'> {
  schemaVersion: 1
  nodeTypeId: string
  values: Record<string, unknown>
  fallbackSnapshot: { capturedAt: string; summary: string; outputAssetId: string | null; outputText: string | null }
}
export interface DesktopExtensionList {
  extensions: Array<{ extensionId: string; scope: 'global' | 'project' | 'extra'; digest: string; sourcePreview: string
    status: 'trusted' | 'untrusted' | 'changed' | 'revoked' }>
  diagnostics: Array<{ extensionId?: string; message: string }>
  contributions: {
    nodeTypes: RegisteredExtensionNodeType[]
    canvasCommands: RegisteredExtensionCommand[]
    exporters: Array<RegisteredExtensionCommand & { formats: string[] }>
    tools: Array<{ extensionId: string; name: string }>
    hooks: Array<{ extensionId: string; event: string }>
    mediaProcessors: RegisteredExtensionCommand[]
    cloudProviders?: RegisteredExtensionCommand[]
    mediaProviders: Array<RegisteredExtensionCommand & { kinds: Array<'image' | 'video' | 'audio'> }>
  }
}
export interface DesktopExtensionPrompt {
  requestId: string
  projectId: string
  canvasId: string
  extensionId: string
  method: 'notify' | 'confirm' | 'select' | 'input' | 'form'
  generation?: { fields: [string, string][]; disclosure: string; confirmLabel: string }
  args: unknown[]
  dismissed?: boolean
}
export interface DesktopExtensions {
  list(projectId?: string): Promise<DesktopExtensionList>
  trust(projectId: string | undefined, extensionId: string, reviewedDigest?: string): Promise<DesktopExtensionList>
  revoke(projectId: string | undefined, extensionId: string): Promise<DesktopExtensionList>
  reload(projectId?: string): Promise<DesktopExtensionList>
  importLocal(projectId?: string, scope?: 'global' | 'project'): Promise<DesktopExtensionList>
  executeNode(input: { projectId: string; canvasId: string; nodeId: string; expectedVersion: number }): Promise<{
    version: number; node: Node; canvas: DesktopCanvas
  }>
  executeCommand(input: { projectId: string; canvasId: string; extensionId: string; commandId: string
    selectedNodeIds: string[]; params: Record<string, unknown>; kind?: 'command' | 'exporter' }): Promise<unknown>
  respondUiPrompt(input: { requestId: string; value?: unknown; cancelled?: boolean }): Promise<boolean>
  subscribeUiPrompt(listener: (event: DesktopExtensionPrompt) => void): () => void
  subscribeChanges(listener: (event: { projectId?: string; canvasChanged?: boolean; previous?: DesktopCanvas; version?: number }) => void): () => void
}

export interface DesktopBridge {
  extensions: DesktopExtensions
  localMcpConnector: {
    get(projectId: string, packageId: string, componentId: string): Promise<{ executable: string; toolName: string | null } | null>
    clear(projectId: string, packageId: string, componentId: string): Promise<null>
    choose(projectId: string, packageId: string, componentId: string): Promise<{ executable: string; toolName: string | null } | null>
    discover(projectId: string, packageId: string, componentId: string): Promise<{ token: string; tools: Array<{ name: string; description: string }> }>
    select(projectId: string, packageId: string, componentId: string, token: string, name: string): Promise<{ executable: string; toolName: string | null }>
    run(projectId: string, packageId: string, componentId: string, input: string): Promise<string>
  }
  marketplace: {
    discoverModels(projectId: string, query: DesktopModelCapabilityQuery): Promise<DesktopModelCapabilityResult>
    subscribeMarketplaceChanges(listener: (event: { projectId: string }) => void): () => void
    getBasicNodeVisibility(projectId: string): Promise<{ hidden: string[] }>
    setBasicNodeVisibility(projectId: string, type: string, visible: boolean): Promise<{ hidden: string[] }>
    runCommand(projectId: string, canvasId: string, action: 'workflow_preview' | 'workflow_apply', input: Record<string, unknown>, operationKey: string): Promise<DesktopWorkflowResult>
    runCommand(projectId: string, canvasId: string, action: 'command_inspect' | 'command_preview' | 'command_apply' | 'command_undo', input: Record<string, unknown>, operationKey: string): Promise<DesktopCreativeCommandResult>
    savePresetPreferences(projectId: string | undefined, scope: 'personal' | 'project', packageId: string, componentId: string, version: string, params: Record<string, unknown>): Promise<void>
    list(projectId?: string): Promise<MarketplacePackage[]>
    install(projectId: string, packageId: string, componentIds: string[]): Promise<MarketplacePackage>
    setEnabled(projectId: string, packageId: string, componentId: string, enabled: boolean): Promise<MarketplacePackage>
    uninstall(projectId: string, packageId: string, componentId: string): Promise<MarketplacePackage>
    rollback(projectId: string, packageId: string): Promise<MarketplacePackage>
    importPackage(): Promise<MarketplacePackage | null>
    importSkill(): Promise<MarketplacePackage | null>
    onlineCached(): Promise<MarketplaceOnlineCatalog | null>
    onlineRefresh(): Promise<MarketplaceOnlineCatalog>
    onlineDownload(packageId: string, commit: string): Promise<MarketplacePackage>
    exportPackage(projectId: string, packageId: string): Promise<boolean>
    saveNodeDefinition(projectId: string, draft: { name: string; description?: string; data: MarketplaceNodeDefinition }): Promise<MarketplacePackage>
    saveTemplate(projectId: string, draft: { name: string; description?: string; data: MarketplaceTemplateData }): Promise<MarketplacePackage>
    importAsset(projectId: string, packageId: string, componentId: string): Promise<DesktopAsset>
  }
  getUiLanguage(): Promise<{ preference: 'system' | 'zh' | 'en'; language: 'zh' | 'en'; systemLanguage: 'zh' | 'en' }>
  setUiLanguage(preference: 'system' | 'zh' | 'en'): Promise<{ preference: 'system' | 'zh' | 'en'; language: 'zh' | 'en'; systemLanguage: 'zh' | 'en' }>
  getMcpState(): Promise<DesktopMcpState>
  setMcpEnabled(enabled: boolean): Promise<DesktopMcpState>
  createMcpClientGrant(input: DesktopMcpClientGrantInput): Promise<DesktopMcpClientGrantResult>
  revokeMcpClientGrant(clientId: string): Promise<{ clientId: string; revoked: boolean }>
  getMcpPendingActions(): Promise<DesktopMcpPendingActions>
  resolveMcpPendingAction(input: { proposalId: string; decision: 'approve' | 'reject' }): Promise<{ proposalId: string; status: string }>
  setMcpCanvasReady(input: DesktopMcpCanvasReadyInput): Promise<void>
  respondMcpCanvasFlush(input: DesktopMcpCanvasFlushResponse): Promise<void>
  subscribeMcpEvents(listener: (event: DesktopMcpEvent) => void): () => void
  subscribeMcpCanvasFlush(listener: (request: DesktopMcpCanvasFlushRequest) => void): () => void
  subscribeMcpProviderInput(listener: (input: DesktopMcpProviderInputRequest) => void): () => void
  getAgentModelCatalog(): Promise<DesktopAgentModelCatalog>
  setAgentSessionModel(projectId: string, sessionId: string, modelId: string): Promise<{ bindingId: string }>
  setAgentSessionMode(projectId: string, sessionId: string, mode: 'standard' | 'creator'): Promise<DesktopAgentSession>
  listAgentRoles(projectId: string): Promise<{ items: DesktopAgentRoleOption[] }>
  getAgentRole(projectId: string, sessionId: string): Promise<{ binding: DesktopAgentRoleBinding | null }>
  setAgentRole(projectId: string, sessionId: string, binding: DesktopAgentRoleBinding | null): Promise<{ binding: DesktopAgentRoleBinding | null }>
  getProviderConfiguration(): Promise<DesktopProviderConfiguration>
  probeComfyUI(endpoint: string): Promise<{ endpoint: string; checkpoints: string[] }>
  inspectComfyUIWorkflow(input: { endpoint: string; source: string; outputId?: string }): Promise<ComfyInspection>
  saveComfyUI(input: { expectedRevision: number } & (
    { endpoint?: string; checkpoint: string | null }
    | { removeWorkflowId: string }
    | { endpoint: string; workflow: { name: string; source: string; outputId: string; promptField: string
        exposedFields: string[]; inputOrder: Record<string, number>; trusted: boolean } }
  )): Promise<number>
  saveProviderConfiguration(input: DesktopProviderConfigurationInput): Promise<DesktopProviderConfiguration>
  clearProviderConfiguration(providerId: string, expectedRevision: number): Promise<DesktopProviderConfiguration>
  testProviderConfiguration(input: DesktopProviderConfigurationInput): Promise<DesktopProviderTestResult>
  getActiveProject(): Promise<DesktopProject | null>
  listRecentProjects(): Promise<DesktopProject[]>
  openRecentProject(projectId: string): Promise<DesktopProject>
  renameProject(projectId: string, name: string): Promise<DesktopProject>
  deleteProject(projectId: string): Promise<boolean>
  createProject(name: string): Promise<DesktopProject | null>
  openProject(): Promise<DesktopProject | null>
  backupProject(projectId: string): Promise<{ name: string } | null>
  restoreBackup(): Promise<DesktopProject | null>
  importLocalAsset(projectId: string): Promise<DesktopAsset | null>
  importLocalAssets(projectId: string): Promise<DesktopAssetImportResult | null>
  importImage(projectId: string): Promise<DesktopAsset | null>
  saveTaskOutputToLibrary(projectId: string, taskId: string): Promise<DesktopAsset>
  exportNodeOutput(input: DesktopNodeOutputExportInput): Promise<DesktopNodeOutputExportResult>
  exportGroupOutputs(input: { projectId: string; canvasId: string; groupId: string }): Promise<{ status: 'saved' | 'cancelled'; count?: number }>
  saveCanvasImage(input: { projectId: string; canvasId: string; nodeId: string; pngBytes: Uint8Array; name: string }): Promise<{ assetId: string; url: string }>
  saveDirectorCapture(input: {
    projectId: string
    canvasId: string
    nodeId: string
    pngBytes: Uint8Array
  }): Promise<{ assetId: string; url: string }>
  listAssets(projectId: string): Promise<DesktopAsset[]>
  renameAsset(projectId: string, assetId: string, name: string): Promise<DesktopAsset>
  replaceImage(projectId: string, assetId: string): Promise<DesktopAsset | null>
  replaceAudio(projectId: string, assetId: string): Promise<DesktopAsset | null>
  replaceAsset(projectId: string, assetId: string): Promise<DesktopAsset | null>
  deleteAsset(projectId: string, assetId: string): Promise<DesktopAssetDeleteImpact>
  loadCanvas(projectId: string, canvasId: string): Promise<DesktopCanvas>
  listDramaAssets(projectId: string, canvasId: string, filters?: {
    assetType?: DesktopDramaAssetType
    episodeId?: string
    sceneId?: string
    shotId?: string
  }): Promise<{ items: DesktopDramaAsset[] }>
  upsertDramaAsset(input: DesktopUpsertDramaAssetInput): Promise<DesktopDramaAsset>
  createDramaSeries(input: DesktopDramaSeriesInput): Promise<DesktopDramaSeries>
  createDramaCharacter(input: DesktopDramaCharacterInput): Promise<DesktopDramaCharacter>
  addDramaReferencePack(input: DesktopDramaReferencePackInput): Promise<DesktopDramaReferencePack>
  createDramaShot(input: DesktopDramaShotInput): Promise<DesktopDramaShot>
  prepareDramaKeyframeNode(input: DesktopCanvasScope & { shotId: string }): Promise<DesktopDramaKeyframeNodeDraft>
  recordDramaKeyframe(input: DesktopDramaKeyframeInput): Promise<DesktopDramaKeyframeInput['render']>
  prepareDramaVideoNode(input: DesktopCanvasScope & { shotId: string }): Promise<DesktopDramaVideoNodeDraft>
  recordDramaLineage(input: DesktopDramaLineageInput): Promise<DesktopDramaLineageInput['lineage']>
  staleDramaLineagesForCharacter(input: DesktopCanvasScope & { idempotencyKey: string; characterId: string }): Promise<string[]>
  listDramaRenderBatches(projectId: string, canvasId: string): Promise<{ items: DesktopDramaRenderBatch[] }>
  getDramaRenderBatch(projectId: string, canvasId: string, batchId: string): Promise<DesktopDramaRenderBatch>
  listDramaRenderCandidates(projectId: string, canvasId: string): Promise<{ items: DesktopDramaRenderCandidate[] }>
  createDramaRenderBatch(input: DesktopDramaRenderBatchCreateInput): Promise<DesktopDramaRenderBatch>
  prepareDramaRenderBatchConfirmation(input: DesktopDramaRenderBatchConfirmationInput): Promise<{
    batch: DesktopDramaRenderBatch
    confirmation: DesktopDramaRenderConfirmation
  }>
  submitDramaRenderBatch(input: DesktopDramaRenderBatchActionInput): Promise<DesktopDramaRenderBatch>
  rejectDramaRenderBatchConfirmation(input: Omit<DesktopDramaRenderBatchActionInput, 'canvasVersion'>): Promise<{ rejected: true }>
  rerunDramaRenderBatchJob(input: DesktopCanvasScope & { batchId: string; jobId: string }): Promise<{
    batch: DesktopDramaRenderBatch
    confirmation: DesktopDramaRenderConfirmation
  }>
  listRenderReviews(projectId: string, canvasId: string, targetNodeId?: string): Promise<{ items: DesktopRenderReview[] }>
  createRenderReview(input: DesktopCanvasScope & {
    targetNodeId: string
    targetKind?: string
    shotDurationSeconds: number
    expectedDurationSeconds: number
    characterConsistent: boolean
    audioDurationMs: number
    videoDurationMs: number
    previousCamera: string
    currentCamera: string
    retryCount?: number
  }): Promise<Record<string, unknown>>
  exportCanvas(projectId: string, canvasId: string): Promise<DesktopCanvasExportDocument>
  importCanvasDocument(document: DesktopCanvasExportDocument): Promise<DesktopCanvasImportResult | null>
  createNode(input: DesktopCreateNodeInput): Promise<DesktopCreateNodeResult>
  updateNode(input: DesktopUpdateNodeInput): Promise<DesktopUpdateNodeResult>
  deleteNode(input: {
    projectId: string
    canvasId: string
    expectedVersion: number
    idempotencyKey: string
    nodeId: string
  }): Promise<DesktopDeleteNodeResult>
  saveCanvas(input: {
    projectId: string
    canvasId: string
    expectedVersion: number
    idempotencyKey?: string
    nodes: Node[]
    edges: Edge[]
    groups?: DesktopCanvasGroup[] | null
    stacks?: DesktopCanvasStack[] | null
  }): Promise<{ version: number; staleNodeIds: string[] }>
  connectEdge(input: {
    projectId: string
    canvasId: string
    expectedVersion: number
    idempotencyKey?: string
    sourceNodeId: string
    targetNodeId: string
    sourcePort?: string
    targetPort?: string
    dependencyType?: 'reference' | 'input' | 'control'
  }): Promise<DesktopConnectEdgeResult>
  deleteEdge(input: { projectId: string; canvasId: string; edgeId: string }): Promise<{ status: 'ok' }>
  addGroup(input: DesktopAddGroupInput): Promise<DesktopCanvasGroup>
  updateGroup(input: DesktopUpdateGroupInput): Promise<DesktopCanvasGroup>
  deleteGroup(input: DesktopDeleteGroupInput): Promise<{ status: 'ok' }>
  addStack(input: DesktopAddStackInput): Promise<DesktopCanvasStack>
  updateStack(input: DesktopUpdateStackInput): Promise<DesktopCanvasStack>
  extractFromStack(input: DesktopExtractFromStackInput): Promise<NodePayload>
  deleteStack(input: DesktopDeleteStackInput): Promise<{ status: 'ok' }>
  listTasks(projectId: string, limit?: number): Promise<DesktopTask[]>
  searchTasks(projectId: string, query: DesktopTaskSearchQuery): Promise<DesktopTaskSearchResult>
  getTask(projectId: string, taskId: string): Promise<DesktopTask | null>
  getTaskInput(projectId: string, taskId: string): Promise<DesktopTaskInputSnapshot | null>
  cancelTask(projectId: string, taskId: string): Promise<DesktopTask>
  retryTask(projectId: string, taskId: string): Promise<DesktopTask>
  createGenerationTask(input: DesktopCreateGenerationTaskInput): Promise<DesktopTask | null>
  composeVideos(input: DesktopComposeTaskInput): Promise<DesktopTask>
  readTaskOutput(projectId: string, taskId: string): Promise<string>
  getAgnesModels(): Promise<DesktopAgnesModelCatalog>
  saveAgnesApiKey(apiKey: string): Promise<DesktopAgnesModelCatalog>
  clearAgnesApiKey(): Promise<DesktopAgnesModelCatalog>
  getArkModels(): Promise<DesktopArkModelCatalog>
  saveArkApiKey(apiKey: string): Promise<DesktopArkModelCatalog>
  clearArkApiKey(): Promise<DesktopArkModelCatalog>
  getLocalTextModel(): Promise<DesktopLocalTextModel | null>
  getLocalAudioModel(): Promise<DesktopLocalAudioModel>
  discoverLocalModels(endpoint: string): Promise<string[]>
  saveLocalTextModel(config: Pick<DesktopLocalTextModel, 'endpoint' | 'modelId'>): Promise<DesktopLocalTextModel>
  clearLocalTextModel(): Promise<null>
  listAgentSessions(projectId: string, filter?: { status?: 'active' | 'archived' | 'all' }): Promise<DesktopAgentSession[]>
  getAgentSession(projectId: string, sessionId: string): Promise<DesktopAgentSession>
  updateAgentSession(projectId: string, sessionId: string, patch: { title?: string; status?: 'active' | 'archived' }): Promise<DesktopAgentSession>
  deleteAgentSession(projectId: string, sessionId: string): Promise<{ sessionId: string; status: 'deleted' }>
  copyAgentSession(projectId: string, sessionId: string, input?: { title?: string; canvasId?: string }): Promise<DesktopAgentSession>
  setAgentSessionSkills(projectId: string, sessionId: string, skillIds: string[]): Promise<unknown>
  attachAgentSessionSkill(projectId: string, sessionId: string, skillId: string): Promise<unknown>
  createAgentPlan(projectId: string, sessionId: string, input: Record<string, unknown>): Promise<DesktopCompiledAgentPlan>
  getAgentPlan(projectId: string, planId: string): Promise<DesktopAgentPlan>
  getAgentPlanReadySet(projectId: string, planId: string, profile?: string): Promise<DesktopCompiledAgentPlan>
  rerunAgentPlan(projectId: string, planId: string, stepId: string): Promise<DesktopAgentPlan & { rerunOf: string }>
  executeAgentPlan(projectId: string, planId: string, input: { profile: DesktopAgentProfile }): Promise<DesktopAgentPlanExecution | null>
  getAgentPlanExecution(projectId: string, planId: string): Promise<DesktopAgentPlanExecution | null>
  cancelAgentPlan(projectId: string, planId: string): Promise<DesktopAgentPlanExecution | null>
  listAgentFragments(projectId: string): Promise<{ items: DesktopAgentSessionFragment[] }>
  saveAgentSessionFragment(projectId: string, sessionId: string, title?: string): Promise<{ fragmentId: string }>
  importAgentFragment(projectId: string, fragmentId: string, canvasId?: string): Promise<{ sessionId: string }>
  listAgentMemories(projectId: string, scope?: DesktopMemoryScope, sessionId?: string): Promise<{ items: DesktopAgentMemory[] }>
  createAgentMemory(projectId: string, content: string, scope?: DesktopMemoryScope, sessionId?: string): Promise<DesktopAgentMemory>
  updateAgentMemory(projectId: string, memoryId: string, content: string, scope?: DesktopMemoryScope, sessionId?: string): Promise<DesktopAgentMemory>
  deleteAgentMemory(projectId: string, memoryId: string, scope?: DesktopMemoryScope, sessionId?: string): Promise<{ status: 'ok' }>
  exportAgentMemories(projectId: string): Promise<{ schemaVersion: 1; exportedAt: string; items: DesktopAgentMemory[] }>
  listAgentMemoryCandidates(projectId: string): Promise<{ items: DesktopAgentMemoryCandidate[] }>
  reviewAgentMemoryCandidate(projectId: string, candidateId: string, action: 'accept' | 'reject'): Promise<{
    status: 'accepted' | 'rejected'
    item?: DesktopAgentMemory
  }>
  listAgentSkills(projectId: string, sessionId?: string, keyword?: string): Promise<{
    items: DesktopAgentSkill[]
    loadedSkillIds: string[]
  }>
  createAgentSkill(projectId: string, draft: Pick<DesktopAgentSkill, 'name' | 'description' | 'instructions' | 'category'>): Promise<DesktopAgentSkill>
  updateAgentSkill(projectId: string, skillId: string, patch: Partial<Pick<DesktopAgentSkill, 'name' | 'description' | 'instructions' | 'category' | 'enabled'>>): Promise<DesktopAgentSkill>
  deleteAgentSkill(projectId: string, skillId: string): Promise<{ status: 'ok' }>
  importAgentSkill(projectId: string): Promise<DesktopAgentSkill | null>
  createAgentSession(projectId: string, title?: string): Promise<Pick<DesktopAgentSession, 'sessionId' | 'createdAt'>>
  getAgentMessages(projectId: string, sessionId: string): Promise<DesktopAgentMessage[]>
  getAgentUsage(projectId: string, sessionId: string): Promise<DesktopAgentUsage>
  sendAgentMessage(projectId: string, sessionId: string, content: string, selectedSkillId?: string, modelId?: string): Promise<{ assistantText: string }>
  getAgentSessionSnapshot?(projectId: string, sessionId: string): Promise<DesktopAgentSessionSnapshot>
  startAgentRun?(input: DesktopStartAgentRunInput): Promise<{ runId: string }>
  subscribeAgentEvents?(
    projectId: string,
    sessionId: string,
    afterSeq: number,
    listener: (event: AgentEventEnvelope) => void,
  ): () => void
  confirmAgentAction?(input: DesktopConfirmAgentActionInput): Promise<DesktopConfirmAgentActionResult>
  cancelAgentRun?(projectId: string, sessionId: string, runId: string): Promise<{ cancelled: boolean }>
}

declare global {
  interface Window {
    vibepaperDesktop?: DesktopBridge
  }
}

export {}
