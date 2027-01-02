import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeAntigravityPlannerStep, decodeAntigravityUserStep } from './antigravity-step-payload.js'

function varint(value: number | bigint): Buffer {
  let n = BigInt(value)
  const bytes: number[] = []
  do {
    let byte = Number(n & 0x7fn)
    n >>= 7n
    if (n > 0n) byte |= 0x80
    bytes.push(byte)
  } while (n > 0n)
  return Buffer.from(bytes)
}

function fieldVarint(field: number, value: number | bigint): Buffer {
  return Buffer.concat([varint((BigInt(field) << 3n) | 0n), varint(value)])
}

function fieldBytes(field: number, data: Buffer | string): Buffer {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  return Buffer.concat([varint((BigInt(field) << 3n) | 2n), varint(bytes.length), bytes])
}

function fieldFixed32(field: number): Buffer {
  return Buffer.concat([varint((BigInt(field) << 3n) | 5n), Buffer.alloc(4)])
}

function fieldFixed64(field: number): Buffer {
  return Buffer.concat([varint((BigInt(field) << 3n) | 1n), Buffer.alloc(8)])
}

function userPayload(body: Buffer, status = 3, stepType: number | bigint = 14): Buffer {
  return Buffer.concat([fieldVarint(1, stepType), fieldVarint(4, status), fieldBytes(19, body)])
}

function plannerPayload(body: Buffer, status = 3, stepType: number | bigint = 15): Buffer {
  return Buffer.concat([fieldVarint(1, stepType), fieldVarint(4, status), fieldBytes(20, body)])
}

test('decodes Antigravity user step payloads preferring f19.2 and falling back to f19.3 text items', () => {
  // Prefers f19.2 over expanded skill content in f19.3.
  const slashBody = Buffer.concat([
    fieldBytes(2, '/deliver-pr fix it'),
    fieldBytes(3, fieldBytes(1, '<SKILL>expanded skill prompt</SKILL>')),
    fieldBytes(3, fieldBytes(1, ' fix it')),
  ])
  assert.deepEqual(decodeAntigravityUserStep(userPayload(slashBody), 3), {
    text: '/deliver-pr fix it',
    hasNonTextItem: false,
  })

  // Falls back to concatenating f19.3.1 with '' when f19.2 is absent, ignoring non-text items beside text.
  const itemsBody = Buffer.concat([
    fieldBytes(3, fieldBytes(1, 'Hello ')),
    fieldBytes(3, fieldBytes(2, 'image-attachment-meta')),
    fieldBytes(3, fieldBytes(1, 'world')),
  ])
  assert.deepEqual(decodeAntigravityUserStep(userPayload(itemsBody), 3), {
    text: 'Hello world',
    hasNonTextItem: true,
  })

  // Detects non-text-only prompts (context item f19.3.2, media f19.9, images f19.5, and f19.9 beside empty f19.2/f19.3.1).
  const nonTextOnly = fieldBytes(3, fieldBytes(2, 'context-only'))
  assert.deepEqual(decodeAntigravityUserStep(userPayload(nonTextOnly), 3), {
    text: null,
    hasNonTextItem: true,
  })
  assert.deepEqual(decodeAntigravityUserStep(userPayload(fieldBytes(9, 'media-blob')), 3), {
    text: null,
    hasNonTextItem: true,
  })
  assert.deepEqual(decodeAntigravityUserStep(userPayload(fieldBytes(5, 'image-blob')), 3), {
    text: null,
    hasNonTextItem: true,
  })
  assert.deepEqual(decodeAntigravityUserStep(userPayload(Buffer.concat([
    fieldBytes(2, ''),
    fieldBytes(3, fieldBytes(1, '')),
    fieldBytes(9, 'media-blob'),
  ])), 3), {
    text: null,
    hasNonTextItem: true,
  })
  // Text prompt with f19.9 media beside it still decodes its text cleanly.
  assert.deepEqual(decodeAntigravityUserStep(userPayload(Buffer.concat([
    fieldBytes(2, 'Describe this screenshot'),
    fieldBytes(9, 'media-blob'),
  ])), 3), {
    text: 'Describe this screenshot',
    hasNonTextItem: true,
  })

  // Truly empty completed prompt returns null with hasNonTextItem: false.
  assert.deepEqual(decodeAntigravityUserStep(userPayload(Buffer.alloc(0)), 3), {
    text: null,
    hasNonTextItem: false,
  })
})

test('decodes Antigravity planner payloads preferring f20.8, detecting f20.7 tool calls, and ignoring thinking', () => {
  const modified = plannerPayload(Buffer.concat([
    fieldBytes(1, 'Raw draft'),
    fieldBytes(3, 'Internal reasoning'),
    fieldBytes(8, 'Displayed reply'),
  ]))
  assert.deepEqual(decodeAntigravityPlannerStep(modified, 3), {
    text: 'Displayed reply',
    hasToolCalls: false,
  })

  const responseOnly = plannerPayload(fieldBytes(1, 'Fallback reply'))
  assert.deepEqual(decodeAntigravityPlannerStep(responseOnly, 3), {
    text: 'Fallback reply',
    hasToolCalls: false,
  })

  // Repeated f20.7 tool calls and unknown repeated fields are valid.
  const withTools = plannerPayload(Buffer.concat([
    fieldBytes(1, 'Checking files…'),
    fieldBytes(7, 'call-1'),
    fieldBytes(7, 'call-2'),
    fieldVarint(99, 1),
    fieldVarint(99, 2),
    fieldFixed32(100),
    fieldFixed64(101),
  ]))
  assert.deepEqual(decodeAntigravityPlannerStep(withTools, 3), {
    text: 'Checking files…',
    hasToolCalls: true,
  })

  // Tool-call-only or thinking-only planner steps have no visible text.
  const toolOnly = plannerPayload(Buffer.concat([fieldBytes(3, 'Thinking'), fieldBytes(7, 'call-1')]))
  assert.deepEqual(decodeAntigravityPlannerStep(toolOnly, 3), {
    text: null,
    hasToolCalls: true,
  })
})

test('handles 64-bit varints safely and rejects mismatches, wrong wire types, duplicates, and malformed wire bytes', () => {
  // Valid 64-bit unknown varint (10 bytes, top byte 0x01) is skipped safely.
  const maxU64 = (1n << 64n) - 1n
  const withU64 = Buffer.concat([
    fieldVarint(1, 14),
    fieldVarint(4, 3),
    fieldVarint(50, maxU64),
    fieldBytes(19, fieldBytes(2, 'hi')),
  ])
  assert.deepEqual(decodeAntigravityUserStep(withU64, 3), { text: 'hi', hasNonTextItem: false })

  // 2^32 + 14 must NOT match step_type 14 via 32-bit wrap-around.
  const wrappedType = Buffer.concat([fieldVarint(1, (1n << 32n) + 14n), fieldVarint(4, 3), fieldBytes(19, fieldBytes(2, 'hi'))])
  assert.throws(() => decodeAntigravityUserStep(wrappedType, 3))

  // Status mismatch on status=3 rejects; missing f19/f20 rejects on status=3 but returns null on status!==3.
  assert.throws(() => decodeAntigravityUserStep(userPayload(fieldBytes(2, 'hi'), 4), 3))
  assert.throws(() => decodeAntigravityUserStep(Buffer.concat([fieldVarint(1, 14), fieldVarint(4, 3)]), 3))
  assert.equal(decodeAntigravityUserStep(Buffer.concat([fieldVarint(1, 14), fieldVarint(4, 2)]), 2), null)
  assert.equal(decodeAntigravityPlannerStep(Buffer.concat([fieldVarint(1, 15), fieldVarint(4, 2)]), 2), null)

  // Wrong wire type on known fields (f19 as varint, f1 as bytes, f20.7 as varint).
  assert.throws(() => decodeAntigravityUserStep(Buffer.concat([fieldVarint(1, 14), fieldVarint(19, 1)]), 3))
  assert.throws(() => decodeAntigravityUserStep(Buffer.concat([fieldBytes(1, '14'), fieldBytes(19, fieldBytes(2, 'hi'))]), 3))
  assert.throws(() => decodeAntigravityPlannerStep(plannerPayload(fieldVarint(7, 1)), 3))

  // Duplicate known singular fields reject.
  assert.throws(() => decodeAntigravityUserStep(userPayload(Buffer.concat([fieldBytes(2, 'a'), fieldBytes(2, 'b')])), 3))
  assert.throws(() => decodeAntigravityPlannerStep(plannerPayload(Buffer.concat([fieldBytes(8, 'a'), fieldBytes(8, 'b')])), 3))

  // Invalid wire types (group wire 3/4, invalid wire 6/7), field 0, truncated varint, overlong 10th byte, out-of-bounds length.
  assert.throws(() => decodeAntigravityUserStep(Buffer.from([0x00]), 3)) // field 0
  assert.throws(() => decodeAntigravityUserStep(Buffer.from([(1 << 3) | 3]), 3)) // wire 3
  assert.throws(() => decodeAntigravityUserStep(Buffer.from([(1 << 3) | 6]), 3)) // wire 6
  assert.throws(() => decodeAntigravityUserStep(Buffer.from([0x08, 0x80]), 3)) // truncated varint
  assert.throws(() => decodeAntigravityUserStep(Buffer.from([0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]), 3)) // >64-bit varint
  assert.throws(() => decodeAntigravityUserStep(Buffer.from([(19 << 3) | 2, 0x10, 0x00]), 3)) // length OOB

  // Invalid UTF-8 in f19.2 and f20.1 rejects.
  assert.throws(() => decodeAntigravityUserStep(userPayload(fieldBytes(2, Buffer.from([0xff, 0xfe]))), 3))
  assert.throws(() => decodeAntigravityPlannerStep(plannerPayload(fieldBytes(1, Buffer.from([0xc3, 0x28]))), 3))
})
