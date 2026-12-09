// acp-session-receipt.v1 schema — แหล่งเดียวที่ acp-companion (ผู้เขียน) และ
// api-contract approval-advisor (ผู้ตรวจ receipt ที่ commit ใน repo) ใช้ร่วมกัน
// ห้ามมี top-level side effect: ถูก import จากนอก companion

export const ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/
export const SESSION_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/
export const DIGEST_RE = /^sha256:[0-9a-f]{64}$/
export const INHERIT_ACCOUNT_DEFAULT = 'inherit-account-default'
export const MAX_WORKER = 64
export const MAX_SESSION_ID = 128
export const MAX_RECEIPT_TEXT = 256

export const RECEIPT_SCHEMA = 'acp-session-receipt'
export const RECEIPT_SCHEMA_VERSION = 'acp-session-receipt.v1'
export const RECEIPT_KEYS = [
  'schema', 'schema_version', 'task_id', 'dispatch_id', 'agent_id', 'worker', 'transport',
  'requested_operation', 'performed_operation', 'operation_outcome',
  'requested_resume_session_id', 'effective_session_id', 'prior_dispatch_id', 'prior_receipt_digest',
  'operation_witness', 'operation_request_digest', 'operation_response_digest', 'operation_rpc_id',
  'operation_acknowledged_at', 'requested_model', 'requested_reasoning_effort',
  'effective_identity', 'identity_status', 'adapter_package_spec', 'adapter_resolved_version',
  'adapter_integrity', 'adapter_metadata_digest', 'adapter_entry_digest', 'initialize_agent_info',
  'execution_profile_digest', 'initial_agent_mode', 'codex_executable_identity', 'node_executable_identity', 'resume_status',
]
export const RECEIPT_IDENTITY_STATUSES = new Set(['unverified', 'matched', 'missing', 'mismatched'])
export const RECEIPT_OUTCOMES = new Set(['succeeded', 'unsupported_fallback', 'failed', 'interrupted'])
export const RECEIPT_WITNESSES = new Set(['new_session_id_returned', 'load_response_for_exact_request', 'none'])
export const RECEIPT_RESUME_STATUSES = new Set(['not_requested', 'loaded', 'unsupported_fallback', 'load_failed'])

export function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

export function receiptTimestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
}

export function validateReceiptValue(value) {
  if (!exactKeys(value, RECEIPT_KEYS)) throw new Error('receipt has an unexpected field set')
  if (value.schema !== RECEIPT_SCHEMA || value.schema_version !== RECEIPT_SCHEMA_VERSION) {
    throw new Error('receipt schema/version is invalid')
  }
  if (!ID_RE.test(value.task_id) || !ID_RE.test(value.dispatch_id)) throw new Error('receipt task/dispatch id is unsafe')
  if (value.agent_id !== null && !ID_RE.test(value.agent_id)) throw new Error('receipt agent id is unsafe')
  if (typeof value.worker !== 'string' || value.worker.length > MAX_WORKER || !value.worker) throw new Error('receipt worker is invalid')
  if (value.transport !== 'acp') throw new Error('receipt transport is invalid')
  if (!['new', 'load'].includes(value.requested_operation)) throw new Error('receipt requested operation is invalid')
  if (value.performed_operation !== null && !['new', 'load'].includes(value.performed_operation)) throw new Error('receipt performed operation is invalid')
  if (!RECEIPT_OUTCOMES.has(value.operation_outcome)) throw new Error('receipt operation outcome is invalid')
  for (const key of ['requested_resume_session_id', 'effective_session_id']) {
    if (value[key] !== null && (!SESSION_ID_RE.test(value[key]) || value[key].length > MAX_SESSION_ID)) {
      throw new Error(`receipt ${key} is unsafe`)
    }
  }
  if (value.prior_dispatch_id !== null && !ID_RE.test(value.prior_dispatch_id)) throw new Error('receipt prior dispatch id is unsafe')
  for (const key of ['prior_receipt_digest', 'operation_request_digest', 'operation_response_digest', 'adapter_entry_digest', 'execution_profile_digest']) {
    if (value[key] !== null && !DIGEST_RE.test(value[key])) throw new Error(`receipt ${key} is not a sha256 digest`)
  }
  if (!RECEIPT_WITNESSES.has(value.operation_witness)) throw new Error('receipt operation witness is invalid')
  if (value.operation_rpc_id !== null && (!Number.isSafeInteger(value.operation_rpc_id) || value.operation_rpc_id < 1)) {
    throw new Error('receipt JSON-RPC id is invalid')
  }
  if (value.operation_acknowledged_at !== null && !receiptTimestamp(value.operation_acknowledged_at)) {
    throw new Error('receipt acknowledgement time is invalid')
  }
  for (const key of ['requested_model', 'requested_reasoning_effort', 'effective_identity', 'adapter_package_spec', 'adapter_resolved_version']) {
    if (value[key] !== null && (typeof value[key] !== 'string' || value[key].length < 1 || value[key].length > MAX_RECEIPT_TEXT)) {
      throw new Error(`receipt ${key} is unbounded or empty`)
    }
  }
  if (value.initial_agent_mode !== null
    && (typeof value.initial_agent_mode !== 'string' || value.initial_agent_mode.length < 1 || value.initial_agent_mode.length > MAX_RECEIPT_TEXT)) {
    throw new Error('receipt initial agent mode is unbounded or empty')
  }
  if (value.adapter_integrity !== null && !/^sha512-[A-Za-z0-9+/=]{16,256}$/.test(value.adapter_integrity)) throw new Error('receipt adapter integrity is invalid')
  if (value.adapter_metadata_digest !== null && !DIGEST_RE.test(value.adapter_metadata_digest)) throw new Error('receipt adapter metadata digest is invalid')
  if (value.initialize_agent_info !== null && (!exactKeys(value.initialize_agent_info, ['name', 'version'])
    || typeof value.initialize_agent_info.name !== 'string' || value.initialize_agent_info.name.length < 1 || value.initialize_agent_info.name.length > MAX_RECEIPT_TEXT
    || typeof value.initialize_agent_info.version !== 'string' || value.initialize_agent_info.version.length < 1 || value.initialize_agent_info.version.length > MAX_RECEIPT_TEXT)) {
    throw new Error('receipt initialize agent info is invalid')
  }
  if (!exactKeys(value.codex_executable_identity, ['name', 'realpath_digest', 'executable_digest', 'version'])
    || typeof value.codex_executable_identity.name !== 'string' || value.codex_executable_identity.name.length < 1 || value.codex_executable_identity.name.length > MAX_RECEIPT_TEXT
    || (value.codex_executable_identity.realpath_digest !== null && !DIGEST_RE.test(value.codex_executable_identity.realpath_digest))
    || (value.codex_executable_identity.executable_digest !== null && !DIGEST_RE.test(value.codex_executable_identity.executable_digest))
    || typeof value.codex_executable_identity.version !== 'string' || value.codex_executable_identity.version.length < 1 || value.codex_executable_identity.version.length > MAX_RECEIPT_TEXT) {
    throw new Error('receipt Codex executable identity is invalid')
  }
  if (!exactKeys(value.node_executable_identity, ['name', 'realpath_digest', 'executable_digest', 'version'])
    || typeof value.node_executable_identity.name !== 'string' || value.node_executable_identity.name.length < 1 || value.node_executable_identity.name.length > MAX_RECEIPT_TEXT
    || (value.node_executable_identity.realpath_digest !== null && !DIGEST_RE.test(value.node_executable_identity.realpath_digest))
    || (value.node_executable_identity.executable_digest !== null && !DIGEST_RE.test(value.node_executable_identity.executable_digest))
    || typeof value.node_executable_identity.version !== 'string' || value.node_executable_identity.version.length < 1 || value.node_executable_identity.version.length > MAX_RECEIPT_TEXT) {
    throw new Error('receipt Node executable identity is invalid')
  }
  if (!RECEIPT_RESUME_STATUSES.has(value.resume_status)) throw new Error('receipt resume status is invalid')
  const acknowledged = value.operation_acknowledged_at !== null
  const correlatedResponse = value.operation_response_digest !== null && value.operation_rpc_id !== null
  if (!acknowledged && correlatedResponse) throw new Error('receipt acknowledgement is missing for a correlated response')
  if (acknowledged && (!correlatedResponse || value.operation_request_digest === null)) {
    throw new Error('receipt acknowledgement lacks its correlated request/response')
  }
  if (value.requested_operation === 'new') {
    if (value.requested_resume_session_id !== null || value.prior_dispatch_id !== null || value.prior_receipt_digest !== null) {
      throw new Error('new receipt carries resume or prior lineage')
    }
    if (value.resume_status !== 'not_requested') throw new Error('new receipt has a resume status')
  } else {
    if (!value.requested_resume_session_id) throw new Error('load receipt lacks requested session')
    if (!value.prior_dispatch_id || !value.prior_receipt_digest) throw new Error('load receipt lacks requested prior lineage')
    if (!['loaded', 'unsupported_fallback', 'load_failed'].includes(value.resume_status)) {
      throw new Error('load receipt has an invalid resume status')
    }
  }
  if (['failed', 'interrupted'].includes(value.operation_outcome)) {
    if (value.performed_operation !== null || value.effective_session_id !== null || value.operation_witness !== 'none') {
      throw new Error('failed receipt carries a session outcome')
    }
    if (value.requested_operation === 'load' && value.resume_status !== 'load_failed') {
      throw new Error('failed load receipt lacks load_failed status')
    }
    if (value.requested_operation === 'new' && value.resume_status !== 'not_requested') {
      throw new Error('failed new receipt has a resume status')
    }
  } else if (value.operation_outcome === 'unsupported_fallback') {
    if (value.requested_operation !== 'load' || value.performed_operation !== 'new'
      || value.effective_session_id === null || value.operation_witness !== 'new_session_id_returned'
      || value.resume_status !== 'unsupported_fallback' || !acknowledged) {
      throw new Error('fallback receipt is not explicit')
    }
  } else if (value.operation_outcome === 'succeeded') {
    if (!acknowledged || value.initialize_agent_info === null || value.performed_operation === null
      || value.effective_session_id === null) throw new Error('successful receipt lacks its operation witness')
    if (value.identity_status === 'missing' || value.identity_status === 'mismatched') {
      throw new Error('successful receipt carries failed identity status')
    }
    if (value.requested_model !== null && (value.identity_status !== 'matched' || value.effective_identity === null)) {
      throw new Error('successful receipt lacks matched requested identity')
    }
    if (value.worker === 'agy' && (value.requested_model === null
      || value.requested_model === INHERIT_ACCOUNT_DEFAULT
      || value.identity_status !== 'matched'
      || value.effective_identity === null)) {
      throw new Error('successful agy receipt lacks matched pinned model identity')
    }
    if (value.performed_operation === 'new') {
      if (value.requested_operation !== 'new' || value.operation_witness !== 'new_session_id_returned'
        || value.resume_status !== 'not_requested') throw new Error('new success has an invalid operation matrix')
    } else if (value.performed_operation === 'load') {
      if (value.requested_operation !== 'load' || value.operation_witness !== 'load_response_for_exact_request'
        || value.resume_status !== 'loaded' || value.effective_session_id !== value.requested_resume_session_id) {
        throw new Error('load success has an invalid exact-session matrix')
      }
    }
  } else {
    throw new Error('receipt outcome is not closed')
  }
  return value
}
