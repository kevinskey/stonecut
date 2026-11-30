// Promised vs ACHIEVED fill pitch for every Spacing chip, fill-only text.
//   npx tsx scripts/harness/pitchcheck.mjs <font> <text> <H> <outlineHole> <fillHole>
import './canvas-stub.mjs'
import { readFile } from 'node:fs/promises'
const opentype = (await import('opentype.js')).default
const { textToContours } = await import('../../src/text.ts')
const { SpacingIndex, fillByGlyph } = await import('../../src/fill.ts')
const [fontPath, text = 'Absolutely', H = '50', holeA = '3.1', fH = '1.0'] = process.argv.slice(2)
const font = opentype.parse((await readFile(fontPath)).buffer)
const { contours } = textToContours(font, text, +H, 2)
const hole = +holeA, fHole = +fH
const hardGapOf = (g) => Math.max(0.5, Math.min(g, 1.2))
for (const [chip, gapV] of [['Dense', 0.5], ['Standard', 0.8], ['Open', 3], ['Scatter', 8]]) {
  const fGap = hardGapOf(gapV)
  const fRhythm = fHole + gapV
  // app's fIdx (current code): mixed-size floor vs the outline hole
  const fIdx = new SpacingIndex(Math.max(fHole + fGap, (hole + fHole) / 2 + fGap), fGap, fHole / 2)
  const f = fillByGlyph(contours, fHole, fGap, fHole / 2 + 0.1, fIdx, [], fRhythm, 'brick', hole)
  const nn = f.map((p) => Math.min(...f.filter((q) => q !== p).map((q) => Math.hypot(p.x - q.x, p.y - q.y))))
  nn.sort((a, b) => a - b)
  const q = (p) => nn.length ? nn[Math.floor(nn.length * p)].toFixed(2) : 'n/a'
  console.log(`${chip}\tpromised ${fRhythm.toFixed(1)}\tachieved p25 ${q(0.25)} p50 ${q(0.5)} p75 ${q(0.75)}\tstones ${f.length}`)
}
