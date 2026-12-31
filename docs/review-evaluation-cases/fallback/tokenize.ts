export interface Token { readonly kind: 'word' | 'space' | 'mark'; readonly text: string }

/** Pure and synchronous: the same text always gives equal tokens. It never throws, and nobody may change its result. */
export function tokenize(text: string): readonly Token[] {
  const tokens: Token[] = []
  for (const [part] of text.matchAll(/[A-Za-z0-9_]+|[ \t\r\n]+|[^A-Za-z0-9_ \t\r\n]/gu)) {
    const kind = /^[A-Za-z0-9_]/.test(part) ? 'word' : /^[ \t\r\n]/.test(part) ? 'space' : 'mark'
    tokens.push(Object.freeze({ kind, text: part }))
  }
  return Object.freeze(tokens)
}
