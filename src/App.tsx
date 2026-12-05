import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type opentype from 'opentype.js'
import { DEFAULT_PRESETS, DEFAULT_SIZES } from './model'
import { layerOf, makeLayer, nextLayerId, nextLayerName, resolveLayers } from './layers'
import { anchorAt, autoSmooth, bezToBase, flattenPath, hasHandle, nearestOnPath, polylineToBez, simplifyPath, smoothThroughPts, splitAt, traceCurve, transformBez } from './bezier'
import type { BezAnchor, BezPath } from './bezier'
import type { Layer } from './layers'
import type { MaterialPreset, Pt, Stone, StoneSpec } from './model'
import { SpacingIndex, bareFrac, capGaps, debugSpans, debugStones, spinedWidths, fillByGlyph, fillStones, offsetRows, outlineOrSpine, pointInPoly, rasterizeContours } from './fill'
import { arcContours, loadFontFile, parseFontBuffer, textToContours } from './text'
import { findOverlaps } from './geometry'
import { splitContoursIntoLetters, splitContoursIntoShapes } from './contours'
import { offsetPaths } from './offset'
import { Icon } from './icons'
import { beadAlongPath } from './bead'
import { grantedCutter } from './usb'
import { distToPaths, parseSvgToPaths, pathsToD } from './vector'
import { booleanPaths, toMulti, weldPaths } from './boolean'
import type { BoolOp } from './boolean'
import { deleteFont, getFont, listFonts, saveFont } from './fontstore'
import { DESIGN_EXT, ensureWritable, fsSupported, pickOpenHandle, pickSaveHandle, recallHandle, rememberHandle, writeHandle } from './filesys'
import type { FSFileHandle } from './filesys'
import { analyzeImage, curvyShare, imageToColorLayers, imageToCutContours, imageToRaster, smoothCutContours } from './image'
import { looksHeic, normaliseImageFile } from './heic'
import type { ColorLayer, ImageAnalysis } from './image'
import { download, gpglTestShape, placementGuideHtml, stoneBom, toDXF, toSVG, workOrderHtml } from './export'
import { clearPendingSave, flushPendingSave, pendingSaveName, saveFile } from './save-target'
import { buildPublishPayload, getPublishKey, publishToTsb, renderPreviewPng, setPublishKey, snapshotPublishDesign } from './publish'
import type { OriginCorner } from './export'
import { SHAPE_NAMES, shapeToContours } from './shapes'
import { MOCKUP_W, drawGem, drawMockup, drawMockupEmpty, drawMockupPhoto } from './sim'
import { detectText } from './ocr'
import type { DetectedText } from './ocr'
import { MenuBar } from './MenuBar'
import type { Menu } from './MenuBar'
import type { ShapeKind } from './shapes'
import { sendToCutter } from './usb'
import { withWeedingFrame, weedingFrameFits } from './weeding-frame'
import { makeCutConfirmation, serializeCutJob } from './cut-confirmation'
import type { CutConfirmation } from './cut-confirmation'
import { parseProject, readProjectFileText } from './project'
import type { BeadRecipe, Elements, VecItem, Project, ProjectContext, CutterProfile, Recipe, TextMeta } from './project'
import { preflight, validateConditions } from './preflight'
import { safeStorage } from './storage'
import { coarsePointer, hasWebUSB } from './platform'
import type { PointerKind } from './pointer'
import { TouchTracker, handleScale, kindOf, pinchZoomFactor, slopScale } from './pointer'
import { saveProjectVersion, listProjectVersions, readProjectVersion } from './project-history'
import type { VersionSummary } from './project-history'
import './App.css'

// The Mac App Store build runs the bundled copy off file://, where the Vite
// dev-server proxies do not exist and a root-relative "/tsb-api/…" resolves
// to the filesystem root. Packaged, those calls go straight to the
// rhinestones vhost, which serves both proxies with Access-Control-Allow-
// Origin: *. CDN art rides the API's image-proxy instead of /tsb-cdn because
// the Spaces CDN sends no CORS header and the shape fetch needs one.
const PACKAGED = !location.protocol.startsWith('http')
const TSB_ORIGIN = 'https://rhinestones.tshirtbrothers.com'
const tsbApi = (path: string) => (PACKAGED ? TSB_ORIGIN + path : path)

type Tool = 'select' | 'add' | 'node' | 'pen' | 'draw'
type StoneMode = 'outline' | 'fill' | 'both'
// What a committed design was generated FROM, kept so it can be re-stoned
// at another size. Contours are normalised to a (0,0) top-left corner at
// the scale they were generated; sx/sy is the scale the element is at now.
// Resizing never scales holes: the contours are scaled and the stones are
// laid out again at the panel's current stone size and spacing.
const vecPaths = (v: VecItem): Pt[][] => v.base.map((p) => p.map((q) => ({ x: q.x * v.s + v.x, y: q.y * v.s + v.y })))
const vecBox = (v: VecItem) => ({ minX: v.x, minY: v.y, maxX: v.x + v.baseW * v.s, maxY: v.y + v.baseH * v.s })
const normaliseContours = (contours: Pt[][]): Pt[][] => {
  let minX = Infinity, minY = Infinity
  for (const c of contours) for (const q of c) { if (q.x < minX) minX = q.x; if (q.y < minY) minY = q.y }
  if (!isFinite(minX)) return contours
  return contours.map((c) => c.map((q) => ({ x: q.x - minX, y: q.y - minY })))
}

// splitContoursIntoLetters moved to contours.ts — shared with arc text.

// Rotate points by `rad` around `center` — used when baking rotation into
// cut-line objects (holes are circles, so stone rotation is exact too).
const rotatePt = (q: Pt, center: Pt, rad: number): Pt => {
  const cos = Math.cos(rad), sin = Math.sin(rad)
  const dx = q.x - center.x, dy = q.y - center.y
  return { x: center.x + dx * cos - dy * sin, y: center.y + dx * sin + dy * cos }
}

type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'
const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

const DEFAULT_MARGIN = 5 // mm standoff around design in exports; set per-job in the Cut panel

// template-integrity floor (sticky flock ~0.5-1.2mm edge gap) regardless of
// how wide the design spacing is set
const hardGapOf = (spacing: number) => Math.max(0.5, Math.min(spacing, 1.2))

// Font-picker rows show each family IN its own face. A row loads its font
// only when scrolled into view, and the Google CSS request carries
// `text=<family name>` so the served woff2 contains just those glyphs —
// a few KB — which is what makes previewing a 1,900-font catalog viable.
const previewLoaded = new Set<string>()
function ensureGooglePreview(family: string) {
  if (previewLoaded.has(family)) return
  previewLoaded.add(family)
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = `https://fonts.googleapis.com/css2?family=${family.replace(/ /g, '+')}&text=${encodeURIComponent(family)}&display=swap`
  document.head.appendChild(link)
}
async function ensureCustomPreview(family: string) {
  const key = `custom:${family}`
  if (previewLoaded.has(key)) return
  previewLoaded.add(key)
  try {
    const buf = await getFont(family)
    if (!buf) return
    const face = new FontFace(family, buf)
    await face.load()
    document.fonts.add(face)
  } catch {
    // preview only — the row just stays in the UI font
  }
}
function FontPreviewName({ family, custom }: { family: string; custom: boolean }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [ready, setReady] = useState(() => previewLoaded.has(custom ? `custom:${family}` : family))
  useEffect(() => {
    const el = ref.current
    if (!el || ready) return
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return
        io.disconnect()
        if (custom) void ensureCustomPreview(family).then(() => setReady(true))
        else { ensureGooglePreview(family); setReady(true) }
      },
      { root: el.closest('.fontlist'), rootMargin: '150px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [family, custom, ready])
  return (
    <span ref={ref} className="fname" style={ready ? { fontFamily: `'${family}'` } : undefined}>
      {family}
    </span>
  )
}

// Illustrator-style glyphs for the Align / Pathfinder buttons.
function AlignIcon({ kind }: { kind: string }) {
  const c = 'currentColor'
  const box = (x: number, y: number, w: number, h: number, fill = c, op = 1) => <rect x={x} y={y} width={w} height={h} fill={fill} fillOpacity={op} rx={1} />
  const line = (x1: number, y1: number, x2: number, y2: number) => <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={c} strokeWidth={1.5} />
  let body: React.ReactNode
  switch (kind) {
    case 'left': body = <>{line(3, 2, 3, 18)}{box(5, 4, 10, 4)}{box(5, 11, 6, 4)}</>; break
    case 'hcenter': body = <>{line(10, 2, 10, 18)}{box(4, 4, 12, 4)}{box(6, 11, 8, 4)}</>; break
    case 'right': body = <>{line(17, 2, 17, 18)}{box(5, 4, 10, 4)}{box(9, 11, 6, 4)}</>; break
    case 'top': body = <>{line(2, 3, 18, 3)}{box(4, 5, 4, 10)}{box(11, 5, 4, 6)}</>; break
    case 'vcenter': body = <>{line(2, 10, 18, 10)}{box(4, 4, 4, 12)}{box(11, 6, 4, 8)}</>; break
    case 'bottom': body = <>{line(2, 17, 18, 17)}{box(4, 5, 4, 10)}{box(11, 9, 4, 6)}</>; break
    case 'dist-h': body = <>{box(2, 6, 3, 8)}{box(8.5, 6, 3, 8)}{box(15, 6, 3, 8)}</>; break
    case 'dist-v': body = <>{box(6, 2, 8, 3)}{box(6, 8.5, 8, 3)}{box(6, 15, 8, 3)}</>; break
    case 'space-h': body = <>{line(2, 2, 2, 18)}{line(18, 2, 18, 18)}{box(5, 6, 3, 8)}{box(12, 6, 3, 8)}</>; break
    case 'space-v': body = <>{line(2, 2, 18, 2)}{line(2, 18, 18, 18)}{box(6, 5, 8, 3)}{box(6, 12, 8, 3)}</>; break
    case 'unite': body = <>{box(3, 3, 9, 9)}{box(8, 8, 9, 9)}</>; break
    case 'minus': body = <>{box(3, 3, 9, 9)}{box(8, 8, 9, 9, '#12151c')}<rect x={8} y={8} width={9} height={9} fill="none" stroke={c} strokeWidth={1.2} /></>; break
    case 'intersect': body = <><rect x={3} y={3} width={9} height={9} fill="none" stroke={c} strokeWidth={1.2} /><rect x={8} y={8} width={9} height={9} fill="none" stroke={c} strokeWidth={1.2} />{box(8, 8, 4, 4)}</>; break
    case 'exclude': body = <>{box(3, 3, 9, 9)}{box(8, 8, 9, 9)}{box(8, 8, 4, 4, '#12151c')}</>; break
    default: body = null
  }
  return <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">{body}</svg>
}

// `tip` is the section's explainer. It hangs off the header as a tooltip
// rather than a paragraph of body text: the standing explanation was pushing
// the controls it describes off the first screen of the sidebar.
function Section({ title, defaultOpen = false, tip, children }: {
  title: string
  defaultOpen?: boolean
  tip?: string
  children: React.ReactNode
}) {
  return (
    <details className="sec" data-section={title} open={defaultOpen}>
      <summary title={tip}>{title}</summary>
      <div className="sec-body">{children}</div>
    </details>
  )
}

// Saved presets win (the operator's tuned numbers), but any built-in preset
// missing from the saved list is added, so new manufacturer entries show up
// in a browser that already has a saved list. Built-in metadata (group,
// blade, note) is refreshed on saved entries of the same name.
function loadPresets(): MaterialPreset[] {
  try {
    const raw = safeStorage.getItem('stonecut.presets')
    if (raw) {
      const saved = JSON.parse(raw) as MaterialPreset[]
      if (Array.isArray(saved) && saved.length) {
        const byName = new Map(DEFAULT_PRESETS.map((d) => [d.name, d]))
        const merged: MaterialPreset[] = saved.map((p): MaterialPreset => {
          const d = byName.get(p.name)
          return d ? { ...d, ...p, group: d.group, blade: d.blade, note: d.note } : { ...p, group: p.group ?? 'My presets' }
        })
        const have = new Set(merged.map((p) => p.name))
        for (const d of DEFAULT_PRESETS) if (!have.has(d.name)) merged.push(d)
        return merged
      }
    }
  } catch { /* fall through */ }
  return DEFAULT_PRESETS
}

// Maximum cutting width per CE6000 model (Graphtec datasheet: 375 / 603 /
// 1213 mm). The board is the LOADED media, so these only seed the width.
const PLOTTERS: { id: string; name: string; cutIn: number }[] = [
  { id: 'ce6000-40', name: 'CE6000-40', cutIn: 14.75 },
  { id: 'ce6000-60', name: 'CE6000-60', cutIn: 23.75 },
  { id: 'ce6000-120', name: 'CE6000-120', cutIn: 47.75 },
]

// Zoom is px per mm. 100% = the design at true size on a 96-dpi screen.
const PX_PER_MM_100 = 96 / 25.4
const ZOOM_MIN = 0.4
const ZOOM_MAX = 40

// The design itself (stones + the size table they index) is saved to the
// browser so a refresh, a crash, or a closed tab does not wipe the work.
// Settings were always saved; the stones were the one thing that was not.
const DESIGN_KEY = 'stonecut.design'
// 'on' | 'off' | absent. Absent means decide automatically — see fingerDraw.
const FINGER_DRAW_KEY = 'stonecut.fingerDraw'
let recoveryLoadError: string | null = null
function loadDesign(): Project | null {
  try {
    const raw = safeStorage.getItem(DESIGN_KEY)
    return raw ? parseProject(JSON.parse(raw)) : null
  } catch (e) {
    recoveryLoadError = `Recovery unavailable: ${e instanceof Error ? e.message : e}`
    return null
  }
}

// Lrisy wholesale rhinestone range (lrisy.com/collections/wholesale-rhinestones-bulk,
// pulled 2026-10-25) — their catalog color names with hexes approximated
// from the product photos. The picker stays free-form; these are presets.
const LRISY_COLORS: { n: string; c: string }[] = [
  { n: 'Crystal (Silver White)', c: '#e9eef5' },
  { n: 'AB Crystal Iridescent', c: '#d8e6f5' },
  { n: 'Snow Opal', c: '#f4f6ef' },
  { n: 'Black Pearl', c: '#23262e' },
  { n: 'Jet Black', c: '#0d0d10' },
  { n: 'Grey', c: '#9aa0a8' },
  { n: 'Deep Blue', c: '#1d3f8f' },
  { n: 'Dream Blue AB', c: '#9cc4f0' },
  { n: 'Light Blue (Aquamarine)', c: '#7ec8e3' },
  { n: 'Blue Purple', c: '#5a4fcf' },
  { n: 'Purple', c: '#7a3fa8' },
  { n: 'Emerald Green', c: '#0e7a4f' },
  { n: 'Grass Green', c: '#4caf50' },
  { n: 'Olive Green', c: '#708238' },
  { n: 'Pacific Opal', c: '#a7d8c9' },
  { n: 'Lemon Yellow', c: '#f7e04b' },
  { n: 'Yellow Gold', c: '#e8b923' },
  { n: 'Gold', c: '#d4af37' },
  { n: 'Khaki', c: '#b9a37e' },
  { n: 'Champagne Pink', c: '#efc9b8' },
  { n: 'Pink Opal', c: '#f4b8c8' },
  { n: 'Gold Pink', c: '#e89bb0' },
  { n: 'Fuchsia (Rose Pink)', c: '#d81b7f' },
  { n: 'Rose Red', c: '#c21e56' },
  { n: 'American Red', c: '#c8102e' },
  { n: 'Orange Red', c: '#e2502b' },
  { n: 'Brown', c: '#6b4a2f' },
]
// Catalog name for a hex: exact palette match, else the nearest palette
// color within a tolerant RGB distance (marked ≈), else the raw hex.
function colorName(hex: string): string {
  const h = hex.toLowerCase()
  const exact = LRISY_COLORS.find((s) => s.c === h)
  if (exact) return exact.n
  const rgb = (x: string) => [parseInt(x.slice(1, 3), 16), parseInt(x.slice(3, 5), 16), parseInt(x.slice(5, 7), 16)]
  if (!/^#[0-9a-f]{6}$/.test(h)) return hex
  const [r, g, b] = rgb(h)
  let best: { n: string; d: number } | null = null
  for (const s of LRISY_COLORS) {
    const [r2, g2, b2] = rgb(s.c)
    const d = Math.hypot(r - r2, g - g2, b - b2)
    if (!best || d < best.d) best = { n: s.n, d }
  }
  return best && best.d < 60 ? `≈ ${best.n}` : hex
}
function Swatches({ value, onPick }: { value: string; onPick: (c: string) => void }) {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6 }} title="Lrisy stone colors">
      {LRISY_COLORS.map((s) => (
        <button
          key={s.c}
          title={s.n}
          onClick={() => onPick(s.c)}
          style={{
            // WebKit gives an empty <button> an intrinsic line box, and on
            // iOS that wins over `height` — the swatches came out as tall
            // ellipses on the iPad. Zero the line and pin the aspect ratio.
            width: 18, height: 18, minHeight: 0, aspectRatio: '1', lineHeight: 0, fontSize: 0,
            padding: 0, flex: 'none', borderRadius: '50%', background: s.c,
            border: value.toLowerCase() === s.c ? '2px solid #fff' : '1px solid #444c5e', cursor: 'pointer',
          }}
        />
      ))}
    </div>
  )
}

export default function App() {
  const [initialDesign] = useState(loadDesign)
  // Start card on an empty board, OFF by default: Kevin wants to land on a
  // blank board with the Draw tool live, not clear a card first. File →
  // "Show start screen" turns it back on and the checkbox remembers that.
  // Key is `startcard2`: the old one was already written as "1" on every
  // launch, so reusing it would have left existing installs on the card.
  const [startCardPref, setStartCardPref] = useState(() => safeStorage.getItem('stonecut.startcard2') === '1')
  useEffect(() => { safeStorage.setItem('stonecut.startcard2', startCardPref ? '1' : '0') }, [startCardPref])
  const [startCardShown, setStartCardShown] = useState(startCardPref)
  const savedDesign = useRef(initialDesign)
  const [release, setRelease] = useState('')
  useEffect(() => { void fetch('./build-info.json').then((r) => r.ok ? r.json() : null).then((d) => { if (typeof d?.commit === 'string') setRelease(d.commit.slice(0, 7)) }).catch(() => {}) }, [])
  const [recoveryStatus, setRecoveryStatus] = useState(recoveryLoadError ?? 'Recovery ready')
  const [savedProfile, setSavedProfile] = useState<CutterProfile | null>(initialDesign?.context?.cutter ?? null)
  const [stones, setStones] = useState<Stone[]>(() => savedDesign.current?.stones ?? [])
  const stonesRef = useRef<Stone[]>([])
  // last image commit — while untouched, generation-setting changes REGENERATE
  // it in place instead of only affecting the next add
  const lastImageRef = useRef<{ file: File; offsetY: number; before: Stone[]; after: Stone[]; el?: number } | null>(null)
  // The last text commit, so stone-setting changes can regenerate it in
  // place while its text is untouched (same idea as the image regen).
  // Persisted with the design and rehydrated when the font comes back:
  // losing it across a reload meant the first setting change popped a
  // duplicate preview below the restored design instead of re-stoning it.
  const lastTextRef = useRef<{ el: number; font: unknown; fontName: string; text: string; height: number; spacing: number; bend: number } | null>(null)
  // element ids continue past whatever the saved design used
  const elSeq = useRef((savedDesign.current?.stones ?? []).reduce((m, s) => Math.max(m, s.el ?? 0), 0) + 1)
  // Undo/redo can resurrect stones whose ids are above elSeq (File -> Open
  // rewinds it to the opened file's max), so a bare elSeq.current++ could
  // hand out an id that is already on the board — the new commit would then
  // move as one unit with that element. Always step past the live board.
  const nextEl = useCallback(() => {
    let m = elSeq.current
    for (const st of stonesRef.current) if (st.el != null && st.el >= m) m = st.el + 1
    // recipes and bead paths OUTLIVE their stones (undo, deletions) and the
    // whole map survives a reload while elSeq resets — a reused id made a
    // fresh fill inherit a dead bead path, and a spacing chip re-threaded a
    // giant ghost letter onto the board. Ids must clear the graveyard too.
    for (const k of Object.keys(elementsRef.current)) if (+k >= m) m = +k + 1
    for (const k of Object.keys(beadsRef.current)) if (+k >= m) m = +k + 1
    elSeq.current = m + 1
    return m
  }, [])
  const [selection, setSelection] = useState<Set<number>>(new Set())
  const [sizes, setSizes] = useState<Record<string, StoneSpec>>(() => savedDesign.current?.sizes ?? { ...DEFAULT_SIZES })
  const [elements, setElements] = useState<Elements>(() => savedDesign.current?.elements ?? {})
  // The path each beaded element was threaded along, so its stones can be
  // re-spaced at a new size or gap without re-selecting the cut line.
  const [beads, setBeads] = useState<Record<number, BeadRecipe>>(() => savedDesign.current?.beads ?? {})
  const beadsRef = useRef(beads)
  beadsRef.current = beads
  const elementsRef = useRef<Elements>(elements)
  elementsRef.current = elements
  const [vectors, setVectors] = useState<VecItem[]>(() => savedDesign.current?.vectors ?? [])
  const vectorsRef = useRef<VecItem[]>(vectors)
  vectorsRef.current = vectors
  const vecSeq = useRef((savedDesign.current?.vectors ?? []).reduce((m, v) => Math.max(m, v.id), 0) + 1)
  // Selected cut-line objects (several at once: shift-click, marquee).
  const [selVecs, setSelVecs] = useState<Set<number>>(() => new Set())
  const selVecsRef = useRef(selVecs)
  selVecsRef.current = selVecs
  // cmd-G / shift-cmd-G reach handlers declared further down the component
  const keyActionsRef = useRef<{ group: () => void; ungroup: () => void; ungroupElement: () => void }>({ group: () => {}, ungroup: () => {}, ungroupElement: () => {} })
  const [gap, setGap] = useState(initialDesign?.context?.gap ?? 0.8) // min edge-to-edge gap between holes, mm
  // Fill spacing is its OWN control, but follows the outline's until it is
  // set: a dense fill under an open outline is a real design, and so is one
  // number for both. null means follow; a number means the operator chose.
  const [fillGapSet, setFillGapSet] = useState<number | null>(() => {
    const raw = safeStorage.getItem('stonecut.fillgap')
    const n = raw == null || raw === '' ? NaN : +raw
    return Number.isFinite(n) && n >= 0 ? n : null
  })
  useEffect(() => { safeStorage.setItem('stonecut.fillgap', fillGapSet == null ? '' : String(fillGapSet)) }, [fillGapSet])
  const [workspace, setWorkspace] = useState('all')
  const [panelOpen, setPanelOpen] = useState(false)
  // Opens on Select. Draw-on-launch was tried (2026-11-27) and reverted the
  // same day: landing in a drawing tool means the first stray click on a
  // finished design puts a stone in it.
  const [tool, setTool] = useState<Tool>('select')
  const [addSize, setAddSize] = useState<'auto' | string>('auto') // stone size for manual adds
  // which field a manual add lands in: Auto blends with the nearest stone,
  // Outline/Fill force it — there was no way to put a fill stone in an
  // outline gap or vice versa
  const [addField, setAddField] = useState<'auto' | 'outline' | 'fill'>('auto')
  const [outlineDesign, setOutlineDesign] = useState<'single' | 'double' | 'ghost' | 'centerline'>('single')
  const [strokePolicy, setStrokePolicy] = useState<'auto' | 'walls'>('auto')
  const [uniformRhythm, setUniformRhythm] = useState(true)
  const [canEcho, setCanEcho] = useState(true)
  const [fillStyle, setFillStyle] = useState<'grid' | 'brick' | 'concentric' | 'radial'>('brick')
  // LAYERS — see src/layers.ts. The active layer is what new text / shapes /
  // images / lines land on, and its stone size, fill size and colours are
  // what the Stones and Fill panels (and the live preview) work with.
  const [layers, setLayers] = useState<Layer[]>(() => {
    const d = savedDesign.current
    return resolveLayers(d?.layers, d?.stones ?? [], d?.vectors ?? [], d?.sizes ?? DEFAULT_SIZES, d?.context ?? {})
  })
  const layersRef = useRef<Layer[]>(layers)
  layersRef.current = layers
  const [activeLayerId, setActiveLayerId] = useState<number>(() => {
    const want = savedDesign.current?.context?.activeLayer
    return want != null && layersRef.current.some((l) => l.id === want) ? want : layersRef.current[0].id
  })
  const [renamingLayer, setRenamingLayer] = useState<number | null>(null)
  // Layers hold cut lines as well as stones, so a layer with no stones keeps
  // its stone size / colour controls folded away until they are asked for.
  const [stoneCtlOpen, setStoneCtlOpen] = useState<Set<number>>(new Set())
  // The Lrisy swatches live IN the layer card, not in a popover over it
  // (Doc, 2026-12-01): a floating menu anchored to the controls row dropped
  // over the card BELOW it, so layer 1's swatches read as layer 2's. In flow
  // the card simply grows, and it collapses with the card. One open at a
  // time across the whole panel — two open grids is a wall of colour.
  const [swatchOpen, setSwatchOpen] = useState<{ layer: number; which: 'color' | 'fillColor' } | null>(null)
  const activeLayer = layers.find((l) => l.id === activeLayerId) ?? layers[0]
  // SELECTION OWNS THE ACTIVE LAYER (Doc, 2026-11-30): "when an object is
  // selected so too must its layer be selected as well". Picking a stone
  // already jumped to its layer; picking a CUT LINE did not, so the panels
  // kept editing whatever layer was highlighted — edits aimed at a selected
  // small star landed on a big one. Any selection that sits on exactly one
  // layer now makes that layer active, however it was selected (click,
  // marquee, Select-all, the Vector cut list).
  useEffect(() => {
    const ids = new Set<number>()
    for (const i of selection) { const st = stones[i]; if (st) ids.add(layerOf(st)) }
    for (const v of vectors) if (selVecs.has(v.id)) ids.add(layerOf(v))
    if (ids.size !== 1) return // nothing picked, or a mixed-layer selection
    const only = [...ids][0]
    if (only !== activeLayerId && layers.some((l) => l.id === only)) setActiveLayerId(only)
  }, [selection, selVecs, stones, vectors, layers, activeLayerId])
  useEffect(() => { if (!layers.some((l) => l.id === activeLayerId)) setActiveLayerId(layers[0].id) }, [layers, activeLayerId])
  const layerMap = useMemo(() => new Map(layers.map((l) => [l.id, l])), [layers])
  // the layer an object belongs to (strays fall back to the active layer)
  const layerFor = useCallback((s: { lay?: number }) => layerMap.get(layerOf(s)) ?? activeLayer, [layerMap, activeLayer])
  // drawn and cut? hidden layers vanish from the board and from the machine
  const layerShown = useCallback((s: { lay?: number }) => layerMap.get(layerOf(s))?.visible ?? true, [layerMap])
  // pickable? hidden or locked layers can't be selected, erased or dragged
  const layerOpen = useCallback((s: { lay?: number }) => { const l = layerMap.get(layerOf(s)); return !l || (l.visible && !l.locked) }, [layerMap])
  const fillGap = fillGapSet ?? gap
  const curSize = activeLayer.size
  const fillSize = activeLayer.fillSize
  const outlineColor = activeLayer.color
  const fillColor = activeLayer.fillColor
  const [echoUpsize, setEchoUpsize] = useState<number | null>(null)
  const outlineStyle: 'auto' | 'walls' | 'centerline' =
    outlineDesign === 'centerline' ? 'centerline' : strokePolicy
  const [zoom, setZoom] = useState(6) // px per mm
  // artboard: the physical sheet, sized in true inches (1in = 25.4mm)
  const [boardWIn, setBoardWIn] = useState(() => initialDesign?.context?.boardWIn ?? +(safeStorage.getItem('stonecut.boardW') ?? 12))
  const [boardHIn, setBoardHIn] = useState(() => initialDesign?.context?.boardHIn ?? +(safeStorage.getItem('stonecut.boardH') ?? 12))
  useEffect(() => { safeStorage.setItem('stonecut.boardW', String(boardWIn)) }, [boardWIn])
  useEffect(() => { safeStorage.setItem('stonecut.boardH', String(boardHIn)) }, [boardHIn])
  // artboard colour = the loaded material's colour, so stone colours are
  // judged against the flock/vinyl they'll sit on. null = the default
  // subtle translucent board.
  const [boardColor, setBoardColor] = useState<string | null>(() => initialDesign?.context?.boardColor ?? (safeStorage.getItem('stonecut.boardColor') || null))
  useEffect(() => {
    if (boardColor) safeStorage.setItem('stonecut.boardColor', boardColor)
    else safeStorage.removeItem('stonecut.boardColor')
  }, [boardColor])
  // sparkle simulation: stones render as faceted gems instead of flat dots
  const [simView, setSimView] = useState(() => safeStorage.getItem('stonecut.sim') === '1')
  useEffect(() => { safeStorage.setItem('stonecut.sim', simView ? '1' : '0') }, [simView])
  // garment mockup modal
  const [mockupOpen, setMockupOpen] = useState(false)
  const [garmentColor, setGarmentColor] = useState(() => initialDesign?.context?.garmentColor ?? (safeStorage.getItem('stonecut.garment') || '#1a1a2e'))
  useEffect(() => { safeStorage.setItem('stonecut.garment', garmentColor) }, [garmentColor])
  const [chestIn, setChestIn] = useState(20)
  const [dropIn, setDropIn] = useState(3)
  const mockupCanvasRef = useRef<HTMLCanvasElement>(null)
  // real S&S product photos via the TSB API (same droplet; /tsb-api proxied
  // in dev and on the rhinestones vhost; image-proxy adds the CORS header
  // that keeps the canvas untainted for the PNG download)
  interface SsColor { name: string; hex: string | null; swatch: string | null; image: string | null; backImage: string | null }
  const [mkMode, setMkMode] = useState<'photo' | 'tee'>('photo')
  const [mkSearch, setMkSearch] = useState('')
  const [mkResults, setMkResults] = useState<{ ss_id: string; name: string; brand: string }[]>([])
  const [mkStyle, setMkStyle] = useState<{ ssId: string; name: string; brand: string } | null>(() => {
    try { return JSON.parse(safeStorage.getItem('stonecut.mkstyle') ?? 'null') } catch { return null }
  })
  const [mkColors, setMkColors] = useState<SsColor[]>([])
  const [mkColorIdx, setMkColorIdx] = useState(0)
  const [mkView, setMkView] = useState<'front' | 'back'>('front')
  // how much of the photo's width the garment chest spans — S&S flat shots
  // vary by brand, so it's a visible calibration, not a hidden constant
  const [mkSpan, setMkSpan] = useState(() => +(safeStorage.getItem('stonecut.mkspan') ?? 62))
  useEffect(() => { safeStorage.setItem('stonecut.mkspan', String(mkSpan)) }, [mkSpan])
  const [mkOff, setMkOff] = useState({ x: 0, y: 0 })
  const mkDrag = useRef<{ x: number; y: number } | null>(null)
  const mkImgRef = useRef<HTMLImageElement | null>(null)
  const [mkImgTick, setMkImgTick] = useState(0)
  const searchStyles = useCallback(async () => {
    const q = mkSearch.trim()
    if (!q) return
    try {
      const j = await fetch(tsbApi(`/tsb-api/products?search=${encodeURIComponent(q)}&limit=10`)).then((r) => r.json())
      const rows = (j.products ?? []).filter((p: { ss_id?: string }) => p.ss_id)
      setMkResults(rows.map((p: { ss_id: string; name: string; brand: string }) => ({ ss_id: p.ss_id, name: p.name, brand: p.brand })))
      if (!rows.length) setStatus(`No S&S styles match “${q}”`)
    } catch {
      setStatus('Could not reach the T-Shirt Brothers product API')
    }
  }, [mkSearch])
  const selectStyle = useCallback(async (s: { ss_id: string; name: string; brand: string }) => {
    const style = { ssId: s.ss_id, name: s.name, brand: s.brand }
    setMkStyle(style)
    safeStorage.setItem('stonecut.mkstyle', JSON.stringify(style))
    setMkResults([])
    setMkColors([])
    setMkColorIdx(0)
    try {
      const j = await fetch(tsbApi(`/tsb-api/products/colors/${s.ss_id}`)).then((r) => r.json())
      const colors = (j.colors ?? []).filter((c: SsColor) => c.image || c.backImage)
      setMkColors(colors)
      if (!colors.length) setStatus(`${s.name}: S&S has no product photos for this style`)
    } catch {
      setStatus('Could not load colors for that style')
    }
  }, [])
  // opening the modal with a remembered style: fetch its colors once
  useEffect(() => {
    if (mockupOpen && mkMode === 'photo' && mkStyle && !mkColors.length)
      void selectStyle({ ss_id: mkStyle.ssId, name: mkStyle.name, brand: mkStyle.brand })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mockupOpen])
  // load the chosen colour's photo through the CORS proxy
  useEffect(() => {
    if (!mockupOpen || mkMode !== 'photo') return
    const c = mkColors[mkColorIdx]
    const url = c ? (mkView === 'back' ? c.backImage ?? c.image : c.image ?? c.backImage) : null
    if (!url) { mkImgRef.current = null; setMkImgTick((t) => t + 1); return }
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => { mkImgRef.current = img; setMkImgTick((t) => t + 1) }
    img.onerror = () => { mkImgRef.current = null; setMkImgTick((t) => t + 1); setStatus('Could not load the garment photo') }
    img.src = tsbApi(`/tsb-api/products/image-proxy?url=${encodeURIComponent(url)}`)
  }, [mockupOpen, mkMode, mkColors, mkColorIdx, mkView])
  // light material needs dark rules/labels on it, and vice versa
  const boardIsLight = useMemo(() => {
    if (!boardColor) return false
    const n = parseInt(boardColor.slice(1), 16)
    const lum = 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)
    return lum > 140
  }, [boardColor])
  // standoff between the cutter origin and the nearest hole. The CE6000's pinch
  // rollers sit on the material edges and can't be cut under, so 0 only works
  // when ORIGIN is set inboard of them.
  const [margin, setMargin] = useState(() => initialDesign?.context?.margin ?? +(safeStorage.getItem('stonecut.margin') ?? DEFAULT_MARGIN))
  useEffect(() => { safeStorage.setItem('stonecut.margin', String(margin)) }, [margin])
  // Minimum clearance between any cut and a media edge, in inches. Flock lifts
  // and shifts wherever the sheet is not pinned: a corner half an inch from the
  // side edge with an inch of lead under the rollers cut ragged, oval holes no
  // stone would seat in, while the rest of the template was perfect. The
  // preview shows the safe zone and flags the edges a cut comes too close
  // to. A warning, never a block — a sheet on a tacky mat cuts fine at 0.
  // Default ½″, not 1″ (changed 2026-11-28): a 12×12 sheet lost a 1″ band on
  // every edge — a quarter of the sheet — and the rollers hold fine at ½″.
  // Key is edgemin2: the old key was rewritten as "1" on every launch, so a
  // stored 1 could not be told apart from a deliberate 1.
  const [edgeMinIn, setEdgeMinIn] = useState(() => {
    const v = +(safeStorage.getItem('stonecut.edgemin2') ?? 0.5)
    return isFinite(v) && v >= 0 ? v : 0.5
  })
  useEffect(() => { safeStorage.setItem('stonecut.edgemin2', String(edgeMinIn)) }, [edgeMinIn])
  // 'design' re-zeroes the job to its own bounding box (cut always starts at
  // the machine origin); 'artboard' keeps the stones where they sit on the
  // sheet, so what you positioned on the page is what gets cut.
  const [placement, setPlacement] = useState<'design' | 'artboard'>(
    () => initialDesign?.context?.placement ?? (safeStorage.getItem('stonecut.placement') === 'design' ? 'design' : 'artboard'),
  )
  useEffect(() => { safeStorage.setItem('stonecut.placement', placement) }, [placement])
  // Graphtec carriages home to the right, so 'br' is the common CE6000 setup.
  const [originCorner, setOriginCorner] = useState<OriginCorner>(
    () => (safeStorage.getItem('stonecut.origin') === 'bl' ? 'bl' : 'br'),
  )
  useEffect(() => { safeStorage.setItem('stonecut.origin', originCorner) }, [originCorner])
  // Must match MENU -> I/F -> STEP SIZE on the machine, or the job is scaled.
  // Default is 0.100 mm (254 steps/in, 10 units/mm) — what Kevin's CE6000 is
  // set to. The old 20 u/mm default cut every hole at double size on it. New
  // storage key so browsers that silently saved the old default start fresh.
  const [gpStep, setGpStep] = useState(() => +(safeStorage.getItem('stonecut.gpstep2') ?? 10) || 10)
  useEffect(() => { safeStorage.setItem('stonecut.gpstep2', String(gpStep)) }, [gpStep])
  // On by default: the app sends the preset's speed and force ahead of the
  // geometry. The machine only honours them when TOOLS SETTING ->
  // CONDITION PRIORITY is PROGRAM; otherwise the panel conditions still win.
  // New storage key so browsers that saved the old off-default flip to on.
  const [sendConditions, setSendConditions] = useState(
    () => safeStorage.getItem('stonecut.sendcond2') !== '0',
  )
  // Graphtec's first coordinate is the media-feed axis. The board is drawn
  // with feed running up the screen (model Y), so swapped is the correct
  // default; the toggle stays for a machine whose axes have been rotated.
  const [swapAxes, setSwapAxes] = useState(() => safeStorage.getItem('stonecut.swap') !== '0')
  useEffect(() => { safeStorage.setItem('stonecut.swap', swapAxes ? '1' : '0') }, [swapAxes])
  // Firmware circles: holes as GP-GL W arc commands (one per hole, machine-
  // interpolated) instead of 12-24 segment polygons. OFF until live-tested
  // on the CE6000 — flip it in Cutter setup after a good test cut.
  const [wCircles, setWCircles] = useState(() => safeStorage.getItem('stonecut.wcircles') === '1')
  useEffect(() => { safeStorage.setItem('stonecut.wcircles', wCircles ? '1' : '0') }, [wCircles])
  // Overcut: recut this far past each hole's closing point so the blade's
  // swivel tag doesn't hold the chad in. 0 = old behaviour.
  const [overcut, setOvercut] = useState(() => {
    const v = +(safeStorage.getItem('stonecut.overcut') ?? 0.5)
    return isFinite(v) && v >= 0 ? v : 0.5
  })
  useEffect(() => { safeStorage.setItem('stonecut.overcut', String(overcut)) }, [overcut])
  useEffect(() => { safeStorage.setItem('stonecut.sendcond2', sendConditions ? '1' : '0') }, [sendConditions])
  const boardWmm = boardWIn * 25.4
  const boardHmm = boardHIn * 25.4
  const [status, setStatus] = useState('Ready')
  // Can this host reach the Graphtec at all? Fixed for the life of the page:
  // WebUSB does not appear at runtime. On the iPad companion this is false,
  // which turns the cut controls into export controls rather than leaving a
  // dead button behind.
  const cutterReachable = useMemo(() => hasWebUSB(), [])
  // An export whose bytes are built but which lost the user gesture it needed
  // to reach the iPadOS share sheet. Holds the filename; the blob itself sits
  // in save-target.ts. Null on every host that can just download.
  const [pendingSave, setPendingSave] = useState<string | null>(null)
  // resizable sidebar: drag the strip between the panel and the canvas
  const [panelW, setPanelW] = useState(() => {
    const v = +(safeStorage.getItem('stonecut.panelw') ?? 300)
    return isFinite(v) ? Math.min(560, Math.max(240, v)) : 300
  })
  useEffect(() => { safeStorage.setItem('stonecut.panelw', String(panelW)) }, [panelW])
  const panelDrag = useRef(false)

  // text panel
  const [font, setFont] = useState<opentype.Font | null>(null)
  const [fontName, setFontName] = useState('')
  interface GFont {
    id: string
    f: string // family
    c: string // category
    p: number // popularity rank
    r: string | null // regular ttf url
    b: string | null // bold ttf url
  }
  const [gfonts, setGfonts] = useState<GFont[]>([])
  const [fontSearch, setFontSearch] = useState('')
  const [fontCat, setFontCat] = useState('all')
  const [fontOpen, setFontOpen] = useState(false)
  const [hiIdx, setHiIdx] = useState(-1)
  const loadTimer = useRef<number | undefined>(undefined)
  const pickerRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) setFontOpen(false)
    }
    window.addEventListener('mousedown', h)
    return () => window.removeEventListener('mousedown', h)
  }, [])
  const [selFont, setSelFont] = useState('')
  const [weight, setWeight] = useState<'bold' | 'regular'>('bold')
  const fontCache = useRef(new Map<string, opentype.Font>())
  // installed custom fonts (IndexedDB) — presented as GFont rows with a
  // "custom:" id so search, chips and arrow-key browsing treat them like
  // any catalog font
  const [customFonts, setCustomFonts] = useState<string[]>([])
  useEffect(() => {
    listFonts().then(setCustomFonts).catch(() => {})
  }, [])
  useEffect(() => {
    // relative, not "/gfonts.json": the packaged build reads it out of the
    // app bundle over file://, where a leading slash is the filesystem root
    fetch('./gfonts.json')
      .then((r) => r.json())
      .then(setGfonts)
      .catch(() => setStatus('Could not load Google Fonts catalog'))
  }, [])

  const loadGFont = useCallback(
    async (gf: GFont, w: 'bold' | 'regular') => {
      if (gf.id.startsWith('custom:')) {
        const name = gf.f
        setSelFont(gf.id)
        const cached = fontCache.current.get(gf.id)
        if (cached) {
          setFont(cached)
          setFontName(name)
          setStatus(`Font: ${name}`)
          return
        }
        try {
          const buf = await getFont(name)
          if (!buf) throw new Error('missing')
          const parsed = parseFontBuffer(buf)
          fontCache.current.set(gf.id, parsed)
          setFont(parsed)
          setFontName(name)
          setStatus(`Font: ${name}`)
        } catch {
          setStatus(`Could not load ${name}`)
        }
        return
      }
      const url = (w === 'bold' ? gf.b ?? gf.r : gf.r ?? gf.b) ?? ''
      if (!url) {
        setStatus(`${gf.f}: no usable weight`)
        return
      }
      setSelFont(gf.id)
      const cached = fontCache.current.get(url)
      if (cached) {
        setFont(cached)
        setFontName(gf.f)
        setStatus(`Font: ${gf.f}`)
        return
      }
      setStatus(`Loading ${gf.f}…`)
      try {
        const buf = await fetch(url).then((r) => r.arrayBuffer())
        const parsed = parseFontBuffer(buf)
        fontCache.current.set(url, parsed)
        setFont(parsed)
        setFontName(gf.f)
        setStatus(`Font: ${gf.f}`)
      } catch {
        setStatus(`Could not load ${gf.f}`)
      }
    },
    [],
  )
  const fontMatches = useMemo(() => {
    const q = fontSearch.toLowerCase()
    const customs: GFont[] =
      fontCat === 'all' || fontCat === 'custom'
        ? customFonts
            .filter((n) => n.toLowerCase().includes(q))
            .map((n) => ({ id: `custom:${n}`, f: n, c: 'custom', p: 0, r: null, b: null }))
        : []
    if (fontCat === 'custom') return customs
    return [
      ...customs,
      ...gfonts.filter((f) => (fontCat === 'all' || f.c === fontCat) && f.f.toLowerCase().includes(q)),
    ]
  }, [gfonts, customFonts, fontCat, fontSearch])
  useEffect(() => { setHiIdx(-1) }, [fontSearch, fontCat])
  useEffect(() => {
    document.querySelector('.fontlist .hi')?.scrollIntoView({ block: 'nearest' })
  }, [hiIdx])
  // arrow-key browsing: highlight moves instantly, the font loads after a
  // short debounce so holding the key doesn't fire a request per row
  const moveHighlight = useCallback(
    (delta: number) => {
      setHiIdx((prev) => {
        if (!fontMatches.length) return prev
        const base = prev < 0 ? (delta > 0 ? -1 : 0) : prev
        const next = Math.max(0, Math.min(fontMatches.length - 1, base + delta))
        window.clearTimeout(loadTimer.current)
        loadTimer.current = window.setTimeout(() => {
          const f = fontMatches[next]
          if (f) void loadGFont(f, weight)
        }, 160)
        return next
      })
    },
    [fontMatches, loadGFont, weight],
  )

  const [text, setText] = useState('Joy')
  const [textHeight, setTextHeight] = useState(50)
  // Arc bend in degrees of total sweep: 0 = straight, + arches up (rainbow),
  // − bends down. Letters stay rigid — rotated into place, never warped.
  const [textBend, setTextBend] = useState(0)
  const [textMode, setTextMode] = useState<StoneMode>('outline')
  const [letterSpacing, setLetterSpacing] = useState(2)
  // What the text BECOMES: stone holes, vector cut lines, or both. Until the
  // user says "rhinestones", no holes preview — cut-lines-only (and
  // not-yet-chosen) shows just the letter outlines (Kevin, 2026-10-14).
  // Remembered across sessions once chosen.
  const [textOutput, setTextOutputRaw] = useState<'stones' | 'lines' | 'both' | null>(() => {
    const v = safeStorage.getItem('stonecut.textout')
    return v === 'stones' || v === 'lines' || v === 'both' ? v : null
  })
  const setTextOutput = (v: 'stones' | 'lines' | 'both') => {
    setTextOutputRaw(v)
    safeStorage.setItem('stonecut.textout', v)
  }
  const wantStones = textOutput === 'stones' || textOutput === 'both'
  const wantLines = textOutput === 'lines' || textOutput === 'both'

  // image panel
  const [imageFile, setImageFile] = useState<File | null>(null)
  const [imageSourceUrl, setImageSourceUrl] = useState<string | null>(null)
  const [imageMaskUrl, setImageMaskUrl] = useState<string | null>(null)
  const [imageStoneUrl, setImageStoneUrl] = useState<string | null>(null)
  const [imageHeightMm, setImageHeightMm] = useState(100)
  // An imported image is a thing you TRACE OVER first and a stone source
  // second: it sits on the board at an opacity you control, so the Draw and
  // Pen tools have something to follow whether or not it is ever auto-traced.
  const [refOn, setRefOn] = useState(true)
  // Has the operator asked for an automatic trace of this image? Until they
  // have, the import stays a backdrop and no stones are generated.
  const [traceArmed, setTraceArmed] = useState(false)
  // Bumped by Auto to ask the live preview for a fresh run on an image that
  // is ALREADY loaded with unchanged settings (nothing else in the preview
  // effect's dependencies would change, so no preview would appear).
  const [traceNonce, setTraceNonce] = useState(0)
  const [refOpacity, setRefOpacity] = useState(50)
  const [refAspect, setRefAspect] = useState(1) // natural height / width
  const [refPos, setRefPos] = useState<{ x: number; y: number } | null>(null) // mm; null centres it
  // Which cut-line objects came out of the CURRENT reference image, and
  // where the image's frame sat relative to their bounding box at the
  // moment they were traced (as fractions of the frame). Resizing or moving
  // a trace then takes the backdrop with it: without this, "trace it, then
  // size it" left the original stranded at its import size and there was
  // nothing left to keep tracing over.
  const [refTrace, setRefTrace] = useState<{ ids: number[]; u0: number; v0: number; uw: number; vh: number } | null>(null)
  useEffect(() => {
    setImageMaskUrl(null); setImageStoneUrl(null)
    if (!imageFile) { setImageSourceUrl(null); return }
    const url = URL.createObjectURL(imageFile); setImageSourceUrl(url)
    setRefOn(true); setRefPos(null); setTraceArmed(false); setRefTrace(null)
    // aspect off the file itself, not off the traced raster: the backdrop has
    // to be right before any threshold has been chosen
    const probe = new Image()
    probe.onload = () => setRefAspect(probe.naturalWidth ? probe.naturalHeight / probe.naturalWidth : 1)
    probe.src = url
    return () => URL.revokeObjectURL(url)
  }, [imageFile])
  // ---- T-Shirt Brothers shape library (art-library API via dev proxy) ----
  interface TemplateItem { name: string; file: string; license: string; source: string }
  interface TemplateCat { slug: string; label: string; items: TemplateItem[] }
  const [tplCats, setTplCats] = useState<TemplateCat[]>([])
  const [tplCat, setTplCat] = useState('')
  useEffect(() => {
    fetch('./templates/index.json')
      .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
      .then((m: { categories: TemplateCat[] }) => {
        const cats = m.categories.filter((c) => c.items.length > 0)
        setTplCats(cats)
        if (cats.length) setTplCat(cats[0].slug)
      })
      .catch(() => {}) // templates are optional — the section just stays empty
  }, [])
  const loadTemplate = async (t: TemplateItem) => {
    try {
      setStatus(`Loading ${t.name}…`)
      const blob = await fetch(`./templates/${t.file}`).then((r) => {
        if (!r.ok) throw new Error(String(r.status))
        return r.blob()
      })
      const f = new File([blob], `${t.name}.svg`, { type: 'image/svg+xml' })
      setImageFile(f)
      const a = await analyzeImage(f, imgWidth, (sizes[curSize]?.holeMm ?? 3.4) + gap)
      setImgThreshold(a.threshold)
      setImgInvert(a.invert)
      setImgAlphaKey(a.alphaKey)
      setImgLinework(a.linework)
      applyStrokeStyle(a)
      setStatus(`${t.name} — ${a.note} · set Width, then Add`)
      openSection('Image')
    } catch {
      setStatus(`Could not load ${t.name}`)
    }
  }

  interface TsbShape { id: number; name: string; image_url: string; category: string }
  const [tsbOpen, setTsbOpen] = useState(false)
  const [tsbCats, setTsbCats] = useState<{ name: string; count: number }[]>([])
  const [tsbCat, setTsbCat] = useState('')
  const [tsbShapes, setTsbShapes] = useState<TsbShape[]>([])
  const tsbThumb = (url: string) =>
    PACKAGED
      ? tsbApi(`/tsb-api/products/image-proxy?url=${encodeURIComponent(url)}`)
      : url.replace('https://tshirtbrothers.atl1.cdn.digitaloceanspaces.com', '/tsb-cdn')
  useEffect(() => {
    if (!tsbOpen || tsbCats.length) return
    fetch(tsbApi('/tsb-api/design/art-categories'))
      .then((r) => r.json())
      .then((cats: { name: string; count: number }[]) => {
        setTsbCats(cats.filter((c) => c.count > 0))
        if (cats.length) setTsbCat(cats[0].name)
      })
      .catch(() => setStatus('Could not reach the T-Shirt Brothers shape library'))
  }, [tsbOpen, tsbCats.length])
  useEffect(() => {
    if (!tsbOpen || !tsbCat) return
    fetch(tsbApi(`/tsb-api/design/art-library?category=${encodeURIComponent(tsbCat)}&limit=30`))
      .then((r) => r.json())
      .then(setTsbShapes)
      .catch(() => setStatus('Could not load shapes'))
  }, [tsbOpen, tsbCat])
  const [imgWidth, setImgWidth] = useState(100)
  const [imgThreshold, setImgThreshold] = useState(128)
  const [imgInvert, setImgInvert] = useState(false)
  const [imgAlphaKey, setImgAlphaKey] = useState(false)
  const [imgLinework, setImgLinework] = useState(false)
  const [imagePreview, setImagePreview] = useState<{ x: number; y: number; size?: string; color?: string }[] | null>(null)
  useEffect(() => {
    if (!imagePreview?.length) { setImageStoneUrl(null); return }
    try { setImageStoneUrl(renderPreviewPng(imagePreview.map((p) => ({ ...p, size: p.size ?? curSize })), sizes, (p) => p.color ?? outlineColor, { maxPx: 200, frame: { widthMm: imgWidth, heightMm: imageHeightMm } }).dataUrl) }
    catch { setImageStoneUrl(null) }
  }, [imagePreview, sizes, curSize, outlineColor, imgWidth, imageHeightMm])
  const [imgMode, setImgMode] = useState<StoneMode>('both')
  // Detail smoothing: welds art detail finer than the stone rhythm into its
  // parent shape (fur hatching -> solid mane). Radius is pitch-relative.
  const [imgDetail, setImgDetail] = useState<'fine' | 'smooth' | 'bold'>('fine')
  // detected lettering in the image: offer to replace with typed stone text
  const [imgOcr, setImgOcr] = useState<DetectedText | null>(null)
  const [imgOcrText, setImgOcrText] = useState('')
  const [imgTextMasked, setImgTextMasked] = useState(false)
  useEffect(() => { setImgOcr(null); setImgOcrText(''); setImgTextMasked(false) }, [imageFile])
  // multi-color trace: k-means colour layers of the working image
  const [mcColors, setMcColors] = useState(3)
  const [mcLayers, setMcLayers] = useState<ColorLayer[] | null>(null)
  useEffect(() => { setMcLayers(null) }, [imageFile])

  // material
  const [presets, setPresets] = useState<MaterialPreset[]>(loadPresets)
  const [presetIdx, setPresetIdx] = useState(0)
  // Vector cut lines are usually a different material from the holes (vinyl
  // or HTV, not flock), so they get their own preset. -1 = same as holes.
  const [linePresetName, setLinePresetName] = useState<string | null>(() => safeStorage.getItem('stonecut.linepreset'))
  useEffect(() => {
    if (linePresetName) safeStorage.setItem('stonecut.linepreset', linePresetName)
    else safeStorage.removeItem('stonecut.linepreset')
  }, [linePresetName])
  const [format, setFormat] = useState<'gpgl' | 'hpgl'>('gpgl')

  // beads are part of the snapshot: they outlived undo before, and a bead
  // record for a dead element re-threaded a ghost path when its id came back
  type Snapshot = { stones: Stone[]; elements: Elements; vectors: VecItem[]; layers: Layer[]; beads: Record<number, BeadRecipe> }
  const undoStack = useRef<Snapshot[]>([])
  const redoStack = useRef<Snapshot[]>([])
  const pushUndo = useCallback((prev: Stone[]) => {
    undoStack.current.push({ stones: prev, elements: elementsRef.current, vectors: vectorsRef.current, layers: layersRef.current, beads: beadsRef.current })
    if (undoStack.current.length > 50) undoStack.current.shift()
    redoStack.current = [] // a new edit forks history; the redo branch dies
  }, [])
  const applySnapshot = useCallback((s: Snapshot) => {
    stonesRef.current = s.stones
    setStones(s.stones)
    setElements(s.elements)
    setVectors(s.vectors)
    setLayers(s.layers)
    setBeads(s.beads)
    setSelection(new Set())
    setSelVecs(new Set())
  }, [])
  const undo = useCallback(() => {
    const prev = undoStack.current.pop()
    if (!prev) return
    redoStack.current.push({ stones: stonesRef.current, elements: elementsRef.current, vectors: vectorsRef.current, layers: layersRef.current, beads: beadsRef.current })
    applySnapshot(prev)
  }, [applySnapshot])
  const redo = useCallback(() => {
    const next = redoStack.current.pop()
    if (!next) return
    undoStack.current.push({ stones: stonesRef.current, elements: elementsRef.current, vectors: vectorsRef.current, layers: layersRef.current, beads: beadsRef.current })
    applySnapshot(next)
  }, [applySnapshot])
  const mutateVectors = useCallback(
    (fn: (prev: VecItem[]) => VecItem[]) => {
      pushUndo(stonesRef.current)
      setVectors((prev) => fn(prev))
    },
    [pushUndo],
  )
  const mutate = useCallback(
    (fn: (prev: Stone[]) => Stone[]) => {
      setStones((prev) => {
        pushUndo(prev)
        return fn(prev)
      })
    },
    [pushUndo],
  )

  const holeOf = useCallback((s: Stone) => sizes[s.size]?.holeMm ?? 3, [sizes])

  // draw order: position in the layers array (later = on top)
  // Layers holding part of the current selection (fills the target dot).
  // distinct stone sizes among the selected holes
  const selSizes = useMemo(() => {
    const s = new Set<string>()
    for (const i of selection) { const st = stones[i]; if (st) s.add(st.size) }
    return [...s].sort()
  }, [selection, stones])
  const selLayerIds = useMemo(() => {
    const s = new Set<number>()
    for (const i of selection) { const st = stones[i]; if (st) s.add(layerOf(st)) }
    for (const v of vectors) if (selVecs.has(v.id)) s.add(layerOf(v))
    return s
  }, [selection, selVecs, stones, vectors])
  const layerRank = useMemo(() => {
    const m = new Map<number, number>()
    layers.forEach((l, i) => m.set(l.id, i))
    return m
  }, [layers])
  const bbox = useMemo(() => {
    if (!stones.length && !vectors.length) return { minX: 0, minY: 0, maxX: 100, maxY: 60 }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const s of stones) {
      const r = holeOf(s) / 2
      minX = Math.min(minX, s.x - r); minY = Math.min(minY, s.y - r)
      maxX = Math.max(maxX, s.x + r); maxY = Math.max(maxY, s.y + r)
    }
    for (const v of vectors) {
      const b = vecBox(v)
      minX = Math.min(minX, b.minX); minY = Math.min(minY, b.minY)
      maxX = Math.max(maxX, b.maxX); maxY = Math.max(maxY, b.maxY)
    }
    return { minX, minY, maxX, maxY }
  }, [stones, vectors, holeOf])

  const job = useMemo(() => {
    if (placement === 'artboard') {
      // Coordinates pass through untouched: the sheet's own corner is the
      // machine origin, so on-screen placement is the cut placement.
      // NOT rounded: heightMm is the datum the exporters flip Y against, so
      // ceiling a 304.8mm sheet to 305 would shift the whole design 0.2mm.
      return { stones, sizes, widthMm: boardWmm, heightMm: boardHmm, paths: vectors.flatMap(vecPaths), pathOwner: vectors.flatMap((v) => vecPaths(v).map(() => v.id)) }
    }
    const w = bbox.maxX - bbox.minX + margin * 2
    const h = bbox.maxY - bbox.minY + margin * 2
    return {
      stones: stones.map((s) => ({ ...s, x: s.x - bbox.minX + margin, y: s.y - bbox.minY + margin })),
      sizes,
      widthMm: Math.ceil(w),
      heightMm: Math.ceil(h),
      paths: vectors.flatMap(vecPaths).map((p) => p.map((q) => ({ x: q.x - bbox.minX + margin, y: q.y - bbox.minY + margin }))),
      // id of the vector each path came from, so a selection can cut its own lines
      pathOwner: vectors.flatMap((v) => vecPaths(v).map(() => v.id)),
    }
  }, [stones, vectors, bbox, sizes, margin, placement, boardWmm, boardHmm])

  // In artboard mode anything past the sheet edge cuts at negative or
  // over-range coordinates, which the CE6000 silently clips.
  const offBoard =
    placement === 'artboard' &&
    (stones.length > 0 || vectors.length > 0) &&
    (bbox.minX < 0 || bbox.minY < 0 || bbox.maxX > boardWmm || bbox.maxY > boardHmm)

  // Where the design sits relative to the machine's ORIGIN corner, in inches:
  // `across` along the carriage, `feed` up the media. This is what the
  // operator can measure on the cutter, so it is what the inputs speak.
  const fromOrigin = useMemo(() => {
    if (!stones.length && !vectors.length) return null
    const acrossMm = originCorner === 'br' ? boardWmm - bbox.maxX : bbox.minX
    const feedMm = boardHmm - bbox.maxY
    return { across: acrossMm / 25.4, feed: feedMm / 25.4 }
  }, [stones.length, vectors.length, bbox, originCorner, boardWmm, boardHmm])
  const placeFromOrigin = useCallback((acrossIn: number, feedIn: number) => {
    if (!fromOrigin) return
    const dAcross = (acrossIn - fromOrigin.across) * 25.4
    const dx = originCorner === 'br' ? -dAcross : dAcross
    const dy = -(feedIn - fromOrigin.feed) * 25.4
    if (!dx && !dy) return
    mutate((prev) => prev.map((s) => ({ ...s, x: s.x + dx, y: s.y + dy })))
  }, [fromOrigin, originCorner, mutate])

  // live text preview: sample the selected font before committing stones
  const textPreview = useMemo(() => {
    if (!font || !text.trim()) return null
    try {
      const base = textToContours(font, text, textHeight, letterSpacing)
      if (!textBend) return base
      const contours = arcContours(base.contours, textBend)
      let maxX = 0
      for (const c of contours) for (const q of c) maxX = Math.max(maxX, q.x)
      return { contours, widthMm: maxX }
    } catch (e) {
      // Can't setStatus from a memo; the console is the only channel here.
      console.error('[stonecut] font contours failed', e)
      return null
    }
  }, [font, text, textHeight, letterSpacing, textBend])
  // The preview's Y offset is PINNED when a preview session starts, not
  // derived live from the bbox. Deriving it live meant every manually added
  // hole grew the bbox and shoved the whole previewed design away from the
  // cursor — placing a hole on top of the artwork was impossible.
  const [previewBaseY, setPreviewBaseY] = useState<number | null>(null)
  const layoutRef = useRef({ len: 0, maxY: 0, boardH: 0 })
  useEffect(() => {
    layoutRef.current = { len: stones.length, maxY: bbox.maxY, boardH: boardHmm }
    stonesRef.current = stones
  })
  // An empty board releases the pin. Clear all / delete / undo used to leave
  // the old pin behind, so the next preview sat wherever the LAST design
  // ended — often below the bottom edge of the media.
  useEffect(() => { if (!stones.length) { setPreviewBaseY(null); setPreviewOffX(10); setElements({}) } }, [stones.length])
  // designHmm: height of the thing being previewed. A new preview stacks
  // below the existing stones, but never past the bottom of the media —
  // if it won't fit underneath it is pulled up onto the sheet (it may
  // overlap, and can be dragged), rather than parked off the cut area.
  const pinPreviewBase = useCallback((designHmm = 0) => {
    setPreviewBaseY((prev) => {
      if (prev != null) return prev
      const { len, maxY, boardH } = layoutRef.current
      const below = len ? maxY + 10 : 10
      const lowest = boardH - designHmm - 10
      return Math.max(10, Math.min(below, lowest))
    })
  }, [])
  const previewOffsetY = previewBaseY ?? (stones.length ? bbox.maxY + 10 : 10)
  // horizontal twin of previewBaseY — the preview is draggable before Add
  const [previewOffX, setPreviewOffX] = useState(10)
  // Where the reference image sits on the board, in mm. Centred until the
  // operator moves it; width is the same number the trace uses, so what is
  // traced comes out the size of what was traced over.
  const refBox = useMemo(() => {
    const w = imgWidth
    const h = imgWidth * refAspect
    return { w, h, x: refPos?.x ?? Math.max(0, (boardWmm - w) / 2), y: refPos?.y ?? Math.max(0, (boardHmm - h) / 2) }
  }, [imgWidth, refAspect, refPos, boardWmm, boardHmm])
  // The backdrop and the cut lines traced from it are the same artwork at
  // two different stages, so they move and scale as one. This half runs
  // after a trace is dragged or resized on the board: re-derive the image
  // frame from where the trace now sits and park the backdrop back on it.
  const syncRefToTrace = useCallback((vecs: VecItem[]) => {
    if (!refTrace || !refTrace.ids.length || !(refTrace.uw > 0) || !(refTrace.vh > 0)) return
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const v of vecs) {
      if (!refTrace.ids.includes(v.id)) continue
      const b = vecBox(v)
      minX = Math.min(minX, b.minX); minY = Math.min(minY, b.minY)
      maxX = Math.max(maxX, b.maxX); maxY = Math.max(maxY, b.maxY)
    }
    // every traced object is gone (deleted, or united into something new) —
    // the backdrop is on its own again
    if (!isFinite(minX)) { setRefTrace(null); return }
    const w = Math.round(Math.max(20, Math.min(600, (maxX - minX) / refTrace.uw)))
    // height follows the width, exactly as refBox derives it, so a
    // one-axis stretch of the cut moves the backdrop without distorting it
    const x = minX - refTrace.u0 * w
    const y = minY - refTrace.v0 * w * refAspect
    setImgWidth(w)
    setRefPos((prev) => (prev && Math.abs(prev.x - x) < 0.05 && Math.abs(prev.y - y) < 0.05 ? prev : { x, y }))
  }, [refTrace, refAspect])
  // The other half: Width / From left / From top drive the backdrop, so a
  // linked trace has to come along or the next board gesture would snap the
  // backdrop straight back off the number just typed.
  const moveRefTrace = useCallback((k: number, dx: number, dy: number, ox: number, oy: number) => {
    if (!refTrace || !refTrace.ids.length) return
    if (k === 1 && !dx && !dy) return
    const ids = new Set(refTrace.ids)
    mutateVectors((prev) => prev.map((v) => (ids.has(v.id)
      ? { ...v, s: v.s * k, x: ox + (v.x - ox) * k + dx, y: oy + (v.y - oy) * k + dy }
      : v)))
  }, [refTrace, mutateVectors])
  // Remember a fresh trace as the backdrop's partner. The bounds come in as
  // IMAGE-FRAME mm (0,0 = the image's top-left corner), which is what the
  // tracer works in; they are stored as fractions of the frame so the link
  // survives any later scale.
  const linkRefTrace = useCallback((ids: number[], minX: number, minY: number, maxX: number, maxY: number) => {
    if (!refOn || !ids.length || !isFinite(minX) || !(refBox.w > 0) || !(refBox.h > 0)) { setRefTrace(null); return }
    const uw = (maxX - minX) / refBox.w, vh = (maxY - minY) / refBox.h
    if (!(uw > 0) || !(vh > 0)) { setRefTrace(null); return }
    setRefTrace({ ids, u0: minX / refBox.w, v0: minY / refBox.h, uw, vh })
  }, [refOn, refBox])
  const setRefWidth = useCallback((w: number) => {
    if (!(w > 0) || !(refBox.w > 0)) return
    moveRefTrace(w / refBox.w, 0, 0, refBox.x, refBox.y)
    setImgWidth(w)
  }, [moveRefTrace, refBox])
  const setRefOrigin = useCallback((x: number, y: number) => {
    moveRefTrace(1, x - refBox.x, y - refBox.y, 0, 0)
    setRefPos({ x, y })
  }, [moveRefTrace, refBox])
  // A fresh import parks the stone preview ON the reference image: a trace
  // that lands in the corner while the artwork sits mid-board reads as the
  // wrong thing having been traced. Dragging the preview still wins after.
  useEffect(() => {
    if (!imageFile) return
    setPreviewOffX(refBox.x); setPreviewBaseY(refBox.y)
    // refAspect too, not just the file: the aspect arrives asynchronously
    // when the probe image loads, so parking on imageFile alone used the
    // PREVIOUS artwork's shape — a tall clef traced after a square logo
    // landed well below the reference it was traced from.
    // refBox.x/y too: parking only at import meant moving the reference
    // afterwards ("From left/top", Center on the board) left the preview —
    // and the committed stones — at the image's OLD position.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imageFile, refAspect, refBox.x, refBox.y])
  const previewDragRef = useRef<{ x: number; y: number } | null>(null)
  // Previews aren't selectable objects, so Delete had nothing to grab —
  // this is what "delete" means when only previews are on the board.
  const discardPreviews = useCallback(() => {
    setText('')
    setImageFile(null)
    setImagePreview(null)
    setMcLayers(null)
    setPreviewStones(null)
    setPreviewLive(false)
    setPreviewBaseY(null)
    setPreviewOffX(10)
    setStatus('Previews discarded')
  }, [])


  // Line art wants ONE row of stones down each stroke, not a wall row on both
  // edges. When the analyzed artwork's typical stroke is too narrow to hold
  // two readable rows at the current stone pitch, switch Outline design to
  // centerline; solid artwork returns to single outline (double/ghost choices
  // are left alone).
  const applyStrokeStyle = useCallback(
    (a: { strokePx: number; strokeDeciles?: number[]; strokeMax?: number; sampleW: number }) => {
      if (!a.strokePx || !a.sampleW) return
      const toMm = (px: number) => px * (imgWidth / a.sampleW)
      const pitch = (sizes[curSize]?.holeMm ?? 3.4) + gap
      // Style auto-matches the artwork. "Wide share" is the fraction of the
      // design thick enough to hold fill rows: a music note's solid head
      // reads wide even though its thin stem drags the p90 down, so it fills;
      // a basketball's uniform strokes read narrow everywhere, so it gets a
      // centerline outline with no fill.
      // The analyzer decides blob presence geometrically (compactness +
      // width ratio + area — see hasBlob); percentile-only rules seesawed
      // between the basketball and the beamed notes for days.
      const deciles = a.strokeDeciles ?? []
      const p50 = toMm(deciles[4] ?? a.strokePx)
      const thinDominant = p50 < pitch * 1.6
      const blobby = (a as { blobby?: boolean }).blobby ?? false
      if (thinDominant && !blobby) {
        // uniform line drawing: one row of stones per line, nothing to fill
        setOutlineDesign('centerline')
        setImgMode('outline')
      } else {
        // solid or mixed art: walls + fill; thin limbs still get single rows
        // from the per-part machinery in outlineOrSpine
        setOutlineDesign((prev) => (prev === 'centerline' ? 'single' : prev))
        setImgMode('both')
      }
    },
    [imgWidth, sizes, curSize, gap],
  )

  // live stone preview: settings changes (size, gap, style) re-stone the
  // preview automatically, debounced so typing stays smooth. Committing hides
  // the preview until something changes again — no duplicate on canvas.
  const [shapeKind, setShapeKind] = useState<ShapeKind>('circle')
  const [shapeW, setShapeW] = useState(50)
  const [shapeH, setShapeH] = useState(50)
  const [shapeMode, setShapeMode] = useState<StoneMode>('outline')
  // Text, image and shape each carry their own outline/fill mode. The Stones
  // panel shows the one they agree on, and setting it sets all three.
  const stoneMode: StoneMode | null = textMode === imgMode && imgMode === shapeMode ? textMode : null
  const [previewStones, setPreviewStones] = useState<{ x: number; y: number; size?: string; color?: string }[] | null>(null)
  const [previewLive, setPreviewLive] = useState(true)
  // A preview looks exactly like a finished design but isn't in `stones` yet,
  // so the layer counts read 0 and Cut stays dead with a full canvas on screen.
  // These counts drive the "not added yet" notice and the pulsing Add button.
  const pendingText = previewLive ? previewStones?.length ?? 0 : 0
  const pendingImage = imagePreview?.length ?? 0
  const pending = pendingText + pendingImage
  // A change to the TEXT itself (words, font, height, spacing) is a new
  // design: show the preview again. Stone/fill setting changes are handled
  // further down — they re-stone the design already on the board instead.
  // EXCEPT while a committed text element is selected: then the Text panel
  // is EDITING that element (see the editable-text effects below), and the
  // preview must stay out of the way.
  const editingTextElRef = useRef<number | null>(null)
  useEffect(() => {
    if (editingTextElRef.current != null) return
    setPreviewLive(true)
  }, [textPreview, fontOpen, pinPreviewBase])
  // lastTextRef is declared up with the design state (it persists with it).
  // Rehydrate it once the restored font arrives: the regen-in-place guard
  // compares the live font object, so we re-point it at the loaded font
  // when the names match and the element is still on the board.
  useEffect(() => {
    const saved = savedDesign.current?.lastText
    if (!saved || lastTextRef.current || !font || fontName !== saved.fontName) return
    if (!stonesRef.current.some((st) => st.el === saved.el)) return
    lastTextRef.current = { el: saved.el, font, fontName, text: saved.text, height: saved.height, spacing: saved.spacing, bend: saved.bend }
  }, [font, fontName])
  useEffect(() => {
    // No holes until the user says "rhinestones" — cut-lines-only (and
    // not-yet-chosen) previews show the letter outlines only, which also
    // makes font browsing instant: no stone layout is computed.
    if (!textPreview || !wantStones) {
      setPreviewStones(null)
      return
    }
    const t = window.setTimeout(() => {
      try {
        const hole = sizes[curSize]?.holeMm ?? 3
        const hardGap = hardGapOf(gap)
        const rhythm = hole + gap
        const idx = new SpacingIndex(hole + hardGap)
        const pts: { x: number; y: number; size?: string; color?: string }[] = []
        let noFill = false
        // ghost and double both put a row OUTSIDE the letter — pad the grid
        // so the outer row isn't clipped at the raster edge
        const previewPx = textPreview.widthMm <= 150 ? 6 : textPreview.widthMm <= 300 ? 4 : 3
        const grid = rasterizeContours(textPreview.contours, previewPx, outlineDesign === 'ghost' || outlineDesign === 'double' ? rhythm + hole : 0.5)
        setCanEcho(true)
        setEchoUpsize(null)
        let outline: { x: number; y: number }[] = []
        if (textMode !== 'fill') {
          if (outlineDesign === 'ghost') {
            outline = offsetRows(grid, hole, hardGap, idx, rhythm, rhythm * 0.55, true, uniformRhythm)
          } else {
            outline = outlineOrSpine(textPreview.contours, grid, hole, hardGap, idx, outlineStyle, true, rhythm, uniformRhythm)
            // the echo row floats OUTSIDE the edge row — outside always has
            // room, unlike the old inside echo that needed wide strokes
            if (outlineDesign === 'double')
              outline = outline.concat(offsetRows(grid, hole, hardGap, idx, rhythm, rhythm, true, uniformRhythm))
          }
        }
        pts.push(...outline.map((p) => ({ ...p, layer: 'outline' as const })))
        // While the font picker is open you're comparing letterforms, and the
        // fill is by far the most expensive stage — computing it on every
        // arrow-key step blocked the main thread for over a second and made
        // the app feel frozen. Show the outline while browsing; the full
        // design lands the moment the picker closes.
        if (textMode !== 'outline' && !fontOpen) {
          const fHole = sizes[fillSize]?.holeMm ?? 2.5
          const fGap = hardGapOf(fillGap)
          // EVEN SPACING FIRST: the fill continues the outline's rhythm, so a
          // letter reads as one uniform field of stones rather than an outline
          // with a differently-paced infill. The customer picks the fill STONE
          // SIZE; the beat is shared.
          // The lattice steps on the FILL stone's own pitch, not the outline's.
          // Inheriting the outline rhythm spaces small fill stones as if they
          // were the big outline ones, which reads as padding on both axes.
          const fRhythm = fHole + fGap
          // A fill stone only has to sit inside the shape; its clearance from
          // the outline is already enforced per-pair by fIdx below. Insetting a
          // whole rhythm as well padded the fill twice and left a dead band
          // between the outline and the first lattice line.
          const fInset = fHole / 2 + 0.1
          const fIdx = new SpacingIndex(Math.max(fHole + fGap, (hole + fHole) / 2 + fGap), fGap, fHole / 2)
            const f = fillByGlyph(textPreview.contours, fHole, fGap, fInset, fIdx, outline, fRhythm, fillStyle, hole)
          pts.push(...f.map((p) => ({ ...p, size: fillSize, color: fillColor, layer: 'fill' as const })))
          if (!f.length && textMode === 'both') noFill = true
        }
        // Recompute the advisory EVERY run, including clearing it. Setting it
        // only when a condition holds leaves the previous design's warning on
        // screen — GLEE was reporting abcdefg's centre lines.
        //
        // Say when a letter is too light to outline: below about
        // hole + spacing + hole across a stroke, two wall rows cannot both fit
        // and it is drawn as a single centre line instead. Geometry allows
        // nothing else, but switching silently reads as a bug — lowercase at
        // 50mm with SS10 comes out half centre lines.
        const spines = debugStones.filter((s) => s.cat === 'partspine').length
        const spinePct = debugStones.length ? spines / debugStones.length : 0
        // Say exactly how much bigger it has to be. Two wall rows need the
        // stroke to reach hole + 0.2 + (hole + spacing); the narrowest stroke
        // we had to draw as a centre line says how far short we are, and the
        // height scales linearly with it.
        let advice = 'Raise Height or pick a smaller stone.'
        if (spinedWidths.length) {
          const narrowest = Math.min(...spinedWidths)
          // wall stones sit ON the contour, so two rows need the stroke to
          // clear the pitch (with the same slack fill.ts uses)
          const needW = (hole + hardGap) * 1.1
          const needH = Math.ceil((textHeight * needW) / narrowest)
          // largest catalogue stone whose two rows would fit the narrowest stroke
          const fits = Object.entries(sizes)
            .filter(([, s]) => narrowest >= (s.holeMm + hardGapOf(gap)) * 1.1)
            .sort((a, b) => b[1].holeMm - a[1].holeMm)[0]
          advice =
            `Outlining needs about ${needH} mm at this stone` +
            (fits ? `, or ${fits[0]} at this height.` : '.')
        }
        // Stroke ends whose cap stone can't legally sit on the line stay
        // open — say exactly what closes them. A centered cap needs the end
        // edge to reach two pitches; height scales linearly, and a smaller
        // stone shrinks the pitch instead.
        let capMsg = ''
        if (capGaps.length && textMode !== 'fill') {
          const worst = Math.min(...capGaps)
          const needC = 2 * (hole + hardGap) * 1.005
          const needH = Math.ceil((textHeight * needC) / worst)
          const fits = Object.entries(sizes)
            .filter(([, s]) => worst >= 2 * (s.holeMm + hardGapOf(gap)) * 1.005)
            .sort((a, b) => b[1].holeMm - a[1].holeMm)[0]
          capMsg =
            `${capGaps.length} stroke end${capGaps.length === 1 ? '' : 's'} ha${capGaps.length === 1 ? 's' : 've'} no room ` +
            `for an end stone — needs about ${needH} mm Height` +
            (fits ? `, or ${fits[0]} at this height.` : '.')
        }
        // The physics wall: letters whose strokes sit closer together than
        // the spacing floor can't be beaded at ANY placement quality — a
        // tiny script's lowercase at SS10 simply doesn't fit. Say it.
        const bareMsg =
          bareFrac > 0.2 && textMode !== 'fill'
            ? `${Math.round(bareFrac * 100)}% of these letters can't hold stones at this size — ` +
              `details sit closer together than the stones are allowed to be. ` +
              `Raise Height (try ${Math.ceil(textHeight * 1.8)} mm) or pick a smaller stone.`
            : ''
        setStatus(
          noFill
            ? 'Strokes too light to fill at this size — raise Height, pick a bolder font, or lower Fill "From edge" / fill stone size'
            : bareMsg ||
              (spinePct > 0.25 && textMode !== 'fill'
                ? `${Math.round(spinePct * 100)}% of this design is too light to outline at this size — ` +
                  `those strokes are drawn as a single centre line. ${advice}`
                : capMsg),
        )
        pinPreviewBase(textHeight)
        setPreviewStones(pts)
        ;(window as unknown as { __scDebug?: unknown }).__scDebug = [...debugStones]
        ;(window as unknown as { __scSpans?: unknown }).__scSpans = debugSpans.map((s) => ({ ...s, chords: [...s.chords] }))
        ;(window as unknown as { __scContours?: unknown }).__scContours = textPreview.contours
        ;(window as unknown as { __scPts?: unknown }).__scPts = pts
      } catch (e) {
        // A throw here used to vanish silently: the outline path still drew
        // from textPreview, so the design looked intact while every stone
        // disappeared and the layer counts read 0. Say what broke.
        console.error('[stonecut] text stone preview failed', e)
        setPreviewStones(null)
        setStatus(`Preview failed: ${e instanceof Error ? e.message : e}`)
      }
    }, 350)
    return () => window.clearTimeout(t)
  }, [textPreview, wantStones, curSize, gap, fillGap, sizes, textMode, outlineStyle, outlineDesign, uniformRhythm, fillStyle, fillSize, fillColor, fontOpen, pinPreviewBase, textHeight])

  // live IMAGE preview: once you have ASKED for a trace, settings changes
  // re-stone the artwork automatically, nothing committed until you press
  // Add. Before that an import is just a reference image — Kevin imported a
  // logo to trace by hand and got a cloud of stones over it uninvited.
  useEffect(() => {
    if (!imageFile || mcLayers || !traceArmed) return // multi-color preview owns the canvas
    // while the committed design is still regenerable in place, settings
    // changes morph IT (effect below) — a second preview stacked underneath
    // only confused things
    if (
      lastImageRef.current &&
      lastImageRef.current.file === imageFile &&
      stonesRef.current === lastImageRef.current.after
    )
      return
    const t = window.setTimeout(async () => {
      try {
        // PREVIEW resolution adapts to design size: small designs keep the
        // full 6 px/mm (they're fast anyway, and small features like note
        // heads fall apart on a coarse grid); only large designs trade
        // resolution for fluid slider drags. Commits always re-run at 6.
        const previewPx = imgWidth <= 150 ? 6 : imgWidth <= 300 ? 4 : 3
        // despeckle floor: features too small to hold a stone run are noise
        const pitch = (sizes[curSize]?.holeMm ?? 3) + hardGapOf(gap)
        const minFeat = pitch ** 2 * 0.6
        const closeMm = imgDetail === 'fine' ? 0 : pitch * (imgDetail === 'smooth' ? 0.2 : 0.45)
        const raster = await imageToRaster(imageFile, imgWidth, imgThreshold, imgInvert, imgAlphaKey, imgLinework, previewPx, minFeat, closeMm, imgTextMasked && imgOcr ? imgOcr.rects : undefined)
        setImageHeightMm(raster.heightMm)
        const thumb = document.createElement('canvas'); const scale = 200 / Math.max(raster.grid.w, raster.grid.h); thumb.width = Math.max(1, Math.round(raster.grid.w * scale)); thumb.height = Math.max(1, Math.round(raster.grid.h * scale))
        const ctx = thumb.getContext('2d')!
        const pixels = ctx.createImageData(thumb.width, thumb.height)
        for (let y = 0; y < thumb.height; y++) for (let x = 0; x < thumb.width; x++) {
          const filled = raster.grid.bin[Math.floor(y * raster.grid.h / thumb.height) * raster.grid.w + Math.floor(x * raster.grid.w / thumb.width)]
          const i = (y * thumb.width + x) * 4; pixels.data[i] = pixels.data[i+1] = pixels.data[i+2] = filled ? 30 : 255; pixels.data[i+3] = 255
        }
        ctx.putImageData(pixels, 0, 0); setImageMaskUrl(thumb.toDataURL('image/png'))
        // PHOTO GUARD: a photograph thresholds into thousands of speckle
        // regions and the outline engine walks every one — the tab froze
        // for minutes. Refuse pathological masks with advice instead.
        if (raster.contours.length > 250) {
          setImagePreview(null)
          setStatus(`This traces to ${raster.contours.length} separate regions — it reads as a photo, not line art. Use Multi-color trace, or move Threshold until the subject is one solid shape.`)
          return
        }
        const hole = sizes[curSize]?.holeMm ?? 3
        const hardGap = hardGapOf(gap)
        const rhythm = hole + gap
        const idx = new SpacingIndex(hole + hardGap)
        const pts: { x: number; y: number; size?: string; color?: string }[] = []
        let outline: { x: number; y: number }[] = []
        if (imgMode !== 'fill') {
          if (outlineDesign === 'ghost') {
            outline = offsetRows(raster.grid, hole, hardGap, idx, rhythm, rhythm * 0.55, true, uniformRhythm)
          } else {
            outline = outlineOrSpine(raster.contours, raster.grid, hole, hardGap, idx, outlineStyle, false, rhythm, uniformRhythm)
            if (outlineDesign === 'double')
              outline = outline.concat(offsetRows(raster.grid, hole, hardGap, idx, rhythm, rhythm, true, uniformRhythm))
          }
        }
        pts.push(...outline.map((p) => ({ ...p, layer: 'outline' as const })))
        if (imgMode !== 'outline') {
          const fHole = sizes[fillSize]?.holeMm ?? 2.5
          const fGap = hardGapOf(fillGap)
          // The lattice steps on the FILL stone's own pitch, not the outline's.
          // Inheriting the outline rhythm spaces small fill stones as if they
          // were the big outline ones, which reads as padding on both axes.
          const fRhythm = fHole + fGap
          const fInset = fHole / 2 + 0.1
          const fIdx = new SpacingIndex(Math.max(fHole + fGap, (hole + fHole) / 2 + fGap), fGap, fHole / 2)
            const f = fillStones(raster.grid, fHole, fGap, fInset, fIdx, outline, fRhythm, fillStyle, hole)
          pts.push(...f.map((p) => ({ ...p, size: fillSize, color: fillColor, layer: 'fill' as const })))
        }
        // same physics advisory text gets: artwork lines thinner than the
        // stone floor can't be traced, and silence read as a broken trace
        if (imgMode !== 'fill' && bareFrac > 0.2)
          setStatus(
            `${Math.round(bareFrac * 100)}% of this artwork can't hold stones at this size — ` +
            `its lines sit closer together than the stones are allowed to be. ` +
            `Raise Width (try ${Math.ceil(imgWidth * 1.8)} mm) or pick a smaller stone.`,
          )
        pinPreviewBase(pts.reduce((m, p) => Math.max(m, p.y), 0))
        setImagePreview(pts)
        ;(window as unknown as { __scPts?: unknown }).__scPts = pts
        ;(window as unknown as { __scDebug?: unknown }).__scDebug = [...debugStones]
      } catch (e) {
        console.error('[stonecut] image stone preview failed', e)
        setImagePreview(null)
        setStatus(`Preview failed: ${e instanceof Error ? e.message : e}`)
      }
    }, 350)
    return () => window.clearTimeout(t)
  }, [imageFile, traceNonce, mcLayers, imgWidth, imgThreshold, imgInvert, imgAlphaKey, imgLinework, imgDetail, imgTextMasked, imgOcr, imgMode, sizes, curSize, gap, fillGap,
      outlineStyle, outlineDesign, uniformRhythm, fillStyle, fillSize, fillColor, pinPreviewBase])

  // ---------- generation ----------
  const addGenerated = useCallback(
    (pts: { x: number; y: number; size?: string; color?: string; layer?: 'outline' | 'fill' }[], offsetY: number, recipe?: Omit<Recipe, 'sx' | 'sy'>) => {
      // each commit is its own ELEMENT: a free-moving layer that may overlap
      // other elements — nothing culls across elements anymore
      const el = nextEl()
      const fresh: Stone[] = pts.map((p) => ({ x: p.x + previewOffX, y: p.y + offsetY, size: p.size ?? curSize, color: p.color, layer: p.layer ?? 'outline', el, lay: activeLayerId }))
      mutate((prev) => [...prev, ...fresh])
      if (recipe) setElements((prev) => ({ ...prev, [el]: { ...recipe, contours: normaliseContours(recipe.contours), sx: 1, sy: 1 } }))
      return el
    },
    [curSize, activeLayerId, mutate, previewOffX, nextEl],
  )

  // The contours -> stones stage, shared by text and shapes. Both feed the
  // same outline/fill machinery; only where the contours come from differs.
  const contoursToStones = useCallback(
    (contours: Pt[][], mode: StoneMode, wholeWord = true, L: Layer = activeLayer) => {
    const hole = sizes[L.size]?.holeMm ?? 3
    const hardGap = hardGapOf(gap)
    const rhythm = hole + gap
    const idx = new SpacingIndex(hole + hardGap)
    const pts: { x: number; y: number; size?: string; color?: string; layer?: 'outline' | 'fill' }[] = []
    const grid = rasterizeContours(contours, 6, outlineDesign === 'ghost' || outlineDesign === 'double' ? rhythm + hole : 0.5)
    let outline: { x: number; y: number }[] = []
    if (mode !== 'fill') {
      if (outlineDesign === 'ghost') {
        outline = offsetRows(grid, hole, hardGap, idx, rhythm, rhythm * 0.55, true, uniformRhythm)
      } else {
        outline = outlineOrSpine(contours, grid, hole, hardGap, idx, outlineStyle, wholeWord, rhythm, uniformRhythm)
        if (outlineDesign === 'double')
          outline = outline.concat(offsetRows(grid, hole, hardGap, idx, rhythm, rhythm, true, uniformRhythm))
      }
    }
    pts.push(...outline.map((p) => ({ ...p, layer: 'outline' as const })))
    if (mode !== 'outline') {
      const fHole = sizes[L.fillSize]?.holeMm ?? 2.5
      const fGap = hardGapOf(fillGap)
      // The lattice steps on the FILL stone's own pitch, not the outline's.
      // Inheriting the outline rhythm spaces small fill stones as if they
      // were the big outline ones, which reads as padding on both axes.
      // The DESIGN spacing applies to the fill too: fGap is only the legal
      // floor (capped at 1.2 mm), so stepping on fHole + fGap made Open and
      // Scatter fill exactly like Standard — "no difference" on the board.
      const fRhythm = fHole + fillGap
        // A fill stone only has to sit inside the shape; its clearance from
          // the outline is already enforced per-pair by fIdx below. Insetting a
          // whole rhythm as well padded the fill twice and left a dead band
          // between the outline and the first lattice line.
          const fInset = fHole / 2 + 0.1
      const fIdx = new SpacingIndex(Math.max(fHole + fGap, (hole + fHole) / 2 + fGap), fGap, fHole / 2)
      for (const p of outline) fIdx.add(p, hole / 2)
      const f = wholeWord
        ? fillByGlyph(contours, fHole, fGap, fInset, fIdx, outline, fRhythm, fillStyle, hole)
        : fillStones(grid, fHole, fGap, fInset, fIdx, outline, fRhythm, fillStyle, hole)
      pts.push(...f.map((p) => ({ ...p, size: L.fillSize, color: L.fillColor, layer: 'fill' as const })))
    }
      return pts
    },
    [activeLayer, gap, fillGap, sizes, uniformRhythm, outlineDesign, outlineStyle, fillStyle],
  )

  const generateText = useCallback(() => {
    if (!font) { setStatus('Upload a font file first (.ttf/.otf)'); return }
    if (!textPreview) { setStatus('Type some text first'); return }
    // the preview's contours already carry the arc bend
    const { contours } = textPreview
    const pts = contoursToStones(contours, textMode)
    // commit exactly where the preview showed; release the pin so the next
    // preview session stacks below the committed stones
    const offsetY = previewBaseY ?? (stones.length ? bbox.maxY + 10 : 10)
    const el = addGenerated(pts, offsetY, {
      contours, mode: textMode, wholeWord: true,
      // the committed design remembers WHAT TEXT it is — selecting it later
      // reloads these into the Text panel and edits re-stone it in place
      textMeta: { text, fontName, fontId: selFont, weight, height: textHeight, spacing: letterSpacing, bend: textBend },
    })
    lastTextRef.current = { el, font, fontName, text, height: textHeight, spacing: letterSpacing, bend: textBend }
    setPreviewBaseY(null); setPreviewOffX(10)
    setPreviewLive(false)
    setStatus(`Added ${pts.length} stones from text`)
  }, [font, fontName, selFont, weight, text, textHeight, letterSpacing, textBend, textPreview, textMode, contoursToStones, stones.length, bbox.maxY, previewBaseY, addGenerated])

  const generateShape = useCallback(() => {
    const { contours } = shapeToContours(shapeKind, shapeW, shapeH)
    const pts = contoursToStones(contours, shapeMode)
    if (!pts.length) {
      setStatus('Shape is too small to hold stones at this size — raise the size or pick a smaller stone')
      return
    }
    // Place the shape in the middle of what the operator is looking at,
    // kept inside the media. "Below the existing design" (bbox.maxY + 10)
    // walked off the bottom edge as soon as anything sat near it — the
    // shape landed off the board where it could not even be selected.
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const p of pts) { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y) }
    const w = maxX - minX, h = maxY - minY
    const wrap = wrapRef.current
    const z = zoomRef.current
    const bar = barRef.current?.offsetHeight ?? 36
    let cx = boardWmm / 2, cy = boardHmm / 2
    if (wrap && z > 0) {
      cx = (wrap.scrollLeft + wrap.clientWidth / 2) / z
      cy = (wrap.scrollTop - bar + (wrap.clientHeight - bar) / 2) / z
    }
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
    const x0 = clamp(cx - w / 2, 10, Math.max(10, boardWmm - w - 10))
    const y0 = clamp(cy - h / 2, 10, Math.max(10, boardHmm - h - 10))
    const placed = pts.map((p) => ({ ...p, x: p.x - minX + x0 - previewOffX, y: p.y - minY }))
    const first = stones.length
    addGenerated(placed, y0, { contours, mode: shapeMode, wholeWord: true, shapeMeta: { kind: shapeKind, w: shapeW, h: shapeH } })
    // hand it over selected so it can be dragged straight away
    setSelection(new Set(placed.map((_, i) => first + i)))
    setSelVecs(new Set())
    setStatus(`Added ${pts.length} stones from ${shapeKind} — selected, drag to place`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shapeKind, shapeW, shapeH, shapeMode, contoursToStones, stones.length, addGenerated, boardWmm, boardHmm, previewOffX])

  // Stones for every colour layer, sharing ONE spacing index pair so stones
  // from touching colour regions keep legal clearance across the boundary.
  // Outline + fill sizes come from the panels; only the colour varies.
  const multiColorPts = useCallback(
    (layers: ColorLayer[]) => {
      const hole = sizes[curSize]?.holeMm ?? 3
      const hardGap = hardGapOf(gap)
      const rhythm = hole + gap
      const idx = new SpacingIndex(hole + hardGap)
      const fHole = sizes[fillSize]?.holeMm ?? 2.5
      const fGap = hardGapOf(fillGap)
      const fIdx = new SpacingIndex(Math.max(fHole + fGap, (hole + fHole) / 2 + fGap), fGap, fHole / 2)
      const pts: { x: number; y: number; size?: string; color?: string; layer?: 'outline' | 'fill' }[] = []
      const allOutline: { x: number; y: number }[] = []
      for (const L of layers) {
        let outline: { x: number; y: number }[] = []
        if (imgMode !== 'fill') {
          if (outlineDesign === 'ghost') {
            outline = offsetRows(L.grid, hole, hardGap, idx, rhythm, rhythm * 0.55, true, uniformRhythm)
          } else {
            outline = outlineOrSpine(L.contours, L.grid, hole, hardGap, idx, outlineStyle, false, rhythm, uniformRhythm)
            if (outlineDesign === 'double')
              outline = outline.concat(offsetRows(L.grid, hole, hardGap, idx, rhythm, rhythm, true, uniformRhythm))
          }
        }
        allOutline.push(...outline)
        pts.push(...outline.map((p) => ({ ...p, size: curSize, color: L.color, layer: 'outline' as const })))
        if (imgMode !== 'outline') {
          // CURVED REGIONS fill concentric: a square lattice clipped by a
          // swoosh/hook reads as ragged partial rows, while rings follow the
          // curve the artwork draws (concentric is a sanctioned opt-in style;
          // auto-picking it here applies ONLY to image regions whose boundary
          // mostly curves — text and blocky art keep the lattice default).
          const style = fillStyle === 'brick' && curvyShare(smoothCutContours(L.contours, 2)) > 0.4 ? 'concentric' : fillStyle
          const f = fillStones(L.grid, fHole, fGap, fHole / 2 + 0.1, fIdx, allOutline, fHole + fGap, style, hole)
          pts.push(...f.map((p) => ({ ...p, size: fillSize, color: L.color, layer: 'fill' as const })))
        }
      }
      return pts
    },
    [sizes, curSize, gap, fillGap, fillSize, imgMode, outlineDesign, outlineStyle, uniformRhythm, fillStyle],
  )
  // One LAYER PER TRACED COLOR, shared by the stone and cut-line commits.
  // A colour that already has a layer (named by its hex) reuses it, so
  // tracing the same art to stones AND cut lines doesn't double the panel.
  // layersRef is deliberately NOT updated here: the undo snapshot taken by
  // the next mutate still holds the pre-trace layer list, so one undo
  // removes the trace and its layers together.
  const ensureColorLayers = useCallback((colors: string[]): Map<string, number> => {
    const ids = new Map<string, number>()
    const fresh: Layer[] = []
    let next = nextLayerId(layersRef.current)
    for (const c of colors) {
      const existing = layersRef.current.find((l) => l.name === c)
      if (existing) { ids.set(c, existing.id); continue }
      const l = makeLayer(next++, c, { size: curSize, fillSize, color: c, fillColor: c })
      fresh.push(l)
      ids.set(c, l.id)
    }
    if (fresh.length) setLayers((prev) => [...prev, ...fresh])
    return ids
  }, [curSize, fillSize])
  // Commit colour-separated stones: one ELEMENT so the whole design still
  // moves as a unit, but every colour gets its OWN LAYER (named by its hex)
  // so colours can be hidden, locked, recoloured and re-sized independently.
  // No recipe: multi-color designs rescale via Scale %, not the handles.
  const commitColorPts = useCallback((pts: { x: number; y: number; size?: string; color?: string; layer?: 'outline' | 'fill' }[]): boolean => {
    if (!pts.length) { setStatus('No stones — regions may be too small at this stone size'); return false }
    const offsetY = previewBaseY ?? (stones.length ? bbox.maxY + 10 : 10)
    const el = nextEl()
    const colors: string[] = []
    for (const p of pts) if (p.color && !colors.includes(p.color)) colors.push(p.color)
    const layFor = ensureColorLayers(colors)
    const fresh: Stone[] = pts.map((p) => ({
      x: p.x + previewOffX,
      y: p.y + offsetY,
      size: p.size ?? curSize,
      color: p.color,
      layer: p.layer ?? 'outline',
      el,
      lay: layFor.get(p.color ?? '') ?? activeLayerId,
    }))
    mutate((prev) => [...prev, ...fresh])
    const byColor = new Map<string, number>()
    for (const p of pts) byColor.set(p.color ?? '', (byColor.get(p.color ?? '') ?? 0) + 1)
    setPreviewBaseY(null); setPreviewOffX(10)
    setImagePreview(null)
    // release the image slot, or the single-colour preview of the same
    // artwork pops back up underneath the committed multi-colour design
    setImageFile(null)
    setStatus(
      `Added ${pts.length} stones in ${byColor.size} colors, one layer each — ` +
      [...byColor.entries()].map(([c, n]) => `${n} ${c}`).join(', ') +
      ' · counts are in Production',
    )
    return true
  }, [previewBaseY, stones.length, bbox.maxY, nextEl, previewOffX, curSize, fillSize, activeLayerId, mutate, ensureColorLayers])

  const generateImage = useCallback(async () => {
    if (!imageFile) { setStatus('Choose an image first'); return }
    setStatus('Tracing image…')
    try {
      // COLOR-AWARE TRACE. A multi-colour logo flattened through one
      // threshold traces as a single silhouette: the fill swallowed the
      // letter's interior structure (red script, navy band, white band all
      // one blob). When the artwork separates into 2+ real colour regions,
      // stone each colour in its own colour, one layer per colour — the
      // single-threshold path is for one-colour art. The regenerate-in-place
      // link stays single-colour: setting tweaks morph the existing commit.
      const last0 = lastImageRef.current
      const freshTrace = !(last0 && last0.file === imageFile && stonesRef.current === last0.after)
      if (freshTrace) {
        try {
          const sepPx = imgWidth <= 150 ? 6 : imgWidth <= 300 ? 4 : 3
          const sep = await imageToColorLayers(imageFile, imgWidth, mcColors, sepPx)
          if (sep.layers.length >= 2 && sep.layers[1].share >= 0.08) {
            if (commitColorPts(multiColorPts(sep.layers))) return
          }
        } catch { /* photo-ish or zero-region art — fall through to the single-colour trace */ }
      }
      const pitch = (sizes[curSize]?.holeMm ?? 3) + hardGapOf(gap)
      const minFeat = pitch ** 2 * 0.6
      const closeMm = imgDetail === 'fine' ? 0 : pitch * (imgDetail === 'smooth' ? 0.2 : 0.45)
      const raster = await imageToRaster(imageFile, imgWidth, imgThreshold, imgInvert, imgAlphaKey, imgLinework, 6, minFeat, closeMm, imgTextMasked && imgOcr ? imgOcr.rects : undefined)
      if (raster.contours.length > 250) {
        setStatus(`This traces to ${raster.contours.length} separate regions — it reads as a photo, not line art. Use Multi-color trace, or move Threshold until the subject is one solid shape.`)
        return
      }
      const hole = sizes[curSize]?.holeMm ?? 3
      const hardGap = hardGapOf(gap)
      const rhythm = hole + gap
      const idx = new SpacingIndex(hole + hardGap)
      const pts: { x: number; y: number; size?: string; color?: string; layer?: 'outline' | 'fill' }[] = []
      let outline: { x: number; y: number }[] = []
      if (imgMode !== 'fill') {
        if (outlineDesign === 'ghost') {
          outline = offsetRows(raster.grid, hole, hardGap, idx, rhythm, rhythm * 0.55, true, uniformRhythm)
        } else {
          outline = outlineOrSpine(raster.contours, raster.grid, hole, hardGap, idx, outlineStyle, false, rhythm, uniformRhythm)
          if (outlineDesign === 'double')
            outline = outline.concat(offsetRows(raster.grid, hole, hardGap, idx, rhythm, rhythm, true, uniformRhythm))
        }
      }
      pts.push(...outline.map((p) => ({ ...p, layer: 'outline' as const })))
      if (imgMode !== 'outline') {
        const fHole = sizes[fillSize]?.holeMm ?? 2.5
        const fGap = hardGapOf(fillGap)
        // The lattice steps on the FILL stone's own pitch, not the outline's.
        // Inheriting the outline rhythm spaces small fill stones as if they
        // were the big outline ones, which reads as padding on both axes.
        // The DESIGN spacing applies to the fill too: fGap is only the legal
        // floor (capped at 1.2 mm), so stepping on fHole + fGap made Open and
        // Scatter fill an image exactly like Standard — "Spacing has no
        // effect". The text/shape path fixed this; the image path never got it.
        const fRhythm = fHole + fillGap
        const fInset = fHole / 2 + 0.1
        const fIdx = new SpacingIndex(Math.max(fHole + fGap, (hole + fHole) / 2 + fGap), fGap, fHole / 2)
        // ...and the outline stones have to be IN the index, or the lattice
        // places fill right on top of them: a fresh trace of a paw reported
        // 54 stones below the floor with nothing else on the board.
        for (const p of outline) fIdx.add(p, hole / 2)
        // curved artwork fills concentric, same rule as the per-colour path
        const style = fillStyle === 'brick' && curvyShare(smoothCutContours(raster.contours, 2)) > 0.4 ? 'concentric' : fillStyle
        const f = fillStones(raster.grid, fHole, fGap, fInset, fIdx, outline, fRhythm, style, hole)
        pts.push(...f.map((p) => ({ ...p, size: fillSize, color: fillColor, layer: 'fill' as const })))
      }
      const last = lastImageRef.current
      const replacing = !!(last && last.file === imageFile && stones === last.after)
      const base = replacing ? last.before : stones
      const offsetY = replacing
        ? last.offsetY
        : previewBaseY ?? (stones.length ? bbox.maxY + 10 : 10)
      const el = replacing && last.el != null ? last.el : nextEl()
      // a regenerated image stays on the layer it was first added to
      const imgLay = replacing && last.el != null ? layerOf(stones.find((st) => st.el === last.el) ?? { lay: activeLayerId }) : activeLayerId
      const fresh: Stone[] = pts.map((p) => ({
        x: p.x + previewOffX,
        y: p.y + offsetY,
        size: p.size ?? curSize,
        color: p.color,
        layer: p.layer ?? 'outline',
        el,
        lay: imgLay,
      }))
      // elements are free layers: no culling across elements on commit
      const kept = [...base, ...fresh]
      if (!replacing) pushUndo(stones) // regens share the original undo point
      setStones(kept)
      setElements((prev) => ({ ...prev, [el]: { contours: normaliseContours(raster.contours), mode: imgMode, wholeWord: false, sx: 1, sy: 1 } }))
      lastImageRef.current = { file: imageFile, offsetY, before: base, after: kept, el }
      setPreviewBaseY(null); setPreviewOffX(10)
      setImagePreview(null)
      setStatus(
        pts.length
          ? `${replacing ? 'Regenerated' : 'Added'} ${pts.length} stones from image`
          : 'No stones — the artwork read as background. Try the Invert box or move the Threshold slider.',
      )
    } catch (e) {
      setStatus(`Image failed: ${e instanceof Error ? e.message : e}`)
    }
  }, [imageFile, imgWidth, imgThreshold, imgInvert, imgAlphaKey, imgLinework, imgDetail, imgTextMasked, imgOcr, imgMode, sizes, curSize, activeLayerId, gap, stones, bbox.maxY, previewBaseY, pushUndo, uniformRhythm, outlineDesign, outlineStyle, fillStyle, fillSize, fillColor, previewOffX, nextEl, mcColors, multiColorPts, commitColorPts])

  // Live regeneration: while the last image commit is untouched, any
  // generation-setting change re-runs it in place (debounced like a preview).
  const generateImageRef = useRef<() => Promise<void>>(async () => {})
  useEffect(() => {
    generateImageRef.current = generateImage
  })
  useEffect(() => {
    if (selVecsRef.current.size) return // selection precedence: tuning is for the selected lines
    const last = lastImageRef.current
    if (!last || last.file !== imageFile || stonesRef.current !== last.after) return
    const t = window.setTimeout(() => {
      void generateImageRef.current()
    }, 650)
    return () => window.clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imgWidth, imgThreshold, imgInvert, imgAlphaKey, imgLinework, imgDetail, imgTextMasked, imgOcr, imgMode, fillStyle, fillSize, curSize, gap, fillGap, sizes, outlineDesign, strokePolicy, uniformRhythm, imageFile])

  // ---------- multi-color trace ----------
  const traceColors = useCallback(async () => {
    if (!imageFile) { setStatus('Choose an image first'); return }
    lastImageRef.current = null // new task — stop morphing the last stone commit
    setStatus(`Separating into ${mcColors} colors…`)
    try {
      const px = imgWidth <= 150 ? 6 : imgWidth <= 300 ? 4 : 3
      const r = await imageToColorLayers(imageFile, imgWidth, mcColors, px)
      setMcLayers(r.layers)
      setStatus(`Found ${r.layers.length} color region${r.layers.length === 1 ? '' : 's'} — tune the swatches, then add stones`)
    } catch (e) {
      setStatus(`Color trace failed: ${e instanceof Error ? e.message : e}`)
    }
  }, [imageFile, mcColors, imgWidth])
  // live preview whenever the layers or stone settings change
  useEffect(() => {
    if (!mcLayers) return
    const t = window.setTimeout(() => {
      try {
        const pts = multiColorPts(mcLayers)
        pinPreviewBase(pts.reduce((m, p) => Math.max(m, p.y), 0))
        setImagePreview(pts)
      } catch (e) {
        console.error('[stonecut] multi-color preview failed', e)
        setImagePreview(null)
        setStatus(`Preview failed: ${e instanceof Error ? e.message : e}`)
      }
    }, 350)
    return () => window.clearTimeout(t)
  }, [mcLayers, multiColorPts, pinPreviewBase])
  const commitMultiColor = useCallback(() => {
    if (!mcLayers) return
    if (commitColorPts(multiColorPts(mcLayers))) setMcLayers(null)
  }, [mcLayers, multiColorPts, commitColorPts])

  // ---------- canvas interactions ----------
  const svgRef = useRef<SVGSVGElement>(null)
  const stoneCanvasRef = useRef<HTMLCanvasElement>(null)
  const wrapRef = useRef<HTMLElement>(null)
  const [avail, setAvail] = useState({ w: 1200, h: 800 })
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const ro = new ResizeObserver(() => { measured.current = true; setAvail({ w: el.clientWidth, h: el.clientHeight }) })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const measured = useRef(false)

  // ---------- view: fit + zoom about a point ----------
  // Every zoom change goes through setView so the point the user cares about
  // (cursor, viewport centre, or the design) stays put on screen. The scroll
  // target is applied in a layout effect: the canvas only takes its new size
  // after React commits, and scrolling before that gets clamped to the old
  // (smaller) canvas.
  const barRef = useRef<HTMLDivElement>(null)
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const pendingScroll = useRef<{ left: number; top: number } | null>(null)
  const [viewTick, setViewTick] = useState(0)
  useLayoutEffect(() => {
    const el = wrapRef.current
    const p = pendingScroll.current
    if (!el || !p) return
    pendingScroll.current = null
    el.scrollLeft = p.left
    el.scrollTop = p.top
  }, [zoom, viewTick])
  // Put mm point `at` under viewport pixel `screen` (measured from the
  // top-left of the visible canvas, just below the zoom bar) at zoom z.
  const setView = useCallback((z: number, at: Pt, screen: Pt) => {
    const zc = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z))
    pendingScroll.current = { left: at.x * zc - screen.x, top: at.y * zc - screen.y }
    setZoom(zc)
    setViewTick((t) => t + 1)
  }, [])
  const viewport = useCallback(() => {
    const el = wrapRef.current
    const bar = barRef.current?.offsetHeight ?? 36
    return { el, bar, w: el?.clientWidth ?? 0, h: (el?.clientHeight ?? 0) - bar }
  }, [])
  // Zoom buttons / ⌘± / the slider anchor on the selection when there is one
  // (Doc, 2026-10-25): the selected design holds its spot while the board
  // scales around it — on-screen it stays put, off-screen it gets centred.
  // No selection: zoom keeps the middle of the viewport in the middle.
  // Pinch / ⌘-wheel still zoom about the cursor (separate native handler).
  const selAnchorRef = useRef<Pt | null>(null)
  const zoomAbout = useCallback((z: number) => {
    const { el, bar, w, h } = viewport()
    if (!el) return
    const z0 = zoomRef.current
    const a = selAnchorRef.current
    if (a) {
      // Same screen convention as setView: centre of the visible canvas is
      // {w/2, h/2}, i.e. p.y*z0 - scrollTop + bar.
      const sx = a.x * z0 - el.scrollLeft
      const sy = a.y * z0 - el.scrollTop + bar
      const vis = sx >= 0 && sx <= w && sy >= 0 && sy <= h
      setView(z, a, vis ? { x: sx, y: sy } : { x: w / 2, y: h / 2 })
      return
    }
    const centre = { x: (el.scrollLeft + w / 2) / z0, y: (el.scrollTop - bar + h / 2) / z0 }
    setView(z, centre, { x: w / 2, y: h / 2 })
  }, [setView, viewport])
  // Zoom so a mm rectangle fills the viewport, centred.
  const fitRect = useCallback((x: number, y: number, w: number, h: number, pad = 32) => {
    const v = viewport()
    if (!v.el || w <= 0 || h <= 0) return
    const z = Math.min((v.w - pad * 2) / w, (v.h - pad * 2) / h)
    setView(z, { x: x + w / 2, y: y + h / 2 }, { x: v.w / 2, y: v.h / 2 })
  }, [setView, viewport])
  const fitSheet = useCallback(() => fitRect(0, 0, boardWmm, boardHmm), [fitRect, boardWmm, boardHmm])
  const fitDesign = useCallback(() => {
    if (!stones.length && !vectors.length) { fitSheet(); return }
    fitRect(bbox.minX, bbox.minY, bbox.maxX - bbox.minX, bbox.maxY - bbox.minY, 48)
  }, [stones.length, vectors.length, bbox, fitRect, fitSheet])
  // Pinch / ⌘-wheel zooms about the cursor. Native listener: React's wheel
  // handler can't reliably preventDefault, and the page would zoom instead.
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return // plain wheel pans
      e.preventDefault()
      const svg = svgRef.current
      if (!svg) return
      const r = svg.getBoundingClientRect()
      const wr = el.getBoundingClientRect()
      const bar = barRef.current?.offsetHeight ?? 36
      const z0 = zoomRef.current
      // trackpad pinch sends many small deltas, a wheel sends few big ones —
      // an exponential step with a clamp feels the same from both
      const step = Math.max(-30, Math.min(30, e.deltaY))
      setView(
        z0 * Math.exp(-step * 0.012),
        { x: (e.clientX - r.left) / z0, y: (e.clientY - r.top) / z0 },
        { x: e.clientX - wr.left, y: e.clientY - wr.top - bar },
      )
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [setView])

  // ---------- touch navigation: two-finger pan + pinch zoom ----------
  //
  // The wheel handler above covers a trackpad pinch, which arrives as
  // ctrl+wheel. A TOUCHSCREEN pinch does not: iOS Safari sends pointer events
  // and zooms the page itself, so on an iPad the handler above never fires
  // and the canvas had no zoom at all. This is that missing gesture.
  //
  // Panning moves scrollLeft/scrollTop directly rather than leaning on native
  // scrolling, because the canvas sets touch-action:none to keep one-finger
  // strokes from scrolling the board out from under the Pencil. Having turned
  // native panning off, we owe the user a replacement.
  const touchRef = useRef(new TouchTracker())
  // Set below, once the canvas drag handlers exist. The gesture layer calls
  // it when a second finger turns a stroke into a pinch.
  const cancelDragRef = useRef<(() => void) | null>(null)
  const penSeenRef = useRef(false)
  // null = decide automatically: a finger draws until the app sees a Pencil,
  // after which fingers navigate and the Pencil draws. Explicit true/false is
  // the user overriding that from the View menu.
  const [fingerDraw, setFingerDraw] = useState<boolean | null>(() => {
    const v = safeStorage.getItem(FINGER_DRAW_KEY)
    return v === 'on' ? true : v === 'off' ? false : null
  })
  const fingerDrawRef = useRef(fingerDraw)
  useEffect(() => { fingerDrawRef.current = fingerDraw }, [fingerDraw])
  /** Should this touch contact navigate instead of draw? */
  const touchNavigates = useCallback(() => {
    if (touchRef.current.navigating) return true // two fingers always navigate
    return !(fingerDrawRef.current ?? !penSeenRef.current)
  }, [])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const tracker = touchRef.current
    // Anchors for the gesture in flight: where the fingers started, and what
    // the view looked like then. Zoom is applied about the mm point under the
    // centroid so the design stays pinned to the fingers.
    let start: { spread: number; cx: number; cy: number; zoom: number; scrollLeft: number; scrollTop: number } | null = null

    const beginIfPinching = () => {
      const pin = tracker.pinch()
      if (!pin) { start = null; return }
      start = { spread: pin.spread, cx: pin.cx, cy: pin.cy, zoom: zoomRef.current, scrollLeft: el.scrollLeft, scrollTop: el.scrollTop }
    }

    // One-finger panning, used when a finger is NOT the drawing tool. The SVG
    // sets touch-action:none to protect strokes from native scrolling, which
    // also turns off the browser's own one-finger pan — so we owe the user a
    // replacement, done by moving the scroll offsets directly.
    let solo: { x: number; y: number; scrollLeft: number; scrollTop: number } | null = null

    const onDown = (e: PointerEvent) => {
      if (e.pointerType === 'pen') { penSeenRef.current = true; return }
      if (e.pointerType !== 'touch') return
      tracker.down(e.pointerId, e.clientX, e.clientY)
      // A second finger landing mid-stroke converts the gesture to a
      // navigation. Drop whatever the first finger was drawing so a pinch
      // never leaves a half-made path behind.
      if (tracker.navigating) { cancelDragRef.current?.(); beginIfPinching(); solo = null; return }
      solo = touchNavigates() ? { x: e.clientX, y: e.clientY, scrollLeft: el.scrollLeft, scrollTop: el.scrollTop } : null
    }

    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return
      if (!tracker.move(e.pointerId, e.clientX, e.clientY)) return
      if (!tracker.navigating) {
        if (!solo) return
        // Drag the board with the finger: content follows the fingertip, so
        // the scroll offset moves the opposite way.
        el.scrollLeft = solo.scrollLeft - (e.clientX - solo.x)
        el.scrollTop = solo.scrollTop - (e.clientY - solo.y)
        return
      }
      const pin = tracker.pinch()
      if (!pin) return
      if (!start) { beginIfPinching(); return }
      e.preventDefault()
      const wr = el.getBoundingClientRect()
      const bar = barRef.current?.offsetHeight ?? 36
      const factor = pinchZoomFactor(start.spread, pin.spread)
      const z1 = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, start.zoom * factor))
      // The mm point that was under the centroid when the pinch began, from
      // the scroll offsets of that moment — reading them live would chase the
      // scroll this very gesture is about to set.
      const atMm = {
        x: (start.cx - wr.left + start.scrollLeft) / start.zoom,
        y: (start.cy - wr.top - bar + start.scrollTop) / start.zoom,
      }
      // Hold it under the centroid WHERE THE FINGERS ARE NOW, which is what
      // makes a two-finger drag pan and a spread zoom in one motion.
      setView(z1, atMm, { x: pin.cx - wr.left, y: pin.cy - wr.top - bar })
    }

    const onUp = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return
      tracker.up(e.pointerId)
      solo = null
      // Dropping to one finger re-anchors rather than ending the gesture, so
      // lifting one of two fingers does not jump the view.
      if (tracker.navigating) beginIfPinching()
      else start = null
    }

    el.addEventListener('pointerdown', onDown)
    el.addEventListener('pointermove', onMove, { passive: false })
    el.addEventListener('pointerup', onUp)
    el.addEventListener('pointercancel', onUp)
    return () => {
      el.removeEventListener('pointerdown', onDown)
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerup', onUp)
      el.removeEventListener('pointercancel', onUp)
      tracker.clear()
    }
  }, [setView, touchNavigates])
  // Opening the app fits the saved design, or the whole sheet if empty.
  // There is deliberately NO auto-fit when the board goes from empty to
  // non-empty: it used to zoom to the first thing placed, and a single hand-
  // placed stone is a 3 mm dot, so every first click slammed the view to
  // maximum zoom. The preview already shows where a design will land, so the
  // operator is looking at it when it commits; F / Fit design is there when
  // they want it.
  const stoneCountRef = useRef(0)
  useEffect(() => { stoneCountRef.current = stones.length }, [stones.length])
  // The app always opens with the whole artboard in view (Doc, 2026-10-25).
  // It used to restore the last session's zoom/scroll from localStorage, but
  // coming back into a view zoomed on one corner of an old design read as
  // broken; the saved-view machinery is gone.
  const didInitialFit = useRef(false)
  useEffect(() => {
    if (didInitialFit.current || !measured.current) return
    didInitialFit.current = true
    try { safeStorage.removeItem('stonecut.view') } catch { /* ignore */ }
    fitSheet()
  }, [avail, fitSheet])
  // A selection can hold holes AND cut lines (text made as "Both", a logo with
  // a weeding line); whichever kind the drag starts on, the other kind in the
  // selection rides along. vecIds / vecs0 are the cut lines moving with a
  // hole drag.
  const drag = useRef<{ startX: number; startY: number; moved: boolean; orig: Stone[]; vecIds: number[]; vecs0: VecItem[] } | null>(null)
  // marquee: drag over empty canvas in Select mode to box-select stones
  // x1/y1 live in the ref too: mouseup must not depend on React having
  // rendered the last mousemove, or a quick drag selects with a stale box.
  const marqueeRef = useRef<{ x0: number; y0: number; x1: number; y1: number; additive: boolean } | null>(null)
  const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null)

  // ---------- snapping ----------
  // Inkscape-style object snapping while dragging: the dragged selection's
  // edges and centre pull to other objects' edges/centres and to the board's
  // edges and centre. Pink guide lines show what snapped; Alt drags free.
  const [snapOn, setSnapOn] = useState(() => safeStorage.getItem('stonecut.snapobj') !== '0')
  useEffect(() => { safeStorage.setItem('stonecut.snapobj', snapOn ? '1' : '0') }, [snapOn])
  const [snapLines, setSnapLines] = useState<{ x?: number; y?: number }>({})
  const snapRef = useRef<{ xs: number[]; ys: number[]; box0: { minX: number; minY: number; maxX: number; maxY: number } } | null>(null)
  // Collect snap targets ONCE at drag start: board + every object not being
  // dragged (vectors by id, stones grouped into their elements).
  const buildSnapTargets = useCallback(
    (excludeVecs: Set<number>, excludeStones: Set<number>, box0: { minX: number; minY: number; maxX: number; maxY: number }) => {
      const xs: number[] = [0, boardWmm / 2, boardWmm]
      const ys: number[] = [0, boardHmm / 2, boardHmm]
      const addBox = (b: { minX: number; minY: number; maxX: number; maxY: number }) => {
        xs.push(b.minX, (b.minX + b.maxX) / 2, b.maxX)
        ys.push(b.minY, (b.minY + b.maxY) / 2, b.maxY)
      }
      for (const v of vectors) if (!excludeVecs.has(v.id)) addBox(vecBox(v))
      const byEl = new Map<number, { minX: number; minY: number; maxX: number; maxY: number }>()
      stones.forEach((st, i) => {
        if (excludeStones.has(i)) return
        const r = holeOf(st) / 2
        const b = { minX: st.x - r, minY: st.y - r, maxX: st.x + r, maxY: st.y + r }
        const key = st.el ?? -1 - i // loose stones are their own tiny objects
        const e = byEl.get(key)
        byEl.set(key, e ? { minX: Math.min(e.minX, b.minX), minY: Math.min(e.minY, b.minY), maxX: Math.max(e.maxX, b.maxX), maxY: Math.max(e.maxY, b.maxY) } : b)
      })
      for (const b of byEl.values()) addBox(b)
      snapRef.current = { xs, ys, box0 }
    },
    [vectors, stones, holeOf, boardWmm, boardHmm],
  )
  // Adjust a drag delta so the nearest edge/centre within tolerance locks on.
  const applySnap = useCallback(
    (dx: number, dy: number, disable: boolean): { dx: number; dy: number } => {
      const s = snapRef.current
      if (!s || !snapOn || disable) { setSnapLines((prev) => (prev.x != null || prev.y != null ? {} : prev)); return { dx, dy } }
      const tol = 8 / zoom
      const b = s.box0
      const cand = (vals: number[], targets: number[], d: number) => {
        let best: { adj: number; line: number } | null = null
        for (const v0 of vals) {
          const v = v0 + d
          for (const t of targets) {
            const diff = t - v
            if (Math.abs(diff) <= tol && (!best || Math.abs(diff) < Math.abs(best.adj))) best = { adj: diff, line: t }
          }
        }
        return best
      }
      const bx = cand([b.minX, (b.minX + b.maxX) / 2, b.maxX], s.xs, dx)
      const by = cand([b.minY, (b.minY + b.maxY) / 2, b.maxY], s.ys, dy)
      setSnapLines((prev) => (prev.x === bx?.line && prev.y === by?.line ? prev : { x: bx?.line, y: by?.line }))
      return { dx: dx + (bx?.adj ?? 0), dy: dy + (by?.adj ?? 0) }
    },
    [snapOn, zoom],
  )
  // Shift while dragging a selection keeps the move level, plumb or at 45°
  // from where it started. Snapping still works along the free axis.
  const snapMove = useCallback(
    (dx: number, dy: number, e: { altKey: boolean; shiftKey: boolean }): { dx: number; dy: number } => {
      if (!e.shiftKey) return applySnap(dx, dy, e.altKey)
      const k = Math.round(Math.atan2(dy, dx) / (Math.PI / 4))
      if (k % 2 !== 0) {
        applySnap(0, 0, true)
        const m = (Math.abs(dx) + Math.abs(dy)) / 2
        return { dx: Math.sign(dx) * m, dy: Math.sign(dy) * m }
      }
      if (k % 4 === 0) return { dx: applySnap(dx, 0, e.altKey).dx, dy: 0 }
      return { dx: 0, dy: applySnap(0, dy, e.altKey).dy }
    },
    [applySnap],
  )

  const toMm = useCallback(
    (e: { clientX: number; clientY: number }) => {
      const rect = svgRef.current!.getBoundingClientRect()
      return { x: (e.clientX - rect.left) / zoom, y: (e.clientY - rect.top) / zoom }
    },
    [zoom],
  )

  // Hit slop in SCREEN pixels, converted to mm at the current zoom. A fixed
  // 0.5 mm slop was under a pixel when zoomed out to see the whole sheet,
  // where an SS10 hole is a 5 px target — selecting anything was luck.
  // Picks the NEAREST stone inside the slop, not the first one found.
  //
  // Scaled by what is actually touching the glass, not by what KIND OF
  // DEVICE this is: on one iPad a Pencil wants the mouse's 7 px and a
  // fingertip wants three times that. Read through slopPx()/handlePx(), never
  // the raw constant. A ref, so changing hands mid-session costs no re-render
  // and no callback is invalidated.
  const HIT_SLOP_PX = 7
  const inputKind = useRef<PointerKind>('mouse')
  const slopPx = useCallback(() => HIT_SLOP_PX * slopScale[inputKind.current], [])
  // Handle SIZE is drawn, so unlike slop it cannot come from a ref — a ref
  // changing would never repaint it. Mirrored into state, and only when the
  // drawn size would actually differ, so picking up the Pencil after using
  // the mouse costs nothing while the first fingertip does repaint.
  const [drawKind, setDrawKind] = useState<PointerKind>('mouse')
  const noteInputKind = useCallback((e: { pointerType?: string }) => {
    const k = kindOf(e)
    inputKind.current = k
    setDrawKind((prev) => (handleScale[prev] === handleScale[k] ? prev : k))
  }, [])
  const pickStone = useCallback(
    (p: Pt, slopMm: number) => {
      let best = -1
      let bestD = Infinity
      for (let i = 0; i < stones.length; i++) {
        if (!layerOpen(stones[i])) continue
        const d = Math.hypot(stones[i].x - p.x, stones[i].y - p.y)
        if (d <= holeOf(stones[i]) / 2 + slopMm && d < bestD) { bestD = d; best = i }
      }
      return best
    },
    [stones, holeOf, layerOpen],
  )
  // ---------- resize a whole design ----------
  // Handles appear when the selection is exactly one complete element that
  // has a recipe (double-click a design to get that). Dragging a handle
  // re-stones the design at the new size from its recipe: the holes keep
  // the panel's stone size, only how many there are and where they sit
  // changes. Corner handles keep the proportions, edge handles stretch one
  // axis.
  type Box = { minX: number; minY: number; maxX: number; maxY: number }
  // Drawn size of the resize/rotate handles. Doubled for touch: 9 px is a
  // good mouse target and a hopeless finger one, and because the handle is
  // DRAWN from this too, the thing you grab stays the thing you see.
  const HANDLE_PX = 9 * handleScale[drawKind]
  const handlePos = (b: Box, h: Handle): Pt => ({
    x: h.includes('w') ? b.minX : h.includes('e') ? b.maxX : (b.minX + b.maxX) / 2,
    y: h.includes('n') ? b.minY : h.includes('s') ? b.maxY : (b.minY + b.maxY) / 2,
  })
  const handleCursor = (h: Handle) =>
    h === 'n' || h === 's' ? 'ns-resize' : h === 'e' || h === 'w' ? 'ew-resize' : h === 'nw' || h === 'se' ? 'nwse-resize' : 'nesw-resize'
  const selectedEl = useMemo(() => {
    if (!selection.size) return null
    let el: number | undefined
    for (const i of selection) {
      const e = stones[i]?.el
      if (e == null || (el != null && e !== el)) return null
      el = e
    }
    if (el == null || !elements[el]) return null
    for (let i = 0; i < stones.length; i++) if (stones[i].el === el && !selection.has(i)) return null
    return el
  }, [selection, stones, elements])
  const selBox = useMemo<Box | null>(() => {
    if (selectedEl == null) return null
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const st of stones) {
      if (st.el !== selectedEl) continue
      const r = holeOf(st) / 2
      minX = Math.min(minX, st.x - r); minY = Math.min(minY, st.y - r)
      maxX = Math.max(maxX, st.x + r); maxY = Math.max(maxY, st.y + r)
    }
    return isFinite(minX) ? { minX, minY, maxX, maxY } : null
  }, [selectedEl, stones, holeOf])
  const hitHandle = useCallback(
    (p: Pt): Handle | null => {
      if (!selBox || tool !== 'select') return null
      const r = (HANDLE_PX / 2 + 4) / zoom
      for (const h of HANDLES) {
        const q = handlePos(selBox, h)
        if (Math.abs(p.x - q.x) <= r && Math.abs(p.y - q.y) <= r) return h
      }
      return null
    },
    [selBox, tool, zoom, HANDLE_PX])
  const resizeRef = useRef<{ el: number; handle: Handle; box: Box; sx0: number; sy0: number; fx: number; fy: number; timer: number | null } | null>(null)
  const [resizeBox, setResizeBox] = useState<Box | null>(null)

  // ---------- resize selected cut-line objects on canvas ----------
  // Same handles as stone designs. Cut shapes always scale uniformly —
  // stretching one axis distorts letterforms.
  const vecSelBox = useMemo<Box | null>(() => {
    if (!selVecs.size || tool !== 'select') return null
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const v of vectors) {
      if (!selVecs.has(v.id)) continue
      const b = vecBox(v)
      minX = Math.min(minX, b.minX); minY = Math.min(minY, b.minY)
      maxX = Math.max(maxX, b.maxX); maxY = Math.max(maxY, b.maxY)
    }
    return isFinite(minX) ? { minX, minY, maxX, maxY } : null
  }, [selVecs, vectors, tool])
  // Centre of everything selected (stones + cut-line objects), for the
  // selection-anchored zoom above. Computed from the raw selections, not
  // selBox/vecSelBox: those are null for partial-element picks or other tools.
  useEffect(() => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const i of selection) {
      const st = stones[i]
      if (!st) continue
      minX = Math.min(minX, st.x); minY = Math.min(minY, st.y)
      maxX = Math.max(maxX, st.x); maxY = Math.max(maxY, st.y)
    }
    for (const v of vectors) {
      if (!selVecs.has(v.id)) continue
      const b = vecBox(v)
      minX = Math.min(minX, b.minX); minY = Math.min(minY, b.minY)
      maxX = Math.max(maxX, b.maxX); maxY = Math.max(maxY, b.maxY)
    }
    selAnchorRef.current = isFinite(minX) ? { x: (minX + maxX) / 2, y: (minY + maxY) / 2 } : null
  }, [selection, stones, selVecs, vectors])
  const hitVecHandle = useCallback(
    (p: Pt): Handle | null => {
      if (!vecSelBox || tool !== 'select') return null
      const r = (HANDLE_PX / 2 + 4) / zoom
      for (const h of HANDLES) {
        const q = handlePos(vecSelBox, h)
        if (Math.abs(p.x - q.x) <= r && Math.abs(p.y - q.y) <= r) return h
      }
      return null
    },
    [vecSelBox, tool, zoom, HANDLE_PX])
  const vecResize = useRef<{ handle: Handle; box: Box; orig: VecItem[]; moved: boolean } | null>(null)

  // ---------- rotation ----------
  // Bake rotation into a cut-line object so the model stays rotation-free.
  const bakeRotateVec = (v: VecItem, center: Pt, rad: number): VecItem => {
    const rot = vecPaths(v).map((c) => c.map((q) => rotatePt(q, center, rad)))
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const c of rot) for (const q of c) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y) }
    const bez = v.bez && transformBez(v.bez, (q) => { const b = rotatePt({ x: q.x * v.s + v.x, y: q.y * v.s + v.y }, center, rad); return { x: b.x - minX, y: b.y - minY } })
    return { ...v, base: rot.map((c) => c.map((q) => ({ x: q.x - minX, y: q.y - minY }))), bez, baseW: maxX - minX, baseH: maxY - minY, x: minX, y: minY, s: 1 }
  }
  const rotateSelection = useCallback((deg: number) => {
    const rad = (deg * Math.PI) / 180
    if (selVecs.size && vecSelBox) {
      const c = { x: (vecSelBox.minX + vecSelBox.maxX) / 2, y: (vecSelBox.minY + vecSelBox.maxY) / 2 }
      pushUndo(stonesRef.current)
      setVectors((prev) => prev.map((v) => (selVecs.has(v.id) ? bakeRotateVec(v, c, rad) : v)))
      setStatus(`Rotated ${deg}°`)
      return
    }
    if (selection.size) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      for (const i of selection) { const st = stones[i]; minX = Math.min(minX, st.x); minY = Math.min(minY, st.y); maxX = Math.max(maxX, st.x); maxY = Math.max(maxY, st.y) }
      const c = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 }
      mutate((prev) => prev.map((st, i) => (selection.has(i) ? { ...st, ...rotatePt(st, c, rad) } : st)))
      setStatus(`Rotated ${deg}° — holes are round, the cut is exact`)
      return
    }
    setStatus('Select something to rotate first')
  }, [selVecs, vecSelBox, selection, stones, pushUndo, mutate])

  // Mirror the selection about its own bounding-box centre. Stones are
  // circles so position mirroring is exact; cut-line objects bake the flip
  // into their base, same as rotation does.
  const flipSelection = useCallback((axis: 'h' | 'v') => {
    if (selVecs.size && vecSelBox) {
      const cx = (vecSelBox.minX + vecSelBox.maxX) / 2
      const cy = (vecSelBox.minY + vecSelBox.maxY) / 2
      pushUndo(stonesRef.current)
      setVectors((prev) => prev.map((v) => {
        if (!selVecs.has(v.id)) return v
        const flip = (q: Pt) => (axis === 'h' ? { x: cx * 2 - q.x, y: q.y } : { x: q.x, y: cy * 2 - q.y })
        const flipped = vecPaths(v).map((pl) => pl.map(flip))
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
        for (const pl of flipped) for (const q of pl) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y) }
        const bez = v.bez && transformBez(v.bez, (q) => { const b = flip({ x: q.x * v.s + v.x, y: q.y * v.s + v.y }); return { x: b.x - minX, y: b.y - minY } })
        return { ...v, base: flipped.map((pl) => pl.map((q) => ({ x: q.x - minX, y: q.y - minY }))), bez, baseW: maxX - minX, baseH: maxY - minY, x: minX, y: minY, s: 1 }
      }))
      setStatus(`Flipped ${axis === 'h' ? 'horizontally' : 'vertically'}`)
      return
    }
    if (selection.size) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      for (const i of selection) { const st = stones[i]; if (!st) continue; minX = Math.min(minX, st.x); minY = Math.min(minY, st.y); maxX = Math.max(maxX, st.x); maxY = Math.max(maxY, st.y) }
      const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2
      mutate((prev) => prev.map((st, i) => (selection.has(i) ? (axis === 'h' ? { ...st, x: cx * 2 - st.x } : { ...st, y: cy * 2 - st.y }) : st)))
      setStatus(`Flipped ${axis === 'h' ? 'horizontally' : 'vertically'} — holes are round, the cut is exact`)
      return
    }
    setStatus('Select something to flip first')
  }, [selVecs, vecSelBox, selection, stones, pushUndo, mutate])

  // ---------- scatter spray ----------
  // Random stones fading outward from the selected design's edges — the
  // Silhouette-style "bling spray". Density falls off with distance across
  // the band; every candidate passes the radius-aware spacing index seeded
  // with the WHOLE board, so the spray never collides with anything.
  const [scatterBand, setScatterBand] = useState(15)
  const [scatterDensity, setScatterDensity] = useState(50)
  const [scatterMix, setScatterMix] = useState(true)
  const scatterSpray = useCallback(() => {
    const srcStones = [...selection].map((i) => stones[i]).filter(Boolean)
    const srcPaths = vectors.filter((v) => selVecs.has(v.id)).flatMap(vecPaths)
    if (!srcStones.length && !srcPaths.length) { setStatus('Select a design or cut-line object to scatter around first'); return }
    const band = Math.max(2, scatterBand)
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const st of srcStones) {
      const r = holeOf(st) / 2
      minX = Math.min(minX, st.x - r); minY = Math.min(minY, st.y - r)
      maxX = Math.max(maxX, st.x + r); maxY = Math.max(maxY, st.y + r)
    }
    for (const pl of srcPaths) for (const q of pl) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y) }
    minX -= band; minY -= band; maxX += band; maxY += band
    const w = maxX - minX, h = maxY - minY
    const closedPolys = srcPaths.filter((pl) => pl.length > 3 && Math.hypot(pl[0].x - pl[pl.length - 1].x, pl[0].y - pl[pl.length - 1].y) < 0.01)
    // distance from the design's edge; null = inside a closed shape
    const dEdge = (p: Pt): number | null => {
      let d = Infinity
      for (const st of srcStones) d = Math.min(d, Math.hypot(p.x - st.x, p.y - st.y) - holeOf(st) / 2)
      if (srcPaths.length) {
        let inside = 0
        for (const poly of closedPolys) if (pointInPoly(poly, p)) inside++
        if (inside % 2 === 1) return null
        d = Math.min(d, distToPaths(srcPaths, p))
      }
      return d
    }
    const hardGap = hardGapOf(gap)
    const maxHole = Math.max(sizes[curSize]?.holeMm ?? 3, sizes[fillSize]?.holeMm ?? 2.5)
    const idx = new SpacingIndex(maxHole + hardGap, hardGap, maxHole / 2)
    for (const st of stones) idx.add(st, holeOf(st) / 2)
    const attempts = Math.min(20000, Math.round(w * h * (scatterDensity / 100) * 0.25))
    const el = nextEl()
    const fresh: Stone[] = []
    for (let i = 0; i < attempts; i++) {
      const p = { x: minX + Math.random() * w, y: minY + Math.random() * h }
      const d = dEdge(p)
      if (d == null || d < 1 || d > band) continue
      const fall = 1 - d / band
      if (Math.random() > fall * fall) continue
      const size = scatterMix && Math.random() < 0.5 ? fillSize : curSize
      const r = (sizes[size]?.holeMm ?? 3) / 2
      if (!idx.canPlace(p, r)) continue
      idx.add(p, r)
      fresh.push({ x: p.x, y: p.y, size, layer: 'outline', el, lay: activeLayerId })
    }
    if (!fresh.length) { setStatus('No room to scatter — raise Density or Band, or lower the stone size'); return }
    mutate((prev) => [...prev, ...fresh])
    setStatus(`Scattered ${fresh.length} stones fading ${band} mm off the edge — ⌘Z undoes, double-click grabs the spray`)
  }, [selection, selVecs, stones, vectors, holeOf, scatterBand, scatterDensity, scatterMix, gap, sizes, curSize, fillSize, activeLayerId, mutate, nextEl])

  // drag-to-rotate handle floating above the selection box
  const ROT_OFF_PX = 24
  const rotRef = useRef<{ kind: 'vec' | 'stones'; center: Pt; start: number; origV: VecItem[]; origS: Stone[] } | null>(null)
  const rotHandlePos = useCallback((b: Box): Pt => ({ x: (b.minX + b.maxX) / 2, y: b.minY - ROT_OFF_PX / zoom }), [zoom])
  const hitRotateHandle = useCallback((p: Pt): { kind: 'vec' | 'stones'; box: Box } | null => {
    ;(window as unknown as Record<string, unknown>).__rotDbg = { p, tool, vecSelBox, zoom, hp: vecSelBox ? rotHandlePos(vecSelBox) : null }
    if (tool !== 'select') return null
    const r = (HANDLE_PX / 2 + 5) / zoom
    if (vecSelBox) { const q = rotHandlePos(vecSelBox); if (Math.hypot(p.x - q.x, p.y - q.y) <= r) return { kind: 'vec', box: vecSelBox } }
    if (selBox) { const q = rotHandlePos(selBox); if (Math.hypot(p.x - q.x, p.y - q.y) <= r) return { kind: 'stones', box: selBox } }
    return null
  }, [tool, zoom, vecSelBox, selBox, rotHandlePos, HANDLE_PX])
  // Re-stone element `el` at recipe scale (sx, sy) and place the result so the
  // side(s) opposite `handle` stay where `box` had them.
  const regenElement = useCallback(
    (el: number, sx: number, sy: number, box: Box, handle: Handle, select = true, L?: Layer, fit = false) => {
      const r = elementsRef.current[el]
      if (!r) return
      // re-stone with the layer the design lives on, not whichever is active
      const lay = L ?? layerFor(stonesRef.current.find((st) => st.el === el) ?? { lay: activeLayerId })
      const stoneUp = (kx: number, ky: number) => {
        const scaled = r.contours.map((c) => c.map((q) => ({ x: q.x * kx, y: q.y * ky })))
        const pts = contoursToStones(scaled, r.mode, r.wholeWord, lay)
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
        for (const q of pts) {
          const rad = (sizes[q.size ?? lay.size]?.holeMm ?? 3) / 2
          minX = Math.min(minX, q.x - rad); minY = Math.min(minY, q.y - rad)
          maxX = Math.max(maxX, q.x + rad); maxY = Math.max(maxY, q.y + rad)
        }
        let cMinX = Infinity, cMinY = Infinity, cMaxX = -Infinity, cMaxY = -Infinity
        for (const c of scaled) for (const q of c) { cMinX = Math.min(cMinX, q.x); cMinY = Math.min(cMinY, q.y); cMaxX = Math.max(cMaxX, q.x); cMaxY = Math.max(cMaxY, q.y) }
        return { pts, minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY, cw: cMaxX - cMinX, ch: cMaxY - cMinY }
      }
      let g = stoneUp(sx, sy)
      if (!g.pts.length) { setStatus('Too small to hold stones at this size'); return }
      if (fit) {
        // A setting change (ghost / double outline, spacing…) must not grow
        // or shrink the design on the board: the stones float outside the
        // shape by a fixed margin, so shrink the shape until the stones'
        // footprint matches the box they were in. One pass is exact
        // because the margin does not scale with the shape.
        const bw = box.maxX - box.minX, bh = box.maxY - box.minY
        const kx = (bw - (g.w - g.cw)) / g.cw, ky = (bh - (g.h - g.ch)) / g.ch
        if (isFinite(kx) && isFinite(ky) && kx > 0.05 && ky > 0.05 && (Math.abs(kx - 1) > 0.005 || Math.abs(ky - 1) > 0.005)) {
          const g2 = stoneUp(sx * kx, sy * ky)
          if (g2.pts.length) { g = g2; sx *= kx; sy *= ky }
        }
      }
      const { pts, minX, minY, w, h } = g
      const left = handle.includes('w') ? box.maxX - w : handle.includes('e') ? box.minX : (box.minX + box.maxX) / 2 - w / 2
      const top = handle.includes('n') ? box.maxY - h : handle.includes('s') ? box.minY : (box.minY + box.maxY) / 2 - h / 2
      const base = stonesRef.current.filter((st) => st.el !== el)
      const fresh: Stone[] = pts.map((q) => ({ x: q.x - minX + left, y: q.y - minY + top, size: q.size ?? lay.size, color: q.color, layer: q.layer ?? 'outline', el, lay: lay.id }))
      const next = [...base, ...fresh]
      stonesRef.current = next
      setStones(next)
      if (select) setSelection(new Set(fresh.map((_, i) => base.length + i)))
      setElements((prev) => ({ ...prev, [el]: { ...prev[el], sx, sy } }))
      setStatus(`${fresh.length} stones at ${w.toFixed(0)} × ${h.toFixed(0)} mm`)
    },
    [contoursToStones, sizes, layerFor, activeLayerId],
  )
  // ---------- layers ----------
  const updateLayer = useCallback((id: number, patch: Partial<Layer>) => {
    setLayers((prev) => prev.map((l) => (l.id === id ? { ...l, ...patch } : l)))
  }, [])
  const elBoxOf = useCallback((el: number): Box | null => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const st of stonesRef.current) {
      if (st.el !== el) continue
      const r = (sizes[st.size]?.holeMm ?? 3) / 2
      minX = Math.min(minX, st.x - r); minY = Math.min(minY, st.y - r)
      maxX = Math.max(maxX, st.x + r); maxY = Math.max(maxY, st.y + r)
    }
    return isFinite(minX) ? { minX, minY, maxX, maxY } : null
  }, [sizes])
  // ---------- picking whole objects ----------
  // A letter is 40 loose dots on screen; clicking one of them and getting one
  // dot is not how any design app behaves. These two helpers make a click
  // select the OBJECT (the element the stone belongs to), and make the whole
  // interior of an object clickable — the middle of an O is empty space, but
  // it is plainly "on" the letter as far as the operator is concerned.
  const stonesOfEl = useCallback((el: number) => {
    const n = new Set<number>()
    stonesRef.current.forEach((st, i) => { if (st.el === el) n.add(i) })
    return n
  }, [])
  // The element the click is "on": p must be inside the element's footprint
  // AND within NEAR mm of one of its stones. The bounding box alone is no
  // good — one text element's box spans the whole board, which would eat
  // every marquee drag; the distance test keeps the pick to the ink.
  const NEAR_MM = 6
  const pickElementArea = useCallback(
    (p: Pt): number | null => {
      const boxes = new Map<number, Box>()
      const near = new Map<number, number>()
      for (const st of stonesRef.current) {
        if (st.el == null || !layerOpen(st)) continue
        const r = holeOf(st) / 2
        const b = boxes.get(st.el)
        if (!b) boxes.set(st.el, { minX: st.x - r, minY: st.y - r, maxX: st.x + r, maxY: st.y + r })
        else {
          b.minX = Math.min(b.minX, st.x - r); b.minY = Math.min(b.minY, st.y - r)
          b.maxX = Math.max(b.maxX, st.x + r); b.maxY = Math.max(b.maxY, st.y + r)
        }
        const d = Math.hypot(st.x - p.x, st.y - p.y) - r
        if (d < (near.get(st.el) ?? Infinity)) near.set(st.el, d)
      }
      let best: number | null = null
      let bestD = NEAR_MM
      for (const [el, b] of boxes) {
        if (p.x < b.minX || p.x > b.maxX || p.y < b.minY || p.y > b.maxY) continue
        const d = near.get(el) ?? Infinity
        if (d < bestD) { bestD = d; best = el }
      }
      return best
    },
    [holeOf, layerOpen],
  )
  // Changing a layer's stone size re-stones every design on it from its
  // recipe (same footprint, new count) and swaps the hole size on anything
  // without a recipe (hand-placed, pen and scatter stones). One undo step.
  const setLayerSize = useCallback((id: number, which: 'size' | 'fillSize', value: string) => {
    const cur = layersRef.current.find((l) => l.id === id)
    if (!cur || cur[which] === value || !sizes[value]) return
    pushUndo(stonesRef.current)
    const nl: Layer = { ...cur, [which]: value }
    layersRef.current = layersRef.current.map((l) => (l.id === id ? nl : l))
    setLayers(layersRef.current)
    const els = new Set<number>()
    for (const st of stonesRef.current) if (layerOf(st) === id && st.el != null && elementsRef.current[st.el]) els.add(st.el)
    for (const el of els) {
      const r = elementsRef.current[el]
      const box = elBoxOf(el)
      if (box) regenElement(el, r.sx, r.sy, box, 'nw', false, nl)
    }
    const sub = which === 'size' ? 'outline' : 'fill'
    const next = stonesRef.current.map((st) => (layerOf(st) === id && (st.layer ?? 'outline') === sub && !(st.el != null && els.has(st.el)) ? { ...st, size: value } : st))
    stonesRef.current = next
    setStones(next)
    setSelection(new Set())
    setStatus(`${nl.name}: ${sub} stones are now ${value}${els.size ? ` — ${els.size} design${els.size === 1 ? '' : 's'} re-stoned` : ''} · ⌘Z undoes`)
  }, [sizes, pushUndo, regenElement, elBoxOf])
  // Colour changes recolour the layer's existing stones live (no undo entry:
  // the picker fires a change per frame), as the old global pickers did.
  const setLayerColor = useCallback((id: number, which: 'color' | 'fillColor', value: string) => {
    updateLayer(id, { [which]: value })
    const sub = which === 'color' ? 'outline' : 'fill'
    setStones((prev) => {
      if (!prev.some((st) => layerOf(st) === id && (st.layer ?? 'outline') === sub && st.color !== value)) return prev
      const next = prev.map((st) => (layerOf(st) === id && (st.layer ?? 'outline') === sub ? { ...st, color: value } : st))
      // recolouring must not break the regenerate-in-place link
      if (lastImageRef.current && lastImageRef.current.after === prev) lastImageRef.current = { ...lastImageRef.current, after: next }
      return next
    })
  }, [updateLayer])
  // Layer STACKING: array order is draw order — first in the list paints
  // first (bottom), last paints on top. ▲▼ on each card reorder.
  const moveLayer = useCallback((id: number, dir: -1 | 1) => {
    setLayers((prev) => {
      const i = prev.findIndex((l) => l.id === id)
      const j = i + dir
      if (i < 0 || j < 0 || j >= prev.length) return prev
      const next = [...prev]
      const t = next[i]; next[i] = next[j]; next[j] = t
      return next
    })
  }, [])
  // Deleting a design leaves its layers behind by design (a layer holds
  // stone settings) — this sweeps the leftovers in one click.
  const deleteEmptyLayers = useCallback(() => {
    const used = new Set<number>()
    for (const s of stonesRef.current) used.add(layerOf(s))
    for (const v of vectorsRef.current) used.add(layerOf(v))
    const keep = layersRef.current.filter((l) => used.has(l.id))
    const removed = layersRef.current.length - keep.length
    if (!removed) { setStatus('No empty layers to remove'); return }
    const next = keep.length ? keep : [layersRef.current.find((l) => l.id === activeLayerId) ?? layersRef.current[0]]
    pushUndo(stonesRef.current)
    setLayers(next)
    if (!next.some((l) => l.id === activeLayerId)) setActiveLayerId(next[0].id)
    setStatus(`Removed ${removed} empty layer${removed === 1 ? '' : 's'} (⌘Z undoes)`)
  }, [activeLayerId, pushUndo])
  const addLayer = useCallback(() => {
    const from = layersRef.current.find((l) => l.id === activeLayerId) ?? layersRef.current[0]
    const id = nextLayerId(layersRef.current)
    setLayers((prev) => [...prev, makeLayer(id, nextLayerName(prev), from)])
    setActiveLayerId(id)
    setSelection(new Set())
    setSelVecs(new Set())
    setStatus('New layer — pick its stone size, then add text, shapes or lines to it')
  }, [activeLayerId])
  // ---- Illustrator Layers-panel behaviours (Doc, 2026-12-01) -------------
  // Target: clicking a layer's target dot selects everything on it, the way
  // clicking the circle at the right of an Illustrator layer row does.
  const selectLayerContents = useCallback((id: number) => {
    const picks = new Set<number>()
    stonesRef.current.forEach((st, i) => { if (layerOf(st) === id) picks.add(i) })
    const vecs = new Set(vectorsRef.current.filter((v) => layerOf(v) === id).map((v) => v.id))
    if (!picks.size && !vecs.size) { setStatus('That layer is empty'); return }
    setSelection(picks)
    setSelVecs(vecs)
    setActiveLayerId(id)
    setStatus(`Selected everything on ${layersRef.current.find((l) => l.id === id)?.name ?? 'the layer'}`)
  }, [])
  // Solo / lock-others: ⌥-click the eye or the lock, as in Illustrator.
  const soloLayer = useCallback((id: number) => {
    const others = layersRef.current.filter((l) => l.id !== id)
    const soloed = others.every((l) => !l.visible) && (layersRef.current.find((l) => l.id === id)?.visible ?? true)
    setLayers((prev) => prev.map((l) => ({ ...l, visible: soloed ? true : l.id === id })))
    setStatus(soloed ? 'All layers shown' : 'Soloed — ⌥-click the eye again to show the rest')
  }, [])
  const lockOthers = useCallback((id: number) => {
    const others = layersRef.current.filter((l) => l.id !== id)
    const already = others.every((l) => l.locked)
    setLayers((prev) => prev.map((l) => ({ ...l, locked: already ? false : l.id !== id })))
    setStatus(already ? 'All layers unlocked' : 'Locked every other layer')
  }, [])
  // Duplicate a layer AND its contents, dropped in just above the original.
  const duplicateLayer = useCallback((id: number) => {
    const src = layersRef.current.find((l) => l.id === id)
    if (!src) return
    pushUndo(stonesRef.current)
    const nid = nextLayerId(layersRef.current)
    const copy = { ...src, id: nid, name: `${src.name} copy` }
    // stones keep their element grouping, remapped so the copy moves alone
    const elMap = new Map<number, number>()
    const fresh: Stone[] = []
    for (const st of stonesRef.current) {
      if (layerOf(st) !== id) continue
      let el = st.el
      if (el != null) {
        if (!elMap.has(el)) elMap.set(el, nextEl())
        el = elMap.get(el)
      }
      fresh.push({ ...st, lay: nid, el })
    }
    const vfresh = vectorsRef.current.filter((v) => layerOf(v) === id).map((v) => ({ ...v, id: vecSeq.current++, lay: nid }))
    const next = [...stonesRef.current, ...fresh]
    stonesRef.current = next
    setStones(next)
    if (vfresh.length) setVectors((prev) => [...prev, ...vfresh])
    setLayers((prev) => { const i = prev.findIndex((l) => l.id === id); const out = [...prev]; out.splice(i + 1, 0, copy); return out })
    setActiveLayerId(nid)
    setStatus(`Duplicated ${src.name} — ${fresh.length} stones, ${vfresh.length} cut lines`)
  }, [pushUndo, nextEl])
  // Merge down: this layer's contents join the one beneath it in the stack,
  // taking that layer's sizes and colours, and the emptied layer goes.
  const mergeLayerDown = useCallback((id: number) => {
    const idx = layersRef.current.findIndex((l) => l.id === id)
    if (idx <= 0) { setStatus('Nothing below to merge into'); return }
    const into = layersRef.current[idx - 1]
    pushUndo(stonesRef.current)
    const next = stonesRef.current.map((st) => (layerOf(st) === id
      ? { ...st, lay: into.id, size: (st.layer ?? 'outline') === 'fill' ? into.fillSize : into.size, color: (st.layer ?? 'outline') === 'fill' ? into.fillColor : into.color }
      : st))
    stonesRef.current = next
    setStones(next)
    setVectors((prev) => prev.map((v) => (layerOf(v) === id ? { ...v, lay: into.id } : v)))
    setLayers((prev) => prev.filter((l) => l.id !== id))
    setActiveLayerId(into.id)
    setStatus(`Merged into ${into.name} — ⌘Z undoes`)
  }, [pushUndo])

  const deleteLayer = useCallback((id: number) => {
    if (layersRef.current.length < 2) return
    const name = layersRef.current.find((l) => l.id === id)?.name ?? 'layer'
    pushUndo(stonesRef.current)
    const keep = stonesRef.current.filter((st) => layerOf(st) !== id)
    stonesRef.current = keep
    setStones(keep)
    setVectors((prev) => prev.filter((v) => layerOf(v) !== id))
    setLayers((prev) => prev.filter((l) => l.id !== id))
    setSelection(new Set())
    setSelVecs(new Set())
    setStatus(`Deleted ${name} and everything on it — ⌘Z brings it back`)
  }, [pushUndo])
  // Move the selection to another layer: it takes that layer's sizes and
  // colours. Designs moved whole re-stone from their recipe so the spacing
  // is right for the new size; partial picks and loose stones just change.
  const moveSelectionToLayer = useCallback((id: number) => {
    const L = layersRef.current.find((l) => l.id === id)
    if (!L || (!selection.size && !selVecs.size)) return
    pushUndo(stonesRef.current)
    const counts = new Map<number, number>()
    const picked = new Map<number, number>()
    for (const st of stonesRef.current) if (st.el != null) counts.set(st.el, (counts.get(st.el) ?? 0) + 1)
    for (const i of selection) { const el = stonesRef.current[i]?.el; if (el != null) picked.set(el, (picked.get(el) ?? 0) + 1) }
    const whole = [...picked].filter(([el, n]) => n === counts.get(el) && elementsRef.current[el]).map(([el]) => [el, elBoxOf(el)] as const)
    const next = stonesRef.current.map((st, i) => {
      if (!selection.has(i)) return st
      const fill = (st.layer ?? 'outline') === 'fill'
      return { ...st, lay: id, size: fill ? L.fillSize : L.size, color: fill ? L.fillColor : L.color }
    })
    stonesRef.current = next
    setStones(next)
    for (const [el, box] of whole) { const r = elementsRef.current[el]; if (box) regenElement(el, r.sx, r.sy, box, 'nw', false, L) }
    if (selVecs.size) setVectors((prev) => prev.map((v) => (selVecs.has(v.id) ? { ...v, lay: id } : v)))
    setSelection(new Set())
    setActiveLayerId(id)
    const what = [selection.size ? `${selection.size} stones` : '', selVecs.size ? `${selVecs.size} cut line${selVecs.size === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ')
    setStatus(`Moved ${what} to ${L.name} (${L.size}${L.fillSize !== L.size ? ` / fill ${L.fillSize}` : ''})`)
  }, [selection, selVecs, pushUndo, regenElement, elBoxOf])
  // Right-click: "New layer from selection" — create the layer and move the
  // selected stones / cut lines onto it in one gesture.
  const newLayerFromSelection = useCallback(() => {
    if (!selection.size && !selVecs.size) return
    const from = layersRef.current.find((l) => l.id === activeLayerId) ?? layersRef.current[0]
    const id = nextLayerId(layersRef.current)
    const l = makeLayer(id, nextLayerName(layersRef.current), from)
    setLayers((prev) => [...prev, l])
    layersRef.current = [...layersRef.current, l] // the move reads the ref this same tick
    moveSelectionToLayer(id)
  }, [activeLayerId, moveSelectionToLayer, selection, selVecs])
  // Clicking an object jumps to its layer, so the panels always describe
  // what is selected and the next thing added lands beside it.
  useEffect(() => {
    const ids = new Set<number>()
    for (const i of selection) { const st = stonesRef.current[i]; if (st) ids.add(layerOf(st)) }
    for (const id of selVecs) { const v = vectorsRef.current.find((x) => x.id === id); if (v) ids.add(layerOf(v)) }
    if (ids.size !== 1) return
    const [id] = ids
    if (id !== activeLayerId && layersRef.current.some((l) => l.id === id)) setActiveLayerId(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection, selVecs])
  // ---------------------------------------------------------------------
  // EDITABLE TEXT. A committed text design remembers its recipe (textMeta);
  // selecting it loads the words/font/size back into the Text panel, and
  // any further edit re-stones THAT element in place — same board position,
  // no new copy. The preview stays dormant the whole time.
  // ---------------------------------------------------------------------
  const pendingFontRef = useRef<string | null>(null)
  useEffect(() => {
    const meta = selectedEl != null ? elementsRef.current[selectedEl]?.textMeta : undefined
    editingTextElRef.current = meta && selectedEl != null ? selectedEl : null
    if (!meta) return
    setText(meta.text)
    setTextHeight(meta.height)
    setLetterSpacing(meta.spacing)
    setTextBend(meta.bend)
    setPreviewLive(false)
    if (fontName !== meta.fontName) {
      // the element was set in another font: swap the panel to it before
      // any edit regenerates — and remember we're waiting, so the regen
      // below doesn't re-stone the design in the WRONG font meanwhile
      const gf = gfonts.find((g) => g.id === meta.fontId) ?? gfonts.find((g) => g.f === meta.fontName)
      if (gf) {
        pendingFontRef.current = meta.fontName
        setWeight(meta.weight)
        void loadGFont(gf, meta.weight)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedEl])
  useEffect(() => {
    const el = editingTextElRef.current
    if (el == null || selectedEl !== el) return
    const rec = elementsRef.current[el]
    const meta = rec?.textMeta
    if (!meta || !textPreview || !font || !text.trim()) return
    if (pendingFontRef.current) {
      if (fontName !== pendingFontRef.current) return // element's font still loading
      pendingFontRef.current = null
    }
    const changed =
      meta.text !== text || meta.height !== textHeight || meta.spacing !== letterSpacing ||
      meta.bend !== textBend || meta.fontName !== fontName || meta.weight !== weight
    if (!changed) {
      // settled: arm the stone-setting regen machinery on this element
      lastTextRef.current = { el, font, fontName, text, height: textHeight, spacing: letterSpacing, bend: textBend }
      return
    }
    const t = window.setTimeout(() => {
      if (!stonesRef.current.some((st) => st.el === el)) return
      const { contours } = textPreview
      const lay = layerFor(stonesRef.current.find((st) => st.el === el) ?? { lay: activeLayerId })
      const pts = contoursToStones(contours, rec.mode, true, lay)
      if (!pts.length) { setStatus('Too small to hold stones at this size'); return }
      // hold the element's top-left anchor on the board
      let oMinX = Infinity, oMinY = Infinity
      for (const st of stonesRef.current) if (st.el === el) { oMinX = Math.min(oMinX, st.x); oMinY = Math.min(oMinY, st.y) }
      let nMinX = Infinity, nMinY = Infinity
      for (const q of pts) { nMinX = Math.min(nMinX, q.x); nMinY = Math.min(nMinY, q.y) }
      pushUndo(stonesRef.current)
      const base = stonesRef.current.filter((st) => st.el !== el)
      const fresh: Stone[] = pts.map((q) => ({ x: q.x - nMinX + oMinX, y: q.y - nMinY + oMinY, size: q.size ?? lay.size, color: q.color, layer: q.layer ?? 'outline', el, lay: lay.id }))
      const next = [...base, ...fresh]
      stonesRef.current = next
      setStones(next)
      setSelection(new Set(fresh.map((_, i) => base.length + i)))
      const newMeta: TextMeta = { text, fontName, fontId: selFont, weight, height: textHeight, spacing: letterSpacing, bend: textBend }
      setElements((prev) => ({ ...prev, [el]: { ...prev[el], contours: normaliseContours(contours), sx: 1, sy: 1, textMeta: newMeta } }))
      lastTextRef.current = { el, font, fontName, text, height: textHeight, spacing: letterSpacing, bend: textBend }
      setPreviewLive(false)
      setStatus(`Re-stoned “${text}” — ${fresh.length} stones`)
    }, 350)
    return () => window.clearTimeout(t)
  }, [selectedEl, textPreview, text, textHeight, letterSpacing, textBend, font, fontName, weight, selFont, contoursToStones, layerFor, activeLayerId, pushUndo])
  // Stone / fill setting changes: if the last text commit is still on the
  // board with its text unchanged, re-stone THAT design in place (same
  // size, new stones). Otherwise the change applies to the live preview.
  // Before this, every size change popped a second copy of the text below
  // the one already added, which read as "it creates a new graphic".
  // Stone size and colour are layer properties now: setLayerSize /
  // setLayerColor re-stone or recolour EVERYTHING on the layer, so they are
  // deliberately not watched here (switching the active layer must not
  // re-stone the last text at the other layer's size).
  const settingsTick = useRef(0)
  useEffect(() => {
    if (settingsTick.current++ === 0) return // mount
    // SELECTION TAKES PRECEDENCE: with a cut-line object selected, the
    // stone settings are being tuned FOR that selection — morphing the
    // last text commit at the same time re-stoned BLESSED! while the
    // operator was setting up Unfinished. Selecting a line also breaks
    // the morph link for good: the operator has moved on.
    if (selVecsRef.current.size) { lastTextRef.current = null; return }
    const last = lastTextRef.current
    const r = last && elementsRef.current[last.el]
    const alive = !!r && stonesRef.current.some((st) => st.el === last!.el)
    const sameText = !!last && last.font === font && last.text === text && last.height === textHeight && last.spacing === letterSpacing && last.bend === textBend
    if (!alive || !sameText || !r) { setPreviewLive(true); return }
    const t = window.setTimeout(() => {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      for (const st of stonesRef.current) {
        if (st.el !== last!.el) continue
        const rad = holeOf(st) / 2
        minX = Math.min(minX, st.x - rad); minY = Math.min(minY, st.y - rad)
        maxX = Math.max(maxX, st.x + rad); maxY = Math.max(maxY, st.y + rad)
      }
      if (!isFinite(minX)) return
      // the recipe keeps the text's mode in sync with the panel
      elementsRef.current[last!.el] = { ...r, mode: textMode }
      setElements((prev) => ({ ...prev, [last!.el]: { ...prev[last!.el], mode: textMode } }))
      regenElement(last!.el, r.sx, r.sy, { minX, minY, maxX, maxY }, 'nw', false, undefined, true)
    }, 250)
    return () => window.clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gap, sizes, textMode, outlineStyle, outlineDesign, uniformRhythm, fillStyle, strokePolicy])

  // ---------------------------------------------------------------------
  // EDITABLE SHAPES. Same idea as text: selecting a shape loads its kind,
  // size and style into the Shapes panel, and any further change there — or
  // to the stone settings shown in that panel — re-stones THAT shape in
  // place. Before this the panel only described the NEXT shape, so picking
  // "Outline" with a filled diamond selected changed nothing on the board.
  // ---------------------------------------------------------------------
  const editingShapeElRef = useRef<number | null>(null)
  const shapeSigRef = useRef('')
  useEffect(() => {
    const rec = selectedEl != null ? elementsRef.current[selectedEl] : undefined
    const meta = rec?.shapeMeta
    editingShapeElRef.current = meta && selectedEl != null ? selectedEl : null
    shapeSigRef.current = ''
    if (!meta || !rec) return
    setShapeKind(meta.kind as ShapeKind)
    setShapeW(meta.w)
    setShapeH(meta.h)
    setShapeMode(rec.mode)
    const d = document.querySelector<HTMLDetailsElement>('details.sec[data-section="Shapes"]')
    if (d) d.open = true
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedEl])
  useEffect(() => {
    const el = editingShapeElRef.current
    if (el == null || selectedEl !== el) return
    const rec = elementsRef.current[el]
    const meta = rec?.shapeMeta
    if (!rec || !meta) return
    const sig = JSON.stringify([gap, outlineStyle, outlineDesign, uniformRhythm, fillStyle, sizes])
    const geomChanged = meta.kind !== shapeKind || meta.w !== shapeW || meta.h !== shapeH
    const metaChanged = geomChanged || rec.mode !== shapeMode
    if (shapeSigRef.current === '') {
      // just selected: the panel is still catching up with the element's
      // own values — arm once they agree, never re-stone on a plain click
      if (!metaChanged) shapeSigRef.current = sig
      return
    }
    if (!metaChanged && shapeSigRef.current === sig) return
    const t = window.setTimeout(() => {
      if (!stonesRef.current.some((st) => st.el === el)) return
      const box = elBoxOf(el)
      if (!box) return
      let contours = rec.contours, sx = rec.sx, sy = rec.sy
      if (geomChanged) { contours = normaliseContours(shapeToContours(shapeKind, shapeW, shapeH).contours); sx = 1; sy = 1 }
      const next: Recipe = { ...rec, contours, mode: shapeMode, shapeMeta: { kind: shapeKind, w: shapeW, h: shapeH } }
      elementsRef.current = { ...elementsRef.current, [el]: next }
      setElements((prev) => ({ ...prev, [el]: next }))
      pushUndo(stonesRef.current)
      regenElement(el, sx, sy, box, 'nw', true, undefined, !geomChanged)
      shapeSigRef.current = sig
    }, 250)
    return () => window.clearTimeout(t)
  }, [selectedEl, shapeKind, shapeW, shapeH, shapeMode, gap, outlineStyle, outlineDesign, uniformRhythm, fillStyle, sizes, regenElement, elBoxOf, pushUndo])

  // Typed size from the sidebar: uniform, anchored top-left.
  const resizeSelectedTo = useCallback(
    (widthMm: number | null, heightMm: number | null) => {
      if (selectedEl == null || !selBox) return
      const r = elementsRef.current[selectedEl]
      if (!r) return
      const w0 = selBox.maxX - selBox.minX, h0 = selBox.maxY - selBox.minY
      const f = widthMm != null ? widthMm / w0 : heightMm != null ? heightMm / h0 : 1
      if (!isFinite(f) || f <= 0) return
      pushUndo(stonesRef.current)
      regenElement(selectedEl, r.sx * f, r.sy * f, selBox, 'se')
    },
    [selectedEl, selBox, pushUndo, regenElement],
  )
  // ---------- node tool (moved above onCanvasDown) ----------
  // Inkscape's N tool on the flattened polyline model: vertices of the one
  // selected cut-line object become draggable squares; double-click a
  // segment inserts a vertex, Delete removes the selected ones.
  const [nodeSel, setNodeSel] = useState<Set<string>>(new Set()) // `${pathIdx}:${ptIdx}`
  const nodeSelRef = useRef(nodeSel)
  nodeSelRef.current = nodeSel
  // Keys name ANCHORS (`${pathIdx}:${anchorIdx}` of v.bez). A drag moves the
  // selected anchors with their handles, or one handle of one anchor.
  const nodeDrag = useRef<{ vecId: number; p0: Pt; orig: VecItem; kind: 'anchor' | 'hi' | 'ho'; pi: number; ai: number; keys: Set<string>; moved: boolean; alt: boolean } | null>(null)
  useEffect(() => { setNodeSel(new Set()) }, [tool, selVecs])
  // After node edits the base no longer starts at (0,0) — shift it back and
  // fold the shift into x/y so boxes, exports and resize stay honest.
  const renormalizeVec = (v: VecItem): VecItem => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const pl of v.base) for (const q of pl) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y) }
    if (!isFinite(minX)) return v
    return {
      ...v,
      base: v.base.map((pl) => pl.map((q) => ({ x: q.x - minX, y: q.y - minY }))),
      bez: v.bez && transformBez(v.bez, (q) => ({ x: q.x - minX, y: q.y - minY })),
      baseW: maxX - minX,
      baseH: maxY - minY,
      x: v.x + minX * v.s,
      y: v.y + minY * v.s,
    }
  }
  const nodeVec = useMemo(
    () => (tool === 'node' && selVecs.size === 1 ? vectors.find((v) => selVecs.has(v.id)) ?? null : null),
    [tool, selVecs, vectors],
  )
  // The node tool edits curves. An object that never had any (text cut
  // lines, shapes, booleans, old projects) gets exact corner anchors the
  // first time it is picked — nothing moves until a handle is pulled.
  useEffect(() => {
    if (nodeVec && !nodeVec.bez) setVectors((prev) => prev.map((v) => (v.id === nodeVec.id ? { ...v, bez: v.base.map(polylineToBez) } : v)))
  }, [nodeVec])

  // ---------- pen tool: draw a path, stones bead along it ----------
  // Click to place anchors; Enter or double-click finishes an open path,
  // clicking back on the first anchor closes it. Backspace removes the last
  // anchor, Esc cancels. Output: stones at pitch along the path, a cut
  // line, or both.
  // Anchors in board mm. Straight: corners at every click. Curve: the path
  // bends through every click (handles worked out at finish). Bézier: click
  // for a corner, click-drag to pull out handles, Illustrator-style — the
  // drag sets the out-handle and mirrors the in-handle.
  const [penPts, setPenPts] = useState<BezAnchor[]>([])
  const penPtsRef = useRef(penPts)
  penPtsRef.current = penPts
  // What the Pen and Draw tools make. Cut lines by default — this is a vector
  // cutter as much as a rhinestone app — and the choice is remembered.
  const [penOut, setPenOutRaw] = useState<'stones' | 'line' | 'both'>(() => {
    const v = safeStorage.getItem('stonecut.penout')
    return v === 'stones' || v === 'line' || v === 'both' ? v : 'line'
  })
  const setPenOut = (v: 'stones' | 'line' | 'both') => {
    setPenOutRaw(v)
    safeStorage.setItem('stonecut.penout', v)
  }
  type PenMode = 'straight' | 'curve' | 'bezier'
  const [penMode, setPenMode] = useState<PenMode>(() => {
    const v = safeStorage.getItem('stonecut.penmode')
    if (v === 'curve' || v === 'bezier' || v === 'straight') return v
    return safeStorage.getItem('stonecut.pencurve') === '1' ? 'curve' : 'straight'
  })
  useEffect(() => { safeStorage.setItem('stonecut.penmode', penMode) }, [penMode])
  const penDragRef = useRef<{ idx: number; p0: Pt } | null>(null)
  const penPath = useCallback((anchors: BezAnchor[], closed: boolean): BezPath =>
    (penMode === 'curve' ? smoothThroughPts(anchors, closed) : { a: anchors, closed }), [penMode])
  useEffect(() => { if (tool !== 'pen') setPenPts([]) }, [tool])
  // Stones along a polyline at the panel's stone pitch. Sharp corners get a
  // stone of their own and each straight run between corners is divided
  // evenly, never finer than the pitch: equal arc-length stepping straight
  // through a right angle put two stones on either side of it at the pitch
  // along the path but only 0.7 pitch apart in a straight line, so every
  // beaded rectangle came out "holes too close" and could not cut. Smooth
  // curves (imported SVG arcs, circles) have no sharp vertices, so they
  // still space by arc length, where chord and arc agree. A run shorter
  // than the legal gap drops its far stone rather than crowd the corner.
  const stonesAlongPath = useCallback(
    (pts: Pt[], closed: boolean): Pt[] => beadAlongPath(pts, closed, sizes[curSize]?.holeMm ?? 3, gap, hardGapOf(gap)),
    [sizes, curSize, gap],
  )
  const penPreview = useMemo(
    () => (tool === 'pen' && penPts.length > 1 ? stonesAlongPath(flattenPath(penPath(penPts, false)), false) : []),
    [tool, penPts, stonesAlongPath, penPath],
  )

  // ---------- draw tool: freehand stroke, stones bead along it ----------
  //
  // The pen tool above is Illustrator's pen: click anchors, drag handles. This
  // is Illustrator's PENCIL — put the stylus down, draw the shape, lift. It is
  // the tool an Apple Pencil exists for, and it produces exactly the same
  // thing the pen does (a Bézier path in `vectors`, holes from
  // stonesAlongPath), so everything downstream — node editing, the spacing
  // and hole-size rules, cut ordering, export — is untouched and already
  // correct. Nothing about stone placement is reimplemented here.
  const strokeRef = useRef<Pt[] | null>(null)
  const [stroke, setStroke] = useState<Pt[] | null>(null)
  // Sampling floor in mm, so it stays a real distance at every zoom. Points
  // closer than this are sensor jitter, not intent.
  const STROKE_MIN_MM = 0.25
  // Where a Shift-constrained run began; null when Shift is not held.
  const shiftAnchorRef = useRef<number | null>(null)
  const strokePush = useCallback((p: Pt, mods?: { shift?: boolean; smooth?: boolean }) => {
    const cur = strokeRef.current
    if (!cur) return
    // SHIFT — constrain. From wherever Shift went down, the tail becomes a
    // straight rubber band snapped to the nearest 45°, like a pencil held
    // against a ruler. Releasing Shift resumes freehand from its end.
    if (mods?.shift) {
      if (shiftAnchorRef.current == null) shiftAnchorRef.current = Math.max(0, cur.length - 1)
      const a = cur[shiftAnchorRef.current]
      if (a) {
        const dx = p.x - a.x, dy = p.y - a.y
        const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4)
        const len = Math.hypot(dx, dy)
        const q = { x: a.x + Math.cos(ang) * len, y: a.y + Math.sin(ang) * len }
        cur.length = shiftAnchorRef.current + 1
        cur.push(q)
        setStroke([...cur])
        return
      }
    } else if (shiftAnchorRef.current != null) {
      shiftAnchorRef.current = null
    }
    const last = cur[cur.length - 1]
    // OPTION — smooth. Pull each new sample toward the previous one, so a
    // shaky hand lands a calm curve instead of relying on the lift-time
    // simplify to rescue it. The pointer still leads; the ink lags a little.
    const q = mods?.smooth && last ? { x: last.x * 0.6 + p.x * 0.4, y: last.y * 0.6 + p.y * 0.4 } : p
    if (last && Math.hypot(q.x - last.x, q.y - last.y) < STROKE_MIN_MM) return
    cur.push(q)
    setStroke([...cur])
  }, [])
  /**
   * Turn the finished stroke into a path and hand it to finishPen.
   *
   * Simplified at a tolerance tied to the STONE PITCH rather than a fixed
   * number: detail finer than the gap between two holes cannot survive being
   * beaded anyway, so keeping it would only buy a wobbly path and anchors no
   * one can edit.
   */
  const finishStroke = useCallback(() => {
    const raw = strokeRef.current
    strokeRef.current = null
    shiftAnchorRef.current = null
    setStroke(null)
    if (!raw || raw.length < 2) return
    const hole = sizes[curSize]?.holeMm ?? 3
    const pitch = hole + hardGapOf(gap)
    const simplified = simplifyPath(raw, pitch * 0.18)
    // Ending near where it started reads as a closed shape — the usual
    // intent when drawing a loop by hand, and nobody lands within a third of
    // a pitch of their start by accident.
    const a = simplified[0]
    const b = simplified[simplified.length - 1]
    const close = simplified.length > 3 && Math.hypot(b.x - a.x, b.y - a.y) < Math.max(pitch, 2.5)
    const anchors = (close ? simplified.slice(0, -1) : simplified).map(anchorAt)
    if (anchors.length < 2) return
    penPtsRef.current = anchors
    setPenPts(anchors)
    finishPenRef.current(close, true)
  }, [sizes, curSize, gap])
  // Abandoning the drawing tool mid-stroke must not leave the ghost behind.
  useEffect(() => { if (tool !== 'draw') { strokeRef.current = null; setStroke(null) } }, [tool])
  const strokePreview = useMemo(
    () => (stroke && stroke.length > 1 ? stonesAlongPath(stroke, false) : []),
    [stroke, stonesAlongPath],
  )
  const finishPen = useCallback((close: boolean, forceSmooth = false) => {
    const raw = penPtsRef.current
    const pts: BezAnchor[] = []
    for (const q of raw) {
      const l = pts[pts.length - 1]
      if (!l || Math.hypot(q.x - l.x, q.y - l.y) > 0.3) pts.push(q) // dbl-click dup
    }
    setPenPts([])
    penDragRef.current = null
    if (!raw.length) return // double-click with nothing drawn: not an error
    if (pts.length < 2) { setStatus('Pen needs at least two points — click along the line you want, then Enter'); return }
    pushUndo(stonesRef.current)
    const parts: string[] = []
    // Freehand always smooths: the stroke IS a curve, so honouring a
    // 'straight segments' pen mode would turn it into a polygon.
    const path = forceSmooth ? smoothThroughPts(pts, close) : penPath(pts, close)
    const shaped = flattenPath(path) // closed: ends on a copy of the first point
    if (penOut !== 'line') {
      const placed = stonesAlongPath(close ? shaped.slice(0, -1) : shaped, close)
      const el = nextEl()
      const next = [...stonesRef.current, ...placed.map((p): Stone => ({ x: p.x, y: p.y, size: curSize, layer: 'outline', el, lay: activeLayerId }))]
      stonesRef.current = next
      setStones(next)
      parts.push(`${placed.length} stones`)
    }
    if (penOut !== 'stones') {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      for (const q of shaped) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y) }
      setVectors((prev) => [...prev, {
        id: vecSeq.current++,
        name: 'pen path',
        base: [shaped.map((q) => ({ x: q.x - minX, y: q.y - minY }))],
        bez: transformBez([path], (q) => ({ x: q.x - minX, y: q.y - minY })),
        baseW: maxX - minX,
        baseH: maxY - minY,
        x: minX,
        y: minY,
        s: 1,
      }])
      parts.push('1 cut line')
    }
    // forceSmooth means the freehand Draw tool committed this, not the pen —
    // saying "Pen:" after a stylus stroke read as the wrong tool being live.
    setStatus(forceSmooth
      ? `Draw: ${parts.join(' + ')} along the ${close ? 'closed' : 'open'} stroke — keep drawing for another, N edits its handles, V to select`
      : `Pen: ${parts.join(' + ')} along the ${close ? 'closed' : 'open'} ${penMode === 'straight' ? 'path' : 'curve'} — keep clicking for another, N edits its handles, V to select`)
  }, [penOut, penMode, penPath, stonesAlongPath, curSize, activeLayerId, pushUndo, nextEl])
  // Leaving the pen with a path in progress FINISHES it. Switching tools used
  // to throw the unfinished path away — press N to edit the curve you just
  // drew, before Enter, and it vanished.
  const finishPenRef = useRef(finishPen)
  finishPenRef.current = finishPen
  const toolRef = useRef(tool)
  toolRef.current = tool
  // ⌘ HELD = the selection arrow, Illustrator-style (Doc, 2026-12-01).
  // Spring-loaded: remember the tool, show select while the key is down,
  // restore on release. setTool directly, NOT switchTool — a held ⌘ must
  // not finish or discard a pen path in progress.
  const cmdPrevToolRef = useRef<Tool | null>(null)
  // Illustrator's tool letters. V/A/N keep StoneCut's own meanings (A is
  // Add-a-hole here, N edits nodes); P and D are pen and freehand.
  const TOOL_KEYS: Record<string, Tool> = { v: 'select', a: 'add', n: 'node', p: 'pen', d: 'draw' }
  const springRef = useRef<{ key: string; from: Tool; at: number } | null>(null)
  const switchTool = useCallback((t: Tool) => {
    if (toolRef.current === 'pen' && t !== 'pen' && penPtsRef.current.length >= 2) finishPenRef.current(false)
    setTool(t)
  }, [])

  // STONES ONTO DRAWN LINES AND SHAPES. The pen, the Shapes panel and an
  // imported SVG all make cut-line objects; this puts stones on the ones that
  // are selected, after the fact, without redrawing them. 'bead' threads one
  // stone every pitch along each line the way the pen does (open or closed);
  // the other modes treat the closed lines as a shape and run the same
  // outline / fill engine that text and the Shapes panel use, so the result
  // is a real element that resizes and re-stones like any other design.
  // Re-thread beaded stones at the CURRENT stone size and Spacing. Spacing is
  // baked in when stones are placed, so changing the chips afterwards used to
  // mean undo-and-bead-again; this re-runs the same placement over the stored
  // path instead. Only beaded elements can do this — text and image designs
  // regenerate through their own recipe.
  const respaceSelected = useCallback((quiet = false) => {
    const els = new Set<number>()
    for (const i of selection) { const st = stonesRef.current[i]; if (st?.el != null) els.add(st.el) }
    const targets = [...els].filter((e) => beads[e])
    // Designs with a stored recipe — text, image, shapes, a vector stoned as
    // an outline — re-stone from their contours. Deliberately NOT through
    // regenElement's `fit`, which solves for a scale that makes the new stone
    // footprint match the old box: at a coarse pitch that solve ran away and
    // scattered a design across the board. Here the artwork geometry is held
    // fixed and only the stone placement changes, pinned by the old bounding
    // box's top-left so the design does not wander.
    const recipes = [...els].filter((e) => !beads[e] && elementsRef.current[e])
    if (!targets.length && !recipes.length) {
      // `quiet` is the Spacing-field path: nothing selected is the normal
      // case there, and a scolding status line on every keystroke is noise
      if (!quiet) setStatus(els.size
        ? 'Those stones have no stored path or recipe — they were placed one at a time, or made before this was added'
        : 'Select the stones you want re-spaced first')
      return
    }
    // Where each design sits NOW, as a centre. Pinning the min corner instead
    // moved the design: a re-stoned outline does not start at the same corner
    // (a coarser pitch drops the stone that was furthest out), so the corner
    // is not a fixed point. The centre is.
    const anchor = new Map<number, { x: number; y: number; n: number }>()
    for (const st of stonesRef.current) {
      if (st.el == null) continue
      const a = anchor.get(st.el)
      if (!a) anchor.set(st.el, { x: st.x, y: st.y, n: 1 })
      else { a.x += st.x; a.y += st.y; a.n++ }
    }
    for (const a of anchor.values()) { a.x /= a.n; a.y /= a.n }
    pushUndo(stonesRef.current)
    const hit = new Set([...targets, ...recipes])
    const kept = stonesRef.current.filter((st) => st.el == null || !hit.has(st.el))
    const fresh: Stone[] = []
    for (const e of targets) {
      const rec = beads[e]
      const lay = layerOf(stonesRef.current.find((st) => st.el === e) ?? { lay: activeLayerId })
      rec.contours.forEach((c, k) => {
        for (const q of stonesAlongPath(c, rec.closed[k] ?? false))
          fresh.push({ x: q.x, y: q.y, size: curSize, layer: 'outline', el: e, lay })
      })
    }
    // outline / fill / both follows the panel when the three sources agree,
    // so picking a mode with a design selected RE-MAKES it that way rather
    // than only governing the next thing placed
    const modeNow = new Map<number, StoneMode>()
    for (const e of recipes) {
      const r = elementsRef.current[e]
      const mode = stoneMode ?? r.mode
      if (mode !== r.mode) modeNow.set(e, mode)
      const L = layerFor(stonesRef.current.find((st) => st.el === e) ?? { lay: activeLayerId })
      const scaled = r.contours.map((c) => c.map((q) => ({ x: q.x * r.sx, y: q.y * r.sy })))
      const made = contoursToStones(scaled, mode, r.wholeWord, L)
      const a = anchor.get(e)
      if (!made.length || !a) continue
      let cx = 0, cy = 0
      for (const p of made) { cx += p.x; cy += p.y }
      const dx = a.x - cx / made.length, dy = a.y - cy / made.length
      for (const p of made)
        fresh.push({ x: p.x + dx, y: p.y + dy, size: p.size ?? L.size, color: p.color, layer: p.layer ?? 'outline', el: e, lay: L.id })
    }
    if (modeNow.size) {
      const withMode = { ...elementsRef.current }
      for (const [e, mode] of modeNow) withMode[e] = { ...withMode[e], mode }
      elementsRef.current = withMode
      setElements(withMode)
    }
    const was = stonesRef.current.length - kept.length
    const next = [...kept, ...fresh]
    stonesRef.current = next
    setStones(next)
    setSelection(new Set(fresh.map((_, i) => kept.length + i)))
    const what = [
      targets.length ? `${targets.length} beaded line${targets.length === 1 ? '' : 's'}` : '',
      recipes.length ? `${recipes.length} design${recipes.length === 1 ? '' : 's'}` : '',
    ].filter(Boolean).join(' + ')
    setStatus(`Re-spaced ${what}: ${was} stones → ${fresh.length} at ${curSize}`)
  }, [selection, beads, curSize, activeLayerId, stonesAlongPath, pushUndo, layerFor, contoursToStones, stoneMode])

  // Spacing applies to the SELECTION when there is one. Changing the mm field
  // or a Dense/Standard/Open chip used to affect only the next placement,
  // which meant tuning a finished design was undo-and-bead-again. Debounced,
  // so dragging a chip run or typing "1.25" is one re-space, not four.
  const respaceRef = useRef(respaceSelected)
  useEffect(() => { respaceRef.current = respaceSelected })
  const spacingSettled = useRef(false)
  useEffect(() => {
    if (!spacingSettled.current) { spacingSettled.current = true; return } // mount
    // SELECTION PRECEDENCE: with a cut-line object selected the panel is
    // configuring THAT selection — a leftover stone selection must not be
    // re-spaced underneath it (a stale index set re-spaced BLESSED! while
    // Unfinished was the selected line).
    if (selVecsRef.current.size) return
    const t = window.setTimeout(() => respaceRef.current(true), 350)
    return () => window.clearTimeout(t)
    // every STONES/FILL control that changes placement, not just spacing:
    // with stones selected the panel is their master control
  }, [gap, fillGap, fillStyle, outlineDesign, outlineStyle, uniformRhythm, textMode, imgMode, shapeMode])

  // Try every catalogue stone against the actual design and report what each
  // one would do. The fill is not a lattice stamped over the shape — it reads
  // the distance field pocket by pocket — so whether a stone "fits" a design
  // cannot be computed from its diameter alone. The honest way to answer is
  // to place it and look: bareFrac is the fraction of material left more than
  // a beat from any stone, and 'partspine' stones are strokes too narrow to
  // outline that fell back to a centre line. Both come straight from the
  // placement run.
  const [sizeAdvice, setSizeAdvice] = useState<{ size: string; stones: number; bare: number; spine: number }[] | null>(null)
  const suggestStoneSize = useCallback(() => {
    const els = new Set<number>()
    for (const i of selection) { const el = stonesRef.current[i]?.el; if (el != null) els.add(el) }
    const pool = [...(els.size ? els : new Set(Object.keys(elementsRef.current).map(Number)))]
      .filter((e) => elementsRef.current[e])
    if (!pool.length) { setStatus('Select a stoned design first — text, a traced image, or a shape'); return }
    const rows: { size: string; stones: number; bare: number; spine: number }[] = []
    for (const key of Object.keys(sizes)) {
      let stones = 0, bare = 0, spine = 0, runs = 0
      for (const e of pool) {
        const r = elementsRef.current[e]
        const L: Layer = { ...activeLayer, size: key, fillSize: key }
        const scaled = r.contours.map((c) => c.map((q) => ({ x: q.x * r.sx, y: q.y * r.sy })))
        debugStones.length = 0
        const made = contoursToStones(scaled, r.mode, r.wholeWord, L)
        stones += made.length
        bare += bareFrac
        spine += debugStones.filter((d) => d.cat === 'partspine').length / Math.max(1, made.length)
        runs++
      }
      if (stones) rows.push({ size: key, stones, bare: bare / runs, spine: spine / runs })
    }
    if (!rows.length) { setStatus('No stone in the catalogue can render this design — it is too small'); return }
    setSizeAdvice(rows)
    // The pick: the BIGGEST stone that still renders the design. Bigger means
    // fewer stones to set, a faster cut and more sparkle per stone; the limit
    // is coverage, not taste.
    const good = rows.filter((r) => r.bare <= 0.05 && r.spine <= 0.02)
    const best = (good.length ? good : rows).sort((a, b) => (sizes[b.size].holeMm - sizes[a.size].holeMm))[0]
    setStatus(`${best.size} is the largest stone this design still renders — ${best.stones} stones, ${Math.round(best.bare * 100)}% bare. Full comparison in the Stones panel.`)
  }, [selection, sizes, activeLayer, contoursToStones])

  // Resize EVERYTHING selected — stones from any number of elements, beads,
  // loose stones and cut lines together. The handle-drag resize only exists
  // for a single recipe element, so a whole multi-part design (a beaded
  // outline plus its fills) had no resize at all. Scales positions about the
  // selection's corner and keeps the stored geometry honest: bead contours
  // and recipe sx/sy scale too, so Re-space at the new size re-stones with
  // legal spacing instead of remembering the old footprint.
  const resizeWholeSelection = useCallback(() => {
    const stonesSel = [...selection]
    if (!stonesSel.length && !selVecs.size) { setStatus('Select something to resize first'); return }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const i of stonesSel) { const st = stonesRef.current[i]; if (st) { minX = Math.min(minX, st.x); minY = Math.min(minY, st.y); maxX = Math.max(maxX, st.x); maxY = Math.max(maxY, st.y) } }
    for (const v of vectors) if (selVecs.has(v.id)) { const b = vecBox(v); minX = Math.min(minX, b.minX); minY = Math.min(minY, b.minY); maxX = Math.max(maxX, b.maxX); maxY = Math.max(maxY, b.maxY) }
    const w0 = maxX - minX
    if (!isFinite(w0) || w0 <= 0) { setStatus('Nothing measurable selected'); return }
    const raw = window.prompt(`Selection is ${w0.toFixed(0)} mm wide — new width in mm:`, w0.toFixed(0))
    const newW = raw == null ? NaN : +raw
    if (!Number.isFinite(newW) || newW < 5) { if (raw != null) setStatus('Enter a width of at least 5 mm'); return }
    const f = newW / w0
    pushUndo(stonesRef.current)
    const selSet = new Set(stonesSel)
    // which elements are selected WHOLE — their stored geometry scales too
    const counts = new Map<number, number>(), picked = new Map<number, number>()
    for (const st of stonesRef.current) if (st.el != null) counts.set(st.el, (counts.get(st.el) ?? 0) + 1)
    for (const i of stonesSel) { const el = stonesRef.current[i]?.el; if (el != null) picked.set(el, (picked.get(el) ?? 0) + 1) }
    const whole = new Set([...picked].filter(([el, n]) => n === counts.get(el)).map(([el]) => el))
    const next = stonesRef.current.map((st, i) => selSet.has(i)
      ? { ...st, x: minX + (st.x - minX) * f, y: minY + (st.y - minY) * f }
      : st)
    stonesRef.current = next
    setStones(next)
    if (selVecs.size) setVectors((prev) => prev.map((v) => selVecs.has(v.id)
      ? { ...v, x: minX + (v.x - minX) * f, y: minY + (v.y - minY) * f, s: v.s * f }
      : v))
    setBeads((prev) => {
      let changed = false
      const out = { ...prev }
      for (const el of whole) {
        const b = out[el]
        if (!b) continue
        out[el] = { ...b, contours: b.contours.map((c) => c.map((q) => ({ x: minX + (q.x - minX) * f, y: minY + (q.y - minY) * f }))) }
        changed = true
      }
      return changed ? out : prev
    })
    {
      let changed = false
      const out = { ...elementsRef.current }
      for (const el of whole) {
        const r = out[el]
        if (!r) continue
        out[el] = { ...r, sx: r.sx * f, sy: r.sy * f }
        changed = true
      }
      if (changed) { elementsRef.current = out; setElements(out) }
    }
    setStatus(`Resized to ${newW.toFixed(0)} mm wide (×${f.toFixed(2)}). Spacing scaled with it — Re-space puts it back at the panel's pitch.`)
  }, [selection, selVecs, vectors, pushUndo])

  const stoneSelectedVectors = useCallback((mode: 'bead' | StoneMode) => {
    const picked = vectors.filter((v) => selVecs.has(v.id))
    if (!picked.length) { setStatus('Select a line or shape on the board first (click it, or pick it in Vector cut)'); return }
    const isClosed = (p: Pt[]) => p.length > 2 && Math.hypot(p[0].x - p[p.length - 1].x, p[0].y - p[p.length - 1].y) < 0.3
    if (mode === 'bead') {
      pushUndo(stonesRef.current)
      const fresh: Stone[] = []
      const el = nextEl()
      const recContours: Pt[][] = []
      const recClosed: boolean[] = []
      for (const v of picked) for (const path of vecPaths(v)) {
        const closed = isClosed(path)
        const pts = closed ? path.slice(0, -1) : path
        recContours.push(pts.map((q) => ({ x: q.x, y: q.y }))); recClosed.push(closed)
        for (const q of stonesAlongPath(pts, closed)) fresh.push({ x: q.x, y: q.y, size: curSize, layer: 'outline', el, lay: activeLayerId })
      }
      if (!fresh.length) { setStatus('Nothing to bead — the selected lines are too short for a stone'); return }
      const first = stonesRef.current.length
      const next = [...stonesRef.current, ...fresh]
      stonesRef.current = next
      setStones(next)
      // remember the path so Edit → Re-space can re-thread these stones
      setBeads((prev) => ({ ...prev, [el]: { contours: recContours, closed: recClosed } }))
      setSelection(new Set(fresh.map((_, i) => first + i)))
      setSelVecs(new Set())
      setStatus(`${fresh.length} stones beaded along ${picked.length} line${picked.length === 1 ? '' : 's'} at ${curSize} — the cut line stays; Remove it in Vector cut if the template should be holes only`)
      return
    }
    const paths = picked.flatMap(vecPaths)
    // EVERY object on the board stones the same way. An open path is run
    // back to its own start so it encloses a region, exactly as a drawing
    // program fills an unclosed path — refusing the whole selection
    // instead meant outline/fill worked on a traced logo and not on
    // anything drawn by hand, pulled off a trace by Ungroup, or left open
    // by a node edit. Holes and counters still read as holes: the fill
    // rule in rasterizeContours decides that from nesting, not from which
    // object a contour arrived in.
    let reopened = 0
    const closedPaths: Pt[][] = []
    for (const p of paths) {
      if (p.length < 3) continue // a dot or a single segment encloses nothing
      if (isClosed(p)) { closedPaths.push(p); continue }
      reopened++
      closedPaths.push([...p, { x: p[0].x, y: p[0].y }])
    }
    if (!closedPaths.length) { setStatus('Nothing to stone — the selected objects have no shape to them. Draw or trace something first.'); return }
    let minX = Infinity, minY = Infinity
    for (const c of closedPaths) for (const q of c) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y) }
    const contours = closedPaths.map((c) => c.map((q) => ({ x: q.x - minX, y: q.y - minY })))
    const pts = contoursToStones(contours, mode)
    if (!pts.length) { setStatus(`Nothing fit at ${mode === 'fill' ? sizes[activeLayer.fillSize] ? activeLayer.fillSize : 'this size' : activeLayer.size} — enlarge the shape, pick a smaller stone, or tighten the spacing`); return }
    pushUndo(stonesRef.current)
    const first = stones.length
    addGenerated(pts.map((p) => ({ ...p, x: p.x + minX - previewOffX })), minY, { contours, mode, wholeWord: true })
    setSelection(new Set(pts.map((_, i) => first + i)))
    setSelVecs(new Set())
    setStatus(`Added ${pts.length} stones from ${closedPaths.length} shape${closedPaths.length === 1 ? '' : 's'} (${mode === 'both' ? 'outline + fill' : mode})${reopened ? ` — ${reopened} open line${reopened === 1 ? '' : 's'} closed to make a shape` : ''}. The cut line stays; Remove it in Vector cut if the template should be holes only`)
  }, [vectors, selVecs, stonesAlongPath, curSize, activeLayer, sizes, activeLayerId, pushUndo, nextEl, contoursToStones, stones.length, addGenerated, previewOffX])

  // ---------- long press = right-click, for tablets ----------
  // Select tool ONLY: in draw/pen/node a held stylus is the start of a
  // stroke, not a menu. The press fires while the contact is still down, so
  // the pending drag has to be torn down WITHOUT committing — otherwise a
  // long press on empty board leaves a marquee, or drops a stone in add mode.
  const LONG_PRESS_MS = 500
  const LONG_PRESS_SLOP = 10 // screen px; a finger never holds perfectly still
  const ctxGuardRef = useRef(0)
  const openCtxRef = useRef<(x: number, y: number) => void>(() => {})
  const longPressRef = useRef<{ timer: number; x: number; y: number } | null>(null)
  const cancelLongPress = useCallback(() => {
    if (longPressRef.current) { window.clearTimeout(longPressRef.current.timer); longPressRef.current = null }
  }, [])
  const cancelCanvasGesture = useCallback(() => {
    drag.current = null
    vecDrag.current = null
    vecResize.current = null
    rotRef.current = null
    snapRef.current = null
    setSnapLines((prev) => (prev.x != null || prev.y != null ? {} : prev))
    const rz = resizeRef.current
    if (rz?.timer != null) window.clearTimeout(rz.timer)
    resizeRef.current = null
    setResizeBox(null)
    marqueeRef.current = null
    setMarquee(null)
    if (svgRef.current) svgRef.current.style.cursor = ''
  }, [])
  const armLongPress = useCallback((e: React.PointerEvent) => {
    cancelLongPress()
    if (kindOf(e) === 'mouse') return // a mouse already has a real right-click
    const { clientX, clientY } = e
    const timer = window.setTimeout(() => {
      longPressRef.current = null
      cancelCanvasGesture()
      // The finger is still down: its pointerup and the synthetic mousedown
      // that follows would both close the menu immediately.
      ctxGuardRef.current = performance.now() + 450
      openCtxRef.current(clientX, clientY)
    }, LONG_PRESS_MS)
    longPressRef.current = { timer, x: clientX, y: clientY }
  }, [cancelLongPress, cancelCanvasGesture])

  const onCanvasDown = useCallback(
    (e: React.PointerEvent) => {
      // button 0 is the left mouse button AND the only button a pen tip or a
      // fingertip ever reports, so this still admits every touch and stylus
      // contact while keeping right/middle clicks out.
      if (e.button !== 0) return
      noteInputKind(e)
      // Armed before the touch-navigation bail-out below, so a one-finger
      // long press still opens the menu when fingers are set to pan.
      if (tool === 'select') armLongPress(e)
      else cancelLongPress()
      // Fingers navigate rather than draw whenever the gesture layer has
      // claimed them (two down, or one with finger-drawing off). It owns
      // pan/zoom; letting the drawing path also see those contacts is what
      // makes a canvas place a stray stone every time you pinch.
      if (kindOf(e) === 'touch' && touchNavigates()) return
      // Keep receiving moves after the pointer leaves the SVG — without
      // capture, dragging a stone past the edge of the board silently drops
      // the drag, and on touch the browser can retarget mid-stroke.
      try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* capture is best-effort */ }
      e.preventDefault() // no text selection / native drag while moving stones
      // preventDefault also suppresses the browser's native focus transfer,
      // so a sidebar field could KEEP keyboard focus after a canvas click —
      // the user selects a design, presses Delete, and the keystroke edits
      // the Team Names box instead. Selecting on canvas reclaims the keys.
      const ae = document.activeElement as HTMLElement | null
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT')) ae.blur()
      const p = toMm(e)
      if (tool === 'draw') {
        shiftAnchorRef.current = null
        strokeRef.current = [p]
        setStroke([p])
        return
      }
      if (tool === 'pen') {
        const first = penPtsRef.current[0]
        if (first && penPtsRef.current.length > 2 && Math.hypot(p.x - first.x, p.y - first.y) < Math.max(2, (8 * slopScale[inputKind.current]) / zoom)) {
          finishPen(true) // clicking back on the start closes the loop
          return
        }
        // Shift constrains the new segment to horizontal, vertical or 45°
        // from the previous point, like every other drawing program.
        const last = penPtsRef.current[penPtsRef.current.length - 1]
        let q = p
        if (e.shiftKey && last) {
          const len = Math.hypot(p.x - last.x, p.y - last.y)
          const ang = Math.round(Math.atan2(p.y - last.y, p.x - last.x) / (Math.PI / 4)) * (Math.PI / 4)
          q = { ...p, x: last.x + Math.cos(ang) * len, y: last.y + Math.sin(ang) * len }
        }
        const next = [...penPtsRef.current, anchorAt(q)]
        penPtsRef.current = next
        setPenPts(next)
        // Bézier: keep the button down and drag to pull the handles out
        if (penMode === 'bezier') penDragRef.current = { idx: next.length - 1, p0: q }
        return
      }
      if (tool === 'node') {
        const slopN = Math.max(0.5, (8 * slopScale[inputKind.current]) / zoom)
        if (nodeVec?.bez) {
          const v = nodeVec
          const bz: BezPath[] = nodeVec.bez
          const bd = (q: Pt) => Math.hypot(q.x * v.s + v.x - p.x, q.y * v.s + v.y - p.y)
          const total = bz.reduce((n, pp) => n + pp.a.length, 0)
          // handles sit on top of anchors, so they win a tie; past 600
          // anchors only the selected ones show handles (see the renderer)
          let hit = null as { pi: number; ai: number; kind: 'anchor' | 'hi' | 'ho' } | null
          let hd = slopN
          bz.forEach((pp, pi) => pp.a.forEach((a, ai) => {
            if (total > 600 && !nodeSelRef.current.has(`${pi}:${ai}`)) return
            if (hasHandle(a, a.hi)) { const d = bd(a.hi); if (d < hd) { hd = d; hit = { pi, ai, kind: 'hi' } } }
            if (hasHandle(a, a.ho)) { const d = bd(a.ho); if (d < hd) { hd = d; hit = { pi, ai, kind: 'ho' } } }
          }))
          if (!hit) {
            hd = slopN
            bz.forEach((pp, pi) => pp.a.forEach((a, ai) => { const d = bd(a); if (d < hd) { hd = d; hit = { pi, ai, kind: 'anchor' } } }))
          }
          if (hit) {
            const { pi, ai, kind } = hit
            const key = `${pi}:${ai}`
            if (kind === 'anchor' && e.shiftKey) {
              setNodeSel((prev) => { const n = new Set(prev); if (n.has(key)) n.delete(key); else n.add(key); return n })
              return
            }
            const keys = kind === 'anchor' && nodeSelRef.current.has(key) ? nodeSelRef.current : new Set([key])
            setNodeSel(keys)
            nodeDrag.current = { vecId: v.id, p0: p, orig: v, kind, pi, ai, keys, moved: false, alt: e.altKey }
            if (svgRef.current) svgRef.current.style.cursor = 'grabbing'
            return
          }
        }
        // no vertex under the cursor: pick which object to node-edit
        let bestV: number | null = null
        let bestD = slopN + 0.3
        for (const vv of vectors) {
          if (!layerOpen(vv)) continue
          const d = distToPaths(vecPaths(vv), p)
          if (d < bestD) { bestD = d; bestV = vv.id }
        }
        setSelection(new Set())
        setSelVecs(bestV != null ? new Set([bestV]) : new Set())
        return
      }
      // Add mode gets NO hit slop: dense fills sit closer together than any
      // slop, so with slop every click in a gap "hit" a neighbour and erased
      // it — adding a hole between stones was impossible.
      const rot = hitRotateHandle(p)
      if (rot) {
        pushUndo(stonesRef.current)
        const center = { x: (rot.box.minX + rot.box.maxX) / 2, y: (rot.box.minY + rot.box.maxY) / 2 }
        rotRef.current = { kind: rot.kind, center, start: Math.atan2(p.y - center.y, p.x - center.x), origV: vectors.map((v) => ({ ...v })), origS: stonesRef.current }
        if (svgRef.current) svgRef.current.style.cursor = 'grabbing'
        return
      }
      const handle = hitHandle(p)
      if (handle && selectedEl != null && selBox) {
        const r = elementsRef.current[selectedEl]
        pushUndo(stonesRef.current)
        resizeRef.current = { el: selectedEl, handle, box: selBox, sx0: r.sx, sy0: r.sy, fx: 1, fy: 1, timer: null }
        setResizeBox(selBox)
        if (svgRef.current) svgRef.current.style.cursor = handleCursor(handle)
        return
      }
      const vHandle = hitVecHandle(p)
      if (vHandle && selVecs.size && vecSelBox) {
        pushUndo(stonesRef.current)
        vecResize.current = { handle: vHandle, box: vecSelBox, orig: vectors.map((v) => ({ ...v })), moved: false }
        if (svgRef.current) svgRef.current.style.cursor = handleCursor(vHandle)
        return
      }
      const slop = tool === 'add' ? 0 : Math.max(0.5, slopPx() / zoom)
      const hit = pickStone(p, slop)
      if (tool === 'add') {
        if (hit === -1) {
          // "auto" matches whatever field the click lands in: a click inside
          // the fill picks up the fill stone's size and colour, a click along
          // the outline picks up the outline stone's — manual repairs blend in
          // instead of dropping an outline-sized stone into an SS6 fill
          let size = addSize === 'auto' ? curSize : addSize
          let color: string | undefined
          let layer: 'outline' | 'fill' = 'outline'
          if (stones.length) {
            // Nearest stone PER LAYER, outline favoured: a click in a gap ON
            // the outline ring is closer to the fill stone just inside it
            // than to its outline neighbours along the ring, so a plain
            // nearest-stone match painted outline repairs in fill colour.
            let bo = -1
            let boD = 15
            let bf = -1
            let bfD = 15
            for (let i = 0; i < stones.length; i++) {
              if (!layerOpen(stones[i])) continue // never blend into a hidden/locked layer
              const d = Math.hypot(stones[i].x - p.x, stones[i].y - p.y)
              if ((stones[i].layer ?? 'outline') === 'fill') {
                if (d < bfD) { bfD = d; bf = i }
              } else if (d < boD) { boD = d; bo = i }
            }
            // a forced field only blends with ITS OWN kind of neighbour
            const best = addField === 'outline' ? bo
              : addField === 'fill' ? bf
              : bo >= 0 && (bf < 0 || boD <= bfD + 3) ? bo : bf
            let el: number | undefined
            if (best >= 0) {
              // blend in with the field being clicked into: layer, colour and
              // element always follow the neighbour; size only in Auto
              layer = stones[best].layer ?? 'outline'
              color = stones[best].color
              el = stones[best].el
              if (addSize === 'auto') size = stones[best].size
            }
            if (addField !== 'auto') {
              layer = addField
              // no same-field neighbour: take the active layer's own values
              if (best < 0) {
                color = addField === 'fill' ? activeLayer.fillColor : activeLayer.color
                if (addSize === 'auto') size = addField === 'fill' ? activeLayer.fillSize : activeLayer.size
              }
            }
            mutate((prev) => [...prev, { x: p.x, y: p.y, size, color, layer, el, lay: best >= 0 ? layerOf(stones[best]) : activeLayerId }])
            return
          }
          if (addField === 'fill') { layer = 'fill'; color = activeLayer.fillColor; if (addSize === 'auto') size = activeLayer.fillSize }
          mutate((prev) => [...prev, { x: p.x, y: p.y, size, color, layer, lay: activeLayerId }])
        }
        else mutate((prev) => prev.filter((_, i) => i !== hit)) // click existing stone in add mode = remove
        return
      }
      if (hit === -1) {
        // a vector cut line under the cursor? nearest one within the slop
        let bestV: number | null = null
        let bestD = slop + 0.3
        for (const v of vectors) {
          if (!layerOpen(v)) continue
          const d = distToPaths(vecPaths(v), p)
          if (d < bestD) { bestD = d; bestV = v.id }
        }
        if (bestV != null) {
          // Shift-click adds the line to whatever is selected, holes included;
          // pressing on a line that is already selected drags the lot. Only a
          // plain click on a new line starts a fresh, lines-only selection.
          const keepStones = e.shiftKey || selVecs.has(bestV)
          if (!keepStones) setSelection(new Set())
          let ids: number[]
          if (e.shiftKey) {
            const n = new Set(selVecs)
            if (n.has(bestV)) n.delete(bestV); else n.add(bestV)
            setSelVecs(n)
            ids = [...n]
          } else if (selVecs.has(bestV)) {
            ids = [...selVecs] // drag moves the whole selection
          } else {
            setSelVecs(new Set([bestV]))
            ids = [bestV]
          }
          vecDrag.current = { ids, startX: p.x, startY: p.y, moved: false, orig: vectors.map((v) => ({ ...v })), stoneIds: keepStones ? new Set(selection) : new Set(), stones0: stonesRef.current }
          if (svgRef.current) svgRef.current.style.cursor = 'grabbing'
          return
        }
        // a live preview under the cursor drags to reposition before Add —
        // it isn't a selectable object yet (it regenerates on every settings
        // change), but WHERE it lands is the user's call
        const pvPts: { x: number; y: number }[] | null =
          (previewLive && previewStones?.length ? previewStones : null)
          ?? imagePreview
          ?? (previewLive && textPreview ? textPreview.contours.flat() : null)
        if (pvPts?.length) {
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
          for (const q of pvPts) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y) }
          const px = p.x - previewOffX, py = p.y - previewOffsetY
          if (px >= minX - 3 && px <= maxX + 3 && py >= minY - 3 && py <= maxY + 3) {
            if (previewBaseY == null) setPreviewBaseY(previewOffsetY) // pin: drag is absolute
            previewDragRef.current = { x: p.x, y: p.y }
            if (svgRef.current) svgRef.current.style.cursor = 'grabbing'
            return
          }
        }
        // Not on a stone or a cut line, but inside an object's footprint —
        // the hollow of an O, the gap between the rows of a fill. Treat it as
        // a click on that object: marquee-dragging from empty board still
        // works, it just has to start on actually empty board.
        if (!e.altKey) {
          const areaEl = pickElementArea(p)
          if (areaEl != null) {
            const picked = stonesOfEl(areaEl)
            const keepVecs = e.shiftKey || (picked.size > 0 && [...picked].every((i) => selection.has(i)))
            if (!keepVecs) setSelVecs(new Set())
            setSelection((prev) => {
              if (e.shiftKey) {
                const next = new Set(prev)
                const already = [...picked].every((i) => next.has(i))
                for (const i of picked) if (already) next.delete(i); else next.add(i)
                return next
              }
              return picked
            })
            const anchor = [...picked][0]
            if (anchor != null) {
              const L = layerOf(stonesRef.current[anchor])
              if (L !== activeLayerId) setActiveLayerId(L)
            }
            drag.current = { startX: p.x, startY: p.y, moved: false, orig: stones, vecIds: keepVecs ? [...selVecs] : [], vecs0: vectors.map((v) => ({ ...v })) }
            if (svgRef.current) svgRef.current.style.cursor = 'grabbing'
            return
          }
        }
        if (!e.shiftKey) { setSelVecs(new Set()); setSelection(new Set()) }
        marqueeRef.current = { x0: p.x, y0: p.y, x1: p.x, y1: p.y, additive: e.shiftKey }
        return
      }
      // Shift-click adds to a selection that may hold cut lines; pressing on a
      // hole that is already selected drags everything selected with it.
      const keepVecs = e.shiftKey || selection.has(hit)
      if (!keepVecs) setSelVecs(new Set())
      // Click selects the whole object the stone belongs to; Alt-click drills
      // in to the single stone (for hand repairs). Loose stones have no
      // element, so they always pick alone.
      const hitEl = e.altKey ? null : stones[hit].el
      const picked = hitEl != null ? stonesOfEl(hitEl) : new Set([hit])
      setSelection((prev) => {
        if (e.shiftKey) {
          const next = new Set(prev)
          const already = [...picked].every((i) => next.has(i))
          for (const i of picked) if (already) next.delete(i); else next.add(i)
          return next
        }
        if (prev.has(hit)) return new Set(prev) // keep a multi-selection to drag it
        return picked
      })
      if (hitEl != null) {
        const L = layerOf(stones[hit])
        if (L !== activeLayerId) setActiveLayerId(L)
      }
      drag.current = { startX: p.x, startY: p.y, moved: false, orig: stones, vecIds: keepVecs ? [...selVecs] : [], vecs0: vectors.map((v) => ({ ...v })) }
      if (svgRef.current) svgRef.current.style.cursor = 'grabbing'
    },
    [toMm, stones, vectors, selVecs, tool, curSize, activeLayerId, activeLayer, layerOpen, addSize, addField, mutate, pickStone, stonesOfEl, pickElementArea, zoom, hitHandle, hitVecHandle, hitRotateHandle, vecSelBox, selectedEl, selBox, pushUndo, nodeVec, finishPen, penMode, previewLive, previewStones, imagePreview, textPreview, previewOffX, previewOffsetY, previewBaseY, slopPx, touchNavigates, noteInputKind])
  const vecDrag = useRef<{ ids: number[]; startX: number; startY: number; moved: boolean; orig: VecItem[]; stoneIds: Set<number>; stones0: Stone[] } | null>(null)


  // The actual move logic. Called at most once per animation frame — raw
  // mousemove arrives faster than a heavy frame can render (a 5k-point
  // traced mascot paints ~200ms), and processing every event queued the
  // backlog into a freeze. onCanvasMove below coalesces to the latest.
  const processCanvasMove = useCallback(
    (e: { clientX: number; clientY: number; altKey: boolean; shiftKey: boolean }) => {
      ;(window as unknown as Record<string, unknown>).__mvDbg = ((window as unknown as Record<string, number>).__mvDbg ?? 0) + 1
      // A stroke in progress owns the pointer outright — checked before every
      // other drag so nothing else can claim the move mid-stroke.
      if (strokeRef.current) { strokePush(toMm(e), { shift: e.shiftKey, smooth: e.altKey }); return }
      const pd = previewDragRef.current
      if (pd) {
        const p = toMm(e)
        setPreviewOffX((v) => v + (p.x - pd.x))
        setPreviewBaseY((v) => (v ?? 10) + (p.y - pd.y))
        previewDragRef.current = { x: p.x, y: p.y }
        return
      }
      const penD = penDragRef.current
      if (penD) {
        const p = toMm(e)
        if (Math.hypot(p.x - penD.p0.x, p.y - penD.p0.y) * zoom < 3) return
        setPenPts((prev) => prev.map((a, i) => (i === penD.idx ? { ...a, ho: p, hi: { x: 2 * a.x - p.x, y: 2 * a.y - p.y }, smooth: true } : a)))
        return
      }
      const nd = nodeDrag.current
      if (nd) {
        const p = toMm(e)
        const dx = p.x - nd.p0.x, dy = p.y - nd.p0.y
        if (!nd.moved && Math.hypot(dx, dy) * zoom < 3) return
        if (!nd.moved) { nd.moved = true; pushUndo(stonesRef.current) }
        const o = nd.orig
        const ob = o.bez ?? o.base.map(polylineToBez)
        const sx = dx / o.s, sy = dy / o.s
        const bez: BezPath[] = ob.map((pp, pi) => ({ closed: pp.closed, a: pp.a.map((a, ai) => {
          if (nd.kind === 'anchor') {
            if (!nd.keys.has(`${pi}:${ai}`)) return a
            return { ...a, x: a.x + sx, y: a.y + sy, hi: { x: a.hi.x + sx, y: a.hi.y + sy }, ho: { x: a.ho.x + sx, y: a.ho.y + sy } }
          }
          if (pi !== nd.pi || ai !== nd.ai) return a
          // one handle: a smooth anchor swings the opposite handle to stay in
          // line (its own length kept); Alt breaks the pair into a corner
          const moved = nd.kind === 'hi' ? { x: a.hi.x + sx, y: a.hi.y + sy } : { x: a.ho.x + sx, y: a.ho.y + sy }
          const other = nd.kind === 'hi' ? a.ho : a.hi
          const smooth = a.smooth && !(e.altKey || nd.alt)
          let otherNew = other
          if (smooth) {
            const len = Math.hypot(other.x - a.x, other.y - a.y)
            const d = Math.hypot(moved.x - a.x, moved.y - a.y)
            if (d > 1e-6) otherNew = { x: a.x - ((moved.x - a.x) / d) * len, y: a.y - ((moved.y - a.y) / d) * len }
          }
          return nd.kind === 'hi' ? { ...a, hi: moved, ho: otherNew, smooth } : { ...a, ho: moved, hi: otherNew, smooth }
        }) }))
        setVectors((prev) => prev.map((v) => (v.id === nd.vecId ? { ...v, bez, base: bezToBase(bez) } : v)))
        return
      }
      if (marqueeRef.current && tool === 'select') {
        const p = toMm(e)
        marqueeRef.current.x1 = p.x
        marqueeRef.current.y1 = p.y
        setMarquee({ x0: marqueeRef.current.x0, y0: marqueeRef.current.y0, x1: p.x, y1: p.y })
        return
      }
      const rz = resizeRef.current
      if (rz) {
        const p = toMm(e)
        const b = rz.box
        const w0 = b.maxX - b.minX, h0 = b.maxY - b.minY
        const ax = rz.handle.includes('w') ? b.maxX : b.minX
        const ay = rz.handle.includes('n') ? b.maxY : b.minY
        const horiz = rz.handle.includes('e') || rz.handle.includes('w')
        const vert = rz.handle.includes('n') || rz.handle.includes('s')
        let fx = horiz ? Math.abs(p.x - ax) / w0 : 1
        let fy = vert ? Math.abs(p.y - ay) / h0 : 1
        // Shift CONSTRAINS proportions (the convention Doc expects from
        // every design app); corners are proportional anyway, side handles
        // stretch one axis unless Shift locks them to uniform. Stretching
        // stays legal — the engine regenerates from the scaled vectors.
        if (horiz && vert) fx = fy = e.shiftKey ? Math.max(fx, fy) : (fx + fy) / 2
        else if (e.shiftKey) fx = fy = horiz ? fx : fy
        fx = Math.max(fx, 5 / w0)
        fy = Math.max(fy, 5 / h0)
        rz.fx = fx; rz.fy = fy
        const w = w0 * fx, h = h0 * fy
        setResizeBox({
          minX: rz.handle.includes('w') ? b.maxX - w : b.minX,
          maxX: rz.handle.includes('w') ? b.maxX : b.minX + w,
          minY: rz.handle.includes('n') ? b.maxY - h : b.minY,
          maxY: rz.handle.includes('n') ? b.maxY : b.minY + h,
        })
        // re-stone live, but not on every pixel of movement
        if (rz.timer != null) window.clearTimeout(rz.timer)
        rz.timer = window.setTimeout(() => {
          rz.timer = null
          regenElement(rz.el, rz.sx0 * rz.fx, rz.sy0 * rz.fy, rz.box, rz.handle)
        }, 90)
        return
      }
      const rt = rotRef.current
      if (rt) {
        const p = toMm(e)
        let delta = Math.atan2(p.y - rt.center.y, p.x - rt.center.x) - rt.start
        if (e.shiftKey) delta = Math.round(delta / (Math.PI / 12)) * (Math.PI / 12)
        if (rt.kind === 'vec') setVectors(rt.origV.map((v) => (selVecs.has(v.id) ? bakeRotateVec(v, rt.center, delta) : v)))
        else setStones(rt.origS.map((st, i) => (selection.has(i) ? { ...st, ...rotatePt(st, rt.center, delta) } : st)))
        setStatus(`Rotate ${((delta * 180) / Math.PI).toFixed(0)}°${e.shiftKey ? '' : ' — hold Shift to snap to 15°'}`)
        return
      }
      const vr = vecResize.current
      if (vr) {
        const p = toMm(e)
        const b = vr.box
        const w0 = b.maxX - b.minX, h0 = b.maxY - b.minY
        const ax = vr.handle.includes('w') ? b.maxX : b.minX
        const ay = vr.handle.includes('n') ? b.maxY : b.minY
        const horiz = vr.handle.includes('e') || vr.handle.includes('w')
        const vert = vr.handle.includes('n') || vr.handle.includes('s')
        // Side handles stretch ONE axis; corners stay proportional, and
        // Shift CONSTRAINS (never frees) — on a side handle it locks the
        // drag to uniform scale. VecItem has a single scale, so the x/y
        // ratio is baked into the base points — recomputed from vr.orig
        // every move, so nothing compounds.
        let fx = horiz ? Math.abs(p.x - ax) / w0 : 1
        let fy = vert ? Math.abs(p.y - ay) / h0 : 1
        if (horiz && vert) fx = fy = e.shiftKey ? Math.max(fx, fy) : (fx + fy) / 2
        else if (e.shiftKey) fx = fy = horiz ? fx : fy
        fx = Math.max(fx, 5 / w0)
        fy = Math.max(fy, 5 / h0)
        const rx = fx / fy
        vr.moved = true
        setVectors(vr.orig.map((v) =>
          selVecs.has(v.id)
            ? {
                ...v,
                s: v.s * fy,
                x: ax + (v.x - ax) * fx,
                y: ay + (v.y - ay) * fy,
                base: rx === 1 ? v.base : v.base.map((pl) => pl.map((q) => ({ x: q.x * rx, y: q.y }))),
                bez: rx === 1 ? v.bez : v.bez && transformBez(v.bez, (q) => ({ x: q.x * rx, y: q.y })),
                baseW: v.baseW * rx,
              }
            : v))
        return
      }
      const vd = vecDrag.current
      if (vd) {
        const p = toMm(e)
        const dx = p.x - vd.startX, dy = p.y - vd.startY
        if (!vd.moved && Math.hypot(dx, dy) * zoom < 3) return
        if (!vd.moved) {
          vd.moved = true
          pushUndo(stonesRef.current)
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
          for (const v of vd.orig) {
            if (!vd.ids.includes(v.id)) continue
            const b = vecBox(v)
            minX = Math.min(minX, b.minX); minY = Math.min(minY, b.minY)
            maxX = Math.max(maxX, b.maxX); maxY = Math.max(maxY, b.maxY)
          }
          for (const i of vd.stoneIds) {
            const st = vd.stones0[i]
            if (!st) continue
            const r = holeOf(st) / 2
            minX = Math.min(minX, st.x - r); minY = Math.min(minY, st.y - r)
            maxX = Math.max(maxX, st.x + r); maxY = Math.max(maxY, st.y + r)
          }
          buildSnapTargets(new Set(vd.ids), vd.stoneIds, { minX, minY, maxX, maxY })
        }
        const { dx: sdx, dy: sdy } = snapMove(dx, dy, e)
        setVectors(vd.orig.map((v) => (vd.ids.includes(v.id) ? { ...v, x: v.x + sdx, y: v.y + sdy } : v)))
        if (vd.stoneIds.size) setStones(vd.stones0.map((s, i) => (vd.stoneIds.has(i) ? { ...s, x: s.x + sdx, y: s.y + sdy } : s)))
        return
      }
      if (!drag.current || tool !== 'select' || selection.size === 0) {
        // hover feedback: a hand over a stone says "this will move", a
        // resize arrow over a handle says "this will resize"
        if (tool === 'select' && svgRef.current && !drag.current) {
          const p = toMm(e)
          const rotH = hitRotateHandle(p)
          const h = rotH ? null : hitHandle(p) ?? hitVecHandle(p)
          const over = !rotH && !h && (pickStone(p, Math.max(0.5, slopPx() / zoom)) >= 0 || pickElementArea(p) != null)
          svgRef.current.style.cursor = rotH ? 'grab' : h ? handleCursor(h) : over ? 'grab' : ''
        }
        return
      }
      const p = toMm(e)
      const dx = p.x - drag.current.startX
      const dy = p.y - drag.current.startY
      // 3 screen px before a click turns into a drag, at any zoom
      if (!drag.current.moved && Math.hypot(dx, dy) * zoom < 3) return
      if (!drag.current.moved) {
        drag.current.moved = true
        pushUndo(drag.current.orig)
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
        for (const i of selection) {
          const st = drag.current.orig[i]
          if (!st) continue
          const r = holeOf(st) / 2
          minX = Math.min(minX, st.x - r); minY = Math.min(minY, st.y - r)
          maxX = Math.max(maxX, st.x + r); maxY = Math.max(maxY, st.y + r)
        }
        for (const v of drag.current.vecs0) {
          if (!drag.current.vecIds.includes(v.id)) continue
          const b = vecBox(v)
          minX = Math.min(minX, b.minX); minY = Math.min(minY, b.minY)
          maxX = Math.max(maxX, b.maxX); maxY = Math.max(maxY, b.maxY)
        }
        buildSnapTargets(new Set(drag.current.vecIds), new Set(selection), { minX, minY, maxX, maxY })
      }
      const orig = drag.current.orig
      const { dx: sdx, dy: sdy } = snapMove(dx, dy, e)
      setStones(orig.map((s, i) => (selection.has(i) ? { ...s, x: s.x + sdx, y: s.y + sdy } : s)))
      const { vecIds, vecs0 } = drag.current
      if (vecIds.length) setVectors(vecs0.map((v) => (vecIds.includes(v.id) ? { ...v, x: v.x + sdx, y: v.y + sdy } : v)))
    },
    [toMm, tool, selection, selVecs, pushUndo, pickStone, pickElementArea, zoom, hitHandle, hitVecHandle, hitRotateHandle, regenElement, holeOf, buildSnapTargets, snapMove, strokePush, slopPx])
  const moveEvtRef = useRef<{ clientX: number; clientY: number; altKey: boolean; shiftKey: boolean } | null>(null)
  const moveRafRef = useRef<number | null>(null)
  const onCanvasMove = useCallback((e: React.PointerEvent) => {
    // Above the touch-navigation bail-out: a one-finger PAN must still kill a
    // pending long press, or panning would fire the context menu.
    const lp = longPressRef.current
    if (lp && Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > LONG_PRESS_SLOP) cancelLongPress()
    if (kindOf(e) === 'touch' && touchNavigates()) return
    // A freehand stroke skips the rAF throttle below and takes every sample.
    //
    // An Apple Pencil reports at up to 240 Hz but the browser only DELIVERS
    // pointermove once per frame, holding the rest; getCoalescedEvents() hands
    // back the ones it withheld. Throttling to a frame and reading only the
    // newest position would discard three of every four samples, and fast
    // strokes would come out visibly faceted — exactly where a stylus should
    // be at its best. Simplification later decides what detail to keep; it
    // can only choose from what we captured.
    if (strokeRef.current) {
      const native = e.nativeEvent
      const coalesced = typeof native.getCoalescedEvents === 'function' ? native.getCoalescedEvents() : []
      const mods = { shift: e.shiftKey, smooth: e.altKey }
      if (coalesced.length) for (const c of coalesced) strokePush(toMm(c), mods)
      else strokePush(toMm(e), mods)
      return
    }
    moveEvtRef.current = { clientX: e.clientX, clientY: e.clientY, altKey: e.altKey, shiftKey: e.shiftKey }
    if (moveRafRef.current != null) return
    moveRafRef.current = requestAnimationFrame(() => {
      moveRafRef.current = null
      if (moveEvtRef.current) processCanvasMove(moveEvtRef.current)
    })
  }, [processCanvasMove, strokePush, toMm, touchNavigates])

  const onCanvasUp = useCallback(() => {
    cancelLongPress() // a tap that ended before 500 ms is just a tap
    // Lifting the stylus commits the stroke. Before the teardown below, so
    // finishStroke still sees it.
    if (strokeRef.current) { finishStroke(); return }
    previewDragRef.current = null
    penDragRef.current = null
    const nd = nodeDrag.current
    nodeDrag.current = null
    if (nd?.moved) setVectors((prev) => prev.map((v) => (v.id === nd.vecId ? renormalizeVec(v) : v)))
    snapRef.current = null
    setSnapLines((prev) => (prev.x != null || prev.y != null ? {} : prev))
    drag.current = null
    vecDrag.current = null
    vecResize.current = null
    rotRef.current = null
    if (svgRef.current) svgRef.current.style.cursor = ''
    const rz = resizeRef.current
    if (rz) {
      resizeRef.current = null
      if (rz.timer != null) window.clearTimeout(rz.timer)
      if (rz.fx !== 1 || rz.fy !== 1) regenElement(rz.el, rz.sx0 * rz.fx, rz.sy0 * rz.fy, rz.box, rz.handle)
      setResizeBox(null)
    }
    const mq = marqueeRef.current
    marqueeRef.current = null
    if (mq) {
      const x0 = Math.min(mq.x0, mq.x1)
      const x1 = Math.max(mq.x0, mq.x1)
      const y0 = Math.min(mq.y0, mq.y1)
      const y1 = Math.max(mq.y0, mq.y1)
      if (x1 - x0 > 0.5 || y1 - y0 > 0.5) {
        setSelection((prev) => {
          const next = mq.additive ? new Set(prev) : new Set<number>()
          stones.forEach((st, i) => {
            if (layerOpen(st) && st.x >= x0 && st.x <= x1 && st.y >= y0 && st.y <= y1) next.add(i)
          })
          return next
        })
        setSelVecs((prev) => {
          const next = mq.additive ? new Set(prev) : new Set<number>()
          for (const v of vectors) {
            const b = vecBox(v)
            if (layerOpen(v) && b.minX >= x0 && b.maxX <= x1 && b.minY >= y0 && b.maxY <= y1) next.add(v.id)
          }
          return next
        })
      }
    }
    setMarquee(null)
    // a trace that was just dragged or resized takes its backdrop with it
    syncRefToTrace(vectors)
  }, [stones, vectors, regenElement, layerOpen, finishStroke, syncRefToTrace])

  /**
   * Abandon whatever drag is in flight WITHOUT committing it.
   *
   * onCanvasUp finishes a gesture: it commits resizes, resolves the marquee,
   * renormalises moved vectors. This is the other ending — a second finger
   * landed and the stroke became a pinch, so the half-made thing has to go.
   * Clears the same refs while deliberately skipping every commit.
   */
  const cancelCanvasDrag = useCallback(() => {
    strokeRef.current = null
    setStroke(null)
    previewDragRef.current = null
    penDragRef.current = null
    nodeDrag.current = null
    drag.current = null
    vecDrag.current = null
    vecResize.current = null
    rotRef.current = null
    marqueeRef.current = null
    snapRef.current = null
    const rz = resizeRef.current
    resizeRef.current = null
    if (rz?.timer != null) window.clearTimeout(rz.timer) // pending regen would fire after the cancel
    if (svgRef.current) svgRef.current.style.cursor = ''
    setMarquee(null)
    setResizeBox(null)
    setSnapLines((prev) => (prev.x != null || prev.y != null ? {} : prev))
  }, [])
  useEffect(() => { cancelDragRef.current = cancelCanvasDrag }, [cancelCanvasDrag])

  // A drag released over the sidebar or outside the window still ends.
  // Leaving the SVG used to cancel it mid-move; now the move continues until
  // the button comes up, wherever that is.
  //
  // pointerup, not mouseup: a pen or a fingertip never raises a mouse event,
  // so under mouseup this safety net existed for the mouse alone and a stylus
  // drag ended outside the SVG stayed stuck down.
  useEffect(() => {
    const up = () => { if (drag.current || marqueeRef.current || resizeRef.current || vecDrag.current || nodeDrag.current) onCanvasUp() }
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    return () => {
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }
  }, [onCanvasUp])

  // double-click a stone: select every stone chained to it — outline and fill
  // link at ~3.75mm, neighbouring stones at the rhythm, while a separate
  // design sits 10mm+ away and stays unselected
  const onCanvasDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      const p = toMm(e)
      if (tool === 'pen') { finishPen(false); return }
      if (tool === 'node') {
        const v = nodeVec
        if (!v?.bez) return
        const bz = v.bez
        const slopN = Math.max(0.5, (8 * slopScale[inputKind.current]) / zoom)
        const commit = (bez: BezPath[]) => {
          pushUndo(stonesRef.current)
          setVectors((prev) => prev.map((vv) => (vv.id === v.id ? renormalizeVec({ ...vv, bez, base: bezToBase(bez) }) : vv)))
        }
        // on an anchor: corner <-> smooth
        let hitA = null as { pi: number; ai: number } | null
        let hd = slopN
        bz.forEach((pp, pi) => pp.a.forEach((a, ai) => {
          const d = Math.hypot(a.x * v.s + v.x - p.x, a.y * v.s + v.y - p.y)
          if (d < hd) { hd = d; hitA = { pi, ai } }
        }))
        if (hitA) {
          const { pi, ai } = hitA
          const cur = bz[pi].a[ai]
          const curved = cur.smooth || hasHandle(cur, cur.hi) || hasHandle(cur, cur.ho)
          commit(bz.map((pp, k) => (k !== pi ? pp : { ...pp, a: pp.a.map((a, j) => (j !== ai ? a : curved ? anchorAt(a) : autoSmooth(pp, ai))) })))
          setNodeSel(new Set([`${pi}:${ai}`]))
          setStatus(curved ? 'Smooth → corner' : 'Corner → smooth — drag a handle to shape the curve, Alt-drag moves one handle alone')
          return
        }
        // on a segment: insert an anchor there, shape unchanged
        const local = { x: (p.x - v.x) / v.s, y: (p.y - v.y) / v.s }
        let best = null as { pi: number; seg: number; t: number; d: number } | null
        bz.forEach((pp, pi) => {
          const h = nearestOnPath(pp, local, slopN / v.s)
          if (h && (!best || h.d < best.d)) best = { pi, seg: h.seg, t: h.t, d: h.d }
        })
        if (!best) return
        const { pi, seg, t } = best
        commit(bz.map((pp, k) => (k === pi ? splitAt(pp, seg, t) : pp)))
        setNodeSel(new Set([`${pi}:${seg + 1}`]))
        setStatus('Anchor added — drag it or its handles, Delete removes it')
        return
      }
      const start = pickStone(p, Math.max(0.5, slopPx() / zoom))
      if (start < 0) return
      // element-tagged designs select as a unit — free-moving layers
      if (stones[start].el != null) {
        const el = stones[start].el
        const inSet = new Set<number>()
        stones.forEach((st, i) => {
          if (st.el === el) inSet.add(i)
        })
        setSelection(inSet)
        setStatus(`Selected element: ${inSet.size} stones — drag to move, Del removes it`)
        return
      }
      const link = (a: Stone, b: Stone) =>
        Math.hypot(a.x - b.x, a.y - b.y) <= (holeOf(a) + holeOf(b)) / 2 + gap + 2.5
      const inSet = new Set<number>([start])
      const queue = [start]
      while (queue.length) {
        const i = queue.pop() as number
        for (let j = 0; j < stones.length; j++) {
          if (inSet.has(j)) continue
          if (link(stones[i], stones[j])) {
            inSet.add(j)
            queue.push(j)
          }
        }
      }
      setSelection(inSet)
      setStatus(`Selected design: ${inSet.size} stones — Del removes it`)
    },
    [toMm, stones, holeOf, gap, pickStone, zoom, tool, nodeVec, pushUndo, finishPen, slopPx])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return
      if (tool === 'pen') {
        if (e.key === 'Enter') { finishPen(false); return }
        if (e.key === 'Escape') {
          // Esc with a path in progress drops the path; Esc again (or Esc with
          // nothing drawn) leaves the pen — people reach for Esc to get out.
          if (penPtsRef.current.length) { setPenPts([]); setStatus('Pen cancelled — Esc again or V to leave the pen'); return }
          setTool('select'); setStatus('Select tool'); return
        }
        if ((e.key === 'Backspace' || e.key === 'Delete') && penPtsRef.current.length) {
          setPenPts((prev) => prev.slice(0, -1))
          return
        }
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && tool === 'node' && nodeSel.size && nodeVec?.bez) {
        // remove the selected anchors, not the whole object — the node tool's
        // Delete must win over the object-level delete below
        const v = nodeVec
        const bz: BezPath[] = nodeVec.bez
        mutateVectors((prev) => prev.flatMap((vv) => {
          if (vv.id !== v.id) return [vv]
          const bez: BezPath[] = []
          bz.forEach((pp, pi) => {
            const a = pp.a.filter((_, ai) => !nodeSel.has(`${pi}:${ai}`))
            if (a.length >= (pp.closed ? 3 : 2)) bez.push({ closed: pp.closed, a })
          })
          return bez.length ? [renormalizeVec({ ...vv, bez, base: bezToBase(bez) })] : []
        }))
        setNodeSel(new Set())
        return
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selection.size) {
        mutate((prev) => prev.filter((_, i) => !selection.has(i)))
        setSelection(new Set())
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selVecs.size) {
        mutateVectors((prev) => prev.filter((v) => !selVecs.has(v.id)))
        setSelVecs(new Set())
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && pending > 0) {
        // nothing selected but previews pending: Delete means "get rid of
        // what I'm looking at"
        discardPreviews()
      }
      // arrow keys nudge the selection: 0.5 mm, Shift = 5 mm
      const nudge = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, [number, number]>)[e.key]
      if (nudge && selection.size) {
        e.preventDefault()
        const step = e.shiftKey ? 5 : 0.5
        const [nx, ny] = nudge
        mutate((prev) => prev.map((s, i) => (selection.has(i) ? { ...s, x: s.x + nx * step, y: s.y + ny * step } : s)))
        // cut lines selected alongside the holes nudge with them (one undo step:
        // mutate's snapshot above was taken before this lands)
        if (selVecs.size) setVectors((prev) => prev.map((v) => (selVecs.has(v.id) ? { ...v, x: v.x + nx * step, y: v.y + ny * step } : v)))
      } else if (nudge && selVecs.size) {
        e.preventDefault()
        const step = e.shiftKey ? 5 : 0.5
        const [nx, ny] = nudge
        mutateVectors((prev) => prev.map((v) => (selVecs.has(v.id) ? { ...v, x: v.x + nx * step, y: v.y + ny * step } : v)))
      }
      if ((e.key === 'Meta' || e.key === 'Control') && cmdPrevToolRef.current == null && toolRef.current !== 'select') {
        cmdPrevToolRef.current = toolRef.current
        setTool('select')
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === 'g' || e.key === 'G')) {
        e.preventDefault()
        const ka = keyActionsRef.current
        if (e.shiftKey) { if (selVecs.size) ka.ungroup(); else ka.ungroupElement() }
        else ka.group()
        return
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault()
        if (e.shiftKey) redo()
        else undo()
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'a') {
        e.preventDefault()
        setSelection(new Set(stones.flatMap((st, i) => (layerOpen(st) ? [i] : []))))
        setSelVecs(new Set(vectors.filter((v) => layerOpen(v)).map((v) => v.id)))
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === '=' || e.key === '+')) { e.preventDefault(); zoomAbout(zoomRef.current * 1.25) }
      if ((e.metaKey || e.ctrlKey) && e.key === '-') { e.preventDefault(); zoomAbout(zoomRef.current / 1.25) }
      if ((e.metaKey || e.ctrlKey) && e.key === '0') { e.preventDefault(); fitSheet() }
      if (!e.metaKey && !e.ctrlKey && (e.key === 'f' || e.key === 'F')) fitDesign()
      if (!e.metaKey && !e.ctrlKey && (e.key === 'v' || e.key === 'V')) switchTool('select')
      if (!e.metaKey && !e.ctrlKey && (e.key === 'n' || e.key === 'N')) switchTool('node')
      if (!e.metaKey && !e.ctrlKey && (e.key === 'a' || e.key === 'A')) switchTool('add')
      // while ⌘ is springing the arrow, a stray letter must not re-arm a tool
      if (cmdPrevToolRef.current != null) return
      // SPRING-LOADED TOOLS (Illustrator CS6+): a tool key TAPPED switches,
      // the same key HELD borrows the tool until release. The keyup handler
      // decides which happened — a key still down after the repeat delay is
      // a hold. Tap behaviour is unchanged, so V/A/N/P/D still just switch.
      if (!e.metaKey && !e.ctrlKey && !e.altKey && TOOL_KEYS[e.key.toLowerCase()] && !e.repeat) {
        const want = TOOL_KEYS[e.key.toLowerCase()]
        if (want !== toolRef.current) {
          springRef.current = { key: e.key.toLowerCase(), from: toolRef.current, at: Date.now() }
          if (want === 'pen') setTool('pen'); else switchTool(want)
        }
        return
      }
      // ⇧P cycles the pen's three modes. S, L and B used to do this, but
      // Illustrator spends those on Scale, Ellipse and Paintbrush — reaching
      // for one dropped you in the pen, which is why the pen felt like the
      // default tool (Doc, 2026-12-01).
      if (!e.metaKey && !e.ctrlKey && e.shiftKey && (e.key === 'P' || e.key === 'p')) {
        setTool('pen')
        setPenMode((m) => (m === 'bezier' ? 'curve' : m === 'curve' ? 'straight' : 'bezier'))
        return
      }
      // Pen shape straight from the keyboard: B = Bézier (curves with
      // handles), S = smooth curve through clicks, L = straight lines. Each
      // also picks up the pen, so B alone is "draw curves now". A path in
      // progress keeps its anchors and takes the new shape.
    }
    // Releasing ⌘ (or Ctrl) hands the previous tool back. A blur also
    // restores it: ⌘-Tab away with the key down and the keyup never lands.
    const restoreTool = () => {
      if (cmdPrevToolRef.current == null) return
      const t = cmdPrevToolRef.current
      cmdPrevToolRef.current = null
      setTool(t)
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Meta' || e.key === 'Control') restoreTool()
      const sp = springRef.current
      if (sp && e.key.toLowerCase() === sp.key) {
        springRef.current = null
        // held past the tap threshold → it was a borrow, hand the tool back
        if (Date.now() - sp.at > 350) switchTool(sp.from)
      }
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', restoreTool)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', restoreTool)
    }
  }, [selection, stones, vectors, layerOpen, mutate, zoomAbout, fitSheet, fitDesign, selVecs, mutateVectors, tool, nodeSel, nodeVec, undo, redo, finishPen, switchTool, pending, discardPreviews, slopPx])

  // ---------- material presets ----------
  const preset = presets[presetIdx] ?? presets[0]
  const linePresetIdx = linePresetName ? presets.findIndex((p) => p.name === linePresetName) : -1
  // the lines' preset object is the holes' very object when they share one,
  // which is how the exporters know not to re-send conditions
  const linePreset = linePresetIdx >= 0 ? presets[linePresetIdx] : preset
  const updatePresetAt = useCallback((idx: number, patch: Partial<MaterialPreset>) => {
    patch = { ...patch }
    if (patch.force !== undefined) patch.force = Math.min(38, Math.max(1, Math.round(patch.force || 1)))
    if (patch.speed !== undefined) patch.speed = Math.min(64, Math.max(1, Math.round(patch.speed || 1)))
    if (patch.passes !== undefined) patch.passes = Math.min(20, Math.max(1, Math.round(patch.passes || 1)))
    setPresets((prev) => {
      const next = prev.map((p, i) => (i === idx ? { ...p, ...patch } : p))
      safeStorage.setItem('stonecut.presets', JSON.stringify(next))
      return next
    })
  }, [])
  const updatePreset = useCallback((patch: Partial<MaterialPreset>) => updatePresetAt(presetIdx, patch), [updatePresetAt, presetIdx])
  const presetLabel = (p: MaterialPreset) => `${p.name} · force ${p.force} · speed ${p.speed}${p.passes > 1 ? ` · ${p.passes} passes` : ''}`
  const addPreset = useCallback(() => {
    const name = prompt('Preset name?')
    if (!name) return
    setPresets((prev) => {
      const next = [...prev, { ...preset, name }]
      safeStorage.setItem('stonecut.presets', JSON.stringify(next))
      setPresetIdx(next.length - 1)
      return next
    })
  }, [preset])

  // ---------- spacing audit ----------
  // Generation can't place an illegal stone, but manual drags can. Audit on
  // demand (and in the cut confirmation) so a crowded pair never reaches
  // the flock.
  const spacingAudit = useMemo(() => {
    if (!stones.length) return { involved: [], removal: [] }
    return findOverlaps(stones, (s) => holeOf(s), hardGapOf(gap))
  }, [stones, holeOf, gap])
  const showOverlaps = useCallback(() => {
    if (!spacingAudit.involved.length) { setStatus('Spacing is clean — every gap is at or above the floor'); return }
    setSelVecs(new Set())
    setSelection(new Set(spacingAudit.involved))
    setStatus(`${spacingAudit.involved.length} stones sit closer than the ${hardGapOf(gap).toFixed(1)} mm floor — selected. Fix removes ${spacingAudit.removal.length}.`)
  }, [spacingAudit, gap])
  const fixOverlaps = useCallback(() => {
    if (!spacingAudit.removal.length) return
    const kill = new Set(spacingAudit.removal)
    mutate((prev) => prev.filter((_, i) => !kill.has(i)))
    setSelection(new Set())
    setStatus(`Removed ${kill.size} crowding stones — spacing is legal again (⌘Z restores)`) 
  }, [spacingAudit, mutate])

  // display colour of a stone, exactly as the canvas paints it
  const colorOfStone = useCallback(
    (st: Stone) => st.color ?? ((st.layer ?? 'outline') === 'fill' ? layerFor(st).fillColor : layerFor(st).color),
    [layerFor],
  )

  // ---------- cut / export ----------
  // Cut layers: outline and fill are separate physical cuts, but BOTH use the
  // full design's frame so the two templates register when stacked.
  // Beyond outline/fill/lines, a multi-color or multi-size design can be
  // cut as one template PER COLOR or PER SIZE ('color:<hex>' / 'size:<key>')
  // — the operator brushes each color into its own template, and every
  // template shares the full design's frame so they register when stacked.
  const [cutLayer, setCutLayer] = useState<string>('all')
  // Weeding frame: one rectangle cut around the arrangement so the template
  // peels cleanly off the roll. Export-time only — it wraps whichever layer
  // is being cut, and cuts LAST so the sheet stays anchored.
  const [frameOn, setFrameOn] = useState(() => initialDesign?.context?.frameOn ?? (safeStorage.getItem('stonecut.frame') === '1'))
  useEffect(() => { safeStorage.setItem('stonecut.frame', frameOn ? '1' : '0') }, [frameOn])
  const [frameMm, setFrameMm] = useState(() => {
    const v = initialDesign?.context?.frameMm ?? +(safeStorage.getItem('stonecut.framemm') ?? 5)
    return isFinite(v) && v >= 1 ? v : 5
  })
  useEffect(() => { safeStorage.setItem('stonecut.framemm', String(frameMm)) }, [frameMm])
  const cutColors = useMemo(() => {
    const m = new Map<string, number>()
    for (const st of stones) { const c = colorOfStone(st); m.set(c, (m.get(c) ?? 0) + 1) }
    return [...m.entries()]
  }, [stones, colorOfStone])
  const cutSizes = useMemo(() => {
    const m = new Map<string, number>()
    for (const st of stones) m.set(st.size, (m.get(st.size) ?? 0) + 1)
    return [...m.entries()]
  }, [stones])
  // a vanished option (colour edited away, size regenerated out) falls back
  useEffect(() => {
    if (cutLayer.startsWith('color:') && !cutColors.some(([c]) => `color:${c}` === cutLayer)) setCutLayer('all')
    if (cutLayer.startsWith('size:') && !cutSizes.some(([s]) => `size:${s}` === cutLayer)) setCutLayer('all')
    if (cutLayer.startsWith('layer:') && !layers.some((l) => `layer:${l.id}` === cutLayer)) setCutLayer('all')
  }, [cutLayer, cutColors, cutSizes, layers])
  // Anything highlighted on the board is what cuts; with nothing selected the
  // Layer picker decides. The selection's own vector lines come along, so a
  // highlighted vector cuts on its own and a highlighted design cuts without
  // the vinyl shapes sitting next to it.
  const selectionCut = selection.size > 0 || selVecs.size > 0
  const vectorById = useMemo(() => new Map(vectors.map((v) => [v.id, v])), [vectors])
  const cutJob = useMemo(() => {
    if (selectionCut)
      return {
        ...job,
        stones: job.stones.filter((_, i) => selection.has(i)),
        paths: (job.paths ?? []).filter((_, i) => selVecs.has(job.pathOwner[i])),
      }
    // hidden layers never cut: what the board shows is what the machine gets
    const pathsWhere = (keep: (owner: VecItem | undefined) => boolean) => (job.paths ?? []).filter((_, i) => keep(vectorById.get(job.pathOwner[i])))
    const shown = { ...job, stones: job.stones.filter(layerShown), paths: pathsWhere((v) => !v || layerShown(v)) }
    if (cutLayer === 'all') return shown
    if (cutLayer === 'lines') return { ...shown, stones: [] }
    if (cutLayer.startsWith('layer:')) {
      const id = +cutLayer.slice(6)
      return { ...shown, stones: shown.stones.filter((st) => layerOf(st) === id), paths: pathsWhere((v) => !!v && layerShown(v) && layerOf(v) === id) }
    }
    if (cutLayer.startsWith('color:')) return { ...shown, stones: shown.stones.filter((st) => colorOfStone(st) === cutLayer.slice(6)), paths: [] }
    if (cutLayer.startsWith('size:')) return { ...shown, stones: shown.stones.filter((st) => st.size === cutLayer.slice(5)), paths: [] }
    return { ...shown, stones: shown.stones.filter((st) => (st.layer ?? 'outline') === cutLayer), paths: [] }
  }, [job, cutLayer, colorOfStone, selectionCut, selection, selVecs, layerShown, vectorById])
  // filenames: 'color:#dc2034' -> 'color-dc2034'
  const cutLayerSlug = selectionCut ? 'selection' : cutLayer.replace(/[:#]/g, '-').replace(/--+/g, '-')
  const framedCutJob = useMemo(
    () => frameOn ? withWeedingFrame(cutJob, job, frameMm) : cutJob,
    [cutJob, job, frameOn, frameMm],
  )
  const frameOutside = frameOn && framedCutJob !== cutJob && !weedingFrameFits(framedCutJob)
  const frameWarning = placement === 'artboard'
    ? 'The weeding frame extends beyond the loaded media. Move the design inward, reduce the frame margin, or turn off the frame.'
    : 'The weeding frame extends beyond the job area. Increase the job margin, reduce the frame margin, or turn off the frame.'
  const cutIssues = useMemo(() => preflight(framedCutJob, hardGapOf(gap)), [framedCutJob, gap])
  const conditionIssue = useMemo(() => { try { validateConditions(preset); validateConditions(linePreset); return '' } catch (e) { return e instanceof Error ? e.message : String(e) } }, [preset, linePreset])
  const cutBlocked = frameOutside || cutIssues.length > 0 || !!conditionIssue
  const cutCount = framedCutJob.stones.length + (framedCutJob.paths?.length ?? 0)
  // Edge clearance: how close what is actually cutting (frame included) comes
  // to each edge of the loaded media. In artboard mode the board IS the media,
  // so the four board edges are the four sheet edges; in design mode the job is
  // re-zeroed `margin` mm inside the corner ORIGIN was pressed on, so only that
  // corner's two edges are known.
  const edgeClear = useMemo(() => {
    if (!cutCount || edgeMinIn <= 0) return null
    const needMm = edgeMinIn * 25.4
    const inch = (mm: number) => `${(mm / 25.4).toFixed(2)}″`
    if (placement === 'design') {
      if (margin >= needMm - 0.01) return null
      return {
        bad: { left: false, right: false, bottom: false, top: false },
        msg: `Cuts start ${inch(margin)} from the material corner — under the ${edgeMinIn}″ edge clearance. Raise the edge margin, or set ORIGIN at least ${edgeMinIn}″ in from the sheet's corner, so the pinch rollers hold the sheet flat where it cuts.`,
      }
    }
    const j = framedCutJob
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const s of j.stones) {
      const r = (j.sizes[s.size]?.holeMm ?? 3) / 2
      minX = Math.min(minX, s.x - r); minY = Math.min(minY, s.y - r)
      maxX = Math.max(maxX, s.x + r); maxY = Math.max(maxY, s.y + r)
    }
    for (const path of j.paths ?? []) for (const q of path) {
      minX = Math.min(minX, q.x); minY = Math.min(minY, q.y)
      maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y)
    }
    if (!isFinite(minX)) return null
    const right = originCorner === 'br'
    const gaps = [
      { key: 'left' as const, gap: minX, name: right ? 'left edge (far end of the carriage)' : 'left edge (origin side)' },
      { key: 'right' as const, gap: boardWmm - maxX, name: right ? 'right edge (origin side)' : 'right edge (far end of the carriage)' },
      { key: 'bottom' as const, gap: boardHmm - maxY, name: 'leading edge (where the media feeds in)' },
      { key: 'top' as const, gap: minY, name: 'far end of the media' },
    ]
    const close = gaps.filter((g) => g.gap < needMm - 0.01)
    if (!close.length) return null
    const bad = { left: false, right: false, bottom: false, top: false }
    for (const g of close) bad[g.key] = true
    const list = close.map((g) => `${inch(Math.max(0, g.gap))} from the ${g.name}`).join(', ')
    return {
      bad,
      msg: `Cuts come within ${list} — keep at least ${edgeMinIn}″ clear so the pinch rollers hold the sheet flat there. Holes cut on a loose edge come out ragged and undersized. Move the design inward, or load the media with more lead and set ORIGIN again.`,
    }
  }, [cutCount, edgeMinIn, placement, margin, framedCutJob, originCorner, boardWmm, boardHmm])
  const layerCounts = useMemo(() => {
    let o = 0
    let f = 0
    for (const st of stones) { if ((st.layer ?? 'outline') === 'fill') f++; else o++ }
    return { o, f }
  }, [stones])
  // what the whole-design cut actually sends once hidden layers are skipped
  const shownCounts = useMemo(() => {
    let st = 0, hidden = 0, lines = 0
    for (const s of stones) { if (layerShown(s)) st++; else hidden++ }
    for (const v of vectors) if (layerShown(v)) lines += v.base.length
    return { stones: st, hidden, lines }
  }, [stones, vectors, layerShown])
  // what sits on each layer, for the Layers panel and the Cut picker
  const layerTotals = useMemo(() => {
    const m = new Map<number, { stones: number; lines: number }>()
    const bump = (id: number, k: 'stones' | 'lines') => { const e = m.get(id) ?? { stones: 0, lines: 0 }; e[k]++; m.set(id, e) }
    for (const st of stones) bump(layerOf(st), 'stones')
    for (const v of vectors) bump(layerOf(v), 'lines')
    return m
  }, [stones, vectors])
  const cutData = useCallback(() => serializeCutJob(framedCutJob, {
    format, preset, origin: originCorner, unitsPerMm: gpStep, sendConditions, swapAxes,
    cutOpts: { firmwareCircles: wCircles, overcutMm: overcut, linePreset },
  }), [format, framedCutJob, preset, linePreset, originCorner, gpStep, sendConditions, swapAxes, wCircles, overcut])

  // Cut goes through an in-app confirmation (styled like the rest of the
  // panel, not a browser card). Chrome's own device chooser only appears the
  // first time; after that the granted cutter is reopened silently.
  const [cutConfirm, setCutConfirm] = useState<CutConfirmation | null>(null)
  const [sending, setSending] = useState(false)
  const sendingRef = useRef(false)
  const preparingCutRef = useRef(false)
  const doSend = useCallback(async () => {
    if (sendingRef.current || preparingCutRef.current) return
    if (!cutCount) { setStatus('Nothing to cut'); return }
    if (cutBlocked) { setStatus(frameOutside ? frameWarning : conditionIssue || cutIssues.join(' ')); return }
    preparingCutRef.current = true
    try {
      const warnings: string[] = []
      if (offBoard) warnings.push('Part of the design is off the board and may be clipped.')
      if (edgeClear) warnings.push(edgeClear.msg)
      const audit = findOverlaps(framedCutJob.stones, (s) => framedCutJob.sizes[s.size]?.holeMm ?? 3, hardGapOf(gap))
      if (audit.involved.length) warnings.push(`${audit.involved.length} cut stones sit closer than the spacing floor. Fix in Production → Check spacing, or cut anyway.`)
      if (framedCutJob.stones.length && framedCutJob.paths?.length && linePreset !== preset) warnings.push('Holes and lines use different material presets but will cut on the same loaded sheet. Cancel and separate the jobs if they belong on different sheets.')
      const snapshot = makeCutConfirmation(framedCutJob, {
        format, preset, origin: originCorner, unitsPerMm: gpStep, sendConditions, swapAxes,
        cutOpts: { firmwareCircles: wCircles, overcutMm: overcut, linePreset },
        scope: selectionCut ? 'Selected objects' : cutLayer === 'all' ? 'Whole design' : cutLayer,
        warnings,
      })
      const d = await grantedCutter()
      setCutConfirm({ ...snapshot, device: d?.name ?? null })
    } catch (e) {
      setStatus(`Could not prepare job: ${e instanceof Error ? e.message : e}`)
    } finally {
      preparingCutRef.current = false
    }
  }, [cutCount, cutBlocked, cutIssues, conditionIssue, frameOutside, frameWarning, offBoard, edgeClear, framedCutJob, gap, linePreset, preset, format, originCorner, gpStep, sendConditions, swapAxes, wCircles, overcut, selectionCut, cutLayer])
  const doSendNow = useCallback(async () => {
    if (sendingRef.current || !cutConfirm) return
    // Lock synchronously: two clicks before React rerenders cannot send twice.
    sendingRef.current = true
    setSending(true)
    const data = cutConfirm.data
    setCutConfirm(null)
    try {
      setStatus('Connecting to cutter…')
      await sendToCutter(data, (sent, total) =>
        setStatus(`Sending… ${Math.round((sent / total) * 100)}%`),
      )
      setStatus('Job transmitted ✓ — check the cutter for completion')
    } catch (e) {
      setStatus(`Send failed: ${e instanceof Error ? e.message : e}. Check the cutter before resending.`)
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }, [cutConfirm])
  const requestTestCut = useCallback(() => {
    if (sendingRef.current || preparingCutRef.current) return
    setCutConfirm({
      title: 'Send diagnostic L',
      data: gpglTestShape(gpStep, 2, swapAxes),
      rows: [['Shape', '10 × 20 mm asymmetric L'], ['Offset', '2 mm from origin'],
        ['Command mode', 'GP-GL'], ['Step size', `${(1 / gpStep).toFixed(3)} mm — must match the cutter`],
        ['Swap axes', swapAxes ? 'On' : 'Off'], ['Force / speed', 'Current cutter panel settings']],
      warnings: ['This diagnostic makes a physical cut. Set the cutter to GP-GL and check the loaded material.'],
      origin: originCorner,
      device: null,
    })
  }, [gpStep, swapAxes, originCorner])

  // Colour pickers live on the Layers panel now: setLayerColor recolours
  // the layer's existing stones live (see the layers block above).

  // Scale stones about their centroid — the selection if there is one, the
  // whole design otherwise. Positions scale; stone sizes don't (they're
  // physical). Works whether or not the design is still regenerable.
  const [scalePct, setScalePct] = useState(100)
  const applyScale = useCallback(() => {
    const f = scalePct / 100
    if (!Number.isFinite(f) || f <= 0.05 || f === 1) return
    mutate((prev) => {
      const idxs = selection.size ? [...selection] : prev.map((_, i) => i)
      if (!idxs.length) return prev
      let cx = 0
      let cy = 0
      for (const i of idxs) {
        cx += prev[i].x
        cy += prev[i].y
      }
      cx /= idxs.length
      cy /= idxs.length
      const inSel = new Set(idxs)
      return prev.map((st, i) =>
        inSel.has(i) ? { ...st, x: cx + (st.x - cx) * f, y: cy + (st.y - cy) * f } : st,
      )
    })
    setStatus(
      `Scaled ${selection.size || 'all'} stones to ${scalePct}%` +
        (scalePct < 100 ? ' — check spacing (⌘Z to undo)' : ''),
    )
  }, [scalePct, selection, mutate])

  // Even out fill spacing after manual edits: fill stones closer than their
  // legal pitch (to anything) push apart in small damped steps; outline
  // stones never move, so the design's edge stays exactly where it was cut.
  const respaceFill = useCallback(() => {
    mutate((prev) => {
      const pts = prev.map((st) => ({ ...st }))
      const orig = prev
      const holeMm = (st: Stone) => sizes[st.size]?.holeMm ?? 3
      const hardGap = hardGapOf(gap)
      const maxDrift = (sizes[fillSize]?.holeMm ?? 2.5) + gap // stay near home
      for (let it = 0; it < 80; it++) {
        let moved = false
        for (let i = 0; i < pts.length; i++) {
          if ((pts[i].layer ?? 'outline') !== 'fill') continue
          let dx = 0
          let dy = 0
          for (let j = 0; j < pts.length; j++) {
            if (j === i) continue
            const ddx = pts[i].x - pts[j].x
            const ddy = pts[i].y - pts[j].y
            const d = Math.hypot(ddx, ddy)
            const need = (holeMm(pts[i]) + holeMm(pts[j])) / 2 + hardGap
            if (d > need) continue
            if (d < 1e-9) {
              dx += 0.05 * ((i % 3) - 1)
              dy += 0.05 * (((i + 1) % 3) - 1)
              moved = true
              continue
            }
            const push = ((need - d) / 2) * 0.85
            dx += (ddx / d) * push
            dy += (ddy / d) * push
            moved = true
          }
          if (dx || dy) {
            const nx = pts[i].x + dx
            const ny = pts[i].y + dy
            // a stone that would have to travel far has no legal home — leave
            // it; the user can delete it rather than have it wander
            if (Math.hypot(nx - orig[i].x, ny - orig[i].y) <= maxDrift) {
              pts[i].x = nx
              pts[i].y = ny
            }
          }
        }
        if (!moved) break
      }
      return pts
    })
    setStatus('Fill respaced — crowded fill stones eased apart')
  }, [mutate, sizes, gap, fillSize])

  // ---------- production: stone counts + work order ----------
  const bom = useMemo(() => stoneBom(stones, sizes, colorOfStone), [stones, sizes, colorOfStone])
  // ---------- Planet Rhinestone live pricing (Shopify storefront JSON via
  // the same-origin /pr-api/ nginx proxy — Shopify sends no CORS headers) --
  interface PrRow { size: string; n: number; grossNeeded: number; variant: string; packGross: number; price: number; packs: number; id: number }
  const [prHandle, setPrHandle] = useState(() => safeStorage.getItem('stonecut.prhandle') || 'crystal-hotfix-wholesale-glass-rhinestones')
  const [prQuote, setPrQuote] = useState<{ product: string; rows: PrRow[]; misses: string[] } | null>(null)
  const [prBusy, setPrBusy] = useState(false)
  // Their catalog, cached a day: 264 'Loose Rhinestones' products — the
  // colour pickers build from this instead of hand-pasted handles.
  interface PrItem { handle: string; title: string }
  const [prCatalog, setPrCatalog] = useState<PrItem[] | null>(() => {
    try {
      const raw = JSON.parse(safeStorage.getItem('stonecut.prcatalog') || 'null')
      return raw && Date.now() - raw.ts < 24 * 3600e3 ? raw.items : null
    } catch { return null }
  })
  const [prType, setPrType] = useState('Hotfix')
  const prTypeOf = (title: string): string =>
    /hotfix/i.test(title) ? 'Hotfix' : /jelly|resin/i.test(title) ? 'Jelly / Resin' : 'Flatback / other'
  const loadPrCatalog = useCallback(async () => {
    setPrBusy(true)
    try {
      const items: PrItem[] = []
      for (let page = 1; page <= 8; page++) {
        setStatus(`Loading Planet Rhinestone catalog — page ${page}…`)
        const r = await fetch(`/pr-api/products.json?limit=250&page=${page}`)
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        const ps: { handle: string; title: string; product_type?: string }[] = (await r.json()).products ?? []
        for (const p of ps) if (p.product_type === 'Loose Rhinestones') items.push({ handle: p.handle, title: p.title })
        if (ps.length < 250) break
        await new Promise((res) => setTimeout(res, 350)) // their rate limit
      }
      items.sort((x, y) => x.title.localeCompare(y.title))
      setPrCatalog(items)
      safeStorage.setItem('stonecut.prcatalog', JSON.stringify({ ts: Date.now(), items }))
      setStatus(`Planet Rhinestone: ${items.length} rhinestone colors loaded — pick a type and color, then Get live prices`)
    } catch (e) {
      setStatus(`Catalog load failed: ${e instanceof Error ? e.message : e}`)
    } finally {
      setPrBusy(false)
    }
  }, [])
  const fetchPrPrices = useCallback(async () => {
    // accept a pasted product URL, a handle, or a .json link
    const handle = prHandle.trim().replace(/^https?:\/\/[^/]+\/products\//, '').replace(/\.json.*$/, '').replace(/[?#].*$/, '')
    safeStorage.setItem('stonecut.prhandle', handle)
    setPrBusy(true)
    try {
      // quotes cache 6h per product — the proxy caches too, but a stale
      // local copy still answers if their store rate-limits the droplet
      const cacheKey = `stonecut.prq.${handle}`
      let data: { product?: { title?: string; variants?: { id: number; title: string; price: string }[] } } | null = null
      try {
        const c = JSON.parse(safeStorage.getItem(cacheKey) || 'null')
        if (c && Date.now() - c.ts < 6 * 3600e3) data = c.data
      } catch { /* bad cache: refetch */ }
      if (!data) {
        const r = await fetch(`/pr-api/products/${encodeURIComponent(handle)}.json`)
        if (r.ok) {
          data = await r.json()
          safeStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), data }))
        } else {
          try { const c = JSON.parse(safeStorage.getItem(cacheKey) || 'null'); if (c) { data = c.data; setStatus('Their store rate-limited us — showing prices cached earlier') } } catch { /* no stale copy */ }
          if (!data) throw new Error(`HTTP ${r.status}${r.status === 429 ? ' — their store rate-limited us, try again in a couple of minutes' : ''}`)
        }
      }
      if (!data) throw new Error('no product data')
      const variants: { id: number; title: string; price: string }[] = data.product?.variants ?? []
      const bySize = new Map<string, number>()
      for (const row of bom) bySize.set(row.size, (bySize.get(row.size) ?? 0) + row.n)
      const rows: PrRow[] = []
      const misses: string[] = []
      for (const [size, n] of bySize) {
        const v = variants.find((vv) => new RegExp(`(^|[^0-9A-Za-z])${size}([^0-9]|$)`, 'i').test(vv.title))
        if (!v) { misses.push(size); continue }
        const packGross = +(/([\d.]+)\s*Gross/i.exec(v.title)?.[1] ?? 0) || 1
        const grossNeeded = (n * 1.1) / 144 // order column's 10% spill margin
        const packs = Math.max(1, Math.ceil(grossNeeded / packGross))
        rows.push({ size, n, grossNeeded, variant: v.title, packGross, price: +v.price, packs, id: v.id })
      }
      rows.sort((x, y) => x.size.localeCompare(y.size, undefined, { numeric: true }))
      setPrQuote({ product: data.product?.title ?? handle, rows, misses })
    } catch (e) {
      setStatus(`Planet Rhinestone lookup failed: ${e instanceof Error ? e.message : e}`)
    } finally {
      setPrBusy(false)
    }
  }, [prHandle, bom])
  const printWorkOrder = useCallback(() => {
    const html = workOrderHtml(job, bom, colorOfStone, {
      title: `${stones.length} stones · ${new Date().toLocaleDateString()}`,
      boardLabel: `${boardWIn}″ × ${boardHIn}″, origin lower-${originCorner === 'br' ? 'right' : 'left'}`,
      material: presetLabel(preset) + (job.paths?.length && linePreset !== preset ? ` · lines: ${presetLabel(linePreset)}` : ''),
      nameOf: colorName,
    })
    const win = window.open('', '_blank')
    if (!win) { setStatus('Pop-up blocked — allow pop-ups for this site to print'); return }
    win.document.write(html)
    win.document.close()
  }, [job, bom, colorOfStone, stones.length, boardWIn, boardHIn, originCorner, preset, linePreset])

  const printPlacementGuide = useCallback(() => {
    const html = placementGuideHtml(job, colorOfStone, `${stones.length} stones · ${new Date().toLocaleDateString()}`)
    const win = window.open('', '_blank')
    if (!win) { setStatus('Pop-up blocked — allow pop-ups for this site to print'); return }
    win.document.write(html)
    win.document.close()
  }, [job, colorOfStone, stones.length])


  // garment mockup: redraw whenever it's open and anything it shows changes
  useEffect(() => {
    if (!mockupOpen) return
    const cv = mockupCanvasRef.current
    if (!cv) return
    const mkStones = stones.map((s) => ({
      x: s.x,
      y: s.y,
      // show the STONE, not the template hole — the hole is oversized
      rMm: ((sizes[s.size]?.stoneMm || (sizes[s.size]?.holeMm ?? 3) * 0.85) / 2),
      color: colorOfStone(s),
    }))
    const mkPaths = vectors.flatMap(vecPaths)
    if (mkMode === 'photo') {
      if (mkImgRef.current) drawMockupPhoto(cv, mkImgRef.current, mkSpan, chestIn, mkOff, mkStones, mkPaths)
      else if (mkStyle) drawMockupEmpty(cv, ['Loading the product photo…', `${mkStyle.brand} ${mkStyle.name}`])
      else drawMockupEmpty(cv, ['Search an S&S style above to mock up', 'on a real product photo —', 'or switch to Illustration.'])
    } else {
      drawMockup(cv, garmentColor, chestIn, dropIn, mkStones, mkPaths, mkOff)
    }
  }, [mockupOpen, garmentColor, chestIn, dropIn, stones, sizes, colorOfStone, vectors, mkMode, mkStyle, mkSpan, mkOff, mkImgTick])
  const downloadMockup = useCallback(() => {
    // toBlob is a callback, so the share sheet on iPadOS is reached from
    // inside Safari's transient-activation window rather than directly from
    // the tap. Encoding a mockup is milliseconds, so it lands well inside the
    // ~5s budget — but that is why nothing slow may be added in front of it.
    mockupCanvasRef.current?.toBlob((b) => {
      if (b) void saveFile('stonecut-mockup.png', b, 'image/png')
    })
  }, [])

  // ---------- production: duplicate / copy-paste / step & repeat ----------
  // Materialise copies of the current selection (or the whole design when
  // nothing is selected) at each offset. Stone elements get fresh element
  // ids + recipe copies so every copy moves/resizes independently; vectors
  // share their base arrays (all edits replace base immutably).
  const materializeCopies = useCallback(
    (offsets: Pt[], selectCopies: boolean) => {
      const stoneIdx = selection.size
        ? [...selection]
        : selVecs.size ? [] : stones.map((_, i) => i)
      const vecIds = selVecs.size ? [...selVecs] : selection.size ? [] : vectors.map((v) => v.id)
      const srcStones = stoneIdx.map((i) => stones[i]).filter(Boolean)
      const srcVecs = vectors.filter((v) => vecIds.includes(v.id))
      if (!srcStones.length && !srcVecs.length) { setStatus('Nothing to copy — add or select a design first'); return }
      pushUndo(stonesRef.current)
      const els = [...new Set(srcStones.map((s) => s.el).filter((e): e is number => e != null))]
      const newStones: Stone[] = []
      const addElements: Elements = {}
      for (const off of offsets) {
        const elMap = new Map<number, number>()
        for (const e of els) {
          const ne = nextEl()
          elMap.set(e, ne)
          const r = elementsRef.current[e]
          if (r) addElements[ne] = { ...r, contours: r.contours.map((c) => c.map((q) => ({ ...q }))) }
        }
        for (const s of srcStones)
          newStones.push({ ...s, x: s.x + off.x, y: s.y + off.y, el: s.el != null ? elMap.get(s.el) : undefined })
      }
      const newVecs: VecItem[] = []
      for (const off of offsets)
        for (const v of srcVecs)
          newVecs.push({ ...v, id: vecSeq.current++, x: v.x + off.x, y: v.y + off.y })
      const baseLen = stones.length
      if (newStones.length) {
        const next = [...stones, ...newStones]
        stonesRef.current = next
        setStones(next)
      }
      if (Object.keys(addElements).length) setElements((prev) => ({ ...prev, ...addElements }))
      if (newVecs.length) setVectors((prev) => [...prev, ...newVecs])
      if (selectCopies) {
        setSelection(new Set(newStones.map((_, i) => baseLen + i)))
        setSelVecs(new Set(newVecs.map((v) => v.id)))
      }
      return { stones: newStones.length, vecs: newVecs.length, copies: offsets.length }
    },
    [selection, selVecs, stones, vectors, pushUndo, nextEl],
  )
  const duplicateSelection = useCallback(() => {
    const r = materializeCopies([{ x: 5, y: 5 }], true)
    if (r) setStatus(`Duplicated — ${r.stones ? `${r.stones} stones` : ''}${r.stones && r.vecs ? ' + ' : ''}${r.vecs ? `${r.vecs} cut-line object${r.vecs === 1 ? '' : 's'}` : ''} (5 mm offset)`)
  }, [materializeCopies])
  // internal clipboard: absolute-position snapshot; each paste lands 8 mm
  // further so repeated pastes don't stack invisibly
  const clipRef = useRef<{ stones: Stone[]; vecs: VecItem[]; elements: Elements; pastes: number } | null>(null)
  const copySelection = useCallback(() => {
    const stoneIdx = [...selection]
    const srcStones = stoneIdx.map((i) => stones[i]).filter(Boolean)
    const srcVecs = vectors.filter((v) => selVecs.has(v.id))
    if (!srcStones.length && !srcVecs.length) { setStatus('Select something to copy first'); return }
    const els = [...new Set(srcStones.map((s) => s.el).filter((e): e is number => e != null))]
    const elements: Elements = {}
    for (const e of els) if (elementsRef.current[e]) elements[e] = elementsRef.current[e]
    clipRef.current = { stones: srcStones.map((s) => ({ ...s })), vecs: srcVecs.map((v) => ({ ...v })), elements, pastes: 0 }
    setStatus(`Copied ${srcStones.length ? `${srcStones.length} stones` : ''}${srcStones.length && srcVecs.length ? ' + ' : ''}${srcVecs.length ? `${srcVecs.length} cut-line object${srcVecs.length === 1 ? '' : 's'}` : ''}`)
  }, [selection, selVecs, stones, vectors])
  const pasteClipboard = useCallback(() => {
    const clip = clipRef.current
    if (!clip) return // silent: a system-image paste is handled by the paste listener
    clip.pastes++
    const off = 8 * clip.pastes
    pushUndo(stonesRef.current)
    const els = [...new Set(clip.stones.map((s) => s.el).filter((e): e is number => e != null))]
    const elMap = new Map<number, number>()
    const addElements: Elements = {}
    for (const e of els) {
      const ne = nextEl()
      elMap.set(e, ne)
      const r = clip.elements[e]
      if (r) addElements[ne] = { ...r, contours: r.contours.map((c) => c.map((q) => ({ ...q }))) }
    }
    const fresh = clip.stones.map((s) => ({ ...s, x: s.x + off, y: s.y + off, el: s.el != null ? elMap.get(s.el) : undefined }))
    const freshVecs = clip.vecs.map((v) => ({ ...v, id: vecSeq.current++, x: v.x + off, y: v.y + off }))
    const baseLen = stonesRef.current.length
    if (fresh.length) {
      const next = [...stonesRef.current, ...fresh]
      stonesRef.current = next
      setStones(next)
    }
    if (Object.keys(addElements).length) setElements((prev) => ({ ...prev, ...addElements }))
    if (freshVecs.length) setVectors((prev) => [...prev, ...freshVecs])
    setSelection(new Set(fresh.map((_, i) => baseLen + i)))
    setSelVecs(new Set(freshVecs.map((v) => v.id)))
    setStatus('Pasted')
  }, [pushUndo, nextEl])
  // step & repeat: grid of copies pitched at selection size + gap
  const [repCols, setRepCols] = useState(2)
  const [repRows, setRepRows] = useState(2)
  const [repGap, setRepGap] = useState(10)
  const stepAndRepeat = useCallback(() => {
    // bbox of what will be copied (same selection rules as materializeCopies)
    const stoneIdx = selection.size ? [...selection] : selVecs.size ? [] : stones.map((_, i) => i)
    const vecIds = selVecs.size ? [...selVecs] : selection.size ? [] : vectors.map((v) => v.id)
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const i of stoneIdx) {
      const st = stones[i]
      if (!st) continue
      const r = holeOf(st) / 2
      minX = Math.min(minX, st.x - r); minY = Math.min(minY, st.y - r)
      maxX = Math.max(maxX, st.x + r); maxY = Math.max(maxY, st.y + r)
    }
    for (const v of vectors) {
      if (!vecIds.includes(v.id)) continue
      const b = vecBox(v)
      minX = Math.min(minX, b.minX); minY = Math.min(minY, b.minY)
      maxX = Math.max(maxX, b.maxX); maxY = Math.max(maxY, b.maxY)
    }
    if (!isFinite(minX)) { setStatus('Nothing to repeat — add or select a design first'); return }
    const pitchX = maxX - minX + repGap
    const pitchY = maxY - minY + repGap
    const offsets: Pt[] = []
    for (let r = 0; r < Math.max(1, repRows); r++)
      for (let c = 0; c < Math.max(1, repCols); c++)
        if (r || c) offsets.push({ x: c * pitchX, y: r * pitchY })
    if (!offsets.length) { setStatus('Set columns or rows above 1 to repeat'); return }
    const res = materializeCopies(offsets, false)
    if (!res) return
    const fullW = maxX - minX + pitchX * (repCols - 1)
    const fullH = maxY - minY + pitchY * (repRows - 1)
    setStatus(
      `Repeated ${repCols} × ${repRows} — ${res.copies} cop${res.copies === 1 ? 'y' : 'ies'} added, layout ${(fullW / 25.4).toFixed(1)}″ × ${(fullH / 25.4).toFixed(1)}″` +
      (minX + fullW > boardWmm || minY + fullH > boardHmm ? ' — runs past the board!' : ''),
    )
  }, [selection, selVecs, stones, vectors, holeOf, repCols, repRows, repGap, materializeCopies, boardWmm, boardHmm])

  // ⌘D / ⌘C / ⌘V — separate listener so it can sit after the callbacks
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return
      if (!(e.metaKey || e.ctrlKey)) return
      if (e.key === 'd') { e.preventDefault(); duplicateSelection() }
      else if (e.key === 'c') copySelection()
      else if (e.key === 'v') pasteClipboard()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [duplicateSelection, copySelection, pasteClipboard])

  const sizeKeys = Object.keys(sizes)
  const editingShape = selectedEl != null && !!elements[selectedEl]?.shapeMeta
  // The outline / fill controls from the Stones and Fill panels, repeated
  // inside Shapes so a shape can be edited without leaving that panel.
  const stoneToolsBlock = (showFill: boolean) => (
    <>
      <div className="grid2">
        <label>Outline design
          <select value={outlineDesign} onChange={(e) => setOutlineDesign(e.target.value as typeof outlineDesign)}>
            <option value="single">Single outline</option>
            <option value="double">{canEcho ? 'Double — echo row outside' : 'Double — needs upsize'}</option>
            <option value="ghost">Ghost — floats outside</option>
            <option value="centerline">Single line</option>
          </select>
        </label>
        <label>Narrow strokes
          <select value={strokePolicy} disabled={outlineDesign === 'centerline'} onChange={(e) => setStrokePolicy(e.target.value as typeof strokePolicy)}>
            <option value="auto">Auto fallback</option>
            <option value="walls">Force walls</option>
          </select>
        </label>
      </div>
      <label className="row">
        <input type="checkbox" checked={uniformRhythm} onChange={(e) => setUniformRhythm(e.target.checked)} />
        Uniform rhythm — verticals match horizontals
      </label>
      {showFill && (
        <label>Fill style
          <select value={fillStyle} onChange={(e) => setFillStyle(e.target.value as typeof fillStyle)}>
            <option value="brick">Brick — offset rows</option>
            <option value="grid">Grid — aligned rows</option>
            <option value="concentric">Concentric — rows following the stroke</option>
            <option value="radial">Radial — rays from the center</option>
          </select>
        </label>
      )}
    </>
  )
  // Stone size inline where things get added (Text, Shapes, Image). It is
  // the ACTIVE LAYER's size — the same control as the Layers panel, within
  // reach — so a change re-stones whatever is already on that layer.
  const layerSizeRow = (showFill: boolean) => {
    const t = layerTotals.get(activeLayerId)
    const busy = (t?.stones ?? 0) + (t?.lines ?? 0) > 0
    return (
      <div className="sizeinfo layerrow">
        <div>Adding to layer <b>{activeLayer.name}</b>{busy ? <span> · {t?.stones ?? 0} stones already on it</span> : <span> · empty</span>}</div>
        <div className="grid2">
          <label>Stone size
            <select value={activeLayer.size} onChange={(e) => setLayerSize(activeLayerId, 'size', e.target.value)}>
              {sizeKeys.map((k) => <option key={k} value={k}>{k} · hole {sizes[k].holeMm} mm</option>)}
            </select>
          </label>
          {showFill && (
            <label>Fill stone
              <select value={activeLayer.fillSize} onChange={(e) => setLayerSize(activeLayerId, 'fillSize', e.target.value)}>
                {sizeKeys.map((k) => <option key={k} value={k}>{k} · hole {sizes[k].holeMm} mm</option>)}
              </select>
            </label>
          )}
        </div>
        {busy && (
          <>
            <div className="dim">Changing the size re-stones everything on this layer.</div>
            <button onClick={addLayer}>+ New layer for a different size</button>
          </>
        )}
        <div className="chiprow" style={{ marginTop: 8, marginBottom: 0, alignItems: 'center' }}>
          <span className="dim" style={{ margin: '0 4px 0 0' }}>Outline spacing {gap} mm</span>
          {[['Dense', 0.5], ['Standard', 0.8], ['Open', 3], ['Scatter', 8]].map(([name, v]) => (
            <button key={name as string} className={`chip ${gap === v ? 'active' : ''}`} onClick={() => setGap(v as number)}>{name}</button>
          ))}
        </div>
        {gap >= 3 && (
          <div className="dim" style={{ color: '#e8d5a0' }}>
            {gap >= 8 ? 'Scatter' : 'Open'} spacing leaves {gap} mm between stones: outlines come out as dots and fills spread out. Use Standard for solid work.
          </div>
        )}
      </div>
    )
  }
  // memoised: a fresh object every render made the stone-canvas effect
  // repaint ALL stones on every unrelated state change
  const stoneColor = useMemo(() => {
    const m: Record<string, string> = {}
    sizeKeys.forEach((k, i) => { m[k] = `hsl(${(i * 47) % 360} 70% 60%)` })
    return m
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sizeKeys.join(',')])

  // Cached path data per cut-line object. Rebuilding the d string from a
  // 30 000-point traced mascot on EVERY render (every drag mousemove) froze
  // the app; the base array is immutable, so the string is cached by
  // reference and the browser skips re-parsing an unchanged attribute.
  const vecDCache = useRef(new WeakMap<Pt[][], string>())
  const vecD = useCallback((base: Pt[][]): string => {
    let d = vecDCache.current.get(base)
    if (!d) { d = pathsToD(base); vecDCache.current.set(base, d) }
    return d
  }, [])

  // workspace always fills the viewport; grows past it when the design does
  const previewW = previewLive && textPreview ? textPreview.widthMm + 30 : 0
  const previewH = previewLive && textPreview ? previewOffsetY + textHeight + 20 : 0
  const canvasW = Math.max(job.widthMm + 20, previewW, avail.w / zoom, boardWmm + 20)
  const canvasH = Math.max(job.heightMm + 20, previewH, (avail.h - 36) / zoom, boardHmm + 20)

  // BITMAP STONE LAYER. Thousands of SVG <circle> nodes made the browser
  // repaint the whole vector tree on every scroll and re-reconcile it on
  // every state change — large designs crawled. One canvas paint replaces
  // all of them; the SVG keeps only the grid, preview path, and events.
  useEffect(() => {
    const cv = stoneCanvasRef.current
    if (!cv) return
    const cssW = canvasW * zoom
    const cssH = canvasH * zoom
    const dpr = Math.min(2, window.devicePixelRatio || 1, 8192 / cssW, 8192 / cssH, Math.sqrt(16_000_000 / (cssW * cssH)))
    cv.style.width = `${cssW}px`
    cv.style.height = `${cssH}px`
    cv.width = Math.round(cssW * dpr)
    cv.height = Math.round(cssH * dpr)
    const ctx = cv.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, cssW, cssH)
    const dot = (x: number, y: number, r: number, fill: string, alpha: number, ring?: string) => {
      ctx.globalAlpha = alpha
      ctx.fillStyle = fill
      ctx.beginPath()
      ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.fill()
      if (ring) {
        ctx.globalAlpha = 1
        ctx.strokeStyle = ring
        ctx.lineWidth = 2
        ctx.stroke()
      }
    }
    for (const p of imagePreview ?? [])
      dot((p.x + previewOffX) * zoom, (p.y + previewOffsetY) * zoom, ((sizes[p.size ?? curSize]?.holeMm ?? 3) / 2) * zoom, p.color ?? '#8fb0ff', 0.55)
    if (previewLive)
      for (const p of previewStones ?? [])
        dot((p.x + previewOffX) * zoom, (p.y + previewOffsetY) * zoom, ((sizes[p.size ?? curSize]?.holeMm ?? 3) / 2) * zoom, p.color ?? '#8fb0ff', 0.55)
    const paintOrder = stones.map((_, i) => i).sort((p2, q2) => (layerRank.get(layerOf(stones[p2])) ?? 0) - (layerRank.get(layerOf(stones[q2])) ?? 0) || p2 - q2)
    paintOrder.forEach((i) => {
      const s = stones[i]
      if (!layerShown(s)) return
      const color = s.color ?? ((s.layer ?? 'outline') === 'fill' ? layerFor(s).fillColor : layerFor(s).color)
      const x = s.x * zoom, y = s.y * zoom, r = (holeOf(s) / 2) * zoom
      if (simView) {
        drawGem(ctx, x, y, r, color)
        if (selection.has(i)) {
          ctx.strokeStyle = '#fff'
          ctx.lineWidth = 2
          ctx.beginPath()
          ctx.arc(x, y, r, 0, Math.PI * 2)
          ctx.stroke()
        }
      } else {
        dot(x, y, r, color, 0.85, selection.has(i) ? '#fff' : undefined)
      }
    })
    ctx.globalAlpha = 1
  }, [stones, selection, imagePreview, previewStones, previewLive, zoom, canvasW, canvasH, previewOffsetY, previewOffX, sizes, curSize, holeOf, stoneColor, layerFor, layerShown, simView, layerRank])

  const previewPath = useMemo(() => {
    if (!textPreview) return ''
    return textPreview.contours
      .map(
        (c) =>
          'M' +
          c.map((p) => `${((p.x + previewOffX) * zoom).toFixed(1)},${((p.y + previewOffsetY) * zoom).toFixed(1)}`).join('L') +
          'Z',
      )
      .join('')
  }, [textPreview, zoom, previewOffsetY, previewOffX])

  // ---------- vector cuts ----------
  // Put a set of mm polylines on the board as a cut-line item. Closed shapes
  // get their last point joined back to the first so the blade finishes the
  // loop. `at` is the top-left in board mm; default is below the design.
  // CMD-G GROUP. Selected cut-line objects merge into ONE object — their
  // subpaths concatenated, geometry untouched — and Ungroup splits it back.
  // Selected stones spanning several designs merge into one ELEMENT so they
  // pick up and move as a unit (their per-design resize recipes retire).
  const groupSelection = useCallback(() => {
    if (selVecs.size >= 2) {
      const ops = vectors.filter((v) => selVecs.has(v.id))
      const paths = ops.flatMap(vecPaths)
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      for (const pl of paths) for (const q of pl) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y) }
      if (!isFinite(minX)) return
      const first = ops[0]
      const longName = `Group (${ops.map((o) => o.name).join(', ')})`
      const item: VecItem = {
        id: vecSeq.current++,
        name: longName.length > 48 ? `${longName.slice(0, 45)}…` : longName,
        base: paths.map((pl) => pl.map((q) => ({ x: q.x - minX, y: q.y - minY }))),
        baseW: maxX - minX, baseH: maxY - minY, x: minX, y: minY, s: 1,
        ...(first.fill ? { fill: first.fill } : {}), ...(first.stroke ? { stroke: first.stroke } : {}),
        ...(first.strokeW ? { strokeW: first.strokeW } : {}), ...(first.lay != null ? { lay: first.lay } : {}),
      }
      const at = vectors.findIndex((v) => selVecs.has(v.id))
      mutateVectors((prev) => { const rest = prev.filter((v) => !selVecs.has(v.id)); const idx2 = Math.min(at, rest.length); return [...rest.slice(0, idx2), item, ...rest.slice(idx2)] })
      setSelVecs(new Set([item.id]))
      setStatus(`Grouped ${ops.length} objects into one — Ungroup splits it back`)
      return
    }
    if (selection.size) {
      const counts = new Map<number, number>()
      const picked = new Map<number, number>()
      for (const st of stonesRef.current) if (st.el != null) counts.set(st.el, (counts.get(st.el) ?? 0) + 1)
      for (const i of selection) { const el = stonesRef.current[i]?.el; if (el != null) picked.set(el, (picked.get(el) ?? 0) + 1) }
      const el = nextEl()
      pushUndo(stonesRef.current)
      const next = stonesRef.current.map((st, i) => (selection.has(i) ? { ...st, el } : st))
      stonesRef.current = next
      setStones(next)
      // recipes retire only for designs absorbed WHOLE; a partly-grouped
      // design keeps its recipe for the stones left behind
      const absorbed = [...picked].filter(([e, n]) => n === counts.get(e)).map(([e]) => e)
      if (absorbed.length) setElements((prev) => { const n = { ...prev }; for (const e of absorbed) delete n[e]; return n })
      setStatus(`Grouped ${selection.size} stones into one design — double-click picks it up whole`)
      return
    }
    setStatus('Select objects first — shift-click or drag a box, then ⌘G groups them')
  }, [vectors, selVecs, selection, mutateVectors, nextEl, pushUndo])

  // RELEASE HOLES: split each selected object into its outer outline(s) and
  // its interior holes as SEPARATE objects — "ungroup outlines from fills".
  // Stoning the released outline then fills the whole silhouette solid; the
  // hole pieces can be stoned, recoloured or deleted on their own.
  const releaseHoles = useCallback(() => {
    const ops = vectors.filter((v) => selVecs.has(v.id))
    if (!ops.length) { setStatus('Select a cut-line object first'); return }
    const made: VecItem[] = []
    let released = 0
    for (const v of ops) {
      const polys = toMulti(vecPaths(v))
      const mk = (ring: [number, number][], name: string): VecItem | null => {
        if (ring.length < 3) return null
        let mnX = Infinity, mnY = Infinity, mxX = -Infinity, mxY = -Infinity
        for (const [x, y] of ring) { mnX = Math.min(mnX, x); mxX = Math.max(mxX, x); mnY = Math.min(mnY, y); mxY = Math.max(mxY, y) }
        const r0 = ring.map(([x, y]) => ({ x: x - mnX, y: y - mnY }))
        if (r0[0].x !== r0[r0.length - 1].x || r0[0].y !== r0[r0.length - 1].y) r0.push({ ...r0[0] })
        return {
          id: vecSeq.current++, name, base: [r0], baseW: mxX - mnX, baseH: mxY - mnY, x: mnX, y: mnY, s: 1,
          ...(v.fill ? { fill: v.fill } : {}), ...(v.stroke ? { stroke: v.stroke } : {}), ...(v.strokeW ? { strokeW: v.strokeW } : {}), ...(v.lay != null ? { lay: v.lay } : {}),
        }
      }
      for (const poly of polys) {
        const o = mk(poly[0], polys.length > 1 ? `${v.name} outline` : `${v.name} outline`)
        if (o) made.push(o)
        for (const hRing of poly.slice(1)) {
          const hh = mk(hRing, `${v.name} hole`)
          if (hh) { made.push(hh); released++ }
        }
      }
    }
    if (!released) { setStatus('No holes to release — the selected shapes are already solid outlines'); return }
    mutateVectors((prev) => [...prev.filter((v) => !selVecs.has(v.id)), ...made])
    setSelVecs(new Set(made.map((m) => m.id)))
    setStatus(`Released ${released} hole${released === 1 ? '' : 's'} — outline and holes are separate objects; stone the outline to fill it solid`)
  }, [vectors, selVecs, mutateVectors])
  const addVector = useCallback((paths: Pt[][], name: string, at?: Pt, fill?: string, lay?: number, curves = false) => {
    const closed = paths.map((pl) => {
      if (pl.length < 3) return pl
      const a = pl[0], b = pl[pl.length - 1]
      return Math.hypot(a.x - b.x, a.y - b.y) > 0.01 ? [...pl, { x: a.x, y: a.y }] : pl
    })
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const pl of closed) for (const q of pl) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y) }
    if (!isFinite(minX)) { setStatus('Nothing to cut in that'); return null }
    let base = closed.map((pl) => pl.map((q) => ({ x: q.x - minX, y: q.y - minY })))
    // A trace comes out of marching squares as a POLYLINE: zoom in and you
    // see the straight runs between points ("why is this trace just lines
    // and no curves?"). Fit a curve through them so the object is made of
    // real Bézier segments — smooth at any zoom, and the Node tool gets
    // handles to pull instead of a thousand corner points.
    let bez: BezPath[] | undefined
    if (curves) {
      bez = base.map((pl) => {
        const n2 = pl.length
        const isClosed = n2 > 2 && Math.hypot(pl[0].x - pl[n2 - 1].x, pl[0].y - pl[n2 - 1].y) < 1e-6
        // traceCurve, NOT smoothThroughPts: a trace has real corners (a
        // star's apex, a letter's stem) and smoothing through them loops
        // the curve past the point
        return traceCurve(isClosed ? pl.slice(0, -1) : pl, isClosed)
      })
      base = bez.map(flattenPath)
    }
    const w = maxX - minX, h = maxY - minY
    // Shrink-to-fit is for objects dropped in with no home of their own. A
    // caller that passes `at` has already decided where and how big — a
    // trace lands ON its reference image at the size it was traced at — and
    // silently scaling that down slides it off the artwork it must register
    // with.
    const sc = at ? 1 : Math.min(1, (boardWmm - 20) / w, (boardHmm - 20) / h)
    const id = vecSeq.current++
    const below = stones.length || vectors.length ? bbox.maxY + 10 : 10
    const y = at ? at.y : Math.max(10, Math.min(below, boardHmm - h * sc - 10))
    const x = at ? at.x : 10
    mutateVectors((prev) => [...prev, { id, name, base, baseW: w, baseH: h, x, y, s: sc, ...(bez ? { bez } : {}), ...(fill ? { fill } : {}), ...(lay != null ? { lay } : {}) }])
    setSelVecs(new Set([id]))
    setSelection(new Set())
    return { id, w, h, scale: sc, lines: base.length }
  }, [boardWmm, boardHmm, stones.length, vectors.length, bbox.maxY, mutateVectors])
  // Text as cut lines: the same font outlines the stone preview is drawn
  // from, placed exactly where the preview shows, cut as a vinyl-style
  // outline instead of holes.
  const textAsCutLines = useCallback(() => {
    if (!textPreview || !textPreview.contours.length) { setStatus('Type some text and pick a font first'); return }
    lastTextRef.current = null // new task — stop morphing the last text commit
    // script fonts overlap letter to letter; unite them so the blade does
    // not cut across the joins (holes in letters are kept)
    const united = booleanPaths('union', [textPreview.contours])
    const r = addVector(united.length ? united : textPreview.contours, text.trim() || 'text', { x: previewOffX, y: previewOffsetY })
    if (!r) return
    setPreviewBaseY(null); setPreviewOffX(10)
    setPreviewLive(false)
    setStatus(`Added "${text.trim()}" as ${r.lines} cut line${r.lines === 1 ? '' : 's'} · ${r.w.toFixed(0)} × ${r.h.toFixed(0)} mm`)
  }, [textPreview, text, previewOffsetY, previewOffX, addVector])
  // One Add button, driven by the Output choice up top.
  // ---------- team names ----------
  // One roster in, one template per player out: each name generates with the
  // Text panel's font / height / spacing / bend / output settings, stacked
  // down the board as its own independent design. ONE undo removes the batch.
  const [teamNames, setTeamNames] = useState('')
  const generateTeamNames = useCallback(() => {
    if (!font) { setStatus('Pick a font first'); return }
    if (!textOutput) { setStatus('Pick an output first — Rhinestones, Cut lines, or Both'); return }
    const names = teamNames.split('\n').map((s) => s.trim()).filter(Boolean)
    if (!names.length) { setStatus('Type one name per line first'); return }
    pushUndo(stonesRef.current)
    let cursor = stones.length || vectors.length ? bbox.maxY + 10 : 10
    const freshStones: Stone[] = []
    const addElems: Elements = {}
    const freshVecs: VecItem[] = []
    const failed: string[] = []
    let widest = 0
    // measure every row first so each name can CENTRE on the batch's widest
    // (a roster reads as a column, not a left-aligned list)
    const rowWidth = new Map<string, number>()
    let maxRowW = 0
    for (const name of names) {
      try {
        const base = textToContours(font, name, textHeight, letterSpacing)
        const cs = textBend ? arcContours(base.contours, textBend) : base.contours
        let w = 0
        for (const c of cs) for (const q of c) w = Math.max(w, q.x)
        rowWidth.set(name, w)
        maxRowW = Math.max(maxRowW, w)
      } catch { /* the main loop reports it */ }
    }
    for (const name of names) {
      const xOff = 10 + Math.max(0, (maxRowW - (rowWidth.get(name) ?? 0)) / 2)
      try {
        const base = textToContours(font, name, textHeight, letterSpacing)
        const contours = textBend ? arcContours(base.contours, textBend) : base.contours
        let rowH = 0
        if (wantStones) {
          const pts = contoursToStones(contours, textMode)
          if (!pts.length) { failed.push(name); continue }
          const el = nextEl()
          for (const p of pts) rowH = Math.max(rowH, p.y + (sizes[p.size ?? curSize]?.holeMm ?? 3) / 2)
          freshStones.push(...pts.map((p) => ({ x: p.x + xOff, y: p.y + cursor, size: p.size ?? curSize, color: p.color, layer: p.layer ?? 'outline', el })))
          addElems[el] = { contours: normaliseContours(contours), mode: textMode, wholeWord: true, sx: 1, sy: 1 }
        }
        if (wantLines) {
          const united = booleanPaths('union', [contours])
          const raw = united.length ? united : contours
          const closed = raw.map((pl) => {
            if (pl.length < 3) return pl
            const a = pl[0], b = pl[pl.length - 1]
            return Math.hypot(a.x - b.x, a.y - b.y) > 0.01 ? [...pl, { x: a.x, y: a.y }] : pl
          })
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
          for (const pl of closed) for (const q of pl) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y) }
          if (isFinite(minX)) {
            freshVecs.push({
              id: vecSeq.current++,
              name,
              base: closed.map((pl) => pl.map((q) => ({ x: q.x - minX, y: q.y - minY }))),
              baseW: maxX - minX,
              baseH: maxY - minY,
              x: xOff,
              y: cursor,
              s: 1,
            })
            rowH = Math.max(rowH, maxY - minY)
          }
        }
        if (!rowH) { failed.push(name); continue }
        let rowW = 0
        for (const c of contours) for (const q of c) rowW = Math.max(rowW, q.x)
        widest = Math.max(widest, rowW + 10)
        cursor += rowH + 12
      } catch {
        failed.push(name)
      }
    }
    const made = names.length - failed.length
    if (!made) { setStatus('No templates made — check the font and height (every name failed)'); return }
    if (freshStones.length) {
      const next = [...stonesRef.current, ...freshStones]
      stonesRef.current = next
      setStones(next)
    }
    if (Object.keys(addElems).length) setElements((prev) => ({ ...prev, ...addElems }))
    if (freshVecs.length) setVectors((prev) => [...prev, ...freshVecs])
    setSelection(new Set())
    setSelVecs(new Set())
    setStatus(
      `Made ${made} name template${made === 1 ? '' : 's'} — layout runs to ${(cursor / 25.4).toFixed(1)}″ down the board` +
      (cursor > boardHmm ? ` (past the ${boardHIn}″ media — load longer material or cut in batches)` : '') +
      (widest > boardWmm ? ` · widest name is ${(widest / 25.4).toFixed(1)}″ — WIDER than the ${boardWIn}″ media, lower the Height` : '') +
      (failed.length ? ` · failed: ${failed.join(', ')}` : '') +
      ' · counts are in Production',
    )
    // The new rows stack BELOW everything on the board — often outside the
    // current view, which read as "nothing happened". Show the whole design.
    window.setTimeout(fitDesign, 60)
  }, [font, textOutput, teamNames, textHeight, letterSpacing, textBend, textMode, wantStones, wantLines, contoursToStones, sizes, curSize, stones.length, vectors.length, bbox.maxY, boardHmm, boardHIn, boardWmm, boardWIn, pushUndo, fitDesign, nextEl])

  const addTextOutput = useCallback(() => {
    if (!textOutput) { setStatus('Pick an output first — Rhinestones, Cut lines, or Both'); return }
    if (wantStones) generateText()
    if (wantLines) textAsCutLines()
  }, [textOutput, wantStones, wantLines, generateText, textAsCutLines])
  const addTextLabel = textOutput === 'lines'
    ? 'Add cut lines'
    : textOutput === 'both'
      ? (pendingText ? `Add ${pendingText} stones + cut lines` : 'Add stones + cut lines')
      : (pendingText ? `Add ${pendingText} text stones to design` : 'Add text stones')

  // Starting width so the artwork's MEDIAN stroke holds two wall rows at
  // the current stone size — the analyzer already measured stroke deciles.
  // The thin tail (whisker hairlines) is ignored: despeckle drops what
  // can't hold stones anyway. Bold logos clamp to the 100mm floor.
  const suggestWidth = useCallback((a: ImageAnalysis): number | null => {
    if (!a.sampleW || !a.strokeDeciles?.length) return null
    const p50 = a.strokeDeciles[4] ?? a.strokePx
    if (!p50) return null
    const hole = sizes[curSize]?.holeMm ?? 3.4
    // 0.55 x pitch: the median stroke carries a clean CENTERLINE row —
    // detailed art reads right with spines, demanding two wall rows
    // oversized everything. Calibrated on the WASHED DADS wildcat, where
    // 220mm at SS10 was the empirically good size.
    const w = (((hole + hardGapOf(gap)) * 0.55) / p50) * a.sampleW
    if (!isFinite(w) || w <= 0) return null
    return Math.min(400, Math.max(100, Math.round(w / 10) * 10))
  }, [sizes, curSize, gap])
  // Load a raster file into the image pipeline: auto-pick settings that
  // make the artwork the design, so a light logo or transparent background
  // doesn't silently yield nothing. Shared by the file input and canvas drop.
  // Every upload funnels through here, so this is also where an iPhone HEIC
  // becomes a JPEG the rest of the app can decode. `silhouette` is Auto's
  // photo path: the file is a cut-out subject and its whole opaque area is
  // the design. Resolves to the file actually loaded, or null on failure.
  const loadImageFile = useCallback(async (f0: File, opts?: { silhouette?: boolean }): Promise<File | null> => {
    let f = f0
    try {
      if (await looksHeic(f0)) setStatus(`Converting ${f0.name} from HEIC…`)
      f = await normaliseImageFile(f0)
    } catch (e) {
      setStatus(e instanceof Error ? e.message : `Could not read ${f0.name}`)
      return null
    }
    setImageFile(f)
    try {
      const a = await analyzeImage(f, imgWidth, (sizes[curSize]?.holeMm ?? 3.4) + gap, !!opts?.silhouette)
      setImgThreshold(a.threshold)
      setImgInvert(a.invert)
      setImgAlphaKey(a.alphaKey)
      setImgLinework(a.linework)
      applyStrokeStyle(a)
      // Auto Detail. Bold (weld fine detail) when BOTH hold:
      //  - closing would actually add material (there is sub-pitch detail
      //    to weld — closeGain probes the real operation on the sample);
      //  - stroke widths are MIXED (p90/p50 >= 2): wide bodies plus a thin
      //    tail is the mascot-fur fingerprint. Uniformly thin art (serif,
      //    script) centerlines fine as drawn, and welding only bridges
      //    letters. Calibrated: wildcat gain .44 ratio 2.5 -> Bold;
      //    serif gain .62 ratio 1.5 -> Fine; bold logo gain .03 -> Fine.
      const p50 = a.strokeDeciles?.[4] ?? 0
      const ratio = p50 > 0 ? (a.strokeDeciles?.[8] ?? p50) / p50 : 1
      const autoDetail: typeof imgDetail =
        a.closeGain > 0.3 && ratio >= 2 ? 'bold'
        : a.closeGain > 0.15 && ratio >= 2 ? 'smooth'
        : 'fine'
      setImgDetail(autoDetail)
      const sw = suggestWidth(a)
      const detailNote = autoDetail !== 'fine' ? ` · Detail: ${autoDetail} (fine texture welded — the chips override)` : ''
      // GROW-ONLY: the suggestion exists so fine detail can hold stones.
      // Shrinking a deliberately large design is never that — a solid logo's
      // huge median stroke clamped the width to 100mm and a 250mm design
      // silently committed at 100 ("why did it create stones so small?").
      if (sw && sw > imgWidth + 10) {
        setImgWidth(sw)
        setStatus(`${f.name} — ${a.note} · sized to ${sw} mm (${(sw / 25.4).toFixed(1)}″) so the detail holds ${curSize} stones${detailNote}`)
      } else {
        setStatus(`${f.name} — ${a.note}${detailNote}`)
      }
      // quiet text detection — an offer when it finds lettering, never a gate
      // (a cut-out photo has no lettering worth offering to retype)
      if (!opts?.silhouette) void detectText(f, a.threshold).then((r) => {
        if (r) { setImgOcr(r); setImgOcrText(r.text) }
      }).catch(() => {})
      return f
    } catch (e) {
      setStatus(`Could not read ${f.name}${e instanceof Error && e.message ? ` — ${e.message}` : ''}`)
      return null
    }
  }, [imgWidth, sizes, curSize, gap, applyStrokeStyle, suggestWidth])

  // AUTO: any upload → a stone preview, no settings. Flat art and
  // transparent-background art go straight to the trace that already handles
  // them; a photograph first has its subject cut out on this machine
  // (src/cutout.ts) and is then stoned as a silhouette. Nothing is committed:
  // it ends at the same "Add N image stones" preview a manual trace does.
  const [autoBusy, setAutoBusy] = useState(false)
  const autoHoles = useCallback(async (picked?: File) => {
    const src = picked ?? imageFile
    if (!src) {
      const inp = document.createElement('input')
      inp.type = 'file'
      inp.accept = 'image/*,.heic,.heif'
      inp.onchange = () => { const f = inp.files?.[0]; if (f) void autoHolesRef.current(f) }
      inp.click()
      return
    }
    setAutoBusy(true)
    try {
      if (await looksHeic(src)) setStatus(`Auto: converting ${src.name} from HEIC…`)
      const f = await normaliseImageFile(src)
      setStatus('Auto: looking at the image…')
      const { prepareForAuto } = await import('./cutout')
      const cut = await prepareForAuto(f, (m) => setStatus(`Auto: ${m}`))
      lastImageRef.current = null // a new task, not a re-trace of the last commit
      const loaded = await loadImageFile(cut.file, { silhouette: cut.kind === 'cutout' })
      if (!loaded) return
      if (cut.kind === 'none') {
        // A photo Auto cannot make sense of stays a tracing reference. Arming
        // the trace here would stone the raw photograph: hundreds of speckle
        // holes that look like a result and are not one.
        setTraceArmed(false)
        setImagePreview(null)
        openSection('Image')
        setStatus(`Auto could not use ${src.name}: ${cut.why}. It is on the board to trace over by hand — or try a photo with one clear subject against a plainer background.`)
        return
      }
      setImgMode('both')
      setTraceArmed(true)
      setTraceNonce((n) => n + 1)
      openSection('Image')
      setStatus(cut.kind === 'cutout'
        ? `Auto: subject found in ${src.name} — outline + fill preview is on the board. Press “Add image stones” to keep it, or change the stone size and width first.`
        : `Auto: ${cut.why} — traced as it is. Press “Add image stones” to keep it.`)
    } catch (e) {
      setStatus(`Auto could not process ${src.name}${e instanceof Error && e.message ? ` — ${e.message}` : ''}`)
    } finally {
      setAutoBusy(false)
    }
  }, [imageFile, loadImageFile])
  const autoHolesRef = useRef<(f?: File) => Promise<void>>(async () => {})
  useEffect(() => { autoHolesRef.current = autoHoles })

  const openSection = useCallback((title: string, focusSel?: string) => {
    setWorkspace('all'); setPanelOpen(true)
    const secs = Array.from(document.querySelectorAll<HTMLDetailsElement>('details.sec'))
    const d = secs.find((el) => el.querySelector('summary')?.textContent?.trim() === title)
    if (!d) return
    d.open = true
    // sub-sections (Team names, Multi-color, Scatter…) live inside a parent
    // section — opening the child of a closed parent showed nothing
    for (let p = d.parentElement; p; p = p.parentElement)
      if (p instanceof HTMLDetailsElement) p.open = true
    requestAnimationFrame(() => d.scrollIntoView({ block: 'start', behavior: 'smooth' }))
    if (focusSel) window.setTimeout(() => d.querySelector<HTMLElement>(focusSel)?.focus(), 200)
  }, [])

  // ⌘V with an image on the system clipboard (screenshot, copied web image)
  // loads it straight into the image pipeline.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const t = e.target as HTMLElement
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return
      const item = [...(e.clipboardData?.items ?? [])].find((it) => it.type.startsWith('image/'))
      if (!item) return
      const f = item.getAsFile()
      if (!f) return
      e.preventDefault()
      openSection('Image')
      void loadImageFile(new File([f], f.name || 'pasted-image.png', { type: f.type }))
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [loadImageFile, openSection])

  // Trace Bitmap: the working image becomes a cut-line object — same
  // threshold/invert/transparency settings the stone trace uses, but the
  // contours themselves are the cut (vinyl, a stencil, a template border).
  // The result is a normal cut-line object: node tool, offset, pathfinder
  // and resize all work on it.
  const imageAsCutLines = useCallback(async () => {
    if (!imageFile) { setStatus('Choose an image first'); return }
    // the operator has moved on to the CUT-LINE task: break the stone
    // commit's regenerate-in-place link, or every Threshold tweak made for
    // the trace silently morphs the finished (unselected) stone design
    lastImageRef.current = null
    setStatus('Tracing image to cut lines…')
    try {
      // COLOR-AWARE, like Trace to stones: one threshold only finds the
      // design/background boundary, so a multi-colour logo lost every
      // interior edge (white band's outer ring traced, red-on-navy and
      // navy-on-white boundaries silently missing). Each colour region
      // becomes its own cut-line object, named by its hex.
      const name = imageFile.name.replace(/\.\w+$/, '')
      try {
        const sepPx = imgWidth <= 150 ? 6 : imgWidth <= 300 ? 4 : 3
        const sep = await imageToColorLayers(imageFile, imgWidth, mcColors, sepPx)
        if (sep.layers.length >= 2 && sep.layers[1].share >= 0.08) {
          // every traced colour gets its own LAYER, same as the stone trace
          const layFor = ensureColorLayers(sep.layers.map((L) => L.color))
          let made = 0, lines = 0
          const ids: number[] = []
          // union of every colour layer, in the image frame: this is what
          // the backdrop stays registered to once the trace is moved
          let aMinX = Infinity, aMinY = Infinity, aMaxX = -Infinity, aMaxY = -Infinity
          for (const L of sep.layers) {
            const smooth = smoothCutContours(L.contours, 0.8, sepPx)
            if (!smooth.length) continue
            let mnX = Infinity, mnY = Infinity
            for (const pl of smooth) for (const q of pl) {
              mnX = Math.min(mnX, q.x); mnY = Math.min(mnY, q.y)
              aMinX = Math.min(aMinX, q.x); aMinY = Math.min(aMinY, q.y)
              aMaxX = Math.max(aMaxX, q.x); aMaxY = Math.max(aMaxY, q.y)
            }
            const r = addVector(smooth, `${name} ${L.color}`, refOn ? { x: refBox.x + mnX, y: refBox.y + mnY } : undefined, L.color, layFor.get(L.color), true)
            if (r) { made++; lines += r.lines; ids.push(r.id) }
          }
          // anything already added must not be doubled by the fallback trace
          if (made >= 1) {
            linkRefTrace(ids, aMinX, aMinY, aMaxX, aMaxY)
            setStatus(
              made >= 2
                ? `Traced ${made} color regions into ${lines} cut lines — each color is its own object`
                : `Traced ${lines} cut line${lines === 1 ? '' : 's'} — the Nodes tool cleans up any rough spots`,
            )
            return
          }
        }
      } catch { /* photo-ish art — fall through to the single-threshold trace */ }
      const traced = await imageToCutContours(imageFile, imgWidth, imgThreshold, imgInvert, imgAlphaKey, imgLinework)
      if (!traced.length) { setStatus('Nothing traced — move the Threshold slider or try Invert'); return }
      // land the trace ON the artwork it was traced from, not in the corner.
      // addVector normalizes paths to their own bbox min, but the artwork
      // sits inset from the image's top-left (transparent margins) — add
      // that inset back or the cut lands up-left of the reference by
      // exactly the margin.
      let tMinX = Infinity, tMinY = Infinity, tMaxX = -Infinity, tMaxY = -Infinity
      for (const pl of traced) for (const q of pl) {
        tMinX = Math.min(tMinX, q.x); tMinY = Math.min(tMinY, q.y)
        tMaxX = Math.max(tMaxX, q.x); tMaxY = Math.max(tMaxY, q.y)
      }
      const r = addVector(traced, imageFile.name.replace(/\.\w+$/, ''), refOn && isFinite(tMinX) ? { x: refBox.x + tMinX, y: refBox.y + tMinY } : undefined, undefined, undefined, true)
      if (!r) return
      linkRefTrace([r.id], tMinX, tMinY, tMaxX, tMaxY)
      setStatus(`Traced ${r.lines} cut line${r.lines === 1 ? '' : 's'} · ${r.w.toFixed(0)} × ${r.h.toFixed(0)} mm — the Nodes tool cleans up any rough spots`)
    } catch (e) {
      setStatus(`Trace failed: ${e instanceof Error ? e.message : e}`)
    }
  }, [imageFile, imgWidth, imgThreshold, imgInvert, imgAlphaKey, imgLinework, addVector, refOn, refBox, mcColors, ensureColorLayers, linkRefTrace])

  const shapeAsCutLines = useCallback(() => {
    const { contours } = shapeToContours(shapeKind, shapeW, shapeH)
    const r = addVector(contours, shapeKind)
    if (r) setStatus(`Added ${shapeKind} as a cut line · ${r.w.toFixed(0)} × ${r.h.toFixed(0)} mm`)
  }, [shapeKind, shapeW, shapeH, addVector])
  // Insert artwork straight from the board's right-click menu. The Image
  // section's own file input is the same call; this saves opening a section
  // to start a trace.
  const pickImageFile = useCallback(() => {
    const inp = document.createElement('input')
    inp.type = 'file'
    inp.accept = 'image/*,.heic,.heif'
    inp.onchange = () => {
      const f = inp.files?.[0]
      if (!f) return
      void loadImageFile(f).then(() => openSection('Image'))
    }
    inp.click()
  }, [loadImageFile, openSection])
  const importSvg = useCallback(() => {
    const inp = document.createElement('input')
    inp.type = 'file'
    inp.accept = '.svg,image/svg+xml'
    inp.onchange = async () => {
      const f = inp.files?.[0]
      if (!f) return
      try {
        const r = parseSvgToPaths(await f.text(), f.name.replace(/\.svg$/i, ''))
        // fit onto the board if the file is larger than the media
        const s = Math.min(1, (boardWmm - 20) / r.widthMm, (boardHmm - 20) / r.heightMm)
        const id = vecSeq.current++
        const below = stones.length || vectors.length ? bbox.maxY + 10 : 10
        const y = Math.max(10, Math.min(below, boardHmm - r.heightMm * s - 10))
        mutateVectors((prev) => [...prev, { id, name: r.name, base: r.paths, bez: r.bez, baseW: r.widthMm, baseH: r.heightMm, x: 10, y, s }])
        setSelVecs(new Set([id]))
        const pts = r.paths.reduce((n, p) => n + p.length, 0)
        setStatus(
          `Imported ${r.name}: ${r.paths.length} cut line${r.paths.length === 1 ? '' : 's'}, ${pts} points, ${r.widthMm.toFixed(0)} × ${r.heightMm.toFixed(0)} mm` +
          (s < 1 ? ` (scaled to ${Math.round(s * 100)}% to fit the board)` : '') +
          (r.skipped ? ` · ${r.skipped} text/image element${r.skipped === 1 ? '' : 's'} skipped` : ''),
        )
      } catch (e) {
        setStatus(`SVG import failed: ${e instanceof Error ? e.message : e}`)
      }
    }
    inp.click()
  }, [boardWmm, boardHmm, stones.length, vectors.length, bbox.maxY, mutateVectors])
  const resizeVector = useCallback((id: number, widthMm: number | null, heightMm: number | null) => {
    const apply = (v: VecItem) => {
      if (v.id !== id) return v
      const s = widthMm != null ? widthMm / v.baseW : heightMm != null ? heightMm / v.baseH : v.s
      return isFinite(s) && s > 0 ? { ...v, s } : v
    }
    mutateVectors((prev) => prev.map(apply))
    syncRefToTrace(vectors.map(apply))
  }, [mutateVectors, vectors, syncRefToTrace])
  ;(window as unknown as { __scParseSvg?: unknown }).__scParseSvg = parseSvgToPaths
  ;(window as unknown as { __scColorLayers?: unknown }).__scColorLayers = imageToColorLayers

  // ---------- align / distribute / pathfinder ----------
  // Objects = selected cut-line items + each selected stone element (stones
  // that share an el move as one object; loose stones are objects of their
  // own), each with its bounding box on the board.
  type AlignObj = { key: string; box: Box; vec?: number; el?: number; stone?: number }
  const [alignTo, setAlignTo] = useState<'selection' | 'board'>('selection')
  const alignObjs = useMemo<AlignObj[]>(() => {
    const out: AlignObj[] = []
    for (const v of vectors) if (selVecs.has(v.id)) out.push({ key: `v${v.id}`, box: vecBox(v), vec: v.id })
    const byEl = new Map<number, Box>()
    for (const i of selection) {
      const st = stones[i]
      if (!st) continue
      const r = holeOf(st) / 2
      const b = { minX: st.x - r, minY: st.y - r, maxX: st.x + r, maxY: st.y + r }
      if (st.el == null) { out.push({ key: `s${i}`, box: b, stone: i }); continue }
      const e = byEl.get(st.el)
      byEl.set(st.el, e ? { minX: Math.min(e.minX, b.minX), minY: Math.min(e.minY, b.minY), maxX: Math.max(e.maxX, b.maxX), maxY: Math.max(e.maxY, b.maxY) } : b)
    }
    for (const [el, box] of byEl) out.push({ key: `e${el}`, box, el })
    return out
  }, [vectors, selVecs, selection, stones, holeOf])
  // apply per-object translations as ONE undo step
  const moveObjs = useCallback((moves: Map<string, Pt>) => {
    if (![...moves.values()].some((d) => d.x || d.y)) return
    pushUndo(stonesRef.current)
    const byObj = new Map(alignObjs.map((o) => [o.key, o]))
    const stoneDelta = new Map<number, Pt>()
    const elDelta = new Map<number, Pt>()
    const vecDelta = new Map<number, Pt>()
    for (const [key, d] of moves) {
      const o = byObj.get(key)
      if (!o) continue
      if (o.vec != null) vecDelta.set(o.vec, d)
      else if (o.el != null) elDelta.set(o.el, d)
      else if (o.stone != null) stoneDelta.set(o.stone, d)
    }
    if (stoneDelta.size || elDelta.size)
      setStones((prev) => prev.map((st, i) => {
        const d = stoneDelta.get(i) ?? (st.el != null && selection.has(i) ? elDelta.get(st.el) : undefined)
        return d ? { ...st, x: st.x + d.x, y: st.y + d.y } : st
      }))
    if (vecDelta.size)
      setVectors((prev) => prev.map((v) => { const d = vecDelta.get(v.id); return d ? { ...v, x: v.x + d.x, y: v.y + d.y } : v }))
  }, [alignObjs, selection, pushUndo])
  type AlignEdge = 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom'
  const alignSelected = useCallback((edge: AlignEdge) => {
    if (!alignObjs.length) return
    let t: Box
    if (alignTo === 'board' || alignObjs.length < 2) t = { minX: 0, minY: 0, maxX: boardWmm, maxY: boardHmm }
    else t = alignObjs.reduce((a, o) => ({ minX: Math.min(a.minX, o.box.minX), minY: Math.min(a.minY, o.box.minY), maxX: Math.max(a.maxX, o.box.maxX), maxY: Math.max(a.maxY, o.box.maxY) }), { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity })
    const moves = new Map<string, Pt>()
    for (const o of alignObjs) {
      const b = o.box
      const d: Pt = { x: 0, y: 0 }
      if (edge === 'left') d.x = t.minX - b.minX
      if (edge === 'hcenter') d.x = (t.minX + t.maxX) / 2 - (b.minX + b.maxX) / 2
      if (edge === 'right') d.x = t.maxX - b.maxX
      if (edge === 'top') d.y = t.minY - b.minY
      if (edge === 'vcenter') d.y = (t.minY + t.maxY) / 2 - (b.minY + b.maxY) / 2
      if (edge === 'bottom') d.y = t.maxY - b.maxY
      moves.set(o.key, d)
    }
    moveObjs(moves)
  }, [alignObjs, alignTo, boardWmm, boardHmm, moveObjs])
  // centers: even spacing between object centres, outer two stay put.
  // spacing: equal gaps between neighbouring edges, outer two stay put.
  const distributeSelected = useCallback((axis: 'x' | 'y', mode: 'centers' | 'spacing') => {
    if (alignObjs.length < 3) { setStatus('Select three or more objects to distribute'); return }
    const lo = (b: Box) => (axis === 'x' ? b.minX : b.minY)
    const hi = (b: Box) => (axis === 'x' ? b.maxX : b.maxY)
    const objs = [...alignObjs].sort((a, b) => (lo(a.box) + hi(a.box)) - (lo(b.box) + hi(b.box)))
    const moves = new Map<string, Pt>()
    const n = objs.length
    if (mode === 'centers') {
      const c0 = (lo(objs[0].box) + hi(objs[0].box)) / 2
      const c1 = (lo(objs[n - 1].box) + hi(objs[n - 1].box)) / 2
      objs.forEach((o, i) => {
        const c = (lo(o.box) + hi(o.box)) / 2
        const want = c0 + ((c1 - c0) * i) / (n - 1)
        moves.set(o.key, axis === 'x' ? { x: want - c, y: 0 } : { x: 0, y: want - c })
      })
    } else {
      const span = hi(objs[n - 1].box) - lo(objs[0].box)
      const sizes = objs.reduce((t, o) => t + (hi(o.box) - lo(o.box)), 0)
      const gap = (span - sizes) / (n - 1)
      let cursor = lo(objs[0].box)
      objs.forEach((o) => {
        const d = cursor - lo(o.box)
        moves.set(o.key, axis === 'x' ? { x: d, y: 0 } : { x: 0, y: d })
        cursor += hi(o.box) - lo(o.box) + gap
      })
    }
    moveObjs(moves)
  }, [alignObjs, moveObjs])
  // Pathfinder on the selected cut-line objects (back-most = keeper for
  // Minus Front). Result replaces the operands as one new object.
  const pathfinder = useCallback((op: BoolOp) => {
    // Operands in TRUE PAINT ORDER (layer stack, then array position), so
    // "Minus front" subtracts what is visually in front from what is
    // visually behind. Array order alone stopped matching the board once
    // layers gained a stack — a circle sitting on a higher layer is in
    // front however early it appears in the array.
    const ops = vectors
      .filter((v) => selVecs.has(v.id))
      .map((v, i) => ({ v, i }))
      .sort((p2, q2) => (layerRank.get(layerOf(p2.v)) ?? 0) - (layerRank.get(layerOf(q2.v)) ?? 0) || p2.i - q2.i)
      .map((e) => e.v)
    if (!ops.length || (op !== 'union' && ops.length < 2)) { setStatus(op === 'union' ? 'Select a cut-line object first' : 'Select two or more cut-line objects (shift-click)'); return }
    // union = WELD: trapped slag holes are dropped, counters survive
    const result = op === 'union' ? weldPaths(ops.map(vecPaths)) : booleanPaths(op, ops.map(vecPaths))
    if (!result.length) { setStatus('Nothing left after that operation — the shapes do not overlap'); return }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const pl of result) for (const q of pl) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y) }
    const base = result.map((pl) => pl.map((q) => ({ x: q.x - minX, y: q.y - minY })))
    const id = vecSeq.current++
    const names: Record<BoolOp, string> = { union: 'Unite', difference: 'Minus front', intersection: 'Intersect', xor: 'Exclude' }
    // Self-union keeps the object's name — wrapping it every click grew
    // "Unite (Unite (Unite (…)))". Multi-object results are capped too.
    const longName = ops.length === 1 ? ops[0].name : `${names[op]} (${ops.map((o) => o.name).join(', ')})`
    const shortName = longName.length > 48 ? `${longName.slice(0, 45)}…` : longName
    // the result inherits the back object's fill colour and layer
    const item: VecItem = { id, name: shortName, base, baseW: maxX - minX, baseH: maxY - minY, x: minX, y: minY, s: 1, ...(ops[0].fill ? { fill: ops[0].fill } : {}), ...(ops[0].stroke ? { stroke: ops[0].stroke } : {}), ...(ops[0].lay != null ? { lay: ops[0].lay } : {}) }
    const at = vectors.findIndex((v) => selVecs.has(v.id))
    mutateVectors((prev) => { const rest = prev.filter((v) => !selVecs.has(v.id)); const idx = Math.min(at, rest.length); return [...rest.slice(0, idx), item, ...rest.slice(idx)] })
    setSelVecs(new Set([id]))
    setStatus(`${names[op]}: ${result.length} cut line${result.length === 1 ? '' : 's'}`)
  }, [vectors, selVecs, mutateVectors, layerRank])
  // Offset / inset selected cut-line objects (Inkscape ⌘( / ⌘)): grow or
  // shrink each object's boundary by `offsetMm`. Each object offsets
  // independently and is replaced in place; Undo restores the original.
  const [offsetMm, setOffsetMm] = useState(2)
  const applyOffset = useCallback((dir: 1 | -1) => {
    const ops = vectors.filter((v) => selVecs.has(v.id))
    if (!ops.length) { setStatus('Select a cut-line object first'); return }
    const d = Math.abs(offsetMm) * dir
    if (!d) return
    const replaced = new Map<number, VecItem>()
    let gone = 0
    for (const v of ops) {
      const result = offsetPaths(vecPaths(v), d)
      if (!result.length) { gone++; continue }
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      for (const pl of result) for (const q of pl) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y) }
      replaced.set(v.id, {
        ...v,
        bez: undefined, // an offset is a new polygon; node-editing it rebuilds anchors
        base: result.map((pl) => pl.map((q) => ({ x: q.x - minX, y: q.y - minY }))),
        baseW: maxX - minX,
        baseH: maxY - minY,
        x: minX,
        y: minY,
        s: 1,
      })
    }
    if (!replaced.size) { setStatus(`Inset by ${Math.abs(d)} mm swallows the whole shape — use a smaller amount`); return }
    mutateVectors((prev) => prev.map((v) => replaced.get(v.id) ?? v))
    setStatus(
      `${dir > 0 ? 'Grew' : 'Shrank'} ${replaced.size} object${replaced.size === 1 ? '' : 's'} by ${Math.abs(d)} mm` +
      (gone ? ` · ${gone} skipped (inset swallowed the shape)` : ''),
    )
  }, [vectors, selVecs, offsetMm, mutateVectors])

  // Ungroup: split selected cut-line object(s) into separate objects — one
  // per letter/shape. A contour nested inside another is a hole and stays
  // with its parent; disjoint outer contours whose x-ranges overlap (the dot
  // of an i above its stem) stay together. Very tight kerning can land two
  // letters in one piece — run Ungroup again after nudging them apart.
  // Thin a traced path down to the points that carry its shape. An image
  // trace lands an anchor every few tenths of a millimetre: fine to cut,
  // unusable in the node editor. RDP keeps corners exactly (a corner is by
  // definition the furthest point from its chord) and collapses the smooth
  // runs between them; the survivors are re-smoothed so what is left reads as
  // a curve rather than a polygon. The CUT path stays dense — it is
  // re-flattened from the new curve — so only the editing handles thin out.
  // SMOOTH PATH. Simplify THINS a path (RDP drops points) — it keeps every
  // lump it decides to keep, so a wobbly raster trace stays wobbly. Smoothing
  // is the other operation: relax each point toward the line between its
  // neighbours, repeatedly, which irons out trace facets while the shape
  // holds its position. Corners above a threshold are pinned so letterforms
  // keep their junctions instead of melting (Doc, 2026-12-01).
  const smoothSelectedVectors = useCallback((passes: number) => {
    const ops = vectors.filter((v) => selVecs.has(v.id))
    if (!ops.length) { setStatus('Select a cut-line object first'); return }
    // TAUBIN smoothing: a positive pass (λ) then a negative one (μ), which
    // undoes the shrinkage plain averaging causes. Measured on a jittered
    // circle: plain Laplacian ironed the wobble but pulled the radius in,
    // so 14 passes ended FURTHER from the true circle than 6. The λ/μ pair
    // keeps the size while the wobble still goes.
    const LAMBDA = 0.5, MU = -0.53
    const CORNER = Math.cos((62 * Math.PI) / 180) // sharper than this is a corner: pinned
    const relax = (pl: Pt[], closed: boolean): Pt[] => {
      let cur = pl
      for (let it = 0; it < passes * 2; it++) {
        const W = it % 2 === 0 ? LAMBDA : MU
        const out: Pt[] = cur.map((p, i) => {
          const isEnd = !closed && (i === 0 || i === cur.length - 1)
          if (isEnd) return p
          const a2 = cur[(i - 1 + cur.length) % cur.length]
          const b2 = cur[(i + 1) % cur.length]
          // pin real corners: the turn between the two edges is sharp
          const ux = p.x - a2.x, uy = p.y - a2.y
          const vx = b2.x - p.x, vy = b2.y - p.y
          const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy)
          if (lu > 1e-9 && lv > 1e-9) {
            const cos = (ux * vx + uy * vy) / (lu * lv)
            if (cos < CORNER) return p
          }
          return { x: p.x + ((a2.x + b2.x) / 2 - p.x) * W, y: p.y + ((a2.y + b2.y) / 2 - p.y) * W }
        })
        cur = out
      }
      return cur
    }
    const next = new Map<number, VecItem>()
    for (const v of ops) {
      const curves = vecPaths(v).map((pl) => {
        const n = pl.length
        const closed = n > 2 && Math.hypot(pl[0].x - pl[n - 1].x, pl[0].y - pl[n - 1].y) < 1e-6
        const open = closed ? pl.slice(0, -1) : pl
        if (open.length < 4) return smoothThroughPts(open, closed)
        return smoothThroughPts(relax(open, closed), closed)
      })
      const flat = curves.map(flattenPath)
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      for (const c of flat) for (const q of c) {
        minX = Math.min(minX, q.x); minY = Math.min(minY, q.y)
        maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y)
      }
      if (!isFinite(minX)) continue
      next.set(v.id, {
        ...v,
        base: flat.map((c) => c.map((q) => ({ x: q.x - minX, y: q.y - minY }))),
        bez: transformBez(curves, (q) => ({ x: q.x - minX, y: q.y - minY })),
        baseW: maxX - minX, baseH: maxY - minY, x: minX, y: minY, s: 1,
      })
    }
    if (!next.size) { setStatus('Nothing to smooth'); return }
    mutateVectors((prev) => prev.map((n) => next.get(n.id) ?? n))
    setStatus(`Smoothed ${next.size} object${next.size === 1 ? '' : 's'} — run it again for more, ⌘Z to undo`)
  }, [vectors, selVecs, mutateVectors])

  const simplifySelectedVectors = useCallback((tolMm: number) => {
    const ops = vectors.filter((v) => selVecs.has(v.id))
    if (!ops.length) { setStatus('Select a cut-line object first'); return }
    let before = 0, after = 0
    const next = new Map<number, VecItem>()
    for (const v of ops) {
      const curves = vecPaths(v).map((pl) => {
        const n = pl.length
        const closed = n > 2 && Math.hypot(pl[0].x - pl[n - 1].x, pl[0].y - pl[n - 1].y) < 1e-6
        const open = closed ? pl.slice(0, -1) : pl
        before += open.length
        const thin = simplifyPath(open, tolMm)
        // RDP can take a loop below three points; that is no longer a shape
        const kept = thin.length >= 3 ? thin : open
        after += kept.length
        return smoothThroughPts(kept, closed)
      })
      const flat = curves.map(flattenPath)
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      for (const c of flat) for (const q of c) {
        minX = Math.min(minX, q.x); minY = Math.min(minY, q.y)
        maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y)
      }
      if (!isFinite(minX)) continue
      next.set(v.id, {
        ...v,
        base: flat.map((c) => c.map((q) => ({ x: q.x - minX, y: q.y - minY }))),
        bez: transformBez(curves, (q) => ({ x: q.x - minX, y: q.y - minY })),
        baseW: maxX - minX,
        baseH: maxY - minY,
        x: minX,
        y: minY,
        s: 1,
      })
    }
    if (!next.size) { setStatus('Nothing to simplify'); return }
    mutateVectors((prev) => prev.map((n) => next.get(n.id) ?? n))
    setStatus(`Simplified ${next.size} object${next.size === 1 ? '' : 's'}: ${before} points → ${after} anchors · N to edit them, ⌘Z to undo`)
  }, [vectors, selVecs, mutateVectors])

  const ungroup = useCallback(() => {
    const ops = vectors.filter((v) => selVecs.has(v.id))
    if (!ops.length) { setStatus('Select a cut-line object first'); return }
    // compute every split FIRST (pure), then commit once — state updaters
    // must stay side-effect free
    const splits = new Map<number, VecItem[]>()
    const newIds: number[] = []
    for (const v of ops) {
      {
        const paths = vecPaths(v)
        if (paths.length < 2) continue
        // letters first (keeps an i's dot with its stem), then fall back to
        // one piece per top-level shape — traced art has no columns
        let groups = splitContoursIntoLetters(paths)
        if (groups.length < 2) groups = splitContoursIntoShapes(paths)
        if (groups.length < 2) continue
        const pieces: VecItem[] = groups.map((g, k) => {
          const cs = g.map((i) => paths[i])
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
          for (const c of cs) for (const q of c) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y) }
          const id = vecSeq.current++
          newIds.push(id)
          return {
            id,
            name: `${v.name} ${k + 1}`,
            base: cs.map((c) => c.map((q) => ({ x: q.x - minX, y: q.y - minY }))),
            bez: v.bez && transformBez(g.map((i) => v.bez![i]), (q) => ({ x: q.x * v.s + v.x - minX, y: q.y * v.s + v.y - minY })),
            baseW: maxX - minX,
            baseH: maxY - minY,
            x: minX,
            y: minY,
            s: 1,
          }
        })
        splits.set(v.id, pieces)
      }
    }
    if (!newIds.length) {
      // One outer contour with holes inside it IS one shape — Ungroup has
      // nothing to separate. Release holes is the operation that applies.
      const holey = ops.some((v) => v.base.length > 1)
      setStatus(holey
        ? 'That is one shape with holes inside it, so there are no separate pieces to ungroup — use Release holes to split the outline from its holes.'
        : 'Nothing to ungroup — that object is a single contour.')
      return
    }
    mutateVectors((prev) =>
      prev.flatMap((n) => (splits.has(n.id) ? splits.get(n.id)! : [n])))
    setSelVecs(new Set(newIds))
    setStatus(`Ungrouped into ${newIds.length} objects`)
  }, [vectors, selVecs, mutateVectors])

  // Ungroup a stone text design into per-letter ELEMENTS: each letter gets
  // its own element id and its own recipe slice, so it moves and resizes
  // independently (double-click a letter to grab it).
  const ungroupElement = useCallback(() => {
    const el = selectedEl
    if (el == null) { setStatus('Double-click a stone design first, then ungroup it'); return }
    const r = elementsRef.current[el]
    // Beaded stones carry no Recipe — their path lives in `beads` — so they
    // used to land on "no stored outline to split". Split them by which
    // contour each stone was threaded along; every piece keeps its own bead
    // recipe, so Re-space still works on the parts afterwards.
    const bead = beads[el]
    if (!r && bead) {
      if (bead.contours.length < 2) { setStatus('Nothing to ungroup — these stones follow a single line'); return }
      const ids = bead.contours.map(() => nextEl())
      pushUndo(stonesRef.current)
      const next = stonesRef.current.map((st) => {
        if (st.el !== el) return st
        let best = 0, bestD = Infinity
        bead.contours.forEach((c, k) => { const d = distToPaths([c], st); if (d < bestD) { bestD = d; best = k } })
        return { ...st, el: ids[best] }
      })
      stonesRef.current = next
      setStones(next)
      setBeads((prev) => {
        const out = { ...prev }
        delete out[el]
        ids.forEach((id, k) => { out[id] = { contours: [bead.contours[k]], closed: [bead.closed[k] ?? false] } })
        return out
      })
      setSelection(new Set())
      setStatus(`Ungrouped into ${ids.length} beaded pieces — double-click one to grab it on its own`)
      return
    }
    if (!r) { setStatus('This design has no stored outline to split'); return }
    let groups = splitContoursIntoLetters(r.contours)
    if (groups.length < 2) groups = splitContoursIntoShapes(r.contours)
    if (groups.length < 2) { setStatus('Nothing to ungroup — that design is a single shape'); return }
    const scaled = r.contours.map((c) => c.map((q) => ({ x: q.x * r.sx, y: q.y * r.sy })))
    let sMinX = Infinity, sMinY = Infinity
    for (const c of scaled) for (const q of c) { sMinX = Math.min(sMinX, q.x); sMinY = Math.min(sMinY, q.y) }
    let bMinX = Infinity, bMinY = Infinity
    for (const st of stones) if (st.el === el) { bMinX = Math.min(bMinX, st.x); bMinY = Math.min(bMinY, st.y) }
    const tx = bMinX - sMinX, ty = bMinY - sMinY // recipe space → board space
    const boxes = groups.map((g) => {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      for (const i of g) for (const q of scaled[i]) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y) }
      return { minX: minX + tx, maxX: maxX + tx, minY: minY + ty, maxY: maxY + ty }
    })
    const newEls = groups.map(() => nextEl())
    pushUndo(stonesRef.current)
    const next = stones.map((st) => {
      if (st.el !== el) return st
      let best = 0, bestD = Infinity
      boxes.forEach((b, k) => {
        const inX = st.x >= b.minX - 2 && st.x <= b.maxX + 2
        const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2
        const d = (inX ? 0 : 1e6) + Math.hypot(st.x - cx, st.y - cy)
        if (d < bestD) { bestD = d; best = k }
      })
      return { ...st, el: newEls[best] }
    })
    stonesRef.current = next
    setStones(next)
    setElements((prev) => {
      const out = { ...prev }
      delete out[el]
      groups.forEach((g, k) => {
        out[newEls[k]] = { contours: normaliseContours(g.map((i) => r.contours[i])), mode: r.mode, wholeWord: false, sx: r.sx, sy: r.sy }
      })
      return out
    })
    setSelection(new Set())
    setStatus(`Ungrouped into ${groups.length} letter elements — double-click a letter to select it`)
  }, [selectedEl, stones, beads, pushUndo, nextEl])
  keyActionsRef.current = { group: groupSelection, ungroup, ungroupElement }

  const alignCount = alignObjs.length

  // ---------- right-click context menu on the canvas ----------
  // Right-click selects what's under the cursor (like any design app) and
  // offers the edit actions that make sense for it.
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; mm: Pt; kind: 'vec' | 'stones' | 'empty' } | null>(null)
  // Opened by right-click on a desktop and by a long press on a tablet —
  // there is no right-click on a touchscreen, and without the long press
  // everything in here is unreachable on the iPad.
  const openCtxMenuAt = useCallback((clientX: number, clientY: number) => {
    const p = toMm({ clientX, clientY })
    const slop = Math.max(0.5, slopPx() / zoom)
    const hit = pickStone(p, slop)
    if (hit !== -1) {
      if (!selection.has(hit)) {
        setSelVecs(new Set())
        const el = stones[hit].el
        setSelection(el != null ? stonesOfEl(el) : new Set([hit]))
      }
      setCtxMenu({ x: clientX, y: clientY, mm: p, kind: 'stones' })
      return
    }
    let bestV: number | null = null
    let bestD = slop + 0.3
    for (const v of vectors) {
      const d = distToPaths(vecPaths(v), p)
      if (d < bestD) { bestD = d; bestV = v.id }
    }
    if (bestV != null) {
      if (!selVecs.has(bestV)) { setSelection(new Set()); setSelVecs(new Set([bestV])) }
      setCtxMenu({ x: clientX, y: clientY, mm: p, kind: 'vec' })
      return
    }
    setCtxMenu({ x: clientX, y: clientY, mm: p, kind: 'empty' })
  }, [toMm, zoom, pickStone, selection, stones, stonesOfEl, vectors, selVecs, slopPx])
  const onCanvasContext = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    openCtxMenuAt(e.clientX, e.clientY)
  }, [openCtxMenuAt])
  // onCanvasDown is defined ABOVE this, so the long press reaches the opener
  // through a ref (the same pattern as keyActionsRef).
  openCtxRef.current = openCtxMenuAt
  useEffect(() => {
    if (!ctxMenu) return
    const close = () => { if (performance.now() >= ctxGuardRef.current) setCtxMenu(null) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setCtxMenu(null) }
    window.addEventListener('mousedown', close)
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', close)
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('pointerdown', close); window.removeEventListener('keydown', onKey); window.removeEventListener('blur', close) }
  }, [ctxMenu])

  // ---------- menu bar ----------
  const [showShortcuts, setShowShortcuts] = useState(false)
  // Sidebar sections are plain <details>; the Window menu opens one by title
  // and scrolls it into view (Kevin works at a big browser zoom, so finding
  // a folded section by scrolling is the slow part).
  // ---------- design files on the real file system ----------
  // "Save" writes back to the SAME file like a desktop app (File System
  // Access API; Chrome/Edge, which WebUSB already requires). The handle
  // survives reloads via IndexedDB. Browsers without the API fall back to a
  // download, but files keep the .stonecut name either way.
  const fileHandleRef = useRef<FSFileHandle | null>(null)
  const fileAdoptedRef = useRef(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyRows, setHistoryRows] = useState<VersionSummary[]>([])
  const [historySearch, setHistorySearch] = useState('')
  const [fileName, setFileName] = useState<string | null>(null)
  useEffect(() => {
    void recallHandle().then((h) => {
      if (h && !fileAdoptedRef.current) {
        fileHandleRef.current = h
        setFileName(h.name)
      }
    })
  }, [])
  const adoptHandle = useCallback((h: FSFileHandle | null, name: string | null) => {
    fileAdoptedRef.current = true
    fileHandleRef.current = h
    setFileName(h ? h.name : name)
    void rememberHandle(h)
  }, [])
  const projectContext = useMemo<ProjectContext>(() => ({
    boardWIn, boardHIn, placement, margin, gap, outlineColor, fillColor, boardColor, garmentColor, frameOn, frameMm, activeLayer: activeLayerId,
    cutter: savedProfile ?? { format, gpStep, originCorner, sendConditions, swapAxes, wCircles, overcut, preset: { ...preset }, linePreset: { ...linePreset } },
  }), [boardWIn, boardHIn, placement, margin, gap, outlineColor, fillColor, boardColor, garmentColor, format, gpStep, originCorner, sendConditions, swapAxes, wCircles, overcut, preset, linePreset, savedProfile, frameOn, frameMm, activeLayerId])
  const designJson = useCallback(
    () => JSON.stringify({ v: 2, stones, sizes, elements, vectors, layers, beads, context: projectContext, lastText: lastTextRef.current ? { ...lastTextRef.current, font: undefined } : undefined }),
    [stones, sizes, elements, vectors, layers, beads, projectContext],
  )
  useEffect(() => {
    setRecoveryStatus('Saving recovery…')
    const t = window.setTimeout(() => {
      try {
        if (!stones.length && !vectors.length && recoveryLoadError) { setRecoveryStatus(recoveryLoadError); return }
        localStorage.setItem(DESIGN_KEY, designJson())
        setRecoveryStatus(`Recovery saved ${new Date().toLocaleTimeString()}`)
      } catch {
        setRecoveryStatus('Recovery unavailable — save a design file now')
      }
    }, 400)
    return () => clearTimeout(t)
  }, [stones.length, vectors.length, designJson])
  const saveDesignAs = useCallback(async () => {
    const suggested = fileName ?? `design${DESIGN_EXT}`
    if (!fsSupported) {
      // Desktop app / browsers without the file picker: hand the file to the
      // download machinery, which does show a save panel in the app.
      setStatus('Saving…')
      download(suggested, designJson(), 'application/json')
      setStatus(`Saved ${suggested}`)
      return
    }
    try {
      // Named before the await: if the picker ever fails to appear, the bar
      // says what the app is waiting on instead of looking frozen.
      setStatus('Choose where to save…')
      const h = await pickSaveHandle(suggested)
      if (!h) { setStatus('Save cancelled'); return }
      await writeHandle(h, designJson())
      adoptHandle(h, h.name)
      setStatus(`Saved ${h.name}`)
    } catch (e) {
      setStatus(`Could not save: ${e instanceof Error ? e.message : e}`)
    }
  }, [fileName, designJson, adoptHandle])

  // ---------- production: publish to TShirt Brothers ----------
  // Sends the design to the shop: preview PNG into the TSB art library (so
  // it can be dropped on a garment in the Design Studio and mocked up for a
  // customer), cut SVG + the real stone BOM into the rhinestone tables (so
  // the quote prices off actual stone counts). See src/publish.ts.
  const [publishing, setPublishing] = useState(false)
  const editPublishKey = useCallback(() => {
    const next = window.prompt(
      'TSB publish key (STONECUT_PUBLISH_KEY on the TShirt Brothers server):',
      getPublishKey(),
    )
    if (next == null) return
    try { setPublishKey(next); setStatus(next.trim() ? 'TSB publish key saved for this session' : 'TSB publish key cleared') }
    catch (e) { setStatus(`Could not save key: ${e instanceof Error ? e.message : e}`) }
  }, [])
  const publishToShop = useCallback(async () => {
    if (publishing) return
    if (!stones.length) { setStatus('Nothing to publish — add stones first'); return }
    if (!getPublishKey()) {
      setStatus('Set the TSB publish key first — File ▸ TSB publish key…')
      editPublishKey()
      return
    }
    const suggested = (fileName || '').replace(/\.[a-zA-Z0-9]+$/, '') || 'Rhinestone design'
    const name = window.prompt(`Publish whole rhinestone design (${stones.length} stones) to TShirt Brothers as:\nCut selections, vector lines, and weeding frames are not included.`, suggested)
    if (name == null || !name.trim()) return

    setPublishing(true)
    setStatus('Publishing to TShirt Brothers…')
    try {
      const snapshot = snapshotPublishDesign(stones, sizes, colorOfStone)
      const result = await publishToTsb(buildPublishPayload(name.trim(), snapshot))
      setStatus(
        `Published to TShirt Brothers — ${result.design.stone_count} stones, art library #${result.artLibraryId}. ` +
          'Feature it on /bling from the TSB admin.',
      )
    } catch (e) {
      setStatus(`Publish failed — ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setPublishing(false)
    }
  }, [publishing, stones, sizes, colorOfStone, fileName, editPublishKey])
  const saveDesign = useCallback(async () => {
    const h = fileHandleRef.current
    if (!h || !fsSupported) {
      await saveDesignAs()
      return
    }
    try {
      if (!(await ensureWritable(h))) {
        setStatus(`No permission to write ${h.name} — pick where to save it`)
        await saveDesignAs()
        return
      }
      await writeHandle(h, designJson())
      setStatus(`Saved ${h.name}`)
    } catch {
      // the file moved or was deleted out from under the handle
      await saveDesignAs()
    }
  }, [designJson, saveDesignAs])
  // Replace the whole board with a saved design file — shared by
  // File -> Open and dropping a design file on the board.
  const applyDesignData = useCallback((d: unknown, name: string) => {
    const dd = parseProject(d)
    recoveryLoadError = null
    savedDesign.current = dd
    lastImageRef.current = null
    lastTextRef.current = dd.lastText && font && fontName === dd.lastText.fontName ? { ...dd.lastText, font } : null
    pushUndo(stonesRef.current)
    const loaded = (dd.stones ?? []) as Stone[]
    setStones(loaded)
    setSizes(dd.sizes)
    setElements(dd.elements && typeof dd.elements === 'object' ? dd.elements : {})
    setBeads(dd.beads && typeof dd.beads === 'object' ? dd.beads : {})
    const vecs: VecItem[] = Array.isArray(dd.vectors) ? dd.vectors : []
    setVectors(vecs)
    const lays = resolveLayers(dd.layers, loaded, vecs, dd.sizes, dd.context ?? {})
    setLayers(lays)
    const wantLayer = dd.context?.activeLayer
    setActiveLayerId(wantLayer != null && lays.some((l) => l.id === wantLayer) ? wantLayer : lays[0].id)
    vecSeq.current = vecs.reduce((m, v) => Math.max(m, v.id), 0) + 1
    // never rewind: undo can bring back stones with ids above this file's max
    elSeq.current = Math.max(elSeq.current, loaded.reduce((m, st) => Math.max(m, st.el ?? 0), 0) + 1)
    setSelection(new Set())
    if (dd.context) {
      const c = dd.context
      setBoardWIn(c.boardWIn); setBoardHIn(c.boardHIn); setPlacement(c.placement); setMargin(c.margin); setGap(c.gap)
      setBoardColor(c.boardColor); setGarmentColor(c.garmentColor)
      if (c.frameOn !== undefined) setFrameOn(c.frameOn)
      if (c.frameMm !== undefined) setFrameMm(c.frameMm)
      setSavedProfile(c.cutter)
    } else setSavedProfile(null)
    setStatus(`Opened ${name}: ${loaded.length} stones${dd.context ? ' · saved cutter profile available under Cut' : ''}`)
  }, [pushUndo, font, fontName])
  const importProjectFile = useCallback(() => {
    const inp = document.createElement('input')
    inp.type = 'file'
    inp.accept = `${DESIGN_EXT},.json,application/json`
    inp.onchange = async () => {
      const f = inp.files?.[0]
      if (!f) return
      try {
        applyDesignData(JSON.parse(await readProjectFileText(f)), f.name)
        adoptHandle(null, f.name)
      } catch (e) {
        setStatus(`Could not open: ${e instanceof Error ? e.message : e}`)
      }
    }
    inp.click()
  }, [applyDesignData, adoptHandle])
  const openDesignFile = useCallback(async () => {
    if (!fsSupported) { importProjectFile(); return }
    try {
      const h = await pickOpenHandle()
      if (!h) return
      const f = await h.getFile()
      applyDesignData(JSON.parse(await readProjectFileText(f)), f.name)
      adoptHandle(h, h.name)
    } catch (e) { setStatus(`Could not open: ${e instanceof Error ? e.message : e}. Use File → Import project file instead.`) }
  }, [applyDesignData, adoptHandle, importProjectFile])
  // ⌘S / ⌘⇧S — separate effect so it can live after the save callbacks;
  // preventDefault keeps the browser's own save-page dialog out of the way
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 's' || e.key === 'S')) {
        e.preventDefault()
        if (e.shiftKey) void saveDesignAs()
        else void saveDesign()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [saveDesign, saveDesignAs])
  // ---------- drag & drop onto the board ----------
  // Raster image -> image pipeline, previewed near the drop point.
  // SVG -> cut-line object centered at the drop point.
  // .json -> open as a StoneCut design.
  const [dragOver, setDragOver] = useState(false)
  const onBoardDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    const f = e.dataTransfer.files?.[0]
    if (!f) return
    const p = toMm(e)
    if (/\.svg$/i.test(f.name) || f.type === 'image/svg+xml') {
      try {
        const r = parseSvgToPaths(await f.text(), f.name.replace(/\.svg$/i, ''))
        const s = Math.min(1, (boardWmm - 20) / r.widthMm, (boardHmm - 20) / r.heightMm)
        const at = {
          x: Math.max(0, Math.min(p.x - (r.widthMm * s) / 2, boardWmm - r.widthMm * s)),
          y: Math.max(0, Math.min(p.y - (r.heightMm * s) / 2, boardHmm - r.heightMm * s)),
        }
        const res = addVector(r.paths, r.name, at)
        if (res) setStatus(`Imported ${r.name}: ${res.lines} cut line${res.lines === 1 ? '' : 's'} · ${res.w.toFixed(0)} × ${res.h.toFixed(0)} mm — dropped in place`)
      } catch (err) {
        setStatus(`SVG import failed: ${err instanceof Error ? err.message : err}`)
      }
      return
    }
    if (f.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|hei[cf]|avif)$/i.test(f.name)) {
      // pin the preview near where it was dropped
      setPreviewBaseY(Math.max(10, Math.min(p.y, boardHmm - 30)))
      openSection('Image')
      await loadImageFile(f)
      return
    }
    if (/\.(stonecut|json)$/i.test(f.name)) {
      try {
        applyDesignData(JSON.parse(await readProjectFileText(f)), f.name)
        // a dropped file carries no writable handle — detach so ⌘S asks
        // where to save instead of overwriting the previously open file
        adoptHandle(null, f.name)
      } catch (err) {
        setStatus(`Could not open: ${err instanceof Error ? err.message : err}`)
      }
      return
    }
    setStatus(`Can't use ${f.name} — drop an image, an SVG, or a StoneCut design file`)
  }, [toMm, addVector, loadImageFile, applyDesignData, adoptHandle, openSection, boardWmm, boardHmm])

  const clearAll = useCallback(() => {
    if (stones.length) mutate(() => [])
    if (vectors.length) setVectors([])
    setBeads({})
    setSelVecs(new Set())
    setSelection(new Set())
    setText('')
    setImageFile(null)
    setImagePreview(null)
    setPreviewStones(null)
    setPreviewLive(false)
  }, [stones.length, vectors.length, mutate])
  const selectWhere = useCallback((pred: (s: Stone, i: number) => boolean) => {
    setSelection(new Set(stones.map((st, i) => (pred(st, i) ? i : -1)).filter((i) => i >= 0)))
  }, [stones])
  const expandToDesigns = useCallback(() => {
    const els = new Set<number>()
    for (const i of selection) { const e = stones[i]?.el; if (e != null) els.add(e) }
    selectWhere((st, i) => selection.has(i) || (st.el != null && els.has(st.el)))
  }, [selection, stones, selectWhere])
  const centerOnBoard = useCallback(() => {
    if (!stones.length) return
    const dx = boardWmm / 2 - (bbox.minX + bbox.maxX) / 2
    const dy = boardHmm / 2 - (bbox.minY + bbox.maxY) / 2
    mutate((prev) => prev.map((st) => ({ ...st, x: st.x + dx, y: st.y + dy })))
  }, [stones.length, bbox, boardWmm, boardHmm, mutate])
  // undo/redo live up next to pushUndo now
  const hasSel = selection.size > 0
  const hasStones = stones.length > 0

  // The Edit section's standing wall of per-tool instructions. It hangs off
  // the section header as a tooltip: the one-line version is already in the
  // options bar over the board, and the long form was burying the controls.
  const toolName = tool === 'select' ? 'Select / move' : tool === 'add' ? 'Add / erase' : tool === 'node' ? 'Nodes' : tool === 'draw' ? 'Draw' : 'Pen'
  const toolHelp = tool === 'select'
    ? 'Click a hole to select it, drag to move. Hold Shift while dragging to keep the move straight. Shift-click adds to the selection, drag on empty board boxes a group. Double-click a design to grab all of it: drag its handles to resize (holes stay the same size, the count changes). Arrow keys nudge 0.5 mm (Shift: 5 mm), Delete removes.'
    : tool === 'add'
      ? 'Click empty board to add a hole; clicking an existing hole ERASES it. Switch to Select / move to drag holes.'
      : tool === 'node'
        ? 'Click a cut-line object to edit its curve: drag an anchor to move it, drag a handle to bend the curve (Alt-drag moves one handle on its own), double-click an anchor to switch it between corner and smooth, double-click a segment to add an anchor, shift-click selects several, Delete removes the selected anchors. Diamonds are smooth anchors, squares are corners. Works on cut-line objects (pen paths, imported SVGs, shapes, text cut lines), not on stones.'
        : tool === 'draw'
          ? 'Drag with a stylus, finger or mouse and stones bead along the stroke at the active layer\u2019s stone size and the Stones panel\u2019s spacing. Hold \u21e7 Shift to draw a straight run snapped to 45\u00b0, \u2325 Option to smooth the curve as you draw (hold both to do either mid-stroke). Release to place them; press N afterwards to adjust the path.'
          : 'Click along the line you want \u2014 stones bead along it at the active layer\u2019s stone size and the Stones panel\u2019s spacing. Enter or double-click finishes, clicking the first point closes the loop, Backspace removes the last point, Esc cancels. Press V or Esc (with nothing drawn) to leave the pen.'
  const penHelp = penMode === 'bezier'
    ? 'B\u00e9zier: click to place a corner; press and drag to place a smooth anchor and pull its handles out, like Illustrator\u2019s pen. Click the first anchor to close. Press N afterwards to edit anchors and handles.'
    : penMode === 'curve'
      ? 'Smooth curve: click along the curve you want; it bends through every point. Click the first point to close a smooth loop. Press N afterwards to adjust the handles.'
      : 'Straight: corners at every click. Hold Shift while clicking to keep the segment perfectly horizontal, vertical or at 45\u00b0. Switch Pen shape (in the bar above the board) to B\u00e9zier to draw with handles, or Smooth curve for a curve through your clicks.'
  const editTip = `${toolName} — tools are on the icon rail beside the board (V, A, N, P, D). ${toolHelp}${tool === 'pen' ? ` ${penHelp}` : ''}`
  const sectionItems = ['Layers', 'Text', 'Stones', 'Shapes', 'Templates', 'Image', 'Vector cut', 'Align & Pathfinder', 'Edit', 'Production', 'Material', 'Cut']
  const menus: Menu[] = [
    { label: 'File', items: [
      { label: 'New design', onClick: () => { clearAll(); adoptHandle(null, null) }, disabled: !hasStones && !pending && !vectors.length },
      { label: 'Show start screen', onClick: () => { setStartCardPref(true); setStartCardShown(true); if (hasStones || vectors.length) setStatus('The start screen shows on an empty board — File → New design to clear this one') } },
      { label: 'Open design…', onClick: () => { void openDesignFile() } },
      { label: 'Import project file…', onClick: importProjectFile },
      { label: 'Save named project version…', disabled: !hasStones && !vectors.length, onClick: () => { void (async () => {
        const name = window.prompt('Save a named version on this computer:', fileName ?? 'StoneCut design')
        if (!name?.trim()) return
        try {
          const preview = stones.length ? renderPreviewPng(stones, sizes, colorOfStone, { maxPx: 180 }).dataUrl : undefined
          await saveProjectVersion(name, designJson(), stones.length, preview)
          setStatus(`Saved project version: ${name}`)
        } catch (e) { setStatus(`Could not save version: ${e instanceof Error ? e.message : e}`) }
      })() } },
      { label: 'Browse project versions…', onClick: () => { void listProjectVersions().then((rows) => { setHistoryRows(rows); setHistoryOpen(true) }).catch((e) => setStatus(`Could not read projects: ${e.message}`)) } },
      { label: 'Import vector cut (SVG)…', onClick: importSvg },
      { label: fileName ? `Save — ${fileName}` : 'Save…', shortcut: '⌘S', onClick: () => { void saveDesign() }, disabled: !hasStones && !vectors.length },
      { label: 'Save As…', shortcut: '⌘⇧S', onClick: () => { void saveDesignAs() }, disabled: !hasStones && !vectors.length },
      'sep',
      { label: 'Export SVG (Cricut)…', onClick: () => download(`stonecut-${cutLayerSlug}.svg`, toSVG(framedCutJob), 'image/svg+xml'), disabled: !cutCount || cutBlocked },
      { label: 'Export DXF (laser / other cutters)…', onClick: () => download(`stonecut-${cutLayerSlug}.dxf`, toDXF(framedCutJob), 'application/dxf'), disabled: !cutCount || cutBlocked },
      { label: 'Export plotter file (.plt)…', onClick: () => { try { download(`stonecut-${cutLayerSlug}.plt`, cutData()) } catch (e) { setStatus(e instanceof Error ? e.message : String(e)) } }, disabled: !cutCount || cutBlocked },
      'sep',
      { label: 'Download production package (.zip)…', disabled: !hasStones && !vectors.length, onClick: () => { void (async () => {
        try {
          const { productionPackage } = await import('./production-package')
          const complete = frameOn ? withWeedingFrame(job, job, frameMm) : job
          const archive = await productionPackage(complete, designJson(), fileName ?? 'StoneCut design', colorOfStone)
          const out = await saveFile('stonecut-production.zip', new Blob([archive as BlobPart], { type: 'application/zip' }))
          if (out === 'needs-gesture') { setPendingSave(pendingSaveName()); setStatus('Production package is ready — tap Share file to save it') }
          else if (out !== 'cancelled') setStatus('Production package saved — whole design, per-color templates, preview, counts and guides')
        } catch (e) { setStatus(`Package failed: ${e instanceof Error ? e.message : e}`) }
      })() } },
      { label: 'Download backup', onClick: () => download(`stonecut-backup${DESIGN_EXT}`, designJson(), 'application/json') },
      { label: 'Print work order…', onClick: printWorkOrder, disabled: !hasStones && !vectors.length },
      { label: 'Print 1:1 placement guide…', onClick: printPlacementGuide, disabled: !hasStones && !vectors.length },
      'sep',
      { label: publishing ? 'Publishing to TShirt Brothers…' : '💎 Publish to TShirt Brothers…', onClick: () => { void publishToShop() }, disabled: !hasStones || publishing },
      { label: 'TSB publish key…', onClick: editPublishKey },
      'sep',
      // Omitted entirely without WebUSB (every iOS browser, and the iPad
      // companion): a disabled "Cut on Graphtec" reads as a broken app rather
      // than a platform that cannot host it. Export is the route out there.
      ...(cutterReachable ? [{ label: sending ? 'Sending to Graphtec…' : '⚡ Cut on Graphtec', onClick: () => { void doSend() }, disabled: !cutCount || cutBlocked || sending }] : []),
    ] },
    { label: 'Edit', items: [
      { label: 'Undo', shortcut: '⌘Z', onClick: undo },
      { label: 'Redo', shortcut: '⌘⇧Z', onClick: redo },
      'sep',
      { label: 'Copy', shortcut: '⌘C', disabled: !hasSel && !selVecs.size, onClick: copySelection },
      { label: 'Paste', shortcut: '⌘V', onClick: pasteClipboard },
      { label: 'Duplicate', shortcut: '⌘D', disabled: !hasSel && !selVecs.size && !hasStones && !vectors.length, onClick: duplicateSelection },
      'sep',
      { label: 'Select all', shortcut: '⌘A', onClick: () => selectWhere(() => true), disabled: !hasStones },
      { label: 'Deselect', onClick: () => setSelection(new Set()), disabled: !hasSel },
      { label: 'Delete selected', shortcut: '⌫', disabled: !hasSel, onClick: () => { mutate((prev) => prev.filter((_, i) => !selection.has(i))); setSelection(new Set()) } },
      'sep',
      { label: `Set selected to ${curSize}`, disabled: !hasSel, onClick: () => mutate((prev) => prev.map((st, i) => (selection.has(i) ? { ...st, size: curSize } : st))) },
      { label: 'Re-space selected — current size and spacing', disabled: !hasSel, onClick: respaceSelected },
      { label: 'Resize selection…', disabled: !hasSel && !selVecs.size, onClick: resizeWholeSelection },
      'sep',
      { label: 'Clear all', onClick: clearAll, disabled: !hasStones && !pending },
    ] },
    { label: 'Object', items: [
      { label: 'Select whole design', disabled: !hasSel, onClick: expandToDesigns },
      { label: 'Resize design…', disabled: selectedEl == null, onClick: () => openSection('Edit', 'input[type=number]') },
      { label: 'Ungroup element — split into letters', disabled: selectedEl == null, onClick: ungroupElement },
      'sep',
      { label: 'Bead stones along the selected line', disabled: !selVecs.size, onClick: () => stoneSelectedVectors('bead') },
      { label: 'Stone selected shape — outline', disabled: !selVecs.size, onClick: () => stoneSelectedVectors('outline') },
      { label: 'Stone selected shape — outline + fill', disabled: !selVecs.size, onClick: () => stoneSelectedVectors('both') },
      { label: 'Stone selected shape — fill only', disabled: !selVecs.size, onClick: () => stoneSelectedVectors('fill') },
      'sep',
      ...layers.filter((l) => l.id !== activeLayerId).map((l) => ({
        label: `Move selection to ${l.name}`,
        disabled: !selection.size && !selVecs.size,
        onClick: () => moveSelectionToLayer(l.id),
      })),
      'sep',
      { label: 'Rotate 90° CW', disabled: !selection.size && !selVecs.size, onClick: () => rotateSelection(90) },
      { label: 'Rotate 90° CCW', disabled: !selection.size && !selVecs.size, onClick: () => rotateSelection(-90) },
      { label: 'Flip horizontal', disabled: !selection.size && !selVecs.size, onClick: () => flipSelection('h') },
      { label: 'Flip vertical', disabled: !selection.size && !selVecs.size, onClick: () => flipSelection('v') },
      'sep',
      { label: 'Move to origin corner', disabled: !hasStones, onClick: () => placeFromOrigin(0.5, 0.5) },
      { label: 'Center on board', disabled: !hasStones, onClick: centerOnBoard },
      'sep',
      { label: 'Align left', disabled: !alignCount, onClick: () => alignSelected('left') },
      { label: 'Align horizontal centers', disabled: !alignCount, onClick: () => alignSelected('hcenter') },
      { label: 'Align right', disabled: !alignCount, onClick: () => alignSelected('right') },
      { label: 'Align top', disabled: !alignCount, onClick: () => alignSelected('top') },
      { label: 'Align vertical centers', disabled: !alignCount, onClick: () => alignSelected('vcenter') },
      { label: 'Align bottom', disabled: !alignCount, onClick: () => alignSelected('bottom') },
      { label: 'Distribute horizontally', disabled: alignCount < 3, onClick: () => distributeSelected('x', 'centers') },
      { label: 'Distribute vertically', disabled: alignCount < 3, onClick: () => distributeSelected('y', 'centers') },
      'sep',
      { label: 'Group selection', shortcut: '⌘G', disabled: selVecs.size < 2 && !selection.size, onClick: groupSelection },
      { label: 'Ungroup — split into pieces', disabled: !selVecs.size, onClick: ungroup },
      { label: 'Smooth path — light', disabled: !selVecs.size, onClick: () => smoothSelectedVectors(2) },
      { label: 'Smooth path — medium', disabled: !selVecs.size, onClick: () => smoothSelectedVectors(6) },
      { label: 'Smooth path — strong', disabled: !selVecs.size, onClick: () => smoothSelectedVectors(14) },
      { label: 'Simplify path — light', disabled: !selVecs.size, onClick: () => simplifySelectedVectors(0.1) },
      { label: 'Simplify path — medium', disabled: !selVecs.size, onClick: () => simplifySelectedVectors(0.25) },
      { label: 'Simplify path — strong', disabled: !selVecs.size, onClick: () => simplifySelectedVectors(0.6) },
      'sep',
      { label: 'Step & repeat…', disabled: !hasStones && !vectors.length, onClick: () => openSection('Production') },
      { label: 'Scatter spray around selection…', disabled: !selection.size && !selVecs.size, onClick: () => openSection('Scatter spray') },
      'sep',
      { label: 'Unite', disabled: !selVecs.size, onClick: () => pathfinder('union') },
      { label: 'Minus front', disabled: selVecs.size < 2, onClick: () => pathfinder('difference') },
      { label: 'Intersect', disabled: selVecs.size < 2, onClick: () => pathfinder('intersection') },
      { label: 'Exclude', disabled: selVecs.size < 2, onClick: () => pathfinder('xor') },
      'sep',
      { label: `Offset path — grow ${offsetMm} mm`, disabled: !selVecs.size, onClick: () => applyOffset(1) },
      { label: `Inset path — shrink ${offsetMm} mm`, disabled: !selVecs.size, onClick: () => applyOffset(-1) },
    ] },
    { label: 'Type', items: [
      { label: 'Add text…', onClick: () => openSection('Text', 'input') },
      { label: 'Add text as cut lines', onClick: textAsCutLines, disabled: !textPreview },
      { label: 'Team names — roster batch…', onClick: () => openSection('Team names', 'textarea') },
      { label: 'Fonts…', onClick: () => { openSection('Text'); setFontOpen(true) } },
      'sep',
      { label: 'Add a shape…', onClick: () => openSection('Shapes') },
      { label: 'Trace an image…', onClick: () => openSection('Image') },
      { label: 'Multi-color trace…', onClick: () => openSection('Multi-color') },
      { label: 'Trace image to cut lines', disabled: !imageFile, onClick: () => { void imageAsCutLines() } },
    ] },
    { label: 'Select', items: [
      { label: 'All', shortcut: '⌘A', disabled: !hasStones, onClick: () => selectWhere(() => true) },
      { label: 'Deselect', disabled: !hasSel, onClick: () => setSelection(new Set()) },
      { label: 'Inverse', disabled: !hasStones, onClick: () => selectWhere((_, i) => !selection.has(i)) },
      'sep',
      { label: 'Outline stones', disabled: !hasStones, onClick: () => selectWhere((st) => (st.layer ?? 'outline') === 'outline') },
      { label: 'Fill stones', disabled: !hasStones, onClick: () => selectWhere((st) => st.layer === 'fill') },
      { label: `Same size as current (${curSize})`, disabled: !hasStones, onClick: () => selectWhere((st) => st.size === curSize) },
      'sep',
      { label: 'Whole design of selection', disabled: !hasSel, onClick: expandToDesigns },
    ] },
    { label: 'View', items: [
      { label: 'Zoom in', shortcut: '⌘+', onClick: () => zoomAbout(zoomRef.current * 1.25) },
      { label: 'Zoom out', shortcut: '⌘−', onClick: () => zoomAbout(zoomRef.current / 1.25) },
      'sep',
      { label: 'Fit design', shortcut: 'F', disabled: !hasStones && !vectors.length, onClick: fitDesign },
      { label: 'Fit sheet', shortcut: '⌘0', onClick: fitSheet },
      { label: 'Actual size', shortcut: '1:1', onClick: () => zoomAbout(PX_PER_MM_100) },
      'sep',
      { label: 'Snap to objects & board (Alt drags free)', checked: snapOn, onClick: () => setSnapOn((o) => !o) },
      // Touch-only, and the one genuinely ambiguous gesture on a tablet: a
      // single finger could reasonably draw or pan. Two fingers always
      // navigate and a Pencil always draws, so this decides nothing else.
      ...(coarsePointer() ? [{
        label: 'One finger draws (off: one finger pans)',
        checked: fingerDraw ?? !penSeenRef.current,
        onClick: () => setFingerDraw((prev) => {
          const next = !(prev ?? !penSeenRef.current)
          safeStorage.setItem(FINGER_DRAW_KEY, next ? 'on' : 'off')
          return next
        }),
      }] : []),
      { label: 'Sparkle simulation — stones as gems', checked: simView, onClick: () => setSimView((o) => !o) },
      { label: 'Garment mockup…', disabled: !hasStones && !vectors.length, onClick: () => setMockupOpen(true) },
      'sep',
      { label: 'Select / move tool', shortcut: 'V', checked: tool === 'select', onClick: () => switchTool('select') },
      { label: 'Add / erase tool', shortcut: 'A', checked: tool === 'add', onClick: () => switchTool('add') },
      { label: 'Node tool — edit path points', shortcut: 'N', checked: tool === 'node', onClick: () => switchTool('node') },
      { label: 'Draw tool — freehand, stones along the stroke', shortcut: 'D', checked: tool === 'draw', onClick: () => switchTool('draw') },
      { label: 'Pen tool — stones along a drawn path', shortcut: 'P', checked: tool === 'pen', onClick: () => setTool('pen') },
      { label: 'Pen: Bézier curves', shortcut: 'B', checked: tool === 'pen' && penMode === 'bezier', onClick: () => { setPenMode('bezier'); setTool('pen') } },
      { label: 'Pen: smooth curve through clicks', shortcut: 'S', checked: tool === 'pen' && penMode === 'curve', onClick: () => { setPenMode('curve'); setTool('pen') } },
      { label: 'Pen: straight segments', shortcut: 'L', checked: tool === 'pen' && penMode === 'straight', onClick: () => { setPenMode('straight'); setTool('pen') } },
    ] },
    { label: 'Window', items: sectionItems.map((t) => ({ label: t, onClick: () => openSection(t) })) },
    { label: 'Help', items: [
      { label: 'Keyboard shortcuts', onClick: () => setShowShortcuts(true) },
      { label: 'Cutter setup notes', onClick: () => openSection('Cut') },
      'sep',
      { label: 'StoneCut on GitHub', onClick: () => window.open('https://github.com/kevinskey/stonecut#readme', '_blank', 'noopener') },
    ] },
  ]

  return (
    <div className={`app${panelOpen ? ' panel-open' : ''}`} data-workspace={workspace}>
      <MenuBar
        brand="StoneCut"
        menus={menus}
        right={<>
          <button className="panel-toggle" aria-expanded={panelOpen} onClick={() => setPanelOpen((v) => !v)}>Tools</button>
          <div className="wsw" role="group" aria-label="Workspace">
            {['all', 'design', 'prepare', 'produce'].map((mode) => (
              <button
                key={mode}
                className={workspace === mode ? 'active' : ''}
                aria-pressed={workspace === mode}
                onClick={() => { setWorkspace(mode); setPanelOpen(true) }}
              >
                {mode === 'all' ? 'All tools' : mode[0].toUpperCase() + mode.slice(1)}
              </button>
            ))}
          </div>
          <span className="recovery-dot" role="status" title={`${recoveryStatus}${release ? ` · build ${release}` : ''} — File → Download backup saves a copy`}>
            {recoveryStatus.startsWith('Recovery saved') ? recoveryStatus.replace('Recovery saved', 'Saved') : recoveryStatus}
          </span>
        </>}
      />
      {historyOpen && <div className="modal-backdrop"><div className="modal" role="dialog" aria-modal="true" aria-label="Project versions" style={{maxWidth:620,maxHeight:'90vh',overflowY:'auto'}}>
        <h3>Project versions on this computer</h3>
        <input aria-label="Search saved projects" placeholder="Search projects" value={historySearch} onChange={(e)=>setHistorySearch(e.target.value)} />
        {historyRows.filter((r)=>r.name.toLowerCase().includes(historySearch.toLowerCase())).map((row)=><div className="project-version" key={row.id}>
          {row.preview && <img src={row.preview} alt="Saved design preview" width="64" height="64" />}
          <span><b>{row.name}</b><br />{new Date(row.createdAt).toLocaleString()} · {row.stones} stones</span>
          <button onClick={()=>{void readProjectVersion(row.id).then((v)=>{applyDesignData(JSON.parse(v.data),v.name);adoptHandle(null,v.name.endsWith(DESIGN_EXT)?v.name:v.name+DESIGN_EXT);setHistoryOpen(false)}).catch((e)=>setStatus(`Could not open version: ${e.message}`))}}>Open</button>
        </div>)}
        {!historyRows.length && <p>No saved versions yet. Use File → Save named project version.</p>}
        <button onClick={()=>setHistoryOpen(false)}>Close</button>
      </div></div>}
      {cutConfirm && (
        <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) setCutConfirm(null) }}>
          <div className="modal" role="dialog" aria-modal="true" style={{ maxWidth: 560, maxHeight: '94vh', overflowY: 'auto' }}>
            <h3>⚡ {cutConfirm.title}</h3>
            <table className="modal-facts"><tbody>
              <tr><td>Cutter</td><td>{cutConfirm.device ?? 'Chrome will select an available Graphtec when sending'}</td></tr>
              {cutConfirm.rows.map(([label, value]) => <tr key={label}><td>{label}</td><td>{value}</td></tr>)}
            </tbody></table>
            {cutConfirm.warnings.map((warning) => <p className="modal-warn" key={warning}>{warning}</p>)}
            <p className="hint">Blade at the front-{cutConfirm.origin === 'br' ? 'right' : 'left'} corner of the material, ORIGIN pressed on the cutter.</p>
            <div className="modal-actions">
              <button onClick={() => setCutConfirm(null)}>Cancel</button>
              <button className="primary" disabled={sending} autoFocus onClick={() => { void doSendNow() }}>⚡ Send confirmed job</button>
            </div>
          </div>
        </div>
      )}
      {mockupOpen && (
        <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) setMockupOpen(false) }}>
          <div className="modal" role="dialog" aria-modal="true" style={{ maxWidth: 580, maxHeight: '94vh', overflowY: 'auto' }}>
            <h3>Garment mockup</h3>
            <div className="chiprow">
              <button className={`chip ${mkMode === 'photo' ? 'active' : ''}`} onClick={() => setMkMode('photo')}>Product photo (S&amp;S)</button>
              <button className={`chip ${mkMode === 'tee' ? 'active' : ''}`} onClick={() => setMkMode('tee')}>Illustration</button>
            </div>
            {mkMode === 'photo' && (
              <>
                <div className="toolrow">
                  <input
                    placeholder="Search S&S styles — gildan 64000, hoodie, comfort colors…"
                    value={mkSearch}
                    onChange={(e) => setMkSearch(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') void searchStyles() }}
                  />
                  <button style={{ width: 'auto' }} onClick={() => { void searchStyles() }}>Search</button>
                </div>
                {mkResults.length > 0 && (
                  <div className="fontlist" style={{ maxHeight: 150 }}>
                    {mkResults.map((r) => (
                      <button key={r.ss_id} onClick={() => { void selectStyle(r) }}>{r.brand} — {r.name}<span>{r.ss_id}</span></button>
                    ))}
                  </div>
                )}
                {mkStyle && (
                  <p className="hint" style={{ margin: '4px 0' }}>
                    <b>{mkStyle.brand} {mkStyle.name}</b>
                    {mkColors.length > 0 && mkColors[mkColorIdx] ? ` · ${mkColors[mkColorIdx].name}` : ''}
                  </p>
                )}
                {mkColors.length > 0 && (
                  <div className="chiprow" style={{ maxHeight: 56, overflow: 'auto' }}>
                    {mkColors.map((c, i) => (
                      <button
                        key={c.name}
                        title={c.name}
                        onClick={() => setMkColorIdx(i)}
                        style={{
                          width: 20, height: 20, padding: 0, margin: 0, borderRadius: '50%', flex: 'none',
                          background: c.hex ?? '#888',
                          border: i === mkColorIdx ? '2px solid #f0b95e' : '1px solid #555',
                        }}
                      />
                    ))}
                  </div>
                )}
              </>
            )}
            <canvas
              ref={mockupCanvasRef}
              // cap by viewport HEIGHT too: at full 520px width the 620px-tall
              // canvas pushed the view/size controls and the customer-PNG
              // button below the fold on a laptop screen
              style={{ borderRadius: 8, width: 'auto', maxWidth: '100%', maxHeight: 'min(48vh, 620px)', display: 'block', margin: '0 auto', cursor: 'grab', touchAction: 'none' }}
              onPointerDown={(e) => { mkDrag.current = { x: e.clientX, y: e.clientY }; e.currentTarget.setPointerCapture(e.pointerId) }}
              onPointerMove={(e) => {
                const d = mkDrag.current
                if (!d) return
                const k = MOCKUP_W / e.currentTarget.getBoundingClientRect().width
                setMkOff((o) => ({ x: o.x + (e.clientX - d.x) * k, y: o.y + (e.clientY - d.y) * k }))
                mkDrag.current = { x: e.clientX, y: e.clientY }
              }}
              onPointerUp={() => { mkDrag.current = null }}
            />
            <div className="grid3" style={{ marginTop: 8 }}>
              {mkMode === 'tee' ? (
                <label>Garment
                  <input type="color" value={garmentColor} onChange={(e) => setGarmentColor(e.target.value)} style={{ width: '100%', height: 30, padding: 0 }} />
                </label>
              ) : (
                <label>View
                  <select value={mkView} onChange={(e) => setMkView(e.target.value as typeof mkView)}>
                    <option value="front">Front</option>
                    <option value="back">Back</option>
                  </select>
                </label>
              )}
              <label>Chest width
                <select value={chestIn} onChange={(e) => setChestIn(+e.target.value)}>
                  <option value={18}>S — 18″</option>
                  <option value={20}>M — 20″</option>
                  <option value={22}>L — 22″</option>
                  <option value={24}>XL — 24″</option>
                  <option value={26}>2XL — 26″</option>
                </select>
              </label>
              {mkMode === 'tee' ? (
                <label>Below collar
                  <select value={dropIn} onChange={(e) => setDropIn(+e.target.value)}>
                    {[2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n}″</option>)}
                  </select>
                </label>
              ) : (
                <label>Photo chest span {mkSpan}%
                  <input type="range" min={40} max={90} value={mkSpan} onChange={(e) => setMkSpan(+e.target.value)} />
                </label>
              )}
            </div>
            <p className="hint">
              Drag the design to position it. Size is true to the chosen chest width
              {mkMode === 'photo' ? ' — nudge “Photo chest span” until the garment edges match the slider’s claim.' : ' — what the customer approves is what the template cuts.'}
            </p>
            <div className="modal-actions">
              <button onClick={() => setMockupOpen(false)}>Close</button>
              <button className="primary" onClick={downloadMockup}>Download PNG for the customer</button>
            </div>
          </div>
        </div>
      )}
      {showShortcuts && (
        <div className="shortcuts">
          <h3>Keyboard shortcuts</h3>
          <p className="hint" style={{ margin: '0 0 8px' }}>
            Tools and modifiers follow Adobe Illustrator: tap a letter to switch tools, <b>hold</b> it to borrow
            one until you let go, and hold <b>⌘</b> any time for the selection arrow.
          </p>
          <div className="scroll">
          <table><tbody>
            <tr><th colSpan={2} style={{ textAlign: 'left', paddingTop: 6 }}>Tools</th></tr>
            <tr><td>V · A · N</td><td>Select / move · Add or erase a hole · Edit nodes</td></tr>
            <tr><td>P · D</td><td>Pen · Draw freehand</td></tr>
            <tr><td>⇧P</td><td>cycle the pen: Bézier → smooth curve → straight</td></tr>
            <tr><td>Hold a tool key</td><td>borrow that tool, release to go back (tap still switches)</td></tr>
            <tr><td>Hold ⌘</td><td>the selection arrow, whatever tool you are in — a pen path in progress is kept</td></tr>
            <tr><td>Esc</td><td>back to Select (cancels an unfinished path first)</td></tr>

            <tr><th colSpan={2} style={{ textAlign: 'left', paddingTop: 6 }}>Draw freehand</th></tr>
            <tr><td>⇧ Shift (hold)</td><td>straight run, snapped to 45° — release to resume curving</td></tr>
            <tr><td>⌥ Option (hold)</td><td>smooth the curve as you draw</td></tr>
            <tr><td>Finish near the start</td><td>closes the shape automatically</td></tr>

            <tr><th colSpan={2} style={{ textAlign: 'left', paddingTop: 6 }}>Pen</th></tr>
            <tr><td>Click · press-drag</td><td>corner anchor · smooth anchor with handles</td></tr>
            <tr><td>⇧ Shift</td><td>constrain the new segment to 45°</td></tr>
            <tr><td>Enter / double-click</td><td>finish · click the first anchor to close</td></tr>
            <tr><td>Backspace</td><td>remove the last anchor</td></tr>

            <tr><th colSpan={2} style={{ textAlign: 'left', paddingTop: 6 }}>Selecting and editing</th></tr>
            <tr><td>Click · ⇧-click</td><td>select · add to the selection</td></tr>
            <tr><td>Double-click</td><td>grab the whole design (shows resize handles)</td></tr>
            <tr><td>⌥-click a stone</td><td>drill in and select that single hole</td></tr>
            <tr><td>Drag on the board</td><td>box-select</td></tr>
            <tr><td>⇧-drag</td><td>move level, plumb or 45°</td></tr>
            <tr><td>⌥-drag</td><td>move without snapping</td></tr>
            <tr><td>⇧ while resizing</td><td>keep the proportions</td></tr>
            <tr><td>Arrows</td><td>nudge 0.5 mm · ⇧: 5 mm</td></tr>
            <tr><td>Delete</td><td>remove the selection</td></tr>
            <tr><td>⌘G / ⇧⌘G</td><td>group / ungroup</td></tr>
            <tr><td>⌘C / ⌘V · ⌘D</td><td>copy / paste · duplicate 5 mm across</td></tr>
            <tr><td>⌘Z / ⌘⇧Z</td><td>undo / redo</td></tr>
            <tr><td>⌘A</td><td>select all</td></tr>

            <tr><th colSpan={2} style={{ textAlign: 'left', paddingTop: 6 }}>View</th></tr>
            <tr><td>F · ⌘0</td><td>fit the design · fit the sheet</td></tr>
            <tr><td>⌘+ / ⌘−</td><td>zoom in / out</td></tr>
            <tr><td>⌘-wheel / pinch</td><td>zoom at the cursor · plain wheel pans</td></tr>
          </tbody></table>
          </div>
          <button onClick={() => setShowShortcuts(false)}>Close</button>
        </div>
      )}
      {/* Below 900 CSS px (a heavily zoomed desktop browser counts) the
          sidebar, and the Cut button pinned in it, is behind "Tools" — so
          Cut also floats over the corner of the board. */}
      <button
        className="primary cut-quick"
        disabled={sending}
        onClick={() => { if (!cutCount || cutBlocked) { setWorkspace('produce'); setPanelOpen(true) } else void doSend() }}
      >{sending ? 'Sending…' : !cutCount ? '⚡ Cut (no design yet)' : cutBlocked ? '⚠ Cut blocked — see why' : '⚡ Cut on Graphtec'}</button>
      <div className="app-body">
      <aside className="panel" style={{ width: panelW, minWidth: panelW }}>
        <div className="statusbar">
          {/* iPadOS only: the share sheet needs a tap of its own. See
              save-target.ts — the file is already packed and waiting. */}
          {pendingSave && (
            <div className="pending-bar">
              <b className="pending">{pendingSave} is ready to save</b>
              <div className="toolrow" style={{ gap: 6, marginTop: 4 }}>
                <button className="primary urgent" onClick={() => { void (async () => {
                  const out = await flushPendingSave()
                  setPendingSave(null)
                  if (out === 'shared' || out === 'downloaded') setStatus(`Saved ${pendingSave}`)
                })() }}>
                  Share file
                </button>
                <button onClick={() => { clearPendingSave(); setPendingSave(null) }}>Discard</button>
              </div>
            </div>
          )}
          {pending > 0 && (
            <div className="pending-bar">
              <b className="pending">{pending} stone{pending === 1 ? '' : 's'} previewed — not added yet</b>
              {/* The Width field and Add button live far down in the Image
                  section; at Kevin's zoom they were off-screen, which read as
                  "can't resize, can't add". Pin them up here with the notice. */}
              <div className="toolrow" style={{ alignItems: 'end', gap: 6, marginTop: 4 }}>
                {pendingImage > 0 && (
                  <label style={{ flex: 'none', width: 96 }}>Width (mm)
                    <input type="number" min={20} max={600} value={imgWidth} onChange={(e) => setRefWidth(+e.target.value)} />
                  </label>
                )}
                <button className="primary urgent" onClick={() => { if (pendingText) addTextOutput(); if (pendingImage) void generateImage() }}>
                  Add {pending} stone{pending === 1 ? '' : 's'}
                </button>
                <button style={{ width: 'auto', flex: 'none' }} onClick={discardPreviews}>Discard</button>
              </div>
            </div>
          )}
          <div>
            {status} · {stones.length} stones{stones.length > 0 && ` · ${((bbox.maxX - bbox.minX) / 25.4).toFixed(2)}×${((bbox.maxY - bbox.minY) / 25.4).toFixed(2)} in`}
            {fromOrigin && placement === 'artboard' && ` · ${fromOrigin.across.toFixed(2)}″ across, ${fromOrigin.feed.toFixed(2)}″ up from origin`}
          </div>
        </div>


        <Section
          title="Layers"
          defaultOpen
          tip="Layers hold stones, cut lines or both. A layer with stones has its own stone size, fill stone and colors, so one project can mix SS10 lettering with an SS16 border. New text, shapes, images and cut lines go on the highlighted layer. Click a layer to work on it — clicking an object on the board jumps to its layer."
        >
          <div className="layers">
            {/* Illustrator convention: the TOP of the list is the top of the
                stack — the array's last layer paints on top, so display
                reversed. The ▲ button raises in both senses at once. */}
            {[...layers].reverse().map((l) => {
              const t = layerTotals.get(l.id)
              const active = l.id === activeLayerId
              const nStones = t?.stones ?? 0, nLines = t?.lines ?? 0
              const showStoneCtl = nStones > 0 || stoneCtlOpen.has(l.id)
              const tally = [
                nStones ? `${nStones} stone${nStones === 1 ? '' : 's'}` : '',
                nLines ? `${nLines} cut line${nLines === 1 ? '' : 's'}` : '',
              ].filter(Boolean).join(' · ') || 'empty'
              return (
                <div key={l.id} className={`layer${active ? ' active' : ''}${l.visible ? '' : ' hidden'}`} onClick={() => setActiveLayerId(l.id)}>
                  <div className="layer-head">
                    <button className={`laybtn${l.visible ? '' : ' off'}`} title={`${l.visible ? 'Hide' : 'Show'} layer · ⌥-click to solo it`}
                      onClick={(e) => { e.stopPropagation(); if (e.altKey) soloLayer(l.id); else updateLayer(l.id, { visible: !l.visible }) }}>{l.visible ? '👁' : '◌'}</button>
                    <button className={`laybtn${l.locked ? ' on' : ''}`} title={`${l.locked ? 'Unlock' : 'Lock'} layer (locked still cuts) · ⌥-click to lock every other layer`}
                      onClick={(e) => { e.stopPropagation(); if (e.altKey) lockOthers(l.id); else updateLayer(l.id, { locked: !l.locked }) }}>{l.locked ? '🔒' : '🔓'}</button>
                    <button className="laybtn" title="Raise layer — later layers draw on top"
                      onClick={(e) => { e.stopPropagation(); moveLayer(l.id, 1) }}>▲</button>
                    <button className="laybtn" title="Lower layer — earlier layers draw underneath"
                      onClick={(e) => { e.stopPropagation(); moveLayer(l.id, -1) }}>▼</button>
                    {renamingLayer === l.id ? (
                      <input className="layer-name" autoFocus defaultValue={l.name} onClick={(e) => e.stopPropagation()}
                        onBlur={(e) => { updateLayer(l.id, { name: e.target.value.trim().slice(0, 64) || l.name }); setRenamingLayer(null) }}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === 'Escape') (e.target as HTMLInputElement).blur() }} />
                    ) : (
                      <span className="layer-name" title="Double-click to rename" onDoubleClick={() => setRenamingLayer(l.id)}>{l.name}</span>
                    )}
                    <span className="layer-count">{tally}</span>
                    {/* Illustrator's target circle: click to select everything
                        on the layer; it fills when the layer holds part of the
                        current selection. */}
                    <button
                      className={`laybtn${selLayerIds.has(l.id) ? ' on' : ''}`}
                      title="Select everything on this layer"
                      onClick={(e) => { e.stopPropagation(); selectLayerContents(l.id) }}
                    >{selLayerIds.has(l.id) ? '◉' : '○'}</button>
                  </div>
                  {!showStoneCtl && (
                    <button className="layer-more" title="Set this layer's stone size and colors before adding rhinestones to it"
                      onClick={(e) => { e.stopPropagation(); setStoneCtlOpen((prev) => new Set(prev).add(l.id)) }}>+ Stone settings</button>
                  )}
                  {active && (
                    <div className="toolrow" style={{ marginTop: 2 }} onClick={(e) => e.stopPropagation()}>
                      <button style={{ fontSize: 10, padding: '2px 6px' }} title="Copy this layer and everything on it" onClick={() => duplicateLayer(l.id)}>Duplicate</button>
                      <button style={{ fontSize: 10, padding: '2px 6px' }} title="Move this layer's objects onto the layer below, then remove it" onClick={() => mergeLayerDown(l.id)}>Merge down</button>
                    </div>
                  )}
                  {showStoneCtl && <>
                    <div className="layer-ctl">
                      <label>Outline
                        <span className="pick" onClick={(e) => e.stopPropagation()}>
                          <input type="color" value={l.color} title="Outline stone color" onChange={(e) => setLayerColor(l.id, 'color', e.target.value)} />
                          <button className={`swatchtog${swatchOpen?.layer === l.id && swatchOpen.which === 'color' ? ' on' : ''}`}
                            aria-expanded={swatchOpen?.layer === l.id && swatchOpen.which === 'color'}
                            title="Lrisy swatches for the outline stone"
                            onClick={() => setSwatchOpen((o) => (o?.layer === l.id && o.which === 'color' ? null : { layer: l.id, which: 'color' }))}>▾</button>
                          <select value={l.size} onChange={(e) => setLayerSize(l.id, 'size', e.target.value)}>
                            {sizeKeys.map((k) => <option key={k} value={k} title={`hole ${sizes[k].holeMm} mm`}>{k}</option>)}
                          </select>
                        </span>
                      </label>
                      <label>Fill
                        <span className="pick" onClick={(e) => e.stopPropagation()}>
                          <input type="color" value={l.fillColor} title="Fill stone color" onChange={(e) => setLayerColor(l.id, 'fillColor', e.target.value)} />
                          <button className={`swatchtog${swatchOpen?.layer === l.id && swatchOpen.which === 'fillColor' ? ' on' : ''}`}
                            aria-expanded={swatchOpen?.layer === l.id && swatchOpen.which === 'fillColor'}
                            title="Lrisy swatches for the fill stone"
                            onClick={() => setSwatchOpen((o) => (o?.layer === l.id && o.which === 'fillColor' ? null : { layer: l.id, which: 'fillColor' }))}>▾</button>
                          <select value={l.fillSize} onChange={(e) => setLayerSize(l.id, 'fillSize', e.target.value)}>
                            {sizeKeys.map((k) => <option key={k} value={k} title={`hole ${sizes[k].holeMm} mm`}>{k}</option>)}
                          </select>
                        </span>
                      </label>
                    </div>
                    {/* IN FLOW, inside the card: the card grows and the cards
                        below are pushed down, so the grid can never be read as
                        belonging to a neighbouring layer. */}
                    {swatchOpen?.layer === l.id && (
                      <div className="swatchpanel" onClick={(e) => e.stopPropagation()}>
                        <b>{l.name}</b> · {swatchOpen.which === 'color' ? 'outline' : 'fill'} colors
                        <Swatches value={swatchOpen.which === 'color' ? l.color : l.fillColor}
                          onPick={(c) => setLayerColor(l.id, swatchOpen.which, c)} />
                      </div>
                    )}
                  </>}
                  {/* Cut-line layers can be PAINTED: the vector fill is the
                      display colour of the layer's shapes (even-odd, counters
                      stay open) — the cut is still the outline. */}
                  {nLines > 0 && (() => {
                    const cur = vectors.find((v) => layerOf(v) === l.id && v.fill)?.fill
                    return (
                      <div className="layer-ctl" onClick={(e) => e.stopPropagation()}>
                        <label>Line fill
                          <span className="pick">
                            <input type="color" value={cur ?? '#888888'} title="Paint this layer's cut-line shapes (display only — the cut is the outline)"
                              onChange={(e) => setVectors((prev) => prev.map((v) => (layerOf(v) === l.id ? { ...v, fill: e.target.value } : v)))} />
                            {cur && (
                              <button style={{ width: 'auto', padding: '2px 8px', fontSize: 11 }}
                                onClick={() => setVectors((prev) => prev.map((v) => (layerOf(v) === l.id ? { ...v, fill: undefined } : v)))}>No fill</button>
                            )}
                          </span>
                        </label>
                        <label>Line color
                          <span className="pick">
                            <input type="color" value={vectors.find((v) => layerOf(v) === l.id && v.stroke)?.stroke ?? '#8fd3ff'} title="Stroke colour of this layer's cut lines — like Illustrator's stroke swatch"
                              onChange={(e) => setVectors((prev) => prev.map((v) => (layerOf(v) === l.id ? { ...v, stroke: e.target.value } : v)))} />
                          </span>
                        </label>
                      </div>
                    )
                  })()}
                </div>
              )
            })}
          </div>
          <div className="toolrow">
            <button onClick={addLayer}>+ New layer</button>
            <button disabled={layers.length < 2} title="Removes every layer with nothing on it (⌘Z undoes)" onClick={deleteEmptyLayers}>Clear empty</button>
            <button disabled={layers.length < 2} title="Deletes the layer and everything on it (⌘Z undoes)" onClick={() => deleteLayer(activeLayerId)}>Delete “{activeLayer.name}”</button>
          </div>
        </Section>

        <Section title="Text">
          {/* Output comes FIRST: no stone holes appear until the user says
              rhinestones; cut-lines-only shows just the letter outlines. */}
          <label>Output</label>
          <div className="chiprow" style={{ marginBottom: 8 }}>
            {([['stones', '💎 Rhinestones'], ['lines', '✂️ Cut lines'], ['both', 'Both']] as const).map(([v, lbl]) => (
              <button key={v} className={`chip ${textOutput === v ? 'active' : ''}`} onClick={() => setTextOutput(v)}>{lbl}</button>
            ))}
          </div>
          {textOutput === null && (
            <div className="sizeinfo">Pick what this text becomes. Rhinestones previews the stone holes; Cut lines cuts the letter outlines themselves (vinyl lettering, a stencil); Both does both, aligned.</div>
          )}
          <label>Text<input value={text} onChange={(e) => setText(e.target.value)} /></label>
          <div className="fontpicker" ref={pickerRef}>
            <label>Font</label>
            <button className="fontbtn" onClick={() => setFontOpen((o) => {
              // Reopening with the last search still in the box shows only the
              // handful of fonts that matched it, which reads as "there are
              // only 3 fonts". Every open starts from the whole library.
              if (!o) { setFontSearch(''); setFontCat('all') }
              return !o
            })}>
              {fontName || 'Choose a font…'}
              <span className="caret">▾</span>
            </button>
            {fontOpen && (
              <div
                className="fontpanel"
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') { e.preventDefault(); moveHighlight(1) }
                  else if (e.key === 'ArrowUp') { e.preventDefault(); moveHighlight(-1) }
                  else if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); setFontOpen(false) }
                }}>
                <div className="searchrow">
                  <input autoFocus value={fontSearch} onChange={(e) => setFontSearch(e.target.value)}
                    placeholder={`Search ${gfonts.length.toLocaleString()} Google fonts…`} />
                  {fontSearch && (
                    <button className="clearbtn" title="Clear search" onClick={() => setFontSearch('')}>×</button>
                  )}
                </div>
                <div className="chiprow">
                  {['all', ...(customFonts.length ? ['custom'] : []), 'display', 'sans-serif', 'serif', 'handwriting', 'monospace'].map((c) => (
                    <button key={c} className={`chip ${fontCat === c ? 'active' : ''}`} onClick={() => setFontCat(c)}>{c}</button>
                  ))}
                </div>
                <div className="fontlist">
                  {!fontMatches.length ? (
                    <div className="empty">No fonts match “{fontSearch}”</div>
                  ) : (
                    fontMatches.map((f, i) => (
                      <button
                        key={f.id}
                        className={`${selFont === f.id ? 'active' : ''} ${hiIdx === i ? 'hi' : ''}`}
                        onClick={() => {
                          // one click picks the font AND puts the panel away —
                          // it buried the rest of the column until Esc
                          // (Kevin, 2026-10-14). Arrow keys still browse live.
                          setHiIdx(i)
                          void loadGFont(f, weight)
                          setFontOpen(false)
                        }}
                      >
                        <FontPreviewName family={f.f} custom={f.id.startsWith('custom:')} />
                        <span>{f.c}</span>
                        {f.id.startsWith('custom:') && (
                          <span
                            className="delx"
                            title={`Remove ${f.f}`}
                            onClick={async (e) => {
                              e.stopPropagation()
                              await deleteFont(f.f).catch(() => {})
                              fontCache.current.delete(f.id)
                              setCustomFonts(await listFonts().catch(() => []))
                              if (selFont === f.id) { setSelFont(''); setFont(null); setFontName('') }
                              setStatus(`Removed ${f.f}`)
                            }}
                          >✕</span>
                        )}
                      </button>
                    ))
                  )}
                </div>
                <p className="hint">↑ ↓ browse fonts live on canvas · Enter / Esc to close</p>
                <label className="filebtn">Install fonts (.ttf / .otf — multiple ok)
                  <input type="file" accept=".ttf,.otf,.woff" multiple onChange={async (e) => {
                    const files = [...(e.target.files ?? [])]
                    e.target.value = '' // same files can be re-picked later
                    if (!files.length) return
                    // parse first — a file that opentype can't read is
                    // rejected up front, never installed
                    let ok = 0
                    const bad: string[] = []
                    let last: { name: string; font: opentype.Font } | null = null
                    for (const f of files) {
                      const name = f.name.replace(/\.(ttf|otf|woff)$/i, '')
                      try {
                        const parsed = await loadFontFile(f)
                        await saveFont(name, await f.arrayBuffer())
                        fontCache.current.set(`custom:${name}`, parsed)
                        last = { name, font: parsed }
                        ok++
                      } catch {
                        bad.push(f.name)
                      }
                    }
                    setCustomFonts(await listFonts().catch(() => []))
                    if (last) {
                      setFont(last.font)
                      setFontName(last.name)
                      setSelFont(`custom:${last.name}`)
                    }
                    setStatus(
                      `Installed ${ok} font${ok === 1 ? '' : 's'}` +
                      (bad.length ? ` · could not parse: ${bad.join(', ')}` : ''),
                    )
                    if (ok && !bad.length) setFontOpen(false)
                  }} />
                </label>
              </div>
            )}
          </div>
          <div className="grid2">
            <label>Weight
              <select value={weight} onChange={(e) => {
                const w = e.target.value as 'bold' | 'regular'
                setWeight(w)
                const gf = gfonts.find((f) => f.id === selFont)
                if (gf) void loadGFont(gf, w)
              }}>
                <option value="bold">Bold</option>
                <option value="regular">Regular</option>
              </select>
            </label>
            {wantStones ? (
              <label>Stone placement
                <select value={textMode} onChange={(e) => setTextMode(e.target.value as StoneMode)}>
                  <option value="outline">Outline only</option>
                  <option value="fill">Solid fill only</option>
                  <option value="both">Outline + fill</option>
                </select>
              </label>
            ) : (
              <div />
            )}
          </div>
          <div className="grid2">
            <label>Height (mm)
              <input type="number" min={10} max={500} value={textHeight} onChange={(e) => setTextHeight(+e.target.value)} />
            </label>
            <label>Width (mm)
              {/* width drives height through the font's fixed aspect; commit
                  on blur/Enter so live typing doesn't re-scale mid-keystroke */}
              <input type="number" min={10} max={2000}
                key={`tw-${textPreview ? Math.round(textPreview.widthMm) : 0}`}
                defaultValue={textPreview ? Math.round(textPreview.widthMm) : undefined}
                disabled={!textPreview}
                onBlur={(e) => {
                  if (!textPreview) return
                  const v = +e.target.value
                  if (!v || Math.abs(v - textPreview.widthMm) < 0.5) return
                  setTextHeight(Math.max(10, Math.min(500, Math.round(textHeight * (v / textPreview.widthMm)))))
                }}
                onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
              />
            </label>
          </div>
          <div className="grid2">
            <label>Letter spacing
              <input type="number" min={0} max={20} value={letterSpacing} onChange={(e) => setLetterSpacing(+e.target.value)} />
            </label>
            <div />
          </div>
          <label>Arc bend {textBend ? `${textBend}°` : '— straight'}
            <input type="range" min={-180} max={180} step={5} value={textBend} onChange={(e) => setTextBend(+e.target.value)} />
          </label>
          {textBend !== 0 && (
            <div className="toolrow">
              <button onClick={() => setTextBend(0)}>Straighten</button>
              <span className="hint" style={{ alignSelf: 'center' }}>letters stay rigid — rotated along the arc, never warped</span>
            </div>
          )}
          {textPreview && (
            <div className="sizeinfo">
              Size: <b>{(textPreview.widthMm / 25.4).toFixed(2)}″ × {(textHeight / 25.4).toFixed(2)}″</b>
              <span> · {Math.round(textPreview.widthMm)} × {textHeight} mm in {fontName}{previewStones ? ` · ${previewStones.length} stones` : ''}</span>
            </div>
          )}
          {textOutput !== 'lines' && layerSizeRow(textMode !== 'outline')}
          {/* The commit button lives HERE too — the Stones section's copy was
              below the fold of a collapsed panel and nobody found it. */}
          <button className={`primary${pendingText ? ' urgent' : ''}`} disabled={!textOutput || !textPreview} onClick={addTextOutput}>
            {addTextLabel}
          </button>
          {!textOutput && textPreview && (
            <p className="hint">
              The text has no stones yet because no Output is chosen above.{' '}
              <button style={{ width: 'auto', padding: '2px 8px', fontSize: 11 }} onClick={() => setTextOutput('stones')}>💎 Make it rhinestones</button>
            </p>
          )}
          <details className="sec sub">
            <summary>Team names</summary>
            <div className="sec-body">
              <p className="hint">
                One name per line — each becomes its own template with the font, height, arc and
                output chosen above, stacked down the board. Spirit-wear rosters in one click.
              </p>
              <textarea
                rows={5}
                value={teamNames}
                onChange={(e) => setTeamNames(e.target.value)}
                placeholder={'ASHLEY\nBRIANNA\nCAMILLE'}
              />
              <button
                className="primary"
                disabled={!font || !textOutput || !teamNames.trim()}
                onClick={generateTeamNames}
              >
                Make {teamNames.split('\n').filter((s) => s.trim()).length || ''} name template{teamNames.split('\n').filter((s) => s.trim()).length === 1 ? '' : 's'}
              </button>
            </div>
          </details>
        </Section>
        <Section
          title="Stones"
          tip={`${activeLayer.name} · outline stone ${curSize} (hole ${sizes[curSize]?.holeMm} mm) · fill stone ${fillSize} (hole ${sizes[fillSize]?.holeMm} mm) — sizes and colors are set per layer in the Layers panel.`}
        >
          {/* Outline and fill are two halves of ONE decision, so they read as
              one panel with two groups rather than two sections a scroll
              apart. The hole size sits above both: it belongs to the layer. */}
          <div className="grid2">
            <label>{curSize} hole ⌀ (mm)
              <input type="number" step={0.1} min={1} max={12} value={sizes[curSize].holeMm}
                onChange={(e) => {
                  const v = +e.target.value
                  setSizes((prev) => ({ ...prev, [curSize]: { ...prev[curSize], holeMm: v } }))
                  const stone = sizes[curSize]?.stoneMm
                  if (stone && v > 0 && v < stone) setStatus(`⚠ ${curSize} hole ${v} mm is SMALLER than its ${stone} mm stone — it cannot seat on the template. Industry default is stone + 0.4 mm (${(stone + 0.4).toFixed(1)}).`)
                }} />
            </label>
            <label className="row" style={{ alignSelf: 'end', marginBottom: 10 }}>
              <input type="checkbox" checked={uniformRhythm} onChange={(e) => setUniformRhythm(e.target.checked)} />
              Uniform rhythm
            </label>
          </div>
          {/* A hole SMALLER than its stone can't seat one — and every pitch,
              fill and spacing figure is computed from the hole, so a bad
              value turns a trace into a carpet of sub-stone dots. Projects
              carry their own size table, so warn and offer the repair. */}
          {(() => {
            const bad = Object.entries(sizes).filter(([, s]) => s.stoneMm && s.holeMm < s.stoneMm)
            if (!bad.length) return null
            return (
              <div className="hint" style={{ border: '1px solid #7a4a2a', background: '#2a1f16', borderRadius: 6, padding: '6px 8px', margin: '0 0 8px' }}>
                ⚠ {bad.map(([k]) => k).join(', ')} {bad.length === 1 ? 'has a hole' : 'have holes'} smaller than the stone — no stone can seat, and spacing is computed from the hole.
                <div className="toolrow" style={{ marginTop: 6 }}>
                  <button onClick={() => { setSizes({ ...DEFAULT_SIZES }); setStatus('Stone sizes reset to the industry standard (stone + 0.4 mm)') }}>
                    Reset sizes to standard
                  </button>
                </div>
              </div>
            )
          })()}
          {/* SELECTED STONES get their own size control. The field above
              edits what a size KEY means (every SS6 hole in the project);
              the layer cards set what a layer places next. Neither one
              re-sizes the holes you have highlighted, which is what the
              panel looks like it should do (Doc, 2026-12-01). */}
          {selection.size > 0 && (
            <div className="stonegroup">
              <div className="stonegroup-head">
                Selected
                <span className="dim"> · {selection.size} hole{selection.size === 1 ? '' : 's'}{selSizes.length === 1 ? ` · ${selSizes[0]}` : selSizes.length ? ` · ${selSizes.join(', ')}` : ''}</span>
              </div>
              <div className="grid2">
                <label>Stone size
                  <select
                    value={selSizes.length === 1 ? selSizes[0] : ''}
                    onChange={(e) => {
                      const k = e.target.value
                      if (!k) return
                      mutate((prev) => prev.map((st, i) => (selection.has(i) ? { ...st, size: k } : st)))
                      setStatus(`${selection.size} hole${selection.size === 1 ? '' : 's'} set to ${k} (hole ${sizes[k]?.holeMm} mm) — Re-space evens them out`)
                    }}
                  >
                    {selSizes.length !== 1 && <option value="">mixed…</option>}
                    {sizeKeys.map((k) => <option key={k} value={k} title={`hole ${sizes[k].holeMm} mm`}>{k} · {sizes[k].holeMm} mm</option>)}
                  </select>
                </label>
                <label style={{ alignSelf: 'end' }}>
                  <button
                    title="Re-space the selection at its current size and the spacing above"
                    onClick={() => respaceSelected()}
                  >Re-space</button>
                </label>
              </div>
            </div>
          )}

          <div className={`stonegroup${stoneMode === 'fill' ? ' off' : ''}`}>
            <div className="stonegroup-head">Outline</div>
            <div className="grid2">
              <label>Spacing (mm)
                <input type="number" step={0.1} min={0.4} max={15} value={gap} onChange={(e) => setGap(+e.target.value)} />
              </label>
              <label>Pitch
                <input type="number" value={((sizes[curSize]?.holeMm ?? 3) + gap).toFixed(1)} disabled readOnly title="Stone plus spacing — the distance between stone centres" />
              </label>
            </div>
            <div className="chiprow">
              {[['Dense', 0.5], ['Standard', 0.8], ['Open', 3], ['Scatter', 8]].map(([name, v]) => (
                <button key={name as string} className={`chip ${gap === v ? 'active' : ''}`} onClick={() => setGap(v as number)}>{name}</button>
              ))}
            </div>
            {outlineDesign === 'double' && !canEcho && echoUpsize && (
              <div className="sizeinfo warn">
                Double outline doesn't fit at this size.
                <div className="toolrow">
                  <button onClick={() => setTextHeight(echoUpsize)}>Upsize to {echoUpsize} mm</button>
                  <button onClick={() => setOutlineDesign('single')}>Use single outline</button>
                </div>
              </div>
            )}
            <div className="grid2">
              <label>Design
                <select value={outlineDesign} onChange={(e) => setOutlineDesign(e.target.value as typeof outlineDesign)}>
                  <option value="single">Single outline</option>
                  <option value="double">
                    {canEcho ? 'Double — echo row outside' : 'Double — needs upsize'}
                  </option>
                  <option value="ghost">Ghost — floats outside</option>
                  <option value="centerline">Single-line lettering</option>
                </select>
              </label>
              <label>Narrow strokes
                <select value={strokePolicy} disabled={outlineDesign === 'centerline'}
                  onChange={(e) => setStrokePolicy(e.target.value as typeof strokePolicy)}>
                  <option value="auto">Auto fallback</option>
                  <option value="walls">Force walls</option>
                </select>
              </label>
            </div>
          </div>

          {/* With cut lines selected these chips STONE them, at the settings
              above. With nothing selected they set what the next text, image
              or shape will be. Same question either way — outline, fill or
              both — so it is one row, not a mode switch in one place and
              four buttons in another. */}
          {selVecs.size > 0 ? (
            <div className="chiprow" style={{ alignItems: 'center' }}>
              <span className="dim" style={{ margin: '0 4px 0 0' }}>
                Stone the selected line{selVecs.size === 1 ? '' : 's'}
              </span>
              {([['Outline', 'outline'], ['Fill', 'fill'], ['Outline + fill', 'both'], ['Bead along it', 'bead']] as const).map(([label, m]) => (
                <button key={m} className="chip" onClick={() => stoneSelectedVectors(m)}>{label}</button>
              ))}
            </div>
          ) : (
            <div className="chiprow" style={{ alignItems: 'center' }}>
              <span className="dim" style={{ margin: '0 4px 0 0' }}>Stones</span>
              {([['Outline only', 'outline'], ['Fill only', 'fill'], ['Outline + fill', 'both']] as const).map(([label, m]) => (
                <button
                  key={m}
                  className={`chip ${stoneMode === m ? 'active' : ''}`}
                  onClick={() => {
                    setTextMode(m); setImgMode(m); setShapeMode(m)
                    // choosing outline/fill IS answering "what does this text
                    // become" — leaving textOutput null here kept Add text
                    // stones dead with no visible reason
                    if (!textOutput) setTextOutput('stones')
                  }}
                >{label}</button>
              ))}
            </div>
          )}
          <div className={`stonegroup${stoneMode === 'outline' ? ' off' : ''}`}>
            <div className="stonegroup-head">
              Fill
              <span className="dim"> · {fillSize} · pitch {((sizes[fillSize]?.holeMm ?? 2.5) + fillGap).toFixed(1)} mm{fillGapSet == null ? ' · matching the outline' : ''}</span>
            </div>
            <div className="chiprow" style={{ alignItems: 'center' }}>
              <span className="dim" style={{ margin: '0 4px 0 0' }}>Spacing {fillGap} mm</span>
              {([['Dense', 0.5], ['Standard', 0.8], ['Open', 3], ['Scatter', 8]] as const).map(([name, v]) => (
                <button key={name} className={`chip ${fillGapSet === v ? 'active' : ''}`} onClick={() => setFillGapSet(v)}>{name}</button>
              ))}
              <button className={`chip ${fillGapSet == null ? 'active' : ''}`} title="Follow the outline spacing above" onClick={() => setFillGapSet(null)}>Match outline</button>
            </div>
            <label>Style
              <select value={fillStyle} onChange={(e) => setFillStyle(e.target.value as typeof fillStyle)}>
                <option value="brick">Brick — offset rows</option>
                <option value="grid">Grid — aligned rows</option>
                <option value="concentric">Concentric — rows following the stroke</option>
                <option value="radial">Radial — rays from the center</option>
              </select>
            </label>
          </div>

          <div className="toolrow">
            <button onClick={suggestStoneSize} title="Place every catalogue stone on this design and compare what each one gives">
              Suggest a stone size
            </button>
            {sizeAdvice && <button style={{ flex: 'none', width: 'auto' }} onClick={() => setSizeAdvice(null)}>Hide</button>}
          </div>
          {sizeAdvice && (
            <div className="sizeinfo">
              <table className="bom">
                <thead>
                  <tr><th>Stone</th><th style={{ textAlign: 'right' }}>Stones</th><th style={{ textAlign: 'right' }}>Bare</th><th /></tr>
                </thead>
                <tbody>
                  {sizeAdvice.map((r) => (
                    <tr key={r.size}>
                      <td>{r.size} · {sizes[r.size]?.holeMm} mm</td>
                      <td style={{ textAlign: 'right' }}>{r.stones}</td>
                      <td style={{ textAlign: 'right', color: r.bare > 0.05 ? '#e8d5a0' : undefined }}>{Math.round(r.bare * 100)}%</td>
                      <td style={{ textAlign: 'right' }}>
                        {r.size !== curSize && (
                          <button
                            className="chip"
                            onClick={() => { setLayerSize(activeLayerId, 'size', r.size); setLayerSize(activeLayerId, 'fillSize', r.size) }}
                          >Use</button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="hint">
                Bare is how much of the design sits more than a beat from any stone — under 5% reads as solid on the
                garment. The pick is the biggest stone that still renders it: fewer stones to set, a faster cut, more
                sparkle each.
              </p>
            </div>
          )}
          {/* SELECTION TAKES PRECEDENCE: with cut lines selected, the panel's
              primary action stones THEM at the settings above — not whatever
              text preview happens to be alive. */}
          {selVecs.size > 0 ? (
            <button className="primary" onClick={() => stoneSelectedVectors(stoneMode ?? 'both')}>
              {`Stone ${selVecs.size} selected line${selVecs.size === 1 ? '' : 's'} — ${(stoneMode ?? 'both') === 'both' ? 'outline + fill' : stoneMode === 'fill' ? 'fill only' : 'outline only'}`}
            </button>
          ) : (
            <button className={`primary${pendingText ? ' urgent' : ''}`} disabled={!textOutput || !textPreview} onClick={addTextOutput}>
              {addTextLabel}
            </button>
          )}
          {!textOutput && textPreview && (
            <p className="hint">
              The text has no stones yet because no Output is chosen.{' '}
              <button style={{ width: 'auto', padding: '2px 8px', fontSize: 11 }} onClick={() => setTextOutput('stones')}>💎 Make it rhinestones</button>
            </p>
          )}
          {wantLines && (
            <p className="hint">Cut lines follow the letter outlines — vinyl lettering, a stencil, or a border around the stones.</p>
          )}
        </Section>

        <Section title="Shapes" defaultOpen={false}>
          <div className="chiprow">
            {SHAPE_NAMES.map((sh) => (
              <button
                key={sh.kind}
                className={`chip ${shapeKind === sh.kind ? 'active' : ''}`}
                onClick={() => setShapeKind(sh.kind)}
              >
                {sh.label}
              </button>
            ))}
          </div>
          <div className="grid2">
            <label>Width (mm)
              <input type="number" min={5} max={600} value={shapeW}
                onChange={(e) => {
                  const w = Math.max(1, +e.target.value || 1)
                  setShapeW(w)
                  // circle and square are defined by their smaller side, so
                  // let width drive height for them rather than silently
                  // ignoring one of the two boxes
                  if (shapeKind === 'circle' || shapeKind === 'square') setShapeH(w)
                }} />
            </label>
            <label>Height (mm)
              <input type="number" min={5} max={600}
                disabled={shapeKind === 'circle' || shapeKind === 'square'}
                value={shapeH}
                onChange={(e) => setShapeH(Math.max(1, +e.target.value || 1))} />
            </label>
          </div>
          <label>Style
            <select value={shapeMode} onChange={(e) => setShapeMode(e.target.value as StoneMode)}>
              <option value="outline">Outline</option>
              <option value="fill">Fill</option>
              <option value="both">Outline + fill</option>
            </select>
          </label>
          {stoneToolsBlock(shapeMode !== 'outline')}
          {layerSizeRow(shapeMode !== 'outline')}
          {editingShape ? (
            <p className="hint" style={{ color: '#e8d5a0' }}>
              Editing the selected {shapeKind} — every change above re-stones it in place (⌘Z undoes). The Add button makes another one.
            </p>
          ) : (
            <p className="hint">
              Shapes land in the middle of the view, selected and ready to drag. Click a shape on the board later to edit it here.
            </p>
          )}
          <button className="primary" onClick={generateShape}>Add {editingShape ? 'another ' : ''}{shapeKind} stones</button>
          <button onClick={shapeAsCutLines}>Add {shapeKind} as a cut line</button>
          <details className="sec sub">
            <summary>Scatter spray</summary>
            <div className="sec-body">
              <p className="hint">
                Random stones fading off the edge of the selected design — the bling-spray look.
                Select a design (double-click it) or a cut-line object first.
              </p>
              <div className="grid2">
                <label>Band (mm)
                  <input type="number" min={2} max={100} value={scatterBand} onChange={(e) => setScatterBand(Math.max(2, +e.target.value || 2))} />
                </label>
                <label>Density {scatterDensity}%
                  <input type="range" min={10} max={100} step={5} value={scatterDensity} onChange={(e) => setScatterDensity(+e.target.value)} />
                </label>
              </div>
              <label className="row">
                <input type="checkbox" checked={scatterMix} onChange={(e) => setScatterMix(e.target.checked)} />
                Mix sizes — blend the outline and fill stones
              </label>
              <button className="primary" disabled={!selection.size && !selVecs.size} onClick={scatterSpray}>
                Scatter around selection
              </button>
            </div>
          </details>
        </Section>

        <Section
          title="Templates"
          defaultOpen={false}
          tip={`${tplCats.reduce((n, c) => n + c.items.length, 0)} public-domain designs — click one to load it as the working image, then tune style and width in the Image section.`}
        >
          <div className="chiprow" style={{ maxHeight: 74, overflow: 'auto' }}>
            {tplCats.map((c) => (
              <button
                key={c.slug}
                className={`chip ${tplCat === c.slug ? 'active' : ''}`}
                onClick={() => setTplCat(c.slug)}
              >
                {c.label} ({c.items.length})
              </button>
            ))}
          </div>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(3, 1fr)',
              gap: 6,
              maxHeight: 300,
              overflow: 'auto',
              marginTop: 6,
            }}
          >
            {(tplCats.find((c) => c.slug === tplCat)?.items ?? []).map((t) => (
              <img
                key={t.file}
                src={`/templates/${t.file}`}
                title={t.name}
                loading="lazy"
                style={{
                  width: '100%',
                  aspectRatio: '1',
                  objectFit: 'contain',
                  background: '#fff',
                  borderRadius: 6,
                  cursor: 'pointer',
                  padding: 4,
                  boxSizing: 'border-box',
                }}
                onClick={() => loadTemplate(t)}
              />
            ))}
          </div>
          {imageFile && (
            <div className="toolrow" style={{ alignItems: 'end', gap: 6, marginTop: 8 }}>
              <label style={{ flex: 'none', width: 110 }}>Width (mm)
                <input type="number" min={20} max={600} value={imgWidth} onChange={(e) => setRefWidth(+e.target.value)} />
              </label>
              <button className={pendingImage ? 'primary urgent' : ''} onClick={() => { setTraceArmed(true); void generateImage() }}>
                {pendingImage ? `Add ${pendingImage} stones` : 'Trace to stones'}
              </button>
            </div>
          )}
          <p className="hint" style={{ marginTop: 6 }}>The template is on the board to trace over — opacity, placement and the trace settings are in the Image section.</p>
        </Section>

        <Section
          title="Image"
          tip="Artwork you import is a tracing reference first: it sits on the board under your design at the opacity you set, so you can draw over it with the Draw or Pen tool. Tracing it automatically — to cut lines or to stones — is a second step, and optional."
        >
          <label className="filebtn">{imageFile?.name || 'Choose image (PNG/JPG/HEIC/SVG) — or drop one on the board'}
            <input type="file" accept="image/*,.heic,.heif" onChange={async (e) => {
              const f = e.target.files?.[0] ?? null
              if (f) await loadImageFile(f)
              else setImageFile(null)
            }} />
          </label>
          <button className="primary" disabled={autoBusy} style={{ width: '100%', marginBottom: 4 }}
            title="Finds the subject of a photo on this computer (nothing is uploaded), removes the background and lays out outline + fill holes. Logos and flat art are traced as they are."
            onClick={() => { void autoHoles() }}>
            {autoBusy ? 'Auto is working…' : imageFile ? '✨ Auto — holes from this image' : '✨ Auto — pick a photo, get holes'}
          </button>
          <p className="hint" style={{ marginBottom: 8 }}>Works on photos (JPG, PNG, HEIC): the subject is found on this computer and nothing is uploaded. You get a preview first — nothing is added until you say so.</p>
          <button
            onClick={() => setTsbOpen((o) => !o)}
            style={{ width: '100%', marginBottom: 6 }}
          >
            {tsbOpen ? 'Hide TSB shape library' : 'Browse my TSB shape library…'}
          </button>
          {tsbOpen && (
            <div style={{ marginBottom: 8 }}>
              <div className="chiprow" style={{ maxHeight: 74, overflow: 'auto' }}>
                {tsbCats.map((c) => (
                  <button
                    key={c.name}
                    className={`chip ${tsbCat === c.name ? 'active' : ''}`}
                    onClick={() => setTsbCat(c.name)}
                  >
                    {c.name} ({c.count})
                  </button>
                ))}
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(3, 1fr)',
                  gap: 6,
                  maxHeight: 240,
                  overflow: 'auto',
                  marginTop: 6,
                }}
              >
                {tsbShapes.map((s) => (
                  <img
                    key={s.id}
                    src={tsbThumb(s.image_url)}
                    title={s.name}
                    loading="lazy"
                    style={{ width: '100%', background: '#fff', borderRadius: 6, cursor: 'pointer' }}
                    onClick={async () => {
                      try {
                        setStatus(`Loading ${s.name}…`)
                        const blob = await fetch(tsbThumb(s.image_url)).then((r) => {
                          if (!r.ok) throw new Error(String(r.status))
                          return r.blob()
                        })
                        const f = new File([blob], `${s.name}.png`, { type: blob.type || 'image/png' })
                        setImageFile(f)
                        const a = await analyzeImage(f, imgWidth, (sizes[curSize]?.holeMm ?? 3.4) + gap)
                        setImgThreshold(a.threshold)
                        setImgInvert(a.invert)
                        setImgAlphaKey(a.alphaKey)
                        setImgLinework(a.linework)
                        applyStrokeStyle(a)
                        setStatus(`${s.name} — ${a.note}`)
                      } catch {
                        setStatus(`Could not load ${s.name}`)
                      }
                    }}
                  />
                ))}
              </div>
            </div>
          )}
          {imageFile && (
            <>
              {/* The reference controls come before any trace setting: the
                  first thing you do with an imported image is place it and
                  dim it enough to draw over. */}
              <label className="row" style={{ marginTop: 8 }}>
                <input type="checkbox" checked={refOn} onChange={(e) => setRefOn(e.target.checked)} />
                Show on the board to trace over
              </label>
              {refOn && (
                <>
                  <label>Opacity {refOpacity}%
                    <input type="range" min={0} max={100} value={refOpacity} onChange={(e) => setRefOpacity(+e.target.value)} />
                  </label>
                  <div className="grid2">
                    <label>Width on the board (mm)
                      <input type="number" min={20} max={600} value={imgWidth} onChange={(e) => setRefWidth(+e.target.value)} />
                    </label>
                    <label>Height (mm)
                      <input type="number" value={Math.round(refBox.h)} readOnly disabled title="Follows the width — the artwork keeps its proportions" />
                    </label>
                  </div>
                  <div className="grid2" key={`ref-${refPos ? 'set' : 'mid'}`}>
                    <label>From left (mm)
                      <input type="number" step={1} defaultValue={Math.round(refBox.x)}
                        onChange={(e) => setRefOrigin(+e.target.value || 0, refBox.y)} />
                    </label>
                    <label>From top (mm)
                      <input type="number" step={1} defaultValue={Math.round(refBox.y)}
                        onChange={(e) => setRefOrigin(refBox.x, +e.target.value || 0)} />
                    </label>
                  </div>
                  <div className="toolrow">
                    <button onClick={() => {
                      // with a trace linked, centring has to carry it along,
                      // so this lands a concrete position rather than the
                      // "null means centred" shorthand
                      if (refTrace) setRefOrigin(Math.max(0, (boardWmm - refBox.w) / 2), Math.max(0, (boardHmm - refBox.h) / 2))
                      else setRefPos(null)
                    }}>Center on the board</button>
                    <button onClick={() => { setImageFile(null); setRefPos(null); setRefTrace(null) }}>Remove image</button>
                  </div>
                </>
              )}
              <p className="hint" style={{ marginTop: 10 }}>Or let StoneCut trace it for you:</p>
              <div className="toolrow">
                <button disabled={!imageFile} onClick={() => { void imageAsCutLines() }}>
              Trace to cut lines (vinyl / stencil)
            </button>
                <button className={pendingImage ? 'primary urgent' : ''} onClick={() => { setTraceArmed(true); void generateImage() }}>
                  {pendingImage ? `Add ${pendingImage} image stones to design` : 'Trace to stones'}
                </button>
              </div>
              <p className="hint">
                Cut lines become vector paths — edit them with the Nodes tool, offset them, combine them
                with Pathfinder; that is the vinyl and stencil route. Stones become holes in the design.
                Both read the trace settings below.
              </p>
              <details className="sec sub" onToggle={(e) => { if (e.currentTarget.open) setTraceArmed(true) }}>
                <summary>Trace settings</summary>
                <div className="sec-body">
                  {imageSourceUrl && !mcLayers && <div className="image-compare">
                    <figure><img src={imageSourceUrl} alt="Original artwork" /><figcaption>Original</figcaption></figure>
                    {imageMaskUrl && <figure><img src={imageMaskUrl} alt="Threshold and cleanup mask" /><figcaption>Mask</figcaption></figure>}
                    {imageStoneUrl && <figure><img src={imageStoneUrl} alt="Generated stone layout" /><figcaption>Stones</figcaption></figure>}
                  </div>}
                  {layerSizeRow(imgMode !== 'outline')}
                  <label>Style
                    <select value={imgMode} onChange={(e) => setImgMode(e.target.value as StoneMode)}>
                      <option value="outline">Outline</option>
                      <option value="fill">Fill</option>
                      <option value="both">Outline + fill</option>
                    </select>
                  </label>
                  <label>Detail</label>
                  <div className="chiprow">
                    {([['fine', 'Fine — trace as drawn'], ['smooth', 'Smooth'], ['bold', 'Bold — weld fur/hatching']] as const).map(([v, lbl]) => (
                      <button key={v} className={`chip ${imgDetail === v ? 'active' : ''}`} title={lbl} onClick={() => setImgDetail(v)}>
                        {lbl.split(' — ')[0]}
                      </button>
                    ))}
                  </div>
                  {imgOcr && !imgTextMasked && (
                    <div className="sizeinfo warn">
                      Lettering detected in this image — traced letters come out smeary. Type the real
                      words and they'll render from font geometry instead{imgOcr.bendDeg ? `, arc matched (${imgOcr.bendDeg}°)` : ''}:
                      <input
                        value={imgOcrText}
                        onChange={(e) => setImgOcrText(e.target.value)}
                        placeholder="correct the detected text…"
                        style={{ marginTop: 6 }}
                      />
                      <div className="toolrow">
                        <button
                          className="primary"
                          disabled={!imgOcrText.trim()}
                          onClick={() => {
                            setImgTextMasked(true) // re-traces without the lettering region
                            setText(imgOcrText.trim())
                            setTextBend(imgOcr.bendDeg)
                            setTextOutput('stones')
                            openSection('Text', 'input')
                            setStatus('Lettering masked from the trace — pick a font, then Add; drag the text preview onto the artwork')
                          }}
                        >Use typed text</button>
                        <button onClick={() => setImgOcr(null)}>Keep traced</button>
                      </div>
                    </div>
                  )}
                  {imgTextMasked && (
                    <p className="hint">
                      Lettering is masked out of this trace — the Text panel is handling it.{' '}
                      <button style={{ width: 'auto', padding: '2px 8px', fontSize: 11 }} onClick={() => setImgTextMasked(false)}>Unmask</button>
                    </p>
                  )}
                  <label>Threshold {imgThreshold}
                    <input type="range" min={10} max={245} value={imgThreshold} onChange={(e) => setImgThreshold(+e.target.value)} />
                  </label>
                  <label className="row"><input type="checkbox" checked={imgInvert} onChange={(e) => setImgInvert(e.target.checked)} /> Invert (light areas get stones)</label>
                  <label className="row"><input type="checkbox" checked={imgAlphaKey} onChange={(e) => setImgAlphaKey(e.target.checked)} /> Use transparency (opaque art = design)</label>
                  <label className="row"><input type="checkbox" checked={imgLinework} onChange={(e) => setImgLinework(e.target.checked)} /> Keep dark linework open (cartoon lines stay stone-free)</label>
                  <details className="sec sub">
                    <summary>Multi-color</summary>
                    <div className="sec-body">
                      <p className="hint">
                        Split the image into color regions — each becomes stones in its own color, one
                        design, one template. Stone sizes come from the Stones and Fill panels.
                      </p>
                      <div className="grid2">
                        <label>Colors
                          <select value={mcColors} onChange={(e) => setMcColors(+e.target.value)}>
                            {[2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n}</option>)}
                          </select>
                        </label>
                        <button style={{ alignSelf: 'end' }} disabled={!imageFile} onClick={() => { void traceColors() }}>
                          Trace colors
                        </button>
                      </div>
                      {mcLayers && mcLayers.map((L, i) => (
                        <div key={i} className="toolrow" style={{ alignItems: 'center', gap: 8 }}>
                          <input
                            type="color"
                            value={L.color}
                            style={{ width: 34, padding: 0, height: 24, flex: 'none' }}
                            onChange={(e) => setMcLayers((ls) => ls!.map((x, j) => (j === i ? { ...x, color: e.target.value } : x)))}
                          />
                          <span style={{ flex: 1, fontSize: 12, color: '#8b97b5' }}>{Math.round(L.share * 100)}% of the artwork</span>
                          <button
                            style={{ width: 'auto', flex: 'none' }}
                            title="Drop this region — it gets no stones"
                            onClick={() => setMcLayers((ls) => (ls!.length > 1 ? ls!.filter((_, j) => j !== i) : ls))}
                          >×</button>
                        </div>
                      ))}
                      {mcLayers && (
                        <button className="primary" onClick={commitMultiColor}>
                          Add multi-color stones
                        </button>
                      )}
                    </div>
                  </details>
                </div>
              </details>
            </>
          )}
        </Section>

        <Section
          title="Vector cut"
          tip="Cut an SVG's outlines as lines on the Graphtec — vinyl, stencils, the template's own border. Every shape in the file becomes a cut path; text must be converted to outlines first."
        >
          <button onClick={importSvg}>Import SVG…</button>
          {vectors.map((v) => {
            const b = vecBox(v)
            return (
              <div key={v.id} className={`veclist${selVecs.has(v.id) ? ' sel' : ''}`} onClick={(e) => { setSelVecs((prev) => e.shiftKey ? (prev.has(v.id) ? new Set([...prev].filter((x) => x !== v.id)) : new Set([...prev, v.id])) : new Set([v.id])); setSelection(new Set()) }}>
                <div className="vecname">{v.name} <span className="dim">· {v.base.length} line{v.base.length === 1 ? '' : 's'}</span></div>
                <div className="grid2" key={`vs-${v.id}-${v.s.toFixed(4)}`}>
                  <label>Width (mm)
                    <input type="number" min={1} step={1} defaultValue={Math.round(b.maxX - b.minX)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { resizeVector(v.id, +(e.target as HTMLInputElement).value || null, null); (e.target as HTMLInputElement).blur() } }}
                      onBlur={(e) => { const n = +e.target.value; if (n && Math.abs(n - (b.maxX - b.minX)) >= 0.5) resizeVector(v.id, n, null) }} />
                  </label>
                  <label>Height (mm)
                    <input type="number" min={1} step={1} defaultValue={Math.round(b.maxY - b.minY)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { resizeVector(v.id, null, +(e.target as HTMLInputElement).value || null); (e.target as HTMLInputElement).blur() } }}
                      onBlur={(e) => { const n = +e.target.value; if (n && Math.abs(n - (b.maxY - b.minY)) >= 0.5) resizeVector(v.id, null, n) }} />
                  </label>
                </div>
                <div className="toolrow" onClick={(e) => e.stopPropagation()}>
                  <label className="row" title="Paint the shape this colour on the board (display only — the cut is still the outline; counters stay open)">
                    Fill
                    <input
                      type="color"
                      value={v.fill ?? '#888888'}
                      onChange={(e) => setVectors((prev) => prev.map((x) => (x.id === v.id ? { ...x, fill: e.target.value } : x)))}
                    />
                  </label>
                  <label className="row" title="Line (stroke) colour — like Illustrator's stroke swatch">
                    Line
                    <input
                      type="color"
                      value={v.stroke ?? '#8fd3ff'}
                      onChange={(e) => setVectors((prev) => prev.map((x) => (x.id === v.id ? { ...x, stroke: e.target.value } : x)))}
                    />
                    <input
                      type="number" min={0} max={20} step={0.1} style={{ width: 54 }}
                      title="Line weight in mm — 0 is a hairline that stays thin at any zoom"
                      value={v.strokeW ?? 0}
                      onChange={(e) => { const n = +e.target.value; setVectors((prev) => prev.map((x) => (x.id === v.id ? { ...x, strokeW: n > 0 ? n : undefined } : x))) }}
                    />
                  </label>
                  {v.fill && (
                    <button onClick={() => setVectors((prev) => prev.map((x) => (x.id === v.id ? { ...x, fill: undefined } : x)))}>No fill</button>
                  )}
                  <button onClick={(e) => { e.stopPropagation(); mutateVectors((prev) => prev.filter((x) => x.id !== v.id)); setSelVecs((prev) => { const n = new Set(prev); n.delete(v.id); return n }) }}>Remove</button>
                </div>
              </div>
            )
          })}
          {vectors.length > 0 && (
            <div className="toolrow">
              <button
                disabled={!selVecs.size}
                title="Weld the selected objects into one shape — overlaps merge and the internal lines disappear (counters stay holes). Same as Unite in Align & Pathfinder."
                onClick={() => pathfinder('union')}
              >
                Combine — weld into one shape
              </button>
              <button
                disabled={!selVecs.size}
                title="Split the selected shapes into their outer outline and their interior holes as separate objects — stone the outline to fill it solid"
                onClick={releaseHoles}
              >
                Release holes
              </button>
              <button
                disabled={selVecs.size < 2}
                title="Punch the front shape out of the one behind it — the hole becomes real (Illustrator's Minus Front)"
                onClick={() => pathfinder('difference')}
              >
                Minus front — punch a hole
              </button>
              <button
                disabled={!selVecs.size}
                title="Iron the wobble out of a traced path — click again for more. Sharp corners are kept."
                onClick={() => smoothSelectedVectors(6)}
              >
                Smooth path
              </button>
            </div>
          )}
          {vectors.length > 0 && (
            <p className="hint">Click a line on the board to select it, drag to move, arrows nudge. Shift-click or drag a box to grab several, then Combine welds them. Lines cut after the holes, in the same pass.</p>
          )}
          {vectors.length > 0 && (
            <>
              <p className="hint" style={{ marginTop: 10 }}><b>Stones on the selected lines</b> — at the active layer's size and the Stones panel's spacing. Works on pen paths, Shapes-panel cut lines and imported SVGs.</p>
              <div className="toolrow">
                <button disabled={!selVecs.size} onClick={() => stoneSelectedVectors('bead')}>Bead along the line</button>
                <button disabled={!selVecs.size} onClick={() => stoneSelectedVectors('outline')}>Outline</button>
              </div>
              <div className="toolrow">
                <button disabled={!selVecs.size} onClick={() => stoneSelectedVectors('both')}>Outline + fill</button>
                <button disabled={!selVecs.size} onClick={() => stoneSelectedVectors('fill')}>Fill only</button>
              </div>
              <p className="hint">Bead threads one stone per pitch along any line, open or closed. Outline and fill treat any object like text — the Fill panel's style applies — and give you a resizable design; an open path is run back to its start so it encloses a region.</p>
            </>
          )}
        </Section>

        <Section
          title="Align & Pathfinder"
          tip="Works on what is selected: cut-line objects (shift-click or box-select for several) and stone designs."
        >
          {/* the explainer is on the header now; the live count is not an
              explanation — it answers "will this button do anything?" */}
          <p className="hint">{alignCount ? `${alignCount} object${alignCount === 1 ? '' : 's'} selected.` : 'Nothing selected.'}</p>
          <label>Align to
            <select value={alignTo} onChange={(e) => setAlignTo(e.target.value as typeof alignTo)}>
              <option value="selection">Selection</option>
              <option value="board">Board</option>
            </select>
          </label>
          <div className="iconrow">
            {([
              ['left', 'Align left', <AlignIcon key="left" kind="left" />],
              ['hcenter', 'Align horizontal centers', <AlignIcon key="hcenter" kind="hcenter" />],
              ['right', 'Align right', <AlignIcon key="right" kind="right" />],
              ['top', 'Align top', <AlignIcon key="top" kind="top" />],
              ['vcenter', 'Align vertical centers', <AlignIcon key="vcenter" kind="vcenter" />],
              ['bottom', 'Align bottom', <AlignIcon key="bottom" kind="bottom" />],
            ] as [AlignEdge, string, React.ReactNode][]).map(([k, title, icon]) => (
              <button key={k} className="iconbtn" title={title} disabled={!alignCount} onClick={() => alignSelected(k)}>{icon}</button>
            ))}
          </div>
          <div className="iconrow">
            <button className="iconbtn" title="Distribute horizontal centers" disabled={alignCount < 3} onClick={() => distributeSelected('x', 'centers')}><AlignIcon key="dist-h" kind="dist-h" /></button>
            <button className="iconbtn" title="Distribute vertical centers" disabled={alignCount < 3} onClick={() => distributeSelected('y', 'centers')}><AlignIcon key="dist-v" kind="dist-v" /></button>
            <button className="iconbtn" title="Equal horizontal spacing" disabled={alignCount < 3} onClick={() => distributeSelected('x', 'spacing')}><AlignIcon key="space-h" kind="space-h" /></button>
            <button className="iconbtn" title="Equal vertical spacing" disabled={alignCount < 3} onClick={() => distributeSelected('y', 'spacing')}><AlignIcon key="space-v" kind="space-v" /></button>
          </div>
          <p className="hint" style={{ marginTop: 10 }}>Pathfinder — shape modes on the selected cut-line objects. The result replaces them; Undo brings them back.</p>
          <div className="iconrow">
            <button className="iconbtn" title="Unite" disabled={!selVecs.size} onClick={() => pathfinder('union')}><AlignIcon key="unite" kind="unite" /></button>
            <button className="iconbtn" title="Minus front (back object keeps, front objects cut away)" disabled={selVecs.size < 2} onClick={() => pathfinder('difference')}><AlignIcon key="minus" kind="minus" /></button>
            <button className="iconbtn" title="Intersect" disabled={selVecs.size < 2} onClick={() => pathfinder('intersection')}><AlignIcon key="intersect" kind="intersect" /></button>
            <button className="iconbtn" title="Exclude (overlap removed)" disabled={selVecs.size < 2} onClick={() => pathfinder('xor')}><AlignIcon key="exclude" kind="exclude" /></button>
          </div>
          <div className="iconlabels"><span>Unite</span><span>Minus front</span><span>Intersect</span><span>Exclude</span></div>
          <p className="hint" style={{ marginTop: 10 }}>Offset — grow or shrink the selected cut-line objects' boundaries (an echo outline, a template clearance ring).</p>
          <div className="grid2">
            <label>Offset (mm)
              <input type="number" min={0.1} max={50} step={0.5} value={offsetMm} onChange={(e) => setOffsetMm(Math.max(0.1, +e.target.value || 0.1))} />
            </label>
            <div className="toolrow" style={{ alignSelf: 'end' }}>
              <button disabled={!selVecs.size} onClick={() => applyOffset(1)}>Grow</button>
              <button disabled={!selVecs.size} onClick={() => applyOffset(-1)}>Shrink</button>
            </div>
          </div>
          <button style={{ marginTop: 8 }} disabled={!selVecs.size} onClick={ungroup}>Ungroup — split into pieces</button>
          <p className="hint">Splits a text cut-line object into one object per letter (holes stay with their letter), so you can move or restyle letters independently.</p>
        </Section>

        <Section title="Edit" tip={editTip}>
          {selectedEl != null && selBox && (
            <div className="grid2" key={`sz-${selectedEl}-${selBox.minX.toFixed(1)}-${(selBox.maxX - selBox.minX).toFixed(1)}`}>
              <label>Design width (mm)
                <input type="number" min={5} step={1} defaultValue={Math.round(selBox.maxX - selBox.minX)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { resizeSelectedTo(+(e.target as HTMLInputElement).value || null, null); (e.target as HTMLInputElement).blur() } }}
                  onBlur={(e) => { const v = +e.target.value; if (v && Math.abs(v - (selBox.maxX - selBox.minX)) >= 0.5) resizeSelectedTo(v, null) }} />
              </label>
              <label>Design height (mm)
                <input type="number" min={5} step={1} defaultValue={Math.round(selBox.maxY - selBox.minY)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { resizeSelectedTo(null, +(e.target as HTMLInputElement).value || null); (e.target as HTMLInputElement).blur() } }}
                  onBlur={(e) => { const v = +e.target.value; if (v && Math.abs(v - (selBox.maxY - selBox.minY)) >= 0.5) resizeSelectedTo(null, v) }} />
              </label>
            </div>
          )}
          <label>New stone size
            <select value={addSize} onChange={(e) => setAddSize(e.target.value)}>
              <option value="auto">Auto — match the nearest stone, else the layer’s ({curSize})</option>
              {Object.keys(sizes).map((k) => (
                <option key={k} value={k}>{k} · {sizes[k].holeMm} mm</option>
              ))}
            </select>
          </label>
          <label>Move selection to layer
            <select value="" disabled={!selection.size && !selVecs.size} onChange={(e) => { if (e.target.value) moveSelectionToLayer(+e.target.value) }}>
              <option value="">{selection.size || selVecs.size ? 'Choose a layer — it takes that layer’s sizes and colors' : 'Select something on the board first'}</option>
              {layers.map((l) => (
                <option key={l.id} value={l.id}>{l.name} · {l.size}{l.fillSize !== l.size ? ` / fill ${l.fillSize}` : ''}</option>
              ))}
            </select>
          </label>
          <div className="toolrow">
            <button
              disabled={!stones.some((st) => (st.layer ?? 'outline') === 'fill')}
              onClick={respaceFill}
            >
              Respace fill — even out after edits
            </button>
          </div>
          <div className="grid2">
            <label>Scale %
              <input
                type="number"
                min={10}
                max={400}
                step={5}
                value={scalePct}
                onChange={(e) => setScalePct(+e.target.value)}
              />
            </label>
            <button
              disabled={!stones.length || scalePct === 100}
              style={{ alignSelf: 'end' }}
              onClick={applyScale}
            >
              Scale {selection.size ? `${selection.size} selected` : 'all'}
            </button>
          </div>
          <p className="hint">
            Scales stone positions about the center (sizes stay physical). Double-click a design
            to select it first, or scale everything.
          </p>
          <div className="toolrow">
            <button
              disabled={!stones.length && !pending}
              onClick={() => {
                if (stones.length) mutate(() => [])
                setSelection(new Set())
                // Clear the preview's SOURCE, not just its rendered output.
                // Nulling previewStones alone left the preview unrecoverable:
                // both preview effects only re-run when their inputs change,
                // so nothing regenerated until a setting happened to move.
                setText('')
                setImageFile(null)
                setImagePreview(null)
                setPreviewStones(null)
                setPreviewLive(false)
              }}
            >Clear all</button>
          </div>
          <p className="hint">Click = select · shift-click = multi · drag empty space = box select · double-click = select whole design · drag = move · Del = delete · ⌘Z undo · ⌘A select all. In Add mode, clicking a stone erases it.</p>
          <p className="hint">Pinch or ⌘-scroll = zoom at the cursor · F = fit design · ⌘0 = fit sheet · ⌘+ / ⌘− = zoom.</p>
        </Section>

        <Section title="Production" tip="Stone counts for this design — what to pull from stock or order.">
          {bom.length === 0 ? (
            <p className="hint">No stones on the board yet.</p>
          ) : (
            <table className="bom">
              <thead>
                <tr><th>Color</th><th>Size</th><th style={{ textAlign: 'right' }}>Holes</th><th style={{ textAlign: 'right' }}>Order</th></tr>
              </thead>
              <tbody>
                {bom.map((r) => (
                  <tr key={`${r.size}|${r.color}`}>
                    <td title={r.color}><span style={{ display: 'inline-block', width: 11, height: 11, borderRadius: '50%', background: r.color, border: '1px solid #666', marginRight: 6, verticalAlign: -1 }} />{colorName(r.color)}</td>
                    <td>{r.size}</td>
                    <td style={{ textAlign: 'right' }}>{r.n}</td>
                    <td style={{ textAlign: 'right' }}>{Math.ceil(r.n * 1.1)}</td>
                  </tr>
                ))}
                <tr>
                  <th colSpan={2}>Total</th>
                  <th style={{ textAlign: 'right' }}>{stones.length}</th>
                  <th style={{ textAlign: 'right' }}>{bom.reduce((n, r) => n + Math.ceil(r.n * 1.1), 0)}</th>
                </tr>
              </tbody>
            </table>
          )}
          <p className="hint">Order adds 10% for spills and culls.</p>
          <details>
            <summary>Order stones — Planet Rhinestone</summary>
            {!prCatalog ? (
              <div className="toolrow">
                <button disabled={prBusy} onClick={() => void loadPrCatalog()}>{prBusy ? 'Loading catalog…' : 'Load their color catalog'}</button>
              </div>
            ) : (
              <>
                <div className="grid2">
                  <label>Stone type
                    <select value={prType} onChange={(e) => setPrType(e.target.value)}>
                      {['Hotfix', 'Flatback / other', 'Jelly / Resin', 'All'].map((t) => <option key={t}>{t}</option>)}
                    </select>
                  </label>
                  <label>Color
                    <select value={prHandle} onChange={(e) => setPrHandle(e.target.value)}>
                      {prCatalog.filter((it) => prType === 'All' || prTypeOf(it.title) === prType).map((it) => (
                        <option key={it.handle} value={it.handle}>{it.title.split('|')[0].trim()}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <p className="hint">{prCatalog.length} colors cached · <button style={{ width: 'auto', padding: '1px 6px', fontSize: 10 }} disabled={prBusy} onClick={() => void loadPrCatalog()}>refresh</button></p>
              </>
            )}
            <label>…or paste a product URL / handle
              <input value={prHandle} onChange={(e) => setPrHandle(e.target.value)} />
            </label>
            <div className="toolrow">
              <button disabled={!bom.length || prBusy} onClick={() => void fetchPrPrices()}>{prBusy ? 'Checking…' : 'Get live prices'}</button>
            </div>
            {prQuote && (
              <>
                <p className="hint"><b>{prQuote.product}</b></p>
                <table className="bom">
                  <thead>
                    <tr><th>Size</th><th style={{ textAlign: 'right' }}>Need</th><th>Pack</th><th style={{ textAlign: 'right' }}>Packs</th><th style={{ textAlign: 'right' }}>Cost</th></tr>
                  </thead>
                  <tbody>
                    {prQuote.rows.map((r) => (
                      <tr key={r.size}>
                        <td>{r.size}</td>
                        <td style={{ textAlign: 'right' }} title={`${r.n} stones + 10%`}>{r.grossNeeded.toFixed(1)} gr</td>
                        <td>{r.variant}</td>
                        <td style={{ textAlign: 'right' }}>{r.packs}</td>
                        <td style={{ textAlign: 'right' }}>${(r.packs * r.price).toFixed(2)}</td>
                      </tr>
                    ))}
                    <tr>
                      <th colSpan={4}>Total</th>
                      <th style={{ textAlign: 'right' }}>${prQuote.rows.reduce((t, r) => t + r.packs * r.price, 0).toFixed(2)}</th>
                    </tr>
                  </tbody>
                </table>
                {prQuote.misses.length > 0 && (
                  <p className="hint">No matching variant for: {prQuote.misses.join(', ')} — pick a product that carries those sizes.</p>
                )}
                {prQuote.rows.length > 0 && (
                  <a href={`https://planetrhinestone.com/cart/${prQuote.rows.map((r) => `${r.id}:${r.packs}`).join(',')}`} target="_blank" rel="noreferrer">
                    <button>Open a filled cart at planetrhinestone.com ↗</button>
                  </a>
                )}
              </>
            )}
            <p className="hint">One product = one color/finish — run it once per color you need. Prices are live from their store; Need includes the 10% spill margin (144 stones per gross). The cart opens in a new tab; nothing is ordered until you check out there.</p>
          </details>
          <div className="toolrow">
            <button disabled={!stones.length} onClick={showOverlaps}>
              Check spacing{spacingAudit.involved.length ? ` — ${spacingAudit.involved.length} tight` : ''}
            </button>
            {spacingAudit.removal.length > 0 && (
              <button onClick={fixOverlaps}>Fix ({spacingAudit.removal.length})</button>
            )}
          </div>
          <p className="hint">Manual edits can push stones below the spacing floor; Check selects the crowded ones, Fix removes the minimum set.</p>
          <button disabled={!stones.length && !vectors.length} onClick={printWorkOrder}>Print work order…</button>
          <button disabled={!stones.length && !vectors.length} onClick={printPlacementGuide}>Print 1:1 placement guide…</button>
          <p className="hint">
            True-size print, tiled across pages with tape marks — lay it under a cut template to
            verify, or hand-place stones on it. Print at 100%, never "fit to page"; page A1 has a
            100 mm calibration bar to check.
          </p>
          <p className="hint" style={{ marginTop: 14 }}>
            Step &amp; repeat — tile copies of the selection (or the whole design) across the sheet
            for batch cutting. Copies are independent designs.
          </p>
          <div className="grid3">
            <label>Columns
              <input type="number" min={1} max={20} value={repCols} onChange={(e) => setRepCols(Math.max(1, Math.round(+e.target.value || 1)))} />
            </label>
            <label>Rows
              <input type="number" min={1} max={20} value={repRows} onChange={(e) => setRepRows(Math.max(1, Math.round(+e.target.value || 1)))} />
            </label>
            <label>Gap (mm)
              <input type="number" min={0} max={100} step={1} value={repGap} onChange={(e) => setRepGap(Math.max(0, +e.target.value || 0))} />
            </label>
          </div>
          <button disabled={(!stones.length && !vectors.length) || repCols * repRows < 2} onClick={stepAndRepeat}>
            Repeat {repCols} × {repRows}
          </button>
          <p className="hint">Duplicate one copy: ⌘D (5 mm offset) · copy/paste: ⌘C / ⌘V.</p>
        </Section>

        <Section title="Material">
          <label>Preset
            <select value={presetIdx} onChange={(e) => setPresetIdx(+e.target.value)}>
              {Array.from(new Set(presets.map((p) => p.group ?? 'My presets'))).map((g) => (
                <optgroup key={g} label={g}>
                  {presets.map((p, i) => (p.group ?? 'My presets') === g ? <option key={i} value={i}>{p.name}</option> : null)}
                </optgroup>
              ))}
            </select>
          </label>
          {(preset.blade || preset.note) && (
            <p className="hint">
              {preset.blade && <><b>Blade:</b> {preset.blade}. </>}
              {preset.note}
              {' '}Starting point — always test cut; lower force if the liner is scored, raise it if the blade does not go through.
            </p>
          )}
          <div className="grid3">
            <label>Force<input type="number" min={1} max={38} value={preset.force} onChange={(e) => updatePreset({ force: +e.target.value })} /></label>
            <label>Speed<input type="number" min={1} max={64} value={preset.speed} onChange={(e) => updatePreset({ speed: +e.target.value })} /></label>
            <label>Passes<input type="number" min={1} max={5} value={preset.passes} onChange={(e) => updatePreset({ passes: +e.target.value })} /></label>
          </div>
          <button onClick={addPreset}>Save as new preset</button>
          {vectors.length > 0 && (
            <>
              <label>Vector cut lines
                <select value={linePresetIdx} onChange={(e) => setLinePresetName(+e.target.value < 0 ? null : presets[+e.target.value].name)}>
                  <option value={-1}>Same as holes ({preset.name})</option>
                  {Array.from(new Set(presets.map((p) => p.group ?? 'My presets'))).map((g) => (
                    <optgroup key={g} label={g}>
                      {presets.map((p, i) => (p.group ?? 'My presets') === g ? <option key={i} value={i}>{p.name}</option> : null)}
                    </optgroup>
                  ))}
                </select>
              </label>
              {linePresetIdx >= 0 && (
                <div className="grid3">
                  <label>Force<input type="number" min={1} max={38} value={linePreset.force} onChange={(e) => updatePresetAt(linePresetIdx, { force: +e.target.value })} /></label>
                  <label>Speed<input type="number" min={1} max={64} value={linePreset.speed} onChange={(e) => updatePresetAt(linePresetIdx, { speed: +e.target.value })} /></label>
                  <label>Passes<input type="number" min={1} max={5} value={linePreset.passes} onChange={(e) => updatePresetAt(linePresetIdx, { passes: +e.target.value })} /></label>
                </div>
              )}
              <p className="hint">Vector lines (vinyl, HTV) cut with this preset; holes cut with the one above. Highlight the lines or the stones on the board to cut just those.</p>
            </>
          )}
        </Section>

        <Section title="Cut">
          {selectionCut && (
            <p className="hint">
              <b>Cutting the selection:</b> {cutJob.stones.length} stone{cutJob.stones.length === 1 ? '' : 's'}
              {cutJob.paths?.length ? ` + ${cutJob.paths.length} cut line${cutJob.paths.length === 1 ? '' : 's'}` : ''}.
              Click empty board to clear it and cut by layer.
            </p>
          )}
          <label>Layer
            <select value={cutLayer} disabled={selectionCut} onChange={(e) => setCutLayer(e.target.value)}>
              <option value="all">Everything ({shownCounts.stones} stones{shownCounts.lines ? ` + ${shownCounts.lines} cut lines` : ''}{shownCounts.hidden ? ` · ${shownCounts.hidden} on hidden layers skipped` : ''})</option>
              <option value="outline">Outline stones only ({layerCounts.o})</option>
              <option value="fill">Fill stones only ({layerCounts.f})</option>
              {layers.length > 1 && layers.map((l) => {
                const t = layerTotals.get(l.id)
                return <option key={`l${l.id}`} value={`layer:${l.id}`}>Layer “{l.name}” only ({t?.stones ?? 0} stones{t?.lines ? ` + ${t.lines} lines` : ''})</option>
              })}
              {cutColors.length > 1 && cutColors.map(([c, nn]) => (
                <option key={`c${c}`} value={`color:${c}`}>Color {c} only ({nn})</option>
              ))}
              {cutSizes.length > 1 && cutSizes.map(([s, nn]) => (
                <option key={`s${s}`} value={`size:${s}`}>{s} stones only ({nn})</option>
              ))}
              {vectors.length > 0 && <option value="lines">Vector cut lines only ({job.paths?.length ?? 0})</option>}
            </select>
          </label>
          {cutLayer !== 'all' && (
            <p className="hint">
              Layers share one frame — cut each on its own sheet and they line up when stacked.
            </p>
          )}
          <div className="grid2">
            <label className="row" style={{ alignSelf: 'end' }}>
              <input type="checkbox" checked={frameOn} onChange={(e) => setFrameOn(e.target.checked)} />
              Weeding frame
            </label>
            <label>Frame margin (mm)
              <input type="number" min={1} max={50} step={1} value={frameMm} disabled={!frameOn}
                onChange={(e) => setFrameMm(Math.min(50, Math.max(1, +e.target.value || 1)))} />
            </label>
          </div>
          <p className="hint">Cuts one rectangle around the arrangement (last, so the sheet stays anchored) — the template peels off the roll cleanly. Applies to every separated layer at the same frame.</p>
          <label>Position on material
            <select value={placement} onChange={(e) => setPlacement(e.target.value as typeof placement)}>
              <option value="artboard">On the board — cut exactly where it sits on the media</option>
              <option value="design">From the origin — ignore the board, cut at the origin corner</option>
            </select>
          </label>
          {placement === 'design' ? (
            <>
              <label>Edge margin (mm)
                <input
                  type="number"
                  min={0}
                  max={50}
                  step={0.5}
                  value={margin}
                  onChange={(e) => setMargin(Math.min(50, Math.max(0, +e.target.value || 0)))}
                />
              </label>
              <p className="hint">
                Wherever the design sits on the page, it cuts from the corner. Jog the carriage
                to the material corner, press ORIGIN, and the first hole lands {margin}mm in from
                there{margin === 0 ? ' — right on the origin point' : ''}.
              </p>
            </>
          ) : (
            <>
              {fromOrigin && (
                <div className="toolrow">
                  <label>Across from origin (in)
                    <input
                      key={`a${fromOrigin.across.toFixed(3)}`}
                      type="number"
                      step={0.125}
                      defaultValue={fromOrigin.across.toFixed(2)}
                      onBlur={(e) => placeFromOrigin(+e.target.value || 0, fromOrigin.feed)}
                      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
                    />
                  </label>
                  <label>Up from origin (in)
                    <input
                      key={`f${fromOrigin.feed.toFixed(3)}`}
                      type="number"
                      step={0.125}
                      defaultValue={fromOrigin.feed.toFixed(2)}
                      onBlur={(e) => placeFromOrigin(fromOrigin.across, +e.target.value || 0)}
                      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
                    />
                  </label>
                </div>
              )}
              <p className="hint">
                The board is your loaded media, {boardWIn}″ across × {boardHIn}″ of length, ruled
                from the machine's <b>lower-{originCorner === 'br' ? 'RIGHT' : 'LEFT'}</b> corner.
                Jog the blade to that corner of the vinyl, press ORIGIN, and the design cuts exactly
                where it sits on the board — the numbers above are what you'd measure with a ruler.
                The further up the board it sits, the more media feeds before the first cut.
              </p>
            </>
          )}
          <label>Keep cuts clear of the media edges (in)
            <input
              type="number"
              min={0}
              max={4}
              step={0.25}
              value={edgeMinIn}
              onChange={(e) => setEdgeMinIn(Math.min(4, Math.max(0, +e.target.value || 0)))}
            />
          </label>
          <p className="hint">
            The dashed line on the board is the safe zone. Flock that is not under the pinch rollers lifts as the blade sweeps it, and holes cut there come out ragged. 0 turns the check off.
          </p>
          {edgeClear && (
            <p className="hint" style={{ color: '#f0b95e' }} role="alert">{edgeClear.msg}</p>
          )}
          {offBoard && (
            <p className="hint" style={{ color: '#f0b95e' }}>
              Part of the design sits outside the {boardWIn}″ × {boardHIn}″ artboard. Move it back inside or enlarge the loaded media area before cutting.
            </p>
          )}
          {cutBlocked && (
            <p className="modal-warn" role="alert">
              {frameOutside ? frameWarning : conditionIssue || cutIssues.join(' ')}
              {!frameOutside && !conditionIssue && spacingAudit.removal.length > 0 && (
                <>
                  {' '}
                  <button style={{ width: 'auto', padding: '2px 8px', fontSize: 11, marginTop: 4 }} onClick={fixOverlaps}>
                    Fix spacing — remove {spacingAudit.removal.length}
                  </button>
                </>
              )}
            </p>
          )}
          <div className="toolrow">
            <button disabled={!cutCount || cutBlocked} onClick={() => { try { download(`stonecut-${cutLayerSlug}.plt`, cutData()) } catch (e) { setStatus(e instanceof Error ? e.message : String(e)) } }}>Download .plt</button>
            <button disabled={!cutCount || cutBlocked} onClick={() => download(`stonecut-${cutLayerSlug}.svg`, toSVG(framedCutJob), 'image/svg+xml')}>SVG (Cricut)</button>
            <button disabled={!cutCount || cutBlocked} onClick={() => download(`stonecut-${cutLayerSlug}.dxf`, toDXF(framedCutJob), 'application/dxf')}>DXF (laser)</button>
          </div>
          {savedProfile && <details className="saved-profile"><summary>Saved cutter profile — review before use</summary>
            <p>{savedProfile.format.toUpperCase()} · {(1 / savedProfile.gpStep).toFixed(3)} mm step · {savedProfile.originCorner === 'br' ? 'lower-right' : 'lower-left'} origin · {savedProfile.preset.name}, force {savedProfile.preset.force}, speed {savedProfile.preset.speed}, {savedProfile.preset.passes} passes</p>
            <button onClick={() => {
              setFormat(savedProfile.format); setGpStep(savedProfile.gpStep); setOriginCorner(savedProfile.originCorner)
              setSendConditions(savedProfile.sendConditions); setSwapAxes(savedProfile.swapAxes); setWCircles(savedProfile.wCircles); setOvercut(savedProfile.overcut)
              const next = [...presets.filter((p) => p.name !== savedProfile.preset.name && p.name !== savedProfile.linePreset.name), savedProfile.preset]
              if (savedProfile.linePreset.name !== savedProfile.preset.name) next.push(savedProfile.linePreset)
              setPresets(next); setPresetIdx(next.findIndex((p) => p.name === savedProfile.preset.name)); setLinePresetName(savedProfile.linePreset.name)
              setSavedProfile(null); setStatus('Saved cutter profile loaded — verify the machine matches before sending')
            }}>Use saved cutter profile</button>
          </details>}
          {/* Machine-level settings change once per cutter, not per job, so they
              stay folded: the Cut button must never be a screen away. */}
          <details className="sec sub">
            <summary>Cutter setup</summary>
            <div className="sec-body">
          <label>Command mode
            <select value={format} onChange={(e) => setFormat(e.target.value as 'gpgl' | 'hpgl')}>
              <option value="gpgl">GP-GL (CE6000 factory default)</option>
              <option value="hpgl">HP-GL (if COMMAND menu set to HP-GL)</option>
            </select>
          </label>
          <label>Overcut (mm)
            <input type="number" min={0} max={3} step={0.1} value={overcut}
              onChange={(e) => setOvercut(Math.min(3, Math.max(0, +e.target.value || 0)))} />
          </label>
          <p className="hint">
            Each hole is recut {overcut > 0 ? `${overcut} mm` : 'nothing'} past its closing point, so the
            blade's swivel doesn't leave a tag holding the chad in. 0.5 mm suits sticky flock; 0 = off.
          </p>
          {format === 'gpgl' && (
            <>
              <label className="row">
                <input type="checkbox" checked={wCircles}
                  onChange={(e) => setWCircles(e.target.checked)} />
                {' '}Firmware circles (GP-GL W command)
              </label>
              <p className="hint">
                Holes cut as one arc command each — the machine interpolates a truly round circle and the
                job streams ~20× less data than the segment polygons. <b>Test-cut a few holes first</b>:
                if circles land in the wrong place or come with a stray line, turn this back off (the
                plotter's own W-command pen setting varies by firmware).
              </p>
              <label className="row">
                <input type="checkbox" checked={swapAxes}
                  onChange={(e) => setSwapAxes(e.target.checked)} />
                {' '}Swap axes (feed axis is the model's Y)
              </label>
              <label className="row">
                <input type="checkbox" checked={sendConditions}
                  onChange={(e) => setSendConditions(e.target.checked)} />
                {' '}Send speed/force from the app
              </label>
              <p className="hint">
                On (default): sends the material preset's <code>!speed</code> and
                <code>*accel,force</code> ahead of the geometry. The cutter only honours them
                when TOOLS SETTING → CONDITION PRIORITY is PROGRAM. Off: pure geometry, the
                panel conditions are used.
              </p>
              <label>GP-GL step size (must match the machine)
                <select value={gpStep} onChange={(e) => setGpStep(+e.target.value)}>
                  <option value={10}>0.100 mm — 254 steps/inch</option>
                  <option value={20}>0.050 mm — 508 steps/inch</option>
                  <option value={40}>0.025 mm — 1016 steps/inch</option>
                  <option value={100}>0.010 mm — 2540 steps/inch</option>
                </select>
              </label>
              <p className="hint">
                MENU → I/F → STEP SIZE on the CE6000. A mismatch scales the whole job with no
                error — 0.100 mm sent as 0.050 mm cuts everything at double size.
              </p>
            </>
          )}
          <label>Cutter origin corner
            <select value={originCorner} onChange={(e) => setOriginCorner(e.target.value as OriginCorner)}>
              <option value="bl">Lower-LEFT of the material</option>
              <option value="br">Lower-RIGHT of the material (Graphtec default)</option>
            </select>
          </label>
          <p className="hint">
            Where you press ORIGIN on the machine. Graphtec carriages home to the right — if the
            job feeds a long way before cutting, this is set to the wrong side.
          </p>
          <p className="hint" style={{ marginTop: 10 }}>
            Diagnostic: a bare <b>L</b> (20 mm tall, 10 mm foot) 2 mm from the origin — nothing
            but M and D. Asymmetric on purpose: how the L comes out tells you the axis mapping
            and whether the job is mirrored, at a cost of about an inch of material.
          </p>
          <div className="toolrow">
            <button disabled={sending} onClick={requestTestCut}>Send diagnostic L…</button>
            <button onClick={() => download('stonecut-testshape.plt', gpglTestShape(gpStep, 2, swapAxes))}>Download it</button>
          </div>
            </div>
          </details>
        </Section>
        <div className="cutbar">
          {cutterReachable
            ? <button className="primary" disabled={!cutCount || cutBlocked || sending} onClick={doSend}>{sending ? 'Sending…' : '⚡ Cut on Graphtec'}</button>
            : <button className="primary" disabled={!cutCount || cutBlocked} title="This device cannot drive a cutter — export the file and cut from the desktop app" onClick={() => download(`stonecut-${cutLayerSlug}.svg`, toSVG(framedCutJob), 'image/svg+xml')}>Export cut file</button>}
          <div className="cutbar-meta">
            {/* what will cut used to be a line of its own in the header; it
                belongs next to the button that does it */}
            {(selectionCut ? 'Selected objects' : cutLayer === 'all' ? 'Whole design' : cutLayer) + ' · '}
            {cutCount ?[framedCutJob.stones.length ? `${framedCutJob.stones.length} stones` : '', framedCutJob.paths?.length ? `${framedCutJob.paths.length} cut line${framedCutJob.paths.length === 1 ? '' : 's'}` : ''].filter(Boolean).join(' + ') : 'add a design to cut'}
            {fromOrigin && placement === 'artboard' && ` · ${fromOrigin.across.toFixed(2)}″ across, ${fromOrigin.feed.toFixed(2)}″ up from origin`}
          </div>
          {/* The reason a cut is blocked used to live only inside the Cut
              section; with it collapsed the pinned button just looked dead. */}
          {cutCount > 0 && cutBlocked && (
            <p className="modal-warn" role="alert" style={{ margin: '6px 0 0' }}>
              {frameOutside ? frameWarning : conditionIssue || cutIssues.join(' ')}
              {!frameOutside && !conditionIssue && offBoard && ' Part of the design is off the media — Edit → Select all, then drag it back on, or delete the stray stones. To cut only the vinyl lines, click them on the board first.'}
              {/* Don't send the operator hunting through a panel for a fix
                  the app can apply itself (Doc, 2026-12-01). */}
              {!frameOutside && !conditionIssue && spacingAudit.removal.length > 0 && (
                <>
                  {' '}
                  <button
                    style={{ width: 'auto', padding: '2px 8px', fontSize: 11, marginTop: 4 }}
                    title={`Removes the ${spacingAudit.removal.length} stones that crowd a neighbour — ⌘Z undoes`}
                    onClick={fixOverlaps}
                  >
                    Fix spacing — remove {spacingAudit.removal.length}
                  </button>
                  {' '}
                  <button
                    style={{ width: 'auto', padding: '2px 8px', fontSize: 11, marginTop: 4 }}
                    title="Select the crowded stones on the board so you can judge them yourself"
                    onClick={showOverlaps}
                  >
                    Show me
                  </button>
                </>
              )}
            </p>
          )}
        </div>
      </aside>
      <div
        className="panel-resizer"
        title="Drag to resize the sidebar"
        onPointerDown={(e) => { panelDrag.current = true; e.currentTarget.setPointerCapture(e.pointerId) }}
        onPointerMove={(e) => { if (panelDrag.current) setPanelW(Math.min(560, Math.max(240, e.clientX))) }}
        onPointerUp={() => { panelDrag.current = false }}
      />

      {/* Icon rail. Everything here was reachable only from a menu or a
          collapsed sidebar section before; Kevin wanted the common tools
          visible on the board without opening anything. */}
      <nav className="toolrail" aria-label="Tools">
        {([
          ['select', 'select', 'Select / move (V)', () => switchTool('select')],
          ['add', 'add', 'Add a hole (A) — click the board to place one, click a hole to erase it', () => switchTool('add')],
          ['node', 'node', 'Edit nodes (N)', () => switchTool('node')],
          ['pen', 'pen', 'Pen — a cut line or a path of holes (P)', () => setTool('pen')],
          ['draw', 'draw', 'Draw freehand — trace by hand into a cut line or holes (D)', () => switchTool('draw')],
        ] as const).map(([id, icon, tip, run]) => (
          <button
            key={id}
            type="button"
            className={`railbtn${tool === id ? ' active' : ''}`}
            aria-pressed={tool === id}
            aria-label={tip}
            title={tip}
            onClick={run}
          >
            <Icon name={icon} />
          </button>
        ))}
        {/* What Pen and Draw make, right under them: the same setting as the
            Output dropdown in the options bar, which only shows once one of
            the two tools is already live. */}
        <label className="railpick" title="What the Pen and Draw tools make: cut lines, rhinestone holes, or both">
          <span>{penOut === 'line' ? 'Lines' : penOut === 'stones' ? 'Holes' : 'Both'}<i>▾</i></span>
          <select aria-label="Pen and Draw make" value={penOut} onChange={(e) => setPenOut(e.target.value as typeof penOut)}>
            <option value="line">Cut lines</option>
            <option value="stones">Holes (stones along the path)</option>
            <option value="both">Both</option>
          </select>
        </label>
        <div className="rail-sep" />
        {([
          ['text', 'Add text', () => openSection('Text', 'input')],
          ['shapes', 'Add a shape', () => openSection('Shapes')],
          ['image', 'Trace an image', () => openSection('Image', 'input[type=file]')],
          ['fill', 'Outline and fill settings', () => openSection('Stones')],
          ['vector', 'Vector cut lines', () => openSection('Vector cut')],
          ['template', 'Templates', () => openSection('Templates')],
        ] as const).map(([icon, tip, run]) => (
          <button key={icon} type="button" className="railbtn" aria-label={tip} title={tip} onClick={run}>
            <Icon name={icon} />
          </button>
        ))}
        <div className="rail-sep" />
        <button type="button" className="railbtn" aria-label="Undo (⌘Z)" title="Undo (⌘Z)" onClick={undo}><Icon name="undo" /></button>
        <button type="button" className="railbtn" aria-label="Redo (⌘⇧Z)" title="Redo (⌘⇧Z)" onClick={redo}><Icon name="redo" /></button>
        <button
          type="button"
          className="railbtn"
          disabled={!hasSel && !selVecs.size}
          aria-label="Delete selected (⌫)"
          title="Delete selected (⌫)"
          onClick={() => {
            if (hasSel) { mutate((prev) => prev.filter((_, i) => !selection.has(i))); setSelection(new Set()) }
            if (selVecs.size) { mutateVectors((prev) => prev.filter((v) => !selVecs.has(v.id))); setSelVecs(new Set()) }
          }}
        >
          <Icon name="trash" />
        </button>
      </nav>

      <main
        className={`canvas-wrap${dragOver ? ' dragover' : ''}`}
        data-tool={tool}
        ref={wrapRef}
        onDragOver={(e) => { e.preventDefault(); if (!dragOver) setDragOver(true) }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => { void onBoardDrop(e) }}
      >
        <div className="bars" ref={barRef}>
        {/* The tools themselves moved to the icon rail; this bar now carries
            the options for whichever tool is live, plus its one-line how-to. */}
        <div className="toolbar" role="toolbar" aria-label="Tool options">
          <b className="tb-name">{toolName}</b>
          {tool === 'add' && (
            <>
              <span className="tb">Place as</span>
              {/* chips, not a select: visible without opening anything, and
                  the active choice reads at a glance */}
              {([['auto', 'Auto'], ['outline', 'Outline'], ['fill', 'Fill']] as const).map(([v, lbl]) => (
                <button
                  key={v}
                  className={`chip ${addField === v ? 'active' : ''}`}
                  style={{ width: 'auto', margin: 0 }}
                  title={v === 'auto' ? 'Match whatever field the click lands in' : `Always place ${v} stones`}
                  onClick={() => setAddField(v)}
                >{lbl}</button>
              ))}
            </>
          )}
          {/* Output belongs to BOTH freehand tools — finishPen() has always
              honoured penOut for a Draw stroke, but the control only showed
              for the Pen, so tracing an image by hand could only make stones. */}
          {(tool === 'pen' || tool === 'draw') && (
            <>
              <label className="tb">Output
                <select value={penOut} onChange={(e) => setPenOut(e.target.value as typeof penOut)}>
                  <option value="line">Cut line</option>
                  <option value="stones">Holes (stones along the path)</option>
                  <option value="both">Both</option>
                </select>
              </label>
              {tool === 'pen' && <label className="tb">Pen shape
                <select value={penMode} title="L straight · S smooth · B Bézier" onChange={(e) => setPenMode(e.target.value as PenMode)}>
                  <option value="straight">Straight segments (L)</option>
                  <option value="curve">Smooth curve through clicks (S)</option>
                  <option value="bezier">Bézier — drag for handles (B)</option>
                </select>
              </label>}
            </>
          )}
          <span className="tb-hint">
            {tool === 'select'
              ? 'Click or drag a box to select · drag to move · double-click a design to grab all of it · arrows nudge · Delete removes'
              : tool === 'add'
                ? 'Click empty board to add a hole · click a hole to erase it'
                : tool === 'node'
                  ? 'Click a line to edit it · drag anchors and handles · double-click a segment to add an anchor, an anchor to toggle corner/smooth · Delete removes'
                  : tool === 'draw'
                    ? `Drag with a stylus, finger or mouse · release to commit ${penOut === 'line' ? 'a cut line' : penOut === 'both' ? 'stones and a cut line' : 'stones, beaded at the current size and gap'} · good for tracing a reference image by hand`
                  : penMode === 'bezier'
                    ? 'Click = corner · press-and-drag = curve · click the first point to close · Enter finishes · Esc Esc leaves'
                    : penMode === 'curve'
                      ? 'Click along the curve · click the first point to close · Enter finishes · Esc Esc leaves'
                      : 'Click to place corners · hold Shift for level, plumb or 45° · click the first point to close · Enter finishes · Esc Esc leaves'}
          </span>
        </div>
        <div className="zoombar">
          <button className="zbtn" title="Zoom out (⌘−)" onClick={() => zoomAbout(zoom / 1.25)}>−</button>
          <input
            type="range"
            min={Math.log(ZOOM_MIN)}
            max={Math.log(ZOOM_MAX)}
            step={0.01}
            value={Math.log(zoom)}
            onChange={(e) => zoomAbout(Math.exp(+e.target.value))}
          />
          <button className="zbtn" title="Zoom in (⌘+)" onClick={() => zoomAbout(zoom * 1.25)}>+</button>
          <span className="zpct">{Math.round((zoom / PX_PER_MM_100) * 100)}%</span>
          <button className="zbtn" disabled={!stones.length && !vectors.length} title="Zoom to the design (F)" onClick={fitDesign}>Fit design</button>
          <button className="zbtn" title="Show the whole sheet (⌘0)" onClick={fitSheet}>Fit sheet</button>
          <button className="zbtn" title="Actual size" onClick={() => zoomAbout(PX_PER_MM_100)}>1:1</button>
          <button aria-label="Toggle sparkle preview" className={`zbtn${simView ? ' active' : ''}`} title="Sparkle simulation — stones render as gems" onClick={() => setSimView((o) => !o)}>✨</button>
          <button aria-label="Open garment mockup" className="zbtn" disabled={!stones.length && !vectors.length} title="Garment mockup" onClick={() => setMockupOpen(true)}>👕</button>
          <span style={{ marginLeft: 12 }}>Plotter</span>
          <select
            value={PLOTTERS.find((p) => p.cutIn === boardWIn)?.id ?? 'custom'}
            onChange={(e) => { const p = PLOTTERS.find((q) => q.id === e.target.value); if (p) setBoardWIn(p.cutIn) }}
            style={{ width: 'auto' }}
          >
            {PLOTTERS.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.cutIn}″ wide</option>)}
            <option value="custom">Custom width</option>
          </select>
          <span title="Width of the loaded media between the pinch rollers, and how much length is loaded">Media</span>
          <input
            type="number"
            min={1}
            max={60}
            step={0.25}
            aria-label="Loaded media width in inches" key={`bw-${boardWIn}`}
            defaultValue={boardWIn}
            // commit on blur/Enter, NOT per keystroke: backspacing "22"
            // passed through "2" and "" and the artboard collapsed to 1"
            // mid-edit — which read as "Delete deleted my artboard" when
            // this field happened to hold focus
            onBlur={(e) => setBoardWIn(Math.min(60, Math.max(1, +e.target.value || boardWIn)))}
            onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
            style={{ width: 54 }}
          />
          <span>×</span>
          <input
            type="number"
            min={1}
            max={60}
            step={0.5}
            aria-label="Loaded media height in inches" key={`bh-${boardHIn}`}
            defaultValue={boardHIn}
            onBlur={(e) => setBoardHIn(Math.min(60, Math.max(1, +e.target.value || boardHIn)))}
            onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
            style={{ width: 54 }}
          />
          <input
            type="color" aria-label="Material color"
            value={boardColor ?? '#1a1f2b'}
            onChange={(e) => setBoardColor(e.target.value)}
            style={{ width: 30, padding: 0, height: 22 }}
          />
          {boardColor && (
            <button className="zbtn" title="Back to the default board" onClick={() => setBoardColor(null)}>×</button>
          )}
          <button
            disabled={!stones.length}
            style={{ marginLeft: 'auto', width: 'auto', marginTop: 0 }}
            onClick={() => { mutate(() => []); setSelection(new Set()) }}
          >
            Clear all
          </button>
        </div>
        </div>
        {startCardShown && !stones.length && !vectors.length && !pending && <div className="start-card">
          <h2>Start your next design</h2><p>Create lettering, convert artwork, or reopen a project.</p>
          <div className="start-actions">
            <button className="primary" onClick={() => setStartCardShown(false)}>Blank project</button>
            <button onClick={() => openSection('Text', 'input')}>Create text</button>
            <button onClick={() => openSection('Image', 'input[type=file]')}>Import artwork</button>
            <button onClick={importProjectFile}>Open project</button>
            <button onClick={() => openSection('Templates')}>Use a template</button>
          </div>
          <label className="row" style={{ marginTop: 10 }}>
            <input type="checkbox" checked={!startCardPref} onChange={(e) => setStartCardPref(!e.target.checked)} />
            Always start with a blank project (File → Show start screen brings this back)
          </label>
          <p className="hint">Direct cutter control requires a compatible desktop browser or the StoneCut desktop app.</p>
        </div>}
        {/* stones render on a bitmap: one paint instead of thousands of SVG
            DOM circles, which made scrolling large designs crawl. The SVG
            on top keeps the grid, the preview path, and mouse events. */}
        <div style={{ position: 'relative', width: canvasW * zoom, height: canvasH * zoom }}>
        <svg
          ref={svgRef}
          width={canvasW * zoom}
          height={canvasH * zoom}
          onPointerDown={onCanvasDown}
          onContextMenu={onCanvasContext}
          onPointerMove={onCanvasMove}
          onPointerUp={onCanvasUp}
          onPointerCancel={onCanvasUp}
          onDoubleClick={onCanvasDoubleClick}
          style={{ touchAction: 'none' }}
        >
          <defs>
            <pattern id="grid" width={10 * zoom} height={10 * zoom} patternUnits="userSpaceOnUse">
              <path d={`M ${10 * zoom} 0 L 0 0 0 ${10 * zoom}`} fill="none" stroke="#2a2f3a" strokeWidth="1" />
            </pattern>
            <marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
              <path d="M0,0 L8,4 L0,8 z" fill="#f0b95e" />
            </marker>
          </defs>
          <rect width="100%" height="100%" fill="url(#grid)" />
          {/* The board is the plotter's cutting area at true scale: the
              loaded media, ruled in inches FROM THE MACHINE'S ORIGIN CORNER,
              feed running up the screen. What you see is where it cuts. */}
          <g pointerEvents="none">
            {(() => {
              const W = boardWmm * zoom, H = boardHmm * zoom, inch = 25.4 * zoom
              const right = originCorner === 'br'
              const ox = right ? W : 0 // origin x on screen; carriage runs away from it
              const dir = right ? -1 : 1
              const cols = Math.max(0, Math.ceil(boardWIn) - 1)
              const rows = Math.max(0, Math.ceil(boardHIn) - 1)
              const ruleCol = boardIsLight ? '#b2b9c9' : '#3d4863'
              const labelCol = boardIsLight ? '#4a5469' : '#8b97b5'
              return (
                <>
                  <rect x={0} y={0} width={W} height={H} fill={boardColor ?? '#ffffff'} fillOpacity={boardColor ? 1 : 0.035} stroke="#7789ad" strokeWidth={1.5} />
                  {/* safe zone: cuts closer than edgeMinIn to a sheet edge sit
                      on flock the pinch rollers are not holding flat */}
                  {placement === 'artboard' && edgeMinIn > 0 && edgeMinIn * inch * 2 < Math.min(W, H) && (() => {
                    const m = edgeMinIn * inch
                    const bad = edgeClear?.bad
                    const band = 6
                    return (
                      <>
                        <rect x={m} y={m} width={W - 2 * m} height={H - 2 * m} fill="none" stroke={bad ? '#f0b95e' : ruleCol} strokeWidth={1} strokeDasharray="6 4" />
                        {bad?.left && <rect x={0} y={0} width={m} height={H} fill="#f0b95e" fillOpacity={0.22} />}
                        {bad?.right && <rect x={W - m} y={0} width={m} height={H} fill="#f0b95e" fillOpacity={0.22} />}
                        {bad?.bottom && <rect x={0} y={H - m} width={W} height={m} fill="#f0b95e" fillOpacity={0.22} />}
                        {bad?.top && <rect x={0} y={0} width={W} height={m} fill="#f0b95e" fillOpacity={0.22} />}
                        {bad?.left && <line x1={band / 2} y1={0} x2={band / 2} y2={H} stroke="#f0b95e" strokeWidth={band} />}
                        {bad?.right && <line x1={W - band / 2} y1={0} x2={W - band / 2} y2={H} stroke="#f0b95e" strokeWidth={band} />}
                        {bad?.bottom && <line x1={0} y1={H - band / 2} x2={W} y2={H - band / 2} stroke="#f0b95e" strokeWidth={band} />}
                        {bad?.top && <line x1={0} y1={band / 2} x2={W} y2={band / 2} stroke="#f0b95e" strokeWidth={band} />}
                        {bad && (
                          <text x={W / 2} y={H / 2} fill="#f0b95e" fontSize={12} fontWeight={700} textAnchor="middle" stroke="#12151c" strokeWidth={3} paintOrder="stroke">
                            ⚠ cuts within {edgeMinIn}″ of the media edge — rollers may not hold the sheet flat there
                          </text>
                        )}
                      </>
                    )
                  })()}
                  {Array.from({ length: cols }, (_, k) => k + 1).map((i) => (
                    <g key={`v${i}`}>
                      <line x1={ox + dir * i * inch} y1={0} x2={ox + dir * i * inch} y2={H} stroke={ruleCol} strokeWidth={1} />
                      <text x={ox + dir * i * inch + (right ? 3 : -3)} y={H - 4} fill={labelCol} fontSize={10} textAnchor={right ? 'start' : 'end'}>{i}"</text>
                    </g>
                  ))}
                  {Array.from({ length: rows }, (_, k) => k + 1).map((i) => (
                    <g key={`h${i}`}>
                      <line x1={0} y1={H - i * inch} x2={W} y2={H - i * inch} stroke={ruleCol} strokeWidth={1} />
                      <text x={right ? W - 3 : 3} y={H - i * inch + 11} fill={labelCol} fontSize={10} textAnchor={right ? 'end' : 'start'}>{i}"</text>
                    </g>
                  ))}
                  {/* origin corner + axes, drawn the way the operator sees the machine */}
                  <circle cx={ox} cy={H} r={5} fill="#f0b95e" stroke="#12151c" strokeWidth={1.5} />
                  <text x={ox + dir * 28} y={H - 40} fill="#f0b95e" fontSize={10} fontWeight={700} textAnchor={right ? 'end' : 'start'}>ORIGIN</text>
                  {/* axes sit inboard of the ruler labels so neither hides the other */}
                  <line x1={ox + dir * 28} y1={H - 52} x2={ox + dir * 28} y2={H - 112} stroke="#f0b95e" strokeWidth={1.5} markerEnd="url(#arrow)" />
                  <text x={ox + dir * 34} y={H - 60} fill="#f0b95e" fontSize={10} textAnchor={right ? 'end' : 'start'}>feed ↑ into machine</text>
                  <line x1={ox + dir * 40} y1={H - 28} x2={ox + dir * 100} y2={H - 28} stroke="#f0b95e" strokeWidth={1.5} markerEnd="url(#arrow)" />
                  <text x={ox + dir * 106} y={H - 24} fill="#f0b95e" fontSize={10} textAnchor={right ? 'end' : 'start'}>carriage</text>
                  <text x={right ? 4 : W - 4} y={12} fill={boardIsLight ? '#4a5469' : '#7789ad'} fontSize={11} textAnchor={right ? 'start' : 'end'}>
                    media {boardWIn}" × {boardHIn}" · origin lower-{right ? 'right' : 'left'}
                  </text>
                </>
              )
            })()}
          </g>
          {/* Reference image: under the stones (they paint on the canvas
              above this SVG) and under every selection overlay, so it reads
              as something to trace rather than part of the design. */}
          {imageSourceUrl && refOn && (
            <image
              href={imageSourceUrl}
              x={refBox.x * zoom}
              y={refBox.y * zoom}
              width={refBox.w * zoom}
              height={refBox.h * zoom}
              opacity={refOpacity / 100}
              preserveAspectRatio="none"
              pointerEvents="none"
            />
          )}
          {marquee && (
            <rect
              x={Math.min(marquee.x0, marquee.x1) * zoom}
              y={Math.min(marquee.y0, marquee.y1) * zoom}
              width={Math.abs(marquee.x1 - marquee.x0) * zoom}
              height={Math.abs(marquee.y1 - marquee.y0) * zoom}
              fill="#5b7bd9"
              fillOpacity={0.12}
              stroke="#5b7bd9"
              strokeDasharray="4 3"
              pointerEvents="none"
            />
          )}
          {(snapLines.x != null || snapLines.y != null) && (
            <g pointerEvents="none">
              {snapLines.x != null && <line x1={snapLines.x * zoom} y1={0} x2={snapLines.x * zoom} y2={canvasH * zoom} stroke="#ff5f9e" strokeWidth={1} strokeDasharray="5 4" />}
              {snapLines.y != null && <line x1={0} y1={snapLines.y * zoom} x2={canvasW * zoom} y2={snapLines.y * zoom} stroke="#ff5f9e" strokeWidth={1} strokeDasharray="5 4" />}
            </g>
          )}
          {[...vectors].sort((p2, q2) => (layerRank.get(layerOf(p2)) ?? 0) - (layerRank.get(layerOf(q2)) ?? 0)).filter(layerShown).map((v) => (
            <path
              key={v.id}
              d={vecD(v.base)}
              transform={`translate(${v.x * zoom} ${v.y * zoom}) scale(${v.s * zoom})`}
              fill={v.fill ?? 'none'}
              fillRule="evenodd"
              fillOpacity={0.9}
              stroke={selVecs.has(v.id) ? '#f0b95e' : (v.strokeW ?? 0) > 0 || !v.fill ? v.stroke ?? '#8fd3ff' : 'none'}
              strokeWidth={selVecs.has(v.id)
                ? Math.max((v.strokeW ?? 0) / v.s, 2 / (v.s * zoom))
                : (v.strokeW ?? 0) > 0 ? (v.strokeW as number) / v.s : 1.5 / (v.s * zoom)}
              pointerEvents="none"
            />
          ))}
          {/* Live freehand stroke: the raw ink, plus where the holes will
              land. Drawn from the UNSIMPLIFIED points so the line tracks the
              stylus exactly — simplification happens on lift, and showing its
              result mid-stroke would make the ink lag the tip. */}
          {tool === 'draw' && stroke && stroke.length > 1 && (() => {
            const d = 'M' + stroke.map((q) => `${(q.x * zoom).toFixed(1)},${(q.y * zoom).toFixed(1)}`).join('L')
            const r = ((sizes[curSize]?.holeMm ?? 3) / 2) * zoom
            return (
              <g pointerEvents="none">
                <path d={d} fill="none" stroke="#8fd3ff" strokeWidth={1.5} strokeLinecap="round" />
                {penOut !== 'line' && strokePreview.map((q, i) => (
                  <circle key={`s${i}`} cx={q.x * zoom} cy={q.y * zoom} r={r} fill="#f0b95e" fillOpacity={0.35} />
                ))}
              </g>
            )
          })()}
          {tool === 'pen' && penPts.length > 0 && (() => {
            const d = 'M' + flattenPath(penPath(penPts, false)).map((q) => `${(q.x * zoom).toFixed(1)},${(q.y * zoom).toFixed(1)}`).join('L')
            const r = ((sizes[curSize]?.holeMm ?? 3) / 2) * zoom
            return (
              <g pointerEvents="none">
                <path d={d} fill="none" stroke="#f0b95e" strokeWidth={1.5} strokeDasharray="5 3" />
                {penOut !== 'line' && penPreview.map((q, i) => (
                  <circle key={`g${i}`} cx={q.x * zoom} cy={q.y * zoom} r={r} fill="#f0b95e" fillOpacity={0.35} />
                ))}
                {penMode === 'bezier' && penPts.map((a, i) => [a.hi, a.ho].filter((h) => hasHandle(a, h)).map((h, k) => (
                  <g key={`h${i}${k}`}>
                    <line x1={a.x * zoom} y1={a.y * zoom} x2={h.x * zoom} y2={h.y * zoom} stroke="#8fd3ff" strokeWidth={1} />
                    <circle cx={h.x * zoom} cy={h.y * zoom} r={3} fill="#12151c" stroke="#8fd3ff" strokeWidth={1.2} />
                  </g>
                )))}
                {penPts.map((q, i) => (
                  <rect key={i} x={q.x * zoom - 3} y={q.y * zoom - 3} width={6} height={6} fill={i === 0 ? '#f0b95e' : '#12151c'} stroke="#f0b95e" strokeWidth={1.2} />
                ))}
              </g>
            )
          })()}
          {nodeVec && (() => {
            const v = nodeVec
            const bz = v.bez
            if (!bz) return null
            const total = bz.reduce((n, pp) => n + pp.a.length, 0)
            // a traced mascot can carry 30k+ vertices — that many DOM rects
            // kills the tab; node-edit stays for hand-sized paths
            if (total > 4000) {
              return (
                <text x={(v.x + (v.baseW * v.s) / 2) * zoom} y={(v.y - 3) * zoom} fill="#f0b95e" fontSize={12} textAnchor="middle" pointerEvents="none">
                  {total.toLocaleString()} points — too many to node-edit; use Offset / Pathfinder, or simplify the trace
                </text>
              )
            }
            const r = 3.5
            const B = (q: Pt) => ({ x: (q.x * v.s + v.x) * zoom, y: (q.y * v.s + v.y) * zoom })
            const showAll = total <= 600
            return (
              <g pointerEvents="none">
                {bz.map((pp, pi) => pp.a.map((a, ai) => {
                  const key = `${pi}:${ai}`
                  const sel = nodeSel.has(key)
                  const A = B(a)
                  const handles = showAll || sel ? [a.hi, a.ho].filter((h) => hasHandle(a, h)) : []
                  return (
                    <g key={key}>
                      {handles.map((h, k) => {
                        const H = B(h)
                        return (
                          <g key={k}>
                            <line x1={A.x} y1={A.y} x2={H.x} y2={H.y} stroke="#8fd3ff" strokeWidth={1} />
                            <circle cx={H.x} cy={H.y} r={3} fill="#12151c" stroke="#8fd3ff" strokeWidth={1.2} />
                          </g>
                        )
                      })}
                      {/* smooth anchors draw as diamonds, corners as squares */}
                      <rect
                        x={A.x - r}
                        y={A.y - r}
                        width={r * 2}
                        height={r * 2}
                        fill={sel ? '#f0b95e' : '#12151c'}
                        stroke={sel ? '#12151c' : '#8fd3ff'}
                        strokeWidth={1.2}
                        transform={a.smooth ? `rotate(45 ${A.x} ${A.y})` : undefined}
                      />
                    </g>
                  )
                }))}
              </g>
            )
          })()}
          {tool === 'select' && vecSelBox && (() => {
            const b = vecSelBox
            const w = b.maxX - b.minX, h = b.maxY - b.minY
            const rq = rotHandlePos(b)
            return (
              <g pointerEvents="none">
                <rect x={b.minX * zoom} y={b.minY * zoom} width={w * zoom} height={h * zoom} fill="none" stroke="#f0b95e" strokeWidth={1.5} strokeDasharray="6 3" />
                {HANDLES.map((hd) => {
                  const q = handlePos(b, hd)
                  return <rect key={hd} x={q.x * zoom - HANDLE_PX / 2} y={q.y * zoom - HANDLE_PX / 2} width={HANDLE_PX} height={HANDLE_PX} fill="#f0b95e" stroke="#12151c" strokeWidth={1.5} />
                })}
                <line x1={((b.minX + b.maxX) / 2) * zoom} y1={b.minY * zoom} x2={rq.x * zoom} y2={rq.y * zoom} stroke="#f0b95e" strokeWidth={1.5} />
                <circle cx={rq.x * zoom} cy={rq.y * zoom} r={HANDLE_PX / 2 + 1} fill="#f0b95e" stroke="#12151c" strokeWidth={1.5} />
                <text x={b.minX * zoom} y={rq.y * zoom - 8} fill="#f0b95e" fontSize={12} fontWeight={700}>
                  {w.toFixed(0)} × {h.toFixed(0)} mm · {(w / 25.4).toFixed(2)}″ × {(h / 25.4).toFixed(2)}″
                </text>
              </g>
            )
          })()}
          {tool === 'select' && selBox && (() => {
            const b = resizeBox ?? selBox
            const w = b.maxX - b.minX, h = b.maxY - b.minY
            const rq = rotHandlePos(b)
            return (
              <g pointerEvents="none">
                <rect x={b.minX * zoom} y={b.minY * zoom} width={w * zoom} height={h * zoom} fill="none" stroke="#f0b95e" strokeWidth={1.5} strokeDasharray="6 3" />
                {HANDLES.map((hd) => {
                  const q = handlePos(b, hd)
                  return <rect key={hd} x={q.x * zoom - HANDLE_PX / 2} y={q.y * zoom - HANDLE_PX / 2} width={HANDLE_PX} height={HANDLE_PX} fill="#f0b95e" stroke="#12151c" strokeWidth={1.5} />
                })}
                <line x1={((b.minX + b.maxX) / 2) * zoom} y1={b.minY * zoom} x2={rq.x * zoom} y2={rq.y * zoom} stroke="#f0b95e" strokeWidth={1.5} />
                <circle cx={rq.x * zoom} cy={rq.y * zoom} r={HANDLE_PX / 2 + 1} fill="#f0b95e" stroke="#12151c" strokeWidth={1.5} />
                <text x={b.minX * zoom} y={rq.y * zoom - 8} fill="#f0b95e" fontSize={12} fontWeight={700}>
                  {w.toFixed(0)} × {h.toFixed(0)} mm · {(w / 25.4).toFixed(2)}″ × {(h / 25.4).toFixed(2)}″
                </text>
              </g>
            )
          })()}
          {previewLive && previewPath && (
            <path
              d={previewPath}
              fill="#5b7bd9"
              fillOpacity={0.1}
              stroke="#5b7bd9"
              strokeOpacity={0.3}
              strokeWidth={1}
              fillRule="evenodd"
              pointerEvents="none"
            />
          )}
        </svg>
        <canvas
          ref={stoneCanvasRef}
          style={{ position: 'absolute', left: 0, top: 0, pointerEvents: 'none' }}
        />
        </div>
        {ctxMenu && (() => {
          const run = (fn: () => void) => { setCtxMenu(null); fn() }
          type Item = { label: string; disabled?: boolean; onClick: () => void } | 'sep'
          const items: Item[] =
            ctxMenu.kind === 'vec'
              ? [
                  { label: 'Bead stones along the line', disabled: !selVecs.size, onClick: () => run(() => stoneSelectedVectors('bead')) },
                  { label: 'Stone as a shape — outline', disabled: !selVecs.size, onClick: () => run(() => stoneSelectedVectors('outline')) },
                  { label: 'Stone as a shape — outline + fill', disabled: !selVecs.size, onClick: () => run(() => stoneSelectedVectors('both')) },
                  { label: 'Stone as a shape — fill only', disabled: !selVecs.size, onClick: () => run(() => stoneSelectedVectors('fill')) },
                  'sep',
                  { label: 'Ungroup — split into pieces', disabled: !selVecs.size, onClick: () => run(ungroup) },
                  { label: 'Release holes — outline vs. holes', disabled: !selVecs.size, onClick: () => run(releaseHoles) },
                  'sep',
                  { label: 'New layer from selection', disabled: !selVecs.size, onClick: () => run(newLayerFromSelection) },
                  ...(layers.length > 1 ? [
                    'sep' as const,
                    ...layers.filter((l) => l.id !== activeLayerId).map((l) => ({
                      label: `Move to ${l.name} · ${l.size}${l.fillSize !== l.size ? ` / fill ${l.fillSize}` : ''}`,
                      onClick: () => run(() => moveSelectionToLayer(l.id)),
                    })),
                  ] : []),
                  { label: 'Smooth path', disabled: !selVecs.size, onClick: () => run(() => smoothSelectedVectors(6)) },
                  { label: 'Simplify path', disabled: !selVecs.size, onClick: () => run(() => simplifySelectedVectors(0.25)) },
                  { label: 'Rotate 90° CW', onClick: () => run(() => rotateSelection(90)) },
                  { label: 'Rotate 90° CCW', onClick: () => run(() => rotateSelection(-90)) },
                  { label: 'Flip horizontal', onClick: () => run(() => flipSelection('h')) },
                  { label: 'Flip vertical', onClick: () => run(() => flipSelection('v')) },
                  'sep',
                  { label: 'Unite', disabled: !selVecs.size, onClick: () => run(() => pathfinder('union')) },
                  { label: 'Minus front', disabled: selVecs.size < 2, onClick: () => run(() => pathfinder('difference')) },
                  { label: 'Intersect', disabled: selVecs.size < 2, onClick: () => run(() => pathfinder('intersection')) },
                  { label: 'Exclude', disabled: selVecs.size < 2, onClick: () => run(() => pathfinder('xor')) },
                  'sep',
                  { label: 'Delete', onClick: () => run(() => { mutateVectors((prev) => prev.filter((v) => !selVecs.has(v.id))); setSelVecs(new Set()) }) },
                ]
              : ctxMenu.kind === 'stones'
                ? [
                    { label: 'Select whole design', onClick: () => run(expandToDesigns) },
                    { label: 'Resize design…', disabled: selectedEl == null, onClick: () => run(() => openSection('Edit', 'input[type=number]')) },
                    { label: 'Ungroup element — split into letters', disabled: selectedEl == null, onClick: () => run(ungroupElement) },
                    { label: 'Rotate 90° CW', onClick: () => run(() => rotateSelection(90)) },
                    { label: 'Rotate 90° CCW', onClick: () => run(() => rotateSelection(-90)) },
                    { label: 'Flip horizontal', onClick: () => run(() => flipSelection('h')) },
                    { label: 'Flip vertical', onClick: () => run(() => flipSelection('v')) },
                    'sep',
                    { label: `Set selected to ${curSize}`, onClick: () => run(() => mutate((prev) => prev.map((st, i) => (selection.has(i) ? { ...st, size: curSize } : st)))) },
                    { label: 'Resize selection…', onClick: () => run(resizeWholeSelection) },
                    { label: 'Re-space — current size and spacing', onClick: () => run(respaceSelected) },
                    { label: 'Delete selected stones', onClick: () => run(() => { mutate((prev) => prev.filter((_, i) => !selection.has(i))); setSelection(new Set()) }) },
                    'sep',
                    { label: 'New layer from selection', disabled: !selection.size, onClick: () => run(newLayerFromSelection) },
                    ...(layers.length > 1 ? [
                      'sep' as const,
                      ...layers.filter((l) => l.id !== activeLayerId).map((l) => ({
                        label: `Move to ${l.name} · ${l.size}${l.fillSize !== l.size ? ` / fill ${l.fillSize}` : ''}`,
                        onClick: () => run(() => moveSelectionToLayer(l.id)),
                      })),
                    ] : []),
                  ]
                : [
                    // a board full of PREVIEWS has zero committed objects —
                    // every item below is rightly disabled, which read as
                    // "the menu doesn't work". Offer the commit instead.
                    ...(pending > 0
                      ? [
                          {
                            label: `Add ${pending} previewed stones to the design`,
                            onClick: () => run(() => { if (pendingText) addTextOutput(); if (pendingImage) void generateImage() }),
                          },
                          { label: 'Discard previews', onClick: () => run(discardPreviews) },
                          'sep' as const,
                        ]
                      : []),
                    {
                      label: `Add a hole here (${curSize})`,
                      onClick: () => run(() => {
                        mutate((prev) => [...prev, { x: ctxMenu.mm.x, y: ctxMenu.mm.y, size: curSize, layer: 'outline' as const, lay: activeLayerId }])
                        setStatus(`Hole added at ${curSize} — the ⊕ Add / erase tool (A) keeps adding on every click`)
                      }),
                    },
                    'sep',
                    { label: 'Insert graphic…', onClick: () => run(pickImageFile) },
                    { label: 'Insert cut file (SVG)…', onClick: () => run(importSvg) },
                    { label: 'Browse templates…', onClick: () => run(() => openSection('Templates')) },
                    { label: 'Add text…', onClick: () => run(() => openSection('Text', 'input')) },
                    'sep',
                    { label: 'Select all', disabled: !stones.length && !vectors.length, onClick: () => run(() => { setSelection(new Set(stones.map((_, i) => i))); setSelVecs(new Set(vectors.map((v) => v.id))) }) },
                    { label: 'Center on board', disabled: !stones.length && !vectors.length, onClick: () => run(centerOnBoard) },
                    { label: 'Move to origin corner', disabled: !stones.length && !vectors.length, onClick: () => run(() => placeFromOrigin(0.5, 0.5)) },
                    'sep',
                    { label: 'Clear all', disabled: !stones.length && !vectors.length && !pending, onClick: () => run(clearAll) },
                  ]
          return (
            <div
              className="menu-list"
              style={{ position: 'fixed', left: Math.min(ctxMenu.x, window.innerWidth - 260), top: Math.min(ctxMenu.y, window.innerHeight - items.length * 30 - 20), zIndex: 80 }}
              onMouseDown={(e) => e.stopPropagation()}
              onContextMenu={(e) => e.preventDefault()}
            >
              {items.map((it, i) =>
                it === 'sep' ? (
                  <div key={i} className="menu-sep" />
                ) : (
                  <button key={i} className="menu-item" disabled={it.disabled} onClick={it.onClick}>
                    <span className="menu-label">{it.label}</span>
                  </button>
                ),
              )}
            </div>
          )
        })()}
      </main>
      </div>
    </div>
  )
}
