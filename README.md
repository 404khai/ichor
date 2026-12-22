# Ichor

A deterministic simulation engine written in [Blood](https://github.com/anomalyco/blood), and one
game built on it: **Gridlock**, a four-way arena duel you can play in a browser tab from a single
Wasm module.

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
blood test                                       # 15 tests: determinism, replay, golden frame
blood build ichor.main -o ichor                  # native CLI
tools/build.sh                                   # dist/: ichor.wasm + the HTML/JS shell
python3 -m http.server 8080 --directory dist     # then open index.html
```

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
| Wasm module | **225 027 bytes** (220 KiB), zero imports |
| Simulation speed, native | ~300 000–370 000 ticks/s (2.7–3.3 µs/tick) |
| Simulation speed, Wasm (V8) | ~178 000 ticks/s (5.6 µs/tick) |
| One rendered frame (480×270 RGBA, software rasteriser) | 4.3–6.6 ms |
| Frame budget at 60 Hz | 16.7 ms — the sim costs ~0.3 ms per second of gameplay, the rest is pixels |
| Replay, 1 200 ticks | 20 KB (4 bytes/tick + a checkpoint every 16 ticks) |
| In-game proof | press **V**: re-simulates the match so far in ~3 ms per 300 ticks and reports the checkpoint verdict |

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
| `engine/render.blood` | 480×270 RGBA framebuffer and its primitives |
| `engine/present.blood` | camera, interpolation, the scene |
| `engine/main.blood` | native CLI (`selftest`, `run`, `verify`, `frame`) |
| `web/main.blood` | the Wasm export surface (`ic_*`) |
| `web/shell/` | `index.html`, `replay.html`, `ichor.js` — a host that packs inputs and blits |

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
- plus replay round trip, checksum rejection, header parsing, "drawing before the first tick".

## Graft

This repository was built in a single workspace, so no second worktree or graft was created. Report
note left for the crew: see the thread report's `## Graft` section.
