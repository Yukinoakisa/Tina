import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const devPort = Number.parseInt(process.env['TINA_DESKTOP_DEV_PORT'] ?? '5173', 10);

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: Number.isFinite(devPort) && devPort > 0 ? devPort : 5173,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
