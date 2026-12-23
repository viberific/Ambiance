import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';

import { legacyCss } from './tools/legacy-css.mjs';

export default defineConfig(() => {
  return {
    // H9: legacyCss() makes Tailwind v4's output readable by the Chromium 87
    // WebViews in older TVs. See tools/legacy-css.mjs.
    plugins: [react(), tailwindcss(), legacyCss({ chrome: 87 })],

    /*
     * AND-06: assets must resolve relatively. AmbientDreamService loads the
     * bundle from file:///android_asset/public/index.html, where Vite's default
     * absolute "/assets/..." paths resolve to the filesystem root and 404. The
     * screensaver rendered a blank black screen as a result.
     */
    base: './',

    /*
     * BUILD-04: the previous config did
     *   define: { 'process.env.GEMINI_API_KEY': JSON.stringify(env.GEMINI_API_KEY) }
     * which inlines a live API key as a string literal into the client bundle
     * that ships inside the APK. Anyone can extract it with `strings`. The key
     * was never read by any source file, so this was pure liability. Removed
     * along with the loadEnv import.
     *
     * If a server-side key is ever needed, it must be proxied, never inlined.
     */

    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },

    build: {
      /*
       * BUILD-06: no target was specified, so Vite used its default modern
       * baseline. Google TV devices ship notably older Chromium builds than
       * phones and can hard-fail on newer syntax. chrome87 covers the Android
       * 10/11-era TV WebViews still in the field.
       */
      target: ['chrome87', 'es2020'],
      /*
       * E10: source maps were 2 MB against 0.44 MB of JavaScript, copied into
       * every APK and update, and handed the full source to anyone who
       * unzipped it. They are only useful while developing.
       */
      sourcemap: false,
      chunkSizeWarningLimit: 900,
      /*
       * E31: manualChunks used to split react, motion and the icons out. The
       * app is loaded from the APK's own files, so extra requests buy nothing,
       * and the react chunk was 3.9 KB while react-dom stayed in the main one.
       * Vite's default splitting is used instead; the screensaver and the app
       * are still separate chunks because main.tsx imports each lazily (E28).
       */
    },

    server: {
      host: true,
      port: 3000,
      // HMR is disabled in AI Studio via the DISABLE_HMR env var.
      hmr: process.env.DISABLE_HMR !== 'true',
    },

    test: {
      environment: 'jsdom',
      include: ['tests/**/*.test.ts'],
    },
  };
});
