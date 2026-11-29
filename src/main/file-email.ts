import { createHash } from 'node:crypto'
import { Worker } from 'node:worker_threads'

export const FILE_EMAIL_LIMIT = 5 * 1024 * 1024

export interface EmailAttachment {
  name: string
  size: number
  openable: boolean
}

export interface EmailPreview {
  from: string
  to: string
  cc: string
  date: string
  subject: string
  html: string
  plain: string
  bodyLimited: boolean
  attachments: EmailAttachment[]
}

export type EmailAttachmentExtension = 'txt' | 'png' | 'jpg' | 'gif'
export interface OpenableEmailAttachment { extension: EmailAttachmentExtension; bytes: Uint8Array }

export interface EmailParseRequest { bytes: Uint8Array; attachmentIndex: number | null }
export type EmailParseResult = { preview: EmailPreview } | { attachment: OpenableEmailAttachment } | null

const MAX_PENDING = 8
const PARSE_TIMEOUT_MS = 5_000
let pending = 0
let queue = Promise.resolve()

export function emailDigest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Keep parser work off the main thread and bound how many buffers are waiting for it. */
export function parseEmail(bytes: Uint8Array, attachmentIndex: number | null = null): Promise<EmailParseResult | 'busy'> {
  if (pending >= MAX_PENDING) return Promise.resolve('busy')
  pending++
  const job = queue.then(() => runEmailWorker({ bytes, attachmentIndex })).catch(() => null)
  queue = job.then(() => { pending-- })
  return job
}

async function runEmailWorker(request: EmailParseRequest): Promise<EmailParseResult> {
  const worker = new Worker(new URL('./file-email-worker.js', import.meta.url), {
    workerData: request,
    resourceLimits: { maxOldGenerationSizeMb: 96 },
  })
  let timer: NodeJS.Timeout | undefined
  try {
    return await new Promise<EmailParseResult>(resolve => {
      timer = setTimeout(() => resolve(null), PARSE_TIMEOUT_MS).unref()
      worker.once('message', resolve)
      worker.once('error', () => resolve(null))
      worker.once('exit', () => resolve(null))
      worker.unref()
    })
  } finally {
    clearTimeout(timer)
    await worker.terminate()
  }
}
