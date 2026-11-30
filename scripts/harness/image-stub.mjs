// DOM stubs (canvas with source-over compositing + PREMULTIPLIED bilinear
// drawImage, Image, URL.createObjectURL) so src/image.ts runs under Node on
// raw RGBA dumps (PIL `img.tobytes()` + a {w,h} json next to them).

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


// register a raw RGBA dump as a fake File the stubbed Image can decode
import { readFile } from 'node:fs/promises'
export async function loadRgbaFile(rgbaPath) {
  const meta = JSON.parse(await readFile(rgbaPath.replace(/\.rgba$/, '.json'), 'utf8'))
  const raw = new Uint8ClampedArray(await readFile(rgbaPath))
  return { name: rgbaPath.split('/').pop(), type: 'image/png', _raw: raw, _w: meta.w, _h: meta.h }
}
