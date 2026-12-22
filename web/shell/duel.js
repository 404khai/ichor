// Two-peer lockstep mode for the browser.
//
// The module executes a tick only when it holds both peers' input for it, so this file never
// decides gameplay: it decides its own input a few ticks ahead, carries words between the module
// and the relay, and draws. Three things it must get right, because the engine cannot:
//
//   * fill the local tape in one unbroken run (a hole would be padded with "no input" and both
//     peers would happily simulate a different world),
//   * compare checkpoint hashes at the same tick and stop on the first disagreement,
//   * keep the visible clock honest while stalled, so a player sees "waiting for peer" rather
//     than drifting ahead of the other machine.
import {
  loadIchor, packInput, dirFromAxes, WEAPONS, TEAM_NAMES, TEAM_CSS,
  FB_W, FB_H, TICK_HZ, INPUT_DELAY, NET_INTERVAL_MS, Relay, roomSeed, hashBytes, freshRoom,
} from './ichor.js'
import { createProofPanel, PROOF_CSS, MATCH_TICKS } from './proof.js'

const HASH_EVERY = 24

const params = new URLSearchParams(location.search)

function inviteLink(room, peer) {
  const url = new URL(location.href)
  url.search = `?room=${room}&peer=${peer}`
  return url.toString()
}

export async function startDuel(ichor, ui) {
  const room = (params.get('room') ?? '').toLowerCase().replace(/[^a-z0-9-]/g, '')
  const peer = params.get('peer') === '1' ? 1 : 0
  if (!room) throw new Error('duel mode needs ?room=<name>')

  const seed = roomSeed(room)
  ichor.openDuel(seed, peer)
  const relay = new Relay()

  const state = {
    filled: 0,
    sent: 0,
    got: 0,
    extra: 0,
    lastStalls: 0,
    link: true,
    peerSeen: false,
    remoteTicks0: 0,
    remoteTicks1: 0,
    peerCheckpoint: 0,
    desync: null,
    frozen: false,
    matchOver: false,
    history: new Map(),
    outbox: null,
    lastPublish: -1,
    roundTrip: 0,
  }

  const css = document.createElement('style')
  css.textContent = PROOF_CSS
  document.head.appendChild(css)

  // The end of a duel: both tapes go to the relay, which re-simulates the whole match from them.
  // Neither peer's word counts, only that both tapes meet the same checkpoints it derives.
  const proof = createProofPanel(document.querySelector('.stage'), async (name) => {
    const bytes = ichor.duelEnvelope()
    if (!bytes) throw new Error('no match to upload yet')
    const hudNow = ichor.duelHud()
    const mine = hudNow.scores[peer]
    const response = await fetch(`/submit?name=${encodeURIComponent(name)}&score=${mine}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes,
    })
    const answer = await response.json().catch(() => ({ verdict: 'refused', reason: `the relay answered ${response.status}` }))
    if (!response.ok) throw new Error(`${answer.verdict ?? 'refused'} · ${answer.reason ?? response.status}`)
    return answer
  })

  ui.meta.textContent = `room ${room} · peer ${peer + 1}/2 · seed ${seed} · ${TICK_HZ} Hz sim`
  ui.banner.hidden = true
  ui.waiting.hidden = false
  ui.invite.textContent = inviteLink(room, 1 - peer)
  ui.copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(inviteLink(room, 1 - peer))
      ui.copy.textContent = 'copied'
      setTimeout(() => { ui.copy.textContent = 'copy link' }, 1400)
    } catch {
      ui.copy.textContent = 'select it by hand'
    }
  }

  function showBanner(text, kind = 'warn') {
    ui.banner.textContent = text
    ui.banner.hidden = false
    ui.banner.dataset.kind = kind
  }

  function desync(tick, mine, theirs) {
    state.desync = { tick, mine, theirs }
    state.frozen = true
    showBanner(`DESYNC at tick ${tick} — mine ${mine.slice(0, 12)} vs theirs ${theirs.slice(0, 12)}`, 'bad')
    ui.waiting.hidden = true
  }

  // ---- the wire ------------------------------------------------------------------------

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  async function pump() {
    while (!state.frozen) {
      const started = performance.now()
      try {
        const tail = ichor.duelTapeFrom(state.sent)
        if (tail.length > 0) {
          await relay.pushTape(room, peer, state.sent, tail)
          state.sent += tail.length
        }
        const incoming = await relay.pullTape(room, 1 - peer, state.got)
        if (incoming.length > 0) {
          ichor.duelFeed(state.got, incoming)
          state.got += incoming.length
          state.peerSeen = true
          ui.waiting.hidden = true
        }
        // Publish the checkpoint the frame loop recorded: both peers use the same tick grid, so
        // the two records that end up in the relay are comparable.
        if (state.outbox) {
          const posting = state.outbox
          state.outbox = null
          await relay.pushHash(room, peer, posting.tick, hashBytes(posting.hex))
          state.lastPublish = posting.tick
        }
        const theirs = await relay.pullHash(room, 1 - peer)
        if (theirs) {
          state.peerCheckpoint = theirs.tick
          const mine = state.history.get(theirs.tick)
          if (mine) {
            const theirHex = Array.from(theirs.hash, (b) => b.toString(16).padStart(2, '0')).join('')
            if (theirHex !== mine) desync(theirs.tick, mine, theirHex)
          }
        }
        const status = await relay.status(room)
        state.remoteTicks0 = status.ticks0
        state.remoteTicks1 = status.ticks1
        // The relay is the only copy of both tapes: if it comes back holding less than we already
        // uploaded, the room was lost with it, and no client can be brought back into step.
        const myHead = peer === 0 ? status.ticks0 : status.ticks1
        if (state.sent > 0 && myHead + 8 < state.sent) {
          state.frozen = true
          showBanner(`the relay lost room ${room} (it restarted) — reload for a new match`, 'bad')
          return
        }
        if (!state.peerSeen && status.peers >= 2) ui.waiting.classList.add('joined')
        state.link = true
      } catch (err) {
        state.link = false
        showBanner(`relay unreachable — retrying (${err.message})`, 'warn')
        await sleep(400)
      }
      state.roundTrip = Math.round(performance.now() - started)
      const rest = NET_INTERVAL_MS - (performance.now() - started)
      await sleep(rest > 0 ? rest : 0)
      if (state.link) ui.banner.hidden = state.desync !== null
    }
  }

  // ---- the frame -----------------------------------------------------------------------

  let accumulator = 0
  let last = performance.now()
  let frames = 0
  let fpsAt = last

  function step() {
    if (state.frozen) return
    const hud = ichor.duelHud()
    const [ax, ay] = ui.axes()
    const bucket = ichor.duelAimAt(ui.pointer.x, ui.pointer.y)
    const swap = ui.keys.has('q')
    const bits = packInput(
      dirFromAxes(ax, ay),
      bucket,
      ui.pointer.fire || ui.keys.has('j') || ui.keys.has('enter'),
      ui.keys.has('dash'),
      ui.keys.has('space'),
      swap && !ui.swapLatch,
    )
    ui.swapLatch = swap

    // Fill every tick from the tape head to the decision horizon, in order and without gaps.
    const horizon = hud.nextTick + INPUT_DELAY + state.extra
    while (state.filled <= horizon) {
      ichor.duelFill(state.filled, bits)
      state.filled += 1
    }

    // A peer that keeps stalling is further away than six ticks: decide a little further ahead
    // rather than stalling forever. The tape is append-only, so a longer delay is always safe.
    if (hud.stalls > state.lastStalls && state.extra < 12) state.extra += 1
    state.lastStalls = hud.stalls

    const after = ichor.duelAdvance(1)
    if (after > 0 && after % HASH_EVERY === 0 && after !== state.lastPublish) {
      const hex = ichor.duelHash()
      state.history.set(after, hex)
      if (state.history.size > 96) state.history.delete(state.history.keys().next().value)
      state.outbox = { tick: after, hex }
    }
  }

  function draw(now) {
    const dt = Math.max(0, Math.min(0.25, (now - last) / 1000))
    last = now
    accumulator += dt
    const stepSeconds = 1 / TICK_HZ
    let guard = 0
    while (accumulator >= stepSeconds && guard < 4 && !state.matchOver) {
      step()
      accumulator -= stepSeconds
      guard += 1
    }
    if (accumulator > stepSeconds) accumulator = 0

    ui.image.data.set(ichor.duelRender(Math.min(1, accumulator / stepSeconds)))
    ui.ctx.putImageData(ui.image, 0, 0)

    const hud = ichor.duelHud()
    const me = hud.players[peer]
    const them = hud.players[1 - peer]
    hud.scores.forEach((v, i) => { if (ui.scoreCells[i]) ui.scoreCells[i].textContent = v })
    const frac = Math.max(0, Math.min(1, me.hp / 100))
    ui.hpFill.style.width = `${(frac * 100).toFixed(1)}%`
    ui.hpBar.classList.toggle('low', frac < 0.35)
    ui.weapon.textContent = WEAPONS[me.weapon] ?? '—'
    ui.ammo.textContent = me.alive
      ? (me.weapon === 0 ? '∞ ammo' : `${me.ammo} rounds`)
      : `respawning in ${Math.ceil(me.respawn / TICK_HZ)}s`
    ui.chipDash.classList.toggle('cool', me.dash > 0)
    ui.chipShield.classList.toggle('cool', me.shield <= 0)
    ui.chipShield.classList.toggle('on', me.shield > 0)
    if (!state.matchOver && hud.tick >= MATCH_TICKS) {
      state.matchOver = true
      state.frozen = true
      state.outbox = null
      proof.show({
        mode: `duel · room ${room}`,
        ticks: hud.tick,
        scores: hud.scores,
        label: `you ${hud.scores[peer]} : ${hud.scores[1 - peer]} peer`,
      })
    }
    const peerName = TEAM_NAMES[1 - peer] ?? 'PEER'
    ui.hash.textContent = `tick ${hud.tick} · ${peerName} ${Math.max(0, them.hp)} hp · ` +
      `lag ${hud.local - hud.remote > 0 ? hud.local - hud.remote : 0} · rtt ${state.roundTrip} ms · ` +
      `ckpt ${state.lastPublish}/${state.peerCheckpoint}`
    ui.waiting.querySelector('.status').textContent = state.peerSeen
      ? `peer in — synced to tick ${hud.remote}`
      : `waiting for peer ${2 - peer} to open the link · relay ticks ${state.remoteTicks0}/${state.remoteTicks1}`

    frames += 1
    if (now - fpsAt >= 500) {
      ui.stats.textContent = `${Math.round((frames * 1000) / (now - fpsAt))} fps`
      frames = 0
      fpsAt = now
    }
    requestAnimationFrame(draw)
  }

  ui.labels()

  // A room that already holds a tape is a match in progress: adopt both tapes and replay up to
  // where they end, instead of starting a second world at tick 0 and forking it.
  async function resume() {
    const status = await relay.status(room)
    const mine = peer === 0 ? status.ticks0 : status.ticks1
    const theirs = peer === 0 ? status.ticks1 : status.ticks0
    if (mine === 0 && theirs === 0) return
    const myTape = await relay.pullTape(room, peer, 0)
    if (myTape.length > 0) {
      state.filled = ichor.duelAdopt(myTape)
      state.sent = state.filled
    }
    const theirTape = await relay.pullTape(room, 1 - peer, 0)
    if (theirTape.length > 0) {
      state.got = ichor.duelFeed(0, theirTape)
      state.peerSeen = true
    }
    const caught = ichor.duelAdvance(4000)
    if (caught > 0) toastLine(`resumed room ${room} at tick ${caught}`)
  }

  function toastLine(text) {
    showBanner(text, 'warn')
    setTimeout(() => { if (!state.desync) ui.banner.hidden = true }, 2500)
  }

  try {
    await resume()
  } catch (err) {
    showBanner(`could not rejoin room ${room}: ${err.message}`, 'warn')
  }
  pump()
  requestAnimationFrame(draw)

  window.addEventListener('keydown', (ev) => {
    if (ev.key.toLowerCase() === 'r' && state.desync) location.reload()
  })

  return { room, peer, seed, state }
}

export { freshRoom }
