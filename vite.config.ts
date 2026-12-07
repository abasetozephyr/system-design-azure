import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The app source lives in rate-limiter/simulator/ so the repository stays a
// library of design kits. Vite's root points there; the build output lands at
// the repository root as dist/, which is what a hosted preview serves. The
// relative base makes the build work from any path, published or local.
export default defineConfig({
  root: 'rate-limiter/simulator',
  base: './',
  plugins: [react()],
  build: {
    outDir: '../../dist',
    emptyOutDir: true,
  },
  server: { port: 5173 },
});
