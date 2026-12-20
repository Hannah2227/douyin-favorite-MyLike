import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    build: {
      // 快手数据面沿用独立模块的 CommonJS 实现（src/main/kuaishou），
      // 让 Rollup 把它们一并转换成可打包的模块
      commonjsOptions: { include: [/node_modules/, /src[\\/]main[\\/]kuaishou[\\/]/] },
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          'database-worker': resolve('src/main/storage/worker.ts')
        },
        output: { format: 'cjs', entryFileNames: '[name].cjs' }
      }
    }
  },
  preload: {
    build: { rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } } }
  },
  renderer: { plugins: [react()] }
})
