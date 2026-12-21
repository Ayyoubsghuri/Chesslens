import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig({
  plugins: [
    react(),
    // The website as an installable app that works offline (iPhone: Share > Add to Home Screen).
    // The service worker saves the whole app on the first visit; the big optional files (puzzle database,
    // board-scan reader; not the Maia model) are saved the first time they are used, or all at once from Settings.
    // Not in the Android app (CAP_BUILD), which already has everything inside the APK.
    VitePWA({
      disable: !!process.env.CAP_BUILD,
      registerType: 'autoUpdate',
      injectRegister: 'script-defer',
      manifest: {
        name: 'ChessLens',
        short_name: 'ChessLens',
        description: 'Analyze your chess games, play variants, puzzles and an AI coach.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        background_color: '#0a0a0a',
        theme_color: '#0a0a0a',
        icons: [
          { src: '/pwa/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/pwa/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/pwa/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,mjs,css,html,wasm,png,jpg,svg,ico,woff,woff2,webmanifest,mp3,ogg,wav,json,txt}'],
        globIgnores: ['scan/**', 'scan-test/**', 'models/**', 'puzzles.csv'],
        maximumFileSizeToCacheInBytes: 12 * 1024 * 1024,
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/scan\//, /^\/models\//, /^\/puzzles\.csv/],
        cleanupOutdatedCaches: true,
        // (These functions are copied into the service worker as text: they can't use anything from this file.)
        runtimeCaching: [
          {
            // The puzzle database: served from the copy "Save everything for offline" made, else straight from the
            // network. Never copied while it streams (that stalled big downloads on iPhone). The save itself asks
            // for "?save=1", which no route matches, so it doesn't go through the service worker at all.
            urlPattern: ({ url, sameOrigin }) => sameOrigin && url.pathname === '/puzzles.csv' && !url.search,
            handler: async ({ request }) => (await (await caches.open('chesslens-big-files')).match(request.url)) || fetch(request),
          },
          {
            urlPattern: ({ url }) => url.origin === 'https://fonts.googleapis.com' || url.origin === 'https://fonts.gstatic.com',
            handler: 'CacheFirst',
            options: { cacheName: 'chesslens-cdn', cacheableResponse: { statuses: [0, 200] }, expiration: { maxEntries: 60 } },
          },
        ],
      },
    }),
  ],

  base: '/',
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },

  optimizeDeps: {
    exclude: ['lucide-react'],
    include: ['react-dnd', 'react-dnd-html5-backend', 'dnd-core'],
  },
});
