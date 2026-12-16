import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

test('bundle manifest is an installable DSH 0.3.0-rc.1 bundle with runtime exports', () => {
  assert.equal(manifest.name, 'dsh-retry')
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.repository.url, 'git+https://github.com/killcerr/dsh-retry.git')
  assert.equal(manifest.engines.dsh, '^0.3.0-rc.1')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.exports['.'], './index.js')
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  for (const required of [
    'index.js', 'lib', 'cordis.patch.yml', 'locale/*.json', 'icon.svg',
    'README.md', 'README.en.md', 'LICENSE',
  ]) {
    assert.ok(manifest.files.includes(required), `files includes ${required}`)
  }
  for (const relative of ['index.js', 'cordis.patch.yml', 'icon.svg', 'README.md', 'README.en.md', 'LICENSE']) {
    assert.equal(fs.existsSync(path.join(root, relative)), true, relative)
  }
  for (const relative of ['lib', 'locale', 'test']) {
    assert.equal(fs.statSync(path.join(root, relative)).isDirectory(), true, relative)
  }
})

test('English and Chinese display metadata are localized and have no detail image declaration', () => {
  for (const localeName of ['en', 'zh']) {
    const locale = JSON.parse(fs.readFileSync(path.join(root, 'locale', `${localeName}.json`), 'utf8'))
    assert.equal(typeof locale.meta.title, 'string')
    assert.ok(locale.meta.title.length > 0)
    assert.equal(typeof locale.meta.description, 'string')
    assert.ok(locale.meta.description.length > 20)
    assert.equal('detail' in locale.meta, false)
    assert.match(locale.meta.description, /retry=false/)
    assert.match(locale.meta.description, /"\*"/)
  }
  const en = JSON.parse(fs.readFileSync(path.join(root, 'locale', 'en.json'), 'utf8'))
  const zh = JSON.parse(fs.readFileSync(path.join(root, 'locale', 'zh.json'), 'utf8'))
  assert.equal(en.meta.title, 'Retry by error code')
  assert.equal(zh.meta.title, '按错误码自动重试')
  assert.notEqual(en.meta.description, zh.meta.description)
})

test('icon is self-contained 36x36 SVG geometry under the size limit', () => {
  const iconPath = path.join(root, 'icon.svg')
  const bytes = fs.statSync(iconPath).size
  assert.ok(bytes > 0 && bytes <= 256 * 1024)
  const svg = fs.readFileSync(iconPath, 'utf8')
  assert.match(svg, /^<svg\b/)
  assert.match(svg, /width="36"/)
  assert.match(svg, /height="36"/)
  assert.match(svg, /viewBox="0 0 36 36"/)
  assert.doesNotMatch(svg, /<(?:script|style|text|image|foreignObject)\b/i)
  assert.doesNotMatch(svg, /\son[a-z]+\s*=/i)
  assert.doesNotMatch(svg, /(?:href|url\()\s*=?\s*["']?https?:/i)
  assert.match(svg, /<path\b/)
})

test('bundle patch inserts dsh-retry with the current rules API and no stale key', () => {
  const patch = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /- insert:/)
  assert.match(patch, /id: dsh-retry/)
  assert.match(patch, /name: dsh-retry/)
  assert.match(patch, /rules:/)
  assert.match(patch, /- match: "\*"/)
  assert.match(patch, /retries: 3/)
  assert.match(patch, /fallback: downstream/)
  assert.doesNotMatch(patch, /retriesByCode/)
})
