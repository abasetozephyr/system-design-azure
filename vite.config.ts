import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The repository root holds Vite's build files and two entries: the rate-limiter
// lab (index.html, from rate-limiter/simulator/src) and the matching-engine lab
// (matching-engine/index.html, from matching-engine/lab/src). Both are built into
// dist/ so a hosted preview serves each at its own path, and the relative base
// makes the build work from any path.
export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: 'index.html',
        matchingEngine: 'matching-engine/index.html',
      },
    },
  },
  server: { port: 5173 },
});

