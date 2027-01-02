const utf8 = new TextDecoder('utf-8', { fatal: true })
const invalid = 'Unsupported Antigravity step payload'

interface ProtoField {
  field: number
  wire: 0 | 1 | 2 | 5
  varint?: bigint
  bytes?: Uint8Array
}

export interface DecodedAntigravityUserStep {
  text: string | null
  hasNonTextItem: boolean
}

export interface DecodedAntigravityPlannerStep {
  text: string | null
  hasToolCalls: boolean
}

function readVarint(buf: Uint8Array, offset: number): { value: bigint; next: number } {
  let value = 0n
  let shift = 0n
  let i = offset
  for (let count = 0; count < 10; count++) {
    if (i >= buf.length) throw new Error(invalid)
    const byte = buf[i++]!
    if (count === 9 && byte > 0x01) throw new Error(invalid)
    value |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value, next: i }
    shift += 7n
  }
  throw new Error(invalid)
}

function readFields(buf: Uint8Array): ProtoField[] {
  const fields: ProtoField[] = []
  let i = 0
  while (i < buf.length) {
    const tag = readVarint(buf, i)
    i = tag.next
    if (tag.value > 0xffffffffn) throw new Error(invalid)
    const tagNum = Number(tag.value)
    const field = tagNum >>> 3
    const wire = tagNum & 7
    if (field === 0) throw new Error(invalid)
    if (wire === 0) {
      const value = readVarint(buf, i)
      i = value.next
      fields.push({ field, wire: 0, varint: value.value })
    } else if (wire === 1) {
      if (i + 8 > buf.length) throw new Error(invalid)
      i += 8
      fields.push({ field, wire: 1 })
    } else if (wire === 2) {
      const len = readVarint(buf, i)
      i = len.next
      if (len.value > BigInt(buf.length - i)) throw new Error(invalid)
      const end = i + Number(len.value)
      fields.push({ field, wire: 2, bytes: buf.subarray(i, end) })
      i = end
    } else if (wire === 5) {
      if (i + 4 > buf.length) throw new Error(invalid)
      i += 4
      fields.push({ field, wire: 5 })
    } else {
      throw new Error(invalid)
    }
  }
  return fields
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes)
  } catch {
    throw new Error(invalid)
  }
}

function unwrapStep(payload: Uint8Array, stepType: 14 | 15, status: number, bodyField: 19 | 20): Uint8Array | null {
  let seenType = false
  let seenStatus = false
  let body: Uint8Array | undefined
  for (const entry of readFields(payload)) {
    if (entry.field === 1) {
      if (entry.wire !== 0 || seenType || entry.varint !== BigInt(stepType)) throw new Error(invalid)
      seenType = true
    } else if (entry.field === 4) {
      if (entry.wire !== 0 || seenStatus) throw new Error(invalid)
      if (status === 3 && entry.varint !== BigInt(status)) throw new Error(invalid)
      seenStatus = true
    } else if (entry.field === bodyField) {
      if (entry.wire !== 2 || body !== undefined) throw new Error(invalid)
      body = entry.bytes!
    }
  }
  if (body === undefined) {
    if (status === 3) throw new Error(invalid)
    return null
  }
  return body
}

const NON_TEXT_USER_FIELDS = new Set([5, 7, 9, 10, 11])

/** Decode Antigravity's native protobuf payload for a USER_INPUT (step_type 14) row. */
export function decodeAntigravityUserStep(payload: Uint8Array, status: number): DecodedAntigravityUserStep | null {
  const body = unwrapStep(payload, 14, status, 19)
  if (!body) return null
  let userResponseBytes: Uint8Array | undefined
  let hasNonTextItem = false
  const items: Uint8Array[] = []
  for (const entry of readFields(body)) {
    if (entry.field === 2) {
      if (entry.wire !== 2 || userResponseBytes !== undefined) throw new Error(invalid)
      userResponseBytes = entry.bytes!
    } else if (entry.field === 3) {
      if (entry.wire !== 2) throw new Error(invalid)
      items.push(entry.bytes!)
    } else if (NON_TEXT_USER_FIELDS.has(entry.field)) {
      if (entry.wire !== 2) throw new Error(invalid)
      hasNonTextItem = true
    }
  }
  if (userResponseBytes !== undefined) {
    const userResponse = decodeUtf8(userResponseBytes)
    if (userResponse.trim().length > 0) return { text: userResponse, hasNonTextItem }
  }
  const parts: string[] = []
  for (const item of items) {
    let textBytes: Uint8Array | undefined
    for (const sub of readFields(item)) {
      if (sub.field === 1) {
        if (sub.wire !== 2 || textBytes !== undefined) throw new Error(invalid)
        textBytes = sub.bytes!
      }
    }
    if (textBytes !== undefined) parts.push(decodeUtf8(textBytes))
    else hasNonTextItem = true
  }
  const joined = parts.join('')
  return { text: joined.trim().length > 0 ? joined : null, hasNonTextItem }
}

/** Decode Antigravity's native protobuf payload for a PLANNER_RESPONSE (step_type 15) row. */
export function decodeAntigravityPlannerStep(payload: Uint8Array, status: number): DecodedAntigravityPlannerStep | null {
  const body = unwrapStep(payload, 15, status, 20)
  if (!body) return null
  let responseBytes: Uint8Array | undefined
  let modifiedResponseBytes: Uint8Array | undefined
  let hasToolCalls = false
  for (const entry of readFields(body)) {
    if (entry.field === 1) {
      if (entry.wire !== 2 || responseBytes !== undefined) throw new Error(invalid)
      responseBytes = entry.bytes!
    } else if (entry.field === 8) {
      if (entry.wire !== 2 || modifiedResponseBytes !== undefined) throw new Error(invalid)
      modifiedResponseBytes = entry.bytes!
    } else if (entry.field === 7) {
      if (entry.wire !== 2) throw new Error(invalid)
      hasToolCalls = true
    }
  }
  const response = responseBytes !== undefined ? decodeUtf8(responseBytes) : ''
  const modified = modifiedResponseBytes !== undefined ? decodeUtf8(modifiedResponseBytes) : ''
  const chosen = modified.length > 0 ? modified : response
  return { text: chosen.length > 0 ? chosen : null, hasToolCalls }
}
