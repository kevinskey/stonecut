// One codebase ships three ways: the desktop app (Electron), the web app in
// a desktop browser, and the iPad companion (Capacitor). This is the single
// place that asks what the HOST can do.
//
// Deliberately not a device test. "Is this an iPad" is never the real
// question — "can this reach a cutter" and "is a finger driving this" are,
// and they have different answers on the same hardware (an iPad with a
// trackpad hovers; a touchscreen Windows laptop has WebUSB *and* fingers).
// Every flag below is the capability the calling code actually branches on.
//
// Must stay importable under plain node: the test suite pulls in export.ts,
// which reaches this through save-target.ts, with no DOM in sight. So every
// global access is guarded and nothing touches `window` at module scope.

const hasDom = typeof window !== 'undefined' && typeof navigator !== 'undefined'

interface CapacitorGlobal {
  isNativePlatform?: () => boolean
  getPlatform?: () => string
}

const win = () => (hasDom ? (window as unknown as Record<string, unknown>) : undefined)
const ua = () => (hasDom ? navigator.userAgent : '')

/** Chromium-in-a-window: our own Electron build, or a file:// page. */
export const inDesktopShell = (): boolean =>
  hasDom && (/Electron\//.test(ua()) || window.location.protocol === 'file:')

const capacitor = (): CapacitorGlobal | undefined => win()?.Capacitor as CapacitorGlobal | undefined

/** Wrapped as a native app (the iPad companion). */
export const inCapacitor = (): boolean => !!capacitor()?.isNativePlatform?.()

/** 'ios' | 'android' | 'web' — only for things that are genuinely OS-specific. */
export const nativePlatform = (): string => capacitor()?.getPlatform?.() ?? 'web'

/**
 * iOS/iPadOS, including the companion app and Safari. Modern iPads report a
 * Macintosh UA, so the Mac+touch test is the reliable one — a real Mac has no
 * touch points. Used only where the OS itself is the constraint.
 */
export const isIOS = (): boolean => {
  if (!hasDom) return false
  if (nativePlatform() === 'ios') return true
  if (/iPad|iPhone|iPod/.test(ua())) return true
  return /Macintosh/.test(ua()) && (navigator.maxTouchPoints ?? 0) > 1
}

/**
 * Can we talk to the Graphtec? WebUSB exists only in Chromium, and never in
 * any iOS browser (they are all WKWebView underneath, whatever the badge).
 * The cutter UI hangs off this.
 */
export const hasWebUSB = (): boolean =>
  hasDom && typeof (navigator as { usb?: unknown }).usb !== 'undefined' && !isIOS()

/** Live media query — an iPad gains hover the moment a trackpad is attached. */
const mq = (q: string): boolean => {
  if (!hasDom || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia(q).matches
  } catch {
    return false
  }
}

/** Primary input is a fingertip: bigger targets, no hover-only affordances. */
export const coarsePointer = (): boolean => mq('(pointer: coarse)')

/** Hover is meaningful here (tooltips, hover previews are worth showing). */
export const hasHover = (): boolean => mq('(hover: hover)')

/** A hardware keyboard is plausible — cheap proxy, not a guarantee. */
export const likelyKeyboard = (): boolean => !coarsePointer() || hasHover()

/**
 * Share sheet with file payloads. The iPad companion's only real way out:
 * `a.download` is ignored or opens an unsaveable preview in WKWebView.
 * Probe with a real File — Safari advertises `share` but rejects files.
 */
export const canShareFiles = (): boolean => {
  if (!hasDom) return false
  const n = navigator as unknown as { canShare?: (d: unknown) => boolean; share?: unknown }
  if (typeof n.share !== 'function' || typeof n.canShare !== 'function') return false
  try {
    return n.canShare({ files: [new File([new Uint8Array(1)], 'probe.svg', { type: 'image/svg+xml' })] })
  } catch {
    return false
  }
}

/**
 * Pull a ~12MB Tesseract WASM bundle off a CDN? Fine on the web, but in a
 * native app that reads as downloading executable code (App Review 2.5.2),
 * so the companion ships without OCR until the bundle is vendored locally.
 */
export const canFetchRemoteWasm = (): boolean => !inCapacitor()
