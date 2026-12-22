import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// base './' so assets resolve inside the Forge Custom UI iframe and on any static host.
export default defineConfig({
  base: './',
  plugins: [react()],
  resolve: { alias: { '@agent': path.resolve(__dirname, '../../src/agent'), '@core': path.resolve(__dirname, '../../src/core'), '@app': path.resolve(__dirname, '../../src/app'), '@samples': path.resolve(__dirname, '../../samples'), '@publish': path.resolve(__dirname, '../../src/publish'), '@diagram': path.resolve(__dirname, '../../src/diagram') } },
  build: { outDir: 'dist', chunkSizeWarningLimit: 4000, sourcemap: false },
  server: { port: 5178, fs: { allow: [path.resolve(__dirname, '../..')] } },
});
