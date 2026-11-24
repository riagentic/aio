// Shared SSR/HTML utilities — used by vdom.ts (renderToString) and ssr-stream.ts (renderToStream).

import type { SsrRender } from "./ssr-render.ts";

export const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The elements whose FIRST newline the HTML parser drops: `<pre>\nabc</pre>`
 *  parses to the text `abc`. The client builds the text node it was given, so
 *  a `<pre>` (or a `<textarea>` value) that starts with a newline lost it in
 *  server markup and got it back on hydration — the block jumped a line, and a
 *  server-only page never showed it. The writers emit one extra newline there
 *  for the parser to eat, as React does. */
const LEADING_NEWLINE_ELEMENTS = new Set(["pre", "textarea", "listing"]);

/** `content` as it must follow `<tag>` so the parser keeps its first newline. */
export function keepLeadingNewline(tag: string, content: string): string {
  return content.charCodeAt(0) === 10 && LEADING_NEWLINE_ELEMENTS.has(tag)
    ? "\n" + content
    : content;
}

/** The two elements whose text content is RAW: the parser reads to the
 *  closing tag and decodes no entities at all. */
export const RAW_TEXT_ELEMENTS = new Set(["script", "style"]);

/** The elements whose content the parser reads as TEXT (raw text, and the
 *  RCDATA `<textarea>`/`<title>`): a comment written there is not a comment.
 *  The `<!---->` a null slot or an empty region holds its place with became
 *  the literal text `<!---->` — a `<textarea>{draft ?? null}</textarea>`
 *  opened showing it, and a `<title>` said it in the tab. Hydration makes
 *  the missing anchors itself (`renderer-hydrate.ts`). */
export const TEXT_CONTENT_ELEMENTS = new Set([
  ...RAW_TEXT_ELEMENTS,
  "textarea",
  "title",
]);

/** A child's markup inside a {@link TEXT_CONTENT_ELEMENTS} element, without
 *  the slot markers. Only ever applied to a NON-raw child's markup, whose
 *  text is escaped — so `<!---->` in it can only be a marker. */
export function dropSlotMarkers(html: string): string {
  return html.replaceAll("<!---->", "");
}

/** Whether `text`, as the content of a `<script>`, leaves the HTML tokenizer
 *  in its "script data double escaped" state — where the element's own
 *  `</script>` no longer ends it, and the script swallows the rest of the page.
 *
 *  The standard's rule, for a text with no `</script` in it (the caller has
 *  refused that already): `<!--` opens the escaped state; there, `<script`
 *  followed by whitespace, `/` or `>` opens the double-escaped one; `-->`
 *  closes either (and may reuse the opener's dashes: `<!-->`). Only where the
 *  text ENDS matters — `<!--<script>-->` is back out and parses fine. */
function endsScriptDoubleEscaped(text: string): boolean {
  const next = /-->|<script[\t\n\f\r />]/gi;
  let state: "data" | "escaped" | "double" = "data";
  for (let i = 0;;) {
    if (state === "data") {
      const at = text.indexOf("<!--", i);
      if (at < 0) return false;
      state = "escaped";
      i = at + 2; // the two dashes may already be the closer's
      continue;
    }
    next.lastIndex = i;
    const m = next.exec(text);
    if (!m) return state === "double";
    state = m[0] === "-->" ? "data" : "double";
    i = next.lastIndex;
  }
}

/** The text to emit inside a raw-text element.
 *
 *  `text` is the element's WHOLE content — every child joined, a component
 *  child's markup included. The parser reads one run of characters, so a
 *  closing tag split over two children (`"</scr"`, `"ipt>"`) ends the element
 *  as surely as one written whole, and judging child by child let it through.
 *
 *  SSR escaped it like any other child, so a server-rendered
 *  `<style>{".a > .b { color: red }"}</style>` shipped `.a &gt; .b` — a
 *  selector that matches nothing — and a `<script>` comparing `a < b` shipped
 *  `a &lt; b`, which does not parse. The client's `createDom` writes these as
 *  text and gets them right, so the same app behaved one way in the browser
 *  and another on the server: a dev/prod divergence in the direction the
 *  project forbids.
 *
 *  The one thing raw text cannot contain is its own closing tag, because
 *  nothing can escape it — `</style` inside a `<style>` ENDS the element and
 *  the rest of the stylesheet becomes page content. A `<script>` has a second
 *  such shape, see {@linkcode endsScriptDoubleEscaped}. Either is a real
 *  defect in the caller's data, so dev THROWS and names it; production falls
 *  back to escaping, which produces the wrong text but a page that still
 *  parses, rather than markup that breaks out of the element. */
export function rawTextContent(
  tag: string,
  text: string,
  dev: boolean,
  inNoscript = false,
): string {
  // The HTML tokenizer ends raw text at `</` IMMEDIATELY followed by the tag
  // name (any case) and then whitespace, `/` or `>`. `</ script>` is therefore
  // plain text and passes. The character after the name is deliberately not
  // looked at: `</scriptx`, though harmless, stays refused as it always was.
  const msg = new RegExp(`</${tag}`, "i").test(text)
    ? `[aio] <${tag}> content contains a literal "</${tag}", which ` +
      `ends the element — raw text has no escape for it. Split the string ` +
      `(e.g. "<\\/${tag}") or move it out of the ${tag} tag.`
    // Inside a `<noscript>` (any depth) a browser with scripting ON reads the
    // whole noscript as raw text up to `</noscript`, so that ends it too, and
    // what follows is LIVE markup.
    : inNoscript && /<\/noscript/i.test(text)
    ? `[aio] <${tag}> inside <noscript> contains a literal "</noscript", ` +
      `which ends the noscript in a browser with scripting on — what ` +
      `follows runs as markup, and raw text has no escape for it. Split the ` +
      `string (e.g. "<\\/noscript" in a script, "\\3c /noscript" in CSS) or ` +
      `move the ${tag} out of the noscript.`
    : tag === "script" && endsScriptDoubleEscaped(text)
    ? `[aio] <script> content contains "<!--" and then "<script", after ` +
      `which the HTML parser no longer ends the element at its closing tag ` +
      `— the script swallows the rest of the page. Write the first as ` +
      `"<\\!--" or "\\x3C!--" inside a JS string, "\\u003C!--" in JSON.`
    : null;
  if (msg === null) return text;
  if (dev) throw new Error(msg);
  console.error(msg + " Falling back to escaping it.");
  return escapeHtml(text);
}

/** Marks a server-render scope as inside a `<noscript>` (see
 *  {@linkcode rawTextContent}). Lexical, like the rest of the scope, so two
 *  interleaved streams never see each other's. */
const _NOSCRIPT: unique symbol = Symbol("aio.ssrNoscript");

/** @internal The scope the children of `tag` render in: `scope`, marked when
 *  `tag` is a `<noscript>`. */
export function ssrChildScope<S extends ReadonlyMap<symbol, unknown> | null>(
  scope: S,
  tag: string,
): S {
  if (tag !== "noscript" || scope?.has(_NOSCRIPT)) return scope;
  return new Map(scope ?? []).set(_NOSCRIPT, true) as unknown as S;
}

/** @internal Whether `scope` is inside a `<noscript>`. */
export function ssrInNoscript(
  scope: ReadonlyMap<symbol, unknown> | null,
): boolean {
  return scope?.has(_NOSCRIPT) ?? false;
}

// `<` and `>` are escaped too, though a quoted attribute value never needs it
// in normal markup: inside a raw-text parent — `<noscript>` for a browser with
// scripting on, `<noembed>`, `<noframes>`, `<xmp>`, `<iframe>` — the parser
// does not see attributes at all, only text up to `</noscript`. A value
// holding `</noscript><img src=x onerror=…>` ended the element there and
// shipped live markup from app/user data. Escaped, the same bytes are inert in
// both parser modes and decode to the identical attribute value (React does
// the same).
export function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;")
    .replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/'/g, "&#x27;").replace(/`/g, "&#96;")
    .replace(/\n/g, "&#xa;").replace(/\r/g, "&#xd;"); // AIO-277: escape newlines
}

// ── <select value> ────────────────────────────────────────────────────────
//
// `<select>` has NO `value` content attribute — which side of the DOM chose
// the option is expressed by `selected` on the option — so `_propAttr`
// correctly emits nothing for it. Nothing then put `selected` anywhere, and
// the server always shipped the FIRST option: a server-rendered language,
// currency or status picker showed the wrong choice until hydration, and a
// form submitted before hydration (or with JS off) posted it. The
// `<textarea value>` case one line above it in `_NO_ATTR_ON` had already been
// solved; this is the other half of the same idea.
//
// A stack, because SSR is a synchronous depth-first walk and `<optgroup>`
// nests: the innermost open `<select>` is the one an `<option>` belongs to.
//
// PER RENDER, not per module. The stack is held open across the children of
// the select, and in `renderToStream` those children are yielded — so a second
// stream pulled in between pushed ITS select onto the same stack. Measured:
// two interleaved streams of `<select value>` with two options marked BOTH
// options `selected` in the first response. The stack belongs to the render
// that opened it, and {@linkcode SsrRender} is what the writers already carry.
const _stack = (r: SsrRender | null): unknown[] | null => r?.selects ?? null;

/** Open a `<select>` scope if this element is one. Returns whether it did,
 *  which the caller passes back to {@linkcode ssrCloseSelect}. */
export function ssrOpenSelect(
  render: SsrRender | null,
  tag: string,
  value: unknown,
): boolean {
  const stack = _stack(render);
  if (tag !== "select" || !stack) return false;
  stack.push(value);
  return true;
}

/** Close the scope {@linkcode ssrOpenSelect} opened. */
export function ssrCloseSelect(
  render: SsrRender | null,
  opened: boolean,
): void {
  if (opened) _stack(render)?.pop();
}

/** The props to render this element with: an `<option>` inside a `<select>`
 *  whose value it matches gains `selected`.
 *
 *  An explicit `selected` prop always wins — the author said so — and an
 *  option with no `value` of its own is identified by its text, exactly as
 *  the DOM does it. `own` is the option's own value with any SIGNAL already
 *  resolved: this module cannot import the resolver (`signal-binding` imports
 *  this one), and `String(aSignal)` would stringify the function and match
 *  nothing. */
export function ssrOptionProps(
  render: SsrRender | null,
  tag: string,
  props: Record<string, unknown>,
  children: readonly unknown[],
  own: unknown,
): Record<string, unknown> {
  const stack = _stack(render);
  if (tag !== "option" || !stack || stack.length === 0) return props;
  if (props.selected !== undefined) return props;
  const want = stack[stack.length - 1];
  if (want === undefined || want === null) return props;
  const text = own !== undefined ? String(own) : children
    .filter((c) => typeof c === "string" || typeof c === "number")
    .map(String)
    .join("");
  const hit = Array.isArray(want)
    ? want.some((w) => String(w) === text)
    : String(want) === text;
  return hit ? { ...props, selected: true } : props;
}

export function resolveClassName(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.filter(Boolean).join(" ");
  if (typeof v === "object" && v !== null) {
    return Object.entries(v as Record<string, unknown>)
      .filter(([_, val]) => val)
      .map(([key]) => key)
      .join(" ");
  }
  return "";
}

/** A style object KEY → the CSS property name `setProperty` and SSR write.
 *
 *  Two spellings were mangled by the blanket camel→kebab:
 *
 *  - A custom property (`--rowGap`) is CASE-SENSITIVE and is not camelCase
 *    for anything — it is the name. Kebabing it to `--row-gap` declared a
 *    different variable, so `var(--rowGap)` in the stylesheet read nothing.
 *  - `ms` is the one vendor prefix written lower-case in JS (`msTransform`,
 *    as the CSSOM spells it), so it gained no leading dash and shipped
 *    `ms-transform`, a property no browser has. `WebkitX`/`MozX` already came
 *    out right because their capital produces the dash.
 *  - `cssFloat` (the CSSOM's name, which React accepts) became `css-float`,
 *    a property no browser has, so the float silently did nothing. */
export function camelToKebab(s: string): string {
  if (s.startsWith("--")) return s;
  if (s === "cssFloat") return "float";
  const k = s.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
  return k.startsWith("ms-") ? "-" + k : k;
}

// JSX prop names whose DOM ATTRIBUTE name is spelled differently.
//
// Mostly SVG: it is mixed-case, so presentation/text attrs are kebab-case
// (`stop-color`) while structural attrs like `viewBox`/`preserveAspectRatio`
// stay camelCase — a blanket camel→kebab is WRONG. This curated map converts
// only the ones that need it; anything else passes through verbatim.
//
// `htmlFor` is here for the same reason and was the HTML half nobody had
// filled in: it is not a `_DOM_PROPS` entry, so it fell through to
// `setAttribute("htmlFor")` on the client and was emitted verbatim by SSR —
// `htmlfor=` and `htmlFor=`, two spellings of an attribute NO browser reads,
// so every `<label htmlFor>`/control association was silently dead. aio's own
// a11y warning recommends the shape, and `docs/ui/air-lifecycle.md` ships it.
const _ATTR_NAME: Readonly<Record<string, string>> = {
  htmlFor: "for",
  // The two HTML (non-SVG) attributes whose camelCase prop name is
  // HYPHENATED. Missing here, they were emitted verbatim — and an attribute
  // name is case-insensitive but not hyphen-insensitive, so `httpEquiv`
  // parses as `httpequiv` and `acceptCharset` as `acceptcharset`: the refresh
  // never fired, the CSP was never applied, the form encoding was never set,
  // and nothing said so. `useHead` normalized `httpEquiv` for its own
  // `<meta>` tags (481c2751); a key honoured in one surface and dropped in
  // another is the bug, so it is the ONE table that answers.
  httpEquiv: "http-equiv",
  acceptCharset: "accept-charset",
  // `<form nativeSubmit>` opts out of the SPA submit interception
  // (vdom-events.ts reads `data-native-submit` off the element). The prop was
  // promised in that comment and never mapped, so it landed as a
  // `nativesubmit` attribute nothing reads — the form was still intercepted,
  // silently. The `data-native-submit` spelling keeps working unchanged.
  nativeSubmit: "data-native-submit",
  // `tabIndex` on an SVG element. SVG attribute names are CASE-SENSITIVE, so
  // the client's `setAttribute("tabIndex")` made an attribute nothing reads
  // and `<svg role="button" tabIndex={0}>` was unreachable by keyboard — while
  // the server's `tabIndex="0"` is lowercased by the HTML parser and works.
  // On an HTML element both spellings were already the same attribute.
  tabIndex: "tabindex",
  // React's spellings of the NAMESPACED attributes. Written verbatim they made
  // an attribute literally named `xlinkHref`, which nothing reads — the classic
  // sprite icon `<use xlinkHref="#i"/>` rendered blank. Mapped to the prefixed
  // name, `_attrNS` puts them in their namespace like `xlink:href` itself.
  xlinkActuate: "xlink:actuate",
  xlinkArcrole: "xlink:arcrole",
  xlinkHref: "xlink:href",
  xlinkRole: "xlink:role",
  xlinkShow: "xlink:show",
  xlinkTitle: "xlink:title",
  xlinkType: "xlink:type",
  xmlBase: "xml:base",
  xmlLang: "xml:lang",
  xmlSpace: "xml:space",
  stopColor: "stop-color",
  stopOpacity: "stop-opacity",
  strokeWidth: "stroke-width",
  strokeLinecap: "stroke-linecap",
  strokeLinejoin: "stroke-linejoin",
  strokeDasharray: "stroke-dasharray",
  strokeDashoffset: "stroke-dashoffset",
  strokeOpacity: "stroke-opacity",
  strokeMiterlimit: "stroke-miterlimit",
  fillOpacity: "fill-opacity",
  fillRule: "fill-rule",
  clipRule: "clip-rule",
  clipPath: "clip-path",
  floodColor: "flood-color",
  floodOpacity: "flood-opacity",
  fontFamily: "font-family",
  fontSize: "font-size",
  fontWeight: "font-weight",
  fontStyle: "font-style",
  textAnchor: "text-anchor",
  textDecoration: "text-decoration",
  dominantBaseline: "dominant-baseline",
  alignmentBaseline: "alignment-baseline",
  baselineShift: "baseline-shift",
  letterSpacing: "letter-spacing",
  wordSpacing: "word-spacing",
  markerStart: "marker-start",
  markerMid: "marker-mid",
  markerEnd: "marker-end",
  pointerEvents: "pointer-events",
  shapeRendering: "shape-rendering",
  colorInterpolation: "color-interpolation",
  colorInterpolationFilters: "color-interpolation-filters",
  vectorEffect: "vector-effect",
  writingMode: "writing-mode",
  paintOrder: "paint-order",
};

/** Map a JSX prop name to its DOM attribute name — converts the known
 *  camelCase SVG attrs (stopColor → stop-color) so gradients/strokes render
 *  and `htmlFor` → `for`, and leaves everything else (viewBox, data-*, aria-*)
 *  untouched. Shared by the client patcher and both SSR emitters so all render
 *  paths agree: ONE table, no per-path variant. */
export function attrNameOf(k: string): string {
  return _ATTR_NAME[k] ?? k;
}

// CSS properties that accept unitless numeric values — all others get "px" auto-appended
const UNITLESS_CSS = new Set([
  "animationIterationCount",
  "borderImageOutset",
  "borderImageSlice",
  "borderImageWidth",
  "boxFlex",
  "boxFlexGroup",
  "boxOrdinalGroup",
  "columnCount",
  "columns",
  "flex",
  "flexGrow",
  "flexPositive",
  "flexShrink",
  "flexNegative",
  "flexOrder",
  "gridArea",
  "gridRow",
  "gridRowEnd",
  "gridRowSpan",
  "gridRowStart",
  "gridColumn",
  "gridColumnEnd",
  "gridColumnSpan",
  "gridColumnStart",
  "fontWeight",
  "lineClamp",
  "lineHeight",
  "opacity",
  "order",
  "orphans",
  "tabSize",
  "widows",
  "zIndex",
  "zoom",
  "aspectRatio",
  "fillOpacity",
  "floodOpacity",
  "stopOpacity",
  "strokeDasharray",
  "strokeDashoffset",
  "strokeMiterlimit",
  "strokeOpacity",
  "strokeWidth",
  "scale",
]);

/** The unprefixed name a vendor-prefixed key is unitless under, so
 *  `WebkitLineClamp: 2` is `2` like `lineClamp: 2` is, not `2px` (an invalid
 *  declaration the browser drops — the clamp silently did nothing). */
function _unitless(prop: string): boolean {
  if (UNITLESS_CSS.has(prop)) return true;
  const m = /^(?:Webkit|Moz|ms|O)([A-Z])(.*)$/.exec(prop);
  return !!m && UNITLESS_CSS.has(m[1]!.toLowerCase() + m[2]);
}

/** Resolve one style declaration's value — auto-append "px" for properties
 *  that need units.
 *
 *  `""` means "no declaration": the client's `setProperty(name, "")` REMOVES
 *  the property and the SSR writer omits the pair, so both renderers agree.
 *  A BOOLEAN lands there too, as null does. `{ display: hidden && "none" }`
 *  is the ordinary conditional-style shape, and `false` used to stringify to
 *  `"false"` — an invalid value `setProperty` ignores, so the OLD `display:
 *  none` stayed on the element forever once `hidden` turned false, while SSR
 *  shipped `display:false`. `true` is never a CSS value either (React ignores
 *  both), so it is not one here. A custom property (`--gap: 4`) takes the
 *  number verbatim: it has no unit of its own to assume. */
export function styleValue(prop: string, value: unknown): string {
  if (value == null || typeof value === "boolean") return "";
  if (
    typeof value === "number" && value !== 0 && !prop.startsWith("--") &&
    !_unitless(prop)
  ) {
    return value + "px";
  }
  return String(value);
}
