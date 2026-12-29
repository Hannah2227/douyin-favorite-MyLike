import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    define: { __MYLIKE_PAGE_COUNTS__: JSON.stringify(process.env.MYLIKE_PAGE_COUNTS === '1') },
    build: {
      // Ship JS dependencies in the bundles, and keep the SQLite worker independent of Electron startup.
      externalizeDeps: false,
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          'export-worker': resolve('src/main/storage/export-worker.ts'),
          'database-worker': resolve('src/main/storage/worker.ts')
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
          codeSplitting: { groups: [{ name: 'vendor', test: /[\\/]node_modules[\\/]/ }] }
        }
      }
    }
  },
  preload: {
    build: {
      minify: 'oxc',
      externalizeDeps: false,
      rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } }
    }
  },
  renderer: { plugins: [react()], build: { minify: 'oxc', cssMinify: true } }
})
