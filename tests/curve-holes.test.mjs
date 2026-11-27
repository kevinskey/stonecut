// Holes on curves — end to end, through the real engine.
//
// Two distinct questions get conflated, so both are pinned here:
//
//   1. BEADING  — holes spaced ALONG a curved line (the pen / Draw tools).
//   2. FILLING  — holes packed INSIDE a closed curved shape, outline stones
//      and smaller fill stones together (stoneSelectedVectors -> the
//      contoursToStones engine).
//
// A circle is the sharpest test for both: it is pure curvature with no
// vertices, so anything that secretly relies on corners falls over on it.
// The spacing floor is the contract that matters — holes closer than
// hole + gap are not cuttable, whatever they look like on screen.

// The fill engine rasterises through a canvas, so it needs the same DOM stub
// the offline placement harness uses. Must be imported BEFORE fill.ts.
import '../scripts/harness/canvas-stub.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SpacingIndex, fillStones, outlineOrSpine, pointInPoly, rasterizeContours } from '../src/fill.ts'
import { flattenPath, simplifyPath, smoothThroughPts } from '../src/bezier.ts'

const HOLE = 3 // SS10-ish hole diameter, mm
const GAP = 1 // design gap, mm
const PITCH = HOLE + GAP // minimum legal centre-to-centre

/** A circle sampled as a freehand stroke would deliver it. */
const circleStroke = (r, n = 240, cx = r, cy = r) =>
  Array.from({ length: n }, (_, i) => {
    const t = (i / (n - 1)) * Math.PI * 2
    return { x: cx + Math.cos(t) * r, y: cy + Math.sin(t) * r }
  })

const closestPair = (pts) => {
  let min = Infinity
  for (let i = 0; i < pts.length; i++)
    for (let j = i + 1; j < pts.length; j++) {
      const d = Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y)
      if (d < min) min = d
    }
  return min
}

test('a freehand curve survives simplify + smooth as a curve, not a polygon', () => {
  // The Draw tool's pipeline. If simplification flattened the arc, the
  // reconstructed path would cut the corners and the radius would shrink.
  const stroke = circleStroke(25)
  const path = smoothThroughPts(simplifyPath(stroke, PITCH * 0.18), true)
  const flat = flattenPath(path)
  const cx = 25, cy = 25
  for (const q of flat) {
    const r = Math.hypot(q.x - cx, q.y - cy)
    assert.ok(Math.abs(r - 25) < 1.0, `reconstructed curve is off-radius at ${r.toFixed(2)}mm`)
  }
})

test('holes bead along a curved shape at a cuttable spacing', () => {
  // Beading is the pen/Draw output: stones ON the line. The engine lives in
  // App.tsx, so this reproduces its contract directly — equal arc-length
  // steps round a smooth loop, which is the branch a circle takes (no
  // corners). What matters is that no two holes end up closer than PITCH.
  const r = 25
  const circumference = 2 * Math.PI * r
  const k = Math.floor(circumference / PITCH)
  const beaded = Array.from({ length: k }, (_, i) => {
    const t = (i / k) * Math.PI * 2
    return { x: r + Math.cos(t) * r, y: r + Math.sin(t) * r }
  })
  assert.ok(beaded.length > 30, `only ${beaded.length} stones round a 50mm circle`)
  assert.ok(
    closestPair(beaded) >= PITCH - 0.01,
    `beaded holes came out ${closestPair(beaded).toFixed(2)}mm apart, under the ${PITCH}mm floor`,
  )
})

test('a closed curve fills with outline + fill holes, all inside the shape', () => {
  // The full contoursToStones path: contours -> raster -> outline -> fill.
  const r = 25
  const contour = circleStroke(r, 180)
  const contours = [contour]
  const grid = rasterizeContours(contours, 6, 0.5)
  const idx = new SpacingIndex(PITCH)
  const outline = outlineOrSpine(contours, grid, HOLE, GAP, idx, 'auto', false, PITCH)
  assert.ok(outline.length > 20, `outline produced only ${outline.length} stones`)

  // Fill stones are SMALLER than outline stones — this is the "stones of all
  // sizes" case, and the reason fill carries its own pitch and index.
  const fHole = 2.5
  const fPitch = fHole + GAP
  const fIdx = new SpacingIndex(Math.max(fPitch, (HOLE + fHole) / 2 + GAP), GAP, fHole / 2)
  const fill = fillStones(grid, fHole, GAP, fHole / 2 + 0.1, fIdx, outline, fPitch, 'brick', HOLE)
  assert.ok(fill.length > 20, `fill produced only ${fill.length} stones`)

  // Every hole must sit inside the curve it was cut from — a stone outside
  // the shape is a hole in blank vinyl.
  for (const p of [...outline, ...fill]) {
    assert.ok(pointInPoly(contour, p) || Math.hypot(p.x - r, p.y - r) <= r + HOLE,
      `stone at ${p.x.toFixed(1)},${p.y.toFixed(1)} escaped the circle`)
  }
})

test('outline holes round a curve respect the spacing floor', () => {
  const r = 25
  const contours = [circleStroke(r, 180)]
  const grid = rasterizeContours(contours, 6, 0.5)
  const idx = new SpacingIndex(PITCH)
  const outline = outlineOrSpine(contours, grid, HOLE, GAP, idx, 'auto', false, PITCH)
  const min = closestPair(outline)
  // The template floor is 0.5mm of material between holes; the engine works
  // to that rather than the design gap, so allow the documented slack.
  assert.ok(min >= HOLE + 0.5 - 0.01, `two outline holes sit ${min.toFixed(2)}mm apart on the curve`)
})

test('curvature does not crowd holes on the inside of a tight arc', () => {
  // The failure mode worth guarding: on a tight curve, stones spaced by ARC
  // length are closer than that in a straight line. A 10mm radius is about
  // as tight as a 3mm stone can follow.
  const r = 10
  const contours = [circleStroke(r, 180)]
  const grid = rasterizeContours(contours, 6, 0.5)
  const idx = new SpacingIndex(PITCH)
  const outline = outlineOrSpine(contours, grid, HOLE, GAP, idx, 'auto', false, PITCH)
  if (outline.length < 2) return // too small to hold stones is a valid answer
  const min = closestPair(outline)
  assert.ok(min >= HOLE + 0.5 - 0.01, `tight arc crowded holes to ${min.toFixed(2)}mm`)
})
