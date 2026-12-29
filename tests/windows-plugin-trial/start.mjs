import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const outfile = join(process.cwd(), 'out', 'windows-plugin-trial.mjs')
await build({
  entryPoints: ['tests/windows-plugin-trial/run.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  mainFields: ['module', 'main'],
  external: ['ws', '@stablyai/playwright-test'],
  alias: { '#shared': './src/shared', electron: './tests/windows-plugin-trial/electron-stub.cjs' },
  banner: {
    js: "import{createRequire as __cr}from'module';import{fileURLToPath as __f}from'url';import{dirname as __d}from'path';const require=__cr(import.meta.url),__filename=__f(import.meta.url),__dirname=__d(__filename);"
  }
})
await import(pathToFileURL(outfile))
