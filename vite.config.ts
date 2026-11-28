import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  // Relative asset URLs: the Mac App Store build loads dist/index.html over
  // file://, where an absolute "/assets/…" resolves to the filesystem root
  // instead of the app bundle and the window comes up empty.
  base: './',
  plugins: [react()],
  build: { rolldownOptions: { output: { codeSplitting: { groups: [{ name(id: string) {
    if (id.includes('fflate')) return 'zip-engine'
    if (id.includes('opentype.js')) return 'font-engine'
    if (id.includes('polygon-clipping')) return 'polygon-engine'
    // Auto's subject finder and the HEIC decoder are megabytes each and only
    // needed when a photo is actually processed. Returning null (no named
    // group) leaves them in the lazy chunks of the dynamic imports that pull
    // them in, instead of the vendor chunk every page load pays for. Naming a
    // group for them instead drags Vite's import helper into it, and with it
    // the whole chunk into the entry's preload list.
    if (id.includes('onnxruntime') || id.includes('heic-to')) return null
    if (id.includes('node_modules')) return 'vendor'
    return null
  } }] } } } },
  server: {
    proxy: {
      // T-Shirt Brothers art library — the API allows CORS but the Spaces
      // CDN does not, so both ride the dev proxy and the app fetches
      // same-origin.
      '/tsb-api': {
        target: 'https://tshirtbrothers.com',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/tsb-api/, '/api'),
      },
      '/tsb-cdn': {
        target: 'https://tshirtbrothers.atl1.cdn.digitaloceanspaces.com',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/tsb-cdn/, ''),
      },
    },
  },
})
