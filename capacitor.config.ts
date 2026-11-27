import type { CapacitorConfig } from '@capacitor/cli'

// The iPad companion. Design on the tablet with a Pencil, export, cut from the
// desktop app — iPadOS has no WebUSB, so the Graphtec is unreachable here by
// platform, not by omission (see src/platform.ts).
//
// webDir, NOT a server.url pointing at rhinestones.tshirtbrothers.com: a
// wrapper that only loads a website is the textbook App Review 2.4/4.2
// rejection, and it would also make the app useless on a plane. The SPA is
// bundled and runs entirely offline — the editor, the fill engine and the
// exporters are all local already, the sole network feature being the publish
// hook to the TSB art library.
//
// appId matches the Mac App Store build on purpose. Sharing a bundle ID puts
// both platforms on ONE App Store Connect record (6824928725) and makes this
// a Universal Purchase, so everyone who already bought StoneCut for the Mac
// gets the iPad app at no extra cost. Change it before the first submission if
// the iPad version should be sold separately — afterwards it cannot be undone.
const config: CapacitorConfig = {
  appId: 'com.tshirtbrothers.stonecut',
  appName: 'StoneCut',
  webDir: 'dist',
  ios: {
    // The canvas is a dark workspace; a white flash on every launch and
    // rotation reads as a reload.
    backgroundColor: '#12151c',
    // Keyboard shortcuts and precise pointing exist on iPad with a Magic
    // Keyboard, and the app is laid out for a window, not a phone card.
    contentInset: 'never',
    // The editor handles its own scrolling inside .canvas-wrap; leaving the
    // WebView's bounce on lets the whole UI rubber-band off the top.
    scrollEnabled: false,
    limitsNavigationsToAppBoundDomains: true,
  },
}

export default config
