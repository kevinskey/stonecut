import type { Pt } from './model'

/**
 * Stones along a polyline at the panel's stone pitch.
 *
 * Sharp corners get a stone of their own and each run between corners is
 * divided evenly, never finer than the pitch: equal arc-length stepping
 * straight through a right angle put two stones either side of it at the
 * pitch ALONG the path but only 0.7 pitch apart in a straight line, so every
 * beaded rectangle came out "holes too close" and could not cut.
 *
 * Lives here rather than inside App so the spacing it produces can be
 * measured in a test — it is geometry, not UI.
 */

const CORNER_COS = Math.cos((35 * Math.PI) / 180)

/**
 * Direction change measured over a WINDOW of arc length, not between adjacent
 * points.
 *
 * An image trace is a pixel staircase: adjacent segments meet at 45° or 90°,
 * so comparing neighbours reported a corner at nearly every point of a smooth
 * curve. Every one of those got a stone, and corner stones are held apart
 * only by the hard floor (hole + hardGap, hardGap capped at 1.2 mm) rather
 * than by the requested pitch — so a traced outline came out at roughly one
 * stone per 5 mm no matter what Spacing said. Averaging the direction over
 * ~a stone's width steps over the staircase and leaves the real corners.
 */
function windowDir(path: Pt[], i: number, span: number, closed: boolean, back: boolean): Pt | null {
  const n = path.length
  const from = path[i]
  let walked = 0
  for (let s = 1; s < n; s++) {
    const j = back ? i - s : i + s
    if (!closed && (j < 0 || j > n - 1)) break
    const p = path[((j % n) + n) % n]
    walked += Math.hypot(p.x - from.x, p.y - from.y)
    if (walked >= span || s === n - 1) {
      const dx = p.x - from.x, dy = p.y - from.y
      const d = Math.hypot(dx, dy)
      return d > 1e-9 ? { x: (back ? -dx : dx) / d, y: (back ? -dy : dy) / d } : null
    }
  }
  return null
}

export function beadAlongPath(pts: Pt[], closed: boolean, holeMm: number, gapMm: number, hardGapMm: number): Pt[] {
  if (pts.length < 2) return pts.map((q) => ({ ...q }))
  const rhythm = holeMm + Math.max(gapMm, hardGapMm)
  const minD = holeMm + hardGapMm - 0.01
  // drop zero-length steps so corner detection sees real directions
  const path: Pt[] = []
  for (const q of pts) {
    const l = path[path.length - 1]
    if (!l || Math.hypot(q.x - l.x, q.y - l.y) > 1e-6) path.push(q)
  }
  if (closed && path.length > 1 && Math.hypot(path[0].x - path[path.length - 1].x, path[0].y - path[path.length - 1].y) <= 1e-6) path.pop()
  const n = path.length
  if (n < 2) return [{ ...path[0] }]

  // one stone wide, floored so a tiny stone still steps over trace noise
  const span = Math.max(1.5, holeMm)
  // Windowed detection flags a RUN of points either side of a corner, not a
  // single one. Left as-is they chop the path into sub-pitch runs that can
  // hold no stones, and the stone that does land sits wherever the run began
  // rather than on the corner itself. Collapse each cluster — points within
  // one window of each other along the path — to its sharpest member.
  const flagged: { i: number; dot: number }[] = []
  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) { flagged.push({ i, dot: -1 }); continue }
    const u = windowDir(path, i, span, closed, true)
    const v = windowDir(path, i, span, closed, false)
    if (!u || !v) continue
    const dot = u.x * v.x + u.y * v.y
    if (dot < CORNER_COS) flagged.push({ i, dot })
  }
  const arc: number[] = [0]
  for (let i = 1; i < n; i++) arc[i] = arc[i - 1] + Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y)
  const corners: number[] = []
  for (let f = 0; f < flagged.length;) {
    let g = f, best = f
    while (g + 1 < flagged.length && arc[flagged[g + 1].i] - arc[flagged[g].i] <= span) {
      g++
      if (flagged[g].dot < flagged[best].dot) best = g
    }
    corners.push(flagged[best].i)
    f = g + 1
  }
  // a closed path's first and last clusters may be the same corner
  if (closed && corners.length > 1) {
    const total = arc[n - 1] + Math.hypot(path[0].x - path[n - 1].x, path[0].y - path[n - 1].y)
    if (total - arc[corners[corners.length - 1]] + arc[corners[0]] <= span) corners.pop()
  }

  const out: Pt[] = []
  const far = (q: Pt, d: number) => !out.length || Math.hypot(q.x - out[out.length - 1].x, q.y - out[out.length - 1].y) >= d
  const stepRun = (from: number, to: number, withEnd: boolean) => {
    const seg: { a: Pt; b: Pt; len: number }[] = []
    let total = 0
    // `first` makes this a do-while: the smooth-loop case below calls
    // stepRun(0, 0) meaning "the WHOLE loop", and `i !== to` is false on
    // entry, so it collected no segments and a cornerless shape got exactly
    // one stone. Runs between corners pass from !== to and are unaffected.
    for (let i = from, first = true; first || i !== to; i = (i + 1) % n, first = false) {
      const a = path[i], b = path[(i + 1) % n]
      const len = Math.hypot(b.x - a.x, b.y - a.y)
      seg.push({ a, b, len }); total += len
    }
    if (!seg.length) return
    const build = (k: number) => {
      const made: Pt[] = []
      const step = total / k
      let si = 0, acc = 0
      for (let j = 1; j < k + (withEnd ? 1 : 0); j++) {
        const target = Math.min(j * step, total - 1e-9)
        while (si < seg.length - 1 && acc + seg[si].len < target) { acc += seg[si].len; si++ }
        const t = Math.max(0, Math.min(1, (target - acc) / seg[si].len))
        made.push({ x: seg[si].a.x + (seg[si].b.x - seg[si].a.x) * t, y: seg[si].a.y + (seg[si].b.y - seg[si].a.y) * t })
      }
      return made
    }
    // Stepping by ARC length puts stones closer together in a STRAIGHT LINE
    // than along the path — on a tight curve a pitch just above the floor
    // lands chords just below it, the far() gate dropped every other stone,
    // and the design came out at half the density asked for (measured: a
    // 4.70 mm pitch beading at 8.2 mm). Thin by one stone until the chords
    // clear the floor, so the gate never has to fire mid-run.
    let k = Math.max(1, Math.floor(total / (rhythm * 0.98) + 1e-6))
    let made = build(k)
    while (k > 1) {
      const chain = out.length ? [out[out.length - 1], ...made] : made
      let clears = true
      for (let i = 1; i < chain.length; i++)
        if (Math.hypot(chain[i].x - chain[i - 1].x, chain[i].y - chain[i - 1].y) < minD) { clears = false; break }
      if (clears) break
      made = build(--k)
    }
    for (const q of made) if (far(q, minD)) out.push(q)
  }

  if (!corners.length) {
    // smooth loop: no anchor, divide the whole loop evenly from the start
    out.push({ ...path[0] })
    stepRun(0, 0, false)
  } else {
    for (let c = 0; c < corners.length; c++) {
      const i = corners[c]
      // A corner only earns a stone of its own at the legal floor — it is
      // holding the shape. Everything else must respect the asked-for pitch.
      if (far(path[i], minD)) out.push({ ...path[i] })
      const last = c === corners.length - 1
      if (last && !closed) break
      const to = last ? corners[0] : corners[c + 1]
      // A closed loop with exactly ONE corner wraps to itself here, and
      // from === to means "all the way round" (see stepRun).
      if (i !== to || (closed && corners.length === 1)) stepRun(i, to, false)
    }
  }
  if (closed && out.length > 1 && Math.hypot(out[0].x - out[out.length - 1].x, out[0].y - out[out.length - 1].y) < minD) out.pop()
  return out
}
