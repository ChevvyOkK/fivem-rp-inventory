import vue from '@vitejs/plugin-vue';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root,
  plugins: [vue()],
  // The game loads the page from the resource folder (nui://), so assets are referenced relatively.
  base: './',
  build: { outDir: 'dist', emptyOutDir: true },
});
