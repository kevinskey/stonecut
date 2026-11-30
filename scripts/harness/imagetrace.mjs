// Image-trace repro: run analyzeImage + imageToRaster + imageToCutContours on
// raw RGBA dumps (PIL `img.tobytes()` + a {w,h} json next to them) under Node.
//
//   npx tsx scripts/harness/imagetrace.mjs <art.rgba> [widthMm]
//
// Reports the analyzer's decision (threshold / invert / alphaKey / linework),
// the binary mask's design share, and the traced contour count — the numbers
// behind "the auto trace scattered stones": a linework misfire shows up here
// as a collapsed design share and a pile of sliver contours.
import { readFile } from 'node:fs/promises'

// ---- DOM stubs: canvas with source-over compositing + bilinear drawImage ---
const files = new Map() // url token -> fake File

class StubImage {
  set src(url) {
    const f = files.get(url)
    this.width = f._w
    this.height = f._h
    this._data = f._raw
    queueMicrotask(() => this.onload?.())
  }
}

function parseColor(c) {
  if (c === '#fff' || c === '#ffffff') return [255, 255, 255, 255]
  const m = /^#([0-9a-f]{6})$/i.exec(c)
  if (m) {
    const v = parseInt(m[1], 16)
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255, 255]
  }
  return [0, 0, 0, 255]
}

class StubCtx {
  constructor(canvas) {
    this.canvas = canvas
    this.fillStyle = '#000'
  }
  _buf() {
    const c = this.canvas
    const n = c.width * c.height * 4
    if (!c._px || c._px.length !== n) c._px = new Float64Array(n) // premult-free RGBA
    return c._px
  }
  clearRect() {
    this._buf().fill(0)
  }
  fillRect(x, y, w, h) {
    const px = this._buf()
    const col = parseColor(this.fillStyle)
    const cw = this.canvas.width
    for (let yy = y; yy < y + h; yy++)
      for (let xx = x; xx < x + w; xx++) {
        const i = (yy * cw + xx) * 4
        px[i] = col[0]; px[i + 1] = col[1]; px[i + 2] = col[2]; px[i + 3] = col[3]
      }
  }
  drawImage(img, dx, dy, dw, dh) {
    const px = this._buf()
    const cw = this.canvas.width
    const sw = img.width, sh = img.height
    const src = img._data
    for (let y = 0; y < dh; y++)
      for (let x = 0; x < dw; x++) {
        // bilinear sample of the source at the destination pixel's centre
        const sx = ((x + 0.5) / dw) * sw - 0.5
        const sy = ((y + 0.5) / dh) * sh - 0.5
        const x0 = Math.max(0, Math.min(sw - 1, Math.floor(sx)))
        const y0 = Math.max(0, Math.min(sh - 1, Math.floor(sy)))
        const x1 = Math.min(sw - 1, x0 + 1)
        const y1 = Math.min(sh - 1, y0 + 1)
        const fx = Math.max(0, Math.min(1, sx - x0))
        const fy = Math.max(0, Math.min(1, sy - y0))
        // browsers interpolate PREMULTIPLIED alpha — straight-alpha sampling
        // invents a dark fringe along transparent edges
        const smpP = (ch) => {
          const at = (yy, xx) => {
            const j = (yy * sw + xx) * 4
            return src[j + ch] * (src[j + 3] / 255)
          }
          const a = at(y0, x0) * (1 - fx) + at(y0, x1) * fx
          const b = at(y1, x0) * (1 - fx) + at(y1, x1) * fx
          return a * (1 - fy) + b * fy
        }
        const smpA = () => {
          const a = src[(y0 * sw + x0) * 4 + 3] * (1 - fx) + src[(y0 * sw + x1) * 4 + 3] * fx
          const b = src[(y1 * sw + x0) * 4 + 3] * (1 - fx) + src[(y1 * sw + x1) * 4 + 3] * fx
          return a * (1 - fy) + b * fy
        }
        const sa = smpA() / 255
        const smp = (ch) => (sa > 0 ? smpP(ch) / sa : 0)
        const i = ((dy + y) * cw + (dx + x)) * 4
        const da = px[i + 3] / 255
        const oa = sa + da * (1 - sa)
        if (oa > 0)
          for (let ch = 0; ch < 3; ch++)
            px[i + ch] = (smp(ch) * sa + px[i + ch] * da * (1 - sa)) / oa
        px[i + 3] = oa * 255
      }
  }
  getImageData(x, y, w, h) {
    const px = this._buf()
    const data = new Uint8ClampedArray(w * h * 4)
    for (let i = 0; i < w * h * 4; i++) data[i] = Math.round(px[i])
    return { data, width: w, height: h }
  }
}

globalThis.document = {
  createElement(tag) {
    if (tag !== 'canvas') throw new Error('stub: only canvas')
    const c = { width: 0, height: 0, getContext: () => new StubCtx(c) }
    return c
  },
}
globalThis.Image = StubImage
globalThis.URL.createObjectURL = (f) => {
  const u = `stub:${files.size}`
  files.set(u, f)
  return u
}
globalThis.URL.revokeObjectURL = () => {}

// ---- load the dump, run the pipeline --------------------------------------
const [rgbaPath, widthMmArg = '190'] = process.argv.slice(2)
const meta = JSON.parse(await readFile(rgbaPath.replace(/\.rgba$/, '.json'), 'utf8'))
const raw = new Uint8ClampedArray(await readFile(rgbaPath))
const file = { name: rgbaPath.split('/').pop(), type: 'image/png', _raw: raw, _w: meta.w, _h: meta.h }
const widthMm = +widthMmArg

const { analyzeImage, imageToRaster, imageToCutContours } = await import('../../src/image.ts')

const a = await analyzeImage(file, widthMm, 4.2)
console.log('analyze:', {
  threshold: a.threshold, invert: a.invert, alphaKey: a.alphaKey,
  linework: a.linework, note: a.note,
})

const r = await imageToRaster(file, widthMm, a.threshold, a.invert, a.alphaKey, a.linework, 6, 1)
let on = 0
for (const v of r.grid.bin) on += v
const areas = r.contours.map((c) => {
  let s = 0
  for (let i = 0; i < c.length; i++) {
    const p = c[i], q = c[(i + 1) % c.length]
    s += p.x * q.y - q.x * p.y
  }
  return Math.abs(s / 2)
}).sort((x, y) => y - x)
console.log('raster:', {
  designShare: +(on / (r.grid.w * r.grid.h)).toFixed(4),
  contours: r.contours.length,
  largestMm2: +(areas[0] ?? 0).toFixed(1),
  slivers: areas.filter((x) => x < 4).length, // sub-4mm² ghost rings
})

try {
  const cut = await imageToCutContours(file, widthMm, a.threshold, a.invert, a.alphaKey, a.linework)
  console.log('cutlines:', { contours: cut.length })
} catch (e) {
  console.log('cutlines: ERROR', e.message)
}
