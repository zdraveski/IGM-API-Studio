#!/usr/bin/env node
/**
 * Zero-dependency deploy-time builder for API Studio's GitHub Pages live engine.
 * Transpiles API Studio's real browser-safe src/shared/ TypeScript modules to native
 * ES modules in docs/assets/shared/ using Node's built-in module.stripTypeScriptTypes.
 *
 * Pass `--check` to verify docs/assets/shared/ is strictly in sync with src/shared/.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripTypeScriptTypes } from 'node:module'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const SRC_DIR = path.join(ROOT, 'src', 'shared')
const OUT_DIR = path.join(ROOT, 'docs', 'assets', 'shared')
const CHECK_ONLY = process.argv.includes('--check')

const MODULES = [
  'redaction',
  'http-parser',
  'codegen',
  'dataset-runner',
  'diff',
  'json-highlight',
  'proto-parser'
]

function renderModule(mod) {
  const srcPath = path.join(SRC_DIR, `${mod}.ts`)
  const tsSource = fs.readFileSync(srcPath, 'utf8')
  let jsSource = stripTypeScriptTypes(tsSource, { mode: 'strip' })

  // Rewrite extensionless local relative imports to .js for native browser ESM.
  jsSource = jsSource.replace(
    /(from\s+['"])(\.\/[a-z0-9_-]+)(['"])/gi,
    (_m, pre, spec, post) => `${pre}${spec}.js${post}`
  )

  const header = `// Generated from src/shared/${mod}.ts by scripts/build-pages-bundle.mjs (zero-dep browser ESM)\n`
  return header + jsSource
}

const expectedFiles = new Map()
for (const mod of MODULES) {
  expectedFiles.set(`${mod}.js`, renderModule(mod))
}
expectedFiles.set(
  'index.js',
  [
    '// Generated barrel for API Studio GitHub Pages interactive engine',
    ...MODULES.map((m) => `export * from './${m}.js'`),
    ''
  ].join('\n')
)

if (CHECK_ONLY) {
  const stale = []
  for (const [name, expected] of expectedFiles) {
    const target = path.join(OUT_DIR, name)
    if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== expected) {
      stale.push(name)
    }
  }
  if (stale.length > 0) {
    console.error(`docs/assets/shared/ out of sync: ${stale.join(', ')}. Run: node scripts/build-pages-bundle.mjs`)
    process.exit(1)
  }
  console.log(`Verified ${MODULES.length} shared browser ESM modules in docs/assets/shared/ are in sync.`)
} else {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  for (const [name, content] of expectedFiles) {
    fs.writeFileSync(path.join(OUT_DIR, name), content, 'utf8')
  }
  console.log(`Built ${MODULES.length} real API Studio shared modules into docs/assets/shared/`)
}
