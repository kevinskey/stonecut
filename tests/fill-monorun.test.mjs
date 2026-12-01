// A stroke-width shape takes fillStones' MONO-RUN path, which returns early
// — long before the cull's own locals. A declaration ordered after
// beadSkeleton made every such fill throw ReferenceError (shipped c8493e3,
// live until dbb080e): script lettering and traced line art placed nothing.
import '../scripts/harness/canvas-stub.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'

const { SpacingIndex, fillStones, fillByGlyph, rasterizeContours } = await import('../src/fill.ts')

// a 3mm-wide bar: p90 stroke < 1.9 x hole, so mono-run owns it
const bar = [[{ x: 5, y: 5 }, { x: 45, y: 5 }, { x: 45, y: 8 }, { x: 5, y: 8 }]]

test('a stroke-width shape fills without throwing (mono-run path)', () => {
  const hole = 3.1, gap = 0.5
  const grid = rasterizeContours(bar[0] ? bar : bar)
  const idx = new SpacingIndex(hole + gap, gap, hole / 2)
  const out = fillStones(grid, hole, gap, hole / 2 + 0.1, idx, [], hole + gap, 'brick', hole)
  assert.ok(out.length >= 5, `expected a bead run, got ${out.length}`)
})

test('fillByGlyph takes the same path without throwing', () => {
  const hole = 3.1, gap = 0.5
  const idx = new SpacingIndex(hole + gap, gap, hole / 2)
  const out = fillByGlyph(bar, hole, gap, hole / 2 + 0.1, idx, [], hole + gap, 'brick', hole)
  assert.ok(out.length >= 5, `expected a bead run, got ${out.length}`)
})
