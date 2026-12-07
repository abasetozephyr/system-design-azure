import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The repository root holds Vite's entry (index.html) and its build files, so a
// hosted preview can build and serve the lab; the lab's own sources live in
// rate-limiter/simulator/src. The relative base makes the build work from any
// path, and dist/ at the root is what a preview serves.
export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: { port: 5173 },
});
