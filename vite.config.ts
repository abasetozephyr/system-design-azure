import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The repository root holds Vite's build files and three entries: the
// rate-limiter lab (index.html, from rate-limiter/simulator/src), the
// matching-engine lab (matching-engine/index.html, from matching-engine/lab/src)
// and the ride-hailing lab (ride-hailing/index.html, from ride-hailing/lab/src).
// All are built into dist/ so a hosted preview serves each at its own path, and
// the relative base makes the build work from any path.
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
        rideHailing: 'ride-hailing/index.html',
      },
    },
  },
  server: { port: 5173 },
});

