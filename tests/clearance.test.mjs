import test from 'node:test'
import assert from 'node:assert/strict'
import '../scripts/harness/canvas-stub.mjs'
const { SpacingIndex, marchingSquares, outlineOrSpine, fillStones, fillByGlyph } = await import('../src/fill.ts')

// The floor the app enforces and the Production audit measures against:
// centres must clear radiusA + radiusB + hardGap.
const hardGapOf = (spacing) => Math.max(0.5, Math.min(spacing, 1.2))

const disk = (sizeMm, pxPerMm, inside) => {
  const W = Math.round(sizeMm * pxPerMm)
  const bin = new Uint8Array(W * W)
  const c = W / 2
  for (let y = 0; y < W; y++)
    for (let x = 0; x < W; x++)
      bin[y * W + x] = inside(Math.hypot(x - c, y - c) / pxPerMm) ? 1 : 0
  return { grid: { bin, w: W, h: W, pxPerMm, padPx: 0 }, W }
}

// Mirrors contoursToStones in App.tsx for the outline + fill case.
function outlineAndFill({ hole, fHole, gap, shape = (d) => d <= 20, sizeMm = 48 }) {
  const pxPerMm = 6
  const hardGap = hardGapOf(gap)
  const rhythm = hole + gap
  const { grid, W } = disk(sizeMm, pxPerMm, shape)
  const contours = marchingSquares(grid.bin, W, W).map((ct) => ct.map((p) => ({ x: p.x / pxPerMm, y: p.y / pxPerMm })))
  const idx = new SpacingIndex(hole + hardGap)
  const outline = outlineOrSpine(contours, grid, hole, hardGap, idx, 'auto', false, rhythm, true)
  const fGap = hardGap
  const fIdx = new SpacingIndex(Math.max(fHole + fGap, (hole + fHole) / 2 + fGap), fGap, fHole / 2)
  for (const p of outline) fIdx.add(p, hole / 2)
  const fill = fillStones(grid, fHole, fGap, fHole / 2 + 0.1, fIdx, outline, fHole + gap, 'brick', hole)
  return {
    hardGap,
    stones: [
      ...outline.map((p) => ({ ...p, r: hole / 2, kind: 'outline' })),
      ...fill.map((p) => ({ ...p, r: fHole / 2, kind: 'fill' })),
    ],
  }
}

const audit = (stones, hardGap) => {
  const bad = { outlineVsOutline: 0, fillVsFill: 0, outlineVsFill: 0 }
  let worst = Infinity
  for (let i = 0; i < stones.length; i++)
    for (let j = i + 1; j < stones.length; j++) {
      const a = stones[i], b = stones[j]
      const need = a.r + b.r + hardGap
      const d = Math.hypot(a.x - b.x, a.y - b.y)
      if (d < need - 1e-6) {
        const k = (a.kind === 'fill' ? 1 : 0) + (b.kind === 'fill' ? 1 : 0)
        bad[k === 0 ? 'outlineVsOutline' : k === 2 ? 'fillVsFill' : 'outlineVsFill']++
        worst = Math.min(worst, d / need)
      }
    }
  return { ...bad, total: bad.outlineVsOutline + bad.fillVsFill + bad.outlineVsFill, worst }
}

// Reproduces what the app shows on a single fresh outline+fill trace:
// "Template holes are too close", Check spacing counting dozens of stones
// below the floor on a design nothing else has touched.
test('outline + fill never places stones below the spacing floor', () => {
  for (const [name, cfg] of [
    ['same size, tight gap', { hole: 3, fHole: 3, gap: 0.8 }],
    ['same size, open gap', { hole: 3, fHole: 3, gap: 6 }],
    ['big outline, small fill', { hole: 3.4, fHole: 2.5, gap: 0.8 }],
    ['ring band', { hole: 3, fHole: 3, gap: 0.8, shape: (d) => d <= 20 && d >= 12 }],
  ]) {
    const { stones, hardGap } = outlineAndFill(cfg)
    const bad = audit(stones, hardGap)
    console.log(`${name}: ${stones.length} stones, ${bad.total} below floor ` +
      `(o/o ${bad.outlineVsOutline}, f/f ${bad.fillVsFill}, o/f ${bad.outlineVsFill})` +
      (bad.total ? `, worst ${(bad.worst * 100).toFixed(0)}% of required` : ''))
    assert.equal(bad.total, 0, `${name}: ${bad.total} stone pairs sit below the spacing floor`)
  }
})

// The IMAGE trace calls contoursToStones(contours, mode) — wholeWord defaults
// to TRUE, so it fills through fillByGlyph, not fillStones. A paw is several
// separate blobs, which is the case the app showed 54 tight stones on.
const blobs = (sizeMm, pxPerMm, centres, r) => {
  const W = Math.round(sizeMm * pxPerMm)
  const bin = new Uint8Array(W * W)
  for (let y = 0; y < W; y++)
    for (let x = 0; x < W; x++)
      bin[y * W + x] = centres.some((c) => Math.hypot(x / pxPerMm - c.x, y / pxPerMm - c.y) <= (c.r ?? r)) ? 1 : 0
  return { grid: { bin, w: W, h: W, pxPerMm, padPx: 0 }, W }
}

test('a multi-blob trace (paw) keeps the floor through fillByGlyph', () => {
  const pxPerMm = 6, hole = 3, fHole = 3, gap = 0.8
  const hardGap = hardGapOf(gap)
  const paw = [
    { x: 16, y: 14, r: 5 }, { x: 26, y: 11, r: 5 }, { x: 36, y: 12, r: 5 }, { x: 45, y: 17, r: 5 },
    { x: 30, y: 32, r: 11 },
  ]
  const { grid, W } = blobs(60, pxPerMm, paw)
  const contours = marchingSquares(grid.bin, W, W).map((ct) => ct.map((p) => ({ x: p.x / pxPerMm, y: p.y / pxPerMm })))
  const idx = new SpacingIndex(hole + hardGap)
  const outline = outlineOrSpine(contours, grid, hole, hardGap, idx, 'auto', true, hole + gap, true)
  const fIdx = new SpacingIndex(Math.max(fHole + hardGap, (hole + fHole) / 2 + hardGap), hardGap, fHole / 2)
  for (const p of outline) fIdx.add(p, hole / 2)
  const fill = fillByGlyph(contours, fHole, hardGap, fHole / 2 + 0.1, fIdx, outline, fHole + gap, 'brick', hole)
  const stones = [
    ...outline.map((p) => ({ ...p, r: hole / 2, kind: 'outline' })),
    ...fill.map((p) => ({ ...p, r: fHole / 2, kind: 'fill' })),
  ]
  const bad = audit(stones, hardGap)
  console.log(`paw via fillByGlyph: ${stones.length} stones (${outline.length} outline + ${fill.length} fill), ` +
    `${bad.total} below floor (o/o ${bad.outlineVsOutline}, f/f ${bad.fillVsFill}, o/f ${bad.outlineVsFill})` +
    (bad.total ? `, worst ${(bad.worst * 100).toFixed(0)}% of required` : ''))
  assert.equal(bad.total, 0, `${bad.total} stone pairs sit below the spacing floor`)
})

// Bug #2 in the image path: the fill lattice stepped on fHole + hardGap, and
// hardGap is capped at 1.2 mm — so Open and Scatter filled an image exactly
// like Standard. "Spacing has no effect." The lattice must step on the design
// spacing, the way the text/shape path already did.
test('the fill lattice thins as the design spacing opens up', () => {
  const pxPerMm = 6, hole = 3, fHole = 3
  const { grid, W } = disk(48, pxPerMm, (d) => d <= 20)
  const contours = marchingSquares(grid.bin, W, W).map((ct) => ct.map((p) => ({ x: p.x / pxPerMm, y: p.y / pxPerMm })))
  const counts = [0.8, 3, 6, 10].map((gap) => {
    const hardGap = hardGapOf(gap)
    const idx = new SpacingIndex(hole + hardGap)
    const outline = outlineOrSpine(contours, grid, hole, hardGap, idx, 'auto', false, hole + gap, true)
    const fIdx = new SpacingIndex(Math.max(fHole + hardGap, (hole + fHole) / 2 + hardGap), hardGap, fHole / 2)
    for (const p of outline) fIdx.add(p, hole / 2)
    // fRhythm = fHole + gap (the fix); the bug used fHole + hardGap
    return fillStones(grid, fHole, hardGap, fHole / 2 + 0.1, fIdx, outline, fHole + gap, 'brick', hole).length
  })
  console.log('fill stones at gap 0.8 / 3 / 6 / 10:', counts.join(' / '))
  for (let i = 1; i < counts.length; i++)
    assert.ok(counts[i] < counts[i - 1], `spacing step ${i} did not thin the fill: ${counts.join(',')}`)
})
