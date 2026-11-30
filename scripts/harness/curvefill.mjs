// Curved-region fill comparison: colour-separate an RGBA dump, stone every
// layer with the lattice fill vs the curvy-share auto style (brick unless the
// region's smoothed boundary mostly curves -> concentric), report counts and
// render an SVG per mode for eyeballing.
//
//   npx tsx scripts/harness/curvefill.mjs <art.rgba> [widthMm] [outDir]
import { writeFile } from 'node:fs/promises'
import { loadRgbaFile } from './image-stub.mjs'

const { imageToColorLayers, smoothCutContours, curvyShare } = await import('../../src/image.ts')
const { SpacingIndex, outlineOrSpine, fillStones } = await import('../../src/fill.ts')

const [rgbaPath, widthMmArg = '190', outDir = '.'] = process.argv.slice(2)
const file = await loadRgbaFile(rgbaPath)
const widthMm = +widthMmArg
const px = widthMm <= 150 ? 6 : widthMm <= 300 ? 4 : 3
const { layers, heightMm } = await imageToColorLayers(file, widthMm, 3, px)

const hole = 3.4, gap = 0.8 // SS10-ish outline
const fHole = 2.5, fGap = 0.8 // SS6-ish fill

for (const mode of ['brick', 'auto']) {
  const idx = new SpacingIndex(hole + gap)
  const fIdx = new SpacingIndex(Math.max(fHole + fGap, (hole + fHole) / 2 + fGap), fGap, fHole / 2)
  const dots = []
  for (const L of layers) {
    const outline = outlineOrSpine(L.contours, L.grid, hole, gap, idx, 'auto', false, hole + gap, true)
    const curvy = curvyShare(smoothCutContours(L.contours, 2))
    const style = mode === 'auto' && curvy > 0.4 ? 'concentric' : 'brick'
    const f = fillStones(L.grid, fHole, fGap, fHole / 2 + 0.1, fIdx, outline, fHole + fGap, style, hole)
    console.log(`${mode}  ${L.color}  share ${L.share.toFixed(2)}  curvy ${curvy.toFixed(2)}  style ${style}  outline ${outline.length}  fill ${f.length}`)
    dots.push(...outline.map((p) => ({ ...p, r: hole / 2, c: L.color })))
    dots.push(...f.map((p) => ({ ...p, r: fHole / 2, c: L.color })))
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${widthMm} ${heightMm}" width="${widthMm * 4}" height="${heightMm * 4}">` +
    `<rect width="100%" height="100%" fill="#1a2030"/>` +
    dots.map((d) => `<circle cx="${d.x.toFixed(2)}" cy="${d.y.toFixed(2)}" r="${d.r}" fill="${d.c}" stroke="#555" stroke-width="0.15"/>`).join('') +
    `</svg>`
  await writeFile(`${outDir}/curvefill-${mode}.svg`, svg)
}
