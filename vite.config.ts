import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// One static build for the whole site: the landing page at the root, then every
// lab and flow page at its own folder path. `base: './'` keeps asset URLs
// relative, so the same dist/ works at a GitHub Pages project path
// (/system-design-azure/) and at the root of any other static host.
export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        home: 'index.html',
        rateLimiter: 'rate-limiter/index.html',
        matchingEngine: 'matching-engine/index.html',
        rideHailing: 'ride-hailing/index.html',
        counterLab: 'distributed-counter-lab/index.html',
        notificationSystem: 'notification-system/index.html',
        licenseSwitching: 'license-switching/index.html',
        foodDelivery: 'food-delivery/index.html',
        liveStreaming: 'live-streaming/index.html',
        rateLimiterFlow: 'rate-limiter/azure-rate-limiter-flow.html',
        inventoryFlow: 'flash-sale-inventory/azure-inventory-flow.html',
        leaderboardFlow: 'realtime-gaming-leaderboard/azure-request-flow.html',
        rideFlow: 'ride-hailing/azure-ride-flow.html',
        notificationFlow: 'notification-system/azure-notification-flow.html',
        foodFlow: 'food-delivery/azure-food-flow.html',
      },
    },
  },
  server: { port: 5173 },
});
