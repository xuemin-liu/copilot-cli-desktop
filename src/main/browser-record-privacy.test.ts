import assert from 'node:assert/strict'
import test from 'node:test'
import { COLLECTION_WORDS, IDENTIFIER_TOKEN_SOURCE, SENSITIVE_ELEMENT_SOURCE, identifierLike, recordingUrl, redactPathSegments, selectorValueSafe } from './browser-record-privacy.js'

const safe = (value: string): boolean => selectorValueSafe(value, IDENTIFIER_TOKEN_SOURCE, COLLECTION_WORDS)

test('record identifiers are recognized: long digit runs, UUIDs, hex, mixed alphanumerics and dotted UIDs', () => {
  for (const token of ['12345', 'acc-0012345', '3f2a9c1e-1b2c-4d5e-8f90-a1b2c3d4e5f6', 'deadbeef12', 'A12B345', 'mrn9876x', '1.2.840.113619.2.55', '1.2.3'])
    assert.ok(identifierLike(token), token)
  for (const token of ['viewer', 'mpr', 'h264', 'studies', 'worklist', 'v2', 'page-3', 'abcdefgh'])
    assert.ok(!identifierLike(token), token)
})

test('recording addresses keep origin and route words, and drop queries, fragments, identifiers and name slugs', () => {
  assert.equal(recordingUrl('https://pacs.example/app/studies/1.2.840.113619.2.55/viewer/mpr?patient=Jane#x'), 'https://pacs.example/app/studies/[id]/viewer/mpr?…')
  assert.equal(recordingUrl('https://pacs.example/patients/jane-testpatient'), 'https://pacs.example/patients/[slug]')
  assert.equal(recordingUrl('https://pacs.example/studies/12345678/john-smith/series'), 'https://pacs.example/studies/[id]/[slug]/series')
  assert.equal(recordingUrl('https://pacs.example/viewer/mpr'), 'https://pacs.example/viewer/mpr')
  // A dotted UID after a prefix in the same segment, however short its parts.
  assert.equal(recordingUrl('https://pacs.example/viewer/study-1.2.840.1.5/mpr'), 'https://pacs.example/viewer/[id]/mpr')
  assert.equal(recordingUrl('https://pacs.example/uid1.2.840.1'), 'https://pacs.example/[id]')
  assert.ok(identifierLike('series_1.2.3'))
  assert.equal(recordingUrl('https://user:secret@pacs.example/a'), 'https://pacs.example/a')
  assert.equal(recordingUrl('about:blank'), 'about:blank')
  assert.equal(recordingUrl('data:text/html,<b>Jane</b>'), 'data:')
  assert.equal(recordingUrl('not a url'), '[unreadable address]')
})

test('documented limits: a name with no collection word before it is kept', () => {
  assert.equal(recordingUrl('https://pacs.example/worklist/doe-john/studies'), 'https://pacs.example/worklist/doe-john/studies')
  assert.equal(recordingUrl('https://pacs.example/john-smith/studies'), 'https://pacs.example/john-smith/studies')
  assert.deepEqual(redactPathSegments(['', 'users', 'mary-jones']), ['', 'users', '[slug]'])
})

test('selector values are skipped when a word is an identifier or follows a collection word', () => {
  for (const value of ['save-button', 'worklist', 'menu-mpr', 'studyTable']) assert.ok(safe(value), value)
  for (const value of ['row-12345', 'study_3f2a9c1e-1b2c-4d5e-8f90-a1b2c3d4e5f6', 'patient-jane-doe', 'users:mary', 'x'.repeat(81), ''])
    assert.ok(!safe(value), value)
  // A standalone value matching no pattern stays usable outside data containers (a documented limit).
  assert.ok(safe('row-testpatient-jane'))
  // A dotted UID is an identifier however short its parts, alone or run on from a prefix.
  for (const value of ['study-1.2.840.1.5', '1.2.3.4', 'uid1.2.840.1', 'series_1.2.3:open']) assert.ok(!safe(value), value)
  assert.ok(safe('menu.open'), 'dots between words are fine')
})

test('sensitive element attributes include credentials, one-time codes and payment fields', () => {
  const sensitive = new RegExp(SENSITIVE_ELEMENT_SOURCE, 'i')
  for (const value of ['password', 'new-password', 'one-time-code', 'cc-number', 'api_key', 'csrf-token'])
    assert.ok(sensitive.test(value), value)
  for (const value of ['username', 'email', 'search', 'accept']) assert.ok(!sensitive.test(value), value)
})
