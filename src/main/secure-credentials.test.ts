import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  CREDENTIAL_NAMES,
  SecureCredentialStore,
  SENSITIVE_ENVIRONMENT_NAME,
  protectedStorage,
  secretEnvArgs,
  withoutSensitiveEnvironment,
  type EncryptionProvider,
} from './secure-credentials.js'

// A credential in the environment of whoever runs the tests, such as GH_TOKEN, would count as configured.
for (const name of CREDENTIAL_NAMES) delete process.env[name]

test('on Linux the vault refuses safeStorage\'s fallback key and accepts a real keyring', () => {
  const storage = (backend: string) => ({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => backend,
    encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => value.toString() })
  assert.equal(protectedStorage(storage('basic_text'), 'linux').isEncryptionAvailable(), false)
  assert.equal(protectedStorage(storage('unknown'), 'linux').isEncryptionAvailable(), false)
  assert.equal(protectedStorage(storage('gnome_libsecret'), 'linux').isEncryptionAvailable(), true)
  assert.equal(protectedStorage(storage('kwallet5'), 'linux').isEncryptionAvailable(), true)
  assert.equal(protectedStorage(storage('basic_text'), 'win32').isEncryptionAvailable(), true, 'Windows uses DPAPI')
  assert.equal(protectedStorage({ ...storage('gnome_libsecret'), isEncryptionAvailable: () => false }, 'linux').isEncryptionAvailable(), false)
  assert.equal(protectedStorage(storage('gnome_libsecret'), 'linux').decryptString(Buffer.from('x')), 'x')
})

test('helper environment filtering covers signing/auth secrets without stripping author or scope metadata', () => {
  const secrets = ['AUTH', 'auth', 'SIGNING_KEY', 'SIGNINGKEY', 'api-key', 'api.key', 'x-api-key']
  const ordinary = ['AUTHOR', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'OAUTH_SCOPE']
  for (const key of secrets) assert.equal(SENSITIVE_ENVIRONMENT_NAME.test(key), true, key)
  for (const key of ordinary) assert.equal(SENSITIVE_ENVIRONMENT_NAME.test(key), false, key)
  const environment = Object.fromEntries([...secrets, ...ordinary].map((key) => [key, 'value']))
  assert.deepEqual(withoutSensitiveEnvironment(environment), Object.fromEntries(ordinary.map((key) => [key, 'value'])))
})

function fakeEncryption(available = true): EncryptionProvider {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (value) => Buffer.from(`enc:${value}`, 'utf8'),
    decryptString: (value) => value.toString('utf8').replace(/^enc:/, ''),
  }
}

async function withTempFile(run: (filename: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'copilot-desktop-credentials-'))
  try {
    await run(join(dir, 'protected-credentials.json'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('status reports every credential as not configured on a fresh vault', async () => {
  await withTempFile(async (filename) => {
    const store = new SecureCredentialStore(filename, fakeEncryption())
    const status = await store.status()
    assert.equal(status.available, true)
    assert.equal(status.storeError, false)
    assert.deepEqual(status.entries.map((entry) => entry.configured), [false, false, false, false, false])
  })
})

test('saveCredential persists an encrypted record and resolveEnvironment decrypts it', async () => {
  await withTempFile(async (filename) => {
    const store = new SecureCredentialStore(filename, fakeEncryption())
    await store.saveCredential('COPILOT_PROVIDER_API_KEY', ' sk-test-value ')
    const environment = await store.resolveEnvironment()
    assert.equal(environment.COPILOT_PROVIDER_API_KEY, 'sk-test-value')

    const onDisk = JSON.parse(await readFile(filename, 'utf8')) as { credentials: Array<{ encryptedValue: string }> }
    assert.equal(onDisk.credentials.length, 1)
    assert.notEqual(onDisk.credentials[0]?.encryptedValue, 'sk-test-value')

    const status = await store.status()
    const entry = status.entries.find((candidate) => candidate.name === 'COPILOT_PROVIDER_API_KEY')
    assert.equal(entry?.configured, true)
    assert.equal(entry?.source, 'protected-store')
  })
})

test('saveCredential refuses to save when protected storage is unavailable', async () => {
  await withTempFile(async (filename) => {
    const store = new SecureCredentialStore(filename, fakeEncryption(false))
    await assert.rejects(() => store.saveCredential('GH_TOKEN', 'gho_test'), /unavailable/i)
  })
})

test('saveCredential rejects an empty secret', async () => {
  await withTempFile(async (filename) => {
    const store = new SecureCredentialStore(filename, fakeEncryption())
    await assert.rejects(() => store.saveCredential('GH_TOKEN', '   '))
  })
})

test('deleteCredential removes a saved record', async () => {
  await withTempFile(async (filename) => {
    const store = new SecureCredentialStore(filename, fakeEncryption())
    await store.saveCredential('GH_TOKEN', 'gho_test')
    await store.deleteCredential('GH_TOKEN')
    const status = await store.status()
    const entry = status.entries.find((candidate) => candidate.name === 'GH_TOKEN')
    assert.equal(entry?.configured, false)
  })
})

test('resolveEnvironment prefers an inherited environment value over a saved one', async () => {
  await withTempFile(async (filename) => {
    const store = new SecureCredentialStore(filename, fakeEncryption())
    await store.saveCredential('GH_TOKEN', 'gho_saved')
    const previous = process.env.GH_TOKEN
    process.env.GH_TOKEN = 'gho_inherited'
    try {
      const environment = await store.resolveEnvironment()
      assert.equal(environment.GH_TOKEN, undefined)
      const status = await store.status()
      const entry = status.entries.find((candidate) => candidate.name === 'GH_TOKEN')
      assert.equal(entry?.source, 'environment')
    } finally {
      if (previous === undefined) delete process.env.GH_TOKEN
      else process.env.GH_TOKEN = previous
    }
  })
})

test('writing an empty document removes the file entirely', async () => {
  await withTempFile(async (filename) => {
    const store = new SecureCredentialStore(filename, fakeEncryption())
    await store.saveCredential('GH_TOKEN', 'gho_test')
    await store.deleteCredential('GH_TOKEN')
    await assert.rejects(() => readFile(filename, 'utf8'), /ENOENT/)
  })
})

test('secretEnvArgs marks every configured credential variable present in the environment', () => {
  assert.deepEqual(
    secretEnvArgs({ GH_TOKEN: 'gho_test', COPILOT_PROVIDER_API_KEY: 'sk-test', COPILOT_GITHUB_TOKEN: 'github_pat_test' }),
    ['--secret-env-vars=COPILOT_GITHUB_TOKEN', '--secret-env-vars=COPILOT_PROVIDER_API_KEY', '--secret-env-vars=GH_TOKEN'],
  )
})

test('secretEnvArgs produces no flags when nothing is present', () => {
  assert.deepEqual(secretEnvArgs({}), [])
})

test('secretEnvArgs protects a credential that is only ambient (not vault-injected)', () => {
  // Simulates PtySession's merged `{ ...process.env, ...vaultEnvironment }`: a
  // variable already present in the parent process's own environment must be
  // protected exactly like one the vault decrypted, since Copilot receives
  // both the same way.
  assert.deepEqual(
    secretEnvArgs({ GH_TOKEN: 'gho_ambient', UNRELATED_VAR: 'x' } as NodeJS.ProcessEnv),
    ['--secret-env-vars=GH_TOKEN'],
  )
})

test('secretEnvArgs ignores an empty-string value', () => {
  assert.deepEqual(secretEnvArgs({ GH_TOKEN: '' }), [])
})

test('secretEnvArgs protects common ambient secret names beyond the desktop vault', () => {
  assert.deepEqual(
    secretEnvArgs({ AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE', servicePassword: 'secret', ORDINARY: 'visible' }),
    ['--secret-env-vars=AWS_ACCESS_KEY_ID', '--secret-env-vars=servicePassword'],
  )
})

test('withoutSensitiveEnvironment removes credentials without mutating the source', () => {
  const source = { GH_TOKEN: 'secret', COPILOT_PROVIDER_API_KEY: 'key', PATH: 'safe' }
  const result = withoutSensitiveEnvironment(source)
  assert.deepEqual(result, { PATH: 'safe' })
  assert.equal(source.GH_TOKEN, 'secret')
})

test('concurrent saveCredential calls for different variables do not clobber each other', async () => {
  await withTempFile(async (filename) => {
    const store = new SecureCredentialStore(filename, fakeEncryption())
    await Promise.all([
      store.saveCredential('GH_TOKEN', 'gho_a'),
      store.saveCredential('COPILOT_PROVIDER_API_KEY', 'sk_b'),
    ])
    const environment = await store.resolveEnvironment()
    assert.equal(environment.GH_TOKEN, 'gho_a')
    assert.equal(environment.COPILOT_PROVIDER_API_KEY, 'sk_b')
  })
})

test('a transient read error does not quarantine the vault on save', async () => {
  await withTempFile(async (filename) => {
    const store = new SecureCredentialStore(filename, fakeEncryption())
    await store.saveCredential('GH_TOKEN', 'gho_test')
    // A directory at the vault path makes readFile fail with EISDIR, which is I/O, not corruption.
    const { rename, mkdir, readdir } = await import('node:fs/promises')
    const moved = `${filename}.held`
    await rename(filename, moved)
    await mkdir(filename)
    await assert.rejects(() => store.saveCredential('GH_TOKEN', 'gho_other'))
    assert.deepEqual((await readdir(join(filename, '..'))).filter((name) => name.includes('corrupt')), [])
  })
})

test('a corrupt vault is quarantined by saveCredential and deleteCredential', async () => {
  const { writeFile, readdir } = await import('node:fs/promises')
  await withTempFile(async (filename) => {
    const store = new SecureCredentialStore(filename, fakeEncryption())
    await writeFile(filename, '{ not json')
    await store.deleteCredential('GH_TOKEN')
    assert.equal((await readdir(join(filename, '..'))).filter((name) => name.includes('.corrupt-')).length, 1)
    await writeFile(filename, JSON.stringify({ version: 'x', credentials: [] }))
    await store.saveCredential('GH_TOKEN', 'gho_test')
    assert.equal((await store.resolveEnvironment()).GH_TOKEN, 'gho_test')
  })
})

test('resolveEnvironment skips a record that cannot be decrypted', async () => {
  await withTempFile(async (filename) => {
    const encryption: EncryptionProvider = {
      ...fakeEncryption(),
      decryptString: (value) => {
        const text = value.toString('utf8')
        if (text.includes('broken')) throw new Error('cannot decrypt')
        return text.replace(/^enc:/, '')
      },
    }
    const store = new SecureCredentialStore(filename, encryption)
    await store.saveCredential('GH_TOKEN', 'broken')
    await store.saveCredential('COPILOT_PROVIDER_API_KEY', 'sk-good')
    const previous = process.env.GH_TOKEN
    delete process.env.GH_TOKEN
    try {
      assert.deepEqual(await store.resolveEnvironment(), { COPILOT_PROVIDER_API_KEY: 'sk-good' })
    } finally {
      if (previous !== undefined) process.env.GH_TOKEN = previous
    }
  })
})

test('a vault written by a newer app version is preserved, not quarantined', async () => {
  const { writeFile, readFile: read, readdir } = await import('node:fs/promises')
  await withTempFile(async (filename) => {
    const store = new SecureCredentialStore(filename, fakeEncryption())
    const newer = JSON.stringify({ version: 2, credentials: [] })
    await writeFile(filename, newer)
    await assert.rejects(() => store.saveCredential('GH_TOKEN', 'gho_test'), /newer version/)
    await assert.rejects(() => store.deleteCredential('GH_TOKEN'), /newer version/)
    assert.equal(await read(filename, 'utf8'), newer)
    assert.deepEqual((await readdir(join(filename, '..'))).filter((name) => name.includes('.corrupt-')), [])
  })
})

test('resolveEnvironment logs the name, never the value, of a skipped record', async () => {
  await withTempFile(async (filename) => {
    const logged: string[] = []
    const encryption: EncryptionProvider = { ...fakeEncryption(), decryptString: () => { throw new Error('cannot decrypt') } }
    const store = new SecureCredentialStore(filename, encryption, (message) => logged.push(message))
    await store.saveCredential('COPILOT_PROVIDER_API_KEY', 'sk-secret-value')
    const previous = process.env.COPILOT_PROVIDER_API_KEY
    delete process.env.COPILOT_PROVIDER_API_KEY
    try {
      assert.deepEqual(await store.resolveEnvironment(), {})
    } finally {
      if (previous !== undefined) process.env.COPILOT_PROVIDER_API_KEY = previous
    }
    assert.equal(logged.length, 1)
    assert.match(logged[0]!, /COPILOT_PROVIDER_API_KEY/)
    assert.doesNotMatch(logged[0]!, /sk-secret-value/)
  })
})
