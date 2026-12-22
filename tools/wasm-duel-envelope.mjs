#!/usr/bin/env node
// The duel envelope the browser builds must be one the relay's native verifier accepts. This drives
// the module exactly as duel.js does — fill my own tape, feed the other peer's tape, advance — then
// takes `ic_duel_envelope` and posts it to a running relay's /verify.
//
//   node tools/wasm-duel-envelope.mjs [ticks] [relay]
//
// Needs dist/ichor.wasm (tools/build.sh) and a relay: ./ichor-relay --port 8091 --dir dist.

import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const wasmPath = join(root, 'dist', 'ichor.wasm')
const ticks = Number(process.argv[2] ?? 900)
const relay = (process.argv[3] ?? 'http://127.0.0.1:8091').replace(/\/$/, '')

if (!existsSync(wasmPath)) {
  console.error(`missing ${wasmPath}: run tools/build.sh first`)
  process.exit(2)
}

// Mirrors ichor.input.scripted, the tape the relay's own mint uses.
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
    const dir = (Math.floor(i / 17) % 8) + 1
    const aim = below(256)
    let bits = (dir & 0xf) | ((aim & 0xffff) << 4)
    if (below(100) < 60) bits |= 1 << 20
    out[i] = bits >>> 0
  }
  return out
}

const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {})
const e = instance.exports
e.__wasm_call_ctors?.()
const alloc = (n) => e.blood_alloc(n, 16) >>> 0

const seed = 4242n
const lo = Number(seed % 4294967296n)
const hi = Number(seed / 4294967296n)
const handle = e.ic_duel_open(lo, hi, 0)
if (!handle) throw new Error('ic_duel_open failed')

const mine = scripted(Number(seed), ticks)
const theirs = scripted(Number(seed) + 1000, ticks)
const wordPtr = alloc(4 * 16384)
for (let t = 0; t < ticks; t++) e.ic_duel_fill(handle, t, mine[t])
new Uint32Array(e.memory.buffer, wordPtr, ticks).set(theirs)
e.ic_duel_feed(handle, 0, wordPtr, ticks)
const advanced = e.ic_duel_advance(handle, ticks) >>> 0

const len = e.ic_duel_envelope_len(handle) >>> 0
const outPtr = alloc(len)
const n = e.ic_duel_envelope(handle, outPtr, len) >>> 0
const envelope = new Uint8Array(e.memory.buffer.slice(outPtr, outPtr + n))
e.ic_duel_close(handle)

if (!n) throw new Error('ic_duel_envelope produced nothing')
console.log(`wasm: ${advanced} ticks advanced, envelope ${n} bytes`)

const response = await fetch(`${relay}/verify`, { method: 'POST', body: envelope })
const verdict = await response.json()
const ok = verdict.verdict === 'verified'
console.log(`${ok ? 'verified' : verdict.verdict}  ticks ${verdict.ticks}  score ${verdict.score}  ` +
  `final ${String(verdict.final_checkpoint).slice(0, 16)}…`)
if (!ok) {
  console.error(`  ${verdict.reason}`)
  process.exit(1)
}
if (Number(verdict.ticks) !== advanced) {
  console.error(`  tick count disagrees: envelope says ${verdict.ticks}, module advanced ${advanced}`)
  process.exit(1)
}
