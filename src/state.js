import os from 'node:os'
import path from 'node:path'

/** Resolve the app's own machine-local state directory; never write inside DSH data. */
export function resolveStateDir(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? os.homedir()
  if (typeof env.DSH_STANDBY_STATE_DIR === 'string' && env.DSH_STANDBY_STATE_DIR.trim()) {
    return path.resolve(env.DSH_STANDBY_STATE_DIR)
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local')
    return path.join(localAppData, 'dsh-warm-standby')
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'dsh-warm-standby')
  }
  return path.join(env.XDG_STATE_HOME || path.join(homeDir, '.local', 'state'), 'dsh-warm-standby')
}
