import { randomUUID } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { nativeImage } from 'electron'
import { CHAT_IMAGE_LIMIT, MAX_CHAT_IMAGE_BYTES } from './session-chat-types.js'

const PNG_HEADER = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')

/** Bound the decoded bitmap before invoking Chromium. Never use a renderer-supplied path or file name. */
export function chatImagePng(value: unknown, codec: Pick<typeof nativeImage, 'createFromBuffer' | 'createFromBitmap'>): Buffer {
  if (!(value instanceof Uint8Array) || value.byteLength < 33 || value.byteLength > MAX_CHAT_IMAGE_BYTES) throw new Error(CHAT_IMAGE_LIMIT)
  const bytes = Buffer.from(value)
  if (!bytes.subarray(0, PNG_HEADER.length).equals(PNG_HEADER)) throw new Error(CHAT_IMAGE_LIMIT)
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  if (!width || !height || width > 8192 || height > 8192 || width * height > 16_000_000) throw new Error(CHAT_IMAGE_LIMIT)
  const decoded = codec.createFromBuffer(bytes)
  const size = decoded.getSize()
  if (decoded.isEmpty() || size.width !== width || size.height !== height) throw new Error('Could not read the pasted PNG.')
  // Strip metadata and any trailing content, even when NativeImage caches the original PNG.
  const png = codec.createFromBitmap(decoded.toBitmap(), size).toPNG()
  if (!png.length || png.length > MAX_CHAT_IMAGE_BYTES) throw new Error(CHAT_IMAGE_LIMIT)
  return png
}

/** Only this chat's images are shared with its guests. The transcript's existing cleanup also removes them. */
export function chatImageDirectory(folder: string): string {
  const images = join(folder, 'images')
  for (const path of [dirname(folder), folder, images]) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    if (!lstatSync(path).isDirectory()) throw new Error('The chat image folder is unavailable.')
  }
  return images
}

/** Called synchronously after the hub accepts the owner and round, before publishing the post. */
export function saveChatImage(folder: string, png: Buffer): string {
  const path = join(chatImageDirectory(folder), randomUUID() + '.png')
  const file = openSync(path, 'wx', 0o600)
  try {
    try { writeFileSync(file, png) } finally { closeSync(file) }
  } catch (error) {
    unlinkSync(path)
    throw error
  }
  return path
}
