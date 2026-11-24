# Versioning & Deprecation Policy

aio follows [semver](https://semver.org) from `1.0.0` on. This document is the
contract (roadmap B1): what counts as breaking, how deprecations work, and what
each release phase may change.

## What counts as the public API

The public surface is exactly what the CI-enforced snapshot locks
(`docs/api-snapshot.json`, `deno task check:api`):

- every export of every `deno.json` entry point — names, kinds, and signatures.
  The entries, in the order `src/entries.ts` lists them (the ONE list; the
  `exports` map, this document and the snapshot are all checked against it):

  | specifier              | what it carries                                    |
  | ---------------------- | -------------------------------------------------- |
  | `aio`                  | the framework core — `aio.run`, `cell`, `route`, … |
  | `aio/air`              | the renderer (signals, JSX, router, hydration)     |
  | `aio/air/compat`       | the React-shaped alias layer over `aio/air`        |
  | `aio/ui`               | the component library                              |
  | `aio/jsx-runtime`      | the JSX factory the compiler imports               |
  | `aio/server`           | the server-only values (SQLite, CLI/UDS transport) |
  | `aio/server-only`      | the marker: "this file never reaches the browser"  |
  | `aio/client-only`      | the marker: "this file never runs on the server"   |
  | `aio/state-core`       | the cell registry / send / sync routing            |
  | `aio/db`               | database types + pure schema helpers               |
  | `aio/log`              | the logger, as a leaf — 13 modules, not the barrel |
  | `aio/extras`           | deep detail types, `checkCells`, `parseCli`        |
  | `aio/sync`             | the CRDT sync types and engine                     |
  | `aio/testing`          | `testCell` / `testUI` / `testServer` and friends   |
  | `aio/updates`          | the built-in updates cell (opt-in by import)       |
  | `aio/cli`              | the CLI toolkit (args, prompt, table, spinner)     |
  | `aio/feedback`         | the built-in feedback cell (opt-in by import)      |
  | `aio/build`            | build helpers — also runnable                      |
  | `aio/ship`             | release signing + verification — also runnable     |
  | `aio/build-all`        | run-only                                           |
  | `aio/dev-android`      | run-only                                           |
  | `aio/android-install`  | run-only                                           |
  | `aio/electron-install` | run-only                                           |
  | `aio/am`               | run-only (the app manager CLI)                     |
  | `aio/amui`             | run-only (the visual app manager)                  |
  | `aio/doctor`           | run-only                                           |
  | `aio/aiol`             | run-only (the project linter)                      |

  Per-entry symbol counts are not repeated here — `docs/api-snapshot.json` is
  the count, and a number copied into prose goes stale the first time anything
  is added. (`aio/schedule` and `aio/selectors` were listed here for six alphas
  after being DELETED in alpha52, while thirteen real entries — `aio/ui` among
  them, the whole component library — were missing. A contract document that
  names the wrong surface governs nothing; `tests/semver-policy-entries.test.ts`
  now compares this table against `src/entries.ts`.)
- the wire protocol as negotiated by the `proto` `{v,min}` handshake
- the persistence schema as stamped by `<appId>:__schema`
- documented CLI flags (`am create`, `--expose`, `--port`, …) and the six
  scaffolded `deno.json` lines `deno task doctor` validates

**Not** public API: `_`-prefixed or `@internal` symbols, `src/` folder layout,
log/error message wording (error _codes_ are stable), and undocumented behavior

### `@experimental` — surface that carries no promise

A symbol whose shape is not settled yet can ship tagged `@experimental` in its
JSDoc. The snapshot records the tag per symbol, and `check:api` treats that
symbol's removal or reshaping as **additive**, not as a break:

```ts
/** Shape still being learned from real apps.
 * @experimental */
export function somethingNew(): void {}
```

This is what makes additive-only survivable. Without it the only two options for
an unsettled API are to ship it as stable and be stuck with it, or not ship it
at all — and the first is how a framework accumulates surface it cannot change.
Promoting a symbol OUT of `@experimental` is additive (the promise gets
stronger); moving a stable symbol INTO it is a break, because it withdraws a
promise callers already had.

`check:api` says which of the two a diff is. A removal or a signature change on
a stable symbol is reported as **BREAKING** and needs the decision an aio compat
break needs — approval, an upgrade guide, a `removals.ts` row — before the
snapshot is regenerated. Additive changes just say "regenerate and commit". of
internal modules.

## What counts as breaking (major bump after 1.0)

- removing/renaming a public export or entry point, or changing a signature so
  existing typed code fails to compile or behaves differently
- raising the minimum wire-protocol version (`min` in the hello) so an older
  client is refused
- a persistence schema change without an automatic migration
- changing a default (`persist`, `visible`, `transport`, …) in a way that alters
  behavior of existing apps

Additive changes (new exports, new optional config, new protocol messages
negotiated above the floor, new error codes) are minor. Fixes that make behavior
match documented behavior are patch — even when someone depended on the bug.

## Deprecation lifecycle

1. Mark: `@deprecated` JSDoc + a one-time dev-mode runtime warning naming the
   replacement.
2. Document: CHANGELOG entry + upgrade note with a mechanical migration.
   Mechanical means mechanical: `deno task lint:aio` reports every deprecated
   spelling your app still uses, and `aiol --safe-fix` rewrites the ones that
   are pure renames (`call({ timeout })` → `timeoutMs`, `--cert`/`--key` →
   `--tls-cert`/`--tls-key`, a build-only `--headless` on a run task →
   `--client=server-only`). Upgrading is a command, not a diff review.
3. Keep: deprecated APIs stay functional for at least the rest of the current
   major — removal happens at the next major, never in a minor/patch. Since the
   alpha77 freeze (below) that is the whole lifecycle in practice: a deprecation
   is now a RECOMMENDATION, and the old spelling keeps working. Nothing on the
   1.x surface is scheduled for removal.
4. Exception: `aio/air/compat` is **permanent** (decision 2026-07-06) — the
   React-compat shims are not scheduled for removal.

## Release phases

**The surface is frozen as of alpha77 (decision 2026-09-04).** An app that
compiles and runs against v1.0.0-alpha76 compiles and runs against every later
alpha, every beta, the final release 1.0.28, and every 1.0.x maintenance release
after it. Not "with one or two exceptions", not "unless quality demands it" —
none.

| Phase      | May break                                                    | Gate                                           |
| ---------- | ------------------------------------------------------------ | ---------------------------------------------- |
| alpha ≤ 76 | (history)                                                    | the seven retirements in alpha76 were the last |
| alpha ≥ 77 | —                                                            | `check:api`: additive only, no approval path   |
| beta line  | —                                                            | same                                           |
| 1.0.28     | —                                                            | the final release; the beta line ends here     |
| 1.0.29+    | fixes only (1.0.N) — maintenance, see [support](support.md)  | `check:api` + this policy                      |
| 2.0.0+     | none in this repository — a break is design input for aio-rs | [support](support.md)                          |

### Version names

A release is a plain `1.0.N` — no suffix. The beta line ended at **1.0.28**, the
final release; the 1.0.x line continues as maintenance patches (`1.0.29`,
`1.0.30`, …), fixes and platform upkeep only ([support](support.md)).

The names before it, which tags and upgrade guides still carry:

- the alphas were `1.0.0-alphaNN`. That spelling has a cliff the alphas got away
  with only because `am` carries its own parser: SemVer compares `alpha10` and
  `alpha2` as ASCII, so JSR, `deno`, and `sort -V` put the tenth below the
  second;
- the betas were `MAJOR.MINOR.PATCH-beta` — the word, with **no digit after it**
  — and a fix round bumped PATCH: `1.0.0-beta` → `1.0.1-beta` → … →
  `1.0.27-beta`;
- `1.0.28` is the same kind of triple with the suffix dropped. `1.0.0` itself
  was never cut: the alphas and every `1.0.N-beta` sort between it and `1.0.28`.

The suffix was a **maturity** flag (unproven surfaces, listed in todo.md), not a
stability one: the frozen surface held through every beta exactly as it holds
after.

This supersedes the earlier "beta is a quality statement, not a stability
freeze" position (2026-08-07), which budgeted one or two isolated breaks across
beta. The budget is now zero, and it starts before beta rather than at it —
because the point of a compatibility promise is that it has no exceptions. The
first exception is what makes the second one arguable, and every "safe" break is
safe by somebody's judgement.

**What that costs, and why it is worth paying.** Some things aio would spell
differently today keep their current spelling forever. That is the deal: a
framework whose surface moves is a framework nobody can build on for more than
one release, and aio's whole claim is that an app is two files' worth of
decisions — decisions that should still be true next year.

**What it does not freeze.** Behaviour that was silently WRONG is still fixed,
and a fix may turn a silent wrong answer into a loud refusal — that is the
project's first rule ("fail loud, never silent"), and code whose observable
outcome is data loss was never working code. But the bar is exact: before a door
refuses something it used to accept, the question is _what did working code do
through it_. (Worked example: refusing a short `am dispatch` on argument COUNT
would have broken methods that fill in their own defaults, because `fn.length`
stops at the first defaulted parameter. The line moved to "the call stated no
argument list at all" — which still catches the reported bug and breaks nobody.)

**How a capability ships now that a signature cannot change.** As a new door. A
new route, a new flag, a new optional field, an internal type the public one
does not mention. What `check:api` can PROVE breaks no caller it reads as
additive: an overload added behind the unchanged first one, a parameter that
accepts a strict superset of what it did, a parameter that may now be left out.
Adding an optional trailing parameter is not in that list: every call still
compiles, but a caller that passes the function as a callback (`ids.map(f)`)
would start feeding it an argument, so it is refused until a reviewed entry
names the symbol and why.

## Experimental surface

One API: the Peer API (`peer`, `Peer*`, `emitChunk`, `ResolvePeerFn`) is tagged
`@experimental` and stays so through maintenance ([support](support.md)). Every
other exported symbol — including the `aio/state-core` entry, the `aio/sync`
engine internals, and `useTimeTravel` — is tested and covered by this policy.
(Older `@experimental` tags graduated by test coverage, never by silent
stabilization.)
