import type { Pt } from './model'

// ---------------------------------------------------------------------------
// Centered variable-grid stone fill.
//
// The shape is rasterized, an exact Euclidean distance transform is computed,
// and each connected pocket of interior space is measured and filled on its
// own terms:
//   - narrow pockets (room for one row) get a single centerline row placed on
//     the pocket's skeleton — a true spine, never a zigzag iso-loop
//   - wider pockets get concentric rows whose spacing is stretched-to-fit so
//     the row block exactly spans the available depth band (capped at 1.35×
//     ideal pitch, falling back to a centered block) — centered padding AND
//     maximum density
//   - after all rows, unfilled local maxima of the distance field get a seed
//     stone (i-dots, star tips, letter terminals)
// A global spatial index enforces the minimum center-to-center distance
// everywhere; blocked stones slide forward along their row until they fit.
// ---------------------------------------------------------------------------

// diagnostic registry: every stone tagged by the subsystem that placed it
export const debugStones: { cat: string; x: number; y: number }[] = []
/** Stroke widths (mm) that were too narrow to outline and got a centre line.
 *  Lets the UI say how much bigger the design has to be to outline properly. */
export const spinedWidths: number[] = []
/** Chord lengths (mm) of stroke-end spans left with no cap stone because a
 *  centered one would break the spacing floor. Lets the UI suggest the
 *  height or stone size that would close them. */
export const capGaps: number[] = []
/** Fraction (0..1) of the design's stoneable material left more than a
 *  beat from every stone after all placement. High values mean the
 *  LETTERS are too small for the stone — parallel strokes closer together
 *  than the spacing floor — which no placer can fix; only size can. */
export let bareFrac = 0
export const debugSpans: { at: string; chords: number[]; r?: number; m0?: number; mFinal?: number; Lc?: number; E?: number; need?: number; att?: string }[] = []
function dbg(cat: string, pts: Pt[]) {
  for (const p of pts) debugStones.push({ cat, x: p.x, y: p.y })
}

export interface Grid {
  bin: Uint8Array
  w: number
  h: number
  pxPerMm: number
  padPx: number // grid pixels of padding before mm-origin
}

// Spatial index enforcing a minimum center-to-center distance.
// How a fill area is populated. brick/grid are the one-global-lattice fills;
// concentric walks offset rings inward from the shape's edge; radial shoots
// rays out from the shape's deepest point.
export type FillStyle = 'brick' | 'grid' | 'concentric' | 'radial'

export class SpacingIndex {
  private cell: number
  private map = new Map<string, { x: number; y: number; r: number }[]>()
  minDist: number
  gap: number
  defaultR: number
  private useRadii: boolean
  /**
   * Legacy mode — new SpacingIndex(minDist) — enforces one uniform minimum.
   * Radius mode — new SpacingIndex(minDist, gap, defaultRadius) — enforces
   * radiusA + radiusB + gap per pair, so mixed stone sizes get the right
   * clearance: two small fill stones may sit closer than a fill stone may
   * sit to a big outline stone.
   */
  constructor(minDist: number, gap?: number, defaultRadius?: number) {
    this.minDist = minDist
    this.gap = gap ?? 0
    this.defaultR = defaultRadius ?? minDist / 2
    this.useRadii = gap !== undefined && defaultRadius !== undefined
    this.cell = Math.max(minDist * 1.5, 1)
  }
  private key(cx: number, cy: number) {
    return `${cx},${cy}`
  }
  canPlace(p: Pt, r: number = this.defaultR): boolean {
    const cx = Math.floor(p.x / this.cell)
    const cy = Math.floor(p.y / this.cell)
    for (let gx = cx - 1; gx <= cx + 1; gx++)
      for (let gy = cy - 1; gy <= cy + 1; gy++) {
        const b = this.map.get(this.key(gx, gy))
        if (!b) continue
        for (const o of b) {
          const need = this.useRadii ? r + o.r + this.gap : this.minDist
          // epsilon: a hex lattice places every neighbour at EXACTLY the
          // minimum, so an exact comparison rejects ~half of them to
          // floating-point noise and shreds the pattern
          if (Math.hypot(p.x - o.x, p.y - o.y) < need - 1e-6) return false
        }
      }
    return true
  }
  /** Everything already placed within `r` of p. Lets a caller ask for more
   *  clearance than the physical floor without being bound by it. */
  within(p: Pt, r: number): { x: number; y: number }[] {
    const cx = Math.floor(p.x / this.cell)
    const cy = Math.floor(p.y / this.cell)
    const span = Math.ceil(r / this.cell)
    const hit: { x: number; y: number }[] = []
    for (let gx = cx - span; gx <= cx + span; gx++)
      for (let gy = cy - span; gy <= cy + span; gy++) {
        const b = this.map.get(this.key(gx, gy))
        if (!b) continue
        for (const o of b) if (Math.hypot(p.x - o.x, p.y - o.y) < r - 1e-6) hit.push(o)
      }
    return hit
  }
  /** Take a stone back out — used when a pass places one and then finds it
   *  illegal, so the space is not left reserved. */
  remove(p: Pt) {
    const b = this.map.get(this.key(Math.floor(p.x / this.cell), Math.floor(p.y / this.cell)))
    if (!b) return
    const i = b.findIndex((o) => Math.abs(o.x - p.x) < 1e-9 && Math.abs(o.y - p.y) < 1e-9)
    if (i >= 0) b.splice(i, 1)
  }
  add(p: Pt, r: number = this.defaultR) {
    const k = this.key(Math.floor(p.x / this.cell), Math.floor(p.y / this.cell))
    const e = { x: p.x, y: p.y, r }
    const b = this.map.get(k)
    if (b) b.push(e)
    else this.map.set(k, [e])
  }
}

// Rasterize closed contours (mm) into a binary grid using canvas even-odd fill.
export function rasterizeContours(contours: Pt[][], pxPerMm = 6, padMm = 0): Grid {
  let maxX = 0
  let maxY = 0
  for (const c of contours)
    for (const p of c) {
      maxX = Math.max(maxX, p.x)
      maxY = Math.max(maxY, p.y)
    }
  const pad = 2 + Math.ceil(padMm * pxPerMm)
  const w = Math.ceil(maxX * pxPerMm) + pad * 2
  const h = Math.ceil(maxY * pxPerMm) + pad * 2
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')!
  // A counter is a contour that sits INSIDE another one; overlapping shapes do
  // not. That distinction is what the fill rule cannot express on its own.
  //
  // Even-odd alone punches a phantom hole wherever two same-winding contours
  // overlap — an E drawn as a C-shape plus a separate middle-arm bar lost 78mm^2
  // out of its middle, and the outline traced the hole. Nonzero alone fills a
  // real counter whenever its loop happens to be wound the same way as its
  // outer, which is how Google Sans draws a lowercase e: one self-intersecting
  // contour, 41 grid points that nonzero calls solid and even-odd calls a hole.
  // Stones then landed inside the counter.
  //
  // So: paint by NESTING DEPTH, alternating. Depth 0 (not contained) fills,
  // depth 1 (a counter) subtracts, depth 2 fills again, and so on, shallow
  // to deep. Overlaps merge (both depth 0), counters stay holes, whichever
  // way they are wound — and double-outline display fonts work: ClubSport
  // draws a letter as two nested rings (4 contours deep); the old binary
  // "subtract everything contained" erased the inner ring entirely, so the
  // second outline never got a single stone.
  const polys = contours.filter((c) => c.length >= 3)
  const pathOf = (c: Pt[]) => {
    const p = new Path2D()
    p.moveTo(c[0].x * pxPerMm + pad, c[0].y * pxPerMm + pad)
    for (let i = 1; i < c.length; i++) p.lineTo(c[i].x * pxPerMm + pad, c[i].y * pxPerMm + pad)
    p.closePath()
    return p
  }
  const box = polys.map((c) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (const p of c) {
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y)
      x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y)
    }
    return { x0, y0, x1, y1 }
  })
  // even-odd point test, so a self-intersecting outline reports its own hole
  const insidePoly = (c: Pt[], q: Pt) => {
    let inside = false
    for (let i = 0, k = c.length - 1; i < c.length; k = i++) {
      const a = c[i]
      const b = c[k]
      if ((a.y > q.y) !== (b.y > q.y) && q.x < a.x + ((b.x - a.x) * (q.y - a.y)) / (b.y - a.y))
        inside = !inside
    }
    return inside
  }
  const centroid = polys.map((c) => ({
    x: c.reduce((s, p) => s + p.x, 0) / c.length,
    y: c.reduce((s, p) => s + p.y, 0) / c.length,
  }))
  const depth = polys.map((c, i) => {
    let d = 0
    for (let j = 0; j < polys.length; j++) {
      if (i === j) continue
      if (box[i].x0 < box[j].x0 || box[i].x1 > box[j].x1) continue
      if (box[i].y0 < box[j].y0 || box[i].y1 > box[j].y1) continue
      // a vertex of i, and its centroid, both inside j
      if (insidePoly(polys[j], c[0]) && insidePoly(polys[j], centroid[i])) d++
    }
    return d
  })
  ctx.fillStyle = '#000'
  const maxDepth = depth.reduce((a, b) => Math.max(a, b), 0)
  for (let dl = 0; dl <= maxDepth; dl++) {
    ctx.globalCompositeOperation = dl % 2 ? 'destination-out' : 'source-over'
    for (let i = 0; i < polys.length; i++)
      if (depth[i] === dl) ctx.fill(pathOf(polys[i]), 'evenodd')
  }
  ctx.globalCompositeOperation = 'source-over'
  const data = ctx.getImageData(0, 0, w, h).data
  const bin = new Uint8Array(w * h)
  for (let i = 0; i < w * h; i++) bin[i] = data[i * 4 + 3] > 127 ? 1 : 0
  return { bin, w, h, pxPerMm, padPx: pad }
}

// Exact Euclidean distance transform (Felzenszwalb & Huttenlocher).
// Returns distance in px from each inside pixel to the nearest outside pixel.
export function distanceTransform(grid: Grid): Float32Array {
  const { bin, w, h } = grid
  const INF = 1e12
  const f = new Float64Array(Math.max(w, h))
  const d = new Float64Array(Math.max(w, h))
  const v = new Int32Array(Math.max(w, h))
  const z = new Float64Array(Math.max(w, h) + 1)
  const dist = new Float64Array(w * h)
  for (let i = 0; i < w * h; i++) dist[i] = bin[i] ? INF : 0

  const dt1d = (n: number) => {
    let k = 0
    v[0] = 0
    z[0] = -INF
    z[1] = INF
    for (let q = 1; q < n; q++) {
      let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k])
      while (s <= z[k]) {
        k--
        s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k])
      }
      k++
      v[k] = q
      z[k] = s
      z[k + 1] = INF
    }
    k = 0
    for (let q = 0; q < n; q++) {
      while (z[k + 1] < q) k++
      d[q] = (q - v[k]) * (q - v[k]) + f[v[k]]
    }
  }

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = dist[y * w + x]
    dt1d(w)
    for (let x = 0; x < w; x++) dist[y * w + x] = d[x]
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = dist[y * w + x]
    dt1d(h)
    for (let y = 0; y < h; y++) dist[y * w + x] = d[y]
  }
  const out = new Float32Array(w * h)
  for (let i = 0; i < w * h; i++) out[i] = Math.sqrt(dist[i])
  return out
}

// Marching squares over a binary grid; returns closed pixel-space contours.
export function marchingSquares(bin: Uint8Array, w: number, h: number): Pt[][] {
  const at = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? bin[y * w + x] : 0)
  const visited = new Set<number>()
  const edgeId = (x: number, y: number, d: number) => (y * (w + 1) + x) * 4 + d
  const contours: Pt[][] = []
  const caseOf = (x: number, y: number) =>
    (at(x, y) << 3) | (at(x + 1, y) << 2) | (at(x + 1, y + 1) << 1) | at(x, y + 1)
  const table: Record<number, number[][]> = {
    1: [[2, 3]], 2: [[1, 2]], 3: [[1, 3]], 4: [[0, 1]],
    5: [[0, 3], [2, 1]], 6: [[0, 2]], 7: [[0, 3]],
    8: [[3, 0]], 9: [[2, 0]], 10: [[3, 2], [1, 0]],
    11: [[1, 0]], 12: [[3, 1]], 13: [[2, 1]], 14: [[3, 2]],
  }
  const mid = (x: number, y: number, d: number): Pt => {
    switch (d) {
      case 0: return { x: x + 0.5, y }
      case 1: return { x: x + 1, y: y + 0.5 }
      case 2: return { x: x + 0.5, y: y + 1 }
      default: return { x, y: y + 0.5 }
    }
  }
  const step = (x: number, y: number, d: number): [number, number, number] => {
    switch (d) {
      case 0: return [x, y - 1, 2]
      case 1: return [x + 1, y, 3]
      case 2: return [x, y + 1, 0]
      default: return [x - 1, y, 1]
    }
  }
  for (let y = -1; y < h; y++) {
    for (let x = -1; x < w; x++) {
      const segs = table[caseOf(x, y)]
      if (!segs) continue
      for (const [, exit0] of segs) {
        const id = edgeId(x + 1, y + 1, exit0)
        if (visited.has(id)) continue
        const contour: Pt[] = []
        let cx = x, cy = y, cExit = exit0
        let guard = w * h * 4
        while (guard-- > 0) {
          const vid = edgeId(cx + 1, cy + 1, cExit)
          if (visited.has(vid)) break
          visited.add(vid)
          contour.push(mid(cx, cy, cExit))
          const [nx, ny, nEntry] = step(cx, cy, cExit)
          const nsegs = table[caseOf(nx, ny)]
          if (!nsegs) break
          const seg = nsegs.find((s) => s[0] === nEntry) ?? nsegs[0]
          cx = nx
          cy = ny
          cExit = seg[1]
        }
        if (contour.length > 4) contours.push(contour)
      }
    }
  }
  return contours
}

// ---------------------------------------------------------------------------
// Greedy path walker (open paths and closed rings)
// ---------------------------------------------------------------------------

interface Path {
  pts: Pt[]
  cum: number[]
  total: number
  closed: boolean
}

function norm(v: Pt): Pt {
  const l = Math.hypot(v.x, v.y) || 1
  return { x: v.x / l, y: v.y / l }
}

export function pointInPoly(poly: Pt[], p: Pt): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]
    const b = poly[j]
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside
    }
  }
  return inside
}

function makePath(poly: Pt[], closed: boolean): Path | null {
  const pts = [...poly]
  if (closed) {
    const a = pts[0]
    const b = pts[pts.length - 1]
    if (a.x !== b.x || a.y !== b.y) pts.push(a)
  }
  const cum = [0]
  for (let i = 1; i < pts.length; i++)
    cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y))
  const total = cum[cum.length - 1]
  if (total <= 0) return null
  return { pts, cum, total, closed }
}

function pointAt(path: Path, s: number): Pt {
  if (path.closed) s = ((s % path.total) + path.total) % path.total
  else s = Math.max(0, Math.min(path.total, s))
  let lo = 0
  let hi = path.cum.length - 1
  while (lo + 1 < hi) {
    const m = (lo + hi) >> 1
    if (path.cum[m] <= s) lo = m
    else hi = m
  }
  const a = path.pts[lo]
  const b = path.pts[lo + 1]
  const seg = path.cum[lo + 1] - path.cum[lo]
  const t = seg === 0 ? 0 : (s - path.cum[lo]) / seg
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
}

// Walk a path, placing stones >= pitch apart along the arc AND >= minDist
// from every already-placed stone (chord distance matters on tight curves).
// A blocked stone slides forward until it fits. Several start phases are
// tried; the densest placement is committed to idx.
function walkPoly(poly: Pt[], closed: boolean, pitch: number, idx: SpacingIndex, phases = 5, rhythm?: number): Pt[] {
  const target = rhythm ?? pitch
  const path = makePath(poly, closed)
  if (!path) return []
  if (path.total < target * 1.2) {
    for (const s of [path.total / 2, 0, path.total]) {
      const p = pointAt(path, s)
      if (idx.canPlace(p)) {
        idx.add(p)
        return [p]
      }
    }
    return []
  }

  // CLOSED loop: divide the circumference into equal parts. Walking it
  // greedily leaves the remainder at the seam — an O came out with 28 gaps
  // of 4.54mm and one of 7.86mm.
  // A point canPlace refuses (e.g. an inner-ring stone landing opposite an
  // already-placed outer-ring stone where the stroke is near the floor) must
  // not become a hole in the ring: try m, m−1, m+1 over a fine phase sweep
  // and take a COMPLETE ring at a slightly different beat over a holed ring
  // at the target beat (same never-silent-drop rule as the span engine).
  if (closed) {
    let m0 = Math.max(3, Math.round(path.total / target))
    while (m0 > 3 && path.total / m0 < pitch) m0--
    const counts = [m0, m0 - 1, m0 + 1].filter((m) => m >= 3 && path.total / m >= pitch)
    if (!counts.length) counts.push(Math.max(3, m0))
    const PH = Math.max(phases, 12)
    let best: Pt[] = []
    let bestComplete = false
    for (const m of counts) {
      const sp = path.total / m
      for (let ph = 0; ph < PH; ph++) {
        const offset = (ph / PH) * sp
        const placed: Pt[] = []
        for (let i = 0; i < m; i++) {
          const p = pointAt(path, offset + i * sp)
          let ok = idx.canPlace(p)
          if (ok)
            for (const q of placed)
              if (Math.hypot(p.x - q.x, p.y - q.y) < pitch - 1e-6) {
                ok = false
                break
              }
          if (ok) placed.push(p)
        }
        const complete = placed.length === m
        if ((complete && !bestComplete) || (complete === bestComplete && placed.length > best.length)) {
          best = placed
          bestComplete = complete
        }
      }
      // counts are ordered nearest-to-target first: the first complete count wins
      if (bestComplete) break
    }
    for (const p of best) idx.add(p)
    return best
  }

  const ds = target / 12
  let best: Pt[] = []
  for (let ph = 0; ph < phases; ph++) {
    const offset = (ph / phases) * target
    const placed: Pt[] = []
    let arcSince = target
    for (let s = offset; s < path.total; s += ds) {
      if (arcSince < target) {
        arcSince += ds
        continue
      }
      const p = pointAt(path, s)
      if (!idx.canPlace(p)) continue
      let ok = true
      for (const o of placed) {
        if (Math.hypot(p.x - o.x, p.y - o.y) < idx.minDist) {
          ok = false
          break
        }
      }
      if (!ok) continue
      placed.push(p)
      arcSince = 0
    }
    if (placed.length > best.length) best = placed
  }
  for (const p of best) idx.add(p)
  return best
}

export function placeRing(poly: Pt[], pitch: number, idx: SpacingIndex, phases = 5, rhythm?: number): Pt[] {
  return walkPoly(poly, true, pitch, idx, phases, rhythm)
}

// Place a run of stones between two arc positions on a path. The run is laid
// out evenly, blocked stones are nudged to legal spots, then the WHOLE run
// relaxes — every stone pulled toward the midpoint of its neighbors — so an
// obstacle bends the spacing smoothly instead of leaving one crammed pair
// next to one big gap.
function placeRun(
  path: Path,
  sLo: number,
  sHi: number,
  pitch: number,
  idx: SpacingIndex,
  inside?: (p: Pt) => boolean,
  rhythm?: number,
): Pt[] {
  const target = rhythm ?? pitch * 1.15
  void inside
  const span = sHi - sLo
  if (span < 0) return []
  {
    const even = tryEvenLayout(path, sLo, sHi, true, pitch, target, idx)
    if (even) return even
  }
  if (span < pitch) {
    // short edges get a CENTERED stone or none — off-center fallback singles
    // read as mistakes and make identical features render differently
    for (const f of [0.5, 0.47, 0.53]) {
      const p = pointAt(path, sLo + f * span)
      if (idx.canPlace(p)) {
        idx.add(p)
        return [p]
      }
    }
    // NEVER off the line — no stone beats a bent stone
    return []
  }
  let m = Math.max(2, Math.round(span / target) + 1)
  while (m > 2 && span / (m - 1) < pitch * 1.02) m--

  // If a run can't legally hold its stone count (tight curve, external
  // blockers), retry the WHOLE run with one fewer stone — an even run with
  // fewer stones beats a dropped stone's hole.
  let s: number[] = []
  let pt: Pt[] = []
  for (let attempt = 0; attempt < 4; attempt++) {
    const sp = span / (m - 1)
    s = []
    for (let i = 0; i < m; i++) s.push(sLo + i * sp)
    pt = s.map((v) => pointAt(path, v))

    // free externally-blocked stones (scan outward for nearest legal arc,
    // reaching up to just short of the neighboring stones so one stuck stone
    // never forces the whole run to drop a stone)
    for (let i = 0; i < m; i++) {
      if (idx.canPlace(pt[i])) continue
      const loLim = i > 0 ? s[i - 1] + 0.4 : sLo
      const hiLim = i < m - 1 ? s[i + 1] - 0.4 : sHi
      outer: for (let d = 0.1; d <= sp * 1.2; d += 0.1) {
        for (const sign of [1, -1]) {
          const cand = s[i] + sign * d
          if (cand < loLim || cand > hiLim) continue
          const p = pointAt(path, cand)
          if (idx.canPlace(p)) {
            s[i] = cand
            pt[i] = p
            break outer
          }
        }
      }
    }

    // equal-gap relaxation with obstacle respect
    for (let it = 0; it < 40; it++) {
      let moved = false
      for (let i = 0; i < m; i++) {
        const target = i === 0 ? sLo : i === m - 1 ? sHi : (s[i - 1] + s[i + 1]) / 2
        let step = (target - s[i]) * 0.5
        if (Math.abs(step) < 0.02) continue
        for (let k = 0; k < 3; k++) {
          let cand = s[i] + step
          if (i > 0) cand = Math.max(cand, s[i - 1] + sp * 0.25)
          if (i < m - 1) cand = Math.min(cand, s[i + 1] - sp * 0.25)
          cand = Math.max(sLo, Math.min(sHi, cand))
          const p = pointAt(path, cand)
          const okPrev = i === 0 || Math.hypot(p.x - pt[i - 1].x, p.y - pt[i - 1].y) >= pitch
          const okNext = i === m - 1 || Math.hypot(p.x - pt[i + 1].x, p.y - pt[i + 1].y) >= pitch
          if (okPrev && okNext && idx.canPlace(p)) {
            s[i] = cand
            pt[i] = p
            moved = true
            break
          }
          step *= 0.4
        }
      }
      if (!moved) break
    }

    // run is valid only if every stone is placeable and clears its neighbor
    let ok = true
    for (let i = 0; i < m && ok; i++) {
      if (!idx.canPlace(pt[i])) ok = false
      else if (i > 0 && Math.hypot(pt[i].x - pt[i - 1].x, pt[i].y - pt[i - 1].y) < pitch * 0.995) ok = false
    }
    if (ok || m <= 2) break
    m--
  }

  const placed: Pt[] = []
  let last: Pt | null = null
  for (let i = 0; i < m; i++) {
    const p = pt[i]
    if (idx.canPlace(p) && (!last || Math.hypot(p.x - last.x, p.y - last.y) >= pitch * 0.98)) {
      idx.add(p)
      placed.push(p)
      last = p
    }
  }
  return placed
}

// Open runs (skeleton spines, stroke centerlines) are spans end-to-end.
function placeOpenEven(poly: Pt[], pitch: number, idx: SpacingIndex, rhythm?: number): Pt[] {
  const path = makePath(poly, false)
  if (!path) return []
  return placeRun(path, 0, path.total, pitch, idx, undefined, rhythm)
}

// Place interior stones between two ALREADY-PLACED corner anchors so that
// every gap — corner→stone, stone→stone, stone→corner — is equal. The corner
// stones are part of the row's rhythm, not obstacles at its ends.

/**
 * Try to lay a span out as EQUAL parts that also clear the rhythm against
 * everything already placed. Returns null if no stone count achieves it.
 *
 * This is the preferred layout, tried before the older placers. Those handle
 * a blocked stone by nudging it off its beat, which is what puts a cluster at
 * a junction: a run meets a corner or another run and its end stones bunch
 * while its middle stays even. Re-dividing with one fewer stone keeps the run
 * even instead.
 *
 * Returning null rather than an empty layout matters. Demanding rhythm-width
 * clearance everywhere starves any feature that legitimately runs close to
 * another -- a counter beside a stem, a converging channel -- and the feature
 * comes out bare. The caller falls back to the older behaviour there, so the
 * worst case is exactly what we had before.
 */
function tryEvenLayout(
  path: Path,
  aArc: number,
  bArc: number,
  includeEnds: boolean,
  pitch: number,
  rhythm: number,
  idx: SpacingIndex,
  sepOverride?: number,
): Pt[] | null {
  const L = bArc - aArc
  if (L <= 1e-9) return null
  const wantSep = sepOverride ?? rhythm * 0.93
  const tangentAt = (s: number) => {
    const e = Math.min(0.5, Math.max(0.05, L / 20))
    const p0 = pointAt(path, Math.max(0, s - e))
    const p1 = pointAt(path, s + e)
    const dx = p1.x - p0.x
    const dy = p1.y - p0.y
    const l = Math.hypot(dx, dy)
    return l < 1e-9 ? null : { x: dx / l, y: dy / l }
  }
  // Crowding is stones too close ALONG a run. Two rows running parallel — a
  // stroke's two walls — are normal and often closer than a rhythm.
  // Never demand more clearance than the layout itself provides. A span
  // shorter than two beats divides into gaps smaller than the rhythm — an E
  // arm's end cap is 8.5mm, so its one stone sits 4.25mm from each corner —
  // and judging that against a rhythm-width bar would reject the only correct
  // answer. The bar is for FOREIGN stones intruding on a run, never for the
  // run's own even spacing.
  // Why a layout fails: '' = fits; 'self' = the run collides with itself
  // (curvature shortens the chords); 'near' = a foreign stone blocks it,
  // with the closest blocker's distance; 'tangent' = crowded along the run.
  type Verdict = { why: '' | 'self' | 'near' | 'tangent' | 'dup'; near?: number }
  const fits = (pts: Pt[], arcs: number[], sp: number): Verdict => {
    const minSep = Math.min(wantSep, sp)
    for (let i = 0; i < pts.length; i++) {
      if (!idx.canPlace(pts[i])) {
        let near = Infinity
        for (const o of idx.within(pts[i], idx.minDist)) near = Math.min(near, Math.hypot(o.x - pts[i].x, o.y - pts[i].y))
        return { why: 'near', near }
      }
      const t = tangentAt(arcs[i])
      if (t)
        for (const o of idx.within(pts[i], minSep)) {
          const dx = o.x - pts[i].x
          const dy = o.y - pts[i].y
          const l = Math.hypot(dx, dy)
          if (l < 1e-9) return { why: 'dup' }
          if (Math.abs((dx / l) * t.x + (dy / l) * t.y) > 0.7) return { why: 'tangent' }
        }
      for (let j = 0; j < i; j++)
        if (Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y) < pitch - 1e-6) return { why: 'self' }
    }
    return { why: '' }
  }
  const ideal = includeEnds
    ? Math.max(2, Math.round(L / rhythm) + 1)
    : Math.max(0, Math.round(L / rhythm) - 1)
  // Accept only if the rhythm-clearance costs at most ONE stone. Where a run
  // sits close to another for its whole length — a spine beside its own wall,
  // two converging walls — no dense layout ever clears, and the first one that
  // does is far too sparse: a V dropped from 47 stones at 4.97mm to 37 at
  // 6.99mm. Better to hand those back to the older placer untouched.
  const floor = Math.max(includeEnds ? 2 : 1, ideal - 1)
  // PHASE SEARCH. A run beside another row — the second wall of a stroke
  // just too narrow for its stones to sit side by side — finds its even
  // positions blocked one by one by the first wall, and with a single phase
  // on offer the whole run fell through to the per-stone dodge, which
  // breaks the beat: that is the ragged bowl on a P. Sliding the whole run
  // by a fraction of its beat keeps it even and lets it interleave with the
  // row beside it. The end gaps then differ from the interior beat, so the
  // shifts are small and tried after the centred layout; a shift that
  // crowds an anchor stone is rejected by the spacing index like any other.
  const phases = includeEnds ? [0] : [0, 0.5, -0.5, 0.25, -0.25, 0.4, -0.4]
  // CURVATURE. Stones are divided by ARC length, and on a bend the chord
  // between neighbours is shorter than the arc: a run at exactly the floor
  // along a bowl collides with ITSELF, and one stone fewer does not clear a
  // tight curve either. When the run's own geometry is the blocker (self
  // collision, or the anchor stone sitting just under the floor by the same
  // chord shortfall) keep shedding stones, down to ~70% of the ideal count:
  // a slower beat that stays even beats the dodge's broken one. Foreign
  // blockers still stop at one stone fewer, as before.
  const sparseFloor = Math.max(includeEnds ? 2 : 1, Math.ceil(ideal * 0.7))
  let curved = false
  for (let m = ideal; m >= sparseFloor; m--) {
    if (m < floor && !curved) break
    const sp = includeEnds ? L / (m - 1) : L / (m + 1)
    if (sp < pitch * 1.005) continue
    for (const f of phases) {
      if (f !== 0 && m < 2) break // a single stone has no beat to slide along
      const arcs: number[] = []
      if (includeEnds) for (let i = 0; i < m; i++) arcs.push(aArc + i * sp)
      else for (let i = 1; i <= m; i++) arcs.push(aArc + (i + f) * sp)
      const pts = arcs.map((s) => pointAt(path, s))
      const v = fits(pts, arcs, sp)
      if (v.why) {
        if (v.why === 'self' || (v.why === 'near' && (v.near ?? 0) >= pitch * 0.9)) curved = true
        continue
      }
      for (const p of pts) idx.add(p)
      return pts
    }
  }
  return null
}

function placeBetweenAnchors(
  path: Path,
  aArc: number,
  bArc: number,
  minSp: number,
  pitch: number,
  idx: SpacingIndex,
  inside?: (p: Pt) => boolean,
  targetR?: number,
  chordE?: number,
  phase = 0, // 0 = rows anchored to corners; 0.5 = half-offset (brick)
): Pt[] {
  void inside
  const E = bArc - aArc
  if (E <= 0) return []
  const need = Math.max(minSp, pitch * 1.005)
  const r = targetR ?? pitch * 1.15
  {
    const even = tryEvenLayout(path, aArc, bArc, false, pitch, r, idx)
    if (even) return even
  }
  {
    // A sharp corner demands its neighbours keep an offset. Making the WHOLE
    // span re-divide to honour that collapses the count -- a 35mm span wanting
    // 6 stones dropped to 3, an 8.75mm rhythm against the letter's 4.8mm, and
    // the run read as half empty. Inset the span by the offset and divide THAT
    // evenly instead: the ends sit exactly where the corner allows and the
    // interior keeps the beat.
    if (minSp > 0 && bArc - aArc > 2 * minSp + pitch) {
      const even2 = tryEvenLayout(path, aArc + minSp, bArc - minSp, true, pitch, r, idx)
      if (even2) return even2
    }
  }
  {
    // Relax to the physical floor before giving up. Falling back costs a stone
    // and the span then realises a much slower beat: an E's arm undersides
    // came out at 5.52mm while its top and bottom edges ran 4.50mm, so rows
    // that should match were 22% apart. Keeping the count at a tighter
    // clearance is the lesser evil -- a consistent beat across the letter is
    // what the eye reads.
    const even3 = tryEvenLayout(path, aArc, bArc, false, pitch, r, idx, pitch)
    if (even3) return even3
  }
  const Lc = chordE ?? E
  const aPt = pointAt(path, aArc)
  const bPt = pointAt(path, bArc)

  // one full layout attempt at a given stone count; nothing committed
  const attempt = (m: number): { pt: Pt[]; ok: boolean; spread: number; why?: string } => {
    const sp = phase === 0 ? E / (m + 1) : E / m
    const s: number[] = []
    for (let i = 0; i < m; i++) s.push(aArc + (phase === 0 ? (i + 1) * sp : (i + 0.5) * sp))
    const pt = s.map((v) => pointAt(path, v))
    // free blocked stones
    for (let i = 0; i < m; i++) {
      if (idx.canPlace(pt[i])) continue
      const loLim = (i > 0 ? s[i - 1] : aArc) + 0.4
      const hiLim = (i < m - 1 ? s[i + 1] : bArc) - 0.4
      outer: for (let d = 0.1; d <= sp; d += 0.1) {
        for (const sign of [1, -1]) {
          const cand = s[i] + sign * d
          if (cand < loLim || cand > hiLim) continue
          const p = pointAt(path, cand)
          if (idx.canPlace(p)) {
            s[i] = cand
            pt[i] = p
            break outer
          }
        }
      }
    }
    // if even seeding left stones in blocked spots, greedy-search the span
    // for ANY legal arrangement of the full count, then relax to even —
    // only surrender a stone when no arrangement exists at all
    {
      let blocked = false
      for (let i = 0; i < m; i++) if (!idx.canPlace(pt[i])) blocked = true
      if (blocked) {
        const gs: number[] = []
        const gp: Pt[] = []
        let cursor = aArc + 0.4
        while (gs.length < m && cursor <= bArc - 0.4) {
          const p = pointAt(path, cursor)
          const prevOk = gs.length === 0
            ? Math.hypot(p.x - aPt.x, p.y - aPt.y) >= minSp * 0.9
            : Math.hypot(p.x - gp[gp.length - 1].x, p.y - gp[gp.length - 1].y) >= pitch
          if (prevOk && idx.canPlace(p)) {
            gs.push(cursor)
            gp.push(p)
            cursor += pitch * 0.9
          } else cursor += 0.15
        }
        if (gs.length === m && Math.hypot(bPt.x - gp[m - 1].x, bPt.y - gp[m - 1].y) >= minSp * 0.9) {
          for (let i = 0; i < m; i++) {
            s[i] = gs[i]
            pt[i] = gp[i]
          }
        }
      }
    }
    // equal-CHORD relaxation with anchors as fixed neighbors
    for (let it = 0; it < 60; it++) {
      let moved = false
      for (let i = 0; i < m; i++) {
        const prevS = i === 0 ? aArc : s[i - 1]
        const nextS = i === m - 1 ? bArc : s[i + 1]
        const prevPt = i === 0 ? aPt : pt[i - 1]
        const nextPt = i === m - 1 ? bPt : pt[i + 1]
        const cPrev = Math.hypot(pt[i].x - prevPt.x, pt[i].y - prevPt.y)
        const cNext = Math.hypot(pt[i].x - nextPt.x, pt[i].y - nextPt.y)
        let step = (cNext - cPrev) * 0.45
        if (Math.abs(step) < 0.02) continue
        for (let k = 0; k < 3; k++) {
          let cand = s[i] + step
          cand = Math.max(prevS + sp * 0.3, Math.min(nextS - sp * 0.3, cand))
          const p = pointAt(path, cand)
          const okPrev = i === 0 || Math.hypot(p.x - pt[i - 1].x, p.y - pt[i - 1].y) >= pitch
          const okNext = i === m - 1 || Math.hypot(p.x - pt[i + 1].x, p.y - pt[i + 1].y) >= pitch
          if (okPrev && okNext && idx.canPlace(p)) {
            s[i] = cand
            pt[i] = p
            moved = true
            break
          }
          step *= 0.4
        }
      }
      if (!moved) break
    }
    // judge: every stone placeable, consecutive chords legal, spread of the
    // full anchor-to-anchor chain
    const chain = [aPt, ...pt, bPt]
    let ok = true
    let why = ''
    for (let i = 0; i < m; i++) if (!idx.canPlace(pt[i])) { ok = false; why += `place${i};` }
    const chords: number[] = []
    for (let i = 1; i < chain.length; i++)
      chords.push(Math.hypot(chain[i].x - chain[i - 1].x, chain[i].y - chain[i - 1].y))
    for (let i = 1; i <= m - 1; i++) if (chords[i] < pitch) { ok = false; why += `chord${i}=${chords[i].toFixed(2)};` }
    const spread = Math.max(...chords) - Math.min(...chords)
    const mean = chords.reduce((a2, b2) => a2 + b2, 0) / chords.length
    // score = internal evenness AND fidelity to the design rhythm — an even
    // row at the wrong beat must lose to an even row at the right beat
    const score = spread * 2 + Math.abs(mean - r)
    return { pt, ok, spread: score, why }
  }

  let m0 = phase === 0 ? Math.round(Lc / r) - 1 : Math.round(Lc / r)
  while (m0 > 0 && Lc / (m0 + (phase === 0 ? 1 : 0)) < need) m0--
  if (m0 <= 0) {
    for (const f of [0.5, 0.47, 0.53]) {
      const p = pointAt(path, aArc + f * E)
      if (idx.canPlace(p)) {
        idx.add(p)
        {
          const chords = [
            +Math.hypot(p.x - aPt.x, p.y - aPt.y).toFixed(2),
            +Math.hypot(bPt.x - p.x, bPt.y - p.y).toFixed(2),
          ]
          debugSpans.push({
            at: `${aPt.x.toFixed(0)},${aPt.y.toFixed(0)}`,
            chords,
            r: +r.toFixed(2),
            m0,
            Lc: +Lc.toFixed(2),
            E: +E.toFixed(2),
            need: +need.toFixed(2),
          })
        }
        return [p]
      }
    }
    // NO STONE OFF THE LINE — not even at a stroke end. A span often just
    // misses holding its centered stone (an Open Sans E arm is 8.3mm against
    // an 8.44mm requirement; Roboto's is 7.5mm) and the end reads open, but
    // a dipped stone was tried and read as a mistake. Record the gap instead
    // so the UI can say exactly what height or stone size closes it.
    {
      const chL = Math.hypot(bPt.x - aPt.x, bPt.y - aPt.y)
      if (chL >= r * 1.25) capGaps.push(chL)
    }
    return []
  }

  // try the ideal count and its neighbors; commit the cleanest legal layout
  const cands: number[] = [m0]
  if (m0 + 1 >= 1 && E / (m0 + 2) >= pitch * 1.0) cands.push(m0 + 1)
  if (m0 - 1 >= 1) cands.push(m0 - 1)
  let best: { pt: Pt[]; ok: boolean; spread: number; why?: string } | null = null
  const attLog: string[] = []
  for (const m of cands) {
    const a = attempt(m)
    attLog.push(`${m}:${a.ok ? 'ok' : a.why}`)
    if (!best) best = a
    else if (a.ok && !best.ok) best = a
    else if (a.ok === best.ok && a.spread < best.spread - 1e-9) best = a
  }
  // NEVER commit a layout with holes: if no candidate count is fully legal,
  // descend until one is — fewer stones evenly spaced beat a silent gap
  if (best && !best.ok) {
    for (let m = m0 - 2; m >= 1; m--) {
      const a = attempt(m)
      if (a.ok) {
        best = a
        break
      }
    }
  }
  if (!best) return []

  const placed: Pt[] = []
  let last: Pt | null = null
  for (const p of best.pt) {
    if (idx.canPlace(p) && (!last || Math.hypot(p.x - last.x, p.y - last.y) >= pitch * 0.999)) {
      idx.add(p)
      placed.push(p)
      last = p
    }
  }
  {
    const chain = [aPt, ...placed, bPt]
    const chords: number[] = []
    for (let i = 1; i < chain.length; i++)
      chords.push(+Math.hypot(chain[i].x - chain[i - 1].x, chain[i].y - chain[i - 1].y).toFixed(2))
    debugSpans.push({ at: `${aPt.x.toFixed(0)},${aPt.y.toFixed(0)}`, chords, r: +r.toFixed(2), m0, mFinal: placed.length, att: attLog.join(' | ') })
  }
  return placed
}


interface ContourCorner {
  arc: number
  off: number
  alpha: number
  apex: Pt
  key: boolean // sharp, shape-defining corner — harmonization span boundary
}
interface ContourInfo {
  poly: Pt[]
  path: Path | null
  corners: ContourCorner[]
  fallback: boolean
}

// Phase 0: detect corners on a contour — no stones placed yet.

/**
 * Drop contour detail finer than a stone.
 *
 * A notch or step smaller than the stone cannot be represented by stones at
 * all, so tracing it only makes the row jog sideways and then come back — a
 * straight stem picks up a visible kink where the letterform has a small step.
 * Douglas-Peucker at a third of the hole diameter removes those while leaving
 * every corner the eye actually reads.
 */
function simplifyContour(poly: Pt[], tol: number): Pt[] {
  if (poly.length < 4) return poly
  const keep = new Uint8Array(poly.length)
  keep[0] = 1
  keep[poly.length - 1] = 1
  const stack: [number, number][] = [[0, poly.length - 1]]
  while (stack.length) {
    const [a, b] = stack.pop() as [number, number]
    const pa = poly[a]
    const pb = poly[b]
    const L = Math.hypot(pb.x - pa.x, pb.y - pa.y)
    let worst = -1
    let wi = -1
    for (let i = a + 1; i < b; i++) {
      const p = poly[i]
      const d =
        L < 1e-9
          ? Math.hypot(p.x - pa.x, p.y - pa.y)
          : Math.abs((pb.x - pa.x) * (pa.y - p.y) - (pa.x - p.x) * (pb.y - pa.y)) / L
      if (d > worst) {
        worst = d
        wi = i
      }
    }
    if (worst > tol && wi > 0) {
      keep[wi] = 1
      stack.push([a, wi], [wi, b])
    }
  }
  const out: Pt[] = []
  for (let i = 0; i < poly.length; i++) if (keep[i]) out.push(poly[i])
  return out.length >= 3 ? out : poly
}

function analyzeContour(poly: Pt[], pitch: number, rhythm?: number): ContourInfo {
  const target = rhythm ?? pitch * 1.15
  const path = makePath(poly, true)
  if (!path || path.total < pitch * 2.5) return { poly, path, corners: [], fallback: true }
  // A TINY closed contour — an i-dot, a period, a small counter — has no true
  // corners at stone scale: Douglas-Peucker vertices on a 28mm circle are
  // artifacts, and corner-anchoring them rendered dots as tilted squares.
  // Fall back to the even loop walk, which beads the ring uniformly.
  if (path.total < pitch * 7) return { poly, path, corners: [], fallback: true }
  const step = 0.3
  const n = Math.max(16, Math.round(path.total / step))
  const ds = path.total / n
  const pts: Pt[] = []
  for (let i = 0; i < n; i++) pts.push(pointAt(path, i * ds))
  const wrap = (i: number) => ((i % n) + n) % n
  const win = Math.max(1, Math.round((pitch * 0.7) / ds))
  const turns = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const a = pts[wrap(i - win)]
    const b = pts[i]
    const c = pts[wrap(i + win)]
    const d1 = Math.atan2(b.y - a.y, b.x - a.x)
    const d2 = Math.atan2(c.y - b.y, c.x - b.x)
    let t = d2 - d1
    while (t > Math.PI) t -= 2 * Math.PI
    while (t < -Math.PI) t += 2 * Math.PI
    turns[i] = t
  }
  const CORNER_TURN = 0.9
  const cand: number[] = []
  for (let i = 0; i < n; i++) if (Math.abs(turns[i]) > CORNER_TURN) cand.push(i)
  cand.sort((a, b) => Math.abs(turns[b]) - Math.abs(turns[a]))
  // significance: a corner must change direction AT STONE SCALE. Measured
  // across a ~1.5-pitch window, a real corner's net turn stays large; a
  // micro-bump (like a 2mm font spur) returns to course — net turn ~0 —
  // and gets no stone: the row runs straight through it.
  const W2 = Math.max(win + 1, Math.round((target * 2.0) / ds))
  const significant = (i: number): boolean => {
    const a = pts[wrap(i - W2)]
    const b = pts[i]
    const c = pts[wrap(i + W2)]
    const d1 = Math.atan2(b.y - a.y, b.x - a.x)
    const d2 = Math.atan2(c.y - b.y, c.x - b.x)
    let t = d2 - d1
    while (t > Math.PI) t -= 2 * Math.PI
    while (t < -Math.PI) t += 2 * Math.PI
    return Math.abs(t) > 0.55
  }
  const kept: number[] = []
  for (const i of cand) {
    if (!significant(i)) continue
    let ok = true
    for (const j of kept) {
      if (Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y) < pitch * 1.05) { ok = false; break }
      let arc = Math.abs(i - j) * ds
      arc = Math.min(arc, path.total - arc)
      if (arc < pitch * 0.6) { ok = false; break }
    }
    if (ok) kept.push(i)
  }
  if (!kept.length) return { poly, path, corners: [], fallback: true }
  kept.sort((a, b) => a - b)
  const corners: ContourCorner[] = []
  for (const i of kept) {
    const a = pts[wrap(i - win)]
    const c = pts[wrap(i + win)]
    const chordLen = Math.hypot(c.x - a.x, c.y - a.y) || 1
    let best = i
    let bestD = -1
    for (let j = i - win; j <= i + win; j++) {
      const p = pts[wrap(j)]
      const d = Math.abs((c.x - a.x) * (a.y - p.y) - (a.x - p.x) * (c.y - a.y)) / chordLen
      if (d > bestD) { bestD = d; best = j }
    }
    const apex = pts[wrap(best)]
    const alpha = Math.max(0.35, Math.PI - Math.abs(turns[i]))
    const off = Math.min(target * 2.5, Math.max(pitch * 1.02, (pitch * 1.08) / (2 * Math.sin(alpha / 2))))
    corners.push({ arc: wrap(best) * ds, off, alpha, apex, key: Math.abs(turns[i]) >= 1.2 })
  }
  corners.sort((a, b) => a.arc - b.arc)
  return { poly, path, corners, fallback: false }
}

// Phase 1: corner anchors — highest authority after detail lines. A corner
// that cannot hold a stone STAYS in the corner list as a hard boundary:
// edges never run across a corner, so straight never reads chamfered.
function placeContourCorners(
  info: ContourInfo,
  pitch: number,
  idx: SpacingIndex,
  out: Pt[],
  banned?: (p: Pt) => boolean,
  rhythm?: number,
) {
  void rhythm
  void pitch
  if (info.fallback || !info.path) return
  for (const cn of info.corners) {
    if (banned?.(cn.apex)) continue
    if (!idx.canPlace(cn.apex)) continue
    idx.add(cn.apex)
    out.push(cn.apex)
    dbg('corner', [cn.apex])
  }
}

/**
 * Tip spines: a short run in along the bisector of a sharp convex corner, so a
 * narrow tip reads as filled rather than as a single point.
 *
 * Placed AFTER every wall, deliberately. Run before them it cannot see what is
 * coming, and at a sharp corner the walls then arrive one beat along each edge
 * and land a floor-width from it — corner, tip spine and first wall stone in a
 * knot, which is what a V's apex and top corners looked like. Placed last it
 * simply declines where there is no room.
 */
function placeContourTipSpines(
  info: ContourInfo,
  pitch: number,
  idx: SpacingIndex,
  out: Pt[],
  banned?: (p: Pt) => boolean,
  rhythm?: number,
) {
  const target = rhythm ?? pitch * 1.15
  void banned
  if (info.fallback || !info.path) return
  // tip spines at sharp convex corners
  for (const cn of info.corners) {
    if (cn.alpha > 1.31) continue
    const q1 = pointAt(info.path, cn.arc + cn.off * 0.7)
    const q2 = pointAt(info.path, cn.arc - cn.off * 0.7)
    const e1 = norm({ x: q1.x - cn.apex.x, y: q1.y - cn.apex.y })
    const e2 = norm({ x: q2.x - cn.apex.x, y: q2.y - cn.apex.y })
    const bis = norm({ x: e1.x + e2.x, y: e1.y + e2.y })
    if (!isFinite(bis.x)) continue
    const probe = { x: cn.apex.x + bis.x * pitch * 0.8, y: cn.apex.y + bis.y * pitch * 0.8 }
    if (!pointInPoly(info.poly, probe)) continue
    const halfSin = Math.sin(cn.alpha / 2)
    for (let s = target * 1.02; s * halfSin < target * 0.95 && s < target * 6.3; s += target * 1.02) {
      const p = { x: cn.apex.x + bis.x * s, y: cn.apex.y + bis.y * s }
      if (!pointInPoly(info.poly, p)) break
      // clear the RHYTHM from the walls, not merely the floor
      if (idx.within(p, target * 0.93).length) continue
      if (idx.canPlace(p)) {
        idx.add(p)
        out.push(p)
        dbg('spine', [p])
      }
    }
  }
}

// Usable length of an arc segment at stone scale: stones consume CHORD
// distance, so on curves the effective length is the sum of pitch-sized
// chords, not the arc length.
function chordLength(path: Path, aArc: number, bArc: number, pitch: number): number {
  const E = bArc - aArc
  if (E <= pitch) return Math.hypot(
    pointAt(path, bArc).x - pointAt(path, aArc).x,
    pointAt(path, bArc).y - pointAt(path, aArc).y,
  )
  let sum = 0
  let s = aArc
  while (s < bArc) {
    const e = Math.min(s + pitch, bArc)
    const p1 = pointAt(path, s)
    const p2 = pointAt(path, e)
    sum += Math.hypot(p2.x - p1.x, p2.y - p1.y)
    s = e
  }
  return sum
}

// Phase 2: edges — equal division between corner boundaries (placed or not).
function placeContourEdges(
  info: ContourInfo,
  pitch: number,
  idx: SpacingIndex,
  out: Pt[],
  inside?: (p: Pt) => boolean,
  banned?: (p: Pt) => boolean,
  rhythm?: number,
  uniform = false, // one shared beat for the whole contour (edges match)
  phase = 0,
) {
  const target = rhythm ?? pitch * 1.15
  if (info.fallback || !info.path) {
    // no usable corner analysis: walk the loop at an even division
    const got = walkPoly(info.poly, true, pitch, idx)
    dbg('loop', got)
    out.push(...got)
    return
  }
  const path = info.path
  const corners = info.corners
  // Harmonization: segments run anchor-to-anchor (every frozen stone is a
  // KNOWN node), but the RHYTHM is chosen per key-to-key span group — the
  // beat flows straight through frozen minor corners instead of colliding
  // with them.
  const segs: { aArc: number; rawEnd: number; minSp: number; Lc: number; group: number }[] = []
  let groupId = 0
  const hasKeys = corners.some((c) => c.key)
  for (let ci = 0; ci < corners.length; ci++) {
    const a = corners[ci]
    const b = corners[(ci + 1) % corners.length]
    const rawEnd = ci + 1 < corners.length ? b.arc : b.arc + path.total
    const minSp = Math.max(a.alpha < 1.05 ? a.off : 0, b.alpha < 1.05 ? b.off : 0)
    segs.push({ aArc: a.arc, rawEnd, minSp, Lc: chordLength(path, a.arc, rawEnd, target), group: groupId })
    if (!hasKeys || b.key) groupId++
  }
  if (hasKeys && segs.length && !corners[0].key) {
    const lastG = segs[segs.length - 1].group
    for (const sg of segs) if (sg.group === lastG) sg.group = 0
  }
  // per-group minimax rhythm: the eye judges the WORST gap in a span.
  // uniform mode: ALL spans share one group → one beat across the letter.
  if (uniform) for (const sg of segs) sg.group = 0
  const groupR = new Map<number, number>()
  // Uniform rhythm means ONE beat for the letter, not one beat per group.
  // Letting the search move it +-12% per group is what made an E's arm
  // undersides run 5.52mm while its top and bottom edges ran 4.50mm -- each
  // row even in itself, the rows 22% apart, which is what reads as
  // inconsistent. Fixed at the target, every span takes round(L / target) and
  // the realised beats stay within a few percent of each other.
  if (uniform) {
    for (const sg of segs) groupR.set(sg.group, target)
  } else
  for (const gid of [...new Set(segs.map((sg) => sg.group))]) {
    const gsegs = segs.filter((sg) => sg.group === gid)
    let gr = target
    let bestWorst = Infinity
    let bestSum = Infinity
    const rLo = Math.max(pitch * 1.03, target * 0.88)
    const rHi = Math.max(rLo + pitch * 0.02, target * 1.12)
    for (let r = rLo; r <= rHi; r += (rHi - rLo) / 30) {
      let worst = 0
      let sum = 0
      for (const sg of gsegs) {
        let m = Math.max(0, Math.round(sg.Lc / r) - 1)
        while (m > 0 && sg.Lc / (m + 1) < pitch * 1.005) m--
        const sp = sg.Lc / (m + 1)
        const dev = Math.abs(sp - r)
        if (dev > worst) worst = dev
        sum += dev
      }
      if (worst < bestWorst - 1e-9 || (Math.abs(worst - bestWorst) < 1e-9 && sum < bestSum)) {
        bestWorst = worst
        bestSum = sum
        gr = r
      }
    }
    groupR.set(gid, gr)
  }
  for (let ci = 0; ci < segs.length; ci++) {
    const { aArc, rawEnd, minSp, Lc, group } = segs[ci]
    const bestR = groupR.get(group) ?? target
    if (!banned) {
      const got = placeBetweenAnchors(path, aArc, rawEnd, minSp, pitch, idx, inside, bestR, Lc, phase)
      dbg('edge', got)
      out.push(...got)
      continue
    }
    const scan = 0.5
    const free: { u: number; v: number }[] = []
    let cur: { u: number; v: number } | null = null
    for (let sPos = aArc; sPos <= rawEnd; sPos += scan) {
      if (!banned(pointAt(path, sPos))) {
        if (cur) cur.v = sPos
        else cur = { u: sPos, v: sPos }
      } else if (cur) {
        free.push(cur)
        cur = null
      }
    }
    if (cur) free.push(cur)
    for (const iv of free) {
      const uAnch = iv.u <= aArc + scan
      const vAnch = iv.v >= rawEnd - scan
      if (uAnch && vAnch) {
        const got = placeBetweenAnchors(path, aArc, rawEnd, minSp, pitch, idx, inside, bestR, Lc)
        dbg('edge', got)
        out.push(...got)
      } else if (uAnch || vAnch) {
        // Anchored at one end: divide the free stretch EVENLY from that
        // anchor. Starting one minimum-offset away and then marching at the
        // target puts a floor-width gap right beside an oversized one at
        // every corner where a wall meets a banned zone — the tops of a K, a
        // V, an N, which is where the eye lands first.
        const u2 = uAnch ? aArc : iv.u
        const v2 = vAnch ? rawEnd : iv.v
        if (v2 - u2 > 0.3) {
          const got = placeBetweenAnchors(
            path, u2, v2, minSp, pitch, idx, inside, bestR,
            chordLength(path, u2, v2, target),
          )
          dbg('edge', got)
          out.push(...got)
        }
      } else {
        const u = iv.u
        const v = iv.v
        if (v - u > 0.3) {
          const got = placeRun(path, u, v, pitch, idx, inside, target)
          dbg('edge', got)
          out.push(...got)
        }
      }
    }
  }
}

// Outline that understands stroke width: shape regions too narrow for stone
// rows on both walls render as a single centerline run (the single-line
// rhinestone lettering style); wide regions get true wall outlines.
export type OutlineStyle = 'auto' | 'walls' | 'centerline'

export function outlineOrSpine(
  contours: Pt[][], // source pieces; walls come from the MERGED outline below
  grid: Grid,
  holeMm: number,
  gapMm: number,
  idx: SpacingIndex,
  style: OutlineStyle = 'auto',
  wholeWord = false, // text: one narrow letter switches the whole word
  rhythmMm?: number, // design target spacing (center-to-center); pitch stays the legal floor
  uniformRhythm = false,
): Pt[] {
  debugStones.length = 0
  debugSpans.length = 0
  spinedWidths.length = 0
  capGaps.length = 0
  void contours
  const { bin, w, h, pxPerMm, padPx } = grid
  const pitch = holeMm + gapMm
  const rhythm = rhythmMm ?? pitch * 1.15
  const dt = distanceTransform(grid)
  const toMm = (p: Pt): Pt => ({ x: (p.x - padPx) / pxPerMm, y: (p.y - padPx) / pxPerMm })
  const { labels, count } = labelComponents(bin, w, h)
  const maxD = new Float32Array(count + 1)
  for (let i = 0; i < w * h; i++) if (labels[i] && dt[i] > maxD[labels[i]]) maxD[labels[i]] = dt[i]

  // which component does a contour bound?
  const labelOf = (c: Pt[]): number => {
    for (const v of [c[0], c[Math.floor(c.length / 2)]]) {
      const px = Math.round(v.x * pxPerMm + padPx)
      const py = Math.round(v.y * pxPerMm + padPx)
      for (let r = 0; r <= 3; r++)
        for (let dy = -r; dy <= r; dy++)
          for (let dx = -r; dx <= r; dx++) {
            const x = px + dx
            const y = py + dy
            if (x < 0 || y < 0 || x >= w || y >= h) continue
            if (labels[y * w + x]) return labels[y * w + x]
          }
    }
    return 0
  }

  // An outline follows the font lines; the centreline fallback fires when a
  // stroke can't carry two readable rows.
  void wholeWord
  void maxD
  // Judge a letter by its TYPICAL stroke width, not its fattest point. The
  // max distance-to-edge sits at a junction (where an E's stem meets an arm),
  // so using it declares the whole letter "wide" and leaves thin stems with
  // two wall rows crammed at the bare minimum. The median distance along the
  // medial axis is the real stroke half-width.
  const typicalHalf = ridgeWidthsByLabel(labels, count, dt, w, h)
  for (let lbl = 1; lbl <= count; lbl++) if (!typicalHalf[lbl]) typicalHalf[lbl] = maxD[lbl]
  // Two wall rows need room to READ as two rows. At ~1.05x pitch they are
  // legal but sit at the bare minimum — holes nearly touching, with a
  // fragile strip of template between them down the whole stroke. Below
  // 1.5x pitch a single centred spine is both cleaner and stronger.
  // Whole-letter narrowness is only an explicit choice now. Deciding it
  // automatically from ONE median stroke width per component cannot describe a
  // high-contrast face: Playfair's hairlines genuinely cannot hold two wall
  // rows while its stems easily can, and judging the letter as a whole drew
  // 51% of a word as skeleton centrelines. Thin PARTS are handled below.
  // STROKE-WIDTH MAP, shared by every pass below: for each material pixel,
  // the width of the stroke it belongs to (diameter of the largest inscribed
  // disk covering it).
  const needW = pitch * 1.1
  const wide = new Float32Array(w * h)
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i2 = y * w + x
      if (!labels[i2]) continue
      const dv = dt[i2]
      if (dv <= 0) continue
      if (
        !(dv >= dt[i2 - 1] && dv >= dt[i2 + 1] && dv >= dt[i2 - w] && dv >= dt[i2 + w] &&
          dv >= dt[i2 - w - 1] && dv >= dt[i2 - w + 1] &&
          dv >= dt[i2 + w - 1] && dv >= dt[i2 + w + 1])
      )
        continue
      // stamp radius is CAPPED: every width comparison in this function
      // saturates near ~needW, so stamping a 50mm blob's true inscribed disk
      // (hundreds of px) only burned time — widths clamp at the cap and the
      // classifications are identical. The cap scales with the pitch: the
      // widest comparison is needW * 1.6, which passes 14mm for SS34 or
      // Open/Scatter spacing, and a fixed cap there made every wide shape
      // look stroke-like.
      const dvc = Math.min(dv, Math.max(7, (needW * 1.6) / 2 + 1) * pxPerMm)
      const rr = dvc * dvc
      const val = (2 * dvc) / pxPerMm
      const r0 = Math.ceil(dvc)
      for (let yy = Math.max(0, y - r0); yy <= Math.min(h - 1, y + r0); yy++) {
        const dy2 = yy - y
        const sp2 = Math.floor(Math.sqrt(Math.max(0, rr - dy2 * dy2)))
        const row = yy * w
        for (let xx = Math.max(0, x - sp2); xx <= Math.min(w - 1, x + sp2); xx++)
          if (labels[row + xx] && wide[row + xx] < val) wide[row + xx] = val
      }
    }
  const isNarrow = (lbl: number) => style === 'centerline' && lbl > 0
  void typicalHalf

  const out: Pt[] = []
  const narrowLbls = new Set<number>()
  const wallContours: Pt[][] = []
  // ring bands (uniformly narrow closed loops with exactly two boundary
  // contours) get a VECTOR midline instead of a pixel skeleton — see below.
  // Open strokes (script letters: ONE boundary contour) get their midline
  // from the same vector: opposite sides of the contour paired point-by-
  // point. "Just follow the vector" — the drawn path, not a pixel skeleton.
  const bandRings: { outer: Pt[]; inner: Pt[] }[] = []
  const openBands: { contours: Pt[][]; medW: number; uniform?: boolean }[] = []
  const bandLbls = new Set<number>()
  // Walls are placed from the MERGED outline, not the source contours.
  //
  // A glyph is routinely drawn as overlapping pieces — this E is a C-shape
  // plus a separate rectangle for its middle arm. Corners created by the merge
  // belong to neither piece: the apex where the arm's top edge meets the stem's
  // inner edge exists only once they are unioned, so nothing anchored a stone
  // there and the row stepped 7.26mm across it against a 4.53mm rhythm. The
  // merged outline has those corners, and has no buried seams to mistake for
  // edges.
  const mergedOutline = marchingSquares(grid.bin, w, h).map((ct) =>
    ct.map((v) => ({ x: (v.x - padPx) / pxPerMm, y: (v.y - padPx) / pxPerMm })),
  )
  for (const c of mergedOutline) {
    // Drawing debris smaller than a stone — hand-drawn fonts carry sub-mm
    // specks — can't be represented by a stone; its "centered stone" was a
    // stray dot floating beside the letter.
    {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
      for (const p of c) {
        if (p.x < x0) x0 = p.x
        if (p.x > x1) x1 = p.x
        if (p.y < y0) y0 = p.y
        if (p.y > y1) y1 = p.y
      }
      if (x1 - x0 < holeMm && y1 - y0 < holeMm) continue
    }
    const lbl = labelOf(c)
    if (isNarrow(lbl)) narrowLbls.add(lbl)
    else wallContours.push(c)
  }
  // -------------------------------------------------------------------------
  // Detail lines: internal channels too narrow for rows on both walls render
  // as ONE stone row along the channel's medial line — the way condensed
  // M/W valleys, serif brackets, and script hairlines are done by hand.
  // Placed FIRST so walls re-space around them.
  // -------------------------------------------------------------------------
  let bannedTest: ((p: Pt) => boolean) | undefined
  if (style === 'auto') {
    const inv = new Uint8Array(w * h)
    for (let i = 0; i < w * h; i++) inv[i] = bin[i] ? 0 : 1
    const dtInv = distanceTransform({ bin: inv, w, h, pxPerMm, padPx })
    // candidate channels: any internal gap under ~1.95×pitch. Which ones
    // become detail lines is decided per channel from the gap PROFILE:
    // tapered wedges (M/W valleys) are lines end-to-end; parallel-walled
    // counters (E notches) keep their wall rows, which align naturally.
    // clamp channels to the glyph band: valleys that open at the baseline end
    // AT the baseline instead of wrapping through the sea to letter gaps.
    // Letter gaps themselves stay whole — flanked by two letters, rejected.
    let gy0 = h, gy1 = 0, gx0 = w, gx1 = 0
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        if (labels[y * w + x]) {
          if (y < gy0) gy0 = y
          if (y > gy1) gy1 = y
          if (x < gx0) gx0 = x
          if (x > gx1) gx1 = x
        }
    const tightMask = new Uint8Array(w * h)
    for (let y = gy0 + 1; y < gy1; y++)
      for (let x = gx0 + 1; x < gx1; x++) {
        const i = y * w + x
        tightMask[i] =
          inv[i] && dtInv[i] > 0.5 && (2 * dtInv[i]) / pxPerMm < pitch * 1.95 ? 1 : 0
      }
    // A COUNTER IS A HOLE — outline it, never thread it. The detail-line
    // machinery exists for a narrow channel that opens outward (an E's notch
    // between its arms). An enclosed counter is not that: putting a centre
    // line through it drops stones inside the hole, which is what filled the
    // middle of a lowercase e. Flood the outside; whatever the flood cannot
    // reach is a counter.
    const reachable = new Uint8Array(w * h)
    {
      const stack: number[] = []
      const push = (i: number) => {
        if (!reachable[i] && inv[i]) {
          reachable[i] = 1
          stack.push(i)
        }
      }
      for (let x = 0; x < w; x++) {
        push(x)
        push((h - 1) * w + x)
      }
      for (let y = 0; y < h; y++) {
        push(y * w)
        push(y * w + w - 1)
      }
      while (stack.length) {
        const i = stack.pop() as number
        const x = i % w
        if (x > 0) push(i - 1)
        if (x < w - 1) push(i + 1)
        if (i >= w) push(i - w)
        if (i < w * (h - 1)) push(i + w)
      }
    }
    const ch = labelComponents(tightMask, w, h)
    if (ch.count) {
      // one pass: which letter(s) flank each channel + px membership
      const flank = new Int32Array(ch.count + 1)
      const multi = new Uint8Array(ch.count + 1)
      const members = new Map<number, number[]>()
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const i = y * w + x
          const l = ch.labels[i]
          if (!l) continue
          const arr = members.get(l)
          if (arr) arr.push(i)
          else members.set(l, [i])
          for (let dy2 = -1; dy2 <= 1; dy2++)
            for (let dx2 = -1; dx2 <= 1; dx2++) {
              if (!dx2 && !dy2) continue
              const sl = labels[(y + dy2) * w + (x + dx2)]
              if (!sl) continue
              if (!flank[l]) flank[l] = sl
              else if (sl !== flank[l]) multi[l] = 1
            }
        }
      }
      const chMask = new Uint8Array(w * h)
      const acceptedMask = new Uint8Array(w * h)
      let anyAccepted = false
      const SC_DBG = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.SC_DBG
      for (const [lbl, px] of members) {
        if (SC_DBG) {
          let sx = 0, sy = 0
          for (const i of px) { sx += i % w; sy += (i / w) | 0 }
          console.error(`ch lbl=${lbl} px=${px.length} multi=${multi[lbl]} flank=${flank[lbl]} centre=(${(sx / px.length / pxPerMm).toFixed(1)},${(sy / px.length / pxPerMm).toFixed(1)})`)
        }
        // a detail line lives INSIDE one letter; letter-to-letter gaps have
        // two flanking letters and are left alone
        if (multi[lbl] || !flank[lbl] || px.length < 6) continue
        // enclosed by the letter on every side: a counter, so leave it to the
        // wall placer to outline
        if (!px.some((i) => reachable[i])) continue
        // reject clamp-border corner pockets: a REAL valley touching the
        // border (M baseline mouth) has letter on BOTH sides along it; the
        // pocket outside a rounded corner has letter on one side only
        // Judge by PROPORTION, not a single-pixel veto. One border pixel
        // whose scan happens to miss the letter condemned the whole channel,
        // which is why every wedge in KEVIN was rejected and its two walls
        // both got stoned into a zigzag.
        let borderPx = 0
        let openPx = 0
        for (const i of px) {
          const x = i % w
          const y = (i / w) | 0
          let dirs: [number, number][] | null = null
          if (y <= gy0 + 1 || y >= gy1 - 1) dirs = [[1, 0], [-1, 0]]
          else if (x <= gx0 + 1 || x >= gx1 - 1) dirs = [[0, 1], [0, -1]]
          if (!dirs) continue
          borderPx++
          const reach = Math.ceil(2 * dtInv[i]) + 6
          let both = true
          for (const [dx2, dy2] of dirs) {
            let found = false
            for (let k = 1; k <= reach; k++) {
              const nx = x + dx2 * k
              const ny = y + dy2 * k
              if (nx < 0 || ny < 0 || nx >= w || ny >= h) break
              if (labels[ny * w + nx]) { found = true; break }
            }
            if (!found) { both = false; break }
          }
          if (!both) openPx++
        }
        // ALL one-sided, not ANY. A real valley touching the border has letter
        // on both sides of it SOMEWHERE along its length; the pocket outside a
        // rounded corner never does. Rejecting on any single one-sided pixel
        // condemned every wedge in a K, V or N — both walls then got stoned
        // and their stones interleaved into a zigzag down the taper.
        if (SC_DBG) console.error(`  border=${borderPx} open=${openPx}`)
        if (borderPx && openPx === borderPx) continue
        chMask.fill(0)
        for (const i of px) chMask[i] = 1
        const skel = skeletonize(chMask, w, h)
        // gap profile measured along the CENTERLINE (skeleton) — wall-hugging
        // pixels always read near zero and would fake a taper. Uniformly thin
        // OR strongly tapered => line; constant medium width (parallel
        // counter like an E notch or G counter) => leave walls alone.
        const gaps: number[] = []
        for (let i = 0; i < w * h; i++) if (skel[i]) gaps.push((2 * dtInv[i]) / pxPerMm)
        if (gaps.length < 3) continue
        gaps.sort((g1, g2) => g1 - g2)
        const g50 = gaps[Math.floor(0.5 * (gaps.length - 1))]
        const g90 = gaps[Math.floor(0.9 * (gaps.length - 1))]
        const thin = g90 < pitch * 1.3
        const wedge = g50 < pitch * 1.1 && g90 >= pitch * 1.3
        if (SC_DBG) console.error(`  g50=${g50.toFixed(2)} g90=${g90.toFixed(2)} thin=${thin} wedge=${wedge}`)
        if (!thin && !wedge) continue
        // A detail line threads BETWEEN material: along its skeleton the
        // letter must flank it on BOTH sides for most of its length (an M
        // valley left/right, an E notch above/below). The thin background
        // band that wraps AROUND a short glyph (lowercase o mid-word never
        // reaches the clamp border, so the corner-pocket test can't see it)
        // fools every 1-D width metric, but material only ever sits on its
        // inner side — reject it here, not by luck of where the trace broke.
        {
          let skN = 0
          let bilat = 0
          for (let y = 1; y < h - 1; y++)
            for (let x = 1; x < w - 1; x++) {
              const i = y * w + x
              if (!skel[i]) continue
              skN++
              const reach = Math.ceil(2 * dtInv[i]) + 6
              let ok = false
              for (const [dx2, dy2] of [[1, 0], [0, 1], [1, 1], [1, -1]] as const) {
                let a = false
                let b = false
                for (let k = 1; k <= reach && !(a && b); k++) {
                  const x1 = x + dx2 * k, y1 = y + dy2 * k
                  const x2 = x - dx2 * k, y2 = y - dy2 * k
                  if (!a && x1 >= 0 && y1 >= 0 && x1 < w && y1 < h && labels[y1 * w + x1]) a = true
                  if (!b && x2 >= 0 && y2 >= 0 && x2 < w && y2 < h && labels[y2 * w + x2]) b = true
                }
                if (a && b) {
                  ok = true
                  break
                }
              }
              if (ok) bilat++
            }
          if (SC_DBG) console.error(`  skN=${skN} bilat=${bilat} frac=${(bilat / Math.max(1, skN)).toFixed(2)}`)
          if (bilat < skN * 0.5) continue
        }
        // a detail line must be LINE-shaped: much longer than wide. Square-ish
        // pockets (E notches) have X-shaped spur skeletons that fake both
        // thinness and taper — elongation is the unfakeable test.
        {
          const probe = traceSkeleton(skel, w, h)
            .map((p) => smoothPath(p).map(toMm))
            .sort((p1, p2) => p2.length - p1.length)[0]
          if (!probe) continue
          let arcLen = 0
          for (let k = 1; k < probe.length; k++)
            arcLen += Math.hypot(probe[k].x - probe[k - 1].x, probe[k].y - probe[k - 1].y)
          // CHORD, not arc: an X-shaped pocket skeleton traced through its
          // junctions has a long arc but a short end-to-end chord. A true
          // detail line is long end-to-end AND reasonably straight.
          const chord = Math.hypot(
            probe[probe.length - 1].x - probe[0].x,
            probe[probe.length - 1].y - probe[0].y,
          )
          // Measure a WEDGE against its median width, not its widest. g90 of a
          // taper is its mouth, so a V's or K's inner notch has to be absurdly
          // long to clear the bar — it gets rejected, both its walls get
          // stoned, and where they converge the stones interleave into a
          // zigzag instead of running down the middle.
          if (SC_DBG) console.error(`  chord=${chord.toFixed(1)} arc=${arcLen.toFixed(1)} ratio=${(chord / arcLen).toFixed(2)} -> ${chord < Math.max(2.2 * (wedge ? g50 : g90), pitch * 1.1) || (arcLen > 0 && chord / arcLen < 0.65) ? 'REJECT' : 'ACCEPT'}`)
          if (chord < Math.max(2.2 * (wedge ? g50 : g90), pitch * 1.1)) continue
          if (arcLen > 0 && chord / arcLen < 0.65) continue
        }
        // pixel skeletons of tapered slivers staircase — near-straight lines
        // snap to their chord so the stone row runs true
        const straighten = (p: Pt[]): Pt[] => {
          if (p.length < 3) return p
          const a = p[0]
          const b = p[p.length - 1]
          const L = Math.hypot(b.x - a.x, b.y - a.y)
          if (L < 1) return p
          let maxDev = 0
          for (const q of p) {
            const d = Math.abs((b.x - a.x) * (a.y - q.y) - (a.x - q.x) * (b.y - a.y)) / L
            if (d > maxDev) maxDev = d
          }
          return maxDev < Math.max(1.3, L * 0.07) ? [a, b] : p
        }
        const paths = traceSkeleton(skel, w, h)
          .map((p) => straighten(smoothPath(p, 4).map(toMm)))
          .sort((a, b) => b.length - a.length)
        let placedAny = false
        for (const p of paths) {
          let len = 0
          for (let k = 1; k < p.length; k++) len += Math.hypot(p[k].x - p[k - 1].x, p[k].y - p[k - 1].y)
          if (len < pitch * 1.1) continue // concave-corner slivers aren't detail lines
          // one primary line per channel; skeleton branch stubs (Y-forks at
          // wedge mouths) only qualify if they're substantial lines themselves
          if (placedAny && len < pitch * 2.2) continue
          const got = placeOpenEven(p, pitch, idx, rhythm)
          dbg('line', got)
          out.push(...got)
          if (got.length) placedAny = true
        }
        if (placedAny) {
          anyAccepted = true
          for (const i of px) acceptedMask[i] = 1
        }
      }
      // walls are BANNED near detail lines — they end cleanly at the zone
      // edge instead of interleaving zigzag stones between line stones
      if (anyAccepted) {
        const inv2 = new Uint8Array(w * h)
        for (let i = 0; i < w * h; i++) inv2[i] = acceptedMask[i] ? 0 : 1
        const dtToLine = distanceTransform({ bin: inv2, w, h, pxPerMm, padPx })
        const rBan = Math.min(rhythm, pitch * 1.5) * 0.55 * pxPerMm
        bannedTest = (p: Pt): boolean => {
          const px2 = Math.round(p.x * pxPerMm + padPx)
          const py2 = Math.round(p.y * pxPerMm + padPx)
          if (px2 < 0 || py2 < 0 || px2 >= w || py2 >= h) return false
          return dtToLine[py2 * w + px2] < rBan
        }
      }
    }
  }

  // THIN PARTS GET A CENTRE LINE; the rest of the letter keeps its walls.
  //
  // Two wall rows need the stroke wide enough that a stone on one wall clears a
  // stone on the other: their centres sit (W - hole - 0.2) apart and that has
  // to reach the rhythm. Below it the walls collide and the stroke fills with
  // interleaved junk. Decided per PART, because a serif letter is thin and
  // thick at once.
  const spinedMask = new Uint8Array(w * h)
  {
    // Spine only where two rows CANNOT fit, not merely where they would be
    // tighter than the rhythm. Wall stones sit centred ON the contour line,
    // so rows on a W-wide stroke are W apart — W only has to clear the
    // spacing floor (with a little slack so directly-opposed stones don't
    // land at the bare minimum and zigzag). The old formula added the hole
    // width on top, as if rows were inset inside the stroke; that judged the
    // 7.6mm bar of a Google Sans G "too thin", banned its walls, and walked
    // two skeleton stones diagonally through it while its top edge sat bare
    // for 19mm.
    const thin = new Uint8Array(w * h)
    for (let i2 = 0; i2 < w * h; i2++)
      thin[i2] = labels[i2] && wide[i2] > 0 && wide[i2] < needW ? 1 : 0
    // ABSORB SMALL WALL ISLANDS. A serif flare at the tip of a hairline arm
    // measures just over the two-row threshold, so a few square mm of "wall
    // zone" sits inside line territory — and both machineries plant stones
    // in it, which knots (Playfair E arms). A wall region has to be big
    // enough to hold an actual wall RUN; smaller islands adjacent to thin
    // material are traced by the line that runs through them.
    {
      const notThin = new Uint8Array(w * h)
      for (let i2 = 0; i2 < w * h; i2++) notThin[i2] = labels[i2] && !thin[i2] ? 1 : 0
      const wi = labelComponents(notThin, w, h)
      if (wi.count) {
        const areaW = new Int32Array(wi.count + 1)
        const touchThin = new Uint8Array(wi.count + 1)
        for (let y2 = 1; y2 < h - 1; y2++)
          for (let x2 = 1; x2 < w - 1; x2++) {
            const i2 = y2 * w + x2
            const lb = wi.labels[i2]
            if (!lb) continue
            areaW[lb]++
            if (thin[i2 - 1] || thin[i2 + 1] || thin[i2 - w] || thin[i2 + w]) touchThin[lb] = 1
          }
        const minIsland = (pitch * pxPerMm) ** 2 * 1.8
        for (let i2 = 0; i2 < w * h; i2++) {
          const lb = wi.labels[i2]
          if (lb && touchThin[lb] && areaW[lb] < minIsland) thin[i2] = 1
        }
      }
    }
    // A BAND-LIKE component — a double-outline font's ring, uniformly narrow
    // the whole way round — is spined as a WHOLE. Judged in thin patches, the
    // stretches of a hand-drawn ring that bulge past the threshold kept
    // their walls while the rest went to a centre line, and the row wove
    // between the two treatments. Uniformity is the test: a serif letter
    // mixes hairlines with wide stems (p90 far above the median) and is
    // untouched, keeping the per-part behaviour it was tuned for.
    {
      // one pass collects widths AND member pixels per component; every
      // per-label loop below iterates members, never the whole grid
      const wsBy = new Map<number, number[]>()
      const lblMem = new Map<number, number[]>()
      for (let i2 = 0; i2 < w * h; i2++)
        if (labels[i2]) {
          let m2 = lblMem.get(labels[i2])
          if (!m2) lblMem.set(labels[i2], (m2 = []))
          m2.push(i2)
          if (wide[i2] > 0) {
            let a = wsBy.get(labels[i2])
            if (!a) wsBy.set(labels[i2], (a = []))
            a.push(wide[i2])
          }
        }
      const lblMask = new Uint8Array(w * h)
      for (const [lbl, ws] of wsBy) {
        ws.sort((a, b) => a - b)
        const med = ws[Math.floor(ws.length / 2)]
        const p90 = ws[Math.floor(ws.length * 0.9)]
        // MONOLINE POLICY: a component whose stroke width is UNIFORM and
        // under 1.5×pitch is a monoline script stroke — it runs as ONE
        // line for its whole length. Judged per stretch it flickered
        // walls/spine as the width wobbled around the bar (Doc, Dancing
        // Script, 2026-10-25); the long-standing law says demote to
        // centreline below 1.5×pitch, judged by the MEDIAN. Uniformity is
        // judged at the 75th percentile: the top decile is junction
        // inflation (a t-bar crossing its stem doubles the local width),
        // and p90 left every crossed glyph in the old mixed machinery.
        const p75 = ws[Math.floor(ws.length * 0.75)]
        const monoline = p75 < med * 1.3 && med < pitch * 1.5
        const ODBG = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.SC_DBG
        if (ODBG) console.error(`comp lbl=${lbl} px=${ws.length} med=${med.toFixed(2)} p75=${p75.toFixed(2)} p90=${p90.toFixed(2)} needW=${needW.toFixed(2)} monoline=${monoline}`)
        if (!(med < needW && p90 < needW * 1.4) && !monoline) continue
        // a RING band — closed loop, exactly two boundary contours — gets
        // its midline from the smooth vector contours (below), which keeps
        // corners crisp and rows even; a pixel skeleton of a hand-drawn
        // band wiggles with every bump of the drawn edge. Anything else
        // falls back to the skeleton spine. Trace THIS component's own
        // boundary for the test — attributing shared merged-outline
        // contours to components sampled the wrong label near junctions.
        const mem2 = lblMem.get(lbl) ?? []
        for (const i2 of mem2) lblMask[i2] = 1
        const bc = marchingSquares(lblMask, w, h)
          .map((ct) => ct.map((v) => ({ x: (v.x - padPx) / pxPerMm, y: (v.y - padPx) / pxPerMm })))
          .filter((ct) => {
            let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
            for (const p of ct) {
              if (p.x < x0) x0 = p.x
              if (p.x > x1) x1 = p.x
              if (p.y < y0) y0 = p.y
              if (p.y > y1) y1 = p.y
            }
            return x1 - x0 >= holeMm || y1 - y0 >= holeMm
          })
        // a true RING is two comparable contours that run PARALLEL a band
        // apart the whole way round. Length ratio alone let a cursive word
        // (big outer + one loop counter, ratio 0.33) classify as a ring and
        // pair its entire outer against that single counter — the midline
        // cut through empty counters and corner/edge stones followed it
        // 2-6mm off the vector on every script loop.
        const bandParallel = (): boolean => {
          if (bc.length !== 2) return false
          const [A, B] = bc
          const ds: number[] = []
          for (let k = 0; k < A.length; k += Math.max(1, Math.floor(A.length / 48))) {
            const p = A[k]
            let bd = Infinity
            for (let j = 0; j < B.length; j += 2) {
              const q = B[j]
              const dd = (q.x - p.x) ** 2 + (q.y - p.y) ** 2
              if (dd < bd) bd = dd
            }
            ds.push(Math.sqrt(bd))
          }
          ds.sort((x, y) => x - y)
          return ds[Math.floor(ds.length * 0.9)] <= needW * 1.3
        }
        if (bc.length === 2 && Math.min(bc[0].length, bc[1].length) >= Math.max(bc[0].length, bc[1].length) * 0.25 && bandParallel()) {
          const [a, b] = bc
          bandRings.push(a.length >= b.length ? { outer: a, inner: b } : { outer: b, inner: a })
          bandLbls.add(lbl)
          // midline replaces both walls AND the skeleton spine for this ring
          for (const i2 of mem2) {
            spinedMask[i2] = 1
            thin[i2] = 0
          }
        } else if (med < needW * 0.85 || monoline) {
          // a narrow STROKE follows its vector — open paths, loops and
          // counters together. The WHOLE component is offered to the
          // pairing pass. For MODULATED faces the single-line-vs-walls
          // decision is made PER PAIR by local width (a cursive capital
          // wide enough for two rows keeps its walls while its connected
          // lowercase runs as a single line); a monoline band skips that
          // veto and lines end to end. Only midpoints that actually land
          // mask out walls, so the component's contours stay in the wall
          // list.
          openBands.push({ contours: bc, medW: med, uniform: monoline })
          for (const i2 of mem2) thin[i2] = 0
          // a monoline band is a LINE drawing: its wall contours place
          // nothing at all — corner anchors at crossing notches and taper
          // stones were the junction clumps. Coherence beats coverage.
          if (monoline) bandLbls.add(lbl)
        } else {
          for (const i2 of mem2) thin[i2] = 1
        }
        // clear the shared mask for the next label
        for (const i2 of mem2) lblMask[i2] = 0
      }
    }
    const tp = labelComponents(thin, w, h)
    if (tp.count) {
      const area = new Int32Array(tp.count + 1)
      for (let i2 = 0; i2 < w * h; i2++) if (tp.labels[i2]) area[tp.labels[i2]]++
      const minArea = (rhythm * pxPerMm) ** 2 * 0.5
      const part = new Uint8Array(w * h)
      for (let r2 = 1; r2 <= tp.count; r2++) {
        if (area[r2] < minArea) continue
        for (let i2 = 0; i2 < w * h; i2++) part[i2] = tp.labels[i2] === r2 ? 1 : 0
        // the part's typical stroke width, BEFORE placing — the spine keeps
        // or drops stones against it
        let medianW = 0
        {
          const ws: number[] = []
          for (let i2 = 0; i2 < w * h; i2++) if (part[i2] && wide[i2] > 0) ws.push(wide[i2])
          if (ws.length) {
            ws.sort((a, b) => a - b)
            medianW = ws[Math.floor(ws.length / 2)]
          }
        }
        const skel = skeletonize(part, w, h)
        // Heavy smoothing: the skeleton of a hand-drawn band wiggles with
        // every bump of the drawn edge, and a stone row amplifies each
        // wiggle into a visible jog. Stones only need the line's SHAPE.
        const paths = traceSkeleton(skel, w, h)
          .map((p) => smoothPath(p, 7).map(toMm))
          .sort((a, b) => b.length - a.length)
        let placedAny = false
        for (const pth of paths) {
          let len = 0
          for (let k = 1; k < pth.length; k++)
            len += Math.hypot(pth[k].x - pth[k - 1].x, pth[k].y - pth[k - 1].y)
          // a spine is a LINE; skeleton spurs at junctions are not — and once
          // a primary line is down, a secondary branch has to be substantial
          // to join it (junction stubs jumbled the middle of a G)
          if (len < rhythm * 1.6) continue
          if (placedAny && len < rhythm * 2.4) continue
          // A skeleton runs out to the boundary at a stroke's end, so its last
          // stones land ON the edge — half the stone hanging off the letter.
          // Trim those by judging depth against the PART'S OWN width, not the
          // stone's. Requiring the hole to sit fully in material (hole/2)
          // disqualified every stone on a band narrower than the hole — a
          // ClubSport ring is ~1.7mm against a 3.4mm hole — so the spine
          // half-placed, walls filled the rest, and the row wove drunkenly
          // between the band's two edges. The template is a full sheet: a
          // hole wider than the band is structurally fine and reads as the
          // band's line. A stone centred on the band has dt ≈ half the
          // band width; one sliding off a tip reads far below that.
          const minDeep = Math.min(holeMm / 2 + 0.1, Math.max(0.3, medianW * 0.35))
          const deep = (q: Pt) => {
            const xi = Math.round(q.x * pxPerMm + padPx)
            const yi = Math.round(q.y * pxPerMm + padPx)
            if (xi < 0 || yi < 0 || xi >= w || yi >= h) return false
            return dt[yi * w + xi] / pxPerMm >= minDeep
          }
          const got = placeOpenEven(pth, pitch, idx, rhythm).filter((q) => {
            if (!deep(q)) {
              idx.remove(q)
              return false
            }
            // where two spine paths meet (a bar joining a ring), stones from
            // different paths crowd at the legal floor and read as a clump —
            // hold FOREIGN stones to near the rhythm. Own-row neighbours sit
            // at the rhythm and pass.
            const tooClose = idx
              .within(q, rhythm * 0.85)
              .some((o) => Math.hypot(o.x - q.x, o.y - q.y) > 1e-9)
            if (tooClose) {
              idx.remove(q)
              return false
            }
            return true
          })
          // TIGHTEN THE ROW. Obstacle-dodging and skeleton seams leave the
          // odd stone a fraction off the line of its neighbours, which the
          // eye picks out instantly. Snap those back onto the chord through
          // their neighbours. Only SMALL offsets qualify: a real corner
          // stone sits far off its neighbours' chord and must stay put.
          for (let pass = 0; pass < 2; pass++)
            for (let i = 1; i < got.length - 1; i++) {
              const a = got[i - 1]
              const b = got[i + 1]
              const q = got[i]
              const dx = b.x - a.x
              const dy = b.y - a.y
              const L2 = dx * dx + dy * dy
              if (L2 < 1e-9) continue
              const t = ((q.x - a.x) * dx + (q.y - a.y) * dy) / L2
              const f = { x: a.x + t * dx, y: a.y + t * dy }
              const off = Math.hypot(f.x - q.x, f.y - q.y)
              if (off < 0.25 || off > 1.2) continue
              if (!deep(f)) continue
              idx.remove(q)
              if (idx.canPlace(f)) {
                q.x = f.x
                q.y = f.y
              }
              idx.add(q)
            }
          if (got.length) {
            dbg('partspine', got)
            out.push(...got)
            placedAny = true
          }
        }
        if (placedAny) {
          for (let i2 = 0; i2 < w * h; i2++) if (part[i2]) spinedMask[i2] = 1
          if (medianW > 0) spinedWidths.push(medianW)
        }
      }
    }
  }
  {
    const prev = bannedTest
    const inSpined = (p: Pt): boolean => {
      const px2 = Math.round(p.x * pxPerMm + padPx)
      const py2 = Math.round(p.y * pxPerMm + padPx)
      // 3×3 neighborhood: a contour vertex rounds to either side of the
      // boundary pixel, and a miss let wall stones back onto spined bands
      for (let dy2 = -1; dy2 <= 1; dy2++)
        for (let dx2 = -1; dx2 <= 1; dx2++) {
          const x2 = px2 + dx2
          const y2 = py2 + dy2
          if (x2 < 0 || y2 < 0 || x2 >= w || y2 >= h) continue
          if (spinedMask[y2 * w + x2] === 1) return true
        }
      return false
    }
    bannedTest = prev ? (p: Pt) => prev(p) || inSpined(p) : inSpined
  }

  // interior test for the dip-inward fallback: hole must stay in material
  const insideTest = (p: Pt): boolean => {
    const px = Math.round(p.x * pxPerMm + padPx)
    const py = Math.round(p.y * pxPerMm + padPx)
    if (px < 0 || py < 0 || px >= w || py >= h) return false
    return dt[py * w + px] / pxPerMm >= holeMm / 2 + 0.1
  }
  // BAND MIDLINES — placed before walls so walls re-space around them.
  // The midline is the midpoint locus between the ring's two vector
  // contours, lightly smoothed, then run through the SAME corner-anchored
  // placement as an ordinary outline: corners stay crisp and the beat is
  // harmonized, neither of which a pixel-skeleton spine could give.
  for (const ring of bandRings) {
    // CONTINUITY-CONSTRAINED pairing. Global nearest-point pairing jumps the
    // counter at a loop's neck — a point on the outer contour is spatially
    // closest to the inner contour's FAR side, the midpoint lands mid-void,
    // and corner/edge stones followed it 2-6mm off the vector (every script
    // loop: Allura/Sacramento/Pinyon l and e). Anchor at the most
    // unambiguous pair, then walk the ring keeping the partner index LOCAL,
    // so the pairing can only travel around the band, never across it.
    const inN = ring.inner.length
    const nearestTo = (p: Pt): { j: number; d2: number } => {
      let bj = 0, bd = Infinity
      for (let j = 0; j < inN; j++) {
        const q = ring.inner[j]
        const dd = (q.x - p.x) * (q.x - p.x) + (q.y - p.y) * (q.y - p.y)
        if (dd < bd) { bd = dd; bj = j }
      }
      return { j: bj, d2: bd }
    }
    let anchor = 0
    let anchorHit = { j: 0, d2: Infinity }
    const aStep = Math.max(1, Math.floor(ring.outer.length / 64))
    for (let i = 0; i < ring.outer.length; i += aStep) {
      const hit = nearestTo(ring.outer[i])
      if (hit.d2 < anchorHit.d2) { anchorHit = hit; anchor = i }
    }
    const W = Math.max(6, Math.round(inN * 0.08))
    const mid: Pt[] = new Array(ring.outer.length)
    let jPrev = anchorHit.j
    for (let step = 0; step < ring.outer.length; step++) {
      const i = (anchor + step) % ring.outer.length
      const p = ring.outer[i]
      let bj = jPrev, bd = Infinity
      for (let o = -W; o <= W; o++) {
        const j = ((jPrev + o) % inN + inN) % inN
        const q = ring.inner[j]
        const dd = (q.x - p.x) * (q.x - p.x) + (q.y - p.y) * (q.y - p.y)
        if (dd < bd) { bd = dd; bj = j }
      }
      jPrev = bj
      const q = ring.inner[bj]
      mid[i] = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }
    }
    for (let pass = 0; pass < 2; pass++) {
      const n = mid.length
      const sm = mid.map((p, i) => ({
        x: (mid[(i + n - 1) % n].x + 2 * p.x + mid[(i + 1) % n].x) / 4,
        y: (mid[(i + n - 1) % n].y + 2 * p.y + mid[(i + 1) % n].y) / 4,
      }))
      mid.splice(0, n, ...sm)
    }
    const info = analyzeContour(simplifyContour(mid, holeMm / 6), pitch, rhythm)
    placeContourCorners(info, pitch, idx, out, undefined, rhythm)
    placeContourEdges(info, pitch, idx, out, insideTest, undefined, rhythm, uniformRhythm)
  }
  // OPEN-BAND MIDLINES — script strokes trace their own vector. The single
  // boundary contour runs up one side of the stroke and back down the
  // other; pairing each sample with its nearest opposite-side partner (far
  // in arc, near in space) puts the midpoint on the stroke's centreline.
  // Chaining the midpoint cloud rebuilds the drawn path — smooth, because
  // the source is the font's vectors, not pixels.
  for (const band of openBands) {
    // resample EVERY contour of the component at ~0.6mm; a sample knows
    // which contour it came from and its arc position on it. The opposite
    // side of a stroke can be the same contour (an open stroke folds back)
    // or a different one (a loop's counter) — both pair the same way.
    const pts: Pt[] = []
    const cid: number[] = []
    const arcs: number[] = []
    const totals: number[] = []
    for (let ci = 0; ci < band.contours.length; ci++) {
      const src = band.contours[ci]
      let arc = 0
      for (let k = 0; k < src.length; k++) {
        const a = src[k]
        const b = src[(k + 1) % src.length]
        const L = Math.hypot(b.x - a.x, b.y - a.y)
        const steps = Math.max(1, Math.round(L / 0.6))
        for (let s = 0; s < steps; s++) {
          pts.push({ x: a.x + ((b.x - a.x) * s) / steps, y: a.y + ((b.y - a.y) * s) / steps })
          cid.push(ci)
          arcs.push(arc + (L * s) / steps)
        }
        arc += L
      }
      totals[ci] = arc
    }
    const n = pts.length
    if (n < 8) continue
    // At a 180° fold — a crown, a stroke END — the true opposite-side
    // partner is CLOSE in arc (≈ π·w/2), and the 2.2×w floor rejected it:
    // crowns and tips got no midline, and taper/wall stones filled the gap
    // off-line. The midpoint depth test below already rejects same-side
    // neighbour pairs (their midpoint sits on the edge), so a uniform
    // monoline band can pair right around its folds.
    const minArc = Math.max(3, band.medW * (band.uniform ? 1.05 : 2.2))
    // opposite-side pairing -> midpoint cloud (deduped on a 0.4mm grid).
    // Pairs beyond medW*1.8 are rejected below anyway, so the partner search
    // only needs a spatial hash within that radius — the all-pairs scan was
    // the hottest loop in the whole pipeline on long cursive words.
    const maxPair = band.medW * 1.8
    const cell = Math.max(1, maxPair)
    const buckets = new Map<string, number[]>()
    for (let j = 0; j < n; j++) {
      const key = `${Math.floor(pts[j].x / cell)},${Math.floor(pts[j].y / cell)}`
      let b = buckets.get(key)
      if (!b) buckets.set(key, (b = []))
      b.push(j)
    }
    const cloudKeys = new Set<string>()
    const cloud: Pt[] = []
    for (let i = 0; i < n; i++) {
      let bj = -1
      let bd = maxPair * maxPair
      const cx0 = Math.floor(pts[i].x / cell)
      const cy0 = Math.floor(pts[i].y / cell)
      for (let gy = cy0 - 1; gy <= cy0 + 1; gy++)
        for (let gx = cx0 - 1; gx <= cx0 + 1; gx++) {
          const b = buckets.get(`${gx},${gy}`)
          if (!b) continue
          for (const j of b) {
            if (j === i) continue
            if (cid[j] === cid[i]) {
              let arc = Math.abs(arcs[j] - arcs[i])
              arc = Math.min(arc, totals[cid[i]] - arc)
              if (arc < minArc) continue
            }
            const dd = (pts[j].x - pts[i].x) ** 2 + (pts[j].y - pts[i].y) ** 2
            // the floor must apply DURING selection: a same-side neighbour
            // slightly closer than the true cross partner would win the
            // nearest-pick, fail the depth veto, and leave the sample with
            // no midpoint at all — whole stretches lost their line that way
            if (band.uniform && dd < (band.medW * 0.55) ** 2) continue
            if (dd < bd) {
              bd = dd
              bj = j
            }
          }
        }
      if (bj < 0) continue
      // a true opposite partner sits about a stroke-width away; a far-off
      // "nearest" means i is at a tip or junction mouth — skip it
      if (Math.sqrt(bd) > band.medW * 1.8) continue
      // ...and no closer than about half a stroke-width: with the fold-
      // friendly arc floor, same-side neighbours on a tight inner curve
      // can pair and drop false midpoints just inside the concave edge.
      if (band.uniform && Math.sqrt(bd) < band.medW * 0.55) continue
      // PER-PAIR width decision: wide enough here for two wall rows means
      // NO midpoint — the walls keep this stretch (a cursive capital joined
      // to a thin lowercase was getting a midline plus rescue rows).
      // A uniform monoline band skips the veto: one line, end to end.
      if (!band.uniform && Math.sqrt(bd) >= needW * 0.85) continue
      const m = { x: (pts[i].x + pts[bj].x) / 2, y: (pts[i].y + pts[bj].y) / 2 }
      // and the midpoint of a TRUE pair sits at the stroke's centre — about
      // half the pair distance deep. A false pair across a junction's
      // diagonal has a shallow midpoint; keeping those made limb lines
      // zigzag between edges.
      {
        const xi = Math.round(m.x * pxPerMm + padPx)
        const yi = Math.round(m.y * pxPerMm + padPx)
        if (xi < 0 || yi < 0 || xi >= w || yi >= h) continue
        // a true cross-stroke midpoint sits at the centre, ≈ half the pair
        // distance deep. Uniform bands demand nearly that: with the fold-
        // friendly arc floor, a same-side pair on a concave stretch has a
        // shallower midpoint and must not seed a line off the vector.
        if (dt[yi * w + xi] / pxPerMm < Math.sqrt(bd) * (band.uniform ? 0.44 : 0.33)) continue
      }
      const key = `${Math.round(m.x / 0.4)},${Math.round(m.y / 0.4)}`
      if (cloudKeys.has(key)) continue
      cloudKeys.add(key)
      // band width rides along so the mask can be painted LATER, only along
      // chains that actually place stones — painting here banned walls on
      // stretches whose chain was then dropped, leaving them bare (the crest
      // of a script o: no wall, no line, a hole in the lettering)
      cloud.push({ x: m.x, y: m.y, bw: Math.sqrt(bd) } as Pt)
    }
    // greedy-chain the cloud into open polylines
    const used = new Uint8Array(cloud.length)
    const chains: Pt[][] = []
    for (let seed = 0; seed < cloud.length; seed++) {
      if (used[seed]) continue
      used[seed] = 1
      const chain = [cloud[seed]]
      for (const dir of [1, -1]) {
        void dir
        for (;;) {
          const tip = dir === 1 ? chain[chain.length - 1] : chain[0]
          let bi = -1
          let bd2 = 1.44 // (1.2mm)^2 max link
          for (let c2 = 0; c2 < cloud.length; c2++) {
            if (used[c2]) continue
            const dd = (cloud[c2].x - tip.x) ** 2 + (cloud[c2].y - tip.y) ** 2
            if (dd < bd2) {
              bd2 = dd
              bi = c2
            }
          }
          if (bi < 0) break
          used[bi] = 1
          if (dir === 1) chain.push(cloud[bi])
          else chain.unshift(cloud[bi])
        }
      }
      // a 2-point chain is a real (short) stroke arm on a uniform band —
      // a t-bar's left arm holds one or two stones and deserves them
      if (chain.length >= (band.uniform ? 2 : 3)) chains.push(chain)
    }
    // SPLICE chains whose ends nearly meet — a crossing or joint breaks the
    // chain there, and an unspliced break becomes a gap in the bead line
    for (let merged = true; merged; ) {
      merged = false
      outer: for (let a2 = 0; a2 < chains.length; a2++)
        for (let b2 = a2 + 1; b2 < chains.length; b2++) {
          const A = chains[a2]
          const B = chains[b2]
          const ends = [
            [A[A.length - 1], B[0], 0],
            [A[A.length - 1], B[B.length - 1], 1],
            [A[0], B[0], 2],
            [A[0], B[B.length - 1], 3],
          ] as [Pt, Pt, number][]
          // outward unit vector at a chain end — where the line is heading
          const outward = (c: Pt[], tail: boolean): Pt => {
            const n3 = c.length
            const a3 = tail ? c[Math.max(0, n3 - 4)] : c[Math.min(n3 - 1, 3)]
            const b3 = tail ? c[n3 - 1] : c[0]
            const L3 = Math.hypot(b3.x - a3.x, b3.y - a3.y) || 1
            return { x: (b3.x - a3.x) / L3, y: (b3.y - a3.y) / L3 }
          }
          for (const [p, q, mode] of ends) {
            const g3 = Math.hypot(p.x - q.x, p.y - q.y)
            let ok3 = g3 <= 2.2
            // JUNCTION SPLICE. A crossing's dead zone is about a stroke
            // wide — pairing can't see "opposite sides" inside the overlap,
            // so the four line-ends meeting there sat beyond the 2.2mm
            // splice, the lines all stopped short, nothing painted the
            // wall mask, and corner/taper stones clumped in the notches.
            // On a uniform band, bridge up to 1.5× the stroke width when
            // the two ends CONTINUE each other straight through: the stem
            // stays one line through the crossing, the bar another;
            // perpendicular ends never pair.
            if (!ok3 && band.uniform && g3 <= band.medW * 1.5 && g3 > 1e-9) {
              const gd = { x: (q.x - p.x) / g3, y: (q.y - p.y) / g3 }
              const op = outward(A, mode === 0 || mode === 1)
              const oq = outward(B, mode === 1 || mode === 3)
              ok3 = op.x * gd.x + op.y * gd.y > 0.7 && oq.x * gd.x + oq.y * gd.y < -0.7
            }
            if (!ok3) continue
            if (mode === 0) chains[a2] = A.concat(B)
            else if (mode === 1) chains[a2] = A.concat([...B].reverse())
            else if (mode === 2) chains[a2] = [...A].reverse().concat(B)
            else chains[a2] = [...B].concat(A)
            chains.splice(b2, 1)
            merged = true
            break outer
          }
        }
    }
    const minDeep2 = Math.min(holeMm / 2 + 0.1, Math.max(0.25, band.medW * 0.3))
    const deepOk = (q: Pt) => {
      const xi = Math.round(q.x * pxPerMm + padPx)
      const yi = Math.round(q.y * pxPerMm + padPx)
      if (xi < 0 || yi < 0 || xi >= w || yi >= h) return false
      return dt[yi * w + xi] / pxPerMm >= minDeep2
    }
    chains.sort((a, b) => b.length - a.length)
    if ((globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.SC_DBG)
      console.error(`band medW=${band.medW.toFixed(2)} uniform=${!!band.uniform} cloud=${cloud.length} chains=[${chains.map((c) => c.length).join(',')}]`)
    for (const chain of chains) {
      const sm = smoothPath(chain, 2)
      let len = 0
      for (let k = 1; k < sm.length; k++)
        len += Math.hypot(sm[k].x - sm[k - 1].x, sm[k].y - sm[k - 1].y)
      if (len < pitch * 0.7) continue
      const got = placeOpenEven(sm, pitch, idx, rhythm).filter((q) => {
        if (!deepOk(q)) {
          idx.remove(q)
          return false
        }
        // where two lines CROSS (a t-bar through its stem, a bowl against a
        // stem), stones from the two chains crowd at the legal floor and
        // read as a clump. Same rule the part spines earned: hold FOREIGN
        // stones to near the rhythm — own-row neighbours sit at the rhythm
        // and pass; the crossing line skips the beat the through-line owns.
        const tooClose = idx
          .within(q, rhythm * 0.85)
          .some((o) => Math.hypot(o.x - q.x, o.y - q.y) > 1e-9)
        if (tooClose) {
          idx.remove(q)
          return false
        }
        return true
      })
      if (got.length) {
        dbg('vectorline', got)
        out.push(...got)
        // walls stand down exactly where the single line ACTUALLY took over
        for (const v of chain) {
          const bw = (v as Pt & { bw?: number }).bw ?? band.medW
          const mr = Math.ceil((bw / 2 + 0.5) * pxPerMm)
          const mx = Math.round(v.x * pxPerMm + padPx)
          const my = Math.round(v.y * pxPerMm + padPx)
          for (let dy2 = -mr; dy2 <= mr; dy2++)
            for (let dx2 = -mr; dx2 <= mr; dx2++) {
              if (dx2 * dx2 + dy2 * dy2 > mr * mr) continue
              const x2 = mx + dx2
              const y2 = my + dy2
              if (x2 >= 0 && y2 >= 0 && x2 < w && y2 < h) spinedMask[y2 * w + x2] = 1
            }
        }
      }
    }
  }
  const wallList = wallContours.filter((c) => !bandLbls.has(labelOf(c)))
  wallList.sort((a, b) => b.length - a.length)
  // corners FIRST across the entire design, then edges — corner anchors
  // never lose their spot to an edge stone from a neighboring contour
  const contourInfos = wallList.map((c) =>
    analyzeContour(simplifyContour(c, holeMm / 6), pitch, rhythm),
  )
  // MERGE THE SHAPES before stoning. Glyphs are drawn as overlapping
  // contours, so a contour can run straight through the interior of the
  // merged silhouette (an E's middle-arm bar crossing the stem). Stones
  // belong on the silhouette only — 44 of 407 were landing on interior
  // edges. A true boundary point has distance-to-edge ~0; interior segments
  // sit deep inside, so the distance field separates them cleanly.
  const interiorTest = (p: Pt): boolean => {
    const px = Math.round(p.x * pxPerMm + padPx)
    const py = Math.round(p.y * pxPerMm + padPx)
    if (px < 0 || py < 0 || px >= w || py >= h) return false
    return dt[py * w + px] / pxPerMm > 0.7
  }
  const gate: (p: Pt) => boolean = bannedTest
    ? (p) => bannedTest(p) || interiorTest(p)
    : interiorTest
  for (const info of contourInfos) placeContourCorners(info, pitch, idx, out, gate, rhythm)
  for (const info of contourInfos) placeContourEdges(info, pitch, idx, out, insideTest, gate, rhythm, uniformRhythm)
  for (const info of contourInfos) placeContourTipSpines(info, pitch, idx, out, gate, rhythm)

  if (narrowLbls.size) {
    // Explicit centerline mode gets the SAME quality treatment the auto-mode
    // thin-part spine earned: heavy smoothing (a raw skeleton wiggles with
    // every bump of the drawn edge and jogs on curves), a depth trim so path
    // ends don't hang stones off the artwork, a foreign-crowd filter so
    // parallel skeleton forks and junction stubs don't lay doubled rows, and
    // a chord snap that straightens the odd off-line stone.
    const compMask = new Uint8Array(w * h)
    for (const lbl of narrowLbls) {
      for (let i = 0; i < w * h; i++) compMask[i] = labels[i] === lbl ? 1 : 0
      let medianW = 0
      {
        const ws: number[] = []
        for (let i = 0; i < w * h; i++) if (compMask[i] && wide[i] > 0) ws.push(wide[i])
        if (ws.length) {
          ws.sort((a, b) => a - b)
          medianW = ws[Math.floor(ws.length / 2)]
        }
      }
      const minDeep = Math.min(holeMm / 2 + 0.1, Math.max(0.3, medianW * 0.35))
      const deep = (q: Pt) => {
        const xi = Math.round(q.x * pxPerMm + padPx)
        const yi = Math.round(q.y * pxPerMm + padPx)
        if (xi < 0 || yi < 0 || xi >= w || yi >= h) return false
        return dt[yi * w + xi] / pxPerMm >= minDeep
      }
      const skel = skeletonize(compMask, w, h)
      const paths = traceSkeleton(skel, w, h)
        .map((p) => smoothPath(p, 7).map(toMm))
        .sort((a, b) => b.length - a.length)
      for (const pth of paths) {
        let len = 0
        for (let k = 1; k < pth.length; k++)
          len += Math.hypot(pth[k].x - pth[k - 1].x, pth[k].y - pth[k - 1].y)
        // junction stubs are debris; real strokes carry at least a beat
        if (len < rhythm * 0.9) continue
        const got = placeOpenEven(pth, pitch, idx, rhythm).filter((q) => {
          if (!deep(q)) {
            idx.remove(q)
            return false
          }
          // junction guard: drop only stones nearly AT the floor against a
          // foreign row. At 0.85x rhythm the guard traded clumps for visible
          // gaps where paths meet; the pitch floor already prevents genuine
          // crowding, so only trim the truly wedged-in stone.
          const tooClose = idx
            .within(q, rhythm * 0.65)
            .some((o) => Math.hypot(o.x - q.x, o.y - q.y) > 1e-9)
          if (tooClose) {
            idx.remove(q)
            return false
          }
          return true
        })
        for (let pass = 0; pass < 2; pass++)
          for (let i = 1; i < got.length - 1; i++) {
            const a = got[i - 1]
            const b = got[i + 1]
            const q = got[i]
            const dx = b.x - a.x
            const dy = b.y - a.y
            const L2 = dx * dx + dy * dy
            if (L2 < 1e-9) continue
            const t = ((q.x - a.x) * dx + (q.y - a.y) * dy) / L2
            const f = { x: a.x + t * dx, y: a.y + t * dy }
            const off = Math.hypot(f.x - q.x, f.y - q.y)
            if (off < 0.25 || off > 1.2) continue
            if (!deep(f)) continue
            idx.remove(q)
            if (idx.canPlace(f)) {
              q.x = f.x
              q.y = f.y
            }
            idx.add(q)
          }
        dbg('narrowspine', got)
        out.push(...got)
      }
    }
  }

  // FILL BARE CONTOUR. Stretches of outline can end up with no stone on them
  // at all: a notch too narrow for a stone inset from each wall falls between
  // the wall placer (which needs room for two) and the detail-line machinery
  // (which never sees it, because the channel it belongs to opens outward and
  // reads as exterior). The outline then visibly stops and restarts — an E's
  // middle-arm notch, a K's arm junctions.
  //
  // This only ADDS, and only where a legal position exists: inset from the
  // edge, inside the shape, and clear of every stone already placed. It cannot
  // move or remove anything.
  {
    const step = 1
    const inset = holeMm / 2 + 0.1
    const covered = rhythm * 0.95
    const added: Pt[] = []
    // Walk the MERGED outline, not the source contours. A glyph drawn as
    // overlapping pieces -- this E is a C-shape plus a separate rectangle for
    // its middle arm -- has corners that exist only after the pieces merge:
    // the apex where the arm's top edge meets the stem's inner edge belongs to
    // neither piece, so nothing ever placed a stone there and the row jumped
    // 7.26mm across it against a 4.53mm rhythm. The merged boundary has that
    // corner, and has no internal seams to mistake for edges.
    const merged = marchingSquares(grid.bin, w, h).map((ct) =>
      ct.map((v) => ({ x: (v.x - padPx) / pxPerMm, y: (v.y - padPx) / pxPerMm })),
    )
    for (const ct of merged) {
      // walk the contour, collecting runs with nothing near them
      const samples: { p: Pt; nx: number; ny: number }[] = []
      for (let k = 0; k < ct.length; k++) {
        const a = ct[k]
        const b = ct[(k + 1) % ct.length]
        const L = Math.hypot(b.x - a.x, b.y - a.y)
        if (L < 1e-9) continue
        const nx = -(b.y - a.y) / L
        const ny = (b.x - a.x) / L
        for (let t = 0; t < L; t += step)
          samples.push({ p: { x: a.x + ((b.x - a.x) * t) / L, y: a.y + ((b.y - a.y) * t) / L }, nx, ny })
      }
      // Skip INTERNAL SEAMS. A glyph is often drawn as overlapping pieces --
      // this E is a C-shape plus a separate rectangle for its middle arm --
      // and the buried edge of a piece is still in the contour list even
      // though the material is continuous across it. Measured on the E: a wall
      // at x=5.24 running 9mm, entirely inside the stem. It is not an edge of
      // the letter and must not be stoned. Material on BOTH sides is the test.
      const seam = (s: { p: Pt; nx: number; ny: number }) =>
        insideTest({ x: s.p.x + s.nx * inset, y: s.p.y + s.ny * inset }) &&
        insideTest({ x: s.p.x - s.nx * inset, y: s.p.y - s.ny * inset })
      let run: typeof samples = []
      const flush = () => {
        // Only patch a run that is roughly STRAIGHT. A bare stretch that wraps
        // around a notch -- the step where an E's middle arm meets its stem --
        // is not a missing piece of edge, and filling it walks stones around
        // the notch and off the stem's line. Measured on an E: the inner edge
        // sits at x=9.43 while three patches landed at 6.24, 7.63 and 5.47.
        if (run.length >= 3) {
          const a = run[0].p
          const b = run[run.length - 1].p
          const chord = Math.hypot(b.x - a.x, b.y - a.y)
          let arc = 0
          for (let i = 1; i < run.length; i++)
            arc += Math.hypot(run[i].p.x - run[i - 1].p.x, run[i].p.y - run[i - 1].p.y)
          if (arc > 0 && chord / arc < 0.93) {
            run = []
            return
          }
        }
        // and only a SUBSTANTIAL missing stretch. A short bare run near a
        // junction is not a hole in an edge, it is the edge ending; filling it
        // drops a stray beside the line rather than on it.
        if (run.length >= Math.round(rhythm * 1.6)) {
          const n = Math.max(1, Math.round((run.length * step) / rhythm) - 1)
          for (let i = 1; i <= n; i++) {
            const s = run[Math.round((i * run.length) / (n + 1))]
            if (!s) continue
            for (const sgn of [1, -1]) {
              const q = { x: s.p.x + s.nx * inset * sgn, y: s.p.y + s.ny * inset * sgn }
              if (!insideTest(q)) continue
              if (!idx.canPlace(q)) continue
              if (added.some((o) => Math.hypot(o.x - q.x, o.y - q.y) < pitch - 1e-6)) continue
              // A patch must land ON the line of the stones around it. Inset
              // from a short wall beside a junction it lands beside the line
              // instead — an E's stem column runs at x=9.43 and its patch sat
              // at 7.63, reading as a stone knocked out of the row. Filling a
              // gap is the job; making a jog is not.
              {
                const near = out
                  .map((o) => ({ o, d: Math.hypot(o.x - q.x, o.y - q.y) }))
                  .sort((m, n) => m.d - n.d)
                  .slice(0, 2)
                // Judge the jog only against stones that could be this
                // patch's OWN row neighbours. When even the second-nearest
                // stone is over a beat away, the "line" is the opposite
                // wall across the stroke — a script stroke wide enough for
                // two rows whose second row never formed — and the patch is
                // a missing row, not a jog.
                if (near.length === 2 && near[1].d < rhythm * 1.05) {
                  const [a2, b2] = [near[0].o, near[1].o]
                  const L2 = Math.hypot(b2.x - a2.x, b2.y - a2.y)
                  const off =
                    L2 < 1e-9
                      ? Infinity
                      : Math.abs((b2.x - a2.x) * (a2.y - q.y) - (a2.x - q.x) * (b2.y - a2.y)) / L2
                  if (off > 1.2) continue
                }
              }
              idx.add(q)
              added.push(q)
              break
            }
          }
        }
        run = []
      }
      for (const s of samples) {
        // "anything within covered?" needs the spatial index, not a scan of
        // every stone per sample — this was a top-3 hot loop
        const m = idx.within(s.p, covered).length ? 0 : Infinity
        // banned stretches (spined bands, detail-line zones) are bare BY
        // DESIGN — patching them puts wall stones back beside the line
        if (m > covered && !seam(s) && !bannedTest?.(s.p)) run.push(s)
        else flush()
      }
      flush()
    }
    if (added.length) {
      dbg('patch', added)
      out.push(...added)
    }
  }

  // FILL BARE TAPERS. Script strokes taper: the wall placer stops where two
  // rows no longer fit and the thin-part spine only covers regions that were
  // thin at classification time, so the tapering tail of a Lobster E or a
  // script exit stroke ends up with no stones at all. Sweep for NARROW
  // material that ended up farther than a beat from every stone and run a
  // line down its middle — narrow only, so the intentionally-empty interior
  // of a wide letter stays empty.
  // two passes: the first pass's stitches shrink the bare regions and leave
  // small residuals at the seams; the second pass mops those up
  let sweepPlaced = true
  for (let sweepPass = 0; sweepPass < 2 && style === 'auto' && sweepPlaced; sweepPass++) {
    // second pass mops up seams the first pass exposed — but only if the
    // first pass actually placed something; each pass costs a full
    // distance transform and large designs were freezing the preview
    sweepPlaced = false
    // distance from every pixel to the nearest placed stone
    const sBin = new Uint8Array(w * h)
    sBin.fill(1)
    for (const q of out) {
      const px = Math.round(q.x * pxPerMm + padPx)
      const py = Math.round(q.y * pxPerMm + padPx)
      if (px >= 0 && py >= 0 && px < w && py < h) sBin[py * w + px] = 0
    }
    const dStone = distanceTransform({ bin: sBin, w, h, pxPerMm, padPx })
    // Bare NARROW strokes and the bare EDGE ZONE of any stroke qualify;
    // only the deep interior of a wide stroke is exempt (outline mode
    // leaves it empty on purpose). Walled strokes are already protected by
    // the distance test — material between two live rows is never a beat
    // from every stone. Spined regions are NOT excluded — a spine that
    // failed to place is exactly the bare bowl this pass exists for.
    const bare = new Uint8Array(w * h)
    for (let i2 = 0; i2 < w * h; i2++)
      bare[i2] =
        labels[i2] &&
        // The edge zone is SHALLOW (0.55 pitch): a missing boundary row
        // always leaves bare pixels right at the edge, so rescuing deeper
        // is never needed — and at display sizes the ring of pixels just
        // under a pitch deep inside a huge letter was getting rescued into
        // stone rings floating mid-stroke. (The harness metric uses the
        // SAME cap; when they disagreed, every cap experiment misread.)
        ((wide[i2] > 0 && wide[i2] < needW * 1.6) || dt[i2] <= pitch * 0.55 * pxPerMm) &&
        dStone[i2] / pxPerMm > rhythm * 0.95
          ? 1
          : 0
    const bc = labelComponents(bare, w, h)
    if (bc.count) {
      // ONE pass collects every blob's member pixels; all per-blob work
      // below iterates members only. The previous per-blob full-grid scans
      // (five of them, times up to ~100 blobs, times every preview
      // recompute) locked the app on large designs.
      const members = new Map<number, number[]>()
      for (let i2 = 0; i2 < w * h; i2++) {
        const l2 = bc.labels[i2]
        if (!l2) continue
        let arr = members.get(l2)
        if (!arr) members.set(l2, (arr = []))
        arr.push(i2)
      }
      // generous: the area gate only screens noise specks — whether a blob
      // can actually hold a stone is decided by placement legality, and a
      // 0.2 gate skipped real 3mm-square holes recurring in every glyph of
      // a cartoon face
      const minArea = (pitch * pxPerMm) ** 2 * 0.1
      const blob = new Uint8Array(w * h)
      for (const [r2, mem] of members) {
        if (mem.length < minArea) continue
        let medDt = 0
        {
          const ds: number[] = []
          for (const i2 of mem) ds.push(dt[i2] / pxPerMm)
          ds.sort((a2, b2) => a2 - b2)
          medDt = ds[Math.floor(ds.length / 2)]
        }
        void r2
        // A blob flanked by LIVE ROWS on both perpendicular sides is the
        // middle of a stroke whose walls already read — threading a third
        // column down such a stem turned a single outline into a fill.
        // Judged by actual stone presence, not depth: a genuinely unstoned
        // stroke segment is deep too, but has no rows beside it.
        {
          // principal axis of the blob
          let sx = 0, sy = 0
          for (const i2 of mem) {
            sx += i2 % w
            sy += Math.floor(i2 / w)
          }
          const cx = sx / mem.length
          const cy = sy / mem.length
          let xx = 0, xy = 0, yy2 = 0
          for (const i2 of mem) {
            const dx2 = (i2 % w) - cx
            const dy2 = Math.floor(i2 / w) - cy
            xx += dx2 * dx2
            xy += dx2 * dy2
            yy2 += dy2 * dy2
          }
          const ang = 0.5 * Math.atan2(2 * xy, xx - yy2)
          // perpendicular to the blob's long axis, in px
          const px2 = -Math.sin(ang)
          const py2 = Math.cos(ang)
          const reach = rhythm * 1.2 * pxPerMm
          let both = 0
          let checked = 0
          for (let k2 = 0; k2 < mem.length; k2 += 7) {
            const i2 = mem[k2]
            {
              checked++
              const bx = i2 % w
              const by = Math.floor(i2 / w)
              let hitA = false
              let hitB = false
              for (let s = pxPerMm; s <= reach; s += 2) {
                const ax = Math.round(bx + px2 * s)
                const ay = Math.round(by + py2 * s)
                const bx2 = Math.round(bx - px2 * s)
                const by3 = Math.round(by - py2 * s)
                if (ax >= 0 && ay >= 0 && ax < w && ay < h && dStone[ay * w + ax] < 1.5) hitA = true
                if (bx2 >= 0 && by3 >= 0 && bx2 < w && by3 < h && dStone[by3 * w + bx2] < 1.5) hitB = true
              }
              if (hitA && hitB) both++
            }
          }
          if (checked && both / checked > 0.7) continue
        }
        // a rescue stone may sit as SHALLOW as the material it rescues: a
        // bare edge sliver (a stroke's second wall row that never formed)
        // hugs the boundary, and any depth bar keyed to stroke width
        // disqualified every stone that could cover it
        const minDeep = Math.min(holeMm / 2 + 0.1, Math.max(0.25, medDt * 0.6))
        const okDeep = (q: Pt) => {
          const xi = Math.round(q.x * pxPerMm + padPx)
          const yi = Math.round(q.y * pxPerMm + padPx)
          if (xi < 0 || yi < 0 || xi >= w || yi >= h) return false
          return dt[yi * w + xi] / pxPerMm >= minDeep
        }
        for (const i2 of mem) blob[i2] = 1
        const skel = skeletonize(blob, w, h)
        const paths = traceSkeleton(skel, w, h)
          .map((p) => smoothPath(p, 5).map(toMm))
          .sort((a2, b2) => b2.length - a2.length)
        let blobPlaced = false
        for (const pth of paths) {
          let len = 0
          for (let k = 1; k < pth.length; k++)
            len += Math.hypot(pth[k].x - pth[k - 1].x, pth[k].y - pth[k - 1].y)
          if (len < pitch * 0.7) continue
          const got = placeOpenEven(pth, pitch, idx, rhythm).filter((q) => {
            // NOT gated on bannedTest: the spined-region mask inside it is
            // exactly the failed area this sweep exists to rescue, and the
            // distance test already keeps a full beat from every real stone
            if (!okDeep(q)) {
              idx.remove(q)
              return false
            }
            // the spacing floor (canPlace) governs the stitch to existing
            // rows; a rhythm-width bar here over-trimmed the rescue line
            return true
          })
          if (got.length) {
            dbg('taper', got)
            out.push(...got)
            blobPlaced = true
            sweepPlaced = true
          }
        }
        // A compact blob whose skeleton is too short for a line — a serif
        // TIP, the pointed end of a thin stroke — still deserves its stone:
        // place ONE at the blob's deepest legal point. This is the "thin
        // strokes with points" case; without it every extralight serif's
        // tips sat bare.
        if (!blobPlaced) {
          let bi = -1
          let bd = -1
          for (const i2 of mem)
            if (dt[i2] > bd) {
              bd = dt[i2]
              bi = i2
            }
          if (bi >= 0) {
            const q = { x: (bi % w - padPx) / pxPerMm, y: (Math.floor(bi / w) - padPx) / pxPerMm }
            if (okDeep(q) && idx.canPlace(q)) {
              idx.add(q)
              dbg('taper', [q])
              out.push(q)
              sweepPlaced = true
            }
          }
        }
        // clear this blob's mask for the next iteration (shared array)
        for (const i2 of mem) blob[i2] = 0
      }
    }
  }

  // STRAIGHTEN AND RESPACE. Serif fonts read "raggedy" not because rows are
  // missing but because single stones sit a fraction off their row's line or
  // beat — bracket transitions, obstacle dodges, span seams. Pull any stone
  // with row context on both sides toward its neighbours' midpoint, which
  // straightens the line and evens the two gaps at once. Guards:
  //   - corner anchors never move (they ARE the geometry);
  //   - neighbours must flank the stone (a row, not a junction pair);
  //   - the move must keep the stone at its original depth relative to the
  //     edge (dt), so genuine curves — where the midpoint cuts inward — and
  //     concave notches — where it floats off the letter — are left alone.
  {
    const cornerKeys = new Set(
      debugStones.filter((s) => s.cat === 'corner').map((s) => `${s.x.toFixed(2)},${s.y.toFixed(2)}`),
    )
    const dtOf = (p: Pt): number => {
      const px = Math.round(p.x * pxPerMm + padPx)
      const py = Math.round(p.y * pxPerMm + padPx)
      if (px < 0 || py < 0 || px >= w || py >= h) return Infinity
      return dt[py * w + px] / pxPerMm
    }
    for (let pass = 0; pass < 2; pass++) {
      for (const q of out) {
        if (cornerKeys.has(`${q.x.toFixed(2)},${q.y.toFixed(2)}`)) continue
        let a: Pt | null = null
        let b: Pt | null = null
        let da = Infinity
        let db = Infinity
        for (const o of out) {
          if (o === q) continue
          const dd = Math.hypot(o.x - q.x, o.y - q.y)
          if (dd < da) { db = da; b = a; da = dd; a = o }
          else if (dd < db) { db = dd; b = o }
        }
        if (!a || !b) continue
        if (da > rhythm * 1.45 || db > rhythm * 1.45) continue
        // flanking, not clustered on one side
        if ((a.x - q.x) * (b.x - q.x) + (a.y - q.y) * (b.y - q.y) > 0) continue
        const f = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
        const off = Math.hypot(f.x - q.x, f.y - q.y)
        if (off < 0.2 || off > 1.0) continue
        const dq = dtOf(q)
        const df = dtOf(f)
        if (!isFinite(df) || Math.abs(df - dq) > 0.45) continue
        idx.remove(q)
        if (idx.canPlace(f)) {
          q.x = f.x
          q.y = f.y
        }
        idx.add(q)
      }
    }
  }

  // COVERAGE REPORT. What fraction of the stoneable material (edge zones
  // and narrow strokes, minus sub-stone debris) ended up more than a beat
  // from every stone? A high fraction is the physics wall — letters whose
  // strokes sit closer together than the spacing floor — and the UI must
  // SAY so instead of silently under-placing a tiny script.
  {
    const sBin = new Uint8Array(w * h).fill(1)
    for (const q of out) {
      const px = Math.round(q.x * pxPerMm + padPx)
      const py = Math.round(q.y * pxPerMm + padPx)
      if (px >= 0 && py >= 0 && px < w && py < h) sBin[py * w + px] = 0
    }
    const dStone = distanceTransform({ bin: sBin, w, h, pxPerMm, padPx })
    let total = 0
    let bare = 0
    for (let i = 0; i < w * h; i++) {
      if (!bin[i]) continue
      const d = dt[i] / pxPerMm
      if (d < 0.4 || d > pitch) continue
      total++
      if (dStone[i] / pxPerMm > rhythm * 1.15) bare++
    }
    bareFrac = total ? bare / total : 0
  }

  // NOTHING DELETES STONES AFTER PLACEMENT.
  //
  // There used to be a pass here that dropped "crowded" pairs and then healed
  // the gaps it made. Three definitions of crowded were tried and every one
  // deleted correctly-placed stones: against the design median it removed 19%
  // of a word, against a stone's second-nearest neighbour it punched a hole in
  // an E's middle arm, and against the spacing floor it emptied every arm's
  // end cap and left the ends reading open. Each fix exposed the next.
  //
  // Crowding is prevented where it happens instead: divideSpan re-divides a
  // span when a stone would land too near a foreign one, so a junction ends up
  // with fewer, evenly spaced stones rather than a jammed pair to clean up.

  // BARE RESCUE — the last line of defence for "can this trace get closer to
  // the original vector?". Whatever seam between producers left a stretch of
  // material more than a beat from every stone (a pruned skeleton fragment at
  // a junction, a masked wall with no line), find each bare blob and lay
  // stones along ITS OWN medial line. Add-only: guarded by depth and spacing,
  // it can fill a hole but never move or crowd what is already placed.
  {
    const sBin = new Uint8Array(w * h).fill(1)
    for (const q of out) {
      const px2 = Math.round(q.x * pxPerMm + padPx)
      const py2 = Math.round(q.y * pxPerMm + padPx)
      if (px2 >= 0 && py2 >= 0 && px2 < w && py2 < h) sBin[py2 * w + px2] = 0
    }
    const dStone = distanceTransform({ bin: sBin, w, h, pxPerMm, padPx })
    const bare = new Uint8Array(w * h)
    for (let i2 = 0; i2 < w * h; i2++) {
      if (!bin[i2]) continue
      if (dt[i2] / pxPerMm > pitch * 0.55) continue
      if (dt[i2] / pxPerMm < 0.4) continue
      if (dStone[i2] / pxPerMm > rhythm * 1.02) bare[i2] = 1
    }
    const bl = labelComponents(bare, w, h)
    if (bl.count) {
      const area = new Int32Array(bl.count + 1)
      for (let i2 = 0; i2 < w * h; i2++) if (bl.labels[i2]) area[bl.labels[i2]]++
      const minArea = (pitch * pxPerMm) ** 2 * 0.07
      const blob = new Uint8Array(w * h)
      for (let b2 = 1; b2 <= bl.count; b2++) {
        if (area[b2] < minArea) continue
        let medianW2 = 0
        let blobMaxDt = 0
        let deepestIdx = -1
        {
          const ws2: number[] = []
          for (let i2 = 0; i2 < w * h; i2++) {
            blob[i2] = bl.labels[i2] === b2 ? 1 : 0
            if (blob[i2]) {
              if (wide[i2] > 0) ws2.push(wide[i2])
              if (dt[i2] > blobMaxDt) {
                blobMaxDt = dt[i2]
                deepestIdx = i2
              }
            }
          }
          if (ws2.length) {
            ws2.sort((x2, y2) => x2 - y2)
            medianW2 = ws2[Math.floor(ws2.length / 2)]
          }
        }
        // demand only as much depth as this blob's geometry allows — the
        // stroke's ideal centre may sit just outside a rim-hugging blob, and
        // a stone 1mm inside the material beats a hole in the lettering
        const minDeep3 = Math.min(
          holeMm / 2 + 0.1,
          Math.max(0.3, medianW2 * 0.35),
          Math.max(0.3, (blobMaxDt / pxPerMm) * 0.8),
        )
        const deep3 = (q: Pt) => {
          const xi = Math.round(q.x * pxPerMm + padPx)
          const yi = Math.round(q.y * pxPerMm + padPx)
          if (xi < 0 || yi < 0 || xi >= w || yi >= h) return false
          return dt[yi * w + xi] / pxPerMm >= minDeep3
        }
        const inBlob = (q: Pt) => {
          const xi = Math.round(q.x * pxPerMm + padPx)
          const yi = Math.round(q.y * pxPerMm + padPx)
          if (xi < 0 || yi < 0 || xi >= w || yi >= h) return false
          for (let dy2 = -2; dy2 <= 2; dy2++)
            for (let dx2 = -2; dx2 <= 2; dx2++) {
              const x2 = xi + dx2
              const y2 = yi + dy2
              if (x2 >= 0 && y2 >= 0 && x2 < w && y2 < h && blob[y2 * w + x2]) return true
            }
          return false
        }
        let placedAny2 = false
        const paths2: Pt[][] = []
        if (medianW2 >= pitch * 1.3) {
          // the bare material is the RIM of a wide region — its stones belong
          // ON the outline, so rescue along the merged boundary through the
          // blob, never down the bare zone's own middle
          for (const ct of mergedOutline) {
            let run: Pt[] = []
            const flush = () => {
              if (run.length >= 2) paths2.push(run)
              run = []
            }
            for (let k2 = 0; k2 < ct.length; k2++) {
              if (inBlob(ct[k2])) run.push(ct[k2])
              else flush()
            }
            flush()
          }
        } else {
          const skel2 = skeletonize(blob, w, h)
          paths2.push(...traceSkeleton(skel2, w, h).map((pp) => smoothPath(pp, 4).map(toMm)))
        }
        paths2.sort((a2, b3) => b3.length - a2.length)
        const wallMode = medianW2 >= pitch * 1.3
        for (const pth2 of paths2) {
          let len2 = 0
          for (let k2 = 1; k2 < pth2.length; k2++)
            len2 += Math.hypot(pth2[k2].x - pth2[k2 - 1].x, pth2[k2].y - pth2[k2 - 1].y)
          if (len2 < rhythm * 0.5 && pth2.length < 3) continue
          const got2 = placeOpenEven(pth2, pitch, idx, rhythm).filter((q) => {
            if (!wallMode && !deep3(q)) {
              idx.remove(q)
              return false
            }
            return true
          })
          if (got2.length) {
            dbg('rescue', got2)
            out.push(...got2)
            placedAny2 = true
          }
        }
        // a blob whose skeleton gave nothing still deserves ONE stone at its
        // deepest point — every blob pixel clears the floor by construction
        if (!placedAny2 && deepestIdx >= 0) {
          const q3 = toMm({ x: deepestIdx % w, y: Math.floor(deepestIdx / w) })
          if (idx.canPlace(q3)) {
            idx.add(q3)
            dbg('rescue', [q3])
            out.push(q3)
          }
        }
      }
    }
  }

  return out
}


// ---------------------------------------------------------------------------
// Offset outline rows — the classic rhinestone design styles:
//   echo  = a second concentric row INSET inside the edge row ("double outline")
//   ghost = a row floated OUTSIDE the letter edge (fabric shows through)
// Both run through the full corner-aware, rhythm-harmonized pipeline.
// ---------------------------------------------------------------------------

// A rasterised medial axis staircases, and it bends toward every branch at a
// junction — so a straight stem's centre row comes out wandering. Snap a
// near-linear path to its chord so straight reads straight.
export function straightenPath(p: Pt[]): Pt[] {
  if (p.length < 3) return p
  const a = p[0]
  const b = p[p.length - 1]
  const L = Math.hypot(b.x - a.x, b.y - a.y)
  if (L < 1) return p
  let maxDev = 0
  for (const q of p) {
    const d = Math.abs((b.x - a.x) * (a.y - q.y) - (a.x - q.x) * (b.y - a.y)) / L
    if (d > maxDev) maxDev = d
  }
  return maxDev < Math.max(1.3, L * 0.07) ? [a, b] : p
}



// One pass for EVERY region at once. A per-region scan called in a loop
// re-walks the whole grid N times — on a six-letter design that was ~6.6M
// iterations of 8-neighbour tests, and the UI froze. Ridge pixels (local
// maxima of the distance field) lie on the medial axis, so this gives each
// region's typical stroke half-width without iterative thinning.
function ridgeWidthsByLabel(
  labels: Int32Array,
  count: number,
  dt: Float32Array,
  w: number,
  h: number,
): Float32Array {
  const buckets: number[][] = Array.from({ length: count + 1 }, () => [])
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x
      const l = labels[i]
      if (!l) continue
      const d = dt[i]
      if (d <= 0) continue
      if (
        d >= dt[i - 1] && d >= dt[i + 1] && d >= dt[i - w] && d >= dt[i + w] &&
        d >= dt[i - w - 1] && d >= dt[i - w + 1] && d >= dt[i + w - 1] && d >= dt[i + w + 1]
      )
        buckets[l].push(d)
    }
  }
  const out = new Float32Array(count + 1)
  for (let l = 1; l <= count; l++) {
    const b = buckets[l]
    if (!b.length) continue
    b.sort((p, q) => p - q)
    out[l] = b[Math.floor(b.length / 2)]
  }
  return out
}

export function offsetRows(
  grid: Grid,
  holeMm: number,
  gapMm: number,
  idx: SpacingIndex,
  rhythmMm: number,
  offsetMm: number,
  outside: boolean,
  uniform = false,
): Pt[] {
  const { bin, w, h, pxPerMm, padPx } = grid
  const pitch = holeMm + gapMm
  const toMm = (p: Pt): Pt => ({ x: (p.x - padPx) / pxPerMm, y: (p.y - padPx) / pxPerMm })
  let dt: Float32Array
  if (outside) {
    const inv = new Uint8Array(w * h)
    for (let i = 0; i < w * h; i++) inv[i] = bin[i] ? 0 : 1
    dt = distanceTransform({ bin: inv, w, h, pxPerMm, padPx })
  } else {
    dt = distanceTransform(grid)
  }
  const offPx = offsetMm * pxPerMm
  const mask = new Uint8Array(w * h)
  if (outside) {
    for (let i = 0; i < w * h; i++) mask[i] = !bin[i] && dt[i] >= offPx ? 1 : 0
  } else {
    for (let i = 0; i < w * h; i++) mask[i] = bin[i] && dt[i] >= offPx ? 1 : 0
  }

  const out: Pt[] = []
  // Per region: a full echo RING needs its own two sides to clear the
  // minimum. Where the stroke is only wide enough for one inner row, the
  // ring collapses to the medial axis — a CENTRED row, equidistant from both
  // walls. Walking the degenerate ring instead produced a lopsided line
  // (measured 6.60mm from one wall, 5.31mm from the other).
  const comp = labelComponents(mask, w, h)
  const cMax = new Float32Array(comp.count + 1)
  for (let i = 0; i < w * h; i++)
    if (comp.labels[i] && dt[i] > cMax[comp.labels[i]]) cMax[comp.labels[i]] = dt[i]
  const ringMask = new Uint8Array(w * h)
  const ridgeW = ridgeWidthsByLabel(comp.labels, comp.count, dt, w, h)
  let anyRing = false
  for (let l = 1; l <= comp.count; l++) {
    // TYPICAL width, not the fattest point: judging by the max lets one
    // junction declare a region ring-capable, and the ring then forms with
    // its two sides below the minimum, surviving only by zig-zagging.
    const typical = ridgeW[l] || cMax[l]
    const ringCapable = outside || 2 * (typical / pxPerMm - offsetMm) >= pitch * 0.9
    // A region that can't hold a ring gets NOTHING. Substituting a single
    // centred row seemed reasonable but the medial axis fragments at every
    // junction: the row came out wandering ~2.2mm and dropped a 24mm gap
    // mid-stem. Feasibility refuses the design instead, and says what size
    // would work.
    if (!ringCapable) continue
    for (let i = 0; i < w * h; i++) if (comp.labels[i] === l) ringMask[i] = 1
    anyRing = true
  }
  const rings = anyRing
    ? marchingSquares(ringMask, w, h)
        .filter((c) => !c.some((p) => p.x < 2 || p.y < 2 || p.x > w - 3 || p.y > h - 3))
        .map((c) => c.map(toMm))
        .sort((a, b) => b.length - a.length)
    : []
  for (const ring of rings) {
    const info = analyzeContour(ring, pitch, rhythmMm)
    placeContourCorners(info, pitch, idx, out, undefined, rhythmMm)
    placeContourEdges(info, pitch, idx, out, undefined, undefined, rhythmMm, uniform)
    placeContourTipSpines(info, pitch, idx, out, undefined, rhythmMm)
  }
  return out
}


// Can this design geometrically support a clean double-outline echo?
// Returns feasibility plus the scale factor that WOULD make it work — the
// standard design-software pattern: name the fix, don't just refuse.
export function echoRequirement(
  grid: Grid,
  pitch: number,
  offsetMm: number,
): { feasible: boolean; scale: number } {
  const { bin, w, h, pxPerMm } = grid
  const dt = distanceTransform(grid)
  const shape = labelComponents(bin, w, h)
  const areas = new Float32Array(shape.count + 1)
  const sMax = new Float32Array(shape.count + 1)
  for (let i = 0; i < w * h; i++) {
    const l = shape.labels[i]
    if (!l) continue
    areas[l]++
    if (dt[i] > sMax[l]) sMax[l] = dt[i]
  }
  const minArea = (pitch * pxPerMm) ** 2
  const widths: number[] = []
  for (let l = 1; l <= shape.count; l++) if (areas[l] >= minArea) widths.push(sMax[l] / pxPerMm)
  if (!widths.length) return { feasible: false, scale: 2 }
  widths.sort((a, b) => a - b)
  // Stone sizes don't scale with the design, so scaling by s scales every
  // stroke half-width by s. Size from the 15th-percentile stroke, not the
  // median, so MOST strokes clear the bar (matching the 0.85 majority rule) —
  // sizing off the median leaves the thin strokes still failing.
  const w15 = widths[Math.floor(0.15 * (widths.length - 1))]
  const required = offsetMm + pitch * 0.45 // from 2*(maxD - offset) >= 0.9*pitch
  return {
    feasible: echoFeasible(grid, pitch, offsetMm),
    scale: Math.max(1, (required / w15) * 1.05),
  }
}

export function echoFeasible(grid: Grid, pitch: number, offsetMm: number): boolean {
  const { bin, w, h, pxPerMm } = grid
  const dt = distanceTransform(grid)
  const offPx = offsetMm * pxPerMm
  const mask = new Uint8Array(w * h)
  let raw = 0
  for (let i = 0; i < w * h; i++) {
    mask[i] = bin[i] && dt[i] >= offPx ? 1 : 0
    if (mask[i]) raw++
  }
  if (!raw) return false
  const comp = labelComponents(mask, w, h)
  let kept = 0
  const ridgeW = ridgeWidthsByLabel(comp.labels, comp.count, dt, w, h)
  for (let l = 1; l <= comp.count; l++) {
    const typical = ridgeW[l]
    if (typical <= 0) continue
    if (2 * (typical / pxPerMm - offsetMm) >= pitch * 0.9)
      for (let i = 0; i < w * h; i++) if (comp.labels[i] === l) kept++
  }
  // near-total: a double outline that only forms on part of the design is
  // fragments, which read as mistakes
  return kept >= raw * 0.9
}

// ---------------------------------------------------------------------------
// Component labeling, skeletonization, skeleton tracing
// ---------------------------------------------------------------------------

function labelComponents(mask: Uint8Array, w: number, h: number) {
  const labels = new Int32Array(w * h)
  let count = 0
  const stack: number[] = []
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || labels[i]) continue
    count++
    labels[i] = count
    stack.push(i)
    while (stack.length) {
      const j = stack.pop()!
      const x = j % w
      const y = (j / w) | 0
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nx = x + dx
        const ny = y + dy
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue
        const k = ny * w + nx
        if (mask[k] && !labels[k]) {
          labels[k] = count
          stack.push(k)
        }
      }
    }
  }
  return { labels, count }
}

// Zhang-Suen thinning to a 1px skeleton.
function skeletonize(mask: Uint8Array, w: number, h: number): Uint8Array {
  // Thinning is iterative, so running it over the FULL grid for every small
  // region is what made the UI freeze: a six-letter design re-walked ~1M
  // pixels per region, per pass. Crop to the region's bounding box, thin
  // there, and write back.
  let bx0 = w, by0 = h, bx1 = -1, by1 = -1
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (mask[y * w + x]) {
        if (x < bx0) bx0 = x
        if (y < by0) by0 = y
        if (x > bx1) bx1 = x
        if (y > by1) by1 = y
      }
  if (bx1 < 0) return new Uint8Array(w * h)
  bx0 = Math.max(0, bx0 - 1); by0 = Math.max(0, by0 - 1)
  bx1 = Math.min(w - 1, bx1 + 1); by1 = Math.min(h - 1, by1 + 1)
  const cw = bx1 - bx0 + 1
  const ch = by1 - by0 + 1
  if (cw < w || ch < h) {
    const sub = new Uint8Array(cw * ch)
    for (let y = 0; y < ch; y++)
      for (let x = 0; x < cw; x++) sub[y * cw + x] = mask[(y + by0) * w + (x + bx0)]
    const thinned = skeletonizeFull(sub, cw, ch)
    const out = new Uint8Array(w * h)
    for (let y = 0; y < ch; y++)
      for (let x = 0; x < cw; x++) out[(y + by0) * w + (x + bx0)] = thinned[y * cw + x]
    return out
  }
  return skeletonizeFull(mask, w, h)
}

function skeletonizeFull(mask: Uint8Array, w: number, h: number): Uint8Array {
  const img = Uint8Array.from(mask)
  const at = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? img[y * w + x] : 0)
  let changed = true
  const toClear: number[] = []
  while (changed) {
    changed = false
    for (let pass = 0; pass < 2; pass++) {
      toClear.length = 0
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (!img[y * w + x]) continue
          const p2 = at(x, y - 1), p3 = at(x + 1, y - 1), p4 = at(x + 1, y)
          const p5 = at(x + 1, y + 1), p6 = at(x, y + 1), p7 = at(x - 1, y + 1)
          const p8 = at(x - 1, y), p9 = at(x - 1, y - 1)
          const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9
          if (B < 2 || B > 6) continue
          const seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2]
          let A = 0
          for (let i = 0; i < 8; i++) if (seq[i] === 0 && seq[i + 1] === 1) A++
          if (A !== 1) continue
          if (pass === 0) {
            if (p2 * p4 * p6 !== 0 || p4 * p6 * p8 !== 0) continue
          } else {
            if (p2 * p4 * p8 !== 0 || p2 * p6 * p8 !== 0) continue
          }
          toClear.push(y * w + x)
        }
      }
      if (toClear.length) {
        changed = true
        for (const i of toClear) img[i] = 0
      }
    }
  }
  return img
}

// Trace a 1px skeleton into polylines (px coords). Endpoints first, then cycles.
function traceSkeleton(skel: Uint8Array, w: number, h: number): Pt[][] {
  const at = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? skel[y * w + x] : 0)
  const deg = (x: number, y: number) => {
    let n = 0
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue
        n += at(x + dx, y + dy)
      }
    return n
  }
  const visited = new Uint8Array(w * h)
  const paths: Pt[][] = []
  const walk = (sx: number, sy: number) => {
    const path: Pt[] = []
    let x = sx
    let y = sy
    for (;;) {
      visited[y * w + x] = 1
      path.push({ x, y })
      let nx = -1
      let ny = -1
      for (let dy = -1; dy <= 1 && nx < 0; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue
          const cx = x + dx
          const cy = y + dy
          if (at(cx, cy) && !visited[cy * w + cx]) {
            nx = cx
            ny = cy
            break
          }
        }
      if (nx < 0) break
      x = nx
      y = ny
    }
    if (path.length >= 2) paths.push(path)
  }
  // endpoints first so open strokes trace end-to-end
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (skel[y * w + x] && !visited[y * w + x] && deg(x, y) === 1) walk(x, y)
  // remaining loops / junction leftovers
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) if (skel[y * w + x] && !visited[y * w + x]) walk(x, y)
  return paths
}

// Light smoothing to take the pixel staircase out of skeleton polylines.
function smoothPath(poly: Pt[], passes = 2): Pt[] {
  let pts = poly
  for (let p = 0; p < passes; p++) {
    const out: Pt[] = [pts[0]]
    for (let i = 1; i < pts.length - 1; i++) {
      out.push({
        x: (pts[i - 1].x + pts[i].x * 2 + pts[i + 1].x) / 4,
        y: (pts[i - 1].y + pts[i].y * 2 + pts[i + 1].y) / 4,
      })
    }
    out.push(pts[pts.length - 1])
    pts = out
  }
  return pts
}


// ---------------------------------------------------------------------------
// Fill
// ---------------------------------------------------------------------------


export function fillStones(
  grid: Grid,
  holeMm: number,
  gapMm: number,
  startInsetMm: number,
  idx: SpacingIndex,
  fixedPts: Pt[] = [], // outline stones
  rhythmMm?: number,
  style: FillStyle = 'brick',
  outlineHoleMm?: number, // when given, fill-to-OUTLINE clearance uses the
  // absolute 0.5mm template floor instead of the design gap. Checking the
  // design gap against the outline made legality flicker with the walls'
  // stagger — a fill row through a medium stroke broke wherever an outline
  // stone sat directly across, though the stone physically fit.
): Pt[] {
  const brick = style === 'brick'
  const { w, h, pxPerMm, padPx } = grid
  const dt = distanceTransform(grid)
  const pitch = holeMm + gapMm
  const rhythm = rhythmMm ?? pitch * 1.15
  const minPx = startInsetMm * pxPerMm

  const mask = new Uint8Array(w * h)
  for (let i = 0; i < w * h; i++) mask[i] = dt[i] >= minPx ? 1 : 0

  // Subtract the outline stones' clearance from the fillable area.
  //
  // Without this the mask only knows the glyph edge, so a row running just
  // inside the outline is "fillable" everywhere while individual stones on it
  // still fail the outline clearance — and which ones fail depends on how each
  // lattice column happens to line up with the outline stones beneath it. The
  // row survives in scattered pieces: three stones, a double gap, two more.
  //
  // Clear along the outline PATH, not one disk per stone. Disks alone leave a
  // scalloped boundary that bulges inward between stones, and the lattice
  // samples that ripple as a column flickering in and out row by row. Filling
  // in each stone's gap to its nearest neighbours makes the boundary a smooth
  // offset, so a row is either there across a run or not there at all.
  const outlineNeed =
    outlineHoleMm != null ? outlineHoleMm / 2 + holeMm / 2 + 0.5 : idx.minDist
  if (fixedPts.length) {
    const clear = outlineNeed * pxPerMm
    const stamp = (xMm: number, yMm: number, radiusPx: number) => {
      const cx = Math.round(xMm * pxPerMm + padPx)
      const cy = Math.round(yMm * pxPerMm + padPx)
      const cr = Math.ceil(radiusPx)
      const crr = radiusPx * radiusPx
      for (let yy = Math.max(0, cy - cr); yy <= Math.min(h - 1, cy + cr); yy++) {
        const dy = yy - cy
        const span = Math.floor(Math.sqrt(Math.max(0, crr - dy * dy)))
        const row = yy * w
        for (let xx = Math.max(0, cx - span); xx <= Math.min(w - 1, cx + span); xx++)
          mask[row + xx] = 0
      }
    }
    for (const a of fixedPts) {
      stamp(a.x, a.y, clear)
      // Between two outline stones the binding constraint is the STONES, not
      // the path: a fill stone nesting at the midpoint of a d-long pair only
      // needs sqrt(minDist^2 - (d/2)^2) from the path line. Stamping the full
      // minDist along the path banned fill from every stroke narrower than
      // 2x minDist — the empty stems and curves of a filled word.
      const near = fixedPts
        .filter((b) => b !== a)
        .map((b) => ({ b, d: Math.hypot(b.x - a.x, b.y - a.y) }))
        .sort((p, q) => p.d - q.d)
        .slice(0, 2)
      for (const { b, d } of near) {
        const sag = Math.sqrt(Math.max(0, clear * clear - ((d * pxPerMm) / 2) ** 2))
        for (const t of [0.25, 0.5]) stamp(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, sag)
      }
    }
  }

  const { labels, count } = labelComponents(mask, w, h)
  const maxD = new Float32Array(count + 1)
  for (let i = 0; i < w * h; i++) if (labels[i] && dt[i] > maxD[labels[i]]) maxD[labels[i]] = dt[i]

  // STROKE-WIDTH FIELD over the artwork: each material pixel gets the
  // diameter of the largest inscribed disk covering it, so the value is
  // uniform across a stroke instead of peaking at its centre. Used to split
  // the shape into lattice territory (wide) and centered-row territory
  // (stroke-like) — mixing the two in one channel is what made fill rows
  // weave between on-grid and centered stones.
  const strokeCut = pitch * 3
  const strokeCapPx = Math.max(7, (strokeCut * 1.15) / 2 + 1) * pxPerMm
  const strokeW = new Float32Array(w * h)
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i2 = y * w + x
      if (!grid.bin[i2]) continue
      const dv = dt[i2]
      if (dv <= 0) continue
      if (
        !(dv >= dt[i2 - 1] && dv >= dt[i2 + 1] && dv >= dt[i2 - w] && dv >= dt[i2 + w] &&
          dv >= dt[i2 - w - 1] && dv >= dt[i2 - w + 1] &&
          dv >= dt[i2 + w - 1] && dv >= dt[i2 + w + 1])
      )
        continue
      // capped like the outline's wide[]: anything wider than the row/lattice
      // threshold is "wide", so bigger inscribed disks only cost time. The
      // cap must clear the threshold, which grows with the pitch: a fixed
      // 14mm cap under a 14.5mm Open-spacing threshold made a 200mm star
      // read as a thin stroke and fill with skeleton rows.
      const dvc = Math.min(dv, strokeCapPx)
      const rr = dvc * dvc
      const val = (2 * dvc) / pxPerMm
      const r0 = Math.ceil(dvc)
      for (let yy = Math.max(0, y - r0); yy <= Math.min(h - 1, y + r0); yy++) {
        const dy2 = yy - y
        const sp2 = Math.floor(Math.sqrt(Math.max(0, rr - dy2 * dy2)))
        const row = yy * w
        for (let xx = Math.max(0, x - sp2); xx <= Math.min(w - 1, x + sp2); xx++)
          if (grid.bin[row + xx] && strokeW[row + xx] < val) strokeW[row + xx] = val
      }
    }
  // Below this width the interior band is narrower than one lattice step, so
  // whether the lattice hits it is pure phase luck — centered-row territory.
  // The call is made PER MASK COMPONENT, not per pixel: a channel whose width
  // hovers at the threshold otherwise flickers between regimes along its own
  // length, alternating brick clusters with blocked row segments.
  const fillComps = labelComponents(mask, w, h)
  const compRows = new Uint8Array(fillComps.count + 1) // 1 = centered-row territory
  const compDot = new Uint8Array(fillComps.count + 1) // 1 = dot: one centred stone
  {
    const wsBy = new Map<number, number[]>()
    const areaBy = new Int32Array(fillComps.count + 1)
    for (let i = 0; i < w * h; i++) {
      const lbl = fillComps.labels[i]
      if (!lbl) continue
      areaBy[lbl]++
      if (strokeW[i] <= 0) continue
      let a = wsBy.get(lbl)
      if (!a) wsBy.set(lbl, (a = []))
      a.push(strokeW[i])
    }
    for (const [lbl, ws] of wsBy) {
      ws.sort((a, b) => a - b)
      if (ws[Math.floor(ws.length * 0.9)] < strokeCut * 1.15) compRows[lbl] = 1
    }
    // a fill area barely bigger than a stone or two, whose MATERIAL is itself
    // a small blob — an i-dot, a period — is a DOT: a 2x2 lattice block in it
    // reads as a dice face. The material test matters: small POCKETS of a
    // stem's fill channel are fragments of a stroke, not dots, and keep their
    // centered-row treatment.
    const dotArea = (pitch * pxPerMm) ** 2 * 2.2
    const mat = labelComponents(grid.bin, w, h)
    const matArea = new Int32Array(mat.count + 1)
    for (let i = 0; i < w * h; i++) if (mat.labels[i]) matArea[mat.labels[i]]++
    const matOf = new Int32Array(fillComps.count + 1)
    for (let i = 0; i < w * h; i++) {
      const lbl = fillComps.labels[i]
      if (lbl && !matOf[lbl]) matOf[lbl] = mat.labels[i]
    }
    const dotMatArea = (2.6 * pitch * pxPerMm) ** 2
    for (let lbl = 1; lbl <= fillComps.count; lbl++)
      if (
        areaBy[lbl] > 0 &&
        areaBy[lbl] < dotArea &&
        matOf[lbl] > 0 &&
        matArea[matOf[lbl]] < dotMatArea
      ) {
        compDot[lbl] = 1
        compRows[lbl] = 0
      }
  }
  const compAt = (xMm: number, yMm: number) => {
    const xi = Math.round(xMm * pxPerMm + padPx)
    const yi = Math.round(yMm * pxPerMm + padPx)
    if (xi < 0 || yi < 0 || xi >= w || yi >= h) return 0
    return fillComps.labels[yi * w + xi]
  }

  // ONE LATTICE FOR THE WHOLE SHAPE.
  //
  // Deriving each row from the edge it sits beside makes every region pick its
  // own phase: an H's two stems stop sharing columns, an E's arms stop lining
  // up with its stem, an O's fill spirals with the curve. The result reads as
  // speckle even when every individual row is evenly spaced.
  //
  // Fill instead is a single lattice laid across the whole shape. A stone goes
  // wherever a lattice point falls far enough inside the outline. Columns are
  // then dead straight everywhere by construction, junctions need no
  // negotiation, and a letter's lighter limbs inherit the same lines as its
  // stems.
  const out: Pt[] = []

  const toMmX = (px: number) => (px - padPx) / pxPerMm
  const toMmY = (py: number) => (py - padPx) / pxPerMm
  const fillable = (xi: number, yi: number) => {
    if (xi < 0 || yi < 0 || xi >= w || yi >= h) return false
    return mask[yi * w + xi] === 1
  }

  // Decide each stone ANALYTICALLY, not by looking up one pixel.
  //
  // A rounded pixel lookup resolves to 1/6 mm here, and the two sides of a
  // symmetric letter are not bit-identical — Anton's H mirrors to 0.085mm,
  // which is half a pixel. That is enough to flip the lookup on one stem and
  // not the other, and a stone appears in one stem with no partner opposite.
  // Interpolating the distance field and measuring the real distance to the
  // outline decides both sides the same way.
  const dtAt = (xMm: number, yMm: number) => {
    const fx = xMm * pxPerMm + padPx
    const fy = yMm * pxPerMm + padPx
    const x0i = Math.floor(fx)
    const y0i = Math.floor(fy)
    if (x0i < 0 || y0i < 0 || x0i + 1 >= w || y0i + 1 >= h) return -1
    const tx = fx - x0i
    const ty = fy - y0i
    const a = dt[y0i * w + x0i]
    const b = dt[y0i * w + x0i + 1]
    const c2 = dt[(y0i + 1) * w + x0i]
    const d = dt[(y0i + 1) * w + x0i + 1]
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c2 * (1 - tx) + d * tx) * ty
  }
  // the outline as a path: each stone joined to its two nearest neighbours, so
  // clearance is measured to the LINE, not to each bead. Measuring to the
  // beads alone leaves a boundary that scallops inward between them, and the
  // lattice samples that ripple as a column flickering in and out row by row.
  const segs: { a: Pt; b: Pt; need: number }[] = []
  for (const a of fixedPts) {
    const near = fixedPts
      .filter((b) => b !== a)
      .map((b) => ({ b, d: Math.hypot(b.x - a.x, b.y - a.y) }))
      .sort((p, q) => p.d - q.d)
      .slice(0, 2)
    for (const { b, d } of near)
      if (a.x < b.x || (a.x === b.x && a.y < b.y))
        // exact sag: at the pair's midpoint the stones themselves allow the
        // fill this close to the path line — the per-stone check above still
        // enforces the true pairwise minimum everywhere
        segs.push({ a, b, need: Math.sqrt(Math.max(0, outlineNeed ** 2 - (d / 2) ** 2)) })
  }
  const clearOfOutline = (p: Pt) => {
    const need = outlineNeed - 1e-6
    for (const s of fixedPts)
      if (Math.hypot(p.x - s.x, p.y - s.y) < need) return false
    for (const { a, b, need: segNeed } of segs) {
      const vx = b.x - a.x
      const vy = b.y - a.y
      const len2 = vx * vx + vy * vy
      if (len2 < 1e-12) continue
      let t = ((p.x - a.x) * vx + (p.y - a.y) * vy) / len2
      t = t < 0 ? 0 : t > 1 ? 1 : t
      if (Math.hypot(p.x - (a.x + vx * t), p.y - (a.y + vy * t)) < segNeed - 1e-6) return false
    }
    return true
  }

  // Rescue/mono-run beads are DELIBERATE runs along a limb's centreline.
  // The lonely-chain cull below groups by proximity at 1.6 rhythms, and a
  // slender arm's 2-bead run sits further than that from the belly's
  // lattice — so the cull ate exactly the arms the rescue had just filled
  // ("STILL bad fill" on a hand-drawn star). Exempt them like dot stones.
  const beadStones = new Set<Pt>()
  // Bead proximity via a hash grid. The walker asks "is any stone within
  // ~a rhythm of this candidate?" for every sample along every skeleton,
  // and a linear scan over `out` made that O(n^2) — HELLO cost 1.3s once
  // the rescue started walking full skeletons. Cell = rhythm, so one 3x3
  // neighbourhood answers it.
  const nearCell = Math.max(0.5, rhythm)
  const nearGrid = new Map<string, Pt[]>()
  const nearKey = (x: number, y: number) => `${Math.floor(x / nearCell)},${Math.floor(y / nearCell)}`
  const nearAdd = (p: Pt) => {
    const k = nearKey(p.x, p.y)
    const b = nearGrid.get(k)
    if (b) b.push(p); else nearGrid.set(k, [p])
  }
  // Sync LAZILY: this grid is declared above beadSkeleton (which needs it)
  // but the lattice fills `out` afterwards. Seeding at declaration time
  // left the grid empty, so the rescue saw lattice-served territory as
  // free, re-centred every candidate and then had them rejected by the
  // spacing index — 3x slower and a couple of stones adrift.
  let nearSynced = 0
  const nearSync = () => { for (; nearSynced < out.length; nearSynced++) nearAdd(out[nearSynced]) }
  const nearAny = (x: number, y: number, r: number): boolean => {
    const cx = Math.floor(x / nearCell), cy = Math.floor(y / nearCell)
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const b = nearGrid.get(`${cx + dx},${cy + dy}`)
        if (!b) continue
        for (const q of b) if (Math.hypot(q.x - x, q.y - y) < r) return true
      }
    return false
  }
  // Declared ABOVE beadSkeleton: the MONO-RUN path calls it and returns
  // early, before the cull's own locals — a late declaration made every
  // stroke-width fill-only shape throw on the temporal dead zone.
  // Bead the skeleton as ORDERED chains (endpoints first, leftover loops
  // after), stepping at the rhythm — even spacing by construction. Shared
  // by MONO-RUN fill and the narrow-stroke rescue.
  const beadSkeleton = (win: (i: number) => boolean): number => {
    nearSync()
    const skel2 = skeletonize(grid.bin, w, h)
    const seen2 = new Uint8Array(w * h)
    const nbrs2 = (i2: number): number[] => {
      const x = i2 % w, y = (i2 - x) / w
      const o2: number[] = []
      for (let dy2 = -1; dy2 <= 1; dy2++)
        for (let dx2 = -1; dx2 <= 1; dx2++) {
          if (!dx2 && !dy2) continue
          const xx = x + dx2, yy = y + dy2
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue
          const j2 = yy * w + xx
          if (skel2[j2]) o2.push(j2)
        }
      return o2
    }
    const walk2 = (start: number): number[] => {
      const chain: number[] = []
      let cur = start
      let prev = -1
      while (cur >= 0 && !seen2[cur]) {
        seen2[cur] = 1
        chain.push(cur)
        const nx = nbrs2(cur).filter((j2) => j2 !== prev && !seen2[j2])
        prev = cur
        cur = nx.length ? nx[0] : -1
      }
      return chain
    }
    const chains2: number[][] = []
    for (let i2 = 0; i2 < w * h; i2++)
      if (skel2[i2] && !seen2[i2] && nbrs2(i2).length === 1) chains2.push(walk2(i2))
    for (let i2 = 0; i2 < w * h; i2++)
      if (skel2[i2] && !seen2[i2]) chains2.push(walk2(i2)) // closed loops

    // BRIDGE THIN BREAKS ("complete the line of holes when the vectors thin
    // out"). A stroke that tapers below a raster pixel breaks the skeleton,
    // and the bead run used to break with it. Tips that face each other
    // across a small gap are joined by a synthetic connector and the run
    // carries straight over the hairline — going over the line beats
    // breaking the line of stones.
    const bridged = new Set<number>()
    {
      // A near bridge needs only loose agreement; a LONG one must be nearly
      // collinear. The flat 1.8-rhythm limit collapsed with the pitch — at a
      // 1.5mm pitch it was 2.7mm, and a 3.9mm break in a small letter stayed
      // open. Scaling the allowance with how straight the join is keeps
      // neighbouring strokes from welding by accident.
      const bridgeNearPx = rhythm * 1.8 * pxPerMm
      const bridgeMaxPx = rhythm * 4 * pxPerMm
      type Tip = { c: number; i2: number; x: number; y: number; tx: number; ty: number }
      const tips: Tip[] = []
      for (let c = 0; c < chains2.length; c++) {
        const ch = chains2[c]
        if (ch.length < 2) continue
        for (const end of [0, 1]) {
          const i2 = end ? ch[ch.length - 1] : ch[0]
          if (nbrs2(i2).length > 1) continue // junction end, not a free tip
          const k5 = Math.min(4, ch.length - 1)
          const a2 = end ? ch[ch.length - 1 - k5] : ch[k5]
          const x = i2 % w, y = (i2 - x) / w
          const ax = a2 % w, ay = (a2 - ax) / w
          const tl = Math.hypot(x - ax, y - ay) || 1
          tips.push({ c, i2, x, y, tx: (x - ax) / tl, ty: (y - ay) / tl })
        }
      }
      const links: { a: Tip; b: Tip; d: number }[] = []
      for (let i = 0; i < tips.length; i++)
        for (let j = i + 1; j < tips.length; j++) {
          const a = tips[i], b = tips[j]
          if (a.c === b.c) continue
          const d = Math.hypot(b.x - a.x, b.y - a.y)
          if (d < 2 || d > bridgeMaxPx) continue
          const ux = (b.x - a.x) / d, uy = (b.y - a.y) / d
          // both tips must point INTO the gap — the run continues straight
          const align = Math.min(a.tx * ux + a.ty * uy, -(b.tx * ux + b.ty * uy))
          const need = d <= bridgeNearPx ? 0.3 : 0.8
          if (align < need) continue
          links.push({ a, b, d })
        }
      links.sort((p2, q2) => p2.d - q2.d)
      const root = chains2.map((_, i) => i)
      const find2 = (a: number): number => { while (root[a] !== a) { root[a] = root[root[a]]; a = root[a] } return a }
      for (const { a, b, d } of links) {
        const ra = find2(a.c), rb = find2(b.c)
        if (ra === rb) continue
        const A = chains2[ra], B = chains2[rb]
        // the tip must still be a live endpoint of its survivor chain
        const headA = A[0] === a.i2, tailA = A[A.length - 1] === a.i2
        const headB = B[0] === b.i2, tailB = B[B.length - 1] === b.i2
        if ((!headA && !tailA) || (!headB && !tailB)) continue
        const left = tailA ? A : [...A].reverse()
        const right = headB ? B : [...B].reverse()
        const conn: number[] = []
        const n5 = Math.max(1, Math.round(d))
        for (let s5 = 1; s5 < n5; s5++) {
          const fx = Math.round(a.x + ((b.x - a.x) * s5) / n5)
          const fy = Math.round(a.y + ((b.y - a.y) * s5) / n5)
          if (fx < 0 || fy < 0 || fx >= w || fy >= h) continue
          const ii = fy * w + fx
          conn.push(ii)
          bridged.add(ii)
        }
        chains2[ra] = [...left, ...conn, ...right]
        chains2[rb] = []
        root[rb] = ra
      }
    }
    let placed2 = 0
    // pixel i is MATERIAL over [i, i+1): its center is i+0.5 — sampling and
    // the final mm conversion both work in center space, or every bead
    // carries a half-pixel bias (measured -0.125mm on straight bars)
    const mat = (fx: number, fy: number): boolean => {
      const xx = Math.floor(fx), yy = Math.floor(fy)
      return xx >= 0 && yy >= 0 && xx < w && yy < h && grid.bin[yy * w + xx] === 1
    }
    for (const chain of chains2) {
      // EVEN SPACING within the run ("holes must know to space evenly"):
      // each chain's usable span divides into equal steps. Margins are
      // TIP-AWARE: a free stroke end keeps a half-step margin so the run
      // sits centred, but a chain that ends at a JUNCTION runs nearly to
      // it — half-step margins at every junction end stacked into bare
      // patches wherever three strokes met.
      let L = 0
      let maxDt = 0
      for (let ki = 0; ki < chain.length; ki++) {
        if (dt[chain[ki]] > maxDt) maxDt = dt[chain[ki]]
        if (!ki) continue
        const a3 = chain[ki - 1], b3 = chain[ki]
        L += Math.hypot((b3 % w) - (a3 % w), Math.floor(b3 / w) - Math.floor(a3 / w)) / pxPerMm
      }
      // AA specks: a tiny chain of shallow material is noise, not a dot
      if (L < rhythm * 0.5 && maxDt < holeMm * 0.25 * pxPerMm) continue
      const tipStart = nbrs2(chain[0]).length <= 1
      const tipEnd = nbrs2(chain[chain.length - 1]).length <= 1
      const mS = (tipStart ? 0.5 : 0.12) * rhythm
      const mE = (tipEnd ? 0.5 : 0.12) * rhythm
      const span = L - mS - mE
      const n3 = span <= 0 ? 1 : Math.max(1, Math.floor(span / rhythm) + 1)
      const first = span <= 0 ? L / 2 : mS
      const stepEff = n3 > 1 ? span / (n3 - 1) : 0
      let target = first
      let placedN = 0
      let acc = 0
      let px0 = -1, py0 = -1
      for (let ki = 0; ki < chain.length && placedN < n3; ki++) {
        const i2 = chain[ki]
        const x = i2 % w, y = (i2 - x) / w
        if (px0 >= 0) acc += Math.hypot(x - px0, y - py0) / pxPerMm
        px0 = x; py0 = y
        if (acc + 1e-9 < target) continue
        if (acc > target + Math.max(stepEff, rhythm) * 0.45) { placedN++; target += stepEff; continue }
        if (!win(i2) && !bridged.has(i2)) continue
        // Cheap pre-filter: centring is 8 ray-marches per candidate and
        // most candidates sit in lattice-served territory. Re-centring can
        // only shift a bead about half a stroke, so a stone already much
        // closer than the final 0.85-rhythm test will still block it.
        if (nearAny(toMmX(x + 0.5), toMmY(y + 0.5), rhythm * 0.45)) continue
        // CENTER ACROSS THE STROKE ("holes must be centered in fills").
        // Scan 8 directions in pixel-CENTER space, take the NARROWEST
        // material chord (the true cross-stroke section at any angle) and
        // sit at its midpoint, iterated to convergence.
        let qx = x + 0.5, qy = y + 0.5
        // a stone may only re-centre within ITS OWN stroke: where a loop's
        // two strokes converge the chords all measure the MERGED region, and
        // centring on that pulled stones off their line into a zigzag at the
        // apex ("i dont understand the decision for the top of this l") —
        // if no chord is stroke-sized, the skeleton point stands.
        const spanCap = dt[i2] * 2 * 1.6 + 2
        for (let it2 = 0; it2 < 2; it2++) {
          const maxT = holeMm * 2 * pxPerMm
          let bestSpan = Infinity
          let bestMid = 0, bestNx = 0, bestNy = 0
          for (let d8 = 0; d8 < 8; d8++) {
            const ang = (d8 * Math.PI) / 8
            const nx = Math.cos(ang), ny = Math.sin(ang)
            let tP = 0
            while (tP < maxT && mat(qx + nx * (tP + 0.25), qy + ny * (tP + 0.25))) tP += 0.25
            let tN = 0
            while (tN < maxT && mat(qx - nx * (tN + 0.25), qy - ny * (tN + 0.25))) tN += 0.25
            const span2 = tP + tN
            if (span2 <= spanCap && span2 < bestSpan) { bestSpan = span2; bestMid = (tP - tN) / 2; bestNx = nx; bestNy = ny }
          }
          if (!isFinite(bestSpan)) break
          qx += bestNx * bestMid
          qy += bestNy * bestMid
        }
        const q = { x: toMmX(qx), y: toMmY(qy) }
        if (!clearOfOutline(q)) continue
        if (nearAny(q.x, q.y, rhythm * 0.85)) continue
        if (!idx.canPlace(q)) continue
        idx.add(q)
        out.push(q)
        nearAdd(q)
        nearSynced = out.length
        beadStones.add(q)
        placed2++
        placedN++
        target += stepEff
      }
    }
    return placed2
  }

  // MONO-RUN FILL. When the artwork's typical stroke cannot hold two clean
  // rows (width p90 under ~1.9 stones), mixing lattice islands, centered
  // rows and rescue beads reads as clumps-and-gaps ("this is dense fill").
  // Script lettering at stroke ≈ stone width wants ONE mechanism: a single
  // continuous bead run along every stroke's skeleton. Wide art never
  // enters — its p90 fails the test and the normal machinery runs.
  if (!fixedPts.length) {
    const ds2: number[] = []
    for (let i = 0; i < w * h; i++) if (grid.bin[i]) ds2.push(dt[i])
    ds2.sort((a, b) => a - b)
    const p90w = ds2.length ? (ds2[Math.floor(ds2.length * 0.9)] * 2) / pxPerMm : 0
    if (ds2.length && p90w < holeMm * 1.9) {
      const placed = beadSkeleton((i2) => dt[i2] >= 0.3)
      if ((globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.SC_DBG)
        console.error(`mono-run: p90w=${p90w.toFixed(2)} placed=${placed}`)
      return out
    }
  }

  // bounds of everything a stone could occupy
  let minX = w
  let maxX = -1
  let minY = h
  let maxY = -1
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (fillable(x, y)) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
  if (maxX < 0) return []

  const stepX = rhythm
  // brick rows sit closer together so a stone keeps the same distance to the
  // two it nests between as to the two beside it
  const stepY = brick ? (rhythm * Math.sqrt(3)) / 2 : rhythm

  // Centre the lattice on the shape so the margins match on both sides —
  // anchoring it at a corner leaves a fat gap on one edge and a shaved row on
  // the other. Centring is also what keeps identical letters identical: the
  // anchor comes from the glyph's own extent, never from where it sits in the
  // word.
  const spanX = toMmX(maxX) - toMmX(minX)
  const spanY = toMmY(maxY) - toMmY(minY)
  const nCols = Math.max(1, Math.floor(spanX / stepX) + 1)
  const nRows = Math.max(1, Math.floor(spanY / stepY) + 1)
  const baseX = toMmX(minX) + (spanX - (nCols - 1) * stepX) / 2
  const baseY = toMmY(minY) + (spanY - (nRows - 1) * stepY) / 2

  // Walk the lattice at a given offset. `exact` decides each stone the slow,
  // accurate way; the cheap pixel test is only ever used to SCORE offsets
  // against each other, never to place a stone.
  // Distance to the OUTLINE STONES' PATH (or to the glyph edge when there is
  // no outline), as a field: one lookup answers "how far is this point from
  // the wall" for the lattice's offset search and for the concentric rings.
  let wallDt: Float32Array = dt
  if (fixedPts.length) {
    const wallBin = new Uint8Array(grid.bin)
    const zero = (xMm: number, yMm: number) => {
      const xi = Math.round(xMm * pxPerMm + padPx)
      const yi = Math.round(yMm * pxPerMm + padPx)
      if (xi >= 0 && yi >= 0 && xi < w && yi < h) wallBin[yi * w + xi] = 0
    }
    for (const s2 of fixedPts) zero(s2.x, s2.y)
    for (const { a, b } of segs) {
      const n2 = Math.max(1, Math.ceil((Math.hypot(b.x - a.x, b.y - a.y) * pxPerMm) / 0.5))
      for (let i = 0; i <= n2; i++) zero(a.x + ((b.x - a.x) * i) / n2, a.y + ((b.y - a.y) * i) / n2)
    }
    wallDt = distanceTransform({ bin: wallBin, w, h, pxPerMm, padPx })
  }
  const wallAt = (xMm: number, yMm: number) => {
    const xi = Math.round(xMm * pxPerMm + padPx)
    const yi = Math.round(yMm * pxPerMm + padPx)
    if (xi < 0 || yi < 0 || xi >= w || yi >= h) return 0
    return wallDt[yi * w + xi] / pxPerMm
  }

  const walk = (dx: number, dy: number, exact: boolean): Pt[] => {
    const got: Pt[] = []
    for (let r = -1; r <= nRows; r++) {
      const yMm = baseY + dy + r * stepY
      // a brick row is offset half a step; both need a spare candidate at each
      // end so the offset cannot shorten the row
      const shift = brick && ((r % 2) + 2) % 2 === 1 ? stepX / 2 : 0
      for (let c = -1; c <= nCols; c++) {
        const xMm = baseX + dx + c * stepX + shift
        if (!exact) {
          if (!fillable(Math.round(xMm * pxPerMm + padPx), Math.round(yMm * pxPerMm + padPx)))
            continue
          got.push({ x: xMm, y: yMm })
          continue
        }
        const p = { x: xMm, y: yMm }
        if (dtAt(xMm, yMm) < minPx) continue
        {
          const lbl2 = compAt(xMm, yMm)
          if (compRows[lbl2] || compDot[lbl2]) continue // rows/dots own these
        }
        // candidate: inside the fill area. 1 = placed, 2 = refused by the wall
        if (!clearOfOutline(p)) {
          rowStat.push(2)
          rowPt.push(p)
          continue
        }
        if (!idx.canPlace(p)) continue
        rowStat.push(1)
        rowPt.push(p)
        got.push(p)
      }
      // ROW COHERENCE. A run of candidates along one row is a row or it is
      // nothing. A row running beside a wall at the clearance boundary is
      // refused stone by stone as the wall wobbles — three stones, a gap,
      // two more — and those survivors read as mistakes. The tell is a
      // refusal BETWEEN two placed stones: a run that merely ends at a wall
      // (a lattice row crossing a diagonal leg) is refused only at its ends
      // and keeps what it has. A run with a quarter or more of its candidates
      // refused in its interior is dropped whole; the offset search then
      // favours a lattice phase whose rows clear.
      let i0 = 0
      while (i0 < rowStat.length) {
        let i1 = i0
        while (i1 + 1 < rowStat.length && Math.hypot(rowPt[i1 + 1].x - rowPt[i1].x, rowPt[i1 + 1].y - rowPt[i1].y) < stepX * 1.05) i1++
        let first = -1
        let last = -1
        for (let i = i0; i <= i1; i++) if (rowStat[i] === 1) { if (first < 0) first = i; last = i }
        if (first >= 0) {
          let inner = 0
          for (let i = first; i <= last; i++) if (rowStat[i] === 2) inner++
          if (inner > 0 && inner >= (last - first + 1) * 0.25)
            for (let i = i0; i <= i1; i++) if (rowStat[i] === 1) got.splice(got.indexOf(rowPt[i]), 1)
        }
        i0 = i1 + 1
      }
      rowStat.length = 0
      rowPt.length = 0
    }
    return got
  }
  const rowStat: number[] = []
  const rowPt: Pt[] = []

  // Trim a path's ends back to legal positions, then push each end out along
  // its own tangent (direction over the last ~2mm) by up to `maxMm`, as long
  // as the positions stay legal. A row traced from a band that stops short
  // of a stroke's end reaches the end this way, instead of ending a stone
  // early and leaving the end hollow.
  const extendEnds = (pth: Pt[], maxMm: number, legal: (q: Pt) => boolean) => {
    while (pth.length && !legal(pth[0])) pth.shift()
    while (pth.length && !legal(pth[pth.length - 1])) pth.pop()
    if (pth.length < 2) return
    const grow = (atStart: boolean) => {
      const n2 = pth.length
      const end = atStart ? pth[0] : pth[n2 - 1]
      let k = atStart ? 0 : n2 - 1
      const step = atStart ? 1 : -1
      while (k + step >= 0 && k + step < n2 && Math.hypot(pth[k + step].x - end.x, pth[k + step].y - end.y) < 2) k += step
      const back = pth[k]
      const l = Math.hypot(end.x - back.x, end.y - back.y)
      if (l < 1e-6) return
      const ux = (end.x - back.x) / l
      const uy = (end.y - back.y) / l
      for (let t = 0.5; t <= maxMm + 1e-9; t += 0.5) {
        const q = { x: end.x + ux * t, y: end.y + uy * t }
        if (!legal(q)) break
        if (atStart) pth.unshift(q)
        else pth.push(q)
      }
    }
    grow(true)
    grow(false)
  }
  const onMaterial = (q: Pt) => {
    const xi = Math.round(q.x * pxPerMm + padPx)
    const yi = Math.round(q.y * pxPerMm + padPx)
    return xi >= 0 && yi >= 0 && xi < w && yi < h && grid.bin[yi * w + xi] === 1
  }
  // Skeleton rows from a mask: trace, bridge junction breaks, place even
  // rows, keep only coherent runs of 3+. Returns whether any run landed.
  const rowsFromMask = (m: Uint8Array, nearOut = rhythm * 1.05, extendMm = 0): boolean => {
    let placedAny = false
    const skel = skeletonize(m, w, h)
    const traced = traceSkeleton(skel, w, h)
      .map((pp) => smoothPath(pp, 5).map((q) => ({ x: toMmX(q.x), y: toMmY(q.y) })))
      .sort((a, b) => b.length - a.length)
    // Bridge junction breaks. The skeleton fractures at every fork, and a
    // row that restarts its beat at each fragment reads ragged — the break
    // lands mid-stroke where nothing in the material justifies it. Join
    // fragments whose endpoints nearly touch (longest first, so stubs
    // attach to trunks, not to each other) and let one beat flow through.
    const pool = [...traced]
    const paths: Pt[][] = []
    const dd = (p: Pt, q: Pt) => Math.hypot(p.x - q.x, p.y - q.y)
    while (pool.length) {
      let curP = pool.shift() as Pt[]
      let grew = true
      while (grew) {
        grew = false
        for (let k = 0; k < pool.length; k++) {
          const c = pool[k]
          const lim = rhythm * 1.8
          const a0 = curP[0], a1 = curP[curP.length - 1]
          const b0 = c[0], b1 = c[c.length - 1]
          // Join only where the second fragment CONTINUES the first: at a
          // fork the stem's two halves join through the junction, and the
          // leg that forks off stays its own row. Joining by proximity alone
          // chained a stem into a leg into a stub, a path that doubled back
          // on itself and could not hold an even run.
          const dirAt = (pth: Pt[], atEnd: boolean): Pt | null => {
            const n2 = pth.length
            const e = atEnd ? pth[n2 - 1] : pth[0]
            let k2 = atEnd ? n2 - 1 : 0
            const st = atEnd ? -1 : 1
            while (k2 + st >= 0 && k2 + st < n2 && dd(pth[k2 + st], e) < 2) k2 += st
            const bk = pth[k2]
            const l = dd(e, bk)
            return l < 1e-6 ? null : { x: (e.x - bk.x) / l, y: (e.y - bk.y) / l }
          }
          // outgoing direction of curP's end must agree with the gap and
          // with the incoming direction of c's start
          const straight = (outDir: Pt | null, from: Pt, to: Pt, inDir: Pt | null) => {
            const l = dd(from, to)
            if (l < 1e-6) return true
            const g = { x: (to.x - from.x) / l, y: (to.y - from.y) / l }
            const cos = 0.5 // 60°
            if (outDir && outDir.x * g.x + outDir.y * g.y < cos) return false
            if (inDir && inDir.x * g.x + inDir.y * g.y < cos) return false
            return true
          }
          const rev = (pth: Pt[]) => [...pth].reverse()
          if (dd(a1, b0) <= lim && straight(dirAt(curP, true), a1, b0, dirAt(c, false))) curP = curP.concat(c)
          else if (dd(a1, b1) <= lim && straight(dirAt(curP, true), a1, b1, dirAt(rev(c), false))) curP = curP.concat(rev(c))
          else if (dd(a0, b1) <= lim && straight(dirAt(c, true), b1, a0, dirAt(curP, false))) curP = c.concat(curP)
          else if (dd(a0, b0) <= lim && straight(dirAt(rev(c), true), b0, a0, dirAt(curP, false))) curP = rev(c).concat(curP)
          else continue
          pool.splice(k, 1)
          grew = true
          break
        }
      }
      paths.push(curP)
    }
    paths.sort((a, b) => b.length - a.length)
    if (extendMm > 0) {
      const legal = (q: Pt) =>
        onMaterial(q) && dtAt(q.x, q.y) >= minPx && clearOfOutline(q) &&
        !out.some((o) => Math.hypot(o.x - q.x, o.y - q.y) < nearOut)
      for (const pth of paths) extendEnds(pth, extendMm, legal)
    }
    for (const pth of paths) {
      let len = 0
      for (let k = 1; k < pth.length; k++)
        len += Math.hypot(pth[k].x - pth[k - 1].x, pth[k].y - pth[k - 1].y)
      if (len < rhythm) continue
      const RDBG = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.SC_DBG
      const why = [0, 0, 0]
      const raw = placeOpenEven(pth, pitch, idx, rhythm)
      const got = raw.filter((q) => {
        const drop = (k: number) => {
          why[k]++
          idx.remove(q)
          return false
        }
        if (dtAt(q.x, q.y) < minPx) return drop(0)
        if (!clearOfOutline(q)) {
          if (RDBG) {
            let dmin = Infinity
            for (const f2 of fixedPts) dmin = Math.min(dmin, Math.hypot(f2.x - q.x, f2.y - q.y))
            console.error(`    wall-refused (${q.x.toFixed(1)},${q.y.toFixed(1)}) nearest outline stone ${dmin.toFixed(2)} need ${outlineNeed.toFixed(2)} wallDt ${wallAt(q.x, q.y).toFixed(2)}`)
          }
          return drop(1)
        }
        // the lattice already covers here — rows only fill its holes
        if (out.some((o) => Math.hypot(o.x - q.x, o.y - q.y) < nearOut)) return drop(2)
        return true
      })
      if (RDBG) console.error(`  skel path len=${len.toFixed(1)} pts=${pth.length} from (${pth[0].x.toFixed(1)},${pth[0].y.toFixed(1)}) to (${pth[pth.length - 1].x.toFixed(1)},${pth[pth.length - 1].y.toFixed(1)}) raw=${raw.length} kept=${got.length} dropped(inset,wall,near)=${why.join(',')}`)
      // Coherence: an interior row is a RUN or it is nothing. Mixed
      // outline/fill sizes put the medial right at the wall-clearance
      // boundary, and the legality flicker shredded rows into singles and
      // pairs that read as mistakes. Keep only runs of 3+ consecutive
      // stones on the beat; release the fragments.
      const runs: Pt[][] = []
      let cur: Pt[] = []
      for (const q of got) {
        if (!cur.length || Math.hypot(q.x - cur[cur.length - 1].x, q.y - cur[cur.length - 1].y) <= rhythm * 1.6) cur.push(q)
        else {
          runs.push(cur)
          cur = [q]
        }
      }
      if (cur.length) runs.push(cur)
      for (const r of runs) {
        if (r.length >= 3) {
          placedAny = true
          out.push(...r)
        } else for (const q of r) idx.remove(q)
      }
    }
    return placedAny
  }

  // CONCENTRIC: rows that follow the stroke.
  //
  // Rings are iso-contours of the distance to the OUTLINE STONES' PATH (or
  // to the glyph edge when there is no outline), stepped one rhythm apart.
  // Measuring from the outline path instead of the glyph edge matters: the
  // first ring sits exactly one clearance from the wall, so every stone on
  // it is legal against every outline stone whatever the two pitches do,
  // and there is no beat between the outline's rhythm and the fill's. Two
  // iso-contours a rhythm apart are never closer than a rhythm, so ring-to-
  // ring spacing is legal by construction too.
  //
  // Where a stroke runs out of width the last ring would be a sliver loop
  // whose two sides cull each other to a stipple. A component thinner than
  // half a row gets its SPINE instead: one even row down the stroke's
  // medial axis, the way a hand-set fill finishes a stroke. A component that
  // can hold one more ring and still has a pitch of depth left gets both.
  //
  // Stroke-like and dot components are excluded — they keep their centered-
  // row / single-stone treatment from the salvage pass below, same as under
  // the lattice.
  const concentricRings = (): Pt[] => {
    const got: Pt[] = []
    const CDBG = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.SC_DBG
    // +0.2: the marching-squares contour sits half a pixel outside the
    // thresholded region, so a ring at exactly the floor loses stones to
    // rounding
    const rowStep = rhythm + 0.35
    const startOff = fixedPts.length ? outlineNeed + 0.25 : startInsetMm + 0.3

    // Marching squares traces a pixel staircase up to ~27% longer than the
    // true curve; smooth it and resample to ~1mm chords so arc length
    // converges to the real curve before the ring is divided.
    const smoothClosed = (poly: Pt[]): Pt[] => {
      let pts = poly
      for (let pass = 0; pass < 6; pass++) {
        const n = pts.length
        const nx: Pt[] = new Array(n)
        for (let i = 0; i < n; i++) {
          const a = pts[(i - 1 + n) % n]
          const b = pts[i]
          const c2 = pts[(i + 1) % n]
          nx[i] = { x: (a.x + 2 * b.x + c2.x) / 4, y: (a.y + 2 * b.y + c2.y) / 4 }
        }
        pts = nx
      }
      return pts
    }
    const chordStep = Math.min(1, pitch / 4)
    const decimate = (poly: Pt[]): Pt[] => {
      const kept: Pt[] = [poly[0]]
      for (const p of poly) {
        const last = kept[kept.length - 1]
        if (Math.hypot(p.x - last.x, p.y - last.y) >= chordStep) kept.push(p)
      }
      while (
        kept.length > 1 &&
        Math.hypot(kept[kept.length - 1].x - kept[0].x, kept[kept.length - 1].y - kept[0].y) <
          chordStep / 2
      )
        kept.pop()
      return kept
    }
    // One ring. A ring is an offset of the wall path, so along a stroke it
    // is two straight sides joined by tight arcs around the stroke's ends
    // (radius = the offset). Dividing the whole loop evenly puts the beat's
    // remainder into those arcs and leaves the sides uneven; instead the
    // loop is cut at every tight bend and each straight stretch is laid as
    // its own even run, the way the outline lays a glyph's edges. A loop
    // with no tight bend (the ring inside an O) is divided as a whole.
    const validate = (p: Pt) =>
      dtAt(p.x, p.y) >= minPx && clearOfOutline(p)
    const placeLoop = (ring: Pt[], accept: (p: Pt) => boolean = () => true) => {
      const n = ring.length
      if (n < 3) return
      let per = 0
      for (let i = 0; i < n; i++) {
        const a = ring[i]
        const b = ring[(i + 1) % n]
        per += Math.hypot(b.x - a.x, b.y - a.y)
      }
      if (per < pitch * 1.6) {
        let cx = 0
        let cy = 0
        for (const p of ring) {
          cx += p.x
          cy += p.y
        }
        const c = { x: cx / n, y: cy / n }
        if (accept(c) && validate(c) && idx.canPlace(c)) {
          idx.add(c)
          got.push(c)
          out.push(c)
        }
        return
      }
      // turning angle over a ±1mm window; a stroke-end arc of radius L turns
      // ~30° across it, a straight side 0°
      const kk = Math.max(1, Math.round(1 / chordStep))
      const cut = new Uint8Array(n)
      let anyCut = 0
      for (let i = 0; i < n; i++) {
        const a = ring[(i - kk + n) % n]
        const b = ring[i]
        const c = ring[(i + kk) % n]
        const t1 = Math.atan2(b.y - a.y, b.x - a.x)
        const t2 = Math.atan2(c.y - b.y, c.x - b.x)
        let d = Math.abs(t2 - t1)
        if (d > Math.PI) d = 2 * Math.PI - d
        if (d > (15 * Math.PI) / 180 || !accept(b)) {
          cut[i] = 1
          anyCut = 1
        }
      }
      const commit = (placed: Pt[]) => {
        for (const p of placed) {
          if (!validate(p)) {
            idx.remove(p)
            continue
          }
          got.push(p)
          out.push(p)
        }
      }
      if (!anyCut) {
        // whole ring: equal division, count never under the floor, best of
        // 12 phases, complete ring preferred (placeRing's own rules)
        const placed = placeRing(ring, pitch, idx, 12, rhythm)
        commit(placed)
        return
      }
      // straight stretches between cuts, walked cyclically from a cut point;
      // longest first, so a stroke's two long sides are laid before the
      // short cap across its end has to fit between them — the other way
      // round the caps' stones push one side off its beat
      let s0 = 0
      while (s0 < n && !cut[s0]) s0++
      const runs: { pts: Pt[]; len: number }[] = []
      let run: Pt[] = []
      const flush = () => {
        if (run.length >= 2) {
          let len = 0
          for (let i = 1; i < run.length; i++) len += Math.hypot(run[i].x - run[i - 1].x, run[i].y - run[i - 1].y)
          if (len >= pitch * 0.9) runs.push({ pts: run, len })
        }
        run = []
      }
      for (let j = 1; j <= n; j++) {
        const i = (s0 + j) % n
        if (cut[i]) flush()
        else run.push(ring[i])
      }
      flush()
      runs.sort((a, b) => b.len - a.len)
      const legalRing = (q: Pt) =>
        onMaterial(q) && dtAt(q.x, q.y) >= minPx && clearOfOutline(q) &&
        !out.some((o) => Math.hypot(o.x - q.x, o.y - q.y) < pitch + 0.05)
      for (const r of runs) {
        // the loop rounds off a row step before the stroke's end; run the
        // row straight on to where the lattice would have stopped
        extendEnds(r.pts, rowStep, legalRing)
        if (r.pts.length < 2) continue
        const placed = placeOpenEven(r.pts, pitch, idx, rhythm)
        if (CDBG) console.error(`    run len=${r.len.toFixed(1)} from (${r.pts[0].x.toFixed(1)},${r.pts[0].y.toFixed(1)}) to (${r.pts[r.pts.length - 1].x.toFixed(1)},${r.pts[r.pts.length - 1].y.toFixed(1)}) placed=${placed.length}`)
        commit(placed)
      }
    }

    const ringBin = new Uint8Array(w * h)
    const compBin = new Uint8Array(w * h)
    const spined = new Uint8Array(w * h) // pixels already finished by a spine row
    const tmp = new Uint8Array(w * h)
    const spine = (m: Uint8Array) => {
      // The band a spine is traced from stops a row step short of the ring
      // beside it at every stroke end (it is the deeper iso-contour), so a
      // centre row traced from it alone ends a stone early. The traced line
      // is extended a row step along its own end tangents and the per-stone
      // clearance checks trim it where it meets the cap.
      // two row steps: the skeleton trace also erodes the band's ends
      rowsFromMask(m, pitch * 0.98, rowStep * 2)
      for (let i = 0; i < w * h; i++) if (m[i]) spined[i] = 1
    }
    // local width: a pixel is THICK when it is covered by an inscribed disk
    // of radius >= half a pitch (a morphological opening), so two ring sides
    // there are at least a pitch apart. Everything else is sliver.
    const r0 = (pitch / 2 + 0.1) * pxPerMm
    for (let k = 0; k < 200; k++) {
      const L = k * rowStep + startOff
      const Lpx = L * pxPerMm
      let any = 0
      for (let i = 0; i < w * h; i++) {
        const lbl = fillComps.labels[i]
        ringBin[i] =
          grid.bin[i] && wallDt[i] >= Lpx && !spined[i] && !(lbl > 0 && (compRows[lbl] || compDot[lbl])) ? 1 : 0
        any |= ringBin[i]
      }
      if (!any) break
      const comps = labelComponents(ringBin, w, h)
      if (CDBG) console.error(`ring level ${k} L=${L.toFixed(2)} comps=${comps.count}`)
      for (let c = 1; c <= comps.count; c++) {
        let any2 = 0
        for (let i = 0; i < w * h; i++) {
          compBin[i] = comps.labels[i] === c ? 1 : 0
          any2 |= compBin[i]
        }
        if (!any2) continue
        const dtc = distanceTransform({ bin: compBin, w, h, pxPerMm, padPx })
        let coreAny = 0
        for (let i = 0; i < w * h; i++) {
          tmp[i] = compBin[i] && dtc[i] >= r0 ? 0 : 1
          if (!tmp[i]) coreAny = 1
        }
        if (!coreAny) {
          spine(new Uint8Array(compBin))
          continue
        }
        const toCore = distanceTransform({ bin: tmp, w, h, pxPerMm, padPx })
        const thick = new Uint8Array(w * h)
        const sliver = new Uint8Array(w * h)
        let sliverAny = 0
        for (let i = 0; i < w * h; i++) {
          if (!compBin[i]) continue
          if (toCore[i] <= r0 + 1.5) thick[i] = 1
          else {
            sliver[i] = 1
            sliverAny = 1
          }
        }
        // rings on the thick part's boundary — but only where that boundary
        // is the component's own edge, not the cut where a sliver was split off
        const loops = marchingSquares(thick, w, h).map((cc) =>
          decimate(smoothClosed(cc.map((p) => ({ x: toMmX(p.x), y: toMmY(p.y) })))),
        )
        const onEdge = (p: Pt) => {
          const xi = Math.round(p.x * pxPerMm + padPx)
          const yi = Math.round(p.y * pxPerMm + padPx)
          if (xi < 1 || yi < 1 || xi >= w - 1 || yi >= h - 1) return true
          // the smoothed loop drifts a pixel or two inside the staircase;
          // the sliver cut sits a full r0 inside, so there is room between
          return dtc[yi * w + xi] <= Math.min(r0 / 2, 6)
        }
        const before = got.length
        for (const loop of loops) placeLoop(loop, onEdge)
        if (CDBG) console.error(`  comp ${c}: loops=${loops.map((l) => l.length).join(',')} placed=${got.length - before} sliver=${sliverAny}`)
        if (sliverAny) spine(sliver)
        // a thick region whose remaining depth holds a centre row but not a
        // whole further ring would otherwise be left hollow: spine it now
        const nextPx = (L + rowStep) * pxPerMm
        const remPx = (L + pitch) * pxPerMm
        let remAny = 0
        for (let i = 0; i < w * h; i++) {
          tmp[i] = thick[i] && wallDt[i] >= remPx ? 1 : 0
          remAny |= tmp[i]
        }
        if (!remAny) continue
        const rem = labelComponents(tmp, w, h)
        const hasNext = new Uint8Array(rem.count + 1)
        for (let i = 0; i < w * h; i++) if (rem.labels[i] && wallDt[i] >= nextPx) hasNext[rem.labels[i]] = 1
        for (let rc = 1; rc <= rem.count; rc++) {
          if (hasNext[rc]) continue
          const m = new Uint8Array(w * h)
          for (let i = 0; i < w * h; i++) m[i] = rem.labels[i] === rc ? 1 : 0
          spine(m)
        }
      }
    }
    return got
  }


  // RADIAL: rays from each component's deepest point. The ray count is set so
  // the arc gap between neighbouring rays matches the stone rhythm midway
  // out — spokes read distinctly at the rim and merge toward the centre,
  // where the spacing index thins them to a single centre stone.
  const radialRays = (): Pt[] => {
    const got: Pt[] = []
    const deepAt = new Int32Array(fillComps.count + 1).fill(-1)
    for (let i = 0; i < w * h; i++) {
      const lbl = fillComps.labels[i]
      if (!lbl || compRows[lbl] || compDot[lbl] || !mask[i]) continue
      if (deepAt[lbl] < 0 || dt[i] > dt[deepAt[lbl]]) deepAt[lbl] = i
    }
    const maxR = new Float32Array(fillComps.count + 1)
    for (let i = 0; i < w * h; i++) {
      const lbl = fillComps.labels[i]
      if (!lbl || deepAt[lbl] < 0 || !mask[i]) continue
      const di = deepAt[lbl]
      const r = Math.hypot((i % w) - (di % w), Math.floor(i / w) - Math.floor(di / w)) / pxPerMm
      if (r > maxR[lbl]) maxR[lbl] = r
    }
    for (let lbl = 1; lbl <= fillComps.count; lbl++) {
      const di = deepAt[lbl]
      if (di < 0) continue
      const c = { x: toMmX(di % w), y: toMmY(Math.floor(di / w)) }
      if (dtAt(c.x, c.y) >= minPx && clearOfOutline(c) && idx.canPlace(c)) {
        idx.add(c)
        got.push(c)
      }
      const nRays = Math.max(8, Math.min(72, Math.round((Math.PI * maxR[lbl]) / rhythm)))
      for (let a = 0; a < nRays; a++) {
        const th = (a / nRays) * Math.PI * 2
        const ux = Math.cos(th)
        const uy = Math.sin(th)
        for (let r = rhythm; r <= maxR[lbl] + rhythm; r += rhythm) {
          const p = { x: c.x + ux * r, y: c.y + uy * r }
          if (compAt(p.x, p.y) !== lbl) continue
          if (dtAt(p.x, p.y) < minPx) continue
          if (!clearOfOutline(p)) continue
          if (!idx.canPlace(p)) continue
          idx.add(p)
          got.push(p)
        }
      }
    }
    return got
  }

  // BLUE-NOISE SCATTER. At scatter spacing the lattice reads as thinned
  // rows-and-columns ("the scattered geometry is off") — organic scatter is
  // random positions under the same spacing floor: Poisson-disk darts over
  // a seeded shuffle, so a regen reproduces the identical scatter and the
  // stones still spread evenly within the shape's confines.
  const scatterFill = () => {
    const stride = Math.max(1, Math.floor(pxPerMm / 3))
    const cand: number[] = []
    for (let y = minY; y <= maxY; y += stride)
      for (let x = minX; x <= maxX; x += stride)
        if (fillable(x, y)) cand.push(y * w + x)
    let seed = (2463534242 ^ (w * 31 + h)) >>> 0
    const rnd = () => {
      seed ^= seed << 13; seed >>>= 0
      seed ^= seed >>> 17
      seed ^= seed << 5; seed >>>= 0
      return seed / 4294967296
    }
    for (let i = cand.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1))
      const t = cand[i]; cand[i] = cand[j]; cand[j] = t
    }
    for (const i2 of cand) {
      const x = i2 % w, y = (i2 - x) / w
      // jitter inside the sample cell so positions aren't grid-quantised
      const jx = x + 0.5 + (rnd() - 0.5) * stride * 0.8
      const jy = y + 0.5 + (rnd() - 0.5) * stride * 0.8
      if (!fillable(Math.round(jx - 0.5), Math.round(jy - 0.5))) continue
      const q = { x: toMmX(jx), y: toMmY(jy) }
      if (!clearOfOutline(q)) continue
      // the scatter DISTANCE is the rhythm; the index only knows the floor
      if (out.some((o) => Math.hypot(o.x - q.x, o.y - q.y) < rhythm * 0.9)) continue
      if (!idx.canPlace(q)) continue
      idx.add(q)
      out.push(q)
    }
  }

  if (style === 'concentric') {
    concentricRings()
  } else if (style === 'radial') {
    out.push(...radialRays())
  } else if ((style === 'brick' || style === 'grid') && rhythm - holeMm >= 6) {
    // the Scatter spacing chip sets an 8mm design gap, which arrives as the
    // RHYTHM (legality gap is clamped at 1.2) — spacing this open wants
    // organic placement, not a drained lattice
    scatterFill()
  } else {
    // Centring gives even margins but pins the lattice's phase, and a pocket
    // that could hold a row or column can miss it by less than a step — a B's
    // outer bowl comes out a column short, an R's leg gets one column where it
    // has room for two. Slide the lattice, as one rigid piece, to whichever
    // offset seats the most stones. Every row and column stays aligned; only
    // where the pattern sits changes.
    //
    // Scored on the pixel mask, which is ~200x cheaper than the exact test:
    // scoring 36 offsets exactly locks the UI for seconds on a long word.
    const STEPS = 6
    const scored: { dx: number; dy: number; n: number }[] = []
    for (let iy = 0; iy < STEPS; iy++)
      for (let ix = 0; ix < STEPS; ix++) {
        const dx = (ix / STEPS) * stepX
        const dy = (iy / STEPS) * stepY
        scored.push({ dx, dy, n: walk(dx, dy, false).length })
      }
    // The cheap score can rank an offset the exact test then dislikes, so
    // re-check the leading few exactly and keep the real winner.
    scored.sort((a, b) => b.n - a.n)
    let best: Pt[] = []
    for (const s of scored.slice(0, 4)) {
      const got = walk(s.dx, s.dy, true)
      if (got.length > best.length) best = got
    }
    for (const p of best) {
      idx.add(p)
      out.push(p)
    }
  }
  const FDBG = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.SC_DBG
  if (FDBG) console.error(`fill: lattice=${out.length} comps=${fillComps.count} rows=${Array.from(compRows).filter(Boolean).length} dots=${Array.from(compDot).filter(Boolean).length}`)

  // NARROW-CHANNEL SALVAGE. The rigid lattice cannot be everywhere: a stroke
  // whose interior channel is barely a stone wide holds a legal position only
  // if the lattice phase happens to land in it, so a word's stems and curves
  // came out empty while its wide bars filled. Where the artwork is genuinely
  // stroke-like (too narrow for two lattice rows), run ONE centered row along
  // the channel's own midline — exactly what a hand-set fill does there. Wide
  // regions never qualify (their skeleton is deep inside covered area), so
  // solid shapes keep the pure lattice.
  const dotStones = new Set<Pt>()
  {
    const cm = new Uint8Array(w * h)
    // SCRIPT GLYPHS: when the lattice found almost nothing, the glyph is all
    // stroke. The clearance-stamped mask shatters into pockets under mixed
    // outline/fill sizes, and rows derived pocket-by-pocket come out as
    // scatter (Doc, Spirit!, 2026-10-25). Derive the rows from the
    // MATERIAL's own skeleton instead — continuous, exactly what fill-only
    // mode does — and let per-stone legality plus the run cull drop what
    // the walls refuse.
    // The same shattering hits any STROKE-LIKE pocket under an outline: the
    // clearance stamp pinches the channel wherever the walls wobble in, the
    // pocket's skeleton comes out in pieces, and a condensed K's stem gets
    // its centre row in the top half only. So every material component that
    // holds a stroke-like pocket is rowed from its own skeleton too; the
    // per-stone checks and the 3+ run cull keep those rows honest.
    let anyStrokePocket = false
    for (let lbl = 1; lbl <= fillComps.count; lbl++) if (compRows[lbl]) anyStrokePocket = true
    const materialRows = fixedPts.length > 0 && (out.length < 3 || anyStrokePocket)
    if (materialRows) {
      const mat2 = labelComponents(grid.bin, w, h)
      const wanted = new Uint8Array(mat2.count + 1)
      if (out.length < 3) wanted.fill(1)
      else
        for (let i = 0; i < w * h; i++) {
          const lbl = fillComps.labels[i]
          if (lbl && compRows[lbl] && mat2.labels[i]) wanted[mat2.labels[i]] = 1
        }
      // The channel: material at least the nesting distance from the wall
      // path (a fill stone may sit that close to the wall midway between
      // two outline stones). Its skeleton is the stroke's own midline with
      // far smaller end forks than the whole letter's skeleton has.
      let medD = 0
      {
        const ds = segs.map((sg) => Math.hypot(sg.b.x - sg.a.x, sg.b.y - sg.a.y)).sort((p2, q2) => p2 - q2)
        medD = ds.length ? ds[ds.length >> 1] : 0
      }
      const sagNeed = Math.sqrt(Math.max(0, outlineNeed * outlineNeed - (medD / 2) ** 2)) + 0.1
      const sagPx = sagNeed * pxPerMm
      for (let ml = 1; ml <= mat2.count; ml++) {
        if (!wanted[ml]) continue
        let any = false
        for (let i = 0; i < w * h; i++) {
          cm[i] = mat2.labels[i] === ml && wallDt[i] >= sagPx ? 1 : 0
          if (cm[i]) any = true
        }
        if (any) rowsFromMask(cm, rhythm * 1.05, rhythm)
      }
    }
    for (let lbl = 1; lbl <= fillComps.count; lbl++) {
      if (compDot[lbl]) {
        // one stone, dead centre of the dot
        let best = -1
        let bestD = 0
        for (let i = 0; i < w * h; i++)
          if (fillComps.labels[i] === lbl && dt[i] > bestD) {
            bestD = dt[i]
            best = i
          }
        if (best >= 0) {
          const q = { x: toMmX(best % w), y: toMmY(Math.floor(best / w)) }
          if (clearOfOutline(q) && idx.canPlace(q)) {
            idx.add(q)
            out.push(q)
            dotStones.add(q)
          }
        }
        continue
      }
      if (!compRows[lbl]) continue // lattice territory: no centered rows
      if (materialRows) continue // the material pass already rowed this glyph
      let area = 0
      let deepest = -1
      let deepD = 0
      for (let i = 0; i < w * h; i++) {
        cm[i] = fillComps.labels[i] === lbl ? 1 : 0
        if (cm[i]) {
          area++
          if (dt[i] > deepD) {
            deepD = dt[i]
            deepest = i
          }
        }
      }
      if (area < (pitch * pxPerMm) ** 2 * 0.25) continue
      const rowPlaced = rowsFromMask(cm)
      // a channel whose skeleton yielded nothing — a note head's interior,
      // too big for the dot rule, too small for a traceable path — still
      // deserves its deepest-point stone rather than sitting hollow
      if (!rowPlaced && deepest >= 0) {
        const q = { x: toMmX(deepest % w), y: toMmY(Math.floor(deepest / w)) }
        if (clearOfOutline(q) && idx.canPlace(q)) {
          idx.add(q)
          out.push(q)
          dotStones.add(q)
        }
      }
      // COVERAGE PASS — FILL-ONLY designs. The skeleton rows are the pretty
      // answer when the trace succeeds, but script glyphs routinely defeat
      // it: a loop's skeleton is a closed ring the tracer can't walk, a
      // taper shatters into stubs shorter than one rhythm (skipped above).
      // In fill-only mode the stones ARE the lettering, so bare beats ugly:
      // greedy densest-first packing covers what the rows missed. With an
      // OUTLINE present the outline already draws the shape — greedy
      // scatter inside it reads as noise, so the pass is skipped and the
      // interior keeps only its coherent rows (Doc, 2026-10-25, Spirit!).
      if (!fixedPts.length) {
        const stride = Math.max(1, Math.floor((pitch * pxPerMm) / 3))
        const cand: number[] = []
        for (let yy = 0; yy < h; yy += stride) {
          const row = yy * w
          for (let xx = 0; xx < w; xx += stride) {
            const i2 = row + xx
            if (cm[i2] && mask[i2] && dt[i2] >= minPx) cand.push(i2)
          }
        }
        cand.sort((a, b) => dt[b] - dt[a])
        const nearR = rhythm * 0.95
        for (const i2 of cand) {
          const q = { x: toMmX(i2 % w), y: toMmY(Math.floor(i2 / w)) }
          if (!clearOfOutline(q)) continue
          if (out.some((o) => Math.hypot(o.x - q.x, o.y - q.y) < nearR)) continue
          if (!idx.canPlace(q)) continue
          idx.add(q)
          out.push(q)
        }
      }
    }
  }

  // NARROW-STROKE RESCUE (fill-only). A stroke narrower than the stone has
  // no pixel passing the full inset, so it never even becomes a fill
  // component — monoline/hairline scripts went bare in whole segments
  // ("stone fills arent complete"; Shorelines at 48mm placed ONE stone in a
  // ten-letter word, median stroke 1.2mm vs a 3.1mm stone). In fill-only
  // mode the stones ARE the lettering: the stroke's CENTERLINE carries
  // stones that overhang the hairline, the way a hand-set design beads a
  // script. The medial test keeps this off the edge bands of wide areas —
  // a candidate must be a local dt maximum, i.e. ON the stroke's spine.
  if (!fixedPts.length) {
    // RESCUE: bead the FULL skeleton wherever the lattice left a hole.
    // The old dt < inset window kept this off wide areas but also off the
    // MIDDLE of tapering limbs — a hand-drawn star's arms were too wide
    // for the window and too narrow for the lattice's phase, so each arm
    // went bare ("DENSE FILL ON A HAND DRAWN ELEMENTS"). The walker's own
    // proximity check (no bead within 0.85 rhythms of an existing stone)
    // is the correct wide-area guard: lattice-served regions reject every
    // bead, unserved limbs fill end to end.
    const placed = beadSkeleton((i2) => dt[i2] >= 0.3)
    if (FDBG) console.error(`rescue: placed=${placed}`)
  }

  // Law fill: everything placed deterministically above — no relaxation,
  // no gap-insertion. What the laws place is what ships.
  //
  // Except lonely stones: a fill stone with no fill neighbour nearby isn't
  // part of a pattern, it reads as a mistake. That happens when the strokes
  // are too light for a fill and only tiny pockets survive the edge inset.
  // a dot's centre stone is DELIBERATELY alone — the ring around it is
  // outline, not fill, so the lonely-stone cull must not eat it
  if (FDBG) console.error(`fill: total-before-cull=${out.length}`)
  // Except lonely CHAINS: a fill stone is part of the pattern only if it
  // belongs to a run of 3+. Mixed outline/fill sizes can shatter a stroke's
  // interior into pockets that each emit one or two stones — a neighbour
  // test kept those pairs, and they read as mistakes (Doc, Spirit!,
  // 2026-10-25). Group by proximity and drop every chain under 3 stones;
  // a dot's centre stone is DELIBERATELY alone and survives.
  const near = rhythm * 1.6
  const n = out.length
  const parent = Array.from({ length: n }, (_, i2) => i2)
  const find = (a: number): number => {
    while (parent[a] !== a) {
      parent[a] = parent[parent[a]]
      a = parent[a]
    }
    return a
  }
  for (let i2 = 0; i2 < n; i2++)
    for (let j2 = i2 + 1; j2 < n; j2++)
      if (Math.hypot(out[i2].x - out[j2].x, out[i2].y - out[j2].y) <= near) parent[find(i2)] = find(j2)
  const chain = new Map<number, number>()
  for (let i2 = 0; i2 < n; i2++) {
    const r = find(i2)
    chain.set(r, (chain.get(r) ?? 0) + 1)
  }
  const keep = out.filter((p, i2) => dotStones.has(p) || beadStones.has(p) || (chain.get(find(i2)) ?? 0) >= 3)
  return keep
}


// ---------------------------------------------------------------------------
// Per-glyph fill — determinism fix.
//
// The outline works from exact vector contours, but the fill works from a
// raster. Rasterizing a whole word at once lands each glyph on a different
// sub-pixel phase of the grid, so identical letters get slightly different
// distance fields and therefore different fill decisions.
//
// Filling each glyph in its OWN local frame (bbox translated to the origin)
// normalizes that phase: identical glyphs rasterize identically and fill
// identically. Results are translated back and validated against the global
// index so cross-glyph spacing still holds.
// ---------------------------------------------------------------------------
export function fillByGlyph(
  contours: Pt[][],
  holeMm: number,
  gapMm: number,
  startInsetMm: number,
  idx: SpacingIndex,
  fixedPts: Pt[],
  rhythmMm: number,
  style: FillStyle = 'brick',
  outlineHoleMm?: number,
): Pt[] {
  interface Group {
    minX: number
    minY: number
    maxX: number
    maxY: number
    cs: Pt[][]
  }
  const groups: Group[] = []
  for (const c of contours) {
    if (c.length < 3) continue
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const p of c) {
      if (p.x < minX) minX = p.x
      if (p.y < minY) minY = p.y
      if (p.x > maxX) maxX = p.x
      if (p.y > maxY) maxY = p.y
    }
    // attach to any group whose bbox overlaps (a counter sits inside its glyph)
    const hit = groups.find((g) => !(maxX < g.minX || minX > g.maxX || maxY < g.minY || minY > g.maxY))
    if (hit) {
      hit.minX = Math.min(hit.minX, minX)
      hit.minY = Math.min(hit.minY, minY)
      hit.maxX = Math.max(hit.maxX, maxX)
      hit.maxY = Math.max(hit.maxY, maxY)
      hit.cs.push(c)
    } else groups.push({ minX, minY, maxX, maxY, cs: [c] })
  }

  // The outline stones are bigger than the fill stones; recover their radius
  // from the mixed-size minimum the caller built the index with.
  const outlineR = Math.max(idx.defaultR, idx.minDist - idx.gap - idx.defaultR)

  const out: Pt[] = []
  for (const g of groups) {
    const ox = g.minX
    const oy = g.minY
    const local = g.cs.map((c) => c.map((p) => ({ x: p.x - ox, y: p.y - oy })))
    const grid = rasterizeContours(local)
    // outline stones near this glyph, in the glyph's local frame
    const pad = rhythmMm * 3
    const localFixed = fixedPts
      .filter((p) => p.x >= g.minX - pad && p.x <= g.maxX + pad && p.y >= g.minY - pad && p.y <= g.maxY + pad)
      .map((p) => ({ x: p.x - ox, y: p.y - oy }))
    // Mirror the caller's per-radius mode. Built with one argument the local
    // index falls back to a single uniform minimum — the FILL-to-OUTLINE
    // distance — and then demands it between two small fill stones as well.
    // That rejects every second lattice point and leaves the fill
    // checkerboarded, with obvious unfilled space inside every stroke.
    const localIdx = new SpacingIndex(idx.minDist, idx.gap, idx.defaultR)
    if (outlineHoleMm == null) for (const p of localFixed) localIdx.add(p, outlineR)
    const placed = fillStones(grid, holeMm, gapMm, startInsetMm, localIdx, localFixed, rhythmMm, style, outlineHoleMm)
    for (const p of placed) {
      const q = { x: p.x + ox, y: p.y + oy }
      // cross-glyph legality still enforced against the global index
      if (idx.canPlace(q)) {
        idx.add(q)
        out.push(q)
      }
    }
  }
  return out
}
