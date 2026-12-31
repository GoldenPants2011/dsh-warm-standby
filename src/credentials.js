import { readFile } from 'node:fs/promises'
import path from 'node:path'

export const CREDENTIAL_POLICY_SCHEMA = 'dsh-warm-standby/credential-policy@1'

export class CredentialInventoryError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'CredentialInventoryError'
    this.code = code
  }
}

function unquote(value) {
  const trimmed = value.trim()
  return trimmed.replace(/^["']|["']$/g, '')
}

function parseCredentialKeys(text) {
  const records = []
  const refs = []
  let section = null
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    const match = trimmed.match(/^["']?([A-Za-z0-9_.\-/]+)["']?\s*:(.*)$/)
    if (indent === 0) {
      section = match ? match[1] : null
      continue
    }
    if (!match) continue
    if (section === 'records' && indent === 2) records.push(match[1])
    if (section === 'refs' && indent === 2) refs.push(match[1])
  }
  return { records, refs }
}

function parseProviderConfig(text) {
  const providers = new Map()
  const selectedProviders = new Set()
  const selectedModels = new Set()
  let defaultProvider = null
  let providersIndent = null
  let currentProvider = null
  let currentIndent = null

  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    if (providersIndent !== null && indent <= providersIndent) {
      providersIndent = null
      currentProvider = null
      currentIndent = null
    }
    const keyOnly = trimmed.match(/^([A-Za-z0-9_.-]+):\s*$/)
    if (keyOnly && keyOnly[1] === 'providers') {
      providersIndent = indent
      currentProvider = null
      currentIndent = null
      continue
    }
    if (providersIndent !== null) {
      if (indent === providersIndent + 2 && keyOnly) {
        const name = keyOnly[1]
        currentProvider = providers.get(name) ?? { name, apiKeyEnv: null }
        providers.set(name, currentProvider)
        currentIndent = indent
        continue
      }
      if (currentProvider && indent > currentIndent) {
        const apiKeyEnv = trimmed.match(/^apiKeyEnv:\s*(.+)$/)
        if (apiKeyEnv) {
          const value = unquote(apiKeyEnv[1].split('#')[0])
          if (value) currentProvider.apiKeyEnv = value
        }
        continue
      }
    }
    const selectedProvider = trimmed.match(/^provider:\s*(.+)$/)
    if (selectedProvider) {
      const value = unquote(selectedProvider[1].split('#')[0])
      if (value) selectedProviders.add(value)
    }
    const selectedModel = trimmed.match(/^model:\s*(.+)$/)
    if (selectedModel) {
      const value = unquote(selectedModel[1].split('#')[0])
      if (value) selectedModels.add(value)
    }
    const defaultMatch = trimmed.match(/^defaultProvider:\s*(.+)$/)
    if (defaultMatch) {
      const value = unquote(defaultMatch[1].split('#')[0])
      if (value) defaultProvider = value
    }
  }
  return {
    providers: [...providers.values()].sort((a, b) => a.name.localeCompare(b.name)),
    selectedProviders: [...selectedProviders].sort(),
    selectedModels: [...selectedModels].sort(),
    defaultProvider,
  }
}

async function readOptional(file) {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/**
 * Return only credential categories, provider names and env-ref names. Secret
 * values are never returned and never appear in errors.
 */
export async function inspectCredentials({ dshHome, profileDir }) {
  if (typeof dshHome !== 'string' || !dshHome.trim()) {
    return {
      available: false,
      reason: 'dsh_home_unconfigured',
      credentialFileExists: false,
      loginGrants: {
        deepseekAccount: false,
        deepseekDevice: false,
        browserSession: false,
        remoteConnection: false,
        count: 0,
      },
      imBotCredentials: { count: 0 },
      modelProviders: [],
      selectedProviders: [],
      selectedModels: [],
      defaultProvider: null,
      loginGrantsNeverSynced: true,
    }
  }
  const home = path.resolve(dshHome)
  const profile = profileDir ? path.resolve(profileDir) : path.join(home, 'profiles', 'desktop')
  let credentialText = null
  try {
    credentialText = await readOptional(path.join(home, '.credentials.yaml'))
  } catch (error) {
    throw new CredentialInventoryError(
      'credentials_read_failed',
      `凭据文件读取失败：${error.code ?? error.message}`,
      { cause: error },
    )
  }
  const keys = credentialText ? parseCredentialKeys(credentialText) : { records: [], refs: [] }
  const recordSet = new Set(keys.records)
  const refSet = new Set(keys.refs)

  const loginRecordNames = keys.records.filter(name =>
    name.startsWith('deepseek-account-platform/')
    || name.startsWith('client-connection/')
    || name.startsWith('client-remote-connection/'))
  const loginGrants = {
    deepseekAccount: recordSet.has('deepseek-account-platform/default'),
    deepseekDevice: recordSet.has('deepseek-account-platform/device'),
    browserSession: recordSet.has('client-connection/browser-session'),
    remoteConnection: recordSet.has('client-remote-connection/browser-session'),
    count: loginRecordNames.length,
  }
  const imBotCount = keys.records.filter(name => name.startsWith('im-connector/')).length

  let providers = []
  const selectedProviders = new Set()
  const selectedModels = new Set()
  let defaultProvider = null
  for (const file of ['cordis.patch.yml', 'cordis.yml']) {
    let text = null
    try {
      text = await readOptional(path.join(profile, file))
    } catch (error) {
      throw new CredentialInventoryError(
        'provider_config_read_failed',
        `模型 Provider 配置读取失败：${error.code ?? error.message}`,
        { cause: error },
      )
    }
    if (!text) continue
    const parsed = parseProviderConfig(text)
    for (const provider of parsed.providers) providers.push(provider)
    for (const name of parsed.selectedProviders) selectedProviders.add(name)
    for (const name of parsed.selectedModels) selectedModels.add(name)
    if (parsed.defaultProvider) defaultProvider = parsed.defaultProvider
  }
  const providerMap = new Map()
  for (const provider of providers) providerMap.set(provider.name, provider)
  providers = [...providerMap.values()]
    .map(provider => ({
      name: provider.name,
      apiKeyEnv: provider.apiKeyEnv ?? null,
      keyPresent: provider.apiKeyEnv ? refSet.has(provider.apiKeyEnv) : null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name))

  return {
    available: true,
    reason: null,
    credentialFileExists: Boolean(credentialText),
    loginGrants,
    imBotCredentials: { count: imBotCount },
    modelProviders: providers,
    selectedProviders: [...selectedProviders].sort(),
    selectedModels: [...selectedModels].sort(),
    defaultProvider,
    loginGrantsNeverSynced: true,
  }
}

/**
 * Safety policy for credential sync. Until a trusted account identity source
 * is wired in, sameAccountVerified stays false and credential sync is disabled.
 */
export function assessCredentialSync({ sourceInventory = null, targetInventory = null } = {}) {
  const providerGaps = []
  for (const provider of sourceInventory?.modelProviders ?? []) {
    if (!provider.apiKeyEnv) continue
    const targetProvider = (targetInventory?.modelProviders ?? []).find(item => item.name === provider.name)
    if (!targetProvider || !targetProvider.keyPresent) {
      providerGaps.push({
        provider: provider.name,
        apiKeyEnv: provider.apiKeyEnv,
        reason: targetProvider ? 'key_missing' : 'provider_config_missing',
      })
    }
  }
  const warnings = providerGaps.map(gap => ({
    code: 'target_model_provider_unavailable',
    message: `目标端缺少模型 Provider「${gap.provider}」或其凭据引用 ${gap.apiKeyEnv}；若源端会话使用该 Provider，需在目标端自行配置。`,
    scope: 'target',
  }))

  const sourceUsesDeepseekAccount = (sourceInventory?.selectedProviders ?? []).includes('deepseek-account')
  if (sourceUsesDeepseekAccount && targetInventory && targetInventory.loginGrants?.deepseekAccount !== true) {
    warnings.push({
      code: 'target_deepseek_account_login_missing',
      message: '源端使用 deepseek-account Provider，但目标端未检测到自己的 DeepSeek 账号登录凭据；请先在目标端登录。',
      scope: 'target',
    })
  }
  if (targetInventory && !targetInventory.credentialFileExists) {
    warnings.push({
      code: 'target_credentials_missing',
      message: '目标端未检测到凭据文件；目标端用户需要自行登录并配置模型 Provider。',
      scope: 'target',
    })
  }

  return {
    schema: CREDENTIAL_POLICY_SCHEMA,
    sameAccountVerified: false,
    accountIdentity: {
      verified: false,
      reason: 'account_identity_unavailable',
      message: 'DeepSeek 账号 token 为 opaque token，当前没有可信账号身份来源；凭据同步保持关闭，仅允许工作区与会话热备。',
    },
    credentialSyncEnabled: false,
    defaultPolicy: {
      loginGrants: 'never',
      modelApiKeys: 'off',
      imBotCredentials: 'off',
    },
    requirements: [
      'same_account_verified',
      'source_user_confirmation',
      'target_user_confirmation',
    ],
    neverSync: [
      'deepseek-account-platform/default',
      'deepseek-account-platform/device',
      'client-connection/*',
      'client-remote-connection/*',
      'browser-cookies-and-local-storage',
    ],
    providerGaps,
    warnings,
  }
}
