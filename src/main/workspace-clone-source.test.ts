import assert from 'node:assert/strict'
import test from 'node:test'
import { CloneProblem, parseCloneSource } from './workspace-clone-source.js'

test('the only command conveniences resolve to the same Git addresses as a pasted URL', () => {
  const address = 'https://github.com/Some-Org/my.repo.git'
  for (const source of [address, '  git clone  ' + address + ' ', 'gh repo clone Some-Org/my.repo', 'gh repo clone Some-Org/my.repo.git']) {
    assert.deepEqual(parseCloneSource(source), { address, protocol: 'https', folder: 'my.repo' })
  }
  for (const source of ['ssh://git@code.example:2222/org/team/notes.git', 'git@work:org/notes.git', 'ssh://example.org/notes/', 'git@[::1]:org/notes']) {
    assert.deepEqual(parseCloneSource('git clone ' + source), { address: source, protocol: 'ssh', folder: 'notes' })
  }
  assert.equal(parseCloneSource('https://127.0.0.1:8443/project/_git/Repo', 'My project 2').folder, 'My project 2')
  assert.equal(parseCloneSource('https://example.org/.github').folder, '.github')
})

test('reject credentials, shell syntax, flags, ambiguous addresses and local paths without quoting input', () => {
  const url = 'https://example.org/owner/repo.git'
  for (const invalid of [
    null, {}, 3, '', 'user/repo', 'https://example.org', 'file:///private/repo', 'C:\\repo', '../repo', '//host/share',
    'http://example.org/o/r', 'git://example.org/o/r', 'ext::helper', 'ssh://-oProxyCommand=bad/r', 'user@host:repo',
    'git@host:/repo', 'git@host:-option', 'https://.host/o/r', 'https://a..b/o/r', 'https://bad-/o/r',
    'https://localhost:0/r', 'ssh://git@host:65536/r', 'https://host:abc/repo', 'https://host:/repo',
    'https://127.1/o/r', 'https://0x7f000001/o/r', 'https://[::1]extra/r', 'https://host//repo', 'https://host/a/../b',
    'https://host/%2fsecret/r', 'https://host/./repo', 'https://host/.git', 'https://host/r' + 'x'.repeat(2048),
    'https://secret@example.org/r', 'https://user:secret@example.org/r', 'ssh://git:secret@host/r', 'ssh://secret@host/r',
    'https://@example.org/r', url + '?token=secret', url + '#secret', url + '\\secret', url + ';echo', url + '&&echo',
    'git clone --recursive ' + url, 'git clone ' + url + ' target', 'git clone -- ' + url, 'git clone "' + url + '"',
    'git clone ' + url + ' | bad', 'git clone ' + url + '\r\n', 'git clone ' + url + '\nfoo', url + '\0', url + '\t',
    url + '$(bad)', url + '\u0060bad\u0060', url + '>out', url + '\u202e', url + '*', url + ' || bad',
    'gh repo clone org/repo -- -b main', 'gh repo clone -x/y', 'gh repo clone owner/repo/extra', 'gh repo clone o/..',
    'gh repo clone org/repo .', 'gh repo clone ' + url, 'git clone gh repo clone org/repo',
  ]) {
    assert.throws(() => parseCloneSource(invalid), error => error instanceof CloneProblem && !/secret|example\.org/.test(error.message), String(invalid))
  }
})

test('the default and override must each name one safe child directory', () => {
  const url = 'https://host/team/repo'
  for (const invalid of [null, 3, ' ', '..', '.', '.gIt', 'git~1', '-flag', 'sub/folder', 'C:\\dir', 'repo:stream',
    'repo ', 'foo.', 'CON', 'lpt2.txt', 'NUL.git', 'com¹', 'a\nb', 'a'.repeat(256), '字'.repeat(86)]) {
    assert.throws(() => parseCloneSource(url, invalid), CloneProblem, String(invalid))
  }
  assert.throws(() => parseCloneSource('git@host:org/aux.git'), /folder name/)
  assert.equal(parseCloneSource('git@host:org/aux.git', 'Other').folder, 'Other')
})
