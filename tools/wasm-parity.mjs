#!/usr/bin/env node
// Cross-target parity: the same seed and tape must hash identically in the Wasm module and in
// the native CLI. Prints one line per case and exits non-zero on any mismatch.
//
//   node tools/wasm-parity.mjs [ticks]
//
// Requires dist/ichor.wasm (tools/build.sh) and a native `ichor` binary (blood build ichor.main).

import { execFileSync } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const wasmPath = join(root, 'dist', 'ichor.wasm')
const nativePath = process.argv[3] ?? join(root, 'ichor')
const ticks = Number(process.argv[2] ?? 1200)
const seeds = [7, 31, 99, 4242]

if (!existsSync(wasmPath)) {
  console.error(`missing ${wasmPath}: run tools/build.sh first`)
  process.exit(2)
}
if (!existsSync(nativePath)) {
  console.error(`missing native binary ${nativePath}: blood build ichor.main -o ${nativePath}`)
  process.exit(2)
}

// Mirrors ichor.input.scripted: SplitMix64 draws for aim/fire/dash/shield/swap, 45-tick dir steps.
function scripted(seed, length) {
  const M = (1n << 64n) - 1n
  let state = (BigInt(seed) ^ 0x9e3779b97f4a7c15n) & M
  const next = () => {
    state = (state + 0x9e3779b97f4a7c15n) & M
    let z = state
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & M
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & M
    return (z ^ (z >> 31n)) & M
  }
  const below = (n) => Number((next() >> 32n) % BigInt(n))
  const out = new Uint32Array(length)
  for (let i = 0; i < length; i++) {
    const dir = (Math.floor(i / 45) % 8) + 1
    const aim = below(256)
    let bits = (dir & 0xf) | ((aim & 0xffff) << 4)
    if (below(100) < 70) bits |= 1 << 20
    if (below(100) < 3) bits |= 1 << 21
    if (below(100) < 2) bits |= 1 << 22
    if (below(100) < 1) bits |= 1 << 23
    out[i] = bits >>> 0
  }
  return out
}

const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {})
const e = instance.exports
e.__wasm_call_ctors?.()
const alloc = (n) => e.blood_alloc(n, 16) >>> 0
const hashPtr = alloc(128)

let failures = 0
for (const seed of seeds) {
  const handle = e.ic_open(seed % 4294967296, Math.floor(seed / 4294967296))
  for (const bits of scripted(seed, ticks)) e.ic_tick(handle, bits)
  const n = e.ic_hash(handle, hashPtr, 128) >>> 0
  const wasmHash = new TextDecoder().decode(new Uint8Array(e.memory.buffer, hashPtr, n))
  e.ic_close(handle)

  const out = execFileSync(nativePath, ['run', '--seed', String(seed), '--ticks', String(ticks)], {
    encoding: 'utf8',
  })
  const nativeHash = /final ([0-9a-f]{64})/.exec(out)?.[1] ?? 'missing'
  const ok = wasmHash === nativeHash
  if (!ok) failures += 1
  console.log(`${ok ? 'agree' : 'DIFFER'}  seed ${seed}  ${ticks} ticks  ${wasmHash.slice(0, 16)}…`)
}
process.exit(failures === 0 ? 0 : 1)
