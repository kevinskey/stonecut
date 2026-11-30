// Image-trace repro: run analyzeImage + imageToRaster + imageToCutContours on
// raw RGBA dumps. See image-stub.mjs for the DOM stubs.
//
//   npx tsx scripts/harness/imagetrace.mjs <art.rgba> [widthMm]
//
// Reports the analyzer's decision (threshold / invert / alphaKey / linework),
// the binary mask's design share, and the traced contour count — the numbers
// behind "the auto trace scattered stones": a linework misfire shows up here
// as a collapsed design share and a pile of sliver contours.
import { loadRgbaFile } from './image-stub.mjs'

// ---- load the dump, run the pipeline --------------------------------------
const [rgbaPath, widthMmArg = '190'] = process.argv.slice(2)
const file = await loadRgbaFile(rgbaPath)
const widthMm = +widthMmArg

const { analyzeImage, imageToRaster, imageToCutContours } = await import('../../src/image.ts')

const a = await analyzeImage(file, widthMm, 4.2)
console.log('analyze:', {
  threshold: a.threshold, invert: a.invert, alphaKey: a.alphaKey,
  linework: a.linework, note: a.note,
})

const r = await imageToRaster(file, widthMm, a.threshold, a.invert, a.alphaKey, a.linework, 6, 1)
let on = 0
for (const v of r.grid.bin) on += v
const areas = r.contours.map((c) => {
  let s = 0
  for (let i = 0; i < c.length; i++) {
    const p = c[i], q = c[(i + 1) % c.length]
    s += p.x * q.y - q.x * p.y
  }
  return Math.abs(s / 2)
}).sort((x, y) => y - x)
console.log('raster:', {
  designShare: +(on / (r.grid.w * r.grid.h)).toFixed(4),
  contours: r.contours.length,
  largestMm2: +(areas[0] ?? 0).toFixed(1),
  slivers: areas.filter((x) => x < 4).length, // sub-4mm² ghost rings
})

try {
  const cut = await imageToCutContours(file, widthMm, a.threshold, a.invert, a.alphaKey, a.linework)
  console.log('cutlines:', { contours: cut.length })
} catch (e) {
  console.log('cutlines: ERROR', e.message)
}
