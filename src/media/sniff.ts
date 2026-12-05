/**
 * Re-sniff downloaded bytes before the first render (SR-MC-2, SR-MC-3, SR-MC-9).
 *
 * The app decides what to render by the bytes, not by the manifest's `mime`: a mismatch is
 * unsupported. SVG, HTML and XML are never rendered (they show as a file card with no preview),
 * and images are checked from their header before any decoder sees them: at most 50 megapixels,
 * 16,384 px a side, 300 animation frames.
 *
 * Pure: no React, no native modules.
 */
import type { MediaKind } from './wire'

export const MAX_IMAGE_PIXELS = 50_000_000
export const MAX_IMAGE_SIDE = 16_384
export const MAX_ANIMATION_FRAMES = 300

function at(b: Uint8Array, i: number, ...sig: number[]): boolean {
  if (b.length < i + sig.length) return false
  return sig.every((v, k) => b[i + k] === v)
}

function ascii(b: Uint8Array, i: number, text: string): boolean {
  return at(b, i, ...[...text].map((c) => c.charCodeAt(0)))
}

const be16 = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1]
const be32 = (b: Uint8Array, i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0
const le16 = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8)
const le24 = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)
const le32 = (b: Uint8Array, i: number) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0

/** Markup that must never be rendered: SVG, HTML, XHTML, XML (SR-MC-2, AC-M18). */
export function looksLikeMarkup(b: Uint8Array): boolean {
  let i = 0
  if (at(b, 0, 0xef, 0xbb, 0xbf)) i = 3
  while (i < b.length && i < 512 && (b[i] === 0x20 || b[i] === 0x09 || b[i] === 0x0a || b[i] === 0x0d)) i++
  if (b[i] !== 0x3c) return false
  const head = new TextDecoder('utf-8', { fatal: false }).decode(b.subarray(i, Math.min(b.length, i + 512))).toLowerCase()
  return /^<(\?xml|!doctype|svg|html|head|body|script|iframe|!--)/.test(head) || head.includes('<svg')
}

/** The type the bytes say they are, from the SR-M-9 allowlist, or null. */
export function sniffMime(b: Uint8Array): string | null {
  if (looksLikeMarkup(b)) return null
  if (at(b, 0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  if (at(b, 0, 0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a')) return 'image/gif'
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return 'image/webp'
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE')) return 'audio/wav'
  if (ascii(b, 0, '%PDF-')) return 'application/pdf'
  if (ascii(b, 0, 'fLaC')) return 'audio/flac'
  if (ascii(b, 0, 'OggS')) return 'audio/ogg'
  if (ascii(b, 0, 'ID3') || (b.length > 1 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio/mpeg'
  if (at(b, 0, 0x1a, 0x45, 0xdf, 0xa3)) return 'video/webm'
  if (ascii(b, 4, 'ftyp')) {
    const brand = new TextDecoder().decode(b.subarray(8, 12))
    if (brand === 'qt  ') return 'video/quicktime'
    if (brand.startsWith('M4A') || brand.startsWith('M4B')) return 'audio/mp4'
    return 'video/mp4'
  }
  if (at(b, 0, 0x50, 0x4b, 0x03, 0x04)) return 'application/zip'
  return null
}

/** True when sniffed bytes fit the manifest kind and mime (SR-MC-2: a mismatch is unsupported). */
export function bytesMatch(kind: MediaKind, declaredMime: string, b: Uint8Array): boolean {
  const sniffed = sniffMime(b)
  const declared = declaredMime.split(';')[0].trim()
  switch (kind) {
    case 'image':
      return sniffed !== null && sniffed === declared
    case 'pdf':
      return sniffed === 'application/pdf'
    case 'audio':
      // MP4 audio and video share a container; the connector already decided by brand.
      return sniffed !== null && (sniffed === declared || (declared === 'audio/mp4' && sniffed === 'video/mp4'))
    case 'video':
      return sniffed !== null && (sniffed === declared || (declared === 'video/mp4' && sniffed === 'audio/mp4'))
    default:
      // Office files are zips; text has no magic. Neither is ever rendered live, only as a card.
      if (looksLikeMarkup(b)) return false
      if (declared.startsWith('application/vnd.openxmlformats')) return sniffed === 'application/zip'
      return sniffed === null && !b.subarray(0, 8192).includes(0)
  }
}

export interface ImageInfo {
  width: number
  height: number
  frames: number
}

/** Dimensions and frame count from the header (no decoder), or null when it can't be read. */
export function imageInfo(b: Uint8Array): ImageInfo | null {
  const mime = sniffMime(b)
  if (mime === 'image/png') return pngInfo(b)
  if (mime === 'image/jpeg') return jpegInfo(b)
  if (mime === 'image/gif') return gifInfo(b)
  if (mime === 'image/webp') return webpInfo(b)
  return null
}

function pngInfo(b: Uint8Array): ImageInfo | null {
  if (!ascii(b, 12, 'IHDR')) return null
  const width = be32(b, 16)
  const height = be32(b, 20)
  let frames = 1
  // acTL (APNG) carries the frame count.
  for (let i = 8; i + 12 <= b.length; ) {
    const len = be32(b, i)
    const type = String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7])
    if (type === 'acTL' && i + 12 <= b.length) {
      frames = be32(b, i + 8)
      break
    }
    if (type === 'IDAT' || type === 'IEND') break
    i += 12 + len
  }
  return { width, height, frames }
}

function jpegInfo(b: Uint8Array): ImageInfo | null {
  let i = 2
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null
    const marker = b[i + 1]
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      i += 2
      continue
    }
    const len = be16(b, i + 2)
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: be16(b, i + 5), width: be16(b, i + 7), frames: 1 }
    }
    i += 2 + len
  }
  return null
}

function gifInfo(b: Uint8Array): ImageInfo | null {
  if (b.length < 13) return null
  const width = le16(b, 6)
  const height = le16(b, 8)
  let i = 13
  if (b[10] & 0x80) i += 3 * (1 << ((b[10] & 0x07) + 1))
  let frames = 0
  const skipSubBlocks = (j: number) => {
    while (j < b.length && b[j] !== 0) j += b[j] + 1
    return j + 1
  }
  while (i < b.length) {
    const tag = b[i]
    if (tag === 0x3b) break
    if (tag === 0x21) {
      i = skipSubBlocks(i + 2)
    } else if (tag === 0x2c) {
      frames++
      if (frames > MAX_ANIMATION_FRAMES) break
      const packed = b[i + 9]
      i += 10
      if (packed & 0x80) i += 3 * (1 << ((packed & 0x07) + 1))
      i = skipSubBlocks(i + 1)
    } else {
      break
    }
  }
  return { width, height, frames: Math.max(frames, 1) }
}

function webpInfo(b: Uint8Array): ImageInfo | null {
  const chunk = String.fromCharCode(b[12], b[13], b[14], b[15])
  if (chunk === 'VP8 ' && b.length >= 30) return { width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff, frames: 1 }
  if (chunk === 'VP8L' && b.length >= 25) {
    const bits = le32(b, 21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, frames: 1 }
  }
  if (chunk === 'VP8X' && b.length >= 30) {
    const width = le24(b, 24) + 1
    const height = le24(b, 27) + 1
    let frames = 0
    for (let i = 12; i + 8 <= b.length; ) {
      const id = String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3])
      const len = le32(b, i + 4)
      if (id === 'ANMF') frames++
      i += 8 + len + (len & 1)
    }
    return { width, height, frames: Math.max(frames, 1) }
  }
  return null
}

/** SR-MC-3: null when the image may be decoded, else why not (shown as the card's reason). */
export function imageRefusal(info: ImageInfo | null): string | null {
  if (!info || !info.width || !info.height) return "Can't read this image"
  if (info.width > MAX_IMAGE_SIDE || info.height > MAX_IMAGE_SIDE || info.width * info.height > MAX_IMAGE_PIXELS) return 'Too large to show on the phone'
  if (info.frames > MAX_ANIMATION_FRAMES) return 'Too many animation frames to show on the phone'
  return null
}
