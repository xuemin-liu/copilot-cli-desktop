// No imports: the recorder's isolated-world script receives these sources as strings, and the main process uses the same rules.

/** Element attributes that mark a credential or a value a page wants kept private. The element picker and the action
 * recorder both test `id`, `name`, `autocomplete` and `type` against this, and treat `data-private` the same way. */
export const SENSITIVE_ELEMENT_SOURCE = String.raw`password|passwd|credential|secret|token|csrf|xsrf|api[-_]?key|cookie|one-time-code|\bcc-`

/** A token that looks like a record identifier: 5+ digits, a UUID, 8+ hex characters, letters mixed with 4+ digits, or
 * a dotted identifier anywhere in it (a DICOM UID such as 1.2.840.1.5, however short its parts, even after a prefix). */
export const IDENTIFIER_TOKEN_SOURCE = String.raw`^(?:.*\d{5,}.*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?=.*\d)[0-9a-f]{8,}|(?=(?:[^\d]*\d){4})(?=.*[a-z])[a-z0-9]+|.*\d+(?:\.\d+){2,}.*)$`

/** Path words after which a slug-like segment is taken to name a person. */
export const COLLECTION_WORDS = ['patient', 'patients', 'person', 'persons', 'people', 'user', 'users', 'member', 'members', 'profile', 'profiles',
  'account', 'accounts', 'subject', 'subjects', 'customer', 'customers', 'client', 'clients', 'contact', 'contacts', 'employee', 'employees', 'student', 'students']

const identifier = new RegExp(IDENTIFIER_TOKEN_SOURCE, 'i')
const slug = /^[a-z]+(?:[-_][a-z]+)+$/i
const collection = new Set(COLLECTION_WORDS)

/** Whether one token (a path segment, or a word of an attribute value) looks like a record identifier. */
export function identifierLike(token: string): boolean {
  return identifier.test(token)
}

/** Path segments with identifiers replaced by `[id]`, and a name-like slug after an identifier or a collection word by `[slug]`. */
export function redactPathSegments(segments: string[]): string[] {
  const result: string[] = []
  let previous = ''
  for (const raw of segments) {
    let segment = raw
    try { segment = decodeURIComponent(raw) } catch { /* Keep the raw segment. */ }
    let replaced: string
    if (!segment) replaced = ''
    else if (identifierLike(segment)) replaced = '[id]'
    else if (slug.test(segment) && (previous === '[id]' || collection.has(previous.toLowerCase()))) replaced = '[slug]'
    else replaced = raw.length > 64 ? '[segment]' : raw
    result.push(replaced)
    previous = replaced === '[id]' ? '[id]' : segment
  }
  return result
}

/** A page address for a recording: origin and path only, the query shown as `?…`, the fragment dropped, and record
 * identifiers and name slugs in the path replaced. Non-HTTP(S) addresses keep only their scheme. */
export function recordingUrl(value: string): string {
  if (!value) return ''
  if (value.length > 8192) return '[redacted oversized URL]'
  let url: URL
  try { url = new URL(value) } catch { return '[unreadable address]' }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return url.protocol === 'about:' ? `about:${url.pathname}` : url.protocol
  const path = redactPathSegments(url.pathname.split('/')).join('/')
  return `${url.origin}${path}${url.search ? '?…' : ''}`
}

/** Whether an attribute value is safe to use as a selector: none of its words is an identifier, and no collection word
 * is followed by more words (`patient-jane-doe`). A value that fails is skipped as a selector source, not masked.
 * Self-contained: the recorder's isolated world runs this function's source with the two pattern arguments. */
export function selectorValueSafe(value: string, identifierSource: string, collectionWords: readonly string[]): boolean {
  if (!value || value.length > 80) return false
  // A dotted identifier (a DICOM UID such as 1.2.840.113619) is one identifier however short its parts, even run on
  // from a prefix (uid1.2.840.1): look for one before the value is split into words at its dots.
  if (/\d+(?:\.\d+){2,}/.test(value)) return false
  const identifierToken = new RegExp(identifierSource, 'i')
  const words = value.split(/[-_.:/\s]+/).filter(Boolean)
  for (let index = 0; index < words.length; index++) {
    if (identifierToken.test(words[index]!)) return false
    if (collectionWords.includes(words[index]!.toLowerCase()) && index < words.length - 1) return false
  }
  return true
}
