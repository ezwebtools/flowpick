import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import test from 'node:test'
import ts from 'typescript'
import { unzipSync } from 'fflate'

const source = fs.readFileSync(new URL('../utils/image-zip.ts', import.meta.url), 'utf8')
const context = { exports: {}, require: createRequire(import.meta.url) }
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, context)
const { imageZipFilename, buildImageZip } = context.exports

test('image ZIP preserves distinct files with colliding Windows filenames', () => {
  const used = new Set()
  const files = new Map([
    [imageZipFilename('照片.png', used), new Uint8Array([1, 2, 3])],
    [imageZipFilename('照片.png', used), new Uint8Array([4, 5, 6])],
    [imageZipFilename('PHOTO.PNG', used), new Uint8Array([7])],
    [imageZipFilename('photo.png', used), new Uint8Array([8])],
  ])
  const entries = unzipSync(buildImageZip(files))
  assert.deepEqual(Object.keys(entries), ['照片.png', '照片 (2).png', 'PHOTO.PNG', 'photo (2).png'])
  for (const [name, bytes] of files) assert.deepEqual(entries[name], bytes)
})

test('image ZIP makes safe leaf names and adds an extension to untyped images', () => {
  const used = new Set()
  assert.equal(imageZipFilename('../CON', used, 'image/png'), '_CON.png')
  assert.equal(imageZipFilename('photo', used, 'image/jpeg; charset=utf-8'), 'photo.jpg')
  assert.equal(imageZipFilename('a/b:c.png', used), 'a_b_c.png')
  assert.equal(imageZipFilename('   ', used, 'image/webp'), 'image.webp')
})
