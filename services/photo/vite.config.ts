import { cp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
  base: '/photo/',
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [svelte(), {
    name: 'photo-canon-runtime',
    async writeBundle() {
      const runtime = 'cam-test-web-assets/v0.4.1';
      await cp(new URL('../../public/' + runtime, import.meta.url),
        new URL('./dist/client/' + runtime, import.meta.url), { recursive: true });
    },
  }],
  build: { outDir: 'dist/client', emptyOutDir: true }
});
