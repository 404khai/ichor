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
export const BUILD = 'ichor-2'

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
