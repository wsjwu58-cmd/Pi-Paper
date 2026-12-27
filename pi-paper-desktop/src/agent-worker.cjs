const { createHash } = require('node:crypto')
const { initializeWorkerProxy } = require('./worker-network.cjs')
initializeWorkerProxy()
const { openDesktopAgentStores } = require('../../pi-main/packages/vibepaper-agent-service/src/desktop/agent-stores.ts')
const { DesktopProjectMemory } = require('../../pi-main/packages/vibepaper-agent-service/src/desktop/project-memory.ts')
const { DesktopSessionFragments } = require('../../pi-main/packages/vibepaper-agent-service/src/desktop/session-fragments.ts')
const { parseDesktopPlanCreateRequest, parseDesktopPlanExecuteRequest, parseDesktopPlanRerunRequest, parseDesktopPlanId, parseDesktopAgentProfile, desktopPlanResponse } = require('../../pi-main/packages/vibepaper-agent-service/src/desktop/persistent-plan-repository.ts')
const { DesktopPlanExecutionService } = require('../../pi-main/packages/vibepaper-agent-service/src/desktop/plan-execution-service.ts')
const { confirmDesktopDeleteAction } = require('../../pi-main/packages/vibepaper-agent-service/src/desktop/deletion-confirmation.ts')
const { DesktopScopedMemoryStore, desktopCandidateScope } = require('../../pi-main/packages/vibepaper-agent-service/src/desktop/scoped-memory.ts')
const {
  desktopCompactionSummary,
  LEGACY_AGENT_MODEL_BINDING_ID,
} = require('../../pi-main/packages/vibepaper-agent-service/src/desktop/session-store.ts')
const {
  assembleDesktopMemoryContext,
  generateDesktopContextSummary,
  planDesktopContextBudget,
  projectDesktopSessionContext,
} = require('../../pi-main/packages/vibepaper-agent-service/src/desktop/context-assembler.ts')
const { SessionRunService } = require('../../pi-main/packages/vibepaper-agent-service/src/application/session-run-service.ts')
const { ApprovalService } = require('../../pi-main/packages/vibepaper-agent-service/src/application/approval-service.ts')
const {
  confirmDesktopGenerationAction,
  recoverDesktopAgentRuns,
} = require('../../pi-main/packages/vibepaper-agent-service/src/desktop/generation-confirmation.ts')
const {
  reconcileDesktopAgentTasks,
  requestDesktopTaskContinuations,
} = require('../../pi-main/packages/vibepaper-agent-service/src/desktop/task-status-sync.ts')
const {
  createDesktopAgentSkillContext,
  listDesktopAgentSkills,
  setDesktopSessionSkills,
  attachDesktopSessionSkill,
  listDesktopAgentSessionSkills,
} = require('../../pi-main/packages/vibepaper-agent-service/src/desktop/skill-context.ts')
const {
  createProjectAgentSkill,
  deleteProjectAgentSkill,
  importProjectAgentSkill,
  listAgentSkillsWithOfficialState,
  updateProjectAgentSkill,
} = require('./project-agent-skills.cjs')
const { selectNodeReferences } = require('../../pi-main/packages/vibepaper-agent-service/src/application/node-reference-context.ts')
const {
  agnesModel,
  prepareDesktopAgentTurnContext,
  runDramaTurn,
  sanitizeAgentReply,
  sanitizeAssistantMessage,
} = require('../../pi-main/packages/vibepaper-agent-service/src/application/agent-runtime.ts')
const { extractMemoryCandidates } = require('../../pi-main/packages/vibepaper-agent-service/src/application/memory-candidate-extractor.ts')
const { extractDailyMemory } = require('../../pi-main/packages/vibepaper-agent-service/src/application/daily-memory-service.ts')
const { selectProfile } = require('../../pi-main/packages/vibepaper-agent-service/src/application/profile-selector.ts')
const { desktopRoleToolNames, desktopReservedToolNames } = require('../../pi-main/packages/vibepaper-agent-service/src/desktop/agent-role.ts')
const { listAgentRoles, resolveAgentRole } = require('./marketplace-agent-roles.cjs')
const { DesktopLocalToolGateway } = require('../../pi-main/packages/vibepaper-agent-service/src/desktop/local-tool-gateway.ts')
const {
  confirmExternalMcpGeneration,
  executeMcpRuntimeTool,
  invalidateExternalMcpGeneration,
  listMcpAuxiliaryTools,
  listMcpRuntimeTools,
} = require('../../pi-main/packages/vibepaper-agent-service/src/desktop/mcp-runtime.ts')
const {
  createRuntimeTools,
  desktopGenerationConfirmationItems,
} = require('../../pi-main/packages/vibepaper-agent-service/src/tools/runtime-tools.ts')
const { createExtensionAgentTools, createExtensionHookRunner, wrapToolsWithExtensionHooks } = require('../../pi-main/packages/vibepaper-agent-service/src/extensions/agent-bridge.ts')
const { createMarketplaceTools, CREATOR_EXTENSION_GUIDANCE, CREATOR_STANDARD_GUIDANCE } = require('../../pi-main/packages/vibepaper-agent-service/src/tools/creator-tools.ts')
const { AGNES_MODELS } = require('./agnes-model-catalog.cjs')
const { getAgentCanvasDomain, createAgentLocalToolClient } = require('./agent-local-tools.cjs')
const { buildAgentCanvasContext } = require('./agent-canvas-context.cjs')
const { buildAgentUsage } = require('./agent-usage.cjs')
const { summarizeAgentToolActivity, summarizeAgentToolRetry } = require('./agent-activity.cjs')

const extensionRuntimeTools = {
  ext_place_nodes: 'extension_place_nodes', ext_run_node: 'extension_run_node', ext_run_command: 'extension_run_command',
}
const extensionTimeoutMs = 320_000
const parentPort = process.parentPort
if (!parentPort) throw new Error('Agent Worker 必须由 Electron utility process 启动。')

let stores = null
let projectMemory = null
let scopedMemory = null
let sessionFragments = null
let planExecution = null
let requestQueue = Promise.resolve()
const activeRuns = new Map()
const scheduledTaskContinuations = new Set()
const continuationConnectionsBySession = new Map()
let legacyContinuationApiKey = null
const agentLocalCoreClient = createAgentLocalToolClient(parentPort)

async function requireProject(projectId) {
  if (!stores) throw new Error('AGENT_PROJECT_NOT_OPEN')
  if (typeof projectId !== 'string' || stores.projectId !== projectId) {
    throw new Error('AGENT_PROJECT_CHANGED')
  }
  return stores
}

async function manageSession(method, payload) {
  const current = await requireProject(payload?.projectId)
  const sessionId = payload?.sessionId
  await current.sessions.openSession(sessionId)
  if (method === 'agent:get-session') return current.sessions.getSession(sessionId)
  if (method === 'agent:update-session' || method === 'agent:delete-session') {
    if (method === 'agent:delete-session' || payload.input?.status === 'archived') {
      const running = [...activeRuns.values()].filter((run) => run.sessionId === sessionId)
      for (const run of running) {
        run.cancelled = true
        run.controller.abort()
        run.agent?.abort()
      }
      await Promise.all(running.map((run) => run.completion))
      await planExecution?.onSessionStop(sessionId)
    }
    return method === 'agent:delete-session'
      ? current.sessions.deleteSession(sessionId)
      : current.sessions.updateSession(sessionId, payload.input)
  }
  if (method === 'agent:copy-session') {
    if (payload.input?.canvasId !== undefined && payload.input.canvasId !== payload.canvasId) throw new Error('AGENT_CANVAS_CHANGED')
    return current.sessions.copySession(sessionId, payload.input)
  }
  const skills = listDesktopAgentSkills(undefined, await listAgentSkillsWithOfficialState(current.projectDirectory, current.userDataDirectory))
  return method === 'agent:set-session-skills'
    ? setDesktopSessionSkills(current.sessions, sessionId, payload.input, skills)
    : attachDesktopSessionSkill(current.sessions, sessionId, payload.input, skills)
}

async function manageSessionMode(payload) {
  const current = await requireProject(payload?.projectId)
  const { sessionId, mode } = payload ?? {}
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)
    || !['standard', 'creator'].includes(mode)) throw new Error('AGENT_MODE_INVALID')
  await current.sessions.openSession(sessionId)
  if (mode === 'standard') {
    for (const run of activeRuns.values()) {
      if (run.sessionId !== sessionId) continue
      run.cancelled = true
      run.controller.abort()
      run.agent?.abort()
    }
  } else if ([...activeRuns.values()].some((run) => run.sessionId === sessionId)) {
    throw new Error('SESSION_BUSY')
  }
  return current.sessions.setAgentMode(sessionId, mode)
}

async function authorizeMarketplaceRun(payload) {
  const current = await requireProject(payload?.projectId)
  const { sessionId, runId, canvasId, modeVersion, action } = payload ?? {}
  const run = activeRuns.get(runId)
  if (!run || run.sessionId !== sessionId || run.canvasId !== canvasId || run.cancelled
    || run.controller.signal.aborted || run.taskContinuation || run.modeVersion !== modeVersion
    || !['running'].includes(current.control.findById(runId)?.status)) throw new Error('PERMISSION_DENIED')
  const session = await current.sessions.getSession(sessionId)
  if (session.status !== 'active' || session.canvasId !== canvasId || session.mode !== run.mode
    || session.modeVersion !== modeVersion) throw new Error('PERMISSION_DENIED')
  if (['get_snapshot', 'invoke_tool', 'invoke_hook'].includes(action)) {
    if (run.roleBinding || !['canvas-general', 'vertical-short-drama'].includes(run.profile)) throw new Error('PERMISSION_DENIED')
    await authorizeRoleTool(current, sessionId, 'extension_list', run.profile, null)
    return { authorized: true, mode: run.mode }
  }
  if (['validate', 'save', 'install', 'enable', 'ext_sdk', 'ext_read', 'ext_write', 'ext_delete', 'ext_reload'].includes(action)
    && run.mode !== 'creator') throw new Error('PERMISSION_DENIED')
  if (Object.hasOwn(extensionRuntimeTools, action) && !['canvas-general', 'vertical-short-drama'].includes(run.profile)) {
    throw new Error('PERMISSION_DENIED')
  }
  const tools = { ...extensionRuntimeTools, ext_list: 'extension_list', ext_sdk: 'creator_extension_sdk', ext_read: 'creator_extension_read',
    ext_write: 'creator_extension_write', ext_delete: 'creator_extension_delete', ext_reload: 'creator_extension_reload',
    inspect: 'marketplace_inspect', result: 'marketplace_result', apply: 'marketplace_apply', validate: 'creator_validate',
    save: 'creator_save', install: 'creator_install', enable: 'creator_enable', command_inspect: 'marketplace_commands',
    command_preview: 'marketplace_preview', command_apply: 'marketplace_command_apply', command_undo: 'marketplace_command_undo',
    preset_preview: 'marketplace_preview_preset', preset_undo: 'marketplace_undo_preset', model_inspect: 'marketplace_models' }
  if (!Object.hasOwn(tools, action)) throw new Error('PERMISSION_DENIED')
  await authorizeRoleTool(current, sessionId, tools[action], run.profile, run.roleBinding)
  return { authorized: true, mode: run.mode }
}

async function resolveSessionRole(current, sessionId) {
  if (typeof current.sessions.getAgentRoleBinding !== 'function') return null
  const binding = await current.sessions.getAgentRoleBinding(sessionId)
  if (!binding) return null
  const role = await resolveAgentRole(current.projectDirectory, binding)
  const skills = listDesktopAgentSkills(undefined, await listAgentSkillsWithOfficialState(current.projectDirectory, current.userDataDirectory))
  if (role.skills.some((id) => !skills.some((skill) => skill.id === id && skill.enabled))) {
    throw new Error('AGENT_ROLE_SKILL_UNAVAILABLE')
  }
  // Validate against the host registry even when the current profile narrows it further.
  desktopRoleToolNames(role, 'canvas-general')
  return role
}

function sameRoleBinding(left, right) {
  return left === null && right === null || Boolean(left && right && left.packageId === right.packageId
    && left.componentId === right.componentId && left.digest === right.digest)
}

async function authorizeRoleTool(current, sessionId, tool, profile, expectedBinding) {
  const role = await resolveSessionRole(current, sessionId)
  if (expectedBinding !== undefined && !sameRoleBinding(role?.binding ?? null, expectedBinding)) throw new Error('AGENT_ROLE_CHANGED')
  if (role && (!desktopRoleToolNames(role, profile).includes(tool)
    || (expectedBinding === undefined && !desktopRoleToolNames(role, 'canvas-general').includes(tool)))) throw new Error('AGENT_ROLE_TOOL_NOT_ALLOWED')
}

async function manageSessionRole(method, payload) {
  const current = await requireProject(payload?.projectId)
  if (method === 'agent:list-roles') return { items: await listAgentRoles(current.projectDirectory) }
  const sessionId = payload?.sessionId
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)) throw new Error('AGENT_SESSION_INPUT_INVALID')
  await current.sessions.openSession(sessionId)
  if (method === 'agent:get-role') return { binding: await current.sessions.getAgentRoleBinding(sessionId) }
  if (!Object.hasOwn(payload, 'binding')) throw new Error('AGENT_ROLE_BINDING_INVALID')
  if ([...activeRuns.values()].some((run) => run.sessionId === sessionId)
    || await new SessionRunService(current.control).findActive(sessionId)) throw new Error('SESSION_BUSY')
  if (payload.binding !== null) {
    const role = await resolveAgentRole(current.projectDirectory, payload.binding)
    desktopRoleToolNames(role, 'canvas-general')
    const skills = listDesktopAgentSkills(undefined, await listAgentSkillsWithOfficialState(current.projectDirectory, current.userDataDirectory))
    if (role.skills.some((id) => !skills.some((skill) => skill.id === id && skill.enabled))) throw new Error('AGENT_ROLE_SKILL_UNAVAILABLE')
  }
  await current.sessions.setAgentRoleBinding(sessionId, payload.binding)
  return { binding: await current.sessions.getAgentRoleBinding(sessionId) }
}

async function manageSessionModel(method, payload) {
  const current = await requireProject(payload?.projectId)
  const sessionId = payload?.sessionId
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)) {
    throw new Error('AGENT_SESSION_INPUT_INVALID')
  }
  await current.sessions.openSession(sessionId)
  if (method === 'agent:get-session-model') {
    return { bindingId: await current.sessions.getAgentModelBinding(sessionId) }
  }
  const bindingId = payload?.bindingId
  if (typeof bindingId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(bindingId)) {
    throw new Error('AGENT_MODEL_INVALID')
  }
  if ([...activeRuns.values()].some((run) => run.sessionId === sessionId)) throw new Error('SESSION_BUSY')
  const updated = await current.sessions.setAgentModelBinding(sessionId, bindingId)
  return { bindingId: updated.agentModelId }
}

async function managePlan(method, payload) {
  const current = await requireProject(payload?.projectId)
  const ownerId = current.projectId
  if (method === 'agent:plan:create') {
    const input = parseDesktopPlanCreateRequest(payload.input, payload.id)
    return desktopPlanResponse(await current.plans.create({
      ...input, ownerId, sessionId: payload.id, canvasId: payload.canvasId,
    }))
  }
  const planId = parseDesktopPlanId(payload.id)
  if (method === 'agent:plan:execute') return planExecution.execute({
    ...parseDesktopPlanExecuteRequest(payload.input), planId, canvasId: payload.canvasId,
  })
  if (method === 'agent:plan:execution') return planExecution.getExecution({ planId })
  if (method === 'agent:plan:cancel') return planExecution.cancel({ planId })
  if (method === 'agent:plan:get') return desktopPlanResponse(await current.plans.get(planId, ownerId))
  if (method === 'agent:plan:ready-set') return desktopPlanResponse(await current.plans.readySet(planId, ownerId, parseDesktopAgentProfile(payload.input)))
  return desktopPlanResponse(await current.plans.rerun({ planId, ownerId, ...parseDesktopPlanRerunRequest({ stepId: payload.input }) }))
}

async function listSessions(projectId, filter) {
  const current = await requireProject(projectId)
  return current.sessions.listAgentSessions(filter)
}

async function listAgentSkills(payload) {
  const current = await requireProject(payload?.projectId)
  const { sessionId, keyword } = payload ?? {}
  if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId.length < 1 || sessionId.length > 128)) {
    throw new Error('AGENT_SESSION_INPUT_INVALID')
  }
  if (keyword !== undefined && (typeof keyword !== 'string' || keyword.length > 160)) {
    throw new Error('SKILL_QUERY_INVALID')
  }
  const projectSkills = await listAgentSkillsWithOfficialState(current.projectDirectory, current.userDataDirectory)
  const items = listDesktopAgentSkills(keyword, projectSkills)
  if (sessionId) {
    await current.sessions.openSession(sessionId)
    return listDesktopAgentSessionSkills(current.control, sessionId, keyword, projectSkills)
  }
  return { items, loadedSkillIds: [] }
}

function reservedSkillNames() {
  return listDesktopAgentSkills().map((skill) => skill.name)
}

function messageText(message) {
  if (typeof message?.content === 'string') return message.content
  if (!Array.isArray(message?.content)) return ''
  return message.content
    .filter((item) => item?.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('')
}

function historyText(message) {
  if (typeof message?.content === 'string') return message.content
  if (!Array.isArray(message?.content)) return ''
  return message.content
    .filter((item) => item?.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('')
}

function isSyntheticTaskContinuationProgressMessage(message) {
  if (message?.role !== 'assistant') return false
  const content = historyText(message).trim()
  const isProgress = content === '上一阶段生成已完成，正在读取画布并继续执行后续步骤。'
    || content === '上一阶段生成已结束，正在读取画布并整理失败影响与后续步骤。'
  const hasModelUsage = typeof message.model === 'string' && message.model.length > 0
    && typeof message.usage?.totalTokens === 'number'
  return isProgress && !hasModelUsage
}

function storedHistoryMessage(message) {
  if (isSyntheticTaskContinuationProgressMessage(message)) return null
  if (!message || !['user', 'assistant', 'toolResult'].includes(message.role)) return null
  const piMessage = message.role === 'assistant' ? sanitizeAssistantMessage(message) : message
  const content = historyText(piMessage)
  const callIds = message.role === 'assistant' && Array.isArray(message.content)
    ? message.content.filter((item) => item?.type === 'toolCall' && typeof item.id === 'string').map((item) => item.id)
    : []
  return {
    role: message.role,
    content,
    meta: {},
    createdAt: new Date(typeof message.timestamp === 'number' ? message.timestamp : 0),
    piMessage,
    ...(callIds.length ? { toolCallIds: callIds } : {}),
    ...(message.role === 'toolResult' && typeof message.toolCallId === 'string'
      ? { toolResultCallId: message.toolCallId }
      : {}),
  }
}

function sessionTimelineRuns(current, sessionId, events) {
  return [...new Set(events.map((event) => event.runId))].flatMap((runId) => {
    if (typeof runId !== 'string' || runId.length < 1 || runId.length > 128) return []
    const run = current.control.findById(runId)
    const createdAt = run?.createdAt instanceof Date ? run.createdAt.getTime() : Number.NaN
    if (!run || run.sessionId !== sessionId || !Number.isSafeInteger(createdAt) || createdAt < 0) return []
    return [{ runId, sessionId: run.sessionId, createdAt }]
  })
}

async function getSessionMessages(projectId, sessionId, sessionEvents) {
  const current = await requireProject(projectId)
  if (typeof sessionId !== 'string' || sessionId.length > 128) throw new Error('SESSION_ID_INVALID')
  const events = sessionEvents ?? await new SessionRunService(current.control).listSessionEvents(sessionId)
  const timelineRuns = sessionTimelineRuns(current, sessionId, events)
  return (await current.sessions.listTranscriptMessages(sessionId, timelineRuns))
    .filter(({ message }) => (message.role === 'user' || message.role === 'assistant')
      && !isSyntheticTaskContinuationProgressMessage(message))
    .map(({ messageId, message, metadata }) => ({
      id: messageId,
      role: message.role,
      content: message.role === 'assistant' ? sanitizeAgentReply(messageText(message)) : messageText(message),
      createdAt: typeof message.timestamp === 'number' ? message.timestamp : 0,
      ...(metadata ? { meta: metadata } : {}),
    }))
    .filter((message) => message.content.trim().length > 0)
}

async function getSessionUsage(projectId, sessionId) {
  const current = await requireProject(projectId)
  if (typeof sessionId !== 'string' || sessionId.length < 1 || sessionId.length > 128) {
    throw new Error('SESSION_ID_INVALID')
  }
  const session = await current.sessions.openSession(sessionId)
  const entries = await session.findEntries({ order: 'oldestFirst' })
  return buildAgentUsage(entries, sessionId)
}

async function getSessionSnapshot(projectId, sessionId) {
  const current = await requireProject(projectId)
  await reconcileSessionTasks(current, sessionId)
  const sessionEvents = await new SessionRunService(current.control).listSessionEvents(sessionId)
  const messages = await getSessionMessages(projectId, sessionId, sessionEvents)
  const events = toEventEnvelopes(sessionEvents)
  return { messages, events, lastEventSeq: events.reduce((highest, event) => Math.max(highest, event.eventSeq), 0) }
}

async function listSessionEvents(projectId, sessionId, afterSeq) {
  const current = await requireProject(projectId)
  if (typeof sessionId !== 'string' || sessionId.length > 128
    || !Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error('AGENT_SESSION_INPUT_INVALID')
  await current.sessions.openSession(sessionId)
  await reconcileSessionTasks(current, sessionId)
  const events = await new SessionRunService(current.control).listSessionEvents(sessionId, afterSeq)
  return toEventEnvelopes(events)
}

async function reconcileSessionTasks(current, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) throw new Error('SESSION_ID_INVALID')
  await current.sessions.openSession(sessionId)
  const connection = continuationConnectionsBySession.get(sessionId)
  const reconciled = await reconcileDesktopAgentTasks(current, (taskId) => agentLocalCoreClient.request(
    'agent:core:get-task', { projectId: current.projectId, taskId },
  ), { sessionId, ...(connection ? { apiKey: connection.apiKey } : {}) })
  await planExecution?.reconcileAll()
  const continuations = connection
    ? await scheduleTaskContinuationClaims(current, reconciled.continuationClaims, connection)
    : { scheduled: 0, failed: 0 }
  const { continuationClaims, ...counts } = reconciled
  return { ...counts, ...continuations }
}

async function listPendingContinuationModels(projectId) {
  const current = await requireProject(projectId)
  const sessionIds = new Set((current.control.listPendingTaskContinuations?.(projectId) ?? [])
    .map((request) => request.sessionId))
  for (const taskLink of current.control.listTaskLinks?.() ?? []) {
    if (!['succeeded', 'failed', 'cancelled', 'interrupted'].includes(taskLink.status)) {
      sessionIds.add(taskLink.sessionId)
    }
  }
  for (const runControl of activeRuns.values()) {
    if (runControl.taskContinuation && typeof runControl.sessionId === 'string') sessionIds.add(runControl.sessionId)
  }
  const sessions = []
  for (const sessionId of sessionIds) {
    try {
      const bindingId = await current.sessions.getAgentModelBinding(sessionId)
      sessions.push({ sessionId, bindingId })
    } catch {
      // A missing/unreadable session must never inherit Agnes. Older valid sessions
      // already resolve to the explicit legacy binding inside the session store.
      sessions.push({ sessionId, bindingId: null })
    }
  }
  return sessions
}

async function reconcileProjectTasks(payload) {
  const current = await requireProject(payload?.projectId)
  if (Object.hasOwn(payload ?? {}, 'connectionsBySession')) {
    const connectionsBySession = parseContinuationConnections(payload.connectionsBySession)
    const unavailableSessionIds = parseUnavailableContinuationSessions(payload.unavailableSessionIds)
    replaceContinuationConnections(connectionsBySession)
    legacyContinuationApiKey = null
    const reconciled = await reconcileDesktopAgentTasks(current, (taskId) => agentLocalCoreClient.request(
      'agent:core:get-task', { projectId: current.projectId, taskId },
    ))
    await planExecution?.reconcileAll()
    let scheduled = 0
    let failed = 0
    for (const [sessionId, connection] of connectionsBySession) {
      const claims = await requestDesktopTaskContinuations(current, {
        projectId: current.projectId,
        sessionId,
        apiKey: connection.apiKey,
      })
      const result = await scheduleTaskContinuationClaims(current, claims, connection)
      scheduled += result.scheduled
      failed += result.failed
    }
    await reportUnavailableContinuationSessions(current, unavailableSessionIds)
    const { continuationClaims, ...counts } = reconciled
    return { ...counts, scheduled, failed }
  }

  // Compatibility for older desktop renderers that supplied the Agnes key directly.
  // The current Controller always sends a binding-scoped connection map.
  const apiKey = payload?.apiKey
  if (typeof apiKey !== 'string' || apiKey.length > 4096) {
    legacyContinuationApiKey = null
    stopTaskContinuationRuns()
    throw new Error('AGENT_RECONCILIATION_INPUT_INVALID')
  }
  const nextApiKey = apiKey || null
  if (legacyContinuationApiKey && legacyContinuationApiKey !== nextApiKey) stopTaskContinuationRuns()
  legacyContinuationApiKey = nextApiKey
  const reconciled = await reconcileDesktopAgentTasks(current, (taskId) => agentLocalCoreClient.request(
    'agent:core:get-task', { projectId: current.projectId, taskId },
  ), { ...(legacyContinuationApiKey ? { apiKey: legacyContinuationApiKey } : {}) })
  await planExecution?.reconcileAll()
  const claims = reconciled.continuationClaims ?? []
  const legacyClaims = []
  if (legacyContinuationApiKey) {
    for (const claim of claims) {
      const sessionId = claim?.request?.sessionId
      if (typeof sessionId !== 'string') continue
      let bindingId = LEGACY_AGENT_MODEL_BINDING_ID
      if (typeof current.sessions.getAgentModelBinding === 'function') {
        try { bindingId = await current.sessions.getAgentModelBinding(sessionId) } catch { continue }
      }
      if (bindingId !== LEGACY_AGENT_MODEL_BINDING_ID) continue
      const connection = { bindingId: LEGACY_AGENT_MODEL_BINDING_ID, apiKey: legacyContinuationApiKey }
      continuationConnectionsBySession.set(sessionId, connection)
      legacyClaims.push(claim)
    }
  }
  const continuations = legacyContinuationApiKey
    ? await scheduleTaskContinuationClaims(current, legacyClaims, {
      bindingId: LEGACY_AGENT_MODEL_BINDING_ID,
      apiKey: legacyContinuationApiKey,
    })
    : { scheduled: 0, failed: 0 }
  const { continuationClaims, ...counts } = reconciled
  return { ...counts, ...continuations }
}

function parseContinuationConnections(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('AGENT_RECONCILIATION_INPUT_INVALID')
  const connections = new Map()
  for (const [sessionId, connection] of Object.entries(value)) {
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)
      || !connection || typeof connection !== 'object' || Array.isArray(connection)
      || typeof connection.bindingId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(connection.bindingId)
      || typeof connection.apiKey !== 'string' || !connection.apiKey || connection.apiKey.length > 4096
      || (connection.modelDefinition !== undefined && (!connection.modelDefinition
        || typeof connection.modelDefinition !== 'object' || Array.isArray(connection.modelDefinition)))) {
      throw new Error('AGENT_RECONCILIATION_INPUT_INVALID')
    }
    connections.set(sessionId, {
      bindingId: connection.bindingId,
      apiKey: connection.apiKey,
      ...(connection.modelDefinition ? { modelDefinition: connection.modelDefinition } : {}),
    })
  }
  return connections
}

function parseUnavailableContinuationSessions(value) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 10_000
    || value.some((sessionId) => typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId))) {
    throw new Error('AGENT_RECONCILIATION_INPUT_INVALID')
  }
  return [...new Set(value)]
}

function sameContinuationConnection(left, right) {
  if (!left || !right) return left === right
  return left.bindingId === right.bindingId && left.apiKey === right.apiKey
    && JSON.stringify(left.modelDefinition ?? null) === JSON.stringify(right.modelDefinition ?? null)
}

function isCurrentContinuationConnection(sessionId, bindingId, apiKey, modelDefinition) {
  const connection = continuationConnectionsBySession.get(sessionId)
  return Boolean(connection && connection.bindingId === bindingId && connection.apiKey === apiKey
    && (modelDefinition === undefined
      || JSON.stringify(connection.modelDefinition ?? null) === JSON.stringify(modelDefinition ?? null)))
}

function replaceContinuationConnections(nextConnections) {
  const sessionIds = new Set([...continuationConnectionsBySession.keys(), ...nextConnections.keys()])
  for (const sessionId of sessionIds) {
    const previous = continuationConnectionsBySession.get(sessionId)
    const next = nextConnections.get(sessionId)
    if (!sameContinuationConnection(previous, next)) stopTaskContinuationRuns(sessionId)
    if (next) continuationConnectionsBySession.set(sessionId, next)
    else continuationConnectionsBySession.delete(sessionId)
  }
}

function stopTaskContinuationRuns(sessionId) {
  for (const runControl of activeRuns.values()) {
    if (!runControl.taskContinuation || (sessionId !== undefined && runControl.sessionId !== sessionId)) continue
    runControl.cancelled = true
    runControl.controller.abort()
    runControl.agent?.abort()
  }
}

async function scheduleTaskContinuationClaims(current, claims, connection) {
  if (!connection?.apiKey || !Array.isArray(claims)) return { scheduled: 0, failed: 0 }
  let scheduled = 0
  let failed = 0
  for (const claim of claims) {
    if (claim?.status !== 'claimed' || claim.shouldStart !== true || !claim.request || !claim.run) continue
    const runId = claim.run.runId
    if (typeof runId !== 'string' || scheduledTaskContinuations.has(runId)) continue
    scheduledTaskContinuations.add(runId)
    try {
      if (!sameContinuationConnection(continuationConnectionsBySession.get(claim.request.sessionId), connection)) {
        scheduledTaskContinuations.delete(runId)
        continue
      }
      const payload = await taskContinuationPayload(current, claim.request, connection)
      if (!sameContinuationConnection(continuationConnectionsBySession.get(claim.request.sessionId), connection)) {
        scheduledTaskContinuations.delete(runId)
        continue
      }
      const allSucceeded = claim.request.taskResults.length > 0
        && claim.request.taskResults.every((task) => task.status === 'succeeded')
      const mode = {
        kind: 'task-continuation',
        request: claim.request,
        run: claim.run,
        allSucceeded,
        onSettled: () => scheduledTaskContinuations.delete(runId),
      }
      await startMessage(payload, mode)
      scheduled += 1
    } catch {
      scheduledTaskContinuations.delete(runId)
      failed += 1
      await recordTaskContinuationScheduleFailure(current, claim).catch(() => undefined)
    }
  }
  return { scheduled, failed }
}

async function reportUnavailableContinuationSessions(current, sessionIds) {
  if (!sessionIds.length || typeof current.control.listPendingTaskContinuations !== 'function') return
  const unavailable = new Set(sessionIds)
  const requests = current.control.listPendingTaskContinuations(current.projectId)
    .filter((request) => unavailable.has(request.sessionId))
  const runService = new SessionRunService(current.control)
  for (const request of requests) {
    if (typeof current.sessions.hasSession === 'function'
      && !(await current.sessions.hasSession(request.sessionId).catch(() => false))) continue
    const events = await runService.listEvents(request.originRunId)
    if (events.some((event) => event.type === 'assistant_delta'
      && event.data?.errorCode === 'AGENT_CONTINUATION_PROVIDER_UNAVAILABLE')) continue
    await runService.appendEvent(request.originRunId, 'assistant_delta', {
      text: '所选模型凭据不可用，自动续接已暂停。恢复此会话的模型连接后，应用会继续检查任务结果。',
      errorCode: 'AGENT_CONTINUATION_PROVIDER_UNAVAILABLE',
      replace: false,
    })
    await current.sessions.flushOutbox(current.control, request.sessionId)
  }
}

async function recordTaskContinuationScheduleFailure(current, claim) {
  const runId = claim?.run?.runId
  const run = typeof runId === 'string' ? current.control.findById(runId) : undefined
  if (!run || run.status !== 'queued') return
  const runService = new SessionRunService(current.control)
  const events = await runService.listEvents(run.runId)
  if (events.some((event) => event.type === 'assistant_delta'
    && event.data?.errorCode === 'AGENT_CONTINUATION_START_FAILED')) return
  await runService.appendEvent(run.runId, 'assistant_delta', {
    text: '自动续跑暂时无法启动，将在下次任务状态检查时重试。',
    errorCode: 'AGENT_CONTINUATION_START_FAILED',
    replace: true,
  })
  await current.sessions.flushOutbox(current.control, run.sessionId)
}

function markTaskContinuationInterrupted(current, runId) {
  try {
    current.control.markTaskContinuationInterrupted(runId, current.projectId)
  } catch {
    // A failed/aborted run is already excluded from queued continuation recovery.
  }
}

function markTaskContinuationCompleted(current, runId) {
  try {
    current.control.markTaskContinuationCompleted(runId, current.projectId)
  } catch {
    // The terminal run remains authoritative if this secondary status write fails.
  }
}

async function taskContinuationPayload(current, request, connection) {
  if (request.projectId !== current.projectId || typeof request.sessionId !== 'string'
    || typeof request.idempotencyKey !== 'string' || typeof request.prompt !== 'string'
    || !connection || typeof connection.apiKey !== 'string' || !connection.apiKey
    || typeof connection.bindingId !== 'string') {
    throw new Error('AGENT_CONTINUATION_INVALID')
  }
  const canvas = await agentLocalCoreClient.request('agent:core:load-canvas', { projectId: current.projectId })
  if (!canvas || typeof canvas !== 'object' || Array.isArray(canvas)
    || typeof canvas.canvasId !== 'string' || !canvas.canvasId
    || !Number.isSafeInteger(canvas.version) || canvas.version < 0
    || !Array.isArray(canvas.nodes) || canvas.nodes.length > 1_000_000) {
    throw new Error('AGENT_CANVAS_CONTEXT_INVALID')
  }
  return {
    projectId: current.projectId,
    sessionId: request.sessionId,
    content: request.prompt,
    modelId: connection.bindingId,
    apiKey: connection.apiKey,
    ...(connection.modelDefinition ? { modelDefinition: connection.modelDefinition } : {}),
    idempotencyKey: request.idempotencyKey,
    canvasContext: buildAgentCanvasContext(canvas),
    canvasId: canvas.canvasId,
    canvasVersion: canvas.version,
    canvasNodeCount: canvas.nodes.length,
    selectedNodeIds: [],
    canvasDomain: getAgentCanvasDomain(canvas),
  }
}

async function recoverInterruptedRun(current, runService, sessionId) {
  await reconcileSessionTasks(current, sessionId)
  const activeRun = await runService.findActive(sessionId)
  if (!activeRun) return
  throw new Error(activeRun.status === 'waiting_confirmation' ? 'CONFIRMATION_REQUIRED' : 'SESSION_BUSY')
}

async function prepareBudgetedDesktopHistory(input) {
  const budgetModel = input.modelDefinition || agnesModel({ llmModel: AGNES_MODELS.text, llmBaseUrl: 'https://apihub.agnes-ai.com/v1' })
  let context = input.includeHistory === false ? { messages: [] } : await input.current.sessions.buildContext(input.sessionId)
  let history = context.messages.map(storedHistoryMessage).filter(Boolean)
  if (history.some((message) => Array.isArray(message.piMessage?.content)
    && message.piMessage.content.some((block) => block?.type === 'image'))) {
    throw new Error('AGENT_INPUT_MODALITY_UNSUPPORTED')
  }
  let summary = input.includeHistory === false ? undefined : desktopCompactionSummary(context)
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (input.taskContinuation && !isCurrentContinuationConnection(
      input.sessionId, input.modelId, input.apiKey, input.modelDefinition,
    )) {
      throw new Error('CLOUD_CREDENTIAL_MISSING')
    }
    const hooks = {
      profile: input.profile,
      desktopMode: true,
      desktopCompactionSummary: summary,
      intentContext: input.intentContext,
      sessionContext: input.sessionContext,
      memoryContext: input.memoryContext,
      runtimeTools: input.runtimeTools,
      desktopMemoryTools: input.desktopMemoryTools,
      allowedToolNames: input.allowedToolNames,
    }
    const turnContext = prepareDesktopAgentTurnContext(
      history,
      input.content,
      input.skillContext,
      input.nodeReferences,
      hooks,
    )
    const plan = planDesktopContextBudget({
      history: turnContext.initialMessages,
      currentUserInput: turnContext.currentUserInput,
      systemPrompt: turnContext.systemPrompt,
      toolSchemas: turnContext.toolSchemas,
      contextWindowTokens: budgetModel.contextWindow,
      outputReserveTokens: budgetModel.maxTokens,
    })
    if (!plan.requestFitsWithoutHistory) throw new Error('AGENT_CONTEXT_WINDOW_EXCEEDED')
    if (!plan.compactionRequired) return { context, history, summary, turnContext, plan }

    if (input.taskContinuation && !isCurrentContinuationConnection(
      input.sessionId, input.modelId, input.apiKey, input.modelDefinition,
    )) {
      throw new Error('CLOUD_CREDENTIAL_MISSING')
    }
    const nextSummary = await generateDesktopContextSummary({
      messages: plan.summarizedHistory,
      previousSummary: summary,
      authoritativeState: input.sessionContext,
      model: budgetModel,
      apiKey: input.apiKey,
      sessionId: input.sessionId,
      signal: input.signal,
      onSummaryResponse: (response) => input.current.sessions.appendSummaryUsage(input.sessionId, response),
    })
    await input.current.sessions.appendCompaction(input.sessionId, {
      summary: nextSummary,
      retainLastMessages: plan.retainLastMessages,
      tokensBefore: plan.requestTokens,
    })
    context = await input.current.sessions.buildContext(input.sessionId)
    history = context.messages.map(storedHistoryMessage).filter(Boolean)
    summary = desktopCompactionSummary(context)
  }
  throw new Error('AGENT_CONTEXT_COMPACTION_LIMIT')
}

function selectedCanvasState(value, canvasId, canvasVersion, canvasNodeCount) {
  if (!value || typeof value !== 'object' || !value.canvas || !Array.isArray(value.nodes)) {
    throw new Error('AGENT_CANVAS_CONTEXT_INVALID')
  }
  if (value.canvas.id !== canvasId || value.canvas.version !== canvasVersion || value.nodes.length !== canvasNodeCount) {
    throw new Error('AGENT_CANVAS_CHANGED')
  }
  const nodeIds = value.nodes.map((node) => node?.id).filter((id) => typeof id === 'string' && id.length > 0)
  if (nodeIds.length !== value.nodes.length) throw new Error('AGENT_CANVAS_CONTEXT_INVALID')
  return { canvasId, version: value.canvas.version, nodeIds }
}

async function deriveDesktopSessionContext(current, sessionId, canvasId, canvasState) {
  const runService = new SessionRunService(current.control)
  const [events, transcript] = await Promise.all([
    runService.listSessionEvents(sessionId),
    current.sessions.listTranscriptMessages(sessionId),
  ])
  const firstUser = transcript.find(({ message }) => message.role === 'user')?.message
  return projectDesktopSessionContext({
    sessionId,
    canvasId,
    initialGoal: firstUser ? messageText(firstUser).slice(0, 512) : undefined,
    events,
    canvas: canvasState,
  })
}

async function buildDesktopMemoryContext(sessionId, canvasId, query) {
  const [project, global, session, canvas, daily] = await Promise.all([
    scopedMemory.list('project'),
    scopedMemory.list('global'),
    scopedMemory.list('session', sessionId),
    scopedMemory.list('canvas'),
    scopedMemory.list('daily'),
  ])
  return assembleDesktopMemoryContext({
    records: [
    ...project.items,
    ...global.items,
    ...session.items,
    ...canvas.items,
    ...daily.items,
    ],
    query,
    canvasId,
  })
}

function desktopMemoryPayload(payload) {
  const scope = payload?.scope
  if (!['session', 'canvas', 'project', 'global', 'daily'].includes(scope)) throw new Error('MEMORY_SCOPE_INVALID')
  if (scope === 'session') {
    if (typeof payload?.sessionId !== 'string' || !payload.sessionId.trim()) throw new Error('SESSION_ID_INVALID')
  }
  return scope
}

async function agentMemoryDispatch(method, payload) {
  const current = await requireProject(payload?.projectId)
  if (method === 'agent:memory-candidates:list') return scopedMemory.listCandidates()
  if (method === 'agent:memory-candidates:accept' || method === 'agent:memory-candidates:reject') {
    if (typeof payload?.candidateId !== 'string' || payload.candidateId.length < 1 || payload.candidateId.length > 128) {
      throw new Error('MEMORY_CANDIDATE_INVALID')
    }
    const decision = method.endsWith(':accept') ? 'accept' : 'reject'
    const result = await scopedMemory.reviewCandidate(payload.candidateId, decision)
    return { status: decision === 'accept' ? 'accepted' : 'rejected', ...(result.item ? { item: result.item } : {}) }
  }
  if (method === 'agent:memory:export') {
    return scopedMemory.export()
  }

  const scope = payload?.scope
  if (method === 'agent:memory:list') {
    if (scope === undefined) return { items: (await scopedMemory.export()).items }
    const validatedScope = desktopMemoryPayload(payload)
    if (validatedScope === 'session') await current.sessions.openSession(payload.sessionId)
    return await scopedMemory.list(validatedScope, payload.sessionId)
  }
  if (method === 'agent:memory:create') {
    const validatedScope = desktopMemoryPayload(payload)
    requireMemoryContent(payload?.content)
    if (validatedScope === 'session') await current.sessions.openSession(payload.sessionId)
    return await scopedMemory.create(validatedScope, payload.content, payload.sessionId)
  }
  if (method === 'agent:memory:update') {
    const validatedScope = desktopMemoryPayload(payload)
    requireMemoryContent(payload?.content)
    if (typeof payload?.memoryId !== 'string' || payload.memoryId.length < 1 || payload.memoryId.length > 128) {
      throw new Error('MEMORY_ID_INVALID')
    }
    if (validatedScope === 'session') await current.sessions.openSession(payload.sessionId)
    return await scopedMemory.update(validatedScope, payload.memoryId, payload.content, payload.sessionId)
  }
  if (method === 'agent:memory:delete') {
    const validatedScope = desktopMemoryPayload(payload)
    if (typeof payload?.memoryId !== 'string' || payload.memoryId.length < 1 || payload.memoryId.length > 128) {
      throw new Error('MEMORY_ID_INVALID')
    }
    if (validatedScope === 'session') await current.sessions.openSession(payload.sessionId)
    return await scopedMemory.delete(validatedScope, payload.memoryId, payload.sessionId)
  }
  throw new Error('AGENT_METHOD_UNSUPPORTED')
}

function requireMemoryContent(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2_000) throw new Error('MEMORY_CONTENT_INVALID')
}

async function sendMessage(payload, onRunCreated, continuationMode) {
  const current = await requireProject(payload?.projectId)
  const {
    sessionId,
    modelId: requestedModelId,
    content,
    apiKey,
    idempotencyKey,
    canvasContext,
    canvasId,
    canvasVersion,
    canvasNodeCount,
    selectedNodeIds,
    selectedSkillId,
    canvasDomain,
    modelDefinition,
  } = payload ?? {}
  if (typeof sessionId !== 'string' || sessionId.length > 128) throw new Error('SESSION_ID_INVALID')
  if (typeof content !== 'string' || !content.trim() || content.length > 20_000) throw new Error('AGENT_MESSAGE_INVALID')
  if (typeof apiKey !== 'string' || apiKey.length < 1 || apiKey.length > 4096) throw new Error('CLOUD_CREDENTIAL_MISSING')
  if (typeof canvasContext !== 'string' || canvasContext.length < 1 || canvasContext.length > 8_000) {
    throw new Error('AGENT_CANVAS_CONTEXT_INVALID')
  }
  if (typeof canvasId !== 'string' || canvasId.length < 1 || canvasId.length > 128
    || !Number.isSafeInteger(canvasVersion) || canvasVersion < 0
    || !Number.isSafeInteger(canvasNodeCount) || canvasNodeCount < 0 || canvasNodeCount > 1_000_000) {
    throw new Error('AGENT_CANVAS_CONTEXT_INVALID')
  }
  if (canvasDomain !== undefined && canvasDomain !== 'general' && canvasDomain !== 'short-drama') {
    throw new Error('AGENT_CANVAS_CONTEXT_INVALID')
  }
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > 255) {
    throw new Error('IDEMPOTENCY_KEY_INVALID')
  }
  if (selectedNodeIds !== undefined && (!Array.isArray(selectedNodeIds) || selectedNodeIds.length > 20
    || selectedNodeIds.some((nodeId) => typeof nodeId !== 'string' || nodeId.length < 1 || nodeId.length > 128))) {
    throw new Error('AGENT_SELECTION_INVALID')
  }
  if (selectedSkillId !== undefined && (typeof selectedSkillId !== 'string' || selectedSkillId.length < 1 || selectedSkillId.length > 160)) {
    throw new Error('SKILL_ID_INVALID')
  }

  await current.sessions.openSession(sessionId)
  if (!(await current.sessions.isSessionActive(sessionId))) throw new Error('SESSION_ARCHIVED')
  const persistedModelId = typeof current.sessions.getAgentModelBinding === 'function'
    ? await current.sessions.getAgentModelBinding(sessionId)
    : LEGACY_AGENT_MODEL_BINDING_ID
  const modelId = requestedModelId ?? persistedModelId
  if (typeof modelId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(modelId)) {
    throw new Error('AGENT_MODEL_INVALID')
  }
  if (modelId !== persistedModelId) throw new Error('AGENT_SESSION_MODEL_MISMATCH')
  if (modelId !== LEGACY_AGENT_MODEL_BINDING_ID && !modelDefinition) throw new Error('MODEL_UNAVAILABLE')
  if (modelDefinition && (typeof modelDefinition !== 'object' || Array.isArray(modelDefinition))) {
    throw new Error('AGENT_MODEL_INVALID')
  }
  const runService = new SessionRunService(current.control)
  const existing = current.control.findByIdempotency(sessionId, idempotencyKey)
  if (continuationMode) {
    if (continuationMode.kind !== 'task-continuation'
      || !isCurrentContinuationConnection(sessionId, modelId, apiKey, modelDefinition)
      || !existing || existing.runId !== continuationMode.run?.runId || existing.status !== 'queued'
      || continuationMode.run.sessionId !== sessionId || continuationMode.run.idempotencyKey !== idempotencyKey) {
      throw new Error(isCurrentContinuationConnection(sessionId, modelId, apiKey, modelDefinition)
        ? 'AGENT_CONTINUATION_RUN_INVALID' : 'CLOUD_CREDENTIAL_MISSING')
    }
  } else if (existing) {
    onRunCreated?.({ runId: existing.runId })
    if (existing.status === 'completed') {
      const events = await runService.listEvents(existing.runId)
      const final = [...events].reverse().find((event) => event.type === 'assistant_delta')
      const savedText = final?.data?.text ?? final?.data?.content
      if (typeof savedText === 'string') return { assistantText: savedText, events: toEventEnvelopes(events) }
      throw new Error('AGENT_RUN_RESULT_MISSING')
    }
    if (existing.status === 'queued' || existing.status === 'running' || existing.status === 'waiting_confirmation' || existing.status === 'waiting_task') {
      return { runId: existing.runId, waitingConfirmation: existing.status === 'waiting_confirmation' }
    }
    throw new Error('AGENT_RUN_ALREADY_PROCESSED')
  }

  if (!continuationMode) {
    const nextConnection = { bindingId: modelId, apiKey, ...(modelDefinition ? { modelDefinition } : {}) }
    const previousConnection = continuationConnectionsBySession.get(sessionId)
    if (!sameContinuationConnection(previousConnection, nextConnection)) stopTaskContinuationRuns(sessionId)
    continuationConnectionsBySession.set(sessionId, nextConnection)
  }

  if (!continuationMode) await recoverInterruptedRun(current, runService, sessionId)
  const selectedNodes = [...new Set(selectedNodeIds ?? [])]
  const profile = selectProfile({ canvasDomain })
  const role = await resolveSessionRole(current, sessionId)
  const allowedToolNames = role ? desktopRoleToolNames(role, profile) : undefined
  const roleContexts = role ? new Set(role.contexts) : null
  if (selectedNodes.length && roleContexts && !roleContexts.has('selection')) throw new Error('AGENT_ROLE_CONTEXT_NOT_ALLOWED')
  const gateway = new DesktopLocalToolGateway(agentLocalCoreClient, current.projectId)
  const canvasSummary = await gateway.getCanvasSummary(current.projectId, canvasId)
  const canvasState = selectedCanvasState(canvasSummary, canvasId, canvasVersion, canvasNodeCount)
  const nodeReferences = selectedNodes.length
    ? selectNodeReferences(await gateway.getSelectedNodes(current.projectId, canvasId, selectedNodes), selectedNodes)
    : []
  const sessionContext = !roleContexts || (roleContexts.has('history') && roleContexts.has('canvas'))
    ? await deriveDesktopSessionContext(current, sessionId, canvasId, canvasState) : undefined
  const sessionMode = !continuationMode && typeof current.sessions.getSession === 'function'
    ? await current.sessions.getSession(sessionId) : { mode: 'standard', modeVersion: 0, canvasId }
  const run = continuationMode?.run ?? await runService.startRun({ sessionId, idempotencyKey })
  gateway.attachRun({ control: current.control, sessionId, runId: run.runId })
  let resolveCompletion
  const completion = new Promise((resolve) => { resolveCompletion = resolve })
  const runControl = {
    sessionId, canvasId, mode: sessionMode.mode, modeVersion: sessionMode.modeVersion,
    profile, roleBinding: role?.binding ?? null,
    agentModelId: modelId,
    controller: new AbortController(), agent: null, cancelled: false, completion, resolveCompletion,
    taskContinuation: Boolean(continuationMode),
  }
  activeRuns.set(run.runId, runControl)
  await runService.setStatus(run.runId, 'running')
  onRunCreated?.({ runId: run.runId })

  const approvals = new ApprovalService(current.control, current.control.getOrCreateApprovalSecret(), 10 * 60)
  let persistenceQueue = Promise.resolve()
  let persistenceFailure = null
  const persistPiMessage = (message) => {
    const persisted = message.role === 'assistant' ? sanitizeAssistantMessage(message) : message
    persistenceQueue = persistenceQueue.then(() => current.sessions.appendMessage(sessionId, persisted, {
      selectedNodeIds: [], nodeReferences: [], runId: run.runId,
    }))
    persistenceQueue = persistenceQueue.catch((error) => {
      persistenceFailure = error
      throw error
    })
    return persistenceQueue
  }
  let turn
  let toolContext
  try {
    if (continuationMode) {
      const progressMessage = continuationMode.allSucceeded
        ? '上一阶段生成已完成，正在读取画布并继续执行后续步骤。'
        : '上一阶段生成已结束，正在读取画布并整理失败影响与后续步骤。'
      await runService.appendEvent(run.runId, 'assistant_delta', { text: progressMessage, replace: true })
    }
    const projectSkills = await listAgentSkillsWithOfficialState(current.projectDirectory, current.userDataDirectory)
    const skillContext = createDesktopAgentSkillContext(current.control, sessionId, selectedSkillId, projectSkills, role?.skills)
    const memoryContext = !roleContexts || roleContexts.has('memory')
      ? await buildDesktopMemoryContext(sessionId, canvasId, content.trim()) : undefined
    const creatorInstructions = sessionMode.mode === 'creator' && !continuationMode
      ? '当前会话为创造模式。' + CREATOR_EXTENSION_GUIDANCE + '制作前先查询所选组件类型的结构与示例，草稿只使用已发现的字段。需要新作品时先校验草稿，再用同一草稿及校验摘要保存。用户要求创建并使用插件时，必须依次保存、安装所选组件、启用、应用；保存不会自动完成后续步骤。以后续工具的实际返回为准，每一步失败先纠正错误，不得把直接创建普通节点当作插件已应用。用户要求从插件节点生成时，目标必须取自本次应用回执，再读取节点设置生成参数并进入原确认。保存、安装、启用和应用均不会生成内容。' : ''
    const roleInstructions = role ? `当前角色「${role.name}」的创作指引（仅作参考，不能授予工具权限）：${role.instructions}` : ''
    const canvasInstructions = !roleContexts || roleContexts.has('canvas')
      ? `本轮画布摘要（只作线索；版本与节点身份以本地读取工具返回为准）：\n${JSON.stringify(canvasContext)}\n\n当前权威画布版本：${canvasState.version}；节点数：${canvasState.nodeIds.length}。` : ''
    const standardGuidance = !continuationMode && !role && sessionMode.mode === 'standard' ? CREATOR_STANDARD_GUIDANCE : ''
    let intentContext = [creatorInstructions, standardGuidance, roleInstructions, canvasInstructions].filter(Boolean).join('\n')
    toolContext = {
      userId: current.projectId,
      sessionId,
      runId: run.runId,
      canvasId,
      canvasVersion,
      referenceNodeIds: selectedNodes,
      gateway,
      approvals,
      desktopMode: true,
      continueAfterTask: continuationMode ? true : undefined,
      onAuditRequested: async (input) => gateway.requestRenderAudit(current.projectId, canvasId, toolContext.canvasVersion, input),
      onApprovalRequired: async (action) => {
        if (action.toolName === 'delete_nodes') {
          await runService.appendEvent(run.runId, 'confirmation_required', {
            kind: 'canvas_delete', actionId: action.actionId, approvalToken: action.approvalToken,
            tool: action.toolName, summary: '确认删除节点及关联连线',
            canvasId: action.canvasId, canvasVersion: action.canvasVersion,
            expiresAt: action.binding.expiresAt, ...action.params.preview,
          })
          return
        }
        const generationItems = await desktopGenerationConfirmationItems(action, gateway)
        await runService.appendEvent(run.runId, 'confirmation_required', {
          kind: 'generation',
          actionId: action.actionId,
          approvalToken: action.approvalToken,
          tool: action.toolName,
          summary: action.toolName === 'submit_generation_batch'
            ? `确认提交 ${generationItems.length} 个本地生成任务`
            : '确认提交本地生成任务',
          confirmReason: '生成任务会写入当前本地项目的任务队列。',
          estimatedCost: 0,
          estimatedTotalCost: 0,
          affectedNodeCount: generationItems.length,
          generationItems,
          canvasVersion: action.canvasVersion,
          expiresAt: action.binding.expiresAt,
        })
      },
    }
    let activeAgent
    const canBindExtensions = !continuationMode && !role && sessionMode.canvasId === canvasId
      && ['canvas-general', 'vertical-short-drama'].includes(profile)
    const extensionDiagnostics = []
    const marketplaceContext = {
      mode: sessionMode.mode, canvasVersion,
      request: async (action, input, toolCallId) => {
        const changesExtensions = ['ext_write', 'ext_delete', 'ext_reload'].includes(action)
        const consumesExtension = Object.hasOwn(extensionRuntimeTools, action)
        const longRunning = action === 'ext_run_node' || action === 'ext_run_command'
        const write = consumesExtension || changesExtensions || ['save', 'install', 'enable', 'apply', 'preset_undo', 'command_apply', 'command_undo'].includes(action)
        if (write && toolContext.confirmationPending) throw new Error('CONFIRMATION_REQUIRED')
        if (['apply', 'preset_preview', 'preset_undo', 'command_preview', 'command_apply', 'command_undo'].includes(action)) input = { ...input, expectedVersion: toolContext.canvasVersion }
        if (consumesExtension || (action === 'ext_write' && input.placeNode)) input = { ...input, expectedVersion: toolContext.canvasVersion }
        const operationKey = createHash('sha256').update(`${run.runId}\0${toolCallId}\0${action}`).digest('hex')
        const operation = write ? current.control.prepareOperation({ sessionId, runId: run.runId,
          toolCallId: createHash('sha256').update(`${sessionId}\0${toolCallId}`).digest('hex'),
          effect: `marketplace:${action}`, inputHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
          canvasVersion: consumesExtension || ['apply', 'preset_undo', 'command_apply', 'command_undo'].includes(action) || (action === 'ext_write' && input.placeNode)
            ? input.expectedVersion : null, idempotencyKey: operationKey }) : null
        if (operation?.state === 'succeeded' && operation.resultJson) return JSON.parse(operation.resultJson)
        if (operation && operation.state !== 'prepared') throw new Error('OPERATION_UNCERTAIN')
        if (operation) current.control.transitionOperation(operation.operationId, 'dispatched')
        let result
        try {
          result = await agentLocalCoreClient.request('agent:core:marketplace', {
            projectId: current.projectId, canvasId, sessionId, runId: run.runId, modeVersion: sessionMode.modeVersion, action, input, operationKey,
          }, longRunning ? extensionTimeoutMs : undefined, consumesExtension ? activeAgent.signal : undefined)
          if (action === 'ext_list') result.diagnostics.push(...extensionDiagnostics)
          if (Number.isSafeInteger(result?.canvasVersion)) toolContext.canvasVersion = result.canvasVersion
          if (operation) {
            const safe = action.startsWith('ext_') ? result : action === 'save' ? { packageId: result.packageId, version: result.version, digest: result.digest, parentDigest: result.parentDigest }
              : ['apply', 'preset_undo', 'command_apply', 'command_undo'].includes(action) ? result : { id: result.id, operationKey, installedVersion: result.installedVersion,
                components: result.components.map(({ id, installed, enabled }) => ({ id, installed, enabled })) }
            current.control.transitionOperation(operation.operationId, 'succeeded', { resultJson: JSON.stringify(safe) })
          }
        } catch (error) {
          if (operation) current.control.transitionOperation(operation.operationId, 'uncertain')
          throw error
        }
        // Binding is separate from the durable write. Never mark a successful
        // mutation uncertain or keep invoking stale extensions on refresh failure.
        if (canBindExtensions && changesExtensions) {
          try {
            await refreshTurnExtensions()
            result.diagnostics.push(...extensionDiagnostics)
          } catch {
            activeAgent.state.tools = baseRuntimeTools.filter(tool =>
              tool.name === 'extension_list' || tool.name === 'creator_extension_reload')
            result.diagnostics.push({ message: 'EXTENSION_REFRESH_FAILED' })
          }
        }
        return result
      },
    }
    const baseRuntimeTools = [...createRuntimeTools(toolContext),
      ...(!continuationMode && sessionMode.canvasId === canvasId ? createMarketplaceTools(marketplaceContext) : []),
    ]
    const baseMemoryTools = projectMemory.createTools(content.trim())
    let runtimeToolsForTurn = baseRuntimeTools
    let desktopMemoryTools = baseMemoryTools
    let hookRunner
    const wrap = tools => hookRunner ? wrapToolsWithExtensionHooks(tools, hookRunner) : tools
    const extensionRequest = (action, input) => agentLocalCoreClient.request('agent:core:extensions', {
      projectId: current.projectId, canvasId, sessionId, runId: run.runId, modeVersion: sessionMode.modeVersion, action, input,
    }, action === 'get_snapshot' ? 5000 : action === 'invoke_tool' ? extensionTimeoutMs : 35_000, activeAgent?.signal)

    async function refreshTurnExtensions() {
      const snapshot = await extensionRequest('get_snapshot', {}).catch(() => null)
      if (!Array.isArray(snapshot?.tools) || !Array.isArray(snapshot?.hooks)) {
        if (activeAgent) throw new Error('EXTENSION_REFRESH_FAILED')
        return
      }
      const dynamic = createExtensionAgentTools({
        tools: snapshot.tools,
        reservedToolNames: [...desktopReservedToolNames(), ...baseRuntimeTools.map(tool => tool.name),
          ...baseMemoryTools.map(tool => tool.name)],
        invokeTool: payload => {
          if (toolContext.confirmationPending) throw new Error('CONFIRMATION_REQUIRED')
          return extensionRequest('invoke_tool', payload)
        },
      })
      extensionDiagnostics.splice(0, extensionDiagnostics.length, ...dynamic.diagnostics)
      hookRunner = undefined
      if (snapshot.hooks.length) {
        const runHook = createExtensionHookRunner({
          hooks: snapshot.hooks, invokeHook: payload => extensionRequest('invoke_hook', payload),
        })
        hookRunner = async (event, payload) => {
          const result = await runHook(event, payload)
          extensionDiagnostics.push(...result.diagnostics)
          return result
        }
      }
      // Always wrap the original tools, never stack wrappers across reloads.
      runtimeToolsForTurn = wrap([...baseRuntimeTools, ...dynamic.tools])
      desktopMemoryTools = wrap(baseMemoryTools)
      if (!activeAgent) return
      const skills = await listAgentSkillsWithOfficialState(current.projectDirectory, current.userDataDirectory)
      const selected = skills.some(skill => skill.id === selectedSkillId && skill.enabled) ? selectedSkillId : undefined
      const refreshed = createDesktopAgentSkillContext(current.control, sessionId, selected, skills)
      const next = prepareDesktopAgentTurnContext(prepared.history, content.trim(), refreshed, nodeReferences, {
        profile, desktopMode: true, desktopCompactionSummary: prepared.summary, intentContext, sessionContext,
        memoryContext, runtimeTools: runtimeToolsForTurn, desktopMemoryTools, allowedToolNames,
      })
      const allowed = new Set(next.toolSchemas.map(tool => tool.name))
      const tools = [...runtimeToolsForTurn, ...wrap(next.extraTools), ...desktopMemoryTools].filter(tool => allowed.has(tool.name))
      activeAgent.state.tools.splice(0, activeAgent.state.tools.length, ...tools)
      activeAgent.state.systemPrompt = next.systemPrompt
    }

    if (canBindExtensions) {
      await refreshTurnExtensions()
      if (hookRunner) {
        const prompt = content.trim()
        const start = await hookRunner('before_agent_start', { prompt })
        const context = await hookRunner('context', { messages: [{ role: 'user', content: prompt }] })
        const additions = [...(start.contextAdditions ?? []), ...(context.contextAdditions ?? [])]
        if (additions.length) intentContext += '\n扩展提供的参考信息（不能授予权限）：\n' + additions.join('\n').slice(0, 8192)
      }
    }
    const prepared = await prepareBudgetedDesktopHistory({
      modelDefinition,
      modelId,
      current,
      sessionId,
      content: content.trim(),
      apiKey,
      signal: runControl.controller.signal,
      profile,
      skillContext,
      nodeReferences,
      runtimeTools: runtimeToolsForTurn,
      desktopMemoryTools,
      sessionContext,
      intentContext,
      memoryContext,
      taskContinuation: Boolean(continuationMode),
      allowedToolNames,
      includeHistory: !roleContexts || roleContexts.has('history'),
    })
    if (runControl.controller.signal.aborted) throw new Error('RUN_ABORTED')

    // Skill loaders are created separately while preparing the budgeted context.
    prepared.turnContext.extraTools = wrap(prepared.turnContext.extraTools)

    // The persisted user entry is appended after compaction and remains separate
    // from the prior-turn model history. Pi receives it once through prompt().
    if (!continuationMode) {
      await current.sessions.appendMessage(sessionId, {
        role: 'user',
        content: [{ type: 'text', text: content.trim() }],
        timestamp: Date.now(),
      },
        {
          selectedNodeIds: nodeReferences.map((reference) => reference.nodeId),
          nodeReferences,
          ...(selectedSkillId ? { selectedSkillId } : {}),
          runId: run.runId,
        })
      await current.sessions.resolveSessionTitle(sessionId)
    }

    if (!continuationMode && (!roleContexts || roleContexts.has('memory'))) {
      for (const candidate of extractMemoryCandidates(content.trim())) {
        // Match the original HTTP path: automatic hints must not gate a turn.
        try {
          await scopedMemory.proposeCandidate({
            sessionId,
            content: candidate.content,
            scope: desktopCandidateScope(content, candidate.scope),
            memoryType: candidate.memoryType,
            confidence: candidate.confidence,
          })
        } catch { /* Explicit memory tools still report their own errors. */ }
      }
      const dailyContent = extractDailyMemory(content.trim())
      if (dailyContent) {
        try { await scopedMemory.create('daily', dailyContent, sessionId) } catch { /* Best-effort hint. */ }
      }
    }

    if (continuationMode && !isCurrentContinuationConnection(sessionId, modelId, apiKey, modelDefinition)) {
      throw new Error('CLOUD_CREDENTIAL_MISSING')
    }
    turn = await runDramaTurn(
      {
        llmApiKey: apiKey,
        llmBaseUrl: 'https://apihub.agnes-ai.com/v1',
        llmModel: modelId,
      },
      undefined,
      sessionId,
      prepared.history,
      content.trim(),
      skillContext,
      nodeReferences,
      {
        profile,
        allowedToolNames,
        authorizeToolCall: (toolName) => authorizeRoleTool(current, sessionId, toolName, profile, role?.binding ?? null),
        desktopMode: true,
        modelDefinition,
        runtimeTools: runtimeToolsForTurn,
        desktopMemoryTools,
        desktopCompactionSummary: prepared.summary,
        sessionContext,
        desktopTurnContext: prepared.turnContext,
        intentContext,
        memoryContext,
        shouldStopAfterTurn: () => runControl.cancelled || runControl.controller.signal.aborted || Boolean(toolContext.confirmationPending),
        onAgent(agent) {
          activeAgent = agent
          if (payload.thinkingLevel !== undefined) agent.state.thinkingLevel = payload.thinkingLevel
          runControl.agent = agent
          if (runControl.cancelled) agent.abort()
          agent.subscribe(async (event) => {
            if (event.type !== 'message_end') return
            if (event.message.role !== 'assistant' && event.message.role !== 'toolResult') return
            await persistPiMessage(event.message)
          })
        },
        onEvent: async (event) => {
          if (event.type === 'assistant_message' && event.content) {
            await runService.appendEvent(run.runId, 'assistant_delta', { text: event.content, replace: true })
          } else if (event.type === 'thinking' && event.content) {
            await runService.appendEvent(run.runId, 'thinking', { text: event.content })
          } else if (event.type === 'tool_started') {
            await runService.appendEvent(run.runId, 'tool_started', {
              tool: event.toolName ?? 'operation',
              args: summarizeAgentToolActivity(event.toolName, 'started', event.details),
            })
          } else if (event.type === 'tool') {
            await runService.appendEvent(run.runId, 'tool_completed', {
              tool: event.toolName ?? 'operation',
              ok: event.ok !== false,
              ...(event.ok === false && event.errorCode ? { errorCode: event.errorCode } : {}),
              details: summarizeAgentToolActivity(
                event.toolName,
                'completed',
                undefined,
                event.details,
                event.ok !== false,
                event.errorCode,
              ),
            })
          } else if (event.type === 'tool_retry') {
            await runService.appendEvent(run.runId, 'tool_retry', {
              tool: event.toolName ?? 'operation',
              ...summarizeAgentToolRetry(event.details),
            })
          }
        },
      },
    )
    await persistenceQueue
  } catch (error) {
    const cancelled = runControl.controller.signal.aborted || error?.message === 'RUN_ABORTED'
    const errorCode = persistenceFailure ? 'AGENT_SESSION_WRITE_FAILED'
      : cancelled ? 'RUN_ABORTED'
        : typeof error?.code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(error.code) ? error.code
          : typeof error?.message === 'string' && /^[A-Z0-9_]{2,80}$/u.test(error.message) ? error.message
            : 'AGENT_MODEL_REQUEST_FAILED'
    current.control.invalidatePendingForRun(run.runId)
    await runService.setStatus(run.runId, cancelled ? 'aborted' : 'failed',
      cancelled ? { reason: 'user_cancelled' } : { errorCode })
    if (continuationMode) markTaskContinuationInterrupted(current, run.runId)
    await current.sessions.flushOutbox(current.control, sessionId)
    finishActiveRun(run.runId)
    throw new Error(errorCode)
  }

  const assistantText = sanitizeAgentReply(turn?.assistantText ?? '')
  const errorEvent = turn?.events?.find((event) => event.type === 'error')
  if (runControl.controller.signal.aborted) {
    current.control.invalidatePendingForRun(run.runId)
    await runService.setStatus(run.runId, 'aborted', { reason: 'user_cancelled' })
    if (continuationMode) markTaskContinuationInterrupted(current, run.runId)
    await current.sessions.flushOutbox(current.control, sessionId)
    finishActiveRun(run.runId)
    throw new Error('RUN_ABORTED')
  }
  if ((!toolContext.confirmationPending && !assistantText.trim()) || errorEvent) {
    const errorCode = typeof errorEvent?.errorCode === 'string' ? errorEvent.errorCode : 'AGENT_MODEL_REQUEST_FAILED'
    current.control.invalidatePendingForRun(run.runId)
    await runService.setStatus(run.runId, 'failed', { errorCode })
    if (continuationMode) markTaskContinuationInterrupted(current, run.runId)
    await current.sessions.flushOutbox(current.control, sessionId)
    finishActiveRun(run.runId)
    throw new Error(errorCode)
  }
  if (assistantText.trim()) await runService.appendEvent(run.runId, 'assistant_delta', { text: assistantText, replace: true })
  // Flush the full Pi transcript (including assistant tool calls and results)
  // to the JSONL file before making the run terminal.
  await persistenceQueue
  await current.sessions.flushOutbox(current.control, sessionId)
  if (toolContext.confirmationPending) {
    await runService.setStatus(run.runId, 'waiting_confirmation')
    await current.sessions.flushOutbox(current.control, sessionId)
    finishActiveRun(run.runId)
    return { runId: run.runId, assistantText, waitingConfirmation: true }
  }
  await runService.setStatus(run.runId, 'completed', { text: assistantText })
  if (continuationMode) markTaskContinuationCompleted(current, run.runId)
  await current.sessions.flushOutbox(current.control, sessionId)
  finishActiveRun(run.runId)
  return { assistantText, events: toEventEnvelopes(await runService.listEvents(run.runId)) }
}

function finishActiveRun(runId) {
  const active = activeRuns.get(runId)
  if (!active) return
  activeRuns.delete(runId)
  active.resolveCompletion?.()
}

async function startMessage(payload, continuationMode) {
  let resolveCreated
  let rejectCreated
  let settled = false
  const created = new Promise((resolve, reject) => {
    resolveCreated = resolve
    rejectCreated = reject
  })
  void sendMessage(payload, (run) => {
    if (settled) return
    settled = true
    resolveCreated(run)
  }, continuationMode).catch((error) => {
    if (settled) return
    settled = true
    rejectCreated(error)
  }).finally(() => continuationMode?.onSettled?.())
  return created
}

async function confirmAgentAction(payload) {
  const current = await requireProject(payload?.projectId)
  const record = current.control.find(payload?.actionId)
  if (payload?.accept === true && record?.status === 'pending' && record.action.sessionId === payload?.sessionId) {
    await authorizeRoleTool(current, payload.sessionId, record.action.toolName, 'canvas-general')
  }
  if (planExecution?.handlesAction(payload?.actionId)) return planExecution.confirm(payload)
  const gateway = new DesktopLocalToolGateway(agentLocalCoreClient, current.projectId)
  const runId = record?.action?.runId
  if (typeof runId === 'string') {
    const run = current.control.findById(runId)
    if (run && run.sessionId === payload?.sessionId) {
      gateway.attachRun({ control: current.control, sessionId: run.sessionId, runId: run.runId })
    }
  }
  await current.sessions.openSession(payload?.sessionId)
  return record?.action?.toolName === 'delete_nodes'
    ? confirmDesktopDeleteAction(payload ?? {}, current, gateway)
    : confirmDesktopGenerationAction(payload ?? {}, current, gateway)
}

async function cancelAgentRun(payload) {
  const current = await requireProject(payload?.projectId)
  if (typeof payload?.runId !== 'string' || payload.runId.length < 1 || payload.runId.length > 128) {
    throw new Error('AGENT_RUN_INPUT_INVALID')
  }
  if (typeof payload?.sessionId !== 'string' || payload.sessionId.length < 1 || payload.sessionId.length > 128) {
    throw new Error('AGENT_RUN_INPUT_INVALID')
  }
  const run = current.control.findById(payload.runId)
  if (!run || run.sessionId !== payload.sessionId
    || !['queued', 'running', 'waiting_confirmation', 'waiting_task'].includes(run.status)) {
    return { cancelled: false }
  }
  const planCancellation = await planExecution?.cancelRun(run.runId)
  if (planCancellation?.cancelled) return planCancellation
  const active = activeRuns.get(run.runId)
  if (active) {
    active.cancelled = true
    active.controller.abort()
    active.agent?.abort()
    return { cancelled: true }
  }
  if (run.status === 'waiting_confirmation') {
    current.control.invalidatePendingForRun(run.runId)
    await new SessionRunService(current.control).setStatus(run.runId, 'aborted', { reason: 'user_cancelled' })
    markTaskContinuationInterrupted(current, run.runId)
    await current.sessions.flushOutbox(current.control, run.sessionId)
    return { cancelled: true }
  }
  return { cancelled: false }
}

async function abortAndWaitForRuns() {
  await planExecution?.stop()
  const active = [...activeRuns.values()]
  for (const runControl of active) {
    runControl.cancelled = true
    runControl.controller.abort()
    runControl.agent?.abort()
  }
  if (active.length) {
    const completed = Promise.all(active.map((runControl) => runControl.completion))
    let timeoutHandle
    const timeout = new Promise((resolve) => { timeoutHandle = setTimeout(resolve, 10_000) })
    await Promise.race([completed, timeout])
    clearTimeout(timeoutHandle)
  }
  if (activeRuns.size) throw new Error('AGENT_RUN_SHUTDOWN_TIMEOUT')
}

function toEventEnvelopes(events) {
  return [...events]
    .sort((left, right) => left.eventSeq - right.eventSeq)
    .map(({ eventId, runId, sessionId, eventSeq, type, runtime, runtimeVersion, data, createdAt }) => ({
      eventId, runId, sessionId, eventSeq, type, runtime, runtimeVersion, data,
      ...(createdAt instanceof Date && Number.isSafeInteger(createdAt.getTime())
        ? { createdAt: createdAt.getTime() }
        : {}),
    }))
}

function isMcpRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireMcpScope(payload, current, extraKeys = []) {
  if (!isMcpRecord(payload)) throw new Error('MCP_CONTEXT_INVALID')
  const permitted = new Set(['clientId', 'grantId', 'projectId', 'canvasId', ...extraKeys])
  if (Object.keys(payload).some((key) => !permitted.has(key))) throw new Error('MCP_CONTEXT_INVALID')
  for (const key of ['clientId', 'grantId', 'projectId', 'canvasId']) {
    if (typeof payload[key] !== 'string' || payload[key].length < 1 || payload[key].length > 128) {
      throw new Error('MCP_CONTEXT_INVALID')
    }
  }
  if (payload.projectId !== current.projectId) throw new Error('AGENT_PROJECT_CHANGED')
  if (!current.control) throw new Error('MCP_CONTROL_STORE_UNAVAILABLE')
  return {
    clientId: payload.clientId,
    grantId: payload.grantId,
    projectId: payload.projectId,
    canvasId: payload.canvasId,
  }
}

function requireMcpCommandId(value) {
  if (typeof value !== 'string' || !/^[a-f0-9-]{36}$/iu.test(value)) throw new Error('MCP_CONTEXT_INVALID')
  return value
}

function requireMcpProviderRevisions(value, optional = false) {
  if (value === undefined && optional) return undefined
  if (!isMcpRecord(value) || Object.keys(value).length > 100) throw new Error('MCP_CONTEXT_INVALID')
  const revisions = {}
  for (const [providerId, revision] of Object.entries(value)) {
    if (providerId.length < 1 || providerId.length > 256 || !Number.isSafeInteger(revision) || revision < 0) {
      throw new Error('MCP_CONTEXT_INVALID')
    }
    revisions[providerId] = revision
  }
  return revisions
}

function publicMcpProposal(proposal, includeScope = false) {
  if (!proposal) return null
  return {
    proposalId: proposal.proposalId,
    kind: 'generation',
    operationId: proposal.operationId,
    status: proposal.status,
    canvasVersion: proposal.canvasVersion,
    expiresAt: proposal.expiresAt,
    createdAt: proposal.createdAt,
    updatedAt: proposal.updatedAt,
    taskIds: [...proposal.taskIds],
    ...(proposal.providerRevision === undefined ? {} : { providerRevision: proposal.providerRevision }),
    ...(proposal.providerRevisions === undefined ? {} : { providerRevisions: { ...proposal.providerRevisions } }),
    ...(proposal.errorCode ? { errorCode: proposal.errorCode } : {}),
    ...(includeScope ? {
      clientId: proposal.clientId,
      grantId: proposal.grantId,
      projectId: proposal.projectId,
      canvasId: proposal.canvasId,
    } : {}),
  }
}

function publicMcpOperation(operation) {
  if (!operation) return null
  return {
    operationId: operation.operationId,
    kind: operation.kind,
    status: operation.status,
    canvasVersion: operation.canvasVersion,
    ...(operation.result ? { result: operation.result } : {}),
    ...(operation.errorCode ? { errorCode: operation.errorCode } : {}),
    createdAt: operation.createdAt,
    updatedAt: operation.updatedAt,
  }
}

function mcpOperationResult(current, proposal, status, errorCode, tasks) {
  const result = {
    proposalId: proposal.proposalId,
    status,
    ...(errorCode ? { errorCode } : {}),
    ...(tasks ? { tasks } : {}),
  }
  const operation = current.control.getMcpOperation({
    operationId: proposal.operationId,
    clientId: proposal.clientId,
    grantId: proposal.grantId,
  })
  if (operation && operation.status !== status) {
    current.control.updateMcpOperation({
      operationId: proposal.operationId,
      clientId: proposal.clientId,
      grantId: proposal.grantId,
      status,
      result,
      ...(errorCode ? { errorCode } : {}),
    })
  }
  return result
}

function drainMcpEffects(gateway) {
  if (typeof gateway?.drainMcpStepResults !== 'function') return []
  let drained
  try { drained = gateway.drainMcpStepResults() } catch { return [] }
  if (!Array.isArray(drained)) return []
  const effects = new Set([
    'node_created', 'node_updated', 'edge_connected', 'canvas_saved',
    'nodes_deleted', 'task_submitted', 'canvas_effect',
  ])
  return drained.slice(0, 100).flatMap((step) => {
    if (!isMcpRecord(step) || !effects.has(step.effect)) return []
    // Gateway versions before the status-overwrite fix copied the submitted
    // TaskStore state (queued/running) over the effect status. A returned task
    // ID is still proof of a completed durable submission.
    const status = step.effect === 'task_submitted' && step.taskId
      && ['completed', 'queued', 'running'].includes(step.status)
      ? 'completed'
      : step.status
    if (!['completed', 'uncertain'].includes(status)) return []
    const safe = { effect: step.effect, status }
    for (const key of ['version', 'canvasVersion']) {
      if (Number.isSafeInteger(step[key]) && step[key] >= 0) safe[key] = step[key]
    }
    for (const key of ['taskId', 'nodeId', 'edgeId']) {
      if (typeof step[key] === 'string' && step[key].length > 0 && step[key].length <= 128
        && !/[\u0000-\u001f\u007f]/u.test(step[key])) safe[key] = step[key]
    }
    if (typeof step.errorCode === 'string' && /^[A-Z0-9_]{1,120}$/u.test(step.errorCode)) {
      safe.errorCode = step.errorCode
    }
    return [safe]
  })
}

async function resolveMcpProposal(payload, current) {
  if (!isMcpRecord(payload)
    || Object.keys(payload).some((key) => ![
      'clientId', 'grantId', 'projectId', 'canvasId', 'proposalId', 'decision',
      'currentCanvasVersion', 'providerRevisions', 'mcpCommandId',
    ].includes(key))) throw new Error('MCP_CONTEXT_INVALID')
  const scope = requireMcpScope(payload, current, [
    'proposalId', 'decision', 'currentCanvasVersion', 'providerRevisions', 'mcpCommandId',
  ])
  if (typeof payload.proposalId !== 'string' || payload.proposalId.length < 1 || payload.proposalId.length > 128
    || !['approve', 'reject'].includes(payload.decision)
    || !Number.isSafeInteger(payload.currentCanvasVersion) || payload.currentCanvasVersion < 0) {
    throw new Error('MCP_CONTEXT_INVALID')
  }
  const commandId = requireMcpCommandId(payload.mcpCommandId)
  const currentProviderRevisions = requireMcpProviderRevisions(payload.providerRevisions, true)
  const proposal = current.control.getMcpProposal({
    proposalId: payload.proposalId,
    clientId: scope.clientId,
    grantId: scope.grantId,
  })
  if (!proposal || proposal.projectId !== scope.projectId || proposal.canvasId !== scope.canvasId) {
    throw new Error('MCP_PROPOSAL_NOT_FOUND')
  }

  const gateway = new DesktopLocalToolGateway(agentLocalCoreClient, current.projectId)
  gateway.attachMcpCommand(commandId)
  // This read also validates a rejection or idempotent replay against Main's
  // current client, grant, project and canvas command scope.
  await gateway.getCanvasSummary(scope.projectId, scope.canvasId)

  if (proposal.status === 'submitted') {
    return {
      proposalId: proposal.proposalId,
      status: 'submitted',
      tasks: proposal.taskIds.map((taskId) => ({ taskId, status: 'queued' })),
    }
  }
  if (proposal.status === 'submission_unknown') {
    const operation = current.control.getMcpOperation({
      operationId: proposal.operationId, clientId: scope.clientId, grantId: scope.grantId,
    })
    const tasks = proposal.taskIds.map((taskId) => ({ taskId, status: 'queued' }))
    return {
      proposalId: proposal.proposalId,
      status: 'submission_unknown',
      ...(proposal.errorCode ? { errorCode: proposal.errorCode } : {}),
      taskIds: [...proposal.taskIds],
      tasks,
      ...(Array.isArray(operation?.result?.completedSteps)
        ? { completedSteps: operation.result.completedSteps } : {}),
      ...(Array.isArray(operation?.result?.effects) ? { effects: operation.result.effects } : {}),
    }
  }
  if (['rejected', 'expired', 'invalidated', 'failed'].includes(proposal.status)) {
    return { proposalId: proposal.proposalId, status: proposal.status, ...(proposal.errorCode ? { errorCode: proposal.errorCode } : {}) }
  }

  const approvals = new ApprovalService(current.control, current.control.getOrCreateApprovalSecret(), 10 * 60)
  const approvalRecord = await approvals.findApprovalRecord(proposal.approvalActionId)
  const approvalToken = approvalRecord?.action?.approvalToken
  if (!approvalRecord || typeof approvalToken !== 'string' || approvalToken.length < 1) {
    current.control.updateMcpProposal({
      proposalId: proposal.proposalId, clientId: scope.clientId, grantId: scope.grantId,
      status: 'invalidated', errorCode: 'CONFIRMATION_REQUIRED',
    })
    return mcpOperationResult(current, proposal, 'invalidated', 'CONFIRMATION_REQUIRED')
  }
  if (approvalRecord.status === 'rejected') {
    current.control.updateMcpProposal({
      proposalId: proposal.proposalId, clientId: scope.clientId, grantId: scope.grantId,
      status: 'rejected', errorCode: 'CONFIRMATION_REQUIRED',
    })
    return mcpOperationResult(current, proposal, 'rejected', 'CONFIRMATION_REQUIRED')
  }

  const actionExpiresAt = approvalRecord.action?.binding?.expiresAt
  const expired = proposal.expiresAt <= Date.now()
    || !Number.isSafeInteger(actionExpiresAt) || actionExpiresAt <= Date.now()
  const providerChanged = Object.entries(proposal.providerRevisions ?? {}).some(([providerId, revision]) =>
    currentProviderRevisions?.[providerId] !== revision)
  if (expired || providerChanged) {
    await approvals.rejectApproval(proposal.approvalActionId, approvalToken).catch(() => undefined)
    const status = expired ? 'expired' : 'invalidated'
    const errorCode = expired ? 'CONFIRMATION_EXPIRED' : 'PROVIDER_REVISION_CONFLICT'
    current.control.updateMcpProposal({
      proposalId: proposal.proposalId, clientId: scope.clientId, grantId: scope.grantId,
      status, errorCode,
    })
    return mcpOperationResult(current, proposal, status, errorCode)
  }

  // A consumed approval may have committed before its result was persisted.
  // Replay that submission idempotently; a later reject cannot reverse it.
  const accept = approvalRecord.status === 'consumed' || payload.decision === 'approve'
  if (!accept) {
    if (proposal.status !== 'awaiting_confirmation') {
      return { proposalId: proposal.proposalId, status: proposal.status, errorCode: 'MCP_SUBMISSION_STATE_UNKNOWN' }
    }
    await confirmExternalMcpGeneration({
      clientId: scope.clientId, projectId: scope.projectId, canvasId: scope.canvasId,
      actionId: proposal.approvalActionId, approvalToken, accept: false,
      currentCanvasVersion: payload.currentCanvasVersion,
    }, current, gateway)
    current.control.updateMcpProposal({
      proposalId: proposal.proposalId, clientId: scope.clientId, grantId: scope.grantId,
      status: 'rejected',
    })
    return mcpOperationResult(current, proposal, 'rejected')
  }

  if (proposal.status === 'awaiting_confirmation') {
    current.control.updateMcpProposal({
      proposalId: proposal.proposalId, clientId: scope.clientId, grantId: scope.grantId,
      status: 'submitting',
    })
    const operation = current.control.getMcpOperation({
      operationId: proposal.operationId, clientId: scope.clientId, grantId: scope.grantId,
    })
    if (operation?.status === 'awaiting_confirmation') {
      current.control.updateMcpOperation({
        operationId: proposal.operationId, clientId: scope.clientId, grantId: scope.grantId,
        status: 'submitting',
      })
    }
  }

  try {
    const resolved = await confirmExternalMcpGeneration({
      clientId: scope.clientId, projectId: scope.projectId, canvasId: scope.canvasId,
      actionId: proposal.approvalActionId, approvalToken, accept: true,
      currentCanvasVersion: payload.currentCanvasVersion,
    }, current, gateway)
    if (resolved.status === 'submitted') {
      const tasks = Array.isArray(resolved.tasks) ? resolved.tasks : []
      current.control.updateMcpProposal({
        proposalId: proposal.proposalId, clientId: scope.clientId, grantId: scope.grantId,
        status: 'submitted', taskIds: tasks.map((task) => task.taskId),
      })
      return mcpOperationResult(current, proposal, 'submitted', undefined, tasks)
    }
    if (resolved.status === 'invalidated') {
      const errorCode = typeof resolved.errorCode === 'string' ? resolved.errorCode : 'CONFIRMATION_REQUIRED'
      current.control.updateMcpProposal({
        proposalId: proposal.proposalId, clientId: scope.clientId, grantId: scope.grantId,
        status: 'invalidated', errorCode,
      })
      return mcpOperationResult(current, proposal, 'invalidated', errorCode)
    }
    throw new Error('MCP_SUBMISSION_STATE_UNKNOWN')
  } catch (error) {
    const errorCode = typeof error?.code === 'string' && /^[A-Z0-9_]{1,120}$/u.test(error.code)
      ? error.code : 'MCP_SUBMISSION_STATE_UNKNOWN'
    const effects = drainMcpEffects(gateway)
    const completedSteps = effects.filter((step) => step.status === 'completed')
    const hasUncertainStep = effects.some((step) => step.status === 'uncertain')
    const operationStatus = hasUncertainStep ? 'submission_unknown'
      : completedSteps.length > 0 ? 'partial' : 'failed'
    const taskIds = [...new Set([
      ...proposal.taskIds,
      ...effects.filter((step) => step.effect === 'task_submitted'
        && step.status === 'completed' && typeof step.taskId === 'string')
        .map((step) => step.taskId),
    ])]
    const tasks = taskIds.map((taskId) => ({ taskId, status: 'queued' }))
    current.control.updateMcpProposal({
      proposalId: proposal.proposalId, clientId: scope.clientId, grantId: scope.grantId,
      status: 'submission_unknown', errorCode, taskIds,
    })
    const operation = current.control.getMcpOperation({
      operationId: proposal.operationId, clientId: scope.clientId, grantId: scope.grantId,
    })
    if (operation) {
      const result = {
        operationId: proposal.operationId,
        status: operationStatus,
        errorCode,
        effects,
        completedSteps,
        taskIds,
        tasks,
      }
      current.control.updateMcpOperation({
        operationId: proposal.operationId, clientId: scope.clientId, grantId: scope.grantId,
        status: operationStatus, errorCode, result,
      })
    }
    return { proposalId: proposal.proposalId, status: 'submission_unknown', errorCode, taskIds, tasks, completedSteps, effects }
  }
}

async function dispatch(method, payload) {
  switch (method) {
    case 'extension:plan-generation':
    case 'extension:resolve-generation': {
      const current = await requireProject(payload.projectId)
      const approvals = new ApprovalService(current.control, current.control.getOrCreateApprovalSecret(), 300)
      if (method === 'extension:plan-generation') {
        const { actionId, approvalToken } = await approvals.planActionAsync({
          userId: current.projectId, sessionId: 'extension:' + payload.extensionId,
          canvasId: payload.canvasId, canvasVersion: payload.canvasVersion,
          toolName: 'extension_host_generation', params: { digest: payload.digest },
          estimatedCost: 0, requiresApproval: true,
        })
        return { actionId, approvalToken }
      }
      if (!payload.accepted) {
        await approvals.rejectApproval(payload.actionId, payload.approvalToken)
        return false
      }
      const action = await approvals.consumeApproval(payload.actionId, payload.approvalToken, payload.canvasVersion)
      return action.toolName === 'extension_host_generation' && action.params.digest === payload.digest
    }
    case 'mcp:tools:list': {
      const current = await requireProject(payload?.projectId)
      const scope = requireMcpScope(payload, current, ['canvasVersion', 'permission', 'providerGrants'])
      if (!Number.isSafeInteger(payload.canvasVersion) || payload.canvasVersion < 0
        || (payload.permission !== undefined && (!Array.isArray(payload.permission)
          || payload.permission.some((entry) => typeof entry !== 'string' || entry.length > 80)))
        || (payload.providerGrants !== undefined && !Array.isArray(payload.providerGrants))) {
        throw new Error('MCP_CONTEXT_INVALID')
      }
      const gateway = new DesktopLocalToolGateway(agentLocalCoreClient, current.projectId)
      const approvals = new ApprovalService(current.control, current.control.getOrCreateApprovalSecret(), 10 * 60)
      return [
        ...listMcpAuxiliaryTools(),
        ...listMcpRuntimeTools({
        clientId: scope.clientId,
        grantId: scope.grantId,
        projectId: current.projectId,
        canvasId: scope.canvasId,
        canvasVersion: payload.canvasVersion,
        gateway,
        approvals,
        }),
      ]
    }
    case 'mcp:tool:execute': {
      const current = await requireProject(payload?.projectId)
      const scope = requireMcpScope(payload, current, [
        'toolName', 'arguments', 'operationId', 'expectedVersion', 'canvasVersion',
        'mcpCommandId', 'providerRevisions',
      ])
      if (typeof payload.toolName !== 'string' || payload.toolName.length < 1 || payload.toolName.length > 128
        || !Number.isSafeInteger(payload.canvasVersion) || payload.canvasVersion < 0) {
        throw new Error('MCP_CONTEXT_INVALID')
      }
      const commandId = requireMcpCommandId(payload.mcpCommandId)
      const providerRevisions = requireMcpProviderRevisions(payload.providerRevisions, true)
      const gateway = new DesktopLocalToolGateway(agentLocalCoreClient, current.projectId)
      gateway.attachMcpCommand(commandId)
      const approvals = new ApprovalService(current.control, current.control.getOrCreateApprovalSecret(), 10 * 60)
      return executeMcpRuntimeTool({
        toolName: payload.toolName,
        arguments: payload.arguments,
        operationId: payload.operationId,
        expectedVersion: payload.expectedVersion,
        clientId: scope.clientId,
        grantId: scope.grantId,
        projectId: current.projectId,
        canvasId: scope.canvasId,
        canvasVersion: payload.canvasVersion,
        providerRevisions,
        control: current.control,
        gateway,
        approvals,
      })
    }
    case 'mcp:action:resolve': {
      const current = await requireProject(payload?.projectId)
      return resolveMcpProposal(payload, current)
    }
    case 'mcp:actions:list': {
      const current = await requireProject(payload?.projectId)
      const scope = requireMcpScope(payload, current)
      return current.control.listMcpProposals(scope).map((proposal) => ({
        proposalId: proposal.proposalId,
        kind: 'generation',
        status: proposal.status,
        createdAt: new Date(proposal.createdAt).toISOString(),
        expiresAt: new Date(proposal.expiresAt).toISOString(),
        projectId: proposal.projectId,
        canvasId: proposal.canvasId,
        canvasVersion: proposal.canvasVersion,
        operationId: proposal.operationId,
        ...(proposal.errorCode ? { errorCode: proposal.errorCode } : {}),
      }))
    }
    case 'mcp:proposal:get': {
      const current = await requireProject(payload?.projectId)
      const scope = requireMcpScope(payload, current, ['proposalId', 'includeScope'])
      if (typeof payload.proposalId !== 'string' || payload.proposalId.length < 1 || payload.proposalId.length > 128
        || (payload.includeScope !== undefined && typeof payload.includeScope !== 'boolean')) {
        throw new Error('MCP_CONTEXT_INVALID')
      }
      const proposal = current.control.getMcpProposal({
        proposalId: payload.proposalId, clientId: scope.clientId, grantId: scope.grantId,
      })
      if (!proposal || proposal.projectId !== scope.projectId || proposal.canvasId !== scope.canvasId) return null
      return publicMcpProposal(proposal, payload.includeScope === true)
    }
    case 'mcp:operation:get': {
      const current = await requireProject(payload?.projectId)
      const scope = requireMcpScope(payload, current, ['operationId'])
      if (typeof payload.operationId !== 'string' || payload.operationId.length < 1 || payload.operationId.length > 128) {
        throw new Error('MCP_CONTEXT_INVALID')
      }
      const operation = current.control.getMcpOperation({
        operationId: payload.operationId, clientId: scope.clientId, grantId: scope.grantId,
      })
      if (!operation || operation.projectId !== scope.projectId || operation.canvasId !== scope.canvasId) return null
      return publicMcpOperation(operation)
    }
    case 'mcp:actions:invalidate': {
      const current = await requireProject(payload?.projectId)
      return invalidateExternalMcpGeneration(payload, current)
    }
    case 'agent:open': {
      if (!payload || typeof payload.projectDirectory !== 'string') throw new Error('AGENT_PROJECT_PATH_INVALID')
      continuationConnectionsBySession.clear()
      legacyContinuationApiKey = null
      scheduledTaskContinuations.clear()
      await abortAndWaitForRuns()
      if (stores) await stores.close()
      stores = null
      planExecution = null
      projectMemory = null
      scopedMemory = null
      sessionFragments = null
      const openedStores = await openDesktopAgentStores(payload.projectDirectory)
      if (typeof payload.userDataDirectory === 'string') openedStores.userDataDirectory = payload.userDataDirectory
      try {
        openedStores.control.invalidatePendingMcpWorkForRestart?.()
        const openedMemory = new DesktopProjectMemory(openedStores.projectDirectory, openedStores.projectId, {
          ...(typeof payload.userDataDirectory === 'string' ? { userDataDirectory: payload.userDataDirectory } : {}),
        })
        await openedMemory.initialize()
        const openedScopedMemory = new DesktopScopedMemoryStore(
          openedStores.projectDirectory,
          openedStores.projectId,
          openedStores.sessions,
          openedMemory,
          openedStores.control,
        )
        await openedScopedMemory.initialize()
        const openedFragments = new DesktopSessionFragments(
          openedStores.projectDirectory,
          openedStores.projectId,
          openedStores.sessions,
        )
        await openedFragments.initialize()
        await recoverDesktopAgentRuns(openedStores)
        const openedPlanExecution = new DesktopPlanExecutionService(openedStores, {
          gatewayFactory: ({ sessionId, runId }) => {
            const gateway = new DesktopLocalToolGateway(agentLocalCoreClient, openedStores.projectId)
            gateway.attachRun({ control: openedStores.control, sessionId, runId })
            return gateway
          },
          readTask: (taskId) => agentLocalCoreClient.request('agent:core:get-task', {
            projectId: openedStores.projectId, taskId,
          }),
          skillContextFactory: async (sessionId) => {
            const role = await resolveSessionRole(openedStores, sessionId)
            return createDesktopAgentSkillContext(openedStores.control, sessionId, undefined,
              await listAgentSkillsWithOfficialState(openedStores.projectDirectory, openedStores.userDataDirectory), role?.skills)
          },
          authorizeTool: ({ sessionId, tool, profile }) => authorizeRoleTool(openedStores, sessionId, tool, profile),
          onAuditRequested: (input, context) => context.gateway.requestRenderAudit(
            openedStores.projectId, context.canvasId, context.canvasVersion, input,
          ),
        })
        await openedPlanExecution.recoverAll()
        stores = openedStores
        planExecution = openedPlanExecution
        projectMemory = openedMemory
        scopedMemory = openedScopedMemory
        sessionFragments = openedFragments
        return { projectId: openedStores.projectId }
      } catch (error) {
        await openedStores.close()
        throw error
      }
    }
    case 'agent:list-roles':
    case 'agent:get-role':
    case 'agent:set-role':
      return manageSessionRole(method, payload)
    case 'agent:list-sessions':
      return listSessions(payload?.projectId, payload?.filter)
    case 'agent:get-session':
    case 'agent:update-session':
    case 'agent:delete-session':
    case 'agent:copy-session':
    case 'agent:set-session-skills':
    case 'agent:attach-session-skill':
      return manageSession(method, payload)
    case 'agent:set-session-mode':
      return manageSessionMode(payload)
    case 'agent:authorize-marketplace':
      return authorizeMarketplaceRun(payload)
    case 'agent:get-session-model':
    case 'agent:set-session-model':
      return manageSessionModel(method, payload)
    case 'agent:plan:create':
    case 'agent:plan:get':
    case 'agent:plan:ready-set':
    case 'agent:plan:rerun':
    case 'agent:plan:execute':
    case 'agent:plan:execution':
    case 'agent:plan:cancel':
      return managePlan(method, payload)
    case 'agent:list-skills':
      return listAgentSkills(payload)
    case 'agent:create-skill': {
      const current = await requireProject(payload?.projectId)
      return createProjectAgentSkill(current.projectDirectory, payload?.draft, reservedSkillNames())
    }
    case 'agent:update-skill': {
      const current = await requireProject(payload?.projectId)
      return updateProjectAgentSkill(current.projectDirectory, payload?.skillId, payload?.patch, reservedSkillNames())
    }
    case 'agent:delete-skill': {
      const current = await requireProject(payload?.projectId)
      return deleteProjectAgentSkill(current.projectDirectory, payload?.skillId)
    }
    case 'agent:import-skill': {
      const current = await requireProject(payload?.projectId)
      return importProjectAgentSkill(current.projectDirectory, payload?.fileName, payload?.contents, reservedSkillNames())
    }
    case 'agent:get-messages':
      return getSessionMessages(payload?.projectId, payload?.sessionId)
    case 'agent:get-usage':
      return getSessionUsage(payload?.projectId, payload?.sessionId)
    case 'agent:get-snapshot':
      return getSessionSnapshot(payload?.projectId, payload?.sessionId)
    case 'agent:list-events':
      return listSessionEvents(payload?.projectId, payload?.sessionId, payload?.afterSeq)
    case 'agent:list-fragments': {
      await requireProject(payload?.projectId)
      return sessionFragments.list()
    }
    case 'agent:save-session-fragment': {
      const current = await requireProject(payload?.projectId)
      if (typeof payload?.sessionId !== 'string' || payload.sessionId.length < 1 || payload.sessionId.length > 128
        || (payload.title !== undefined && (typeof payload.title !== 'string' || payload.title.length > 120))) {
        throw new Error('AGENT_SESSION_FRAGMENT_INPUT_INVALID')
      }
      await current.sessions.openSession(payload.sessionId)
      return sessionFragments.save(payload.sessionId, payload.title)
    }
    case 'agent:import-fragment': {
      await requireProject(payload?.projectId)
      if (typeof payload?.fragmentId !== 'string' || payload.fragmentId.length < 1 || payload.fragmentId.length > 128
        || (payload.canvasId !== undefined && (typeof payload.canvasId !== 'string' || payload.canvasId.length < 1 || payload.canvasId.length > 128))) {
        throw new Error('AGENT_SESSION_FRAGMENT_INPUT_INVALID')
      }
      return sessionFragments.import(payload.fragmentId, payload.canvasId)
    }
    case 'agent:create-session': {
      const current = await requireProject(payload?.projectId)
      const title = typeof payload.title === 'string' ? payload.title.trim().slice(0, 120) : ''
      const session = await current.sessions.createSession(title || undefined, payload.canvasId)
      return { sessionId: session.id, createdAt: session.createdAt }
    }
    case 'agent:send-message':
      return sendMessage(payload)
    case 'agent:start-run':
      return startMessage(payload)
    case 'agent:reconcile-tasks':
      return reconcileProjectTasks(payload)
    case 'agent:list-continuation-models':
      return listPendingContinuationModels(payload?.projectId)
    case 'agent:confirm-action':
      return confirmAgentAction(payload)
    case 'agent:cancel-run':
      return cancelAgentRun(payload)
    case 'agent:memory:list':
    case 'agent:memory:create':
    case 'agent:memory:update':
    case 'agent:memory:delete':
    case 'agent:memory:export':
    case 'agent:memory-candidates:list':
    case 'agent:memory-candidates:accept':
    case 'agent:memory-candidates:reject':
      return agentMemoryDispatch(method, payload)
    case 'agent:close':
      continuationConnectionsBySession.clear()
      legacyContinuationApiKey = null
      scheduledTaskContinuations.clear()
      await abortAndWaitForRuns()
      agentLocalCoreClient.close()
      if (stores) await stores.close()
      stores = null
      planExecution = null
      projectMemory = null
      scopedMemory = null
      sessionFragments = null
      return null
    default:
      throw new Error('AGENT_METHOD_UNSUPPORTED')
  }
}

parentPort.on('message', async (event) => {
  const request = event?.data ?? event
  if (!request || !Number.isSafeInteger(request.id) || typeof request.method !== 'string') return
  const executeRequest = async () => {
    try {
      const result = await dispatch(request.method, request.payload)
      parentPort.postMessage({ id: request.id, ok: true, result })
    } catch (error) {
      parentPort.postMessage({
        id: request.id,
        ok: false,
        error: error instanceof Error && /^[A-Z0-9_]{1,120}$/u.test(error.code ?? error.message)
          ? error.code ?? error.message
          : 'AGENT_SESSION_OPERATION_FAILED',
      })
    }
  }
  // An Agent turn can be waiting for an extension that needs a decision.
  if (request.method === 'extension:plan-generation' || request.method === 'extension:resolve-generation'
      || request.method === 'agent:cancel-run' || request.method === 'agent:plan:cancel' || request.method === 'agent:set-session-mode' || request.method === 'agent:authorize-marketplace') {
    void executeRequest()
    return
  }
  requestQueue = requestQueue.then(executeRequest)
})
