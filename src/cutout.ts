// AUTO: find the subject of a photo, on this machine.
//
// "Trace to stones" thresholds an image, which is right for logos and flat
// art and hopeless for a photograph: a dog on a lawn thresholds into
// thousands of speckles. This module answers the one question the trace
// cannot — WHICH pixels are the subject — with a small salient-object network
// (U²-Net-p, Apache-2.0, 4.6 MB, shipped in /models) run by onnxruntime-web.
//
// Nothing is uploaded. The model and the runtime are bundled, so Auto works
// offline in the Mac and iPad builds, and costs nothing per image. Both are
// lazy: the runtime chunk and the model are only fetched the first time Auto
// meets a photo.
//
// The network works at 320 × 320. That is coarse for a product cut-out and
// plenty for a rhinestone template, where the smallest stone is 2 mm across
// and the outline is re-smoothed by the tracer anyway.

import type * as Ort from 'onnxruntime-web/wasm'

const NET = 320
const MEAN = [0.485, 0.456, 0.406]
const STD = [0.229, 0.224, 0.225]
// Long side of the cut-out handed back to the tracer. The tracer samples at
// 6 px/mm at most, so more than this is only a bigger PNG.
const OUT_MAX = 1400

export interface Cutout {
  /** The image to trace: a PNG with a transparent background, or the original. */
  file: File
  /**
   * 'cutout' = background removed here · 'asis' = art the plain trace already
   * handles, trace it as uploaded · 'none' = a photograph with no subject to
   * cut out: do NOT trace it (a raw photo thresholds into speckle).
   */
  kind: 'cutout' | 'asis' | 'none'
  /** Why — shown to the operator. */
  why: string
  /** Fraction of the frame the subject covers (cutout only). */
  coverage?: number
}

function loadBitmap(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => { URL.revokeObjectURL(url); resolve(img) }
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(`couldn't decode ${file.name}`)) }
    img.src = url
  })
}

function draw(img: CanvasImageSource, w: number, h: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(img, 0, 0, w, h)
  return { canvas, ctx }
}

/**
 * Is this already something the plain trace handles — art with a transparent
 * background, or flat-colour artwork (a logo, clip art, a scan of line art)?
 * Flat art concentrates in a handful of colours; a photograph spreads across
 * hundreds. Measured on a 4-bit-per-channel histogram of a small sample.
 */
export function classify(img: CanvasImageSource, iw: number, ih: number): { transparent: boolean; flat: boolean; topShare: number } {
  const w = Math.min(160, iw)
  const h = Math.max(1, Math.round((ih / iw) * w))
  const { ctx } = draw(img, w, h)
  const d = ctx.getImageData(0, 0, w, h).data
  const n = w * h
  let clear = 0
  const bins = new Map<number, number>()
  for (let i = 0; i < n; i++) {
    if (d[i * 4 + 3] < 64) { clear++; continue }
    const k = ((d[i * 4] >> 4) << 8) | ((d[i * 4 + 1] >> 4) << 4) | (d[i * 4 + 2] >> 4)
    bins.set(k, (bins.get(k) ?? 0) + 1)
  }
  const opaque = n - clear
  const top = [...bins.values()].sort((a, b) => b - a).slice(0, 6).reduce((a, b) => a + b, 0)
  const topShare = opaque ? top / opaque : 1
  return { transparent: clear / n > 0.05, flat: topShare >= 0.8, topShare }
}

let sessionP: Promise<{ ort: typeof Ort; session: Ort.InferenceSession }> | null = null

/**
 * A bundled file as bytes. fetch() first; where it is refused (pages loaded
 * from file://, as in the Mac App Store build) fall back to XMLHttpRequest,
 * which the desktop shell does allow for the app's own files.
 */
async function loadBytes(url: string, what: string): Promise<ArrayBuffer> {
  try {
    const res = await fetch(url)
    if (res.ok) return await res.arrayBuffer()
    if (!url.startsWith('file:')) throw new Error(`the subject-finder ${what} did not load (${res.status})`)
  } catch (e) {
    if (!url.startsWith('file:')) throw e
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const fail = () => reject(new Error(`the subject-finder ${what} did not load`))
    const x = new XMLHttpRequest()
    x.open('GET', url)
    x.responseType = 'arraybuffer'
    // file:// answers with status 0 on success
    x.onload = () => { const b = x.response as ArrayBuffer | null; if (b && b.byteLength > 0 && (x.status === 0 || x.status === 200)) resolve(b); else fail() }
    x.onerror = fail
    x.send()
  })
}

function getSession() {
  if (!sessionP) {
    sessionP = (async () => {
      const [ort, { default: wasmUrl }] = await Promise.all([
        import('onnxruntime-web/wasm'),
        import('onnxruntime-web/ort-wasm-simd-threaded.wasm?url'),
      ])
      // Threads need cross-origin isolation headers the site does not send,
      // and a 320 px network is a second or two on one thread anyway.
      ort.env.wasm.numThreads = 1
      // Both files ship with the app (never a CDN) and are handed to the
      // runtime as bytes rather than left for it to fetch: the Mac App Store
      // build runs from file://, where fetch() is refused outright.
      const [wasm, model] = await Promise.all([
        loadBytes(new URL(wasmUrl, document.baseURI).href, 'runtime'),
        loadBytes(new URL('./models/u2netp.onnx', document.baseURI).href, 'model'),
      ])
      ort.env.wasm.wasmBinary = wasm
      const session = await ort.InferenceSession.create(new Uint8Array(model), { executionProviders: ['wasm'] })
      return { ort, session }
    })()
    // a failed load (offline first run, blocked wasm) must not poison retries
    sessionP.catch(() => { sessionP = null })
  }
  return sessionP
}

/** Saliency map of the image, NET × NET, values 0..1 (stretched, not letterboxed — as the network was trained). */
async function saliency(img: CanvasImageSource): Promise<Float32Array> {
  const { ort, session } = await getSession()
  const { ctx } = draw(img, NET, NET)
  const px = ctx.getImageData(0, 0, NET, NET).data
  const n = NET * NET
  let max = 1
  for (let i = 0; i < n * 4; i += 4) max = Math.max(max, px[i], px[i + 1], px[i + 2])
  const input = new Float32Array(3 * n)
  for (let i = 0; i < n; i++) {
    // transparent pixels composite onto white, like the rest of the app
    const a = px[i * 4 + 3] / 255
    for (let c = 0; c < 3; c++) {
      const v = (px[i * 4 + c] * a + 255 * (1 - a)) / max
      input[c * n + i] = (v - MEAN[c]) / STD[c]
    }
  }
  const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, NET, NET]) })
  const t = out[session.outputNames[0]]
  const raw = t.data as ArrayLike<number>
  if (raw.length < n) throw new Error('the subject-finder returned an unexpected result')
  const map = new Float32Array(n)
  // Exports of this network differ: some return the raw 0..1 float map, some
  // bake the post-processing in and return a 0..255 byte mask. Normalising
  // by the observed range handles both.
  let lo = Infinity, hi = -Infinity
  for (let i = 0; i < n; i++) { const v = Number(raw[i]); if (v < lo) lo = v; if (v > hi) hi = v }
  const span = hi - lo
  if (!(span > 1e-6)) return map // flat output: no subject found
  for (let i = 0; i < n; i++) map[i] = (Number(raw[i]) - lo) / span
  return map
}

/** Drop specks: keep connected regions at least `keep` × the largest one. */
function keepMainRegions(bin: Uint8Array, w: number, h: number, keep = 0.04) {
  const label = new Int32Array(w * h)
  const sizes: number[] = [0]
  const stack: number[] = []
  for (let s = 0; s < w * h; s++) {
    if (!bin[s] || label[s]) continue
    const id = sizes.length
    let area = 0
    stack.length = 0
    stack.push(s)
    label[s] = id
    while (stack.length) {
      const p = stack.pop()!
      area++
      const x = p % w, y = (p / w) | 0
      if (x > 0 && bin[p - 1] && !label[p - 1]) { label[p - 1] = id; stack.push(p - 1) }
      if (x < w - 1 && bin[p + 1] && !label[p + 1]) { label[p + 1] = id; stack.push(p + 1) }
      if (y > 0 && bin[p - w] && !label[p - w]) { label[p - w] = id; stack.push(p - w) }
      if (y < h - 1 && bin[p + w] && !label[p + w]) { label[p + w] = id; stack.push(p + w) }
    }
    sizes.push(area)
  }
  const biggest = sizes.reduce((m, a) => Math.max(m, a), 0)
  for (let i = 0; i < w * h; i++) if (bin[i] && sizes[label[i]] < biggest * keep) bin[i] = 0
}

/**
 * Decide how an upload should be traced and, for a photograph, cut its
 * subject out. Never throws for "this is not a photo" — that is an answer
 * (kind 'asis'); it throws only when the image or the model cannot be read.
 */
export async function prepareForAuto(file: File, say: (msg: string) => void = () => {}): Promise<Cutout> {
  const img = await loadBitmap(file)
  const iw = img.naturalWidth || img.width
  const ih = img.naturalHeight || img.height
  if (!iw || !ih) throw new Error(`${file.name} has no size`)
  const kind = classify(img, iw, ih)
  if (kind.transparent) return { file, kind: 'asis', why: 'already has a transparent background' }
  if (kind.flat) return { file, kind: 'asis', why: 'flat artwork' }

  say('finding the subject…')
  // let the status paint before the network ties up the thread
  await new Promise((r) => setTimeout(r, 30))
  const sal = await saliency(img)

  const scale = Math.min(1, OUT_MAX / Math.max(iw, ih))
  const ow = Math.max(1, Math.round(iw * scale))
  const oh = Math.max(1, Math.round(ih * scale))
  // Upscale the 320 px map smoothly (the canvas does the bilinear work), THEN
  // threshold: thresholding first would bake the 320 px staircase into the edge.
  const small = document.createElement('canvas')
  small.width = NET
  small.height = NET
  const sctx = small.getContext('2d')!
  const sd = sctx.createImageData(NET, NET)
  for (let i = 0; i < NET * NET; i++) {
    const v = Math.round(sal[i] * 255)
    sd.data[i * 4] = sd.data[i * 4 + 1] = sd.data[i * 4 + 2] = v
    sd.data[i * 4 + 3] = 255
  }
  sctx.putImageData(sd, 0, 0)
  const big = document.createElement('canvas')
  big.width = ow
  big.height = oh
  const bctx = big.getContext('2d', { willReadFrequently: true })!
  bctx.imageSmoothingEnabled = true
  bctx.imageSmoothingQuality = 'high'
  bctx.drawImage(small, 0, 0, ow, oh)
  const md = bctx.getImageData(0, 0, ow, oh).data
  const bin = new Uint8Array(ow * oh)
  for (let i = 0; i < ow * oh; i++) bin[i] = md[i * 4] >= 128 ? 1 : 0
  keepMainRegions(bin, ow, oh)
  let on = 0
  for (let i = 0; i < ow * oh; i++) on += bin[i]
  const coverage = on / (ow * oh)
  // Nothing salient, or everything is: there is no subject to cut out, and a
  // silhouette of the whole frame would be a rectangle of stones.
  if (coverage < 0.02) return { file, kind: 'none', why: 'no clear subject stood out from the background', coverage }
  if (coverage > 0.92) return { file, kind: 'none', why: 'the subject fills the whole frame, so there is no outline to follow', coverage }

  // Crop to the subject (plus a sliver of margin). "Width on the board" then
  // means the width of the THING, not of a frame that is mostly empty — a
  // person standing in a room came out 55 mm wide at a 100 mm setting.
  let x0 = ow, y0 = oh, x1 = -1, y1 = -1
  for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++) {
    if (!bin[y * ow + x]) continue
    if (x < x0) x0 = x
    if (x > x1) x1 = x
    if (y < y0) y0 = y
    if (y > y1) y1 = y
  }
  const pad = Math.round(Math.max(ow, oh) * 0.01)
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad)
  x1 = Math.min(ow - 1, x1 + pad); y1 = Math.min(oh - 1, y1 + pad)
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1
  const full = draw(img, ow, oh)
  const od = full.ctx.getImageData(x0, y0, cw, ch)
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++)
    od.data[(y * cw + x) * 4 + 3] = bin[(y + y0) * ow + (x + x0)] ? 255 : 0
  const canvas = document.createElement('canvas')
  canvas.width = cw
  canvas.height = ch
  canvas.getContext('2d')!.putImageData(od, 0, 0)
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('could not encode the cut-out'))), 'image/png'))
  const name = (file.name.replace(/\.[^./\\]+$/, '') || 'photo') + ' (subject).png'
  return { file: new File([blob], name, { type: 'image/png' }), kind: 'cutout', why: 'background removed', coverage }
}
