// Freehand drawing: stroke simplification and the touch-navigation maths.
// Both are pure, so they are testable without a DOM — which is the point of
// keeping them out of App.tsx.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { simplifyPath, smoothThroughPts, flattenPath } from '../src/bezier.ts'
import { TouchTracker, pinchOf, pinchZoomFactor, kindOf, slopScale } from '../src/pointer.ts'

const pt = (x, y) => ({ x, y })

test('simplify keeps the endpoints of any stroke', () => {
  const stroke = Array.from({ length: 50 }, (_, i) => pt(i, 0))
  const out = simplifyPath(stroke, 0.5)
  assert.deepEqual(out[0], pt(0, 0))
  assert.deepEqual(out[out.length - 1], pt(49, 0))
})

test('a straight stroke collapses to two points', () => {
  // 240 Hz down a ruler: hundreds of samples describing one segment.
  const stroke = Array.from({ length: 300 }, (_, i) => pt(i * 0.1, 0))
  assert.equal(simplifyPath(stroke, 0.3).length, 2)
})

test('sensor jitter below tolerance is discarded, not smoothed into the shape', () => {
  const stroke = Array.from({ length: 200 }, (_, i) => pt(i * 0.1, (i % 2 ? 0.02 : -0.02)))
  assert.equal(simplifyPath(stroke, 0.3).length, 2)
})

test('a corner survives simplification exactly', () => {
  // Right angle: 100 samples out, 100 back up. The vertex must be kept, and
  // kept UNMOVED — a rounded corner is a different shape to cut.
  const stroke = [
    ...Array.from({ length: 100 }, (_, i) => pt(i * 0.1, 0)),
    ...Array.from({ length: 100 }, (_, i) => pt(10, i * 0.1)),
  ]
  const out = simplifyPath(stroke, 0.3)
  assert.ok(out.some((p) => p.x === 10 && p.y === 0), 'the corner vertex is missing')
  assert.ok(out.length < 12, `kept ${out.length} points for two straight runs`)
})

test('tolerance governs how much detail survives', () => {
  const stroke = Array.from({ length: 200 }, (_, i) => pt(i * 0.1, Math.sin(i * 0.1) * 2))
  const fine = simplifyPath(stroke, 0.05)
  const coarse = simplifyPath(stroke, 1.5)
  assert.ok(fine.length > coarse.length, `fine ${fine.length} vs coarse ${coarse.length}`)
  assert.ok(coarse.length >= 2)
})

test('a closed loop does not collapse when its chord is degenerate', () => {
  // First and last sample coincide, so the RDP chord has zero length. Without
  // the degenerate-chord fallback every interior point measures zero
  // deviation and a circle simplifies to a 2-point line.
  const stroke = Array.from({ length: 64 }, (_, i) => {
    const t = (i / 63) * Math.PI * 2
    return pt(Math.cos(t) * 20, Math.sin(t) * 20)
  })
  const out = simplifyPath(stroke, 0.3)
  assert.ok(out.length > 8, `a 40mm circle simplified to ${out.length} points`)
})

test('simplify never invents points and keeps stroke order', () => {
  const stroke = Array.from({ length: 80 }, (_, i) => pt(i * 0.3, Math.sin(i * 0.2) * 5))
  const out = simplifyPath(stroke, 0.2)
  let at = -1
  for (const p of out) {
    const found = stroke.findIndex((q, i) => i > at && q.x === p.x && q.y === p.y)
    assert.ok(found > at, 'output point is not a later input point')
    at = found
  }
})

test('degenerate input is returned untouched', () => {
  assert.deepEqual(simplifyPath([], 1), [])
  assert.deepEqual(simplifyPath([pt(1, 2)], 1), [pt(1, 2)])
  const two = [pt(0, 0), pt(5, 5)]
  assert.deepEqual(simplifyPath(two, 1), two)
  // A nonsense tolerance must not drop the stroke on the floor.
  assert.equal(simplifyPath(Array.from({ length: 10 }, (_, i) => pt(i, 0)), 0).length, 10)
})

test('a simplified stroke still smooths into a curve through its points', () => {
  // The whole pipeline: stroke -> simplify -> bezier. The curve must pass
  // through the anchors, since the holes are placed along it.
  const stroke = Array.from({ length: 120 }, (_, i) => pt(i * 0.25, Math.sin(i * 0.05) * 8))
  const simplified = simplifyPath(stroke, 0.4)
  const flat = flattenPath(smoothThroughPts(simplified, false))
  for (const a of simplified) {
    const near = flat.some((q) => Math.hypot(q.x - a.x, q.y - a.y) < 1e-6)
    assert.ok(near, `curve misses anchor ${a.x},${a.y}`)
  }
})

// ---------- touch navigation ----------

test('pinch is undefined below two contacts', () => {
  assert.equal(pinchOf([]), null)
  assert.equal(pinchOf([pt(0, 0)]), null)
})

test('pinch centroid and spread describe two fingers', () => {
  const p = pinchOf([pt(0, 0), pt(10, 0)])
  assert.equal(p.cx, 5)
  assert.equal(p.cy, 0)
  assert.equal(p.spread, 5) // mean distance from the centroid
})

test('a third finger does not jump the zoom', () => {
  // The regression a pairwise distance causes: resting another finger on the
  // glass must not change scale much. Mean-distance-from-centroid keeps an
  // equilateral triangle's spread close to the two-finger span it grew from.
  const two = pinchOf([pt(-10, 0), pt(10, 0)])
  const three = pinchOf([pt(-10, 0), pt(10, 0), pt(0, 17.3)])
  const jump = pinchZoomFactor(two.spread, three.spread)
  assert.ok(jump > 0.8 && jump < 1.25, `a third contact scaled by ${jump}`)
})

test('zoom factor tracks the spread ratio', () => {
  assert.equal(pinchZoomFactor(10, 20, 10), 2)
  assert.equal(pinchZoomFactor(20, 10, 10), 0.5)
  assert.equal(pinchZoomFactor(10, 10), 1)
})

test('zoom factor is clamped and never returns a non-finite scale', () => {
  assert.equal(pinchZoomFactor(1, 1000, 1.35), 1.35)
  assert.equal(pinchZoomFactor(1000, 1, 1.35), 1 / 1.35)
  // A contact arriving at the same coordinates gives spread 0; scaling by it
  // would be a division by zero and send zoom to a limit.
  assert.equal(pinchZoomFactor(0, 10), 1)
  assert.equal(pinchZoomFactor(10, 0), 1)
})

test('the tracker follows only the fingers it was told about', () => {
  const t = new TouchTracker()
  t.down(1, 0, 0)
  assert.equal(t.navigating, false, 'one finger is not navigation')
  t.down(2, 10, 0)
  assert.equal(t.navigating, true)
  assert.equal(t.move(99, 5, 5), false, 'moved an untracked pointer')
  assert.equal(t.move(2, 20, 0), true)
  assert.equal(t.pinch().spread, 10)
  t.up(2)
  assert.equal(t.navigating, false)
  t.clear()
  assert.equal(t.count, 0)
})

test('pointer kinds map to their precision, and an unknown kind is treated as a mouse', () => {
  assert.equal(kindOf({ pointerType: 'pen' }), 'pen')
  assert.equal(kindOf({ pointerType: 'touch' }), 'touch')
  assert.equal(kindOf({ pointerType: 'mouse' }), 'mouse')
  assert.equal(kindOf({}), 'mouse')
  // A Pencil is a precision device: inflating its slop like a fingertip's is
  // what makes a stylus feel like it is guessing.
  assert.equal(slopScale.pen, slopScale.mouse)
  assert.ok(slopScale.touch > slopScale.mouse)
})
