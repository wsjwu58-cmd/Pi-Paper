// Process-boundary client only. Tool schemas and business behavior live in the
// original TypeScript Agent service under pi-main/packages/vibepaper-agent-service.
const AGENT_CORE_METHODS = Object.freeze([
  'agent:core:marketplace',
  'agent:core:extensions',
  'agent:core:load-canvas',
  'agent:core:create-node',
  'agent:core:update-node',
  'agent:core:delete-nodes',
  'agent:core:lookup-operation',
  'agent:core:connect-edge',
  'agent:core:save-canvas',
  'agent:core:get-task',
  'agent:core:list-assets',
  'agent:core:list-models',
  // Reached only through the original TypeScript Agent gateway after its
  // persisted approval token has been validated in the Agent Worker.
  'agent:core:create-generation-task',
  // Uses the original request_render_audit tool and Local Core's deterministic rules.
  'agent:core:create-render-review',
])
const ALLOWED_AGENT_CORE_METHODS = new Set(AGENT_CORE_METHODS)
const AGENT_CORE_ERROR_CODES = new Set([
  'AGENT_PROJECT_CHANGED', 'AGENT_CANVAS_CHANGED', 'AGENT_RENDER_AUDIT_INPUT_INVALID',
  'AGENT_RENDER_AUDIT_TARGET_INVALID', 'CANVAS_NOT_READY', 'CANVAS_VERSION_CONFLICT',
  'CLOUD_CREDENTIAL_MISSING', 'CLOUD_MODEL_CONFIGURATION_INVALID', 'CONFIRMATION_EXPIRED',
  'CONFIRMATION_REQUIRED', 'IDEMPOTENCY_CONFLICT', 'INVALID_IMAGE_COUNT', 'INVALID_INPUT',
  'LOCAL_MEDIA_SOURCE_INVALID', 'LOCAL_MODEL_CONFIGURATION_CHANGED',
  'LOCAL_MODEL_CONFIGURATION_MISSING', 'MCP_COMMAND_REVOKED', 'MCP_CORE_METHOD_FORBIDDEN',
  'MODEL_UNAVAILABLE', 'NOT_FOUND', 'PERMISSION_DENIED', 'PROJECT_CHANGED',
  'PROVIDER_REVISION_CONFLICT', 'PROVIDER_REVISION_UNAVAILABLE', 'PROVIDER_TYPE_UNSUPPORTED',
  'REQUEST_CANCELLED', 'TASK_NOT_FOUND', 'TASK_PROJECT_CONTEXT_CHANGED', 'UNSUPPORTED_MODALITY',
  'UNSUPPORTED_REFERENCE_MEDIA', 'VERSION_CONFLICT', 'RUN_ABORTED', 'AGENT_MODE_INVALID',
  'EXTENSION_NOT_TRUSTED', 'EXTENSION_PATH_INVALID', 'EXTENSION_PATH_CONFLICT', 'EXTENSION_TOOL_FAILED',
  'EXTENSION_AMBIGUOUS', 'NODE_TYPE_NOT_REGISTERED', 'UNKNOWN_EXTENSION_COMMAND', 'EXTENSION_CHANGED',
  'INCOMPATIBLE_CUSTOM_PORT', 'CUSTOM_INPUT_MISSING', 'INVALID_SELECTION', 'NODE_NOT_FOUND', 'INVALID_CUSTOM_NODE',
  'INVALID_MIGRATION_SOURCE', 'NODE_ALREADY_MIGRATED', 'INVALID_NODE_FIELD', 'INVALID_NODE_VALUES', 'BATCH_LIMIT_EXCEEDED',
  'MARKETPLACE_PACKAGE_INVALID', 'MARKETPLACE_DRAFT_CHANGED', 'MARKETPLACE_VERSION_CONFLICT',
  'MARKETPLACE_COMPONENT_NOT_AVAILABLE', 'MARKETPLACE_SECRET_REJECTED', 'MARKETPLACE_MODEL_PARAMETERS_UNSUPPORTED',
  'MARKETPLACE_PACKAGE_NOT_FOUND', 'MARKETPLACE_COMPONENT_NOT_INSTALLED', 'CANVAS_NOT_READY',
  'MARKETPLACE_MODEL_SELECTION_REQUIRED', 'MARKETPLACE_PRESET_TARGET_MISMATCH', 'PREVIEW_REQUIRED', 'PREVIEW_CHANGED',
  'UNDO_UNAVAILABLE', 'UNDO_TARGET_CHANGED', 'OPERATION_UNCERTAIN', 'OPERATION_FAILED',
])
const SHORT_DRAMA_CREATIVE_TYPES = new Set(['script', 'character', 'shot', 'keyframe', 'clip'])

function safeAgentCoreErrorCode(error) {
  const code = error && typeof error === 'object' && typeof error.code === 'string'
    ? error.code
    : error instanceof Error ? error.message : ''
  return AGENT_CORE_ERROR_CODES.has(code) ? code : 'CANVAS_UNAVAILABLE'
}

function getAgentCanvasDomain(canvas) {
  const nodes = Array.isArray(canvas?.nodes) ? canvas.nodes : []
  const isShortDrama = nodes.some((node) => {
    const data = node?.data && typeof node.data === 'object' && !Array.isArray(node.data) ? node.data : {}
    const nested = data.node && typeof data.node === 'object' && !Array.isArray(data.node) ? data.node : {}
    return SHORT_DRAMA_CREATIVE_TYPES.has(node?.creativeType ?? data.creativeType ?? nested.creativeType)
  })
  return isShortDrama ? 'short-drama' : 'general'
}

function createAgentLocalToolClient(parentPort, timeoutMs = 30_000) {
  const pending = new Map()
  let nextRequestId = 1
  let closed = false

  const onMessage = (event) => {
    const message = event?.data ?? event
    if (message?.kind !== 'agent-local-core-response' || typeof message.requestId !== 'string') return
    const request = pending.get(message.requestId)
    if (!request) return
    clearTimeout(request.timer)
    pending.delete(message.requestId)
    request.cleanup()
    if (message.ok) request.resolve(message.result)
    else request.reject(new Error(typeof message.errorCode === 'string' ? message.errorCode : 'AGENT_LOCAL_CORE_FAILED'))
  }
  parentPort.on('message', onMessage)

  return {
    request(method, payload, requestTimeoutMs = timeoutMs, signal) {
      if (closed) return Promise.reject(new Error('AGENT_LOCAL_CORE_CLIENT_CLOSED'))
      if (!ALLOWED_AGENT_CORE_METHODS.has(method)) return Promise.reject(new Error('AGENT_LOCAL_CORE_METHOD_UNSUPPORTED'))
      const requestId = `agent-core-${nextRequestId++}`
      return new Promise((resolve, reject) => {
        signal?.throwIfAborted()
        const cancel = (code) => {
          if (!pending.delete(requestId)) return
          clearTimeout(timer)
          cleanup()
          reject(new Error(code))
          if (signal) parentPort.postMessage({ kind: 'agent-local-core-cancel', requestId })
        }
        const abort = () => cancel('RUN_ABORTED')
        const cleanup = () => signal?.removeEventListener('abort', abort)
        const timer = setTimeout(() => cancel('AGENT_LOCAL_CORE_TIMEOUT'), requestTimeoutMs)
        pending.set(requestId, { resolve, reject, timer, cleanup })
        signal?.addEventListener('abort', abort, { once: true })
        try {
          parentPort.postMessage({ kind: 'agent-local-core-request', requestId, method, payload })
        } catch {
          cleanup()
          clearTimeout(timer)
          pending.delete(requestId)
          reject(new Error('AGENT_LOCAL_CORE_UNAVAILABLE'))
        }
      })
    },
    close() {
      if (closed) return
      closed = true
      parentPort.removeListener?.('message', onMessage)
      for (const [requestId, request] of pending) {
        clearTimeout(request.timer)
        request.cleanup()
        request.reject(new Error('AGENT_LOCAL_CORE_CLIENT_CLOSED'))
        pending.delete(requestId)
      }
    },
  }
}

module.exports = {
  AGENT_CORE_METHODS,
  ALLOWED_AGENT_CORE_METHODS,
  safeAgentCoreErrorCode,
  getAgentCanvasDomain,
  createAgentLocalToolClient,
}
