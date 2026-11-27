// Input model for a canvas driven by a mouse, an Apple Pencil, or fingers.
//
// THE MODEL (Procreate's, because every iPad artist already knows it):
//
//   Pencil         always draws. Never navigates. It is the precision tool,
//                  and a stylus that sometimes pans is maddening.
//   Two fingers    always pan and pinch-zoom. Works mid-stroke.
//   One finger     draws, OR pans — see `fingerDraws` below. Ambiguous by
//                  nature, so it is the one thing the user can set.
//   Mouse          exactly as it always has. Nothing here changes desktop.
//
// Why the hit slop is per-POINTER and not per-device: the same iPad has a
// Pencil tip good to a fraction of a millimetre and a fingertip covering a
// 9 mm circle. One global "is touch" number would make the Pencil sloppy or
// the finger useless. The kind arrives on every pointer event, so we scale
// per event and both are right.

export type PointerKind = 'mouse' | 'pen' | 'touch'

export const kindOf = (e: { pointerType?: string }): PointerKind =>
  e.pointerType === 'pen' ? 'pen' : e.pointerType === 'touch' ? 'touch' : 'mouse'

/**
 * Multiplier on hit-test slop, in screen px.
 *
 * Pen matches mouse: a Pencil points at least as accurately as a cursor, and
 * inflating its slop is what makes a stylus feel like it is guessing. Touch
 * gets 3x — a fingertip is ~9 mm across and the contact centre sits below
 * what the user thinks they are touching.
 */
export const slopScale: Record<PointerKind, number> = { mouse: 1, pen: 1, touch: 3 }

/**
 * Multiplier on DRAWN handle size. Resize/rotate handles are 9 px, which is
 * a fine mouse target and an impossible finger one (Apple's guidance is 44 pt).
 * Scaled up for touch so the thing you grab is the thing you see.
 */
export const handleScale: Record<PointerKind, number> = { mouse: 1, pen: 1, touch: 2 }

/** Movement in screen px before a press counts as a drag rather than a tap. */
export const dragThreshold: Record<PointerKind, number> = { mouse: 3, pen: 3, touch: 8 }

export interface Pointish {
  x: number
  y: number
}

export interface Pinch {
  /** Centroid of the contacts, in client coordinates. */
  cx: number
  cy: number
  /** Mean distance from the centroid. Scale-invariant, so it generalises
   *  past two fingers instead of jumping when a third lands. */
  spread: number
}

/**
 * Centroid and spread of the live contacts.
 *
 * Mean-distance-from-centroid rather than the two-point distance: with a
 * plain pairwise measure, resting a third finger on the glass teleports the
 * zoom. Returns null below two contacts, where scale is undefined.
 */
export function pinchOf(pts: Pointish[]): Pinch | null {
  if (pts.length < 2) return null
  let sx = 0
  let sy = 0
  for (const p of pts) {
    sx += p.x
    sy += p.y
  }
  const cx = sx / pts.length
  const cy = sy / pts.length
  let sd = 0
  for (const p of pts) sd += Math.hypot(p.x - cx, p.y - cy)
  return { cx, cy, spread: sd / pts.length }
}

/**
 * Live set of finger contacts on the canvas.
 *
 * Only ever holds pointerType 'touch'. A Pencil and a mouse are single-point
 * precision devices and are handled by the ordinary drawing path; letting
 * them in here is what causes "my stylus zoomed the canvas".
 */
export class TouchTracker {
  private pts = new Map<number, Pointish>()

  get count(): number {
    return this.pts.size
  }

  /** True once two fingers are down — i.e. the user is navigating. */
  get navigating(): boolean {
    return this.pts.size >= 2
  }

  down(id: number, x: number, y: number): void {
    this.pts.set(id, { x, y })
  }

  /** Returns false for a pointer we are not tracking, so callers can ignore it. */
  move(id: number, x: number, y: number): boolean {
    if (!this.pts.has(id)) return false
    this.pts.set(id, { x, y })
    return true
  }

  up(id: number): void {
    this.pts.delete(id)
  }

  clear(): void {
    this.pts.clear()
  }

  pinch(): Pinch | null {
    return pinchOf([...this.pts.values()])
  }
}

/**
 * Zoom factor for a pinch, clamped per frame.
 *
 * A contact appearing or lifting makes `spread` jump discontinuously, which
 * raw would fling the view to a zoom limit. Clamping each step keeps a
 * glitched frame to a nudge; genuine pinches are many small steps and are
 * unaffected.
 */
export function pinchZoomFactor(spread0: number, spread1: number, maxStep = 1.35): number {
  if (!(spread0 > 0) || !(spread1 > 0)) return 1
  return Math.min(maxStep, Math.max(1 / maxStep, spread1 / spread0))
}
