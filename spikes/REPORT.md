# Spike report, 2026-12-29, Bun 1.5.0, Linux x86_64

Driver: `spikes/drive.ts` (Bun.Terminal, 100x30, pattern/idle waits, raw bytes saved to `spikes/out/`).
Gates per AI-Plans `plans/pty-drive/milestones.md`. This file is spike evidence, never shipped in the package.

## S1: Bun.Terminal drives `bunx sv create` (sv v1.12.1)

Observed prompt sequence (defaults run): project path (text) -> template select ->
TypeScript confirm -> add-ons multiselect (arrow keys / space) -> package manager select ->
dependency install -> done.

| Gate | Verdict | Evidence |
| --- | --- | --- |
| G1a completes in <=15 sends | PASS | 8 sends (name text, then 7 default accepts), exit at 35.7s |
| G1b no hang >30s | PASS | longest silent gap 17.3s, during `npm install` inside the wizard |
| G1c files on disk | PASS | `package.json`, `src/`, `vite.config.ts` present in temp project |
| G1d exit code via proc.exited, separate from PTY EOF | PASS | driver recorded EXITED code=0 from `proc.exited` |

Extra evidence: toggling add-ons with down-arrow + space works over the PTY (Vitest and
Tailwind CSS add-ons each toggled and installed in follow-up runs; Tailwind run: 9 sends,
exit 0 at 21.2s, `tailwindcss ^4.3.5` in package.json). Toggling an add-on can open nested
prompts (Tailwind -> vitest usage). Multiselect option order observed: Prettier, ESLint,
Vitest, Playwright, Tailwind CSS, Enhanced images, DevTools, SvelteKit adapter, Drizzle,
Better Auth.

Windows row (OQ2): UNMEASURED on this Linux machine. OQ2 default Branch B stands
(POSIX-primary, Windows documented non-goal) until the row runs on Windows hardware.

## S2: `bunx shadcn-svelte@latest init` (v1.8.2) plus `add`

Deviation from the plan text, recorded: v1.8.2 `init` has no component multiselect.
Its flow is: preset select -> preset list -> text prompts for global CSS path and import
aliases -> confirm overwrite of `src/routes/layout.css`. It requires Tailwind v4 + Svelte 5
in the target (first run against a no-Tailwind scaffold exited 1 with that message).

| Gate | Verdict | Evidence |
| --- | --- | --- |
| G2a multiselect toggles register | PASS (via `add`, see below) | init itself: select/text/confirm drives only |
| G2b chosen components on disk | PASS | init: `components.json` created, exit 0 at 24.1s, 10 sends. `add`: space toggles selected accordion + alert, both installed under `src/lib/components/ui/`, exit 0 |
| G2c download sizes recorded | UNMEASURED | bunx resolved from cache/network; registry tarball sums were not read. No 300MB approval was triggered because no large download was observed (sv install: 52 packages). Measure before M7 journeys |

`add` run: 5 sends (space, down+space, enter, 2 accepts), exit 0 at 14.4s,
screen shows `accordion installed` and `alert installed`.

Branch taken: init journey completes over PTY (PASS); the component-multiselect gate is
satisfied by the `add` command and by the S1 add-ons multiselect. M3/M7 should target
`add` for multiselect fixtures and `init` for select/text/confirm fixtures.

## S3: VT parser bake-off (`spikes/s3.ts`)

Candidates: A `@xterm/headless` (installed version recorded in package.json devDependencies),
B naive ANSI-strip baseline (measurement reference only).

| Fixture | Bytes | A parse ms | A output chars | B output chars | A final screen |
| --- | --- | --- | --- | --- | --- |
| s1.raw | 5015 | 6.9 | 1487 | 4073 | ends `You're all set!` |
| s2.raw | 3295 | 2.5 | 1064 | 2752 | ends `Success! Project initialization completed.` |
| s2add.raw | 1590 | 1.6 | 350 | 1236 | ends `Success! Components added.` |

| Gate | Verdict |
| --- | --- |
| G3a final grid exact | PASS on all 3 fixtures (last frame lines correct, no spinner residue) |
| G3b candidate B recorded | Baseline recorded above (not a shippable primary) |
| G3c tokens per read | A/B ratio 0.37 on s1, 0.39 on s2, 0.28 on s2add; all under the OQ1 bound of 0.6 |

OQ1 resolves to Branch A: ship `@xterm/headless`. It loads and runs under Bun 1.5.0.

## Unmeasured

- Windows PTY row (OQ2), alternate-screen rendering (no fixture exercised it), registry download sums for the 300MB gate, macOS behaviour.
- Prompt detection confidence rules are M3 work against the recorded screens in `spikes/out/`.
