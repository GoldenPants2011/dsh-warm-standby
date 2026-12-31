import assert from 'node:assert/strict'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import test from 'node:test'
import { decodeZstdFrame, isSingleHeaderLine, scanZstdFrames } from '../src/zstd-frames.js'

const CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

function frame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM_OPTIONS)
}

test('locates concatenated checksummed Zstd frames and decodes each frame', () => {
  const texts = ['{"type":"session","version":4,"id":"alpha"}\n', '{"seq":1}\n', '{"seq":2}\n']
  const parts = texts.map(frame)
  const buffer = Buffer.concat(parts)
  const scan = scanZstdFrames(buffer)
  assert.equal(scan.frames.length, 3)
  assert.equal(scan.tornStart, undefined)
  assert.equal(scan.frames[0].start, 0)
  assert.equal(scan.frames[2].end, buffer.length)
  for (let i = 0; i < scan.frames.length; i += 1) {
    const range = scan.frames[i]
    assert.equal(range.start, i === 0 ? 0 : scan.frames[i - 1].end)
    assert.equal(range.checksum, true)
    assert.equal(range.missingChecksum, false)
    assert.equal(decodeZstdFrame(buffer.subarray(range.start, range.end)).toString('utf8'), texts[i])
  }
})

test('reports the start of a torn final frame and preserves earlier complete frames', () => {
  const first = frame('{"type":"session"}\n')
  const second = frame('{"seq":1}\n')
  const torn = Buffer.concat([first, second.subarray(0, second.length - 3)])
  const scan = scanZstdFrames(torn)
  assert.equal(scan.frames.length, 1)
  assert.equal(scan.frames[0].start, 0)
  assert.equal(scan.frames[0].end, first.length)
  assert.equal(scan.tornStart, first.length)
  assert.equal(scan.tornStart + 1 < torn.length, true)
})

test('rejects invalid frame structure and honors maxFrames', () => {
  const valid = frame('{"seq":1}\n')
  assert.throws(() => scanZstdFrames(Buffer.from('not-zstd')), /invalid frame magic/)

  const reservedHeader = Buffer.from(valid)
  reservedHeader[4] |= 0x08
  assert.throws(() => scanZstdFrames(reservedHeader), /reserved frame-header bit/)

  const buffer = Buffer.concat([frame('a\n'), frame('b\n')])
  const limited = scanZstdFrames(buffer, 1)
  assert.equal(limited.frames.length, 1)
  assert.equal(limited.tornStart, undefined)
})

test('requires the first frame plaintext to be exactly one header line', () => {
  assert.equal(isSingleHeaderLine(Buffer.from('{"type":"session"}\n')), true)
  assert.equal(isSingleHeaderLine(Buffer.from('{"type":"session"}\n{"seq":1}\n')), false)
  assert.equal(isSingleHeaderLine(Buffer.from('{"type":"session"}')), false)
  assert.equal(isSingleHeaderLine(Buffer.alloc(0)), false)
})
