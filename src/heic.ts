// HEIC / HEIF (iPhone photos) → a format every engine in the app can decode.
//
// Safari and the iPad WebView decode HEIC natively; Chrome and the Electron
// build do not, and an <img> simply errors. Rather than teach every loader
// about it, an upload is normalised ONCE on the way in: a HEIC file comes out
// as a JPEG File, everything else is returned untouched.
//
// The decoder (libheif compiled to WebAssembly, ~3 MB) is a lazy chunk, so it
// is only fetched the first time somebody actually opens a HEIC in a browser
// that needs it.

const HEIC_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1', 'heif']

/** True when the file is HEIC/HEIF by name, MIME type or its ftyp box. */
export async function looksHeic(file: File): Promise<boolean> {
  if (/\.hei[cf]$/i.test(file.name) || /hei[cf]/i.test(file.type)) return true
  // No extension / wrong type (AirDrop, some share sheets): read the brand.
  // An ISO-BMFF file starts [size:4]["ftyp"][major brand:4].
  if (file.type && file.type !== 'application/octet-stream') return false
  try {
    const head = new Uint8Array(await file.slice(0, 12).arrayBuffer())
    if (head.length < 12) return false
    const str = (a: number, b: number) => String.fromCharCode(...head.slice(a, b))
    return str(4, 8) === 'ftyp' && HEIC_BRANDS.includes(str(8, 12))
  } catch {
    return false
  }
}

const renamed = (name: string, ext: string) => (name.replace(/\.[^./\\]+$/, '') || 'photo') + ext

function canvasToBlob(c: HTMLCanvasElement, type: string, q?: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    c.toBlob((b) => (b ? resolve(b) : reject(new Error('could not encode the image'))), type, q))
}

/**
 * Returns `file` itself unless it is HEIC/HEIF, in which case it returns a
 * JPEG copy. Throws with a readable message when the photo cannot be decoded.
 */
export async function normaliseImageFile(file: File): Promise<File> {
  if (!(await looksHeic(file))) return file
  // Native first: free and fast where the platform has the codec.
  try {
    const bmp = await createImageBitmap(file)
    const c = document.createElement('canvas')
    c.width = bmp.width
    c.height = bmp.height
    c.getContext('2d')!.drawImage(bmp, 0, 0)
    bmp.close()
    const blob = await canvasToBlob(c, 'image/jpeg', 0.92)
    return new File([blob], renamed(file.name, '.jpg'), { type: 'image/jpeg' })
  } catch {
    // no native HEIC codec here — fall through to the bundled decoder
  }
  // The packaged Mac app deliberately ships WITHOUT the decoder (it is
  // LGPL-3.0; package.json's build.files leaves the chunk out), so say so
  // plainly instead of failing on a missing file.
  if (typeof location !== 'undefined' && location.protocol === 'file:') {
    throw new Error(`${file.name} is an iPhone HEIC photo, which the Mac app cannot open — export it as JPG or PNG (in Photos: File › Export) and try again.`)
  }
  try {
    const { heicTo } = await import('heic-to')
    const blob = await heicTo({ blob: file, type: 'image/jpeg', quality: 0.92 })
    return new File([blob], renamed(file.name, '.jpg'), { type: 'image/jpeg' })
  } catch (e) {
    throw new Error(`${file.name} is an iPhone HEIC photo that could not be converted${e instanceof Error && e.message ? ` (${e.message})` : ''} — export it as JPG or PNG and try again.`)
  }
}
