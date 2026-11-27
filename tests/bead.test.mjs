import test from 'node:test'
import assert from 'node:assert/strict'
import { beadAlongPath } from '../src/bead.ts'

const HOLE = 3.7           // SS12
const HARD = (g) => Math.max(0.5, Math.min(g, 1.2))
const gaps = (out, closed) => {
  const d = []
  for (let i = 1; i < out.length; i++) d.push(Math.hypot(out[i].x - out[i - 1].x, out[i].y - out[i - 1].y))
  if (closed && out.length > 1) d.push(Math.hypot(out[0].x - out.at(-1).x, out[0].y - out.at(-1).y))
  return d
}

// A RASTER TRACE, which is what Simplify and image tracing actually produce:
// a pixel staircase. Adjacent segments meet at 45/90 degrees even though the
// shape is a smooth circle.
const staircaseCircle = (r, step = 0.3) => {
  const pts = []
  for (let a = 0; a < Math.PI * 2; a += step / r) {
    // snap to a pixel grid — this is the staircase that broke corner detection
    pts.push({ x: Math.round(r * Math.cos(a) / step) * step, y: Math.round(r * Math.sin(a) / step) * step })
  }
  return pts
}

test('a traced circle honours the asked-for spacing, not the hard floor', () => {
  const gap = 6.2
  const out = beadAlongPath(staircaseCircle(13), true, HOLE, gap, HARD(gap))
  const d = gaps(out, true)
  const rhythm = HOLE + gap // 9.9 mm
  const min = Math.min(...d)
  console.log(`staircase circle: ${out.length} stones, gaps ${min.toFixed(2)}–${Math.max(...d).toFixed(2)}mm, asked ${rhythm}`)
  // the old code placed a stone at every staircase step, held apart only by
  // hole + hardGap = 4.89 mm
  assert.ok(min > 7, `closest pair ${min.toFixed(2)}mm — spacing is being ignored`)
  assert.ok(Math.max(...d) < rhythm * 1.25, 'stones further apart than asked')
})

test('raising the spacing really does thin a traced circle', () => {
  const counts = [1, 3, 6.2, 10].map((g) => beadAlongPath(staircaseCircle(13), true, HOLE, g, HARD(g)).length)
  console.log('stones at gap 1 / 3 / 6.2 / 10:', counts.join(' / '))
  for (let i = 1; i < counts.length; i++)
    assert.ok(counts[i] < counts[i - 1], `gap step ${i} did not thin: ${counts.join(',')}`)
})

test('a smooth circle still beads evenly all the way round', () => {
  const smooth = Array.from({ length: 400 }, (_, i) => {
    const a = (i / 400) * Math.PI * 2
    return { x: 13 * Math.cos(a), y: 13 * Math.sin(a) }
  })
  const out = beadAlongPath(smooth, true, HOLE, 2, HARD(2))
  const d = gaps(out, true)
  assert.ok(out.length > 10, `only ${out.length} stones on a smooth loop`)
  assert.ok(Math.max(...d) - Math.min(...d) < 1, 'spacing around a smooth loop should be even')
})

test('a real corner still gets its own stone', () => {
  // 40 mm square, densely sampled
  const side = Array.from({ length: 200 }, (_, i) => i / 199)
  const sq = [
    ...side.map((t) => ({ x: t * 40, y: 0 })),
    ...side.map((t) => ({ x: 40, y: t * 40 })),
    ...side.map((t) => ({ x: 40 - t * 40, y: 40 })),
    ...side.map((t) => ({ x: 0, y: 40 - t * 40 })),
  ]
  const out = beadAlongPath(sq, true, HOLE, 4, HARD(4))
  for (const c of [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 40 }, { x: 0, y: 40 }])
    assert.ok(out.some((p) => Math.hypot(p.x - c.x, p.y - c.y) < 0.6), `corner ${c.x},${c.y} has no stone`)
})

test('no two stones are ever closer than the hard floor', () => {
  for (const gap of [0.5, 1, 3, 6.2, 12]) {
    const out = beadAlongPath(staircaseCircle(13), true, HOLE, gap, HARD(gap))
    const floor = HOLE + HARD(gap) - 0.02
    for (const g of gaps(out, true))
      assert.ok(g >= floor, `gap ${gap}: stones ${g.toFixed(2)}mm apart, floor ${floor.toFixed(2)}`)
  }
})

test('an open path keeps a stone on each end', () => {
  const line = Array.from({ length: 100 }, (_, i) => ({ x: i * 0.5, y: 0 }))
  const out = beadAlongPath(line, false, HOLE, 4, HARD(4))
  assert.ok(Math.hypot(out[0].x - 0, out[0].y) < 1e-6, 'no stone at the start')
  assert.ok(out.some((p) => Math.abs(p.x - 49.5) < 1e-6), 'no stone at the end')
})

test('a shape too small for two stones returns one', () => {
  const tiny = [{ x: 0, y: 0 }, { x: 0.4, y: 0 }, { x: 0.4, y: 0.4 }, { x: 0, y: 0.4 }]
  assert.equal(beadAlongPath(tiny, true, HOLE, 6, HARD(6)).length, 1)
})
