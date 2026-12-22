// A headless peer for the browser build: the same Wasm module and the same wire protocol the
// shell uses, so two of these (or one of these and a browser tab) play a real lockstep match
// over the real relay. Used by the milestone's end-to-end check, not shipped to players.
//
//   node tools/duel-peer.mjs --relay http://127.0.0.1:8080 --room demo --peer 1 --ticks 900
//
// Flags: --loss <percent> drops that share of net cycles (no push, no pull), --jitter <ms> adds
// extra random sleep, --drop-after <ticks> --drop-for <ms> takes the peer offline and back, and
// --quiet trims the log to the verdict.
import { loadIchor, packInput, INPUT_DELAY, NET_INTERVAL_MS, Relay, roomSeed, hashBytes } from '../web/shell/ichor.js'

const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback
}
const flag = (name) => args.includes(`--${name}`)

const relayUrl = arg('relay', 'http://127.0.0.1:8080')
const room = arg('room', 'demo')
const peer = Number(arg('peer', '0'))
const target = Number(arg('ticks', '900'))
const loss = Number(arg('loss', '0'))
const jitter = Number(arg('jitter', '0'))
const dropAfter = Number(arg('drop-after', '0'))
const dropFor = Number(arg('drop-for', '0'))
const quiet = flag('quiet')
// `--bad-hash` publishes a corrupted checkpoint on purpose, to check that the other peer's
// desync banner fires and names the tick.
const badHash = flag('bad-hash')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// A deterministic local input stream: the peer's own decisions never need to match anything.
let random = (room.length * 7919 + peer * 104729) >>> 0
function nextRandom() {
  random = (Math.imul(random, 1664525) + 1013904223) >>> 0
  return random
}

const wasm = await loadIchor(`${relayUrl}/ichor.wasm`)
const seed = roomSeed(room)
wasm.openDuel(seed, peer)
const relay = new Relay(relayUrl)

const state = { filled: 0, sent: 0, got: 0, extra: 0, lastStalls: 0, lastPublish: -1, history: new Map(), outbox: null }
let desync = null
let done = false
let netCycles = 0

function step() {
  const hud = wasm.duelHud()
  const r = nextRandom()
  const dir = (r % 8) + 1
  const aim = (r >>> 8) & 0xffff
  const fire = ((r >>> 24) & 3) !== 0
  const bits = packInput(dir, aim, fire, false, false, false)
  const horizon = hud.nextTick + INPUT_DELAY + state.extra
  while (state.filled <= horizon) {
    wasm.duelFill(state.filled, bits)
    state.filled += 1
  }
  if (hud.stalls > state.lastStalls && state.extra < 12) state.extra += 1
  state.lastStalls = hud.stalls
  const after = wasm.duelAdvance(1)
  if (after > 0 && after % 24 === 0 && after !== state.lastPublish) {
    const hex = wasm.duelHash()
    state.history.set(after, hex)
    state.outbox = { tick: after, hex }
  }
}

async function netCycle(startedAt) {
  const hud = wasm.duelHud()
  const offlineNow = dropAfter > 0 && hud.executed >= dropAfter && performance.now() - startedAt < dropFor
  if (!offlineNow) {
    const tail = wasm.duelTapeFrom(state.sent)
    if (tail.length > 0) {
      await relay.pushTape(room, peer, state.sent, tail)
      state.sent += tail.length
    }
    const incoming = await relay.pullTape(room, 1 - peer, state.got)
    if (incoming.length > 0) {
      wasm.duelFeed(state.got, incoming)
      state.got += incoming.length
    }
    if (state.outbox) {
      const posting = state.outbox
      state.outbox = null
      const published = hashBytes(posting.hex)
      if (badHash) published[7] ^= 0xff
      await relay.pushHash(room, peer, posting.tick, published)
      state.lastPublish = posting.tick
    }
    const status = await relay.status(room)
    const myHead = peer === 0 ? status.ticks0 : status.ticks1
    if (state.sent > 0 && myHead + 8 < state.sent) {
      console.log(`LOST peer ${peer}: relay holds ${myHead} ticks, we uploaded ${state.sent}`)
      process.exit(2)
    }
    const theirs = await relay.pullHash(room, 1 - peer)
    if (theirs && !desync) {
      const mine = state.history.get(theirs.tick)
      if (mine) {
        const theirHex = Array.from(theirs.hash, (b) => b.toString(16).padStart(2, '0')).join('')
        if (theirHex !== mine) {
          desync = { tick: theirs.tick, mine, theirs: theirHex }
        }
      }
    }
  }
  netCycles += 1
}

async function net() {
  while (!done) {
    const started = performance.now()
    try {
      if (loss === 0 || nextRandom() % 100 >= loss) await netCycle(started)
    } catch (err) {
      if (!quiet) console.error(`[peer ${peer}] net: ${err.stack?.split('\n').slice(0, 3).join(' | ') ?? err.message}`)
    }
    const wait = NET_INTERVAL_MS - (performance.now() - started) + (jitter ? nextRandom() % jitter : 0)
    await sleep(wait > 0 ? wait : 0)
  }
}

const stepMs = 1000 / 60
const startedAt = performance.now()
let next = startedAt
let peakTick = 0
const netTask = net()

while (!desync) {
  const hud = wasm.duelHud()
  peakTick = hud.tick
  if (hud.executed >= target) break
  const now = performance.now()
  if (now >= next) {
    step()
    next += stepMs
    if (now - next > 250) next = now + stepMs
  }
  if (!quiet && hud.executed % 120 === 0 && hud.executed > 0 && hud.executed !== state.lastLogged) {
    state.lastLogged = hud.executed
    console.log(`[peer ${peer}] tick ${hud.tick} local ${hud.local} remote ${hud.remote} stalls ${hud.stalls} rtt-ish ${(performance.now() - startedAt) | 0}ms`)
  }
  await sleep(1)
}

done = true
await netTask

const final = wasm.duelHud()
const verdict = desync ? 'DESYNC' : 'AGREE'
if (desync) {
  console.log(`${verdict} peer ${peer} at tick ${desync.tick}: mine ${desync.mine.slice(0, 16)} theirs ${desync.theirs.slice(0, 16)}`)
  process.exit(1)
}
console.log(`${verdict} peer ${peer} room ${room} ticks ${final.tick} checked ${state.history.size} checkpoints ` +
  `stalls ${final.stalls} net ${netCycles} cycles ${((performance.now() - startedAt) / 1000).toFixed(1)}s`)
process.exit(0)
