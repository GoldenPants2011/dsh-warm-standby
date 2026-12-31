import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { assessCredentialSync, inspectCredentials } from '../src/credentials.js'

async function writeProfileConfig(root, { withModelProvider = true } = {}) {
  const profileDir = path.join(root, 'profiles', 'desktop')
  await mkdir(profileDir, { recursive: true })
  await writeFile(path.join(profileDir, 'cordis.patch.yml'), [
    '- id: dsh-warm-standby-test',
    '  config:',
    ...(withModelProvider
      ? [
          '    providers:',
          '      example-provider:',
          '        displayName: Example Model API',
          '        apiKeyEnv: EXAMPLE_PROVIDER_API_KEY',
          '        baseURL: https://api.example.invalid/v1',
        ]
      : []),
    '    defaultProvider: deepseek-tts',
    '    provider: deepseek-account',
    '    model: deepseek-flash',
  ].join('\n'), 'utf8')
}

test('credential inventory returns categories and names but never secret values', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-credentials-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(root, { recursive: true })
  await writeProfileConfig(root)
  await writeFile(path.join(root, '.credentials.yaml'), [
    'version: 1',
    'records:',
    '  deepseek-account-platform/default:',
    '    kind: grant',
    '    payload:',
    '      version: 1',
    '      token: SECRET_ACCOUNT_TOKEN_SENTINEL',
    '      issuer: https://platform.deepseek.com',
    '  deepseek-account-platform/device:',
    '    kind: grant',
    '    payload:',
    '      id: SECRET_DEVICE_SENTINEL',
    '  client-connection/browser-session:',
    '    kind: grant',
    '    payload:',
    '      secret: SECRET_BROWSER_SENTINEL',
    '  client-remote-connection/browser-session:',
    '    kind: grant',
    '    payload:',
    '      secret: SECRET_REMOTE_SENTINEL',
    '  im-connector/bot-test:',
    '    kind: grant',
    '    payload:',
    '      secret: SECRET_IM_SENTINEL',
    'refs:',
    '  EXAMPLE_PROVIDER_API_KEY: SECRET_MODEL_KEY_SENTINEL',
  ].join('\n'), 'utf8')

  const inventory = await inspectCredentials({
    dshHome: root,
    profileDir: path.join(root, 'profiles', 'desktop'),
  })
  assert.equal(inventory.available, true)
  assert.equal(inventory.credentialFileExists, true)
  assert.equal(inventory.loginGrants.deepseekAccount, true)
  assert.equal(inventory.loginGrants.deepseekDevice, true)
  assert.equal(inventory.loginGrants.browserSession, true)
  assert.equal(inventory.loginGrants.remoteConnection, true)
  assert.equal(inventory.imBotCredentials.count, 1)
  assert.deepEqual(inventory.modelProviders, [
    { name: 'example-provider', apiKeyEnv: 'EXAMPLE_PROVIDER_API_KEY', keyPresent: true },
  ])
  assert.deepEqual(inventory.selectedProviders, ['deepseek-account'])
  assert.deepEqual(inventory.selectedModels, ['deepseek-flash'])
  assert.equal(inventory.defaultProvider, 'deepseek-tts')
  assert.equal(inventory.loginGrantsNeverSynced, true)
  const serialized = JSON.stringify(inventory)
  assert.equal(serialized.includes('SECRET_'), false)
  assert.equal(serialized.includes('EXAMPLE_PROVIDER_API_KEY: SECRET'), false)

  const missing = await inspectCredentials({
    dshHome: path.join(root, 'missing-home'),
    profileDir: path.join(root, 'missing-profile'),
  })
  assert.equal(missing.available, true)
  assert.equal(missing.credentialFileExists, false)
  assert.equal(missing.loginGrants.deepseekAccount, false)
  assert.equal(missing.modelProviders.length, 0)

  const unconfigured = await inspectCredentials({ dshHome: '', profileDir: '' })
  assert.equal(unconfigured.available, false)
  assert.equal(unconfigured.reason, 'dsh_home_unconfigured')
  assert.equal(unconfigured.loginGrantsNeverSynced, true)
})

test('credential sync stays fail-closed and reports provider gaps without leaking secrets', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-warm-standby-credential-policy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceRoot = path.join(root, 'source')
  const targetRoot = path.join(root, 'target')
  await writeProfileConfig(sourceRoot)
  await writeProfileConfig(targetRoot, { withModelProvider: false })
  await writeFile(path.join(sourceRoot, '.credentials.yaml'), [
    'version: 1',
    'records:',
    '  deepseek-account-platform/default:',
    '    kind: grant',
    '    payload:',
    '      token: SOURCE_TOKEN_SENTINEL',
    'refs:',
    '  EXAMPLE_PROVIDER_API_KEY: SOURCE_MODEL_KEY_SENTINEL',
  ].join('\n'), 'utf8')
  await writeFile(path.join(targetRoot, '.credentials.yaml'), [
    'version: 1',
    'records:',
    '  deepseek-account-platform/default:',
    '    kind: grant',
    '    payload:',
    '      token: TARGET_TOKEN_SENTINEL',
  ].join('\n'), 'utf8')

  const source = await inspectCredentials({
    dshHome: sourceRoot,
    profileDir: path.join(sourceRoot, 'profiles', 'desktop'),
  })
  const target = await inspectCredentials({
    dshHome: targetRoot,
    profileDir: path.join(targetRoot, 'profiles', 'desktop'),
  })
  const policy = assessCredentialSync({ sourceInventory: source, targetInventory: target })
  assert.equal(policy.sameAccountVerified, false)
  assert.equal(policy.credentialSyncEnabled, false)
  assert.equal(policy.accountIdentity.reason, 'account_identity_unavailable')
  assert.deepEqual(policy.defaultPolicy, {
    loginGrants: 'never',
    modelApiKeys: 'off',
    imBotCredentials: 'off',
  })
  assert.deepEqual(policy.providerGaps, [
    { provider: 'example-provider', apiKeyEnv: 'EXAMPLE_PROVIDER_API_KEY', reason: 'provider_config_missing' },
  ])
  assert.ok(policy.warnings.some(item => item.code === 'target_model_provider_unavailable'))
  assert.ok(policy.neverSync.includes('deepseek-account-platform/default'))
  assert.ok(policy.neverSync.includes('client-connection/*'))
  assert.equal(JSON.stringify(policy).includes('SENTINEL'), false)
})
