import { rename } from 'node:fs/promises'

const RETRYABLE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Replace an existing file on Windows. Antivirus/indexers and concurrent
 * state readers can briefly hold the destination, making rename fail with
 * EPERM/EACCES/EBUSY even though the source file is valid. Retry only those
 * transient codes; all other errors surface immediately.
 */
export async function replaceFileWithRetry(source, destination, { attempts = 12 } = {}) {
  let lastError = null
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await rename(source, destination)
      return
    } catch (error) {
      lastError = error
      if (!RETRYABLE_CODES.has(error?.code) || attempt === attempts - 1) break
      await sleep(Math.min(500, 20 * (2 ** attempt)))
    }
  }
  throw lastError
}
