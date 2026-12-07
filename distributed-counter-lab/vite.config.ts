import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Cloud previews arrive with a per-session hostname. Pass it in when starting
// the dev server (comma-separated) instead of committing a VM hostname.
const extraAllowedHosts = (process.env.DEV_ALLOWED_HOSTS ?? '')
  .split(',')
  .map((host) => host.trim())
  .filter(Boolean);

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
    ...(extraAllowedHosts.length > 0
      ? { allowedHosts: extraAllowedHosts }
      : {}),
  },
});
