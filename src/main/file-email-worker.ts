import { parentPort, workerData } from 'node:worker_threads'
import PostalMime, { type Address, type Attachment } from 'postal-mime'
import type { EmailAttachmentExtension, EmailParseRequest, EmailParseResult } from './file-email.js'

const BODY_LIMIT = 512 * 1024
const DISPLAY_CONTROLS = /[\p{Cc}\p{Bidi_Control}]/gu
const RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i

function display(value: string): string {
  return value.replace(DISPLAY_CONTROLS, '').trim()
}

function addressText(address: Address): string {
  if (address.group) return `${display(address.name)}: ${address.group.map(addressText).join(', ')};`
  const name = display(address.name)
  const mailbox = display(address.address)
  return name && mailbox ? `${name} <${mailbox}>` : name || mailbox
}

function attachmentBytes(attachment: Attachment): Uint8Array {
  // The pinned PostalMime patch keeps the exact bytes in the default ArrayBuffer encoding.
  return typeof attachment.content === 'string' ? new Uint8Array() : new Uint8Array(attachment.content)
}

function openableExtension(name: string, bytes: Uint8Array): EmailAttachmentExtension | null {
  if (!name || name.length > 255 || name !== display(name) || /[<>:"/\\|?*]|\.$/.test(name) || RESERVED_NAME.test(name)) return null
  const dot = name.lastIndexOf('.')
  if (dot < 1) return null
  const extension = name.slice(dot + 1).toLowerCase()
  const head = Buffer.from(bytes.subarray(0, 8))
  if (extension === 'png' && head.toString('hex') === '89504e470d0a1a0a') return 'png'
  if ((extension === 'jpg' || extension === 'jpeg') && head.subarray(0, 3).toString('hex') === 'ffd8ff') return 'jpg'
  if (extension === 'gif' && /^GIF8[79]a/.test(head.toString('latin1'))) return 'gif'
  if (extension !== 'txt') return null
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return /^\s*%PDF-\d\.\d/.test(text) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) ? null : 'txt'
  } catch { return null }
}

async function parse({ bytes, attachmentIndex }: EmailParseRequest): Promise<EmailParseResult> {
  const email = await PostalMime.parse(bytes, {
    maxNestingDepth: 24,
    maxHeadersSize: 128 * 1024,
    maxPartCount: 256,
    forceRfc822Attachments: true,
  })
  if (email.headers.length === 0) return null
  if (attachmentIndex !== null) {
    const attachment = email.attachments[attachmentIndex]
    if (!attachment) return null
    const content = attachmentBytes(attachment)
    const extension = openableExtension(attachment.filename ?? '', content)
    return extension ? { attachment: { extension, bytes: content } } : null
  }
  const html = email.html ?? ''
  const plain = email.text ?? ''
  return { preview: {
    from: email.from ? addressText(email.from) : '',
    to: email.to?.map(addressText).join(', ') ?? '',
    cc: email.cc?.map(addressText).join(', ') ?? '',
    date: display(email.headers.find(header => header.key === 'date')?.value ?? ''),
    subject: display(email.subject ?? ''),
    html: html.length <= BODY_LIMIT ? html : '',
    plain: plain.slice(0, BODY_LIMIT),
    bodyLimited: html.length > BODY_LIMIT || plain.length > BODY_LIMIT,
    attachments: email.attachments.map(attachment => {
      const original = attachment.filename ?? ''
      const content = attachmentBytes(attachment)
      return { name: display(original) || 'Unnamed attachment', size: content.byteLength, openable: openableExtension(original, content) !== null }
    }),
  } }
}

parentPort?.postMessage(await parse(workerData as EmailParseRequest).catch(() => null))
