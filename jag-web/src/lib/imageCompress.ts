// Shrinks a phone photo before it leaves the device.
//
// An S24 Ultra photo is 3–12 MB. A receipt only needs ~1600px on the long edge
// to stay perfectly legible (for Gemini and for a human), which as a JPEG at
// q≈0.72 is typically 150–300 KB — 20–50× smaller. That's what gets uploaded
// for reading and, if the expense is saved, stored in MinIO.
//
// Falls back to the original file if the browser can't decode it (e.g. some
// HEIC photos); the caller decides whether that original is acceptable.

export interface CompressedImage {
  blob: Blob
  originalBytes: number
  width: number
  height: number
  compressed: boolean
}

export async function compressImage(file: File, maxDim = 1600, quality = 0.72): Promise<CompressedImage> {
  let bitmap: ImageBitmap
  try {
    // imageOrientation: 'from-image' applies EXIF rotation, so portrait receipts stay upright.
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
  } catch {
    return { blob: file, originalBytes: file.size, width: 0, height: 0, compressed: false }
  }

  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height))
  const width = Math.round(bitmap.width * scale)
  const height = Math.round(bitmap.height * scale)

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    bitmap.close()
    return { blob: file, originalBytes: file.size, width: bitmap.width, height: bitmap.height, compressed: false }
  }
  ctx.fillStyle = '#ffffff' // transparent PNG screenshots → white, not black
  ctx.fillRect(0, 0, width, height)
  ctx.drawImage(bitmap, 0, 0, width, height)
  bitmap.close()

  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
  if (!blob || blob.size >= file.size) {
    // Already small (e.g. a screenshot) — keep the original.
    return { blob: file, originalBytes: file.size, width, height, compressed: false }
  }
  return { blob, originalBytes: file.size, width, height, compressed: true }
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}
