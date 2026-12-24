import type { Readable } from 'node:stream'

// Reserve one character for Enter in the existing WSL write request. Limit raw bytes
// as they arrive, including space for an optional CRLF from a here-document.
const MAX_LINE_BYTES = 63_999

export async function terminalLineRequest(args: string[], input: Readable & { isTTY?: boolean }, timeoutMs = 10_000) {
  const id = args[0]
  if (args.length !== 1 || !id || !/^[\w-]{1,128}$/.test(id) || input.isTTY) {
    throw new Error('Use send-line ID with one command on standard input from a pipe or quoted here-document.')
  }
  const chunks: Buffer[] = []
  let size = 0
  const deadline = setTimeout(() => input.destroy(new Error('Timed out reading the command. No input sent.')), timeoutMs)
  try {
    for await (const chunk of input) {
      size += chunk.length
      if (size > MAX_LINE_BYTES + 2) throw new Error('Command exceeds 63999 UTF-8 bytes.')
      chunks.push(chunk)
    }
  } finally { clearTimeout(deadline) }

  const bytes = Buffer.concat(chunks)
  let end = bytes.length
  if (bytes[end - 1] === 10) {
    end--
    if (bytes[end - 1] === 13) end--
  }
  if (end > MAX_LINE_BYTES) throw new Error('Command exceeds 63999 UTF-8 bytes.')
  const line = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end))
  if (!line.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(line)) {
    throw new Error('Send one non-empty line without control characters. No input sent.')
  }
  return { action: 'write', id, text: line + '\r' }
}
