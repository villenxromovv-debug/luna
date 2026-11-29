import { defineConfig } from 'vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { studioBase } from './scripts/site-base.mjs';

const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
};

export default defineConfig({
  base: studioBase(),
  server: { headers: isolation, port: 5173, fs: { allow: ['..'] } },
  preview: { headers: isolation, port: 4173 },
  build: {
    target: 'esnext',
    chunkSizeWarningLimit: 5000,
  },
  worker: { format: 'es' },
  optimizeDeps: {
    exclude: ['@huggingface/transformers', '@ffmpeg/ffmpeg', '@ffmpeg/util'],
  },
  plugins: [
    viteStaticCopy({
      targets: [
        { src: 'node_modules/@ffmpeg/ffmpeg/dist/esm/*', dest: 'vendor/ffmpeg' },
        { src: 'node_modules/@ffmpeg/util/dist/esm/*', dest: 'vendor/util' },
        { src: 'node_modules/@ffmpeg/core/dist/esm/*', dest: 'vendor/core' },
        { src: 'node_modules/@ffmpeg/core-mt/dist/esm/*', dest: 'vendor/core-mt' },
      ],
    }),
  ],
});
