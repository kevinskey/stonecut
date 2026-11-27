import test from 'node:test'
import assert from 'node:assert/strict'
import { simplifyPath } from '../src/bezier.ts'

// a traced circle: 200 points around r = 15 mm, the shape of a paw toe
const circle = Array.from({ length: 200 }, (_, i) => {
  const t = (i / 200) * Math.PI * 2
  return { x: 15 * Math.cos(t), y: 15 * Math.sin(t) }
})

// Measured, not assumed: a closed loop was once suspected of defeating RDP
// (pts[0] and pts[last] sit either side of the seam, so their chord is almost
// zero). It does not — the first split finds the antipode and the halves have
// real chords. These numbers are the evidence, printed so a regression says
// what changed rather than only that a bound was missed.
test('reports how far a traced circle thins at each tolerance', () => {
  for (const tol of [0.05, 0.25, 0.6])
    console.log(`tol ${tol}mm: kept ${simplifyPath(circle, tol).length} of 200`)
})

test('a closed loop collapses to a handful of points', () => {
  const kept = simplifyPath(circle, 0.25)
  assert.ok(kept.length < 40, `kept ${kept.length} of 200 — barely thinned`)
  assert.ok(kept.length >= 8, `kept only ${kept.length} — too few to hold a circle`)
})

test('tighter tolerance keeps more points, looser keeps fewer', () => {
  const tight = simplifyPath(circle, 0.05).length
  const loose = simplifyPath(circle, 0.6).length
  assert.ok(tight > loose, `tight ${tight} should exceed loose ${loose}`)
})

test('every surviving point is one of the originals, in order', () => {
  const kept = simplifyPath(circle, 0.25)
  let at = -1
  for (const q of kept) {
    const i = circle.findIndex((p) => p.x === q.x && p.y === q.y)
    assert.ok(i > at, 'points must stay in their original order')
    at = i
  }
})

test('the simplified loop still spans the original shape', () => {
  const kept = simplifyPath(circle, 0.25)
  const xs = kept.map((p) => p.x), ys = kept.map((p) => p.y)
  assert.ok(Math.max(...xs) > 14.7 && Math.min(...xs) < -14.7, 'x extent collapsed')
  assert.ok(Math.max(...ys) > 14.7 && Math.min(...ys) < -14.7, 'y extent collapsed')
})

test('a corner is never rounded off', () => {
  // a densely traced square: the four corners must survive any tolerance
  const side = Array.from({ length: 50 }, (_, i) => i / 49)
  const sq = [
    ...side.map((t) => ({ x: t * 20, y: 0 })),
    ...side.map((t) => ({ x: 20, y: t * 20 })),
    ...side.map((t) => ({ x: 20 - t * 20, y: 20 })),
    ...side.map((t) => ({ x: 0, y: 20 - t * 20 })),
  ]
  const kept = simplifyPath(sq, 0.5)
  for (const c of [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 }])
    assert.ok(kept.some((p) => Math.hypot(p.x - c.x, p.y - c.y) < 1e-9), `corner ${c.x},${c.y} was dropped`)
})

test('a path too short to thin is returned untouched', () => {
  const tri = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: 9 }]
  assert.equal(simplifyPath(tri, 0.25).length, 3)
})
