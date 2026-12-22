# Ichor

A deterministic simulation engine written in [Blood](https://github.com/anomalyco/blood), and one
game built on it: **Gridlock**, an arena shooter you can play alone against bots, or against a
second person over a relay, in a browser tab, from a single Wasm module.

```
same seed + same input tape  =>  bit-identical state, forever, on native and in the browser
```

That sentence is the product. Everything else in this repository exists to keep it true or to make
it watchable.

<p align="center">
  <img src="docs/frame-600.png" alt="Gridlock: two duellists trading pulse fire across the arena core" width="720">
</p>

## The determinism contract

1. **The simulation is a pure function of `(state, input, tick)`, and `tick` is state.**
   `ichor.arena.tick(mut a: Arena, bits: u32)` has an empty `needs` row: it cannot read a clock, a
   file, an environment variable or an OS service. The wasm host and the native CLI call the same
   function, so there is exactly one implementation of gameplay.
2. **No floating point in simulation state.** Positions are `i32` in sub-units of a cell
   (`1024` sub-units per cell), velocities are `i32`, timers are `i32`. The only non-arithmetic
   operation the sim performs is `ichor.math.isqrt`, an exact integer Newton iteration. Angles
   arrive as a 16-bit fixed-point `(cos, sin)` pair, so even aiming is integer. Nothing in the sim
   can be perturbed by libm, FMA contraction, x87 excess precision or a CPU's transcendental
   rounding.
3. **One seeded stream, in state.** All randomness comes from `ichor.rng.Stream` (SplitMix64) held
   in `Arena.rng`; its value is hashed, so a replay reproduces every bot decision and every pickup
   spawn. Bots never use a clock or a second stream.
4. **Deterministic iteration.** Entities live in a generational slot arena with columnar storage
   (`ichor.ecs` + `ichor.arena`). Every tick walks slot index order, ascending; there is no hash map
   anywhere on the tick path. Ties (nearest target, collision order, damage order) break on slot
   index.
5. **State hash every 16 ticks.** BLAKE3 (`std.hash`) over a canonical serialisation of the whole
   state: clock, RNG, scores, and every entity's components in a fixed field order. The hash is the
   contract; the checkpoint log around it is the diagnostic.
6. **Presentation cannot touch it.** `ichor.present` / `ichor.render` may use floats, a camera,
   interpolation and cosmetic sparks. They read the sim through `ichor.arena.view` (a `Copy` value)
   and never write back. A rendering bug can make a frame ugly; it cannot move a hash.

Two independent targets are proven equal, not assumed. `node tools/wasm-parity.mjs` drives the
Wasm module and the native CLI with the same seeds and tapes and compares state hashes:

```text
agree  seed 7     1200 ticks  ed89debbdd415746…
agree  seed 31    1200 ticks  f727db6676c8e29b…
agree  seed 99    1200 ticks  04d30e0ebaf3bf50…
agree  seed 4242  1200 ticks  797eb99d2d0047bf…
```

and `engine/determinism_tests.blood` re-runs a 10 000-tick match twice in one process on every
`blood test`. A replay written by the browser module also verifies natively (`ichor verify`), which
is the same claim from the other direction.

## Two players

Lockstep with two peers, and no rollback. A room is two append-only input tapes and two latest
checkpoint records; the relay holds those and nothing else. Each peer decides its own input six
ticks ahead, uploads the tail of its tape, downloads the other's, and the engine executes tick `t`
only when both tapes cover it. The merge order is fixed (peer 0 drives duellist 0), so both
machines compute the same pair of inputs for the same tick even though one of them is a browser tab
and the other can be anywhere.

```sh
tools/serve.sh 8080            # builds dist/ and the relay, then serves both on one port
# open  http://<host>:8080/?room=<name>&peer=0
# peer 1 opens the same URL with peer=1; the first tab shows the invite link
```

What the tab does with a room:

- **waits** until the other tape shows up, showing the invite link rather than pretending to play;
- **publishes a checkpoint every 24 ticks** and compares the other peer's record at the same tick;
- **raises a desync banner naming the tick** and freezes the match if they disagree — the two
  hashes are printed, so "who is wrong" is a later question, not a guess;
- **resumes** a room whose tapes already exist (a reload, a reconnect, a third tab): it adopts both
  tapes, replays to the head, and carries on from the same world;
- **says so** when the relay lost the room (a restart) instead of stalling silently.

The relay (`server/`, `blood build ichor.relay.main -o ichor-relay`) is deliberately dumb: it never
simulates and never validates gameplay, so a bug in it can stall a match but cannot desync one. If
you would rather not run the headless client, `tools/duel-peer.mjs` plays a peer itself (same module,
same protocol) and takes `--loss`, `--jitter`, `--drop-after`, `--drop-for`, `--bad-hash` to make
the link and the peer misbehave on purpose.

## Verified play

A score is worth what a stranger can check. So the game does not keep a board: the relay does, and
the relay never believes a client. At the end of a match the page uploads what it recorded and prints
the answer it gets back:

```text
POST /verify                    re-simulate this blob, do not store it
POST /submit?name=&score=       same, then file it on the board
GET  /leaderboard?limit=        the board, ranked by the score the server computed
GET  /replay/<id>               the exact bytes that were accepted
```

A submission is either a `.ichor` replay (what a solo match writes with <kbd>P</kbd>) or an
**envelope**: both tapes of a duel, the checkpoints that client recorded, and its claims:

```text
header (120 bytes):
magic "ICHOR-EN" · envelope_version u32 · kind u32 (0 solo, 1 duel) · engine_version u32 · tick_hz u32
seed u64 · ticks u64 · lanes u32 · claimed scores i32×4 · claimed winner u32
claimed final world [u8;32] · checkpoint_count u32 · replay_bytes u32 · lane0 words u64 · lane1 words u64
body:
embedded replay   replay_bytes of a .ichor file (a duel submits 0 here)
lane0             lane0 words × u32      (the submitting peer's tape)
lane1             lane1 words × u32      (the other peer's tape, as the relay served it)
checkpoints       checkpoint_count × { tick u64, world [u8;32] }
trailer           BLAKE3 over everything above
```

The answer is one of four verdicts, and the second two are the interesting ones:

| verdict | meaning |
| --- | --- |
| `verified` | every checkpoint and every claim matched a fresh native run |
| `corrected` | the tape is fine but the claim was not: the board keeps **the server's** score and records the claimed one beside it |
| `diverged` | a recorded checkpoint disagrees with the re-simulation: refused, with `first_bad_tick` |
| `refused` | not an envelope, bad checksum, or written by another engine version — with the reason |

`corrected` is the quiet one. A forger who edits only the score gets a matching tape and true
checkpoints, so there is nothing to catch — but there is also nothing to gain: the row on the board
shows the kills the tape earns, and `"discrepancy": true` says the client tried.

Anyone can judge a replay without a relay or a browser:

```sh
$ ichor-relay --verify replay.env
verified  replay.env
  tick 3000 - kills 2 - final world 01e5a8c5…9db1
  every checkpoint and claim matched a fresh native run
```

It exits non-zero on `diverged` or `refused`, so it drops into CI, and it is the claim the
leaderboard makes in its own copy: the board is convenience, the check is the authority.

`./ichor-relay --mint <dir> [seed] [ticks]` writes the six blobs this is tested against — honest,
forged score, one replaced input word, a different engine version, a truncated file, and an honest
duel — so anyone can attack a running relay by hand. `server/relay_tests.blood` drives the same
cases through the real router, and `node tools/wasm-duel-envelope.mjs` proves the envelope the
browser builds is one the native relay accepts.

## Puzzles with a proof

A puzzle level here ships with its own proof of solvability, not a designer's say-so. A level is the
arena with its own walls, one body, and a small action set — one action is a fixed run of ticks of a
fixed input, so a level is a graph over states at action boundaries and the same `ichor.arena.tick`
decides everything:

| action | ticks | what happens |
| --- | --- | --- |
| step (4 directions) | 8 | hold one direction; the body accelerates, so a step is two to three cells |
| dash-step (4 directions) | 8 | the same, with dash pressed on the first tick |

A generator picks a wall layout, a spawn and a goal, then runs a **breadth-first search** over that
action graph until it reaches the goal. The first arrival is the shortest, so the search *is* the
proof of par; a candidate the search cannot prove inside the node budget is discarded, and so is one
whose par is below the floor. The shipped level stores its seed, walls, spawn, goal, par, the state
count the search explored, and the solution tape, sealed with BLAKE3:

```text
magic "ICHOR-PU" · version u32 · seed u64 · par u32 · explored u64
wall_count u32 · spawn (i32,i32) · goal (i32,i32) · move_count u64 · reserved u64
walls:  count × { x, y, w, h } i32
moves:  move_count × u8        (kind * 4 + direction index)
trailer: BLAKE3 over everything above
```

```sh
./ichor puzzle gen --seed 7 --out level.puz    # generate, prove, then write
./ichor puzzle check --file level.puz          # re-prove a level against its own artifact
./ichor puzzle batch --seeds 100               # the par distribution over a hundred seeds
./ichor puzzle bake --seeds 12                 # bake proven levels into engine/levels.blood
```

`check` is the interesting one: it replays the stored solution, re-runs the search, and refuses the
level unless the search finds the same par, the stored solution reaches the goal, and its length is
that par. A level whose walls moved fails its own proof instead of quietly becoming a different
puzzle — which is exactly what the suite asserts.

The puzzle screen (`puzzle.html`) plays the same module: moves, par, a hint chevron that draws the
next proven move on the board, and "watch the proof", which replays the stored solution move by move.
Finishing in par is a perfect clear, and the line under the board says why that is a fact.

## Replays

A replay is a header, the input tape, and a checkpoint log:

```text
magic "ICHOR-RP" · engine_version u32 · tick_hz u32 · seed u64 · tick_count u64
interval u32 · word_count u32 · checkpoint_count u32 · tape_bytes u64 · witness_bytes u32
tape:        word_count × u32          (one packed input per tick, 4 bytes)
checkpoints: count × { tick u64, world [u8;32], component_digests [8]u64,
                       entity_count u32, entity_count × { handle u32, digest u32 } }
trailer:     BLAKE3 over everything above
```

One input word carries the move direction (4 bits), the aim bucket (16 bits at 1.40625° per
bucket), and the fire / dash / shield / swap buttons — 4 bytes per tick, 40 KB for a 10 000-tick
match, plus ~250 bytes per checkpoint.

Verification re-simulates the tape from its seed and compares every checkpoint. When one differs it
reports **which tick diverged, which component group differed, and which entity handle differed**,
because each checkpoint stores per-component and per-entity digests, not just one hash:

```text
$ ichor verify match.ichor
diverged at tick 304  component: position  entity slot 2 gen 1 (recorded digest 997653085, recomputed 4136320888)  expected f4a947…257c  got 944b8f…7f30
```

The browser viewer (`replay.html`) runs exactly this check in the Wasm module, shows the verdict,
and then plays the replay back from the same tape.

## Build

Needs Blood 0.0.19 (`blood`) and clang 19+ (23 recommended: earlier clangs reject the emitter's
wasm IR).

```sh
blood load .                                     # stage the store once
blood test                                       # 49 tests: determinism, replay, golden frame, lockstep, verification, puzzles
blood build ichor.main -o ichor                  # native CLI
tools/build.sh                                   # dist/: ichor.wasm + the HTML/JS shell
tools/serve.sh 8080                              # build + relay: static files and /api rooms
```

`tools/serve.sh` needs the same toolchain: it builds the bundle and the relay, then serves both from
one port, so a tab loads the module and talks to `/api/<room>/…` on its own origin.

Native CLI:

```sh
./ichor selftest --ticks 10000        # determinism + replay round trip + timing
./ichor run --seed 7 --ticks 3600 --record match.ichor
./ichor verify match.ichor
./ichor frame --seed 7 --ticks 600 --out frame.ppm   # headless render, PPM
node tools/wasm-parity.mjs 1200                      # native vs Wasm state hashes
```

## Play

Serve `dist/` and open `index.html`. Controls: **WASD / arrows** move, **mouse** aims, **LMB** or
**J** fires, **Shift** dashes, **Space** raises a shield, **Q** cycles weapons, **R** restarts with a
new seed, **P** saves the replay to disk, **V** re-simulates the match so far and shows the
checkpoint verdict (the invariant, verified live in the tab you are playing in).

The match is free-for-all between you and three bots on a 48×27 cell arena with eight wall blocks,
three weapons and dropping pickups. The camera follows you at 1.7× zoom; you only ever see part of
the arena, which is why the minimap-free layout has three lanes.

## Numbers (this machine: 4 vCPU cloud box, Ubuntu 24.04)

| Measure | Value |
|---|---|
| Wasm module | **244 725 bytes** (239 KiB), zero imports (duel mode and the lockstep session included) |
| Simulation speed, native | ~300 000–370 000 ticks/s (2.7–3.3 µs/tick) |
| Simulation speed, Wasm (V8) | ~178 000 ticks/s (5.6 µs/tick) |
| One rendered frame (480×270 RGBA, software rasteriser) | 4.3–6.6 ms |
| Frame budget at 60 Hz | 16.7 ms — the sim costs ~0.3 ms per second of gameplay, the rest is pixels |
| Replay, 1 200 ticks | 20 KB (4 bytes/tick + a checkpoint every 16 ticks) |
| In-game proof | press **V**: re-simulates the match so far in ~3 ms per 300 ticks and reports the checkpoint verdict |
| Relay binary | **370 376 bytes** (`server/main.blood`, no dependencies beyond `std`) |
| Lockstep netcode | 6-tick input delay, a 50 ms relay poll, ~28–35 ms round trip on loopback |
| Duel run in a tab | 1 300+ ticks across a browser peer and a headless peer, every shared checkpoint equal |

The game is 60 Hz on every target because the simulation is cheap; the frame cost is the software
rasteriser, and the host renders at display rate from interpolated state.

## Layout

| Path | What lives there |
|---|---|
| `engine/math.blood` | fixed-point helpers, exact integer `isqrt`, Q16 angle table |
| `engine/rng.blood` | SplitMix64 stream (the only randomness in the sim) |
| `engine/ecs.blood` | generational slot arena: index handles + generation counters + free list |
| `engine/arena.blood` | columns, constants, canonical serialisation of the whole state |
| `engine/arena_sim.blood` | weapons, bot brain, collision, damage, respawns — the tick |
| `engine/input.blood` | one packed input word, and the tape |
| `engine/hash.blood` | world hash, component digests, entity digests, checkpoint log |
| `engine/sim.blood` | the run driver: `(seed, tape, ticks) -> Outcome` |
| `engine/replay.blood` | replay file codec, verifier, divergence report |
| `engine/net.blood` | the lockstep session: two tapes, a stall rule, an ordered merge |
| `engine/render.blood` | 480×270 RGBA framebuffer and its primitives |
| `engine/present.blood` | camera, interpolation, the scene |
| `engine/main.blood` | native CLI (`selftest`, `run`, `verify`, `frame`, `puzzle`) |
| `web/main.blood` | the Wasm export surface (`ic_*`) |
| `web/shell/` | `index.html`, `replay.html`, `ichor.js` — a host that packs inputs and blits |
| `web/shell/duel.js` | the room: waiting, polling, checkpoint exchange, desync banner, resume |
| `server/main.blood` | the relay: static build, one room per name, and the verified board |
| `server/link.blood` | the same wire protocol from the client side, for the socket test |
| `tools/serve.sh` | build the bundle and the relay, serve both on one port |
| `tools/duel-peer.mjs` | a headless peer for the browser build, with knobs for loss and jitter |

## What is deliberately absent

No editor, no asset pipeline, no scripting language, no physics engine, no 3D, no audio feedback
into the sim. The engine is small on purpose: one arena game, one invariant, enforced by tests and
by the shape of the code.

## Tests

`blood test` runs the net:

- `10k ticks twice from the same tape agree` — the invariant, in one process.
- `golden: 10k-tick behaviour is frozen` — a constant state hash catches any accidental change to
  tick behaviour; a deliberate change updates the constant in the same commit.
- `a tampered tape diverges, and names the tick and component` — the diagnostic is tested, not
  hoped for.
- `golden frame at tick 240` — the artwork is pinned the same way the simulation is.
- `two clients agree under jitter and loss` — two arenas, one scripted relay, 8 ticks of jitter and
  60% of deliveries dropped: every checkpoint hash equal, and the stalls are asserted (a link that
  never stalls proves nothing).
- `a reconnecting client catches up without a desync` — a fresh client replays the relay's tapes
  onto the peer's exact hash.
- `two peers agree over the real relay through loss and a reconnect` — not a mock: a real listener
  on a loopback port, real sockets, 60% of deliveries dropped, peer 1 offline for forty frames,
  every checkpoint equal, and the relay's stored tapes replaying to the same world.
- plus replay round trip, checksum rejection, header parsing, "drawing before the first tick".

## Graft

This repository was built in a single workspace, so no second worktree or graft was created. Report
note left for the crew: see the thread report's `## Graft` section.
