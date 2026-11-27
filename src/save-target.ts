// Getting a finished file OUT of the app, on every host we ship to.
//
// `<a download>` is a desktop-browser assumption. In WKWebView — which is
// every iOS browser and the iPad companion — the attribute is ignored: the
// blob either opens as an un-saveable preview or silently does nothing, so
// every SVG / DXF / PNG / zip export dead-ends. iPadOS exports have to go out
// through the share sheet, which is also the better answer there: it reaches
// Files, AirDrop, Mail and the Mac in one gesture.
//
// Order of preference, best-available first:
//   1. navigator.share({ files }) — native share sheet. The ONLY path that
//      works on iPadOS, and must be called inside the user gesture.
//   2. <a download>  — desktop browsers, and the Electron builds where it
//      opens the real native save panel (see filesys.ts on why we prefer it
//      to showSaveFilePicker inside Electron).
//
// Deliberately NOT routed through showSaveFilePicker: callers that want
// save-back-to-the-same-file already use filesys.ts. This is "emit a new
// file", which is a different job.
//
// Stays importable under plain node (the test suite reaches it via export.ts),
// so nothing here touches a global at module scope.

import { canShareFiles, inCapacitor, isIOS } from './platform'

/**
 * Native share, for the companion app.
 *
 * WKWebView's support for navigator.share({files}) is unreliable — it is
 * absent or gesture-fussy depending on the iOS version — and export is the
 * entire point of the iPad build, so it cannot rest on that. The native route
 * is two steps: write the bytes into the app's cache directory, then hand the
 * OS that file's URI.
 *
 * Imported dynamically so neither Capacitor plugin lands in the web bundle,
 * and so this module stays loadable under node for the tests.
 */
async function shareNatively(filename: string, blob: Blob): Promise<boolean> {
  try {
    const [{ Filesystem, Directory }, { Share }] = await Promise.all([
      import('@capacitor/filesystem'),
      import('@capacitor/share'),
    ])
    // Filesystem takes base64, so the blob has to be encoded. FileReader's
    // data URL is the only conversion available in a WebView without pulling
    // the whole file through a string the slow way.
    const base64 = await new Promise<string>((resolve, reject) => {
      const fr = new FileReader()
      fr.onerror = () => reject(fr.error ?? new Error('could not read the export'))
      fr.onload = () => {
        const s = String(fr.result)
        const comma = s.indexOf(',')
        resolve(comma >= 0 ? s.slice(comma + 1) : s)
      }
      fr.readAsDataURL(blob)
    })
    // Cache, not Documents: an export is in transit, not a user document, so
    // the OS may reclaim it. Writing exports into Documents would grow the
    // app's storage forever with files nobody opens again.
    const { uri } = await Filesystem.writeFile({ path: filename, data: base64, directory: Directory.Cache })
    await Share.share({ title: filename, url: uri })
    return true
  } catch {
    // Includes the user dismissing the sheet, which the plugin also reports as
    // a rejection. Nothing left to fall back to on this host, so the caller
    // stashes the file for a retry rather than claiming success.
    return false
  }
}

export type SaveOutcome = 'shared' | 'downloaded' | 'cancelled' | 'needs-gesture'

const BINARY_HINT = /\.(zip|png|jpg|jpeg|pdf)$/i

/** True when the share sheet is both available and the right call here. */
const preferShare = (): boolean => canShareFiles() && isIOS()

/**
 * Hand `content` to the user as `filename`.
 *
 * Call it directly from the click/keydown handler — iOS throws
 * NotAllowedError if navigator.share() lands outside the user gesture, and
 * an `await` on anything slow first is enough to lose it.
 *
 * Returns how it went. 'cancelled' means the user dismissed the share sheet,
 * which is not an error and must not surface as one.
 */
export async function saveFile(
  filename: string,
  content: BlobPart | Blob,
  mime = 'text/plain',
): Promise<SaveOutcome> {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mime })

  // The companion app: native share sheet, and no download path behind it.
  if (inCapacitor()) {
    if (await shareNatively(filename, blob)) return 'shared'
    stash = { filename, blob }
    return 'needs-gesture'
  }

  if (preferShare()) {
    try {
      const file = new File([blob], filename, { type: blob.type || mime })
      // Re-probe with the REAL file: canShareFiles() proved the API accepts a
      // tiny svg, which says nothing about a 40MB zip.
      const n = navigator as unknown as { canShare: (d: unknown) => boolean; share: (d: unknown) => Promise<void> }
      if (n.canShare({ files: [file] })) {
        await n.share({ files: [file], title: filename })
        return 'shared'
      }
    } catch (e) {
      // AbortError is the user tapping Cancel — an outcome, not a failure.
      if (e instanceof DOMException && e.name === 'AbortError') return 'cancelled'
      // NotAllowedError means the user gesture expired before we got here —
      // the caller spent too long building the file (the production zip does
      // a dynamic import, then packs every template). The bytes are fine; all
      // that is missing is a fresh tap, so hand them back for a second
      // gesture rather than dropping the export on the floor.
      if (e instanceof DOMException && e.name === 'NotAllowedError') {
        stash = { filename, blob }
        return 'needs-gesture'
      }
      // Anything else: fall through and try the download path, which at worst
      // does nothing visible. Better than throwing away the export.
    }
    // Share was the right call but the file was rejected (usually too big).
    // The download path cannot rescue it in WKWebView, so say so plainly
    // instead of reporting a success the user will never see in Files.
    stash = { filename, blob }
    return 'needs-gesture'
  }

  return downloadFile(filename, blob)
}

// A file that was built successfully but arrived outside a user gesture.
// Single slot: only ever one export in flight, and a stale one is worthless.
let stash: { filename: string; blob: Blob } | null = null

/** Filename of the export waiting on a tap, if any. */
export const pendingSaveName = (): string | null => stash?.filename ?? null

/**
 * Retry the stashed export. MUST be called straight from a click handler —
 * that fresh gesture is the entire point.
 */
export async function flushPendingSave(): Promise<SaveOutcome> {
  const held = stash
  if (!held) return 'cancelled'
  stash = null
  if (inCapacitor()) return (await shareNatively(held.filename, held.blob)) ? 'shared' : 'cancelled'
  try {
    const file = new File([held.blob], held.filename, { type: held.blob.type })
    const n = navigator as unknown as { canShare: (d: unknown) => boolean; share: (d: unknown) => Promise<void> }
    if (n.canShare({ files: [file] })) {
      await n.share({ files: [file], title: held.filename })
      return 'shared'
    }
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') return 'cancelled'
  }
  return downloadFile(held.filename, held.blob)
}

export const clearPendingSave = (): void => {
  stash = null
}

/** The classic anchor path. Exported for callers that must stay synchronous. */
export function downloadFile(filename: string, content: BlobPart | Blob, mime = 'text/plain'): SaveOutcome {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener'
  a.click()
  // Revoking immediately races the fetch for big blobs in Safari and Firefox;
  // the download arrives truncated or not at all. One frame is not enough
  // either — give it a beat, then let it go.
  setTimeout(() => URL.revokeObjectURL(url), BINARY_HINT.test(filename) ? 60_000 : 1_000)
  return 'downloaded'
}
