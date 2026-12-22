import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CopilotProviderConfig } from './provider-config.js'
import {
  ProviderSettings,
  editProviderDraft,
  reconcileProviderAfterSave,
  sameProviderConfig,
} from '../renderer/components/SettingsApp.js'

const github: CopilotProviderConfig = { type: 'github', baseUrl: '', model: '', offline: false }
const openai: CopilotProviderConfig = { type: 'openai', baseUrl: 'https://api.example.com/v1', model: 'gpt-4.1', offline: false }

test('sameProviderConfig compares all four provider fields', () => {
  assert.equal(sameProviderConfig(openai, { ...openai }), true)
  assert.equal(sameProviderConfig(openai, { ...openai, type: 'azure' }), false)
  assert.equal(sameProviderConfig(openai, { ...openai, baseUrl: 'https://other.example/v1' }), false)
  assert.equal(sameProviderConfig(openai, { ...openai, model: 'gpt-4.1-mini' }), false)
  assert.equal(sameProviderConfig(openai, { ...openai, offline: true }), false)
})

test('editProviderDraft collapses reverted edits when idle and preserves in-flight reverts while saving', () => {
  const edited = editProviderDraft(openai, null, { offline: true }, false)
  assert.deepEqual(edited, { ...openai, offline: true })

  assert.equal(editProviderDraft(openai, edited, { offline: false }, false), null, 'reverting while idle clears draft')

  const revertedInFlight = editProviderDraft(openai, edited, { offline: false }, true)
  assert.deepEqual(revertedInFlight, openai, 'reverting while save is pending keeps explicit draft')
})

test('reconcileProviderAfterSave resets clean on matching save and preserves newer in-flight edits', () => {
  const submitted: CopilotProviderConfig = { ...openai, baseUrl: '  https://api.example.com/v1  ', offline: true }
  const normalized: CopilotProviderConfig = { ...openai, baseUrl: 'https://api.example.com/v1', offline: true }

  assert.equal(reconcileProviderAfterSave(submitted, null, normalized), null)
  assert.equal(reconcileProviderAfterSave(submitted, submitted, normalized), null, 'clears draft matching submitted values even after normalization')
  assert.equal(reconcileProviderAfterSave(submitted, normalized, normalized), null, 'clears draft matching saved values')

  assert.deepEqual(
    reconcileProviderAfterSave(submitted, openai, normalized),
    openai,
    'preserves an in-flight revert back to the pre-save provider',
  )
  const newerEdit: CopilotProviderConfig = { ...normalized, model: 'gpt-5' }
  assert.deepEqual(
    reconcileProviderAfterSave(submitted, newerEdit, normalized),
    newerEdit,
    'preserves an unrelated edit made while save was pending',
  )
})

test('ProviderSettings renders saved provider fields and disables custom fields for GitHub Copilot', () => {
  const noopSave = () => Promise.resolve()
  const githubHtml = renderToStaticMarkup(<ProviderSettings provider={github} onSave={noopSave} />)
  assert.match(githubHtml, /<option value="github" selected="">GitHub Copilot<\/option>/)
  assert.match(githubHtml, /<input type="text" disabled=""[^>]*value=""/)
  assert.doesNotMatch(githubHtml, /Discard changes/)

  const customHtml = renderToStaticMarkup(<ProviderSettings provider={{ ...openai, offline: true }} onSave={noopSave} />)
  assert.match(customHtml, /<option value="openai" selected="">OpenAI-compatible<\/option>/)
  assert.match(customHtml, /value="gpt-4\.1"/)
  assert.match(customHtml, /value="https:\/\/api\.example\.com\/v1"/)
  assert.match(customHtml, /type="checkbox" checked=""/)
  assert.doesNotMatch(customHtml, /Discard changes/)
})
