import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CopilotProviderConfig } from './provider-config.js'
import { ProviderSettings } from '../renderer/components/SettingsApp.js'
import {
  editTrackedDraft,
  finishTrackedDraftSave,
  sameProviderValue,
} from '../renderer/settings-draft-conflict.js'

const github: CopilotProviderConfig = { type: 'github', baseUrl: '', model: '', offline: false }
const openai: CopilotProviderConfig = { type: 'openai', baseUrl: 'https://api.example.com/v1', model: 'gpt-4.1', offline: false }

test('sameProviderValue compares all four provider fields', () => {
  assert.equal(sameProviderValue(openai, { ...openai }), true)
  assert.equal(sameProviderValue(openai, { ...openai, type: 'azure' }), false)
  assert.equal(sameProviderValue(openai, { ...openai, baseUrl: 'https://other.example/v1' }), false)
  assert.equal(sameProviderValue(openai, { ...openai, model: 'gpt-4.1-mini' }), false)
  assert.equal(sameProviderValue(openai, { ...openai, offline: true }), false)
})

test('editTrackedDraft collapses reverted provider edits when idle and preserves in-flight reverts while saving', () => {
  const edited = editTrackedDraft(openai, null, { ...openai, offline: true }, false, sameProviderValue)
  assert.deepEqual(edited?.value, { ...openai, offline: true })

  assert.equal(editTrackedDraft(openai, edited, { ...openai, offline: false }, false, sameProviderValue), null, 'reverting while idle clears draft')

  const revertedInFlight = editTrackedDraft(openai, edited, { ...openai, offline: false }, true, sameProviderValue)
  assert.deepEqual(revertedInFlight?.value, openai, 'reverting while save is pending keeps explicit draft')
})

test('finishTrackedDraftSave resets clean on matching save and preserves newer in-flight provider edits', () => {
  const submitted: CopilotProviderConfig = { ...openai, baseUrl: '  https://api.example.com/v1  ', offline: true }
  const normalized: CopilotProviderConfig = { ...openai, baseUrl: 'https://api.example.com/v1', offline: true }
  const submittedDraft = editTrackedDraft(openai, null, submitted, true, sameProviderValue)
  const normalizedDraft = editTrackedDraft(openai, null, normalized, true, sameProviderValue)
  const revertedDraft = editTrackedDraft(openai, submittedDraft, openai, true, sameProviderValue)
  const newerEdit: CopilotProviderConfig = { ...normalized, model: 'gpt-5' }
  const newerDraft = editTrackedDraft(openai, submittedDraft, newerEdit, true, sameProviderValue)

  assert.equal(finishTrackedDraftSave(null, submitted, normalized, normalized, sameProviderValue), null)
  assert.equal(finishTrackedDraftSave(submittedDraft, submitted, normalized, normalized, sameProviderValue), null, 'clears draft matching submitted values even after normalization')
  assert.equal(finishTrackedDraftSave(normalizedDraft, submitted, normalized, normalized, sameProviderValue), null, 'clears draft matching saved values')

  assert.deepEqual(
    finishTrackedDraftSave(revertedDraft, submitted, normalized, normalized, sameProviderValue)?.value,
    openai,
    'preserves an in-flight revert back to the pre-save provider',
  )
  assert.deepEqual(
    finishTrackedDraftSave(newerDraft, submitted, normalized, normalized, sameProviderValue)?.value,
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
