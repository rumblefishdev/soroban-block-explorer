import react from '@vitejs/plugin-react';
import { dirname } from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: dirname(fileURLToPath(import.meta.url)),
  plugins: [react()],
  resolve: {
    conditions: ['soroban-block-explorer-source'],
  },
  define: {
    'import.meta.env.VITE_API_BASE_URL': JSON.stringify('http://test.invalid'),
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test-setup.ts'],
    // Longer than one wait for an element (test-setup.ts), so a missing element
    // is reported by name and not as a timeout.
    testTimeout: 15_000,
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    css: true,
  },
});
