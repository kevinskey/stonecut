import type { Pt } from './model'
import { pointInPoly } from './fill'

// Split contours into per-letter clusters: a contour nested inside another
// is a hole and stays with its parent; disjoint top-level contours whose
// x-ranges overlap (an i's dot over its stem) stay together. Returns groups
// of contour indices; one group means "nothing to split".
//
// `mergeColumns` is the typesetting half of that rule. It is WRONG for
// traced artwork: a paw print's toes sit above its pad, so every contour
// shares an x-range and the whole drawing collapses into one "letter" that
// cannot be ungrouped. Pass false to get one group per top-level contour.
export const splitContoursIntoLetters = (paths: Pt[][], mergeColumns = true): number[][] => {
  if (paths.length < 2) return [paths.map((_, i) => i)]
  const bb = paths.map((c) => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const q of c) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y) }
    return { minX, minY, maxX, maxY }
  })
  const parent = paths.map((c, i) => {
    let best = -1, bestArea = Infinity
    for (let j = 0; j < paths.length; j++) {
      if (i === j) continue
      const inBox = bb[i].minX >= bb[j].minX && bb[i].maxX <= bb[j].maxX && bb[i].minY >= bb[j].minY && bb[i].maxY <= bb[j].maxY
      if (inBox && pointInPoly(paths[j], c[0])) {
        const area = (bb[j].maxX - bb[j].minX) * (bb[j].maxY - bb[j].minY)
        if (area < bestArea) { bestArea = area; best = j }
      }
    }
    return best
  })
  const topOf = (i: number): number => (parent[i] === -1 ? i : topOf(parent[i]))
  const tops = [...new Set(paths.map((_, i) => topOf(i)))]
  const sorted = tops.sort((a, b) => bb[a].minX - bb[b].minX)
  const groups: number[][] = []
  let cur: number[] = []
  let curMax = -Infinity
  for (const t of sorted) {
    if (!cur.length || (mergeColumns && bb[t].minX <= curMax + 0.01)) { cur.push(t); curMax = Math.max(curMax, bb[t].maxX) }
    else { groups.push(cur); cur = [t]; curMax = bb[t].maxX }
  }
  if (cur.length) groups.push(cur)
  return groups.map((g) => {
    const set = new Set(g)
    return paths.map((_, i) => i).filter((i) => set.has(topOf(i)))
  })
}

// One object per top-level contour, holes kept with their parent — the right
// rule for traced art, where shapes stack vertically.
export const splitContoursIntoShapes = (paths: Pt[][]): number[][] => splitContoursIntoLetters(paths, false)
