// Ichor browser host: loads the Wasm module and drives the deterministic simulation.
//
// The host never simulates anything. It packs one input word per tick (direction, aim
// bucket, buttons), calls `ic_tick`, and blits the RGBA frame the engine renders into a
// canvas. Everything that decides gameplay happens inside the module, which is why a
// recorded tape replays bit-identically here and on native.

export const DIR = { N: 1, NE: 2, E: 3, SE: 4, S: 5, SW: 6, W: 7, NW: 8 }
const FLAG_FIRE = 1 << 20
const FLAG_DASH = 1 << 21
const FLAG_SHIELD = 1 << 22
const FLAG_SWAP = 1 << 23
export const FB_W = 480
export const FB_H = 270
export const TICK_HZ = 60

// Bumped whenever the module changes shape: keeps a stale browser cache out of the way.
export const BUILD = 'ichor-4'

// Lockstep timing: each peer decides its input this many ticks ahead of execution, and the
// relay is polled this often. A 6-tick delay at 60 Hz is 100 ms of slack, four polls' worth.
export const INPUT_DELAY = 6
export const NET_INTERVAL_MS = 50

export async function loadIchor(url = 'ichor.wasm') {
  const response = await fetch(`${url}?v=${BUILD}`, { cache: 'no-store' })
  if (!response.ok) throw new Error(`failed to fetch ${url}: ${response.status}`)
  const bytes = await response.arrayBuffer()
  const { instance } = await WebAssembly.instantiate(bytes, {})
  const e = instance.exports
  if (typeof e.__wasm_call_ctors === 'function') e.__wasm_call_ctors()
  return new Ichor(e)
}

class Ichor {
  constructor(e) {
    this.e = e
    this.memory = e.memory
    this.fbPtr = 0
    this.fbLen = FB_W * FB_H * 4
    this.hudPtr = 0
    this.textPtr = 0
    this.textLen = 4096
  }

  _alloc(len, align = 16) {
    const p = this.e.blood_alloc(len, align) >>> 0
    if (!p) throw new Error(`wasm allocation of ${len} bytes failed`)
    return p
  }

  open(seed) {
    const lo = seed >>> 0
    const hi = Math.floor(seed / 4294967296) >>> 0
    this.handle = this.e.ic_open(lo, hi)
    if (!this.handle) throw new Error('ic_open failed')
    this.fbPtr = this._alloc(this.fbLen)
    this.hudPtr = this._alloc(128)
    this.textPtr = this._alloc(this.textLen)
    return this
  }

  reset(seed) {
    const lo = seed >>> 0
    const hi = Math.floor(seed / 4294967296) >>> 0
    this.e.ic_reset(this.handle, lo, hi)
  }

  tick(bits) {
    return this.e.ic_tick(this.handle, bits >>> 0) >>> 0
  }

  aimAt(frameX, frameY) {
    return this.e.ic_aim_at(this.handle, frameX | 0, frameY | 0) >>> 0
  }

  trapInfo() {
    const e = this.e
    if (typeof e.__blood_last_trap_ptr !== 'function') return null
    const ptr = e.__blood_last_trap_ptr() >>> 0
    const buf = this.memory.buffer
    if (!ptr || ptr + 16 > buf.byteLength) return null
    const view = new DataView(buf, ptr, 16)
    const kind = view.getUint32(0, true)
    const exprId = view.getUint32(4, true)
    const fnWord = view.getUint32(8, true)
    const fnLen = view.getUint32(12, true)
    let fn = ''
    if (fnLen > 0 && fnWord + fnLen <= buf.byteLength) {
      fn = new TextDecoder().decode(new Uint8Array(buf, fnWord, fnLen))
    }
    return { kind, exprId, fn }
  }

  render(alpha) {
    const bounded = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 0
    const q = Math.round(bounded * 65536)
    let n = 0
    try {
      n = this.e.ic_render(this.handle, q | 0, this.fbPtr, this.fbLen) >>> 0
    } catch (err) {
      const t = this.trapInfo()
      throw new Error(`${err.message}${t ? ` [blood trap kind=${t.kind} expr=${t.exprId} fn=${t.fn}]` : ''} q=${q} fb=${this.fbLen}`)
    }
    if (n < this.fbLen) throw new Error(`short frame: ${n} of ${this.fbLen}`)
    return new Uint8Array(this.memory.buffer, this.fbPtr, this.fbLen)
  }

  hud() {
    const n = this.e.ic_hud(this.handle, this.hudPtr, 32) >>> 0
    const words = new Uint32Array(this.memory.buffer, this.hudPtr, n)
    return {
      tick: words[0],
      hp: words[1],
      ammo: words[2],
      weapon: words[3],
      shield: words[4],
      dash: words[5],
      respawn: words[6],
      alive: words[7],
      scores: [words[8], words[9], words[10], words[11]],
      shots: words[12],
      hits: words[13],
      mode: words[14],
      playhead: words[15],
      playTicks: words[16],
      entities: words[17],
    }
  }

  replayBytes() {
    const len = this.e.ic_replay_len(this.handle) >>> 0
    if (!len) return null
    const ptr = this._alloc(len)
    try {
      const n = this.e.ic_replay(this.handle, ptr, len) >>> 0
      return new Uint8Array(this.memory.buffer.slice(ptr, ptr + n))
    } finally {
      this.e.blood_free(ptr, len)
    }
  }

  /// The duel as a verifiable envelope: both tapes plus the checkpoints this client recorded.
  duelEnvelope() {
    const len = this.e.ic_duel_envelope_len(this.duelHandle) >>> 0
    if (!len) return null
    const ptr = this._alloc(len)
    try {
      const n = this.e.ic_duel_envelope(this.duelHandle, ptr, len) >>> 0
      if (!n) return null
      return new Uint8Array(this.memory.buffer.slice(ptr, ptr + n))
    } finally {
      this.e.blood_free(ptr, len)
    }
  }

  /// Re-simulates this session's own replay and returns the verifier's verdict.
  verifyCurrent() {
    const bytes = this.replayBytes()
    if (!bytes) return { code: -2, text: 'nothing recorded yet', ticks: 0 }
    const result = this.verify(bytes)
    return { ...result, ticks: (bytes.length / 4) | 0 }
  }

  loadReplay(bytes) {
    const ptr = this._alloc(bytes.length)
    try {
      new Uint8Array(this.memory.buffer, ptr, bytes.length).set(bytes)
      return this.e.ic_load(this.handle, ptr, bytes.length) | 0
    } finally {
      this.e.blood_free(ptr, bytes.length)
    }
  }

  playTick() {
    const t = this.e.ic_play_tick(this.handle) | 0
    return t
  }

  seek(tick) {
    return this.e.ic_play_seek(this.handle, tick | 0) | 0
  }

  verify(bytes) {
    const ptr = this._alloc(bytes.length)
    try {
      new Uint8Array(this.memory.buffer, ptr, bytes.length).set(bytes)
      const code = this.e.ic_verify(ptr, bytes.length, this.textPtr, this.textLen) | 0
      const text = new TextDecoder().decode(
        new Uint8Array(this.memory.buffer, this.textPtr, this.textLen).filter((b) => b !== 0),
      )
      return { code, text }
    } finally {
      this.e.blood_free(ptr, bytes.length)
    }
  }

  get version() {
    return this.e.ic_engine_version() >>> 0
  }

  // ---- puzzles -------------------------------------------------------------------------

  /// Every level the module carries is already proved: the page never solves anything.
  puzzleCount() {
    return this.e.ic_puzzle_count() >>> 0
  }

  puzzlePar(index) {
    return this.e.ic_puzzle_par(index >>> 0) >>> 0
  }

  openPuzzle(index) {
    this.puzzleHandle = this.e.ic_puzzle_open(index >>> 0)
    if (!this.puzzleHandle) throw new Error(`ic_puzzle_open(${index}) failed`)
    if (!this.puzzleFbPtr) {
      this.puzzleFbPtr = this._alloc(this.fbLen)
      this.puzzleWordsPtr = this._alloc(256)
    }
    return this
  }

  closePuzzle() {
    if (!this.puzzleHandle) return
    this.e.ic_puzzle_close(this.puzzleHandle)
    this.puzzleHandle = 0n
  }

  /// One action: `kind * 4 + direction index`, the same encoding the proof uses.
  puzzleAct(action) {
    return this.e.ic_puzzle_act(this.puzzleHandle, action >>> 0) >>> 0
  }

  puzzleReset() {
    return this.e.ic_puzzle_reset(this.puzzleHandle) >>> 0
  }

  /// `{ par, moves, arrived, dash, actions, explored }`
  puzzleHud() {
    const n = this.e.ic_puzzle_hud(this.puzzleHandle, this.puzzleWordsPtr, 6) >>> 0
    const words = new Uint32Array(this.memory.buffer, this.puzzleWordsPtr, n)
    return {
      par: words[0],
      moves: words[1],
      arrived: words[2] === 1,
      dash: words[3],
      actions: words[4],
      explored: words[5],
    }
  }

  /// The next move of the proven solution, or 0xffffffff once the player is off it.
  puzzleGhost() {
    return this.e.ic_puzzle_ghost(this.puzzleHandle) >>> 0
  }

  puzzleHint(on) {
    return this.e.ic_puzzle_hint(this.puzzleHandle, on ? 1 : 0) >>> 0
  }

  puzzleSolution() {
    const n = this.e.ic_puzzle_solution(this.puzzleHandle, this.puzzleWordsPtr, 64) >>> 0
    return Array.from(new Uint32Array(this.memory.buffer, this.puzzleWordsPtr, n))
  }

  puzzleRender(alpha) {
    const q = Math.round(Math.max(0, Math.min(1, alpha)) * 65536)
    const n = this.e.ic_puzzle_render(this.puzzleHandle, q | 0, this.puzzleFbPtr, this.fbLen) >>> 0
    return new Uint8Array(this.memory.buffer, this.puzzleFbPtr, n)
  }

  // ---- duel ----------------------------------------------------------------------------

  /// Opens a two-peer lockstep match. `slot` is 0 or 1; each peer drives one duellist.
  openDuel(seed, slot) {
    const lo = Math.floor(seed % 4294967296) >>> 0
    const hi = Math.floor(seed / 4294967296) >>> 0
    // A u64 handle comes back as a BigInt and must stay one: wasm wants it as an i64.
    this.duelHandle = this.e.ic_duel_open(lo, hi, slot >>> 0)
    if (!this.duelHandle) throw new Error('ic_duel_open failed')
    this.duelFbPtr = this._alloc(this.fbLen)
    this.duelHudPtr = this._alloc(128)
    if (!this.textPtr) this.textPtr = this._alloc(this.textLen)
    this.wordPtr = this._alloc(16384)
    this.words = 4096
    return this.duelHandle
  }

  closeDuel() {
    if (this.duelHandle) {
      this.e.ic_duel_close(this.duelHandle)
      this.duelHandle = 0
    }
  }

  duelFill(tick, bits) {
    return this.e.ic_duel_fill(this.duelHandle, tick >>> 0, bits >>> 0) >>> 0
  }

  /// Hands the module the peer's tape from `from`; returns how much of it is known now.
  /// Adopts the relay's copy of my own tape (a reload or reconnect), so the world does not fork.
  duelAdopt(words) {
    const n = Math.min(words.length, this.words)
    new Uint32Array(this.memory.buffer, this.wordPtr, n).set(words.subarray(0, n))
    return this.e.ic_duel_adopt(this.duelHandle, this.wordPtr, n) >>> 0
  }

  duelFeed(from, words) {
    const n = Math.min(words.length, this.words)
    new Uint32Array(this.memory.buffer, this.wordPtr, n).set(words.subarray(0, n))
    return this.e.ic_duel_feed(this.duelHandle, from >>> 0, this.wordPtr, n) >>> 0
  }

  /// Copies my own tape from `from`, for upload. The array is a copy, safe to post.
  duelTapeFrom(from) {
    const n = this.e.ic_duel_tape(this.duelHandle, from >>> 0, this.wordPtr, this.words) >>> 0
    return new Uint32Array(new Uint32Array(this.memory.buffer, this.wordPtr, n))
  }

  duelAdvance(budget = 1) {
    return this.e.ic_duel_advance(this.duelHandle, budget | 0) >>> 0
  }

  duelRender(alpha) {
    const bounded = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 0
    const q = Math.round(bounded * 65536)
    let n = 0
    try {
      n = this.e.ic_duel_render(this.duelHandle, q | 0, this.duelFbPtr, this.fbLen) >>> 0
    } catch (err) {
      const t = this.trapInfo()
      throw new Error(`${err.message}${t ? ` [blood trap kind=${t.kind} expr=${t.exprId} fn=${t.fn}]` : ''}`)
    }
    if (n < this.fbLen) throw new Error(`short frame: ${n} of ${this.fbLen}`)
    return new Uint8Array(this.memory.buffer, this.duelFbPtr, this.fbLen)
  }

  duelHud() {
    const n = this.e.ic_duel_hud(this.duelHandle, this.duelHudPtr, 32) >>> 0
    const w = new Uint32Array(this.memory.buffer, this.duelHudPtr, n)
    const player = (base) => ({
      hp: w[base],
      ammo: w[base + 1],
      weapon: w[base + 2],
      shield: w[base + 3],
      dash: w[base + 4],
      respawn: w[base + 5],
      alive: w[base + 6],
    })
    return {
      tick: w[0],
      nextTick: w[1],
      executed: w[2],
      stalls: w[3],
      local: w[4],
      remote: w[5],
      slot: w[6],
      players: [player(7), player(14)],
      scores: [w[21], w[22], w[23], w[24]],
      shots: w[25],
      hits: w[26],
      entities: w[27],
    }
  }

  duelHash() {
    const n = this.e.ic_duel_hash(this.duelHandle, this.textPtr, this.textLen) >>> 0
    return new TextDecoder().decode(new Uint8Array(this.memory.buffer, this.textPtr, n))
  }

  duelAimAt(frameX, frameY) {
    return this.e.ic_duel_aim_at(this.duelHandle, frameX | 0, frameY | 0) >>> 0
  }

  get tickHz() {
    return this.e.ic_tick_hz() >>> 0
  }
}

export function packInput(dir, aimBucket, fire, dash, shield, swap) {
  let bits = (dir & 0xf) | ((aimBucket & 0xffff) << 4)
  if (fire) bits |= FLAG_FIRE
  if (dash) bits |= FLAG_DASH
  if (shield) bits |= FLAG_SHIELD
  if (swap) bits |= FLAG_SWAP
  return bits >>> 0
}

export function dirFromAxes(x, y) {
  const sx = Math.sign(x)
  const sy = Math.sign(y)
  if (sx === 0 && sy === 0) return 0
  const table = {
    '0,-1': DIR.N,
    '1,-1': DIR.NE,
    '1,0': DIR.E,
    '1,1': DIR.SE,
    '0,1': DIR.S,
    '-1,1': DIR.SW,
    '-1,0': DIR.W,
    '-1,-1': DIR.NW,
  }
  return table[`${sx},${sy}`] ?? 0
}

export const WEAPONS = ['PULSE', 'SCATTER', 'LANCE']
export const TEAM_NAMES = ['YOU', 'VIOLET', 'AMBER', 'LIME']
export const TEAM_CSS = ['#60dcff', '#ff68c4', '#ffc454', '#84ff84']

// ---- the relay wire protocol, from the browser --------------------------------------------
//
// The same three calls the native client in server/link.blood makes: upload my tape tail, fetch
// the peer's tail, exchange checkpoint records. Bodies are raw little-endian u32 words, so no
// JSON and no encoding cost in the hot path.

// Same origin in a browser tab; a headless peer passes an absolute relay URL instead.
const relayBase = typeof location === 'object' && location.origin ? location.origin : ''

export class Relay {
  constructor(base = relayBase) {
    this.base = base.replace(/\/+$/, '')
  }

  async get(path) {
    const response = await fetch(`${this.base}${path}`, { cache: 'no-store' })
    if (!response.ok) throw new Error(`relay ${path}: ${response.status}`)
    return response
  }

  async status(room) {
    const response = await fetch(`${this.base}/api/${room}/status`, { cache: 'no-store' })
    if (!response.ok) throw new Error(`status ${response.status}`)
    const text = await response.text()
    const num = (name) => Number(/=(\d+)/.exec(text.split(name)[1] ?? '')?.[1] ?? 0)
    return { peers: num('peers'), ticks0: num('ticks0'), ticks1: num('ticks1') }
  }

  async pushTape(room, peer, from, words) {
    const body = new Uint8Array(words.length * 4)
    const view = new DataView(body.buffer)
    for (let i = 0; i < words.length; i += 1) view.setUint32(i * 4, words[i] >>> 0, true)
    const response = await fetch(`${this.base}/api/${room}/tape/${peer}?from=${from}`, {
      method: 'POST',
      body,
      cache: 'no-store',
      headers: { 'content-type': 'application/octet-stream' },
    })
    if (!response.ok) throw new Error(`tape push ${response.status}`)
    return words.length
  }

  async pullTape(room, peer, from) {
    const response = await this.get(`/api/${room}/tape/${peer}?from=${from}`)
    const buffer = await response.arrayBuffer()
    return new Uint32Array(buffer)
  }

  async pushHash(room, peer, tick, hash) {
    const body = new Uint8Array(36)
    const view = new DataView(body.buffer)
    view.setUint32(0, tick >>> 0, true)
    body.set(hash.subarray(0, 32), 4)
    const response = await fetch(`${this.base}/api/${room}/hash/${peer}`, {
      method: 'POST',
      body,
      cache: 'no-store',
      headers: { 'content-type': 'application/octet-stream' },
    })
    if (!response.ok) throw new Error(`hash push ${response.status}`)
  }

  /// The other peer's latest checkpoint: `{ tick, hash }`, or null when it has published none.
  async pullHash(room, peer) {
    const response = await this.get(`/api/${room}/hash/${peer}`)
    const buffer = await response.arrayBuffer()
    if (buffer.byteLength < 36) return null
    const view = new DataView(buffer)
    const tick = view.getUint32(0, true)
    const hash = new Uint8Array(buffer, 4, 32)
    if (tick === 0 && hash.every((b) => b === 0)) return null
    return { tick, hash }
  }
}

/// A room's seed, so any two peers that join a room simulate the same world without agreeing on
/// anything else: FNV-1a over the room name, twice, to fill 64 bits.
export function roomSeed(room) {
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let i = 0; i < room.length; i += 1) {
    a = (a ^ room.charCodeAt(i)) >>> 0
    a = Math.imul(a, 0x01000193) >>> 0
    b = (b + Math.imul(room.charCodeAt(i) + i, 0x85ebca6b)) >>> 0
  }
  const lo = a >>> 0
  const hi = (b >>> 0) || 1
  return hi * 4294967296 + lo
}

/// 32 raw bytes of a 64-character hex hash.
export function hashBytes(hex) {
  const out = new Uint8Array(32)
  for (let i = 0; i < 32; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16) || 0
  return out
}

/// A short, readable room name: four base32-ish characters from the browser's entropy.
export function freshRoom() {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789'
  const raw = crypto.getRandomValues(new Uint8Array(6))
  let name = ''
  for (let i = 0; i < 6; i += 1) name += alphabet[raw[i] % alphabet.length]
  return name
}
