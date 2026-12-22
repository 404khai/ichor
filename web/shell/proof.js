// The end-of-match proof.
//
// The browser never believes itself: it plays the match, then hands the whole thing (both tapes
// and the checkpoints it recorded, or a solo replay) to the relay, which re-simulates it natively
// and answers with a verdict. This file is only the panel that shows that answer, so what a player
// sees on the end screen is the server's result, not the client's claim.

export const MATCH_TICKS = 3000

/// `stage` is the element the panel overlays; `submit(name)` must POST and resolve to the relay's
/// JSON answer, or reject with a message.
export function createProofPanel(stage, submit) {
  const el = document.createElement('div')
  el.className = 'proof'
  el.hidden = true
  el.innerHTML = `
    <div class="proofcard">
      <h2>match over</h2>
      <div class="summary">—</div>
      <div class="row">
        <input class="who" maxlength="16" placeholder="name for the board" />
        <button class="send">upload · verify</button>
      </div>
      <div class="verdict" hidden></div>
      <div class="links"><a href="leaderboard.html">leaderboard</a> · <a href="replay.html">replay viewer</a></div>
    </div>`
  stage.appendChild(el)

  const summaryEl = el.querySelector('.summary')
  const nameEl = el.querySelector('.who')
  const sendEl = el.querySelector('.send')
  const verdictEl = el.querySelector('.verdict')
  let busy = false

  const hex = (bytes) => Array.from(bytes ?? [], (b) => b.toString(16).padStart(2, '0')).join('')
  const short = (s) => (s && s.length > 16 ? `${s.slice(0, 16)}…` : s ?? '—')

  function verdictLine(answer) {
    const v = answer.verification ?? answer
    const kind = String(v.verdict ?? 'refused')
    const ticks = Number(v.ticks ?? 0).toLocaleString('en-US')
    const hash = short(v.final_checkpoint)
    if (kind === 'verified') {
      return { cls: 'ok', text: `verified by the server · tick ${ticks} · hash ${hash}` }
    }
    if (kind === 'corrected') {
      const claim = v.claimed?.score ?? '?'
      return {
        cls: 'warn',
        text: `corrected by the server · it re-simulated ${v.score} kills, not the ${claim} submitted · tick ${ticks} · hash ${hash}`,
      }
    }
    if (kind === 'diverged') {
      const at = v.first_bad_tick ?? '?'
      return { cls: 'bad', text: `refused: the server diverged at tick ${at} · ${v.reason ?? ''}` }
    }
    return { cls: 'bad', text: `refused: ${v.reason ?? 'the server would not accept this match'}` }
  }

  function show({ mode, ticks, scores, label }) {
    summaryEl.textContent = `${mode} · tick ${Number(ticks).toLocaleString('en-US')} · ${label}`
    verdictEl.hidden = true
    el.hidden = false
    nameEl.focus()
  }

  async function upload() {
    if (busy) return
    busy = true
    sendEl.disabled = true
    sendEl.textContent = 'verifying…'
    verdictEl.hidden = true
    try {
      const name = (nameEl.value || 'anon')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 16) || 'anon'
      const answer = await submit(name)
      const line = verdictLine(answer)
      verdictEl.className = `verdict ${line.cls}`
      verdictEl.dataset.kind = line.cls
      verdictEl.textContent = line.text
      verdictEl.hidden = false
      sendEl.textContent = 're-upload'
      return answer
    } catch (err) {
      verdictEl.className = 'verdict bad'
      verdictEl.dataset.kind = 'bad'
      verdictEl.textContent = String(err.message ?? err)
      verdictEl.hidden = false
      sendEl.textContent = 'retry upload'
    } finally {
      busy = false
      sendEl.disabled = false
    }
  }

  sendEl.addEventListener('click', upload)
  nameEl.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') upload() })

  return { show, upload, el }
}

export const PROOF_CSS = `
  .proof {
    position: absolute; inset: 0; display: grid; place-items: center; padding: 18px;
    background: #05070fd9; backdrop-filter: blur(3px); z-index: 4;
  }
  .proof[hidden] { display: none }
  .proofcard {
    width: min(94%, 420px); border: 1px solid #2a3752; border-radius: 10px; background: #080f1d;
    padding: 16px 18px; display: grid; gap: 10px; box-shadow: 0 18px 40px #0008;
  }
  .proofcard h2 { margin: 0; font-size: 12px; letter-spacing: 0.28em; text-transform: uppercase; color: #5fd8ff }
  .proofcard .summary { font-size: 12px; color: #b9c6e6 }
  .proofcard .row { display: flex; gap: 8px }
  .proofcard input {
    flex: 1 1 auto; min-width: 0; background: #0c1424; color: #dbe6ff; border: 1px solid #2a3752;
    border-radius: 6px; padding: 5px 8px; font: inherit; font-size: 12px;
  }
  .proofcard button {
    background: #12233d; color: #dbe6ff; border: 1px solid #33517f; border-bottom-width: 2px;
    border-radius: 6px; padding: 5px 12px; font: inherit; font-size: 12px; cursor: pointer;
  }
  .proofcard button:hover { border-color: #4d78b8 }
  .proofcard button:disabled { opacity: 0.6; cursor: progress }
  .proofcard .verdict {
    font-size: 12px; border: 1px solid #24365a; border-radius: 8px; padding: 8px 10px;
    background: #060c17; white-space: pre-wrap;
  }
  .proofcard .verdict.ok { border-color: #2a6a4f; color: #a9f6cf }
  .proofcard .verdict.warn { border-color: #7a612a; color: #ffe1a8 }
  .proofcard .verdict.bad { border-color: #7a2f42; color: #ffb3c0 }
  .proofcard .links { font-size: 11px; color: #7f8db3 }
  .proofcard .links a { color: #8fb8ff; text-decoration: none }
  .proofcard .links a:hover { text-decoration: underline }
`
