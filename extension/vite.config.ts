import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'
import type { Plugin } from 'vite'

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url))

function webstoreManifest() {
  return {
    name: 'tabnest-webstore-manifest',
    generateBundle() {
      const manifest = JSON.parse(readFileSync(source('./public/manifest.json'), 'utf8'))
      manifest.optional_host_permissions = ['https://*/*']
      this.emitFile({ type: 'asset', fileName: 'manifest.json', source: JSON.stringify(manifest, null, 2) + '\n' })
    },
  } satisfies Plugin
}

export default defineConfig(({ mode }) => {
  const webstore = mode === 'webstore'
  return {
    base: './',
    plugins: [vue(), ...(webstore ? [webstoreManifest()] : [])],
    build: {
      target: 'chrome121',
      outDir: webstore ? 'dist-webstore' : 'dist',
      license: webstore && { fileName: 'THIRD_PARTY_NOTICES.md' },
      modulePreload: { polyfill: false },
      rolldownOptions: {
        input: {
          sidepanel: source('./sidepanel.html'),
          background: source(webstore ? './src/background/webstore.ts' : './src/background/index.ts'),
          ...(webstore ? {} : { m0: source('./m0.html') }),
        },
        output: { entryFileNames: '[name].js' },
      },
    },
  }
})
