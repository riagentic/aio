#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run
// api-snapshot.ts — mechanical no-accidental-breaking gate (roadmap A2).
//
// Snapshots the public API surface of every deno.json export entry via
// `deno doc --json`, normalized to a compact, reviewable JSON file:
// per symbol: name, kind, @experimental flag, a SHA-256 digest of the
// normalized declarations (params, return types, type params, members) —
// so *any* signature change flips the digest, not just adds/removes — and
// per-MEMBER digests, which are what let the gate tell an added optional
// config key (additive) from a renamed one (breaking). Without them both
// printed "signature changed / BREAKING", so the alarm was usually noise and
// the way past it — regenerating — is the one move that erases the record.
//
// From the first beta the surface is frozen for the whole 1.x line, and `update:api`
// refuses to absorb a breaking diff without `--allow-break="<why>"`.
//
// Rules enforced beyond the diff:
// - symbols tagged `@internal` are excluded from the surface;
// - a `_`-prefixed export that is NOT tagged `@internal` fails the gate
//   (audit rule: `_` names are never public surface).
//
// Usage:
//   deno task update:api   — regenerate docs/api-snapshot.json (deliberate)
//   deno task check:api    — diff current surface vs snapshot; exit 1 on drift

import {
  BUILD_BOOL_FLAGS,
  BUILD_VALUE_FLAGS,
  FLEET_BOOL_FLAGS,
  FLEET_VALUE_FLAGS,
  SHIP_BOOL_FLAGS,
  SHIP_VALUE_FLAGS,
} from "../src/build/build-flags.ts";
import { HELP_TEXT } from "../src/am/am-help-text.ts";
import { AIO_RUNTIME_FLAG_SPECS } from "../src/diagnostics/runtime-flags.ts";

const SNAPSHOT_PATH = new URL("../docs/api-snapshot.json", import.meta.url);
const ROOT = new URL("../", import.meta.url);

/** The synthetic entry holding the COMMAND-LINE surface.
 *
 *  A flag spelling is a promise exactly like an exported symbol: an app's
 *  `deno.json` tasks, a Dockerfile, a systemd unit and a CI job all name
 *  flags, and none of them type-check. `deno doc` cannot see any of it, so
 *  before this entry existed the only guard was a test asserting each flag was
 *  DOCUMENTED — which stays green when a flag is renamed in both places at
 *  once. Snapshotting the spellings puts them under the same additive-only
 *  policy, and under the same beta freeze, as the types. */
const CLI_ENTRY = "(cli)";

export type SymbolEntry = {
  kind: string;
  /** Digest of the normalized declaration, or {@link UNPINNED} when `deno doc`
   *  describes the symbol as an opaque const and no alias target explains it. */
  sig: string;
  experimental?: true;
  /** This symbol IS another one under a second name: it carries that
   *  symbol's signature, so the two can never drift apart silently. */
  alias?: string;
  /** Per-MEMBER digests, when the declaration has members that can be named
   *  one by one: an object type's properties, an interface's or class's
   *  members, a function's parameters (keyed by POSITION, since TypeScript
   *  binds them positionally and a rename is not a break) and its return.
   *
   *  Without this the gate held one digest for the whole declaration, so
   *  ADDING an optional config key and RENAMING one produced the identical
   *  verdict — "signature changed", BREAKING. Every routine addition made the
   *  gate cry wolf, and the only way past it was `update:api`, which erases
   *  the record of what changed. A freeze that beta has to hold until 1.0
   *  cannot rest on an instrument whose alarm is usually noise.
   *
   *  Value is `"opt:<digest>"` or `"req:<digest>"` — optionality is part of
   *  the promise, not part of the type. */
  members?: Record<string, string>;
  /** One digest per DECLARATION, in source order — recorded only for an
   *  overloaded symbol (a single declaration is already `sig`).
   *
   *  It exists for one provable rule: an overload set whose FIRST signature is
   *  byte-identical to the previous single signature cannot break a caller.
   *  The old signature is still there, so every call that resolved still
   *  resolves — that is not a judgement about "probably compatible", it is the
   *  language's overload resolution. Without this the gate held ONE digest for
   *  the whole set, so ADDING an overload beside an untouched one and REPLACING
   *  the only one produced the identical verdict, and adding an overload is the
   *  main additive move a frozen surface has left. */
  sigs?: string[];
  /** IN MEMORY ONLY, never written to the snapshot: the `sig` this very
   *  declaration would have had with its `async` / `*` modifiers set any other
   *  way — computed only for a single function declaration whose return type
   *  is DECLARED (without an annotation the modifier IS the return type). A
   *  match proves a change is modifier-only; it does NOT prove it harmless —
   *  modifiers move when a throw or a side effect happens. That takes a
   *  reviewed entry too: see {@linkcode modifierOnly}. */
  modifierAlts?: string[];
};
/** One line of API drift, and whether it BREAKS a caller.
 *
 *  The gate used to print every change with one verdict — "regenerate, review,
 *  commit" — so a removed export and a new one read identically, and the
 *  additive-only policy (the post-alpha70 insurance, and the standing rule
 *  that a compat break needs explicit approval) rested on a human spotting
 *  which lines were which in an undifferentiated list. */
type ApiChange = { line: string; breaking: boolean; experimental: boolean };
type EntrySnapshot = {
  experimental?: true;
  symbols: Record<string, SymbolEntry>;
};
export type Snapshot = {
  $comment: string;
  entries: Record<string, EntrySnapshot>;
};

// ── Normalization ────────────────────────────────────────────────────

/** The `sig` digest formula, over one symbol's declarations. */
export function sigOf(
  decls: readonly Record<string, unknown>[],
): Promise<string> {
  return sha256Hex(
    JSON.stringify(normalize(decls.map((d) => ({ kind: d.kind, def: d.def })))),
  );
}

/** The `sig` a single function declaration would have with its `async` / `*`
 *  modifiers set each other way — only when its return type is DECLARED
 *  (see `SymbolEntry.modifierAlts`); otherwise none. `deno doc` omits a false
 *  flag, so "absent" and "true" are the two spellings of each. */
export async function modifierAlternates(
  decls: readonly Record<string, unknown>[],
): Promise<string[]> {
  if (decls.length !== 1 || decls[0]!.kind !== "function") return [];
  const def = decls[0]!.def as Record<string, unknown> | undefined;
  if (!def || def.returnType === undefined || def.returnType === null) {
    return [];
  }
  const { isAsync: _a, isGenerator: _g, ...rest } = def;
  const out: string[] = [];
  for (const isAsync of [false, true]) {
    for (const isGenerator of [false, true]) {
      if (!!def.isAsync === isAsync && !!def.isGenerator === isGenerator) {
        continue; // this declaration as it is: that is `sig`
      }
      out.push(
        await sigOf([{
          kind: decls[0]!.kind,
          def: {
            ...rest,
            ...(isAsync ? { isAsync: true } : {}),
            ...(isGenerator ? { isGenerator: true } : {}),
          },
        }]),
      );
    }
  }
  return out;
}

/** Modifier-only changes a PERSON reviewed. A changed `async` / `*` modifier
 *  can be felt even when the declared type is identical — `async` → plain
 *  moves a throw from the returned promise to the call; `function*` → plain
 *  runs the body's side effects at the call instead of the first `next()` — so
 *  the gate never infers "harmless" from the digests alone. Each entry names
 *  both digests exactly: any further change to the symbol is judged afresh. */
export type ReviewedModifierChange = {
  entry: string;
  symbol: string;
  oldSig: string;
  newSig: string;
  reason: string;
};

export const MODIFIER_REVIEWED: readonly ReviewedModifierChange[] = [
  {
    entry: "./air",
    symbol: "renderToStream",
    oldSig: "986230b1b096f5ee",
    newSig: "e75779b73fb37413",
    reason: "async function* → a plain function returning the generator, so " +
      "the request's route is taken at the call. Nothing is thrown " +
      "at the call: every set-up error is rethrown from the first next() " +
      "(_failedStream); nesting and the key are still settled at the first " +
      "pull. A route set after the call IN THE CALL'S TURN still renders, " +
      "unless a render set up since in that turn took another route; one " +
      "set after a later await does not, and is reported at the first " +
      "pull. Create-stream, set-route, renderToString(shell) in one step " +
      "keeps the call's route unreported (indistinguishable from two " +
      "correct requests; listed in the upgrade guide) — pinned by " +
      "tests/air-ssr-soak.test.ts, " +
      "tests/air-ssr-stream-1-0-9-compat.test.ts and " +
      "tests/air-ssr-concurrent-render-state.test.ts.",
  },
];

/** The committed declaration differs from the current one ONLY in its
 *  `async` / `*` modifiers (same parameters, same DECLARED return type — both
 *  are inside the digest), AND a person reviewed exactly this change: an
 *  entry in `reviewed` names this symbol and both digests. Anything else is
 *  judged as before. */
export function modifierOnly(
  entry: string,
  name: string,
  a: SymbolEntry,
  b: SymbolEntry,
  reviewed: readonly ReviewedModifierChange[] = MODIFIER_REVIEWED,
): boolean {
  if (a.kind !== b.kind || a.sigs?.slice(1).length || b.sigs?.slice(1).length) {
    return false;
  }
  if (!b.modifierAlts?.includes(a.sig)) return false;
  return reviewed.some((r) =>
    r.entry === entry && r.symbol === name && r.oldSig === a.sig &&
    r.newSig === b.sig
  );
}

/** A declaration's `def` without `hasBody` — see the `sigs` comment. */
function _withoutBody(def: unknown): unknown {
  if (!def || typeof def !== "object") return def;
  const { hasBody: _drop, ...rest } = def as Record<string, unknown>;
  return rest;
}

/** ANSI SGR escapes, which `deno doc --json` embeds in `repr` strings when it
 *  believes it is writing to a terminal. Stripped from every string that
 *  reaches a digest: `NO_COLOR` on the spawn above is the fix, and this is the
 *  belt beside it — the failure it prevents (a snapshot that only matches in
 *  the terminal it was generated in) is silent, cross-context, and was read as
 *  a compat break. */
// deno-lint-ignore no-control-regex -- ESC and the CSI range are the point
const ANSI_RE = /\u001b\[[0-9;]*m/g;

/** Recursively strip machine/doc-text noise so digests are stable. */
function normalize(value: unknown): unknown {
  if (typeof value === "string") return value.replace(ANSI_RE, "");
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (
      const key of Object.keys(value as Record<string, unknown>).sort()
    ) {
      // location: absolute file paths + line/col churn; jsDoc: prose churn.
      if (key === "location" || key === "jsDoc") continue;
      out[key] = normalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

// deno-lint-ignore no-explicit-any
type DocDeclaration = Record<string, any>;
// deno-lint-ignore no-explicit-any
type DocSymbol =
  & { name: string; declarations: DocDeclaration[] }
  & Record<
    string,
    // deno-lint-ignore no-explicit-any
    any
  >;

function hasTag(decl: DocDeclaration, tag: string): boolean {
  const tags = decl.jsDoc?.tags as { kind: string }[] | undefined;
  return tags?.some((t) => t.kind === tag) ?? false;
}

/** `@served` — a type the FRAMEWORK constructs and an app only calls (a
 *  method draft, the app handle). `deno doc` has no such tag, so it arrives
 *  as `{ kind: "unsupported", value: "@served …" }` — measured, which is why
 *  this reads the value and not the kind. */
function hasServedTag(decl: DocDeclaration): boolean {
  const tags = decl.jsDoc?.tags as
    | { kind: string; value?: unknown }[]
    | undefined;
  return tags?.some((t) =>
    t.kind === "unsupported" && typeof t.value === "string" &&
    /^@served\b/.test(t.value)
  ) ?? false;
}

/** The digest a symbol carries when nothing about it can be pinned.
 *
 *  `deno doc` describes some `export const` declarations as bare
 *  `{"kind":"const"}` — no type, no value. Digesting THAT produced one
 *  identical hash for every such symbol (`1588a0f075829371`, shared by ten
 *  public exports), which reads in the snapshot exactly like a real
 *  signature: `jsxs` looked pinned for a year while a change to `jsx()`'s
 *  signature could not have been caught through it. A marker that says
 *  "unpinned" cannot be mistaken for one that says "unchanged". */
const UNPINNED = "unpinned";

/** The hash the OLD code produced for that same "nothing to describe" state.
 *  Every opaque symbol shared it, so a snapshot committed before this marker
 *  existed carries it — and a symbol moving from that hash to a real
 *  signature is the gate gaining sight, not a caller-visible break. */
const LEGACY_UNPINNED_SIG = "1588a0f075829371";

/** Does `sig` mean "this symbol was never pinned"? */
export function isUnpinnedSig(sig: string): boolean {
  return sig === UNPINNED || sig === LEGACY_UNPINNED_SIG;
}

/** Did `deno doc` describe this symbol at all? An opaque declaration is a
 *  `variable` whose `def` carries nothing but its own `kind`. */
function isOpaque(decls: DocDeclaration[]): boolean {
  return decls.length > 0 && decls.every((d) => {
    if (d.kind !== "variable") return false;
    const def = (d.def ?? {}) as Record<string, unknown>;
    return Object.keys(def).filter((k) => k !== "kind").length === 0;
  });
}

/** `export const jsxs = jsx;` → `"jsx"`. Null when the initializer is not a
 *  bare identifier (a real value — `Fragment = Symbol(…)` — is not an alias).
 *
 *  An ALIAS is the same function under a second name, so it must carry the
 *  same signature and change with it. Which shape `deno doc` reports for one
 *  has already flipped once between deno versions (2.9.6 started emitting the
 *  target's full declarations where earlier versions emitted an opaque
 *  const), so the snapshot resolves it itself rather than inheriting that
 *  churn as a "BREAKING" surface change. */
export function aliasTarget(source: string, name: string): string | null {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(
    `(?:^|\\n)\\s*(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*(?::[^=\\n]+)?=\\s*([A-Za-z_$][\\w$]*)\\s*;`,
  ).exec(source);
  return m ? m[1]! : null;
}

/** The file a symbol is declared in, or null. */
function declFile(decls: DocDeclaration[]): string | null {
  for (const d of decls) {
    const f = (d.location as { filename?: string } | undefined)?.filename;
    if (typeof f === "string" && f.startsWith("file://")) return f;
  }
  return null;
}

/** The digest of one member, with its own name and optionality removed —
 *  those are carried by the map KEY and the `opt:`/`req:` prefix, so a member
 *  that merely became optional does not read as a changed type. */
async function memberDigest(member: DocDeclaration): Promise<string> {
  const { name: _n, optional: _o, ...rest } = member as Record<string, unknown>;
  return await sha256Hex(JSON.stringify(normalize(rest)));
}

/** A short, human label for one type — what the diff line shows. Equality is
 *  decided by the digest beside it, never by this. */
function typeLabel(t: DocDeclaration | undefined): string {
  if (!t) return "?";
  const v = t.value as Record<string, unknown> | string | undefined;
  const raw = t.kind === "literal" && v && typeof v === "object"
    ? JSON.stringify((v as { string?: string }).string ?? v)
    : typeof t.repr === "string" && t.repr !== ""
    ? t.repr
    : String(t.kind ?? "?");
  // `~` and `+` are the part separators; a label must not carry them.
  return raw.replace(/[~+]/g, " ").slice(0, 32);
}

/** The branches of a union, or the type itself as a single branch.
 *
 *  A PARAMETER that gains a branch accepts strictly more than it did, so every
 *  existing call still type-checks — the one "signature changed" that is
 *  genuinely additive, and the one a config option grows by constantly
 *  (`theme: string` becoming `string | Theme`). Without this the gate reported
 *  it as BREAKING, and the only way past a failing gate is `update:api`, which
 *  erases the record. Each part is `<digest>~<label>`: compared by digest,
 *  printed by label. */
async function unionParts(
  t: DocDeclaration | undefined,
  wrap = "",
): Promise<string[]> {
  // A REST parameter's type is an array; what it accepts is the element. So
  // `...more: A[]` growing to `...more: (A | B)[]` reads as the widening it
  // is, instead of as one opaque part replaced by another.
  // `(A | B)[]` arrives as array → parenthesized → union. The parentheses are
  // spelling; the ARRAY is type, and every part carries it (`[]<digest>`):
  // without the mark `x: A[]` becoming `x: A | B` read as "widened", and a
  // caller passing an array no longer compiles.
  if (t?.kind === "parenthesized") {
    return unionParts(t.value as DocDeclaration | undefined, wrap);
  }
  if (t?.kind === "array") {
    return unionParts(t.value as DocDeclaration | undefined, `${wrap}[]`);
  }
  // A branch in parentheses is the branch: `A` growing to `(A) | B` — how a
  // function type must be written inside a union — keeps `A`'s digest.
  const bare = (b: DocDeclaration): DocDeclaration[] =>
    b?.kind === "parenthesized"
      ? bare(b.value as DocDeclaration)
      : b?.kind === "union" && Array.isArray(b.value)
      ? (b.value as DocDeclaration[]).flatMap(bare)
      : [b];
  const parts = await Promise.all(
    (t ? bare(t) : []).map(async (b) =>
      `${wrap}${await sha256Hex(JSON.stringify(normalize(b)))}~${typeLabel(b)}`
    ),
  );
  return parts.sort();
}

/** The object-ish members of a `tsType`, following intersections (an
 *  `A & B` config type is its parts' keys) but NOT unions — one branch of a
 *  union does not promise the other's keys, so a union stays whole-digest. */
/** Test seam: `objectMembers` is the half that reads `deno doc`'s shape, and
 *  the shape is the thing that was wrong twice. Exported so a test can pin it
 *  against the real emitted JSON instead of against a whole snapshot diff. */
export const _objectMembersForTest = (t: unknown): DocDeclaration[] =>
  objectMembers(t as DocDeclaration | undefined);
/** Test seam: the member map for one symbol's declarations, as `deno doc`
 *  emitted them — so the `@served` rule is pinned against the real shape. */
export const _extractMembersForTest = (
  decls: unknown[],
): Promise<Record<string, string> | undefined> =>
  extractMembers(decls as DocDeclaration[]);

function objectMembers(tsType: DocDeclaration | undefined): DocDeclaration[] {
  if (!tsType) return [];
  if (tsType.kind === "typeLiteral") {
    // PROPERTIES AND METHODS. `deno doc` puts `settle(): Promise<void>` under
    // `methods` and `html: () => string` under `properties`, and reading only
    // the first list meant a type alias written in method syntax produced an
    // EMPTY member map — which `extractMembers` turns into "no members I can
    // name", which falls back to the blunt whole-symbol verdict. So every
    // change to such a type read as BREAKING, including adding an optional
    // member, the one change that provably breaks nobody. `TestUI` is written
    // that way, and so is most of the surface's object-shaped API.
    const v = tsType.value ?? {};
    return [
      ...((v.properties as DocDeclaration[] | undefined) ?? []),
      ...((v.methods as DocDeclaration[] | undefined) ?? []),
    ];
  }
  if (tsType.kind === "intersection" || tsType.kind === "union") {
    // `deno doc` is uniform: every tsType is `{ kind, value }`, and for an
    // intersection `value` IS the array of parts. The old spellings were
    // guesses at a shape nobody had dumped — `intersection` and `types` are
    // never present, so an intersection type read as having NO members. That
    // is not a cosmetic miss: with no member map, `diffMembers` correctly
    // refuses to guess and the blunt whole-symbol verdict applies, so adding
    // an OPTIONAL member — the one change that provably breaks nobody, and
    // which this file already has a rule for — was reported as BREAKING.
    // `TestUI` is such a type, and so is most object-shaped public API.
    const parts = (Array.isArray(tsType.value)
      ? tsType.value
      : (tsType.intersection ?? tsType.types)) as DocDeclaration[] | undefined;
    if (!parts) {
      return [];
    }
    return parts.flatMap(objectMembers);
  }
  return [];
}

/** A function-half key of a member map: `param<N>`, `return`, `typeParams`. */
const PARAM_KEY = /^(?:param\d+|return|typeParams)$/;

/** Per-member digests for one symbol, or `undefined` when its shape has no
 *  members the gate can name — a union, a mapped type, a bare alias. Those
 *  keep the whole-declaration digest and its blunt verdict, which is correct:
 *  nothing there can be pointed at as "the part that was added".
 *
 *  Overloaded functions are deliberately excluded: a change could belong to
 *  any overload, so naming one would be a guess. */
async function extractMembers(
  decls: DocDeclaration[],
): Promise<Record<string, string> | undefined> {
  // A function MERGED WITH A NAMESPACE (`blocking` + `blocking.cancel`) is one
  // function and a set of named members, and is read as both: the function
  // half exactly as a lone function, each namespace member under its own name
  // as one digest. Without this the pair had no member map, so widening one
  // parameter of the function read as a reshape of the whole symbol. A
  // namespace member is recorded `opt:` because ADDING one breaks nobody;
  // removing or changing one is reported like any other member. A LONE
  // namespace (`JSX`) is read the same way: its members, each one digest.
  const ns = decls.length === 2
    ? decls.find((d) => d.kind === "namespace")
    : decls[0]?.kind === "namespace"
    ? decls[0]
    : undefined;
  const fnDecl = ns ? decls.find((d) => d.kind === "function") : undefined;
  if (decls.length !== 1 && !(ns && fnDecl)) return undefined;
  const decl = fnDecl ?? decls[0]!;
  const def = (decl.def ?? {}) as DocDeclaration;
  const out: Record<string, string> = {};
  for (const el of (ns?.def?.elements as DocDeclaration[] | undefined) ?? []) {
    // A member named like a function-half key cannot share the map.
    if (typeof el?.name !== "string" || PARAM_KEY.test(el.name)) {
      return undefined;
    }
    out[el.name] = `opt:${await sigOf(
      (el.declarations as DocDeclaration[] | undefined) ?? [],
    )}`;
  }
  const put = async (
    key: string,
    optional: boolean,
    member: DocDeclaration,
  ): Promise<void> => {
    out[key] = `${optional ? "opt" : "req"}:${await memberDigest(member)}`;
  };

  if (decl.kind === "namespace") return out;
  if (decl.kind === "function") {
    const params = (def.params as DocDeclaration[] | undefined) ?? [];
    for (let i = 0; i < params.length; i++) {
      const p = params[i]!;
      // A rest param can always absorb more, so it is never "required".
      await put(`param${i}`, !!p.optional || p.kind === "rest", p);
      const parts = await unionParts(p.tsType as DocDeclaration | undefined);
      out[`param${i}`] += `|${parts.join("+")}`;
    }
    await put("return", false, { tsType: def.returnType });
    // A type parameter list is part of the call signature.
    if (def.typeParams) await put("typeParams", false, { t: def.typeParams });
    return out;
  }

  const props: DocDeclaration[] = [];
  if (decl.kind === "interface" || decl.kind === "class") {
    props.push(
      ...((def.properties as DocDeclaration[] | undefined) ?? []),
      ...((def.methods as DocDeclaration[] | undefined) ?? []),
    );
    if (def.constructors) {
      await put("constructor", false, { c: def.constructors });
    }
    if (def.extends) await put("extends", false, { e: def.extends });
  } else if (decl.kind === "typeAlias" || decl.kind === "variable") {
    props.push(...objectMembers(def.tsType as DocDeclaration | undefined));
    if (props.length === 0) return undefined;
    if (decl.kind === "typeAlias" && def.typeParams) {
      await put("typeParams", false, { t: def.typeParams });
    }
  } else {
    return undefined;
  }

  const served = hasServedTag(decl);
  for (const m of props) {
    if (typeof m?.name !== "string") continue;
    // A FUNCTION-TYPED property of a `@served` type is broken into its
    // parameters and return exactly as a top-level function is, so a
    // parameter that WIDENS reads as the addition it is.
    //
    // Only `@served`, deliberately. A property's function type is
    // contravariant in its parameters: widening one is additive for every
    // CALLER and breaking for an IMPLEMENTOR — an app that writes the
    // function itself, as it does for every config callback. The tag is the
    // framework's word that nothing outside it implements the type, which is
    // the one fact that makes the widening provable; without it the whole-
    // member digest and its blunt verdict stay, correctly.
    const fnT = m.tsType as DocDeclaration | undefined;
    const fn = served && fnT?.kind === "fnOrConstructor"
      ? fnT.value as {
        constructor?: boolean;
        params?: DocDeclaration[];
        tsType?: DocDeclaration;
      }
      : null;
    if (fn && !fn.constructor) {
      out[m.name] = `${m.optional ? "opt" : "req"}:fn`;
      const params = fn.params ?? [];
      for (let i = 0; i < params.length; i++) {
        const p = params[i]!;
        await put(
          `${m.name}.param${i}`,
          !!p.optional || p.kind === "rest",
          p,
        );
        const parts = await unionParts(p.tsType as DocDeclaration | undefined);
        out[`${m.name}.param${i}`] += `|${parts.join("+")}`;
      }
      await put(`${m.name}.return`, false, { tsType: fn.tsType });
      continue;
    }
    // ONE LEVEL DOWN, for a member whose type is an inline object literal.
    //
    // Same reasoning as the per-member digests themselves, one level deeper:
    // without this, a whole-declaration digest for `expect: { state, status,
    // … }` meant that ADDING an optional assertion to it and RENAMING one
    // produced the identical verdict — "type changed", BREAKING. That made
    // every routine addition to a nested config or assertion object look like
    // a break, which is precisely the noise this file's own header says the
    // member digests exist to remove.
    //
    // The parent keeps a key so its PRESENCE and optionality stay tracked;
    // its shape moves into `parent.child` entries, so an added optional child
    // reads as additive, and a removed or reshaped one still reads as
    // breaking. Only one level: two would start naming positions inside
    // deeply generic types where "the part that changed" stops being a thing
    // a reader can act on.
    const nested = objectMembers(m.tsType as DocDeclaration | undefined);
    if (nested.length > 0) {
      out[m.name] = `${m.optional ? "opt" : "req"}:object`;
      for (const nm of nested) {
        if (typeof nm?.name !== "string") continue;
        await put(`${m.name}.${nm.name}`, !!nm.optional, nm);
      }
      continue;
    }
    await put(m.name, !!m.optional, m);
  }
  return out;
}

// ── Surface extraction ───────────────────────────────────────────────

/** One `deno doc --json` run, as raw text. */
async function docOnce(path: string): Promise<string> {
  const cmd = new Deno.Command(Deno.execPath(), {
    args: ["doc", "--json", path],
    cwd: ROOT.pathname,
    // NO_COLOR, because `deno doc --json` puts ANSI ESCAPES INSIDE the JSON.
    // A type whose `repr` interpolates comes back as
    //   "${\u001b[38;5;12mPrefix\u001b[0m}:${\u001b[0m…K…}"
    // and as "${Prefix}:${K}" under NO_COLOR. Measured, not assumed: it
    // colours UNCONDITIONALLY — piped stdout, cleared environment, no TTY
    // anywhere — and NO_COLOR is the only switch that stops it. The digest is
    // taken over that string, so the SAME unchanged tree hashed two ways:
    // green in a shell, red under `check:release` and red in CI, reported as
    // BREAKING against four type aliases nobody had touched.
    // Merged with the inherited environment (Deno.Command does not clear it
    // unless asked), so this needs no --allow-env of its own.
    env: { NO_COLOR: "1" },
    stdout: "piped",
    stderr: "piped",
  });
  const { code, stdout, stderr } = await cmd.output();
  if (code !== 0) {
    throw new Error(
      `deno doc --json ${path} failed:\n${new TextDecoder().decode(stderr)}`,
    );
  }
  return new TextDecoder().decode(stdout);
}

/**
 * The doc graph for one entry — READ TWICE, and refused if the two readings
 * disagree.
 *
 * VERIFY THE INSTRUMENT. This gate's whole job is to answer "did the public
 * surface move?", and it answers by reading the surface once and comparing to a
 * file. If the READING is unstable, a stable file plus an unstable reading is
 * indistinguishable from a real break — and that is not hypothetical: cutting
 * v1.0.0-beta, `check:api` reported three type aliases and one member of
 * `src/state/` as BREAKING inside `check:release`, reproducibly, while ~20
 * runs in every other shape were green and four consecutive regenerations were
 * byte-identical. Nothing in the tree had moved.
 *
 * Two identical readings is cheap (`deno doc` is ~1s per entry) and it converts
 * that failure mode from "the surface broke" — the most alarming thing this
 * gate can say, at the moment somebody is cutting a release — into a named,
 * accurate "I could not read it reliably". A gate that cannot tell those apart
 * is a gate whose alarm nobody can act on, which is the defect this whole
 * release is about.
 *
 * Deliberately NOT a retry-until-they-agree loop: two readings that disagree
 * mean the instrument is unreliable RIGHT NOW, and quietly taking the third
 * answer would hide exactly the condition worth knowing about.
 */
async function docEntry(
  path: string,
): Promise<{ moduleDoc?: DocDeclaration; symbols: DocSymbol[] }> {
  const first = await docOnce(path);
  const second = await docOnce(path);
  if (first !== second) {
    throw new Error(
      `deno doc --json ${path} returned two DIFFERENT readings of the same ` +
        `tree (${first.length} vs ${second.length} bytes).\n` +
        `  The surface has not moved — the instrument is unstable, and a\n` +
        `  verdict from it would be a guess. Re-run; if it persists, the tree\n` +
        `  is being written while the gate reads it, or deno doc is degrading\n` +
        `  under load (see the known gap in todo.md).`,
    );
  }
  const stdout = new TextEncoder().encode(first);
  const parsed = JSON.parse(new TextDecoder().decode(stdout)) as {
    nodes: Record<
      string,
      { module_doc?: DocDeclaration; symbols: DocSymbol[] }
    >;
  };
  const mod = Object.values(parsed.nodes)[0];
  if (!mod) throw new Error(`deno doc --json ${path}: no module node`);
  return { moduleDoc: mod.module_doc, symbols: mod.symbols ?? [] };
}

async function buildSnapshot(): Promise<{
  snapshot: Snapshot;
  violations: string[];
}> {
  const denoJson = JSON.parse(
    await Deno.readTextFile(new URL("deno.json", ROOT)),
  ) as { exports: Record<string, string> };

  const violations: string[] = [];
  const entries: Record<string, EntrySnapshot> = {};

  for (const [entry, path] of Object.entries(denoJson.exports).sort()) {
    const { moduleDoc, symbols } = await docEntry(path);
    const moduleTags = (moduleDoc?.tags as { kind: string }[] | undefined) ??
      [];
    const entryExperimental = moduleTags.some((t) => t.kind === "experimental");

    const symbolEntries: Record<string, SymbolEntry> = {};
    /** [name, declaring file] for every symbol `deno doc` could not describe
     *  — resolved against their alias targets in a second pass below. */
    const opaqueSymbols: [string, string][] = [];
    for (const sym of symbols) {
      const decls = sym.declarations ?? [];
      // `deno doc` also emits NON-exported local symbols that are merely
      // reachable from an exported type (e.g. a private `interface Common`
      // behind `export interface ButtonProps extends Common`). Those are not
      // importable, so they are not surface — skip symbols whose every
      // declaration is `declarationKind: "private"`. Deliberately NOT
      // `!== "export"`: if a future deno drops the field, nothing matches
      // "private" and the snapshot stays over-inclusive (visible in review)
      // instead of silently emptying the surface.
      if (
        decls.length > 0 &&
        decls.every((d) => d.declarationKind === "private")
      ) {
        continue;
      }
      const internal = decls.some((d) => hasTag(d, "internal"));
      if (internal) {
        continue; // excluded from the public surface by tag
      }
      if (sym.name.startsWith("_")) {
        violations.push(
          `${entry}: export "${sym.name}" is _-prefixed but not tagged @internal`,
        );
        continue;
      }
      const experimental = entryExperimental ||
        decls.some((d) => hasTag(d, "experimental"));
      const kinds = [...new Set(decls.map((d) => d.kind as string))].sort();
      const opaque = isOpaque(decls);
      const sig = opaque ? UNPINNED : await sigOf(decls);
      const modifierAlts = opaque ? [] : await modifierAlternates(decls);
      const members = opaque ? undefined : await extractMembers(decls);
      // Computed with the SAME formula as `sig` on a one-element array, so a
      // single-declaration `sig` and an overload's `sigs[0]` are comparable.
      // Recorded for EVERY symbol, not just an overloaded one, because the
      // rule needs both sides: the committed snapshot is the "before", and a
      // before with no `sigs` can never be recognised as the first element of
      // an after. One regeneration adds them everywhere and changes no `sig`.
      //
      // `hasBody` is stripped here and NOT from `sig`: whether a declaration
      // carries an implementation is invisible to a caller, and it FLIPS the
      // moment overloads are introduced — so leaving it in would make "the same
      // signature, now with an overload beside it" hash differently from "the
      // same signature", which is exactly the case this exists to recognise.
      // Stripping it from `sig` too would re-hash 273 existing symbols at once,
      // and a 273-line "BREAKING" diff is where a real change hides.
      const sigs = opaque ? undefined : await Promise.all(
        decls.map((d) =>
          sha256Hex(JSON.stringify(normalize([{
            kind: d.kind,
            def: _withoutBody(d.def),
          }])))
        ),
      );
      symbolEntries[sym.name] = {
        kind: kinds.join("+"),
        sig,
        ...(experimental ? { experimental: true as const } : {}),
        ...(members && Object.keys(members).length ? { members } : {}),
        ...(sigs ? { sigs } : {}),
        ...(modifierAlts.length ? { modifierAlts } : {}),
      };
      if (opaque) {
        const file = declFile(decls);
        if (file) opaqueSymbols.push([sym.name, file]);
      }
    }

    // Second pass: an opaque symbol that is just another symbol under a
    // second name (`export const jsxs = jsx;`) inherits its target's
    // signature, so a change to the target is a change to BOTH. Only within
    // this entry — an alias whose target is not exported here is not surface
    // anyone can compare against.
    const sourceCache = new Map<string, string>();
    for (const [name, file] of opaqueSymbols) {
      let source = sourceCache.get(file);
      if (source === undefined) {
        try {
          source = await Deno.readTextFile(new URL(file));
        } catch {
          source = "";
        }
        sourceCache.set(file, source);
      }
      const target = aliasTarget(source, name);
      const to = target ? symbolEntries[target] : undefined;
      if (!target || !to || to.sig === UNPINNED) continue;
      symbolEntries[name] = {
        ...symbolEntries[name]!,
        kind: to.kind,
        sig: to.sig,
        alias: target,
        ...(to.members ? { members: to.members } : {}),
        ...(to.modifierAlts ? { modifierAlts: to.modifierAlts } : {}),
      };
    }

    entries[entry] = {
      ...(entryExperimental ? { experimental: true as const } : {}),
      symbols: Object.fromEntries(
        Object.entries(symbolEntries).sort(([a], [b]) => a.localeCompare(b)),
      ),
    };
  }

  const cli = cliSurface();
  if (Object.keys(cli).length < 60) {
    // A parse that silently came back short would quietly un-guard the whole
    // command line — the "verify the instrument" rule, applied to the gate.
    violations.push(
      `${CLI_ENTRY}: only ${
        Object.keys(cli).length
      } spellings parsed — the flag tables or \`am help\` changed shape`,
    );
  }
  entries[CLI_ENTRY] = { symbols: cli };

  return {
    snapshot: {
      $comment:
        'Public API surface lock (roadmap A2). Regenerate DELIBERATELY with `deno task update:api` — any diff here is a surface change and must be intentional. sig = digest of the normalized declaration; a changed sig means the symbol\'s signature changed. members = per-member digests (`opt:`/`req:` + hash), so ADDING an optional key reads as additive while removing or reshaping one reads as BREAKING; parameters are keyed by position. From the first beta the surface is frozen for the whole 1.x line and `update:api` REFUSES a breaking diff without `--allow-break="<why>"`.',
      entries,
    },
    violations,
  };
}

// ── Diff ─────────────────────────────────────────────────────────────

/** Split `opt:abc` / `req:abc|<part>+<part>` into its pieces. The parts are
 *  present only for function parameters, where widening is unambiguous. */
function splitMember(
  v: string,
): { optional: boolean; digest: string; parts: string[] } {
  const i = v.indexOf(":");
  const rest = v.slice(i + 1);
  const bar = rest.indexOf("|");
  return {
    optional: v.slice(0, i) === "opt",
    digest: bar === -1 ? rest : rest.slice(0, bar),
    parts: bar === -1 ? [] : rest.slice(bar + 1).split("+").filter(Boolean),
  };
}

/** The label half of `<digest>~<label>`. */
const partLabel = (p: string) => p.slice(p.indexOf("~") + 1);

/** Name the parts of a changed declaration, and say which of them a caller
 *  can actually feel.
 *
 *  ADDING an optional member is the one change that breaks nobody: a caller
 *  passing the old shape still type-checks, and a caller reading the new
 *  shape gets a field it may ignore. Everything else — a removal, a rename
 *  (seen as one removal plus one addition), a changed type, an optional
 *  member becoming required, and a required one becoming optional (a reader
 *  could be relying on it being there) — is a break, and is reported as one.
 *
 *  Parameters are keyed by POSITION, which handles insertion for free: put a
 *  parameter in the middle and every position after it changes type, so the
 *  shift is reported as the several breaks it is. An ADDED position is
 *  therefore always the new last one — verified on `bindCell`, where inserting
 *  an optional second parameter reports two changed positions plus a required
 *  addition, not one harmless append.
 *
 *  Returns `null` when either side has no member map — an older snapshot, a
 *  union, an overload — so the caller falls back to the blunt whole-symbol
 *  verdict rather than guessing. */
/** True when `b` is `a` plus overloads, with `a`'s own signature(s) untouched
 *  and still FIRST.
 *
 *  The one signature change that is provably additive. Overload resolution
 *  tries declarations in order, so a call that resolved against the old
 *  signature still resolves against it — the new ones are only reachable by
 *  arguments the old one rejected. Order matters and is checked: an overload
 *  inserted BEFORE the old one can capture calls that used to go elsewhere,
 *  which is a real break wearing an additive shape. */
export function overloadAdded(a: SymbolEntry, b: SymbolEntry): boolean {
  // BOTH sides must carry them. A committed snapshot from before `sigs`
  // existed cannot be read as "the first of" anything, and guessing there
  // would let a real reshape through as an addition.
  const before = a.sigs, after = b.sigs;
  if (!before || !after) return false;
  if (after.length <= before.length) return false;
  if (a.kind !== b.kind) return false;
  return before.every((d, i) => after[i] === d);
}

/** APPENDED optional parameters a PERSON reviewed — the one accept the gate
 *  cannot prove.
 *
 *  Every existing CALL of `f(a)` still type-checks and behaves the same once
 *  `f` is `f(a, b?)`. A caller that hands `f` to something as a CALLBACK does
 *  not: `ids.map(f)` has always passed `(value, index, array)`, the extra
 *  arguments were dropped, and now `index` arrives as `b` — it compiles (or
 *  stops compiling) and behaves differently. No snapshot can tell whether a
 *  function is used that way, so an appended parameter is refused until an
 *  entry here names the symbol, the new position and why no caller passes it
 *  as a callback. `param` is the member key the gate prints (`param2`, or
 *  `load.param1` under a `@served` type). An entry is spent once the snapshot
 *  is regenerated: the position then exists on both sides.
 *
 *  Not needed for a parameter that WIDENS or goes required → optional: both
 *  leave every position where it was. */
export type AcceptedAppendedParam = {
  entry: string;
  symbol: string;
  param: string;
  reason: string;
};

export const APPENDED_PARAMS_ACCEPTED: readonly AcceptedAppendedParam[] = [];

/** Is `key` a PARAMETER position — of the function itself, or of a
 *  function-typed member of a `@served` type (whose parent says `:fn`)? */
function isParamKey(
  kind: string,
  members: Record<string, string>,
  key: string,
): boolean {
  const m = /^(?:(.+)\.)?param\d+$/.exec(key);
  if (!m) return false;
  return m[1] === undefined
    ? kind === "function" || kind === "function+namespace"
    : /^(?:opt|req):fn$/.test(members[m[1]] ?? "");
}

export function diffMembers(
  entry: string,
  name: string,
  a: SymbolEntry,
  b: SymbolEntry,
  accepted: readonly AcceptedAppendedParam[] = APPENDED_PARAMS_ACCEPTED,
): ApiChange[] | null {
  if (!a.members || !b.members) return null;
  const experimental = !!a.experimental;
  const at = (breaking: boolean, line: string): ApiChange => ({
    line: `${line}`,
    breaking: breaking && !experimental,
    experimental,
  });
  const out: ApiChange[] = [];
  const keys = [
    ...new Set([...Object.keys(a.members), ...Object.keys(b.members)]),
  ].sort();
  // Member keys are DOTTED PATHS (`rect.x` under `rect`). A child of a member
  // that is itself new did not arrive on its own, and reporting it separately
  // produced the gate's worst possible answer: adding ONE optional property
  // whose type is an inline object read as "4 changes a caller can feel —
  // REQUIRED, every existing caller must change". No caller can hold the
  // parent, so no caller can be missing the children. The same on the way out:
  // a removed member takes its subtree with it, and listing each leaf turns
  // one removal into a wall.
  //
  // `set.has(prefix)` is what makes this safe for a key like
  // `[Symbol.asyncDispose]`: `[Symbol` is never itself a member, so it is
  // never mistaken for a parent.
  const addedKeys = new Set(keys.filter((k) => a.members![k] === undefined));
  const goneKeys = new Set(keys.filter((k) => b.members![k] === undefined));
  const underA = (key: string, set: Set<string>): boolean => {
    const parts = key.split(".");
    for (let i = 1; i < parts.length; i++) {
      if (set.has(parts.slice(0, i).join("."))) return true;
    }
    return false;
  };
  for (const key of keys) {
    const va = a.members[key];
    const vb = b.members[key];
    const where = `${entry} › ${name}.${key}`;
    if (va === vb) continue;
    if (va === undefined) {
      if (underA(key, addedKeys)) continue; // came with its parent
      const { optional } = splitMember(vb!);
      // An appended optional PARAMETER is additive only with a reviewed entry
      // (see APPENDED_PARAMS_ACCEPTED): a callback caller can feel it.
      const unreviewed = optional && isParamKey(b.kind, b.members, key) &&
        !accepted.some((r) =>
          r.entry === entry && r.symbol === name && r.param === key &&
          r.reason.trim() !== ""
        );
      out.push(
        unreviewed
          ? at(
            true,
            `+ ${where} added (optional parameter, NOT reviewed — a caller ` +
              `passing ${name} as a callback now feeds it an argument; name ` +
              `it in APPENDED_PARAMS_ACCEPTED, scripts/api-snapshot.ts)`,
          )
          : optional
          ? at(false, `+ ${where} added (optional)`)
          : at(
            true,
            `+ ${where} added (REQUIRED — every existing caller must change)`,
          ),
      );
      continue;
    }
    if (vb === undefined) {
      if (underA(key, goneKeys)) continue; // went with its parent
      out.push(at(true, `- ${where} removed`));
      continue;
    }
    const ma = splitMember(va), mb = splitMember(vb);
    if (ma.digest !== mb.digest) {
      // A parameter that still accepts every form it used to, plus more, is
      // additive: every existing call site still compiles. Only parameters —
      // for a property the same change is additive for something written and
      // breaking for something read, and the snapshot cannot tell which.
      const widened = ma.parts.length > 0 && mb.parts.length > 0 &&
        ma.parts.every((p) => mb.parts.includes(p));
      const added = mb.parts.filter((p) => !ma.parts.includes(p));
      out.push(
        widened
          ? at(
            false,
            // The same alternatives in another order gain nothing to name.
            added.length === 0
              ? `~ ${where} reordered — it accepts the same alternatives`
              : `~ ${where} widened — it now also accepts ${
                added.map(partLabel).join(", ")
              }`,
          )
          : at(true, `~ ${where} type changed`),
      );
    }
    if (ma.optional !== mb.optional) {
      // A PARAMETER that may now be left out still takes every call that
      // passed it, and no position moved. A property is different: a reader
      // could be relying on it being there.
      const relaxed = mb.optional && isParamKey(b.kind, b.members, key) &&
        isParamKey(a.kind, a.members, key);
      out.push(
        relaxed
          ? at(
            false,
            `~ ${where} became optional — every existing call still passes it`,
          )
          : at(
            true,
            `~ ${where} became ${mb.optional ? "OPTIONAL" : "REQUIRED"}`,
          ),
      );
    }
  }
  // The digest moved but no member explains it — the change is in a part the
  // member map does not cover. Say so rather than reporting a clean diff.
  if (out.length === 0) {
    out.push(at(true, `~ ${entry} › ${name} signature changed`));
  }
  return out;
}

export function diffSnapshots(
  committed: Snapshot,
  current: Snapshot,
  reviewed: readonly ReviewedModifierChange[] = MODIFIER_REVIEWED,
  accepted: readonly AcceptedAppendedParam[] = APPENDED_PARAMS_ACCEPTED,
): ApiChange[] {
  const lines: ApiChange[] = [];
  const add = (line: string, breaking: boolean, experimental = false): void => {
    lines.push({ line, breaking, experimental: !!experimental });
  };
  const allEntries = new Set([
    ...Object.keys(committed.entries),
    ...Object.keys(current.entries),
  ]);
  for (const entry of [...allEntries].sort()) {
    const a = committed.entries[entry];
    const b = current.entries[entry];
    if (!a) {
      add(`+ entry ${entry} (new export entry)`, false);
      continue;
    }
    if (!b) {
      add(`- entry ${entry} (export entry removed)`, true);
      continue;
    }
    if (!!a.experimental !== !!b.experimental) {
      // Dropping @experimental is a PROMOTION (the promise gets stronger).
      // Adding it to something that was stable withdraws a promise, which is
      // exactly the thing the additive-only policy exists to catch.
      add(
        `~ entry ${entry}: @experimental ${
          a.experimental ? "removed" : "added"
        }`,
        !a.experimental,
      );
    }
    const names = new Set([
      ...Object.keys(a.symbols),
      ...Object.keys(b.symbols),
    ]);
    for (const name of [...names].sort()) {
      const sa = a.symbols[name];
      const sb = b.symbols[name];
      if (!sa) add(`+ ${entry} › ${name} (${sb!.kind}) added`, false);
      // A symbol the committed snapshot marked @experimental carries no
      // stability promise — removing or reshaping it is the marker working,
      // not a break. That is the whole reason the marker exists.
      else if (!sb) {
        add(
          `- ${entry} › ${name} (${sa.kind}) removed`,
          !sa.experimental,
          sa.experimental,
        );
      } else if (
        // Two spellings of "never pinned" are the same non-promise.
        !(sa.sig === sb.sig ||
          (isUnpinnedSig(sa.sig) && isUnpinnedSig(sb.sig))) ||
        (sa.kind !== sb.kind && !isUnpinnedSig(sa.sig))
      ) {
        // A symbol that was never PINNED cannot have broken: the committed
        // side held no signature to compare against, only a placeholder.
        // Calling that "BREAKING" told the release to get a compat break
        // approved for a symbol whose promise had just been made stronger.
        const wasUnpinned = isUnpinnedSig(sa.sig);
        const nowUnpinned = isUnpinnedSig(sb.sig);
        if (wasUnpinned && !nowUnpinned) {
          add(
            `~ ${entry} › ${name} now carries a real signature${
              sb.alias ? ` (an alias of ${sb.alias})` : ""
            } — it was unpinned`,
            false,
          );
        } else if (nowUnpinned && !wasUnpinned) {
          // The other direction IS a loss: the gate stops watching a symbol
          // it used to watch.
          add(
            `~ ${entry} › ${name} became UNPINNED — deno doc no longer ` +
              `describes it, so the gate can no longer see it change`,
            !sa.experimental,
            sa.experimental,
          );
        } else if (modifierOnly(entry, name, sa, sb, reviewed)) {
          // Same parameters, same DECLARED return type, and a reviewed entry
          // saying why the timing change cannot be felt either.
          add(
            `~ ${entry} › ${name}: async/generator modifier changed — ` +
              `parameters and declared return type identical, reviewed ` +
              `(MODIFIER_REVIEWED)`,
            false,
          );
        } else if (overloadAdded(sa, sb)) {
          // The previous signature is still there, verbatim, as the first
          // overload — so nothing that compiled can stop compiling.
          add(
            `+ ${entry} › ${name} gained ${
              (sb.sigs?.length ?? 1) - (sa.sigs?.length ?? 1)
            } overload(s) — the previous signature is unchanged`,
            false,
          );
        } else {
          const detail = diffMembers(entry, name, sa, sb, accepted);
          if (detail) {
            for (const c of detail) lines.push(c);
          } else {
            add(
              `~ ${entry} › ${name} signature changed${
                sb.alias ? ` (an alias of ${sb.alias})` : ""
              }` +
                // The DIGESTS, because "signature changed" alone is the blunt
                // alarm this file's own header set out to remove. Without them
                // a failure that reproduces in one context and not another —
                // which is exactly how this line got added — leaves nothing to
                // compare but the symbol's name.
                ` [${sa.sig.slice(0, 8)} → ${sb.sig.slice(0, 8)}${
                  sa.sigs || sb.sigs
                    ? `, decls ${sa.sigs?.length ?? 1}→${sb.sigs?.length ?? 1}`
                    : ""
                }]`,
              !sa.experimental,
              sa.experimental,
            );
          }
        }
      } else if (!!sa.experimental !== !!sb.experimental) {
        add(
          `~ ${entry} › ${name}: @experimental ${
            sa.experimental ? "removed" : "added"
          }`,
          !sa.experimental,
        );
      }
    }
  }
  return lines;
}

/** Which promise the current version carries.
 *
 *  Alpha may break with an approval, a registry row and an upgrade guide.
 *  From the FIRST beta the surface is frozen all the way to 1.0 — so a
 *  breaking diff must not be launderable by regenerating the snapshot, which
 *  is the one action a gate failure tempts everybody into. */
export function releaseChannel(version: string): "alpha" | "frozen" {
  return /-alpha/.test(version) ? "alpha" : "frozen";
}

/** The version this repo currently declares. */
async function declaredVersion(): Promise<string> {
  const { version } = JSON.parse(
    await Deno.readTextFile(new URL("deno.json", ROOT)),
  ) as { version?: string };
  return version ?? "";
}

/** The verbs `am help` lists: the first word of each two-space-indented entry
 *  line. Sub-words (`auth users`) belong to their verb; `help` is the help.
 *  ONE parser, shared with the docs gate — a second copy would be a second
 *  decider about what an `am` verb is. */
export function helpEntryVerbs(text: string): string[] {
  const verbs = new Set<string>();
  for (const m of text.matchAll(/^ {2}([a-z][\w-]*)/gm)) verbs.add(m[1]!);
  verbs.delete("help");
  return [...verbs];
}

/** Every command-line spelling a user can type, as snapshot symbols.
 *
 *  `sig` says what KIND of thing the spelling is, so turning a boolean flag
 *  into one that needs a value — which breaks every task line that passes it
 *  bare — reads as a changed signature rather than as nothing at all.
 *  Internal `--__aio-…` flags are the runtime's own and carry no promise. */
export function cliSurface(): Record<string, SymbolEntry> {
  const out: Record<string, SymbolEntry> = {};
  for (const spec of AIO_RUNTIME_FLAG_SPECS) {
    const bare = spec.replace(/=$/, "");
    if (bare.startsWith("--__")) continue;
    out[`aio ${bare}`] = {
      kind: "flag",
      sig: spec.endsWith("=") ? "value" : "bool",
    };
  }
  const buildFlags: [readonly string[], string][] = [
    [BUILD_BOOL_FLAGS, "bool"],
    [FLEET_BOOL_FLAGS, "bool"],
    [SHIP_BOOL_FLAGS, "bool"],
    [BUILD_VALUE_FLAGS, "value"],
    [FLEET_VALUE_FLAGS, "value"],
    [SHIP_VALUE_FLAGS, "value"],
  ];
  for (const [flags, sig] of buildFlags) {
    for (const f of flags) {
      const bare = f.replace(/=$/, "");
      if (bare.startsWith("--__")) continue;
      out[`build ${bare}`] = { kind: "flag", sig };
    }
  }
  for (const verb of helpEntryVerbs(HELP_TEXT)) {
    out[`am ${verb}`] = { kind: "verb", sig: "verb" };
  }
  return Object.fromEntries(
    Object.entries(out).sort(([a], [b]) => a.localeCompare(b)),
  );
}

// ── Main ─────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const check = Deno.args.includes("--check");
  const { snapshot, violations } = await buildSnapshot();

  if (violations.length) {
    console.error("✗ audit-rule violations (fix before snapshotting):");
    for (const v of violations) console.error(`  ${v}`);
    Deno.exit(1);
  }

  // `modifierAlts` are the CURRENT side's alternatives, read by the diff —
  // never part of the record (see `SymbolEntry.modifierAlts`).
  const rendered = JSON.stringify(
    snapshot,
    (k, v) => k === "modifierAlts" ? undefined : v,
    2,
  ) + "\n";

  if (!check) {
    // A regeneration is the one move that ERASES the record of a break, so it
    // is the move the freeze has to guard. From the first beta on, refuse it
    // when the diff breaks a caller unless the person running it says so in
    // words — which then shows up in the commit that carries the reason.
    const version = await declaredVersion();
    if (releaseChannel(version) === "frozen") {
      const reason = Deno.args
        .find((a) => a.startsWith("--allow-break="))
        ?.slice("--allow-break=".length)
        .trim();
      let committedNow: Snapshot | null = null;
      try {
        committedNow = JSON.parse(
          await Deno.readTextFile(SNAPSHOT_PATH),
        ) as Snapshot;
      } catch {
        committedNow = null;
      }
      const breaks = committedNow
        ? diffSnapshots(committedNow, snapshot).filter((c) => c.breaking)
        : [];
      if (breaks.length && !reason) {
        console.error(
          `✗ ${version} is FROZEN — the public surface is promised until 1.0, ` +
            `and this regeneration would quietly absorb ${breaks.length} ` +
            `breaking change${breaks.length === 1 ? "" : "s"}:\n`,
        );
        for (const c of breaks) console.error(`    ${c.line}`);
        console.error(
          "\nMake it additive instead: add the new spelling beside the old " +
            "one and leave the old one working.\nIf the break is genuinely " +
            "unavoidable, it needs a decision, not a regeneration:\n  deno " +
            'task update:api -- --allow-break="<why, in one line>"\nand that ' +
            "line belongs in the commit message, CHANGELOG.md and an upgrade " +
            "guide.",
        );
        Deno.exit(1);
      }
      if (breaks.length && reason) {
        console.error(
          `⚠ ${version} is frozen and this absorbs ${breaks.length} breaking ` +
            `change${
              breaks.length === 1 ? "" : "s"
            }, allowed because: ${reason}`,
        );
        for (const c of breaks) console.error(`    ${c.line}`);
      }
    }
    await Deno.writeTextFile(SNAPSHOT_PATH, rendered);
    const total = Object.values(snapshot.entries)
      .reduce((n, e) => n + Object.keys(e.symbols).length, 0);
    console.log(
      `✓ wrote ${SNAPSHOT_PATH.pathname} — ${
        Object.keys(snapshot.entries).length
      } entries, ${total} public symbols`,
    );
    return;
  }

  let committed: Snapshot;
  try {
    committed = JSON.parse(await Deno.readTextFile(SNAPSHOT_PATH)) as Snapshot;
  } catch {
    console.error(
      `✗ no committed snapshot at ${SNAPSHOT_PATH.pathname} — run \`deno task update:api\` and commit it`,
    );
    Deno.exit(1);
  }

  const diff = diffSnapshots(committed, snapshot);
  if (diff.length) {
    // The COMPUTED surface, on disk, whenever the check fails.
    //
    // A digest pair tells you THAT two readings differ; it cannot tell you
    // which field moved. When a failure reproduces in one context and not
    // another — `check:release` red, every standalone run green — the only
    // way forward is to diff the two readings, and that needs both of them.
    // Written beside the gate logs, never into docs/, so it can never be
    // mistaken for the committed snapshot.
    try {
      await Deno.mkdir(new URL(".aio/", ROOT), { recursive: true });
      await Deno.writeTextFile(
        new URL(".aio/api-computed.json", ROOT),
        JSON.stringify(snapshot, null, 2) + "\n",
      );
      console.error(
        "  (the surface as READ this run: .aio/api-computed.json — diff it " +
          "against docs/api-snapshot.json)\n",
      );
    } catch {
      // aio-ok: the dump is a debugging convenience beside the verdict. A
      // read-only or full disk must not turn a reported drift into a crash
      // that hides which symbols drifted.
    }
    const breaking = diff.filter((c) => c.breaking);
    const additive = diff.filter((c) => !c.breaking);
    console.error(
      `✗ public API surface drifted from the committed snapshot (${diff.length} change${
        diff.length === 1 ? "" : "s"
      }):\n`,
    );
    // Breaking FIRST and named as such. Everything below is additive, which
    // the policy allows; everything here needs a decision from a person.
    if (breaking.length) {
      console.error(
        `  BREAKING — ${breaking.length} change${
          breaking.length === 1 ? "" : "s"
        } a caller can feel:`,
      );
      for (const c of breaking) console.error(`    ${c.line}`);
      console.error("");
    }
    if (additive.length) {
      console.error(
        `  additive — ${additive.length} (the policy allows these):`,
      );
      for (const c of additive) {
        console.error(
          `    ${c.line}${
            c.experimental ? "  [@experimental — no promise]" : ""
          }`,
        );
      }
      console.error("");
    }
    console.error(
      breaking.length
        ? "This removes or reshapes public surface, and aio's surface is " +
          "FROZEN: code that compiles against alpha76 must keep compiling " +
          "against every later alpha, every beta, and 1.0. There is no " +
          "approval path any more — the seven retirements in alpha76 were the " +
          "last, and the removals registry is closed.\n" +
          "So this is not a thing to get signed off; it is a thing to do " +
          "differently. Find the ADDITIVE shape:\n" +
          "  • a capability that would reshape a signature becomes a NEW DOOR " +
          "— a new route, a new flag, an internal type the public one does " +
          "not mention.\n" +
          "  • a value that needs a new spelling gains one; the old spelling " +
          "keeps working, forever.\n" +
          '  • "but this widening is provably source-compatible" is not an ' +
          "exception the gate takes on trust. The shapes it can PROVE are " +
          "already read as additive (an added overload, a parameter that " +
          "accepts more or may be left out); an appended optional parameter " +
          "can be felt by a callback caller and needs a reviewed entry in " +
          "APPENDED_PARAMS_ACCEPTED.\n" +
          "Genuinely nothing to break (nobody can be holding it yet)? Mark " +
          "the symbol `@experimental` and it carries no promise — the " +
          "snapshot tracks that per symbol."
        : "Additive only. Regenerate with `deno task update:api`, review the " +
          "diff, and commit it.",
    );
    Deno.exit(1);
  }
  console.log("✓ public API surface matches the committed snapshot");
}

if (import.meta.main) await main();
