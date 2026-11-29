import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * Tailwind v4 as a Vite plugin — no postcss.config, no tailwind.config, no
 * content globs to keep in sync. One less file that can be silently wrong on
 * the box, which is where every hour of this project has been lost so far.
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: 'dist',
    // Caddy serves these with a long cache; hashed filenames make that safe.
    assetsDir: 'assets',
    sourcemap: false,
  },
  server: {
    port: 5173,
    // `npm run dev` locally talks to the deployed API, so there is no second
    // copy of the backend to keep in sync while building screens.
    proxy: {
      '/api': {
        target: process.env.VITE_API ?? 'https://app.minimaxproperties.com',
        changeOrigin: true,
        secure: true,
      },
    },
  },
});
