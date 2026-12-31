/** Shared by the form and the main process. Never quote untrusted text in an error. */
export class CloneProblem extends Error {}

export interface CloneSource {
  address: string
  protocol: 'https' | 'ssh'
  folder: string
}

export type ClonePhase = 'choosing' | 'checking' | 'cloning' | 'resolving' | 'checkout' | 'verifying' | 'adding'
export interface CloneProgress { phase: ClonePhase; percent?: number }

const UNSUPPORTED = 'Enter a plain HTTPS or SSH clone URL, git clone followed by that URL, or gh repo clone owner/repo. Leave out options, extra arguments and shell commands.'
const CREDENTIALS = 'Remove credentials from the URL, including the part before @ in HTTPS addresses. For SSH use git@host or omit the user. Git will use your local sign-in.'

function validHost(host: string): boolean {
  if (host.startsWith('[')) {
    try { return /^\[[\da-f:]+\]$/i.test(host) && !!new URL('https://' + host).hostname }
    catch { return false }
  }
  if (host.length > 253 || !host.split('.').every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) return false
  // Don't let a numeric name be interpreted as an abbreviated, octal or hexadecimal IP.
  if (/^(?:0x[\da-f]+|\d+)(?:\.(?:0x[\da-f]+|\d+))*$/i.test(host)) {
    const parts = host.split('.')
    return parts.length === 4 && parts.every(n => Number(n) <= 255 && String(Number(n)) === n)
  }
  return true
}

/** The picker supplies the parent. Neither the URL nor the optional name can supply another path. */
function directoryName(name: string): string {
  if (!/^[\p{L}\p{N}._ -]+$/u.test(name) || /^[ -]|[. ]$/.test(name) || /^\.git$/i.test(name)
    || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)
    || new TextEncoder().encode(name).length > 255) {
    throw new CloneProblem('Choose a new folder name without path separators, reserved names or trailing dots or spaces.')
  }
  return name
}

export function parseCloneSource(input: unknown, folder: unknown = ''): CloneSource {
  if (typeof input !== 'string' || input.length > 2048 || /[^\x20-\x7e]/.test(input)
    || typeof folder !== 'string' || folder.length > 255) throw new CloneProblem(UNSUPPORTED)
  const text = input.trim()
  const gh = /^gh +repo +clone +([a-zA-Z\d](?:[a-zA-Z\d-]{0,37}[a-zA-Z\d])?)\/([a-zA-Z\d_.-]+)$/.exec(text)
  // Only the two exact command prefixes are conveniences. Never split or evaluate shell syntax.
  const address = gh
    ? 'https://github.com/' + gh[1] + '/' + gh[2]!.replace(/\.git$/, '') + '.git'
    : text.replace(/^git +clone +/, '')
  const protocol = address.startsWith('https://') ? 'https' : 'ssh'
  const url = /^(?:https|ssh):\/\/([^/]+)\/(.+)$/.exec(address)
  const scp = /^git@(\[[\da-fA-F:]+\]|[^:]+):(.+)$/.exec(address)
  if (!url && !scp) throw new CloneProblem(UNSUPPORTED)
  const authority = url ? url[1]! : scp![1]!
  const server = protocol === 'ssh' && url ? authority.replace(/^git@/, '') : authority
  if (server.includes('@')) throw new CloneProblem(CREDENTIALS)
  const parts = /^(\[[\da-fA-F:]+\]|[^:]+)(?::([1-9]\d{0,4}))?$/.exec(server)
  if (!parts || !validHost(parts[1]!) || (parts[2] && Number(parts[2]) > 65535)) throw new CloneProblem(UNSUPPORTED)
  const segments = (url ?? scp)![2]!.replace(/\/$/, '').split('/')
  if (!segments.every(part => /^[a-zA-Z0-9_.][a-zA-Z0-9_.-]*$/.test(part) && part !== '.' && part !== '..' && part !== '.git')) {
    throw new CloneProblem(UNSUPPORTED)
  }
  const repo = segments.at(-1)!.replace(/\.git$/, '')
  if (!repo || repo === '.' || repo === '..') throw new CloneProblem(UNSUPPORTED)
  return { address, protocol, folder: directoryName(folder || repo) }
}
