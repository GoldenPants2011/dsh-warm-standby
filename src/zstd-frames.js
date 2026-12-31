import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xFD2FB528

/**
 * Locate complete Zstandard frames in a concatenated frame stream without
 * decompressing their payloads. This follows the structural rule used by
 * DSH's JSONL session persistence so a warm-standby copy can stop at a frame
 * boundary when an active writer has only part of the next frame on disk.
 *
 * @param {Buffer} buffer complete bytes currently present in the artifact
 * @param {number} maxFrames optional complete-frame limit
 * @returns {{frames: Array<{start:number,end:number,checksum:boolean,missingChecksum:boolean}>, tornStart?: number}}
 */
export function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('scanZstdFrames expects a Buffer')
  const frames = []
  let offset = 0

  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard stream: invalid frame magic at byte ${offset}`)
    }
    offset += 4

    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`corrupt Zstandard stream: reserved frame-header bit at byte ${offset - 1}`)
    }

    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) {
        throw new Error(`corrupt Zstandard stream: reserved block type at byte ${offset - 3}`)
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({
      start,
      end: offset,
      checksum,
      missingChecksum: !checksum,
    })
    if (frames.length === maxFrames) return { frames }
  }

  return { frames }
}

/** Decode exactly one structurally complete frame and verify its checksum when present. */
export function decodeZstdFrame(frameBytes) {
  return zstdDecompressSync(frameBytes)
}

/** DSH requires the first frame to contain exactly one header line and no event data. */
export function isSingleHeaderLine(plaintext) {
  return Buffer.isBuffer(plaintext)
    && plaintext.length > 0
    && plaintext.indexOf(0x0a) === plaintext.length - 1
}
