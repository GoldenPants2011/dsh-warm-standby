/**
 * Small in-memory operation tracker used by the source and target loopback
 * UIs. It stores only the latest run per operation key and never persists
 * result data; progress is process-local and cleared when the process exits.
 */
export function createOperationTracker({ maxOperations = 16 } = {}) {
  const operations = new Map()
  const nowIso = () => new Date().toISOString()

  function sanitizeResult(result) {
    if (result === null || result === undefined) return null
    if (typeof result !== 'object') return String(result).slice(0, 500)
    try {
      return JSON.parse(JSON.stringify(result))
    } catch {
      return null
    }
  }

  function trim() {
    while (operations.size > maxOperations) {
      const oldest = operations.keys().next().value
      operations.delete(oldest)
    }
  }

  function start(key, options = {}) {
    const startedAt = nowIso()
    const operation = {
      key,
      label: typeof options.label === 'string' && options.label ? options.label : key,
      kind: typeof options.kind === 'string' ? options.kind : null,
      state: 'running',
      phase: typeof options.phase === 'string' ? options.phase : null,
      message: typeof options.message === 'string' ? options.message : '',
      startedAt,
      updatedAt: startedAt,
      finishedAt: null,
      total: Number.isFinite(options.total) ? options.total : null,
      completed: Number.isFinite(options.completed) ? options.completed : 0,
      unit: typeof options.unit === 'string' ? options.unit : null,
      result: null,
      error: null,
    }
    operations.delete(key)
    operations.set(key, operation)
    trim()

    const touch = () => { operation.updatedAt = nowIso() }
    return {
      update(patch = {}) {
        if (operation.state !== 'running') return
        if (patch.total === null) operation.total = null
        else if (Number.isFinite(patch.total)) operation.total = patch.total
        if (Number.isFinite(patch.completed)) operation.completed = patch.completed
        if (typeof patch.unit === 'string') operation.unit = patch.unit
        if (typeof patch.phase === 'string') operation.phase = patch.phase
        if (typeof patch.message === 'string') operation.message = patch.message
        touch()
      },
      complete({ message = '操作已完成', result = null } = {}) {
        operation.state = 'completed'
        operation.message = message
        operation.finishedAt = nowIso()
        operation.updatedAt = operation.finishedAt
        if (Number.isFinite(operation.total)) operation.completed = operation.total
        operation.result = sanitizeResult(result)
      },
      fail(error) {
        operation.state = 'failed'
        operation.error = {
          code: typeof error?.code === 'string' ? error.code : 'operation_failed',
          message: error?.message ? String(error.message) : String(error),
        }
        operation.message = operation.error.message
        operation.finishedAt = nowIso()
        operation.updatedAt = operation.finishedAt
      },
    }
  }

  return {
    start,
    failKey(key, error) {
      const operation = operations.get(key)
      if (!operation || operation.state !== 'running') return
      operation.state = 'failed'
      operation.error = {
        code: typeof error?.code === 'string' ? error.code : 'operation_failed',
        message: error?.message ? String(error.message) : String(error),
      }
      operation.message = operation.error.message
      operation.finishedAt = nowIso()
      operation.updatedAt = operation.finishedAt
    },
    list() {
      return [...operations.values()].map(operation => ({ ...operation }))
    },
    get(key) {
      const operation = operations.get(key)
      return operation ? { ...operation } : null
    },
    clear(key) {
      operations.delete(key)
    },
  }
}
