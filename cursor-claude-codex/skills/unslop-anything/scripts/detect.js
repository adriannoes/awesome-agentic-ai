#!/usr/bin/env node
"use strict";

// Dr. Unslopovich's static detector. Reads mobile source (SwiftUI, UIKit,
// Jetpack Compose, Android XML, React Native, Expo, Flutter, Ionic) and flags
// patterns that make an app look generated or behave like a website.
// No dependencies, no network, no model. It reads code; it never runs the app.

const fs = require("fs");
const path = require("path");

const VERSION = 1;
// The package version that --version prints. The skill folder ships on its own, without the root package.json, so
// it keeps its own copy; a test checks that it matches package.json.
const PACKAGE_VERSION = "4.0.0";

const STACK_BY_EXT = {
  ".swift": "swift",
  // A localization resource holds copy, not code, so it gets its own stack: only the copy
  // rules read it (#1158), and the code rules of dart and swift do not run on it.
  ".strings": "localized", // iOS Localizable.strings
  ".xcstrings": "localized", // Xcode String Catalog
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".dart": "dart",
  ".arb": "localized", // Flutter ARB resources
  ".tsx": "js",
  ".jsx": "js",
  ".ts": "js",
  ".js": "js",
  ".mjs": "js",
  ".mts": "js", // issue #416
  ".cts": "js",
  ".cjs": "js",
  ".vue": "web",
  ".svelte": "web",
  ".astro": "web",
  ".html": "web",
  ".twig": "web",
  ".njk": "web",
  ".liquid": "web",
  ".hbs": "web",
  ".handlebars": "web",
  ".ejs": "web",
  ".heex": "web", // Phoenix templates, including .html.heex (issue #1766).
  ".htm": "web", // issue #416
  ".xml": "xml",
  ".css": "css",
  ".scss": "css",
  ".less": "css",
  ".pcss": "css", // issue #416: PostCSS, plain CSS syntax
  ".postcss": "css",
};

// Server-rendered templates whose last extension is not markup on its own:
// a bare .php or .erb file may hold no HTML at all.
const STACK_BY_SUFFIX = {
  ".blade.php": "web",
  ".html.erb": "web",
};

function stackForFile(file) {
  const name = path.basename(file).toLowerCase();
  for (const [suffix, stack] of Object.entries(STACK_BY_SUFFIX)) {
    if (name.endsWith(suffix) && name.length > suffix.length) return stack;
  }
  return STACK_BY_EXT[path.extname(name)];
}

const SKIP_DIRS = new Set([
  "node_modules", ".git", "Pods", "build", "dist", ".expo", ".dart_tool",
  "DerivedData", ".gradle", ".idea", ".vscode", "coverage", "vendor", ".next",
  "www", ".unslop-anything", ".unslopovich", "Carthage", ".build", "generated", "__generated__",
]);
const SKIP_FILE = /\.(?:min|d)\.[cm]?[jt]s$|\.min\.css$/i; // .d.mts, .min.cjs, .MIN.JS, .min.css ... too (issue #416)

// A bare name such as Story.tsx or Mock.ts is a real component, so a separator is required (issue #453).
// Cypress names its component tests *.cy.tsx, so `cy` counts as a separator-delimited test marker (issue #853).
const TEST_FILE = /[./_-](test|tests|spec)\.[a-z]+$|\.(stories|story|preview|previews|fixture|fixtures|mock|mocks)\.[a-z]+$|\.cy\.[a-z]+$|_test\.dart$|PreviewParameterProvider\.kt$/i;
const TEST_FILE_NATIVE = /(?:Tests?|Previews)\.(?:swift|kt)$/;
// A Swift package keeps its tests in Tests/ next to Sources/, and Xcode names the targets after
// the app (MyAppTests/, MyAppUITests/), so a capitalised *Test(s) or *UITests folder is a test
// folder too (issue #1038). Case matters: a Contest/ folder is not.
const TEST_DIR = /^(?:__tests__|__mocks__|__fixtures__|test|tests|testing|fixtures|mocks|androidTest|testDebug|UITests|e2e|[A-Za-z]*Tests?|[A-Za-z]*UITests)$/;

const SEVERITY_RANK = { critical: 0, noticeable: 1, minor: 2 };

// ---------- helpers ----------

function hexToHsl(hex) {
  const n = parseInt(hex, 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (max === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  return { h, s, l };
}

// Six-digit hex colors in a snippet: #RRGGBB, 0xFFRRGGBB, Color(0xRRGGBB),
// and #AARRGGBB in Android XML. #RRGGBBAA drops its alpha, and the short
// forms expand (#RGB -> #RRGGBB, #RGBA -> #RRGGBB) so alpha and short
// colors are read the same way as #RRGGBB. 0xRRGGBB is read too, after the
// 0xFF form, so an eight-digit 0xFFRRGGBB is never misread as 0xFFRRGG.
function hexColors(snippet, stack) {
  const out = [];
  const re = stack === "xml"
    ? /#(?:[0-9a-fA-F]{2})?([0-9a-fA-F]{6})\b|0x[fF]{2}([0-9a-fA-F]{6})\b|0x([0-9a-fA-F]{6})\b/g
    : /#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b|0x[fF]{2}([0-9a-fA-F]{6})\b|0x([0-9a-fA-F]{6})\b/g;
  let m;
  while ((m = re.exec(snippet))) {
    let hex = m[1] || m[2] || m[3];
    if (hex.length === 8) hex = hex.slice(0, 6);
    else if (hex.length === 4) hex = hex.slice(0, 3).split("").map((c) => c + c).join("");
    else if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
    out.push(hex.toUpperCase());
  }
  return out;
}

// rgb()/rgba(), hsl()/hsla() and oklch()/oklab() colors in a snippet, as
// uppercase hex, so they can go through the same checks as hex stops. Commas or spaces both work
// (`rgb(124, 58, 237)`, `rgb(124 58 237 / 50%)`, `hsl(262 83% 58%)`, or Tailwind
// `rgb(124_58_237)`); alpha is ignored.
function cssFunctionColors(snippet) {
  const out = [];
  const num = "([+-]?(?:\\d+\\.?\\d*|\\.\\d+))";
  const sep = "(?:\\s+|\\s*[,_]\\s*)";
  const re = new RegExp(`\\b(rgba?|hsla?)\\(\\s*${num}(%|deg|grad|rad|turn)?${sep}${num}(%)?${sep}${num}(%)?`, "gi");
  const hex2 = (v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0");
  let m;
  while ((m = re.exec(snippet))) {
    const [, fn, a, aUnit, b, bPct, c, cPct] = m;
    let r, g, bl;
    if (fn[0].toLowerCase() === "r") {
      const channel = (v, pct) => (pct ? (parseFloat(v) * 255) / 100 : parseFloat(v));
      [r, g, bl] = [channel(a, aUnit === "%"), channel(b, bPct), channel(c, cPct)];
    } else {
      const toDeg = { turn: 360, rad: 180 / Math.PI, grad: 0.9 }[(aUnit || "").toLowerCase()] || 1;
      const h = ((((parseFloat(a) * toDeg) % 360) + 360) % 360) / 360;
      const sat = Math.min(1, Math.max(0, parseFloat(b) / 100));
      const lig = Math.min(1, Math.max(0, parseFloat(c) / 100));
      const q = lig < 0.5 ? lig * (1 + sat) : lig + sat - lig * sat;
      const p = 2 * lig - q;
      const hue = (t) => {
        t = (t + 1) % 1;
        if (t < 1 / 6) return p + (q - p) * 6 * t;
        if (t < 1 / 2) return q;
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
        return p;
      };
      [r, g, bl] = [hue(h + 1 / 3) * 255, hue(h) * 255, hue(h - 1 / 3) * 255];
    }
    out.push((hex2(r) + hex2(g) + hex2(bl)).toUpperCase());
  }
  // oklch(L C H) and oklab(L a b), converted to sRGB and clamped to its gamut.
  // L may be a percent and is clamped to 0..1, with 0 and 1 read as black and
  // white; C, a and b may be percents of 0.4; negative C is 0; `none` is 0. A
  // color with a chroma under 0.04 is a near-gray and is skipped.
  const okNum = "([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?|none)";
  const okSep = "(?:\\s+|\\s*_\\s*)";
  const okRe = new RegExp(`\\b(oklch|oklab)\\(\\s*${okNum}(%)?${okSep}${okNum}(%)?${okSep}${okNum}(%|deg|grad|rad|turn)?`, "gi");
  const value = (v) => (v.toLowerCase() === "none" ? 0 : parseFloat(v));
  const gamma = (v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055) * 255;
  while ((m = okRe.exec(snippet))) {
    const [, fn, l, lPct, x, xPct, y, yUnit] = m;
    const L = Math.min(1, Math.max(0, lPct ? value(l) / 100 : value(l)));
    if (L === 0 || L === 1) {
      out.push(L ? "FFFFFF" : "000000");
      continue;
    }
    let a, b;
    if (fn.toLowerCase() === "oklch") {
      const chroma = Math.max(0, xPct ? (value(x) * 0.4) / 100 : value(x));
      if (yUnit === "%") continue;
      const toRad = ({ turn: 360, rad: 180 / Math.PI, grad: 0.9 }[(yUnit || "").toLowerCase()] || 1) * (Math.PI / 180);
      [a, b] = [chroma * Math.cos(value(y) * toRad), chroma * Math.sin(value(y) * toRad)];
    } else {
      if (yUnit && yUnit !== "%") continue;
      [a, b] = [xPct ? (value(x) * 0.4) / 100 : value(x), yUnit ? (value(y) * 0.4) / 100 : value(y)];
    }
    if (Math.hypot(a, b) < 0.04) continue;
    const lc = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const mc = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const sc = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
    const rgb = [
      4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc,
      -1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc,
      -0.0041960863 * lc - 0.7034186147 * mc + 1.707614701 * sc,
    ].map((v) => hex2(gamma(Math.min(1, Math.max(0, v)))));
    out.push(rgb.join("").toUpperCase());
  }
  return out;
}

// Flutter's Color.fromARGB(a, r, g, b) and Color.fromRGBO(r, g, b, opacity) in a
// snippet, as uppercase hex, so they go through the same checks as
// Color(0xFFRRGGBB). Alpha and opacity are dropped, as they are for hex, and
// may be any expression. A channel that is not a literal (a variable, an
// expression) skips the color. Flutter keeps the low eight bits of a channel.
function flutterColors(snippet) {
  const out = [];
  const re = /\bColor\.from(ARGB|RGBO)\(/g;
  let m;
  while ((m = re.exec(snippet))) {
    const open = m.index + m[0].length - 1;
    const end = closeIndex(snippet.slice(0, open + 500), open);
    if (end < 0) continue;
    const close = end - 1;
    // Split on top-level commas only: the opacity may be a call of its own.
    const args = [];
    let depth = 0;
    let start = open + 1;
    for (let i = start; i <= close; i++) {
      const c = snippet[i];
      if ("([{".includes(c)) depth++;
      else if (i === close || (c === "," && depth === 0)) {
        args.push(snippet.slice(start, i).trim());
        start = i + 1;
      } else if (")]}".includes(c)) depth--;
    }
    const rgb = m[1] === "ARGB" ? args.slice(1, 4) : args.slice(0, 3);
    if (args.length < 4 || !rgb.every((c) => /^(?:0x[0-9a-fA-F]+|\d+)$/.test(c))) continue;
    out.push(rgb.map((c) => (Number(c) & 0xff).toString(16).padStart(2, "0")).join("").toUpperCase());
  }
  return out;
}

// SwiftUI's Color(red:green:blue:) in a snippet, as uppercase hex, so it goes
// through the same checks as Color(hex: 0x7C3AED). Components run from 0 to 1
// and are often written as a fraction (124 / 255). A leading color space
// (.sRGB) and a trailing opacity are skipped; a component that is not a
// number skips the color.
function swiftRgbColors(snippet) {
  const out = [];
  const number = "\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?";
  const component = `(${number})(?:\\s*\\/\\s*(${number}))?`;
  const re = new RegExp(`\\bColor\\(\\s*(?:\\.\\w+\\s*,\\s*)?red\\s*:\\s*${component}\\s*,\\s*green\\s*:\\s*${component}\\s*,\\s*blue\\s*:\\s*${component}\\s*[,)]`, "g");
  const hex2 = (value, divisor) => {
    const unit = divisor === undefined ? Number(value) : Number(value) / Number(divisor);
    return Math.round(Math.min(1, Math.max(0, unit)) * 255).toString(16).padStart(2, "0");
  };
  let m;
  while ((m = re.exec(snippet))) {
    if ([m[2], m[4], m[6]].some((divisor) => Number(divisor) === 0)) continue;
    out.push((hex2(m[1], m[2]) + hex2(m[3], m[4]) + hex2(m[5], m[6])).toUpperCase());
  }
  return out;
}

// Jetpack Compose's Color(red = ..., green = ..., blue = ...) in a snippet,
// as uppercase hex, so it goes through the same checks as Color(0xFF7C3AED).
// Components may be ints (0 to 255) or floats (0 to 1, typically ending in f).
// A trailing alpha is skipped; a component that is not a number skips the color.
function composeColors(snippet) {
  const out = [];
  const number = "(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:[eE][+-]?\\d+)?[fF]?";
  const re = new RegExp(`\\bColor\\(\\s*red\\s*=\\s*(${number})\\s*,\\s*green\\s*=\\s*(${number})\\s*,\\s*blue\\s*=\\s*(${number})\\s*[,)]`, "g");
  let m;
  while ((m = re.exec(snippet))) {
    const raw = [m[1], m[2], m[3]];
    const isFloat = raw.some((c) => /[.fF]/.test(c));
    const hex = raw.map((c) => {
      const num = parseFloat(c);
      if (Number.isNaN(num)) return null;
      if (isFloat) {
        return Math.round(Math.min(1, Math.max(0, num)) * 255).toString(16).padStart(2, "0");
      }
      return Math.round(Math.min(255, Math.max(0, num))).toString(16).padStart(2, "0");
    });
    if (hex.every(Boolean)) out.push(hex.join("").toUpperCase());
  }
  return out;
}

// The purple, indigo, violet and hot-pink band that default AI palettes live in.
function isSlopHue(hex) {
  const { h, s, l } = hexToHsl(hex);
  return s >= 0.35 && l >= 0.2 && l <= 0.85 && h >= 235 && h <= 340;
}

function isSaturated(hex) {
  const { s, l } = hexToHsl(hex);
  return s >= 0.35 && l >= 0.15 && l <= 0.9;
}

// Also the CSS named colors in that band (rebeccapurple, hotpink, ...), which a
// plain \bpurple\b or \bpink\b does not reach, UIKit system colors (.systemPurple, ...)
// and Flutter accent swatches (Colors.purpleAccent, ...).
const SLOP_COLOR_NAME = /(?:\.|Colors\.|Color\.|\b)(?:system)?(purple|deepPurple|indigo|violet|pink|magenta|fuchsia|rebeccapurple|mediumpurple|blueviolet|darkviolet|darkorchid|mediumorchid|hotpink|deeppink|mediumvioletred)(?:Accent)?\b/i;

// Issue #1665: walk back over just the gap, keeping one character before url( for the word boundary.
function followsUrlOpen(text, i) {
  while (i > 0 && /\s/.test(text[i - 1])) i--;
  return /\burl\($/i.test(text.slice(Math.max(0, i - 5), i));
}

// Replace comments with spaces, keeping offsets and newlines, so rules never
// match commented-out code. Strings are kept.
const NESTED_COMMENT_STACKS = new Set(["swift", "kotlin", "dart"]);

function blankComments(text, stack, file = "") {
  const out = text.split("");
  const blank = (from, to) => {
    for (let i = from; i < to; i++) if (out[i] !== "\n") out[i] = " ";
  };
  if (stack === "xml") return blankPairs(text, "<!--", "-->");
  let htmlCommentOpen = stack === "web";
  const web = htmlCommentOpen;
  const frontmatter = web ? /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text) : null;
  const frontmatterEnd = frontmatter ? frontmatter[0].length : 0;
  let rawTag = false;
  let inRaw = false;
  let inTag = false;
  let braces = 0;
  let i = 0;
  let quote = null;
  let proseQuote = false;
  let droppedQuote = null;
  let codeEnd = 0;
  // Issue #1538: the code blocks of the template engine the file is written for.
  const name = path.basename(file).toLowerCase();
  const codeOpen = name.endsWith(".blade.php") ? /<\?|@php\b(?![ \t]*\()/y : /\.(?:ejs|erb)$/.test(name) ? /<%/y : null;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    // Issue #1538: a quote opened in markup text cannot hide the next tag, such as a <script>;
    // its closing quote later on the line then closes it rather than opening a new string.
    if (quote && proseQuote && c === "<" && /[A-Za-z]/.test(next || "")) { droppedQuote = quote; quote = null; }
    if (c === "\n") droppedQuote = null;
    if (quote) {
      if (c === "\\") { i += 2; continue; }
      if (c === quote || (c === "\n" && quote !== "`")) quote = null;
      i++;
      continue;
    }
    if (htmlCommentOpen && c === "<" && text.startsWith("<!--", i)) {
      const close = text.indexOf("-->", i + 4);
      if (close === -1) htmlCommentOpen = false;
      else {
        blank(i, close + 3);
        i = close + 3;
        continue;
      }
    }
    // Issue #1538: an EJS/ERB scriptlet, a Blade @php block or <?php ... ?> holds code, not markup text.
    if (codeOpen && i >= codeEnd && !inRaw && !inTag && !/\w/.test(text[i - 1] || "")) {
      codeOpen.lastIndex = i;
      const code = codeOpen.exec(text);
      if (code) {
        const close = code[0] === "<%" ? "%>" : code[0] === "<?" ? "?>" : "@endphp";
        const end = text.indexOf(close, i + code[0].length);
        codeEnd = end === -1 ? text.length : end + close.length;
      }
    }
    // Issue #1538: in markup text (not a script, style or {expression}) // and /* are plain text.
    // Issue #1561: the same holds inside a tag, where // can start an unquoted attribute value.
    if (c === "/" && (next === "/" || next === "*") && web && i >= frontmatterEnd && i >= codeEnd && !inRaw && braces === 0) {
      i += 2;
      continue;
    }
    if (c === "/" && next === "/") {
      // Skip URLs such as https:// outside quotes. CSS also permits
      // protocol-relative URLs in url(...); skip the whole unquoted URL so
      // slashes in its path are not mistaken for a line comment.
      if (text[i - 1] === ":") { i += 2; continue; }
      if ((stack === "css" || stack === "web") && followsUrlOpen(text, i)) {
        const end = text.indexOf(")", i + 2);
        i = end === -1 ? text.length : end + 1;
        continue;
      }
      const end = text.indexOf("\n", i);
      const stop = end === -1 ? text.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === "/" && next === "*") {
      let end = text.indexOf("*/", i + 2);
      // Swift, Kotlin and Dart nest block comments: a /* inside one needs its own */.
      if (NESTED_COMMENT_STACKS.has(stack)) {
        let depth = 1;
        let k = i + 2;
        end = -1;
        while (k < text.length) {
          if (text.startsWith("/*", k)) { depth++; k += 2; }
          else if (text.startsWith("*/", k)) { if (--depth === 0) { end = k; break; } k += 2; }
          else k++;
        }
      }
      const stop = end === -1 ? text.length : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === "/" && stack === "js" && isRegexStart(text, i)) {
      i = skipRegex(text, i);
      continue;
    }
    if (stack === "swift" && c === '"' && text[i - 1] === "#") {
      i = skipSwiftRawString(text, i);
      continue;
    }
    if ((c === '"' && TRIPLE_QUOTE_STACKS.has(stack) && text.startsWith('"""', i)) || (c === "'" && stack === "dart" && text.startsWith("'''", i))) {
      i = skipTripleQuoted(text, i, stack === "kotlin" || (stack === "dart" && dartRawQuote(text, i)));
      continue;
    }
    if (web && i >= frontmatterEnd && i >= codeEnd) {
      if (inRaw) {
        if (c === "<" && /^<\/(?:script|style)\b/i.test(text.slice(i, i + 9))) inRaw = false;
      } else if (c === "{") braces++;
      else if (c === "}" && braces > 0) braces--;
      else if (braces === 0) {
        if (!inTag && c === "<" && /[A-Za-z]/.test(next || "")) {
          inTag = true;
          rawTag = /^<(?:script|style)\b/i.test(text.slice(i, i + 8));
        } else if (inTag && c === ">") {
          inTag = false;
          inRaw = rawTag && text[i - 1] !== "/";
        }
      }
      if (c === "`" && !inRaw && !inTag && braces === 0) { i++; continue; }
      if (c === droppedQuote && !inRaw && !inTag && braces === 0) { droppedQuote = null; i++; continue; }
    }
    if (stack === "dart" && dartRawQuote(text, i)) {
      let k = i + 1;
      while (k < text.length && text[k] !== c && text[k] !== "\n") k++;
      i = text[k] === c ? k + 1 : k;
      continue;
    }
    if (c === '"' || c === "`" || (c === "'" && stack !== "swift")) {
      // An apostrophe between letters is prose (JSX text such as Don't), not a string.
      if (proseApostrophe(text, i)) { i++; continue; }
      quote = c;
      proseQuote = web && i >= frontmatterEnd && i >= codeEnd && !inRaw && !inTag && braces === 0;
    }
    i++;
  }
  return out.join("");
}

// Issue #472: each template language's own comment syntax, picked by file name.
const TEMPLATE_COMMENTS = [
  [[".blade.php"], [["{{--", "--}}"]]],
  [[".twig", ".njk"], [["{#", "#}"]]],
  [[".hbs", ".handlebars"], [["{{!--", "--}}"], ["{{!", "}}"]]],
  [[".ejs", ".html.erb"], [["<%#", "%>"]]],
  [[".heex"], [["<%!--", "--%>"]]],
];

// Issue #1538: a template asset such as theme.scss.liquid, app.mjs.twig or style.css.njk holds CSS or JS,
// not markup, so its comments are blanked as such.
function commentStack(file, stack) {
  const asset = stack === "web" && /^(.+)\.(?:liquid|njk|twig|hbs|handlebars|ejs)$/i.exec(path.basename(file));
  const inner = asset && (/\.sass$/i.test(asset[1]) ? "css" : stackForFile(asset[1]));
  return inner === "js" || inner === "css" ? inner : stack;
}

function blankTemplateComments(text, file) {
  const name = path.basename(file).toLowerCase();
  if (name.endsWith(".liquid")) return blankLiquidComments(text);
  const entry = TEMPLATE_COMMENTS.find(([suffixes]) => suffixes.some((suffix) => name.endsWith(suffix)));
  if (!entry) return text;
  let out = text;
  for (const [open, close] of entry[1]) out = blankPairs(out, open, close);
  return out;
}

// Issue #832: Liquid's {% comment %}...{% endcomment %} block and inline {% # ... %} comment, also with
// whitespace control ({%- comment -%}). Blanked like blankPairs, keeping offsets and newlines.
function blankLiquidComments(text) {
  const out = text.split("");
  const open = /\{%-?\s*(?:(comment)\s*-?%\}|#)/g;
  const endBlock = /\{%-?\s*endcomment\s*-?%\}/g;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    let stop;
    if (m[1]) {
      endBlock.lastIndex = open.lastIndex;
      if (!endBlock.exec(text)) break;
      stop = endBlock.lastIndex;
    } else {
      const end = text.indexOf("%}", open.lastIndex);
      if (end === -1) break;
      stop = end + 2;
    }
    for (let j = m.index; j < stop; j++) if (out[j] !== "\n") out[j] = " ";
    open.lastIndex = stop;
  }
  return out.join("");
}

// Blanks every open...close pair, keeping offsets and newlines.
function blankPairs(text, open, close) {
  const out = text.split("");
  for (let i = text.indexOf(open); i !== -1; ) {
    const end = text.indexOf(close, i + open.length);
    if (end === -1) break;
    const stop = end + close.length;
    for (let j = i; j < stop; j++) if (out[j] !== "\n") out[j] = " ";
    i = text.indexOf(open, stop);
  }
  return out.join("");
}

const TRIPLE_QUOTE_STACKS = new Set(["swift", "kotlin", "dart"]);

function dartRawQuote(text, i) {
  return (text[i] === "'" || text[i] === '"') && text[i - 1] === "r" && !/[\w$]/.test(text[i - 2] || "");
}

function skipTripleQuoted(text, i, raw) {
  const closer = text.slice(i, i + 3);
  for (let k = i + 3; k < text.length; k++) {
    if (!raw && text[k] === "\\") k++;
    else if (text.startsWith(closer, k)) return k + 3;
  }
  return text.length;
}

// Swift raw strings use #"..."# (or more hashes), including multiline forms.
function skipSwiftRawString(text, i) {
  let hashes = 1;
  while (text[i - 1 - hashes] === "#") hashes++;
  const quote = text.startsWith('"""', i) ? '"""' : '"';
  const marker = "#".repeat(hashes);
  const closing = quote + marker;
  for (let k = i + quote.length; k < text.length; k++) {
    if (text.startsWith(closing, k)) return k + closing.length;
    if (text[k] === "\\" && text.startsWith(marker, k + 1)) k += marker.length + 1;
  }
  return text.length;
}

// Collect string literal contents with their starting offsets. This is used by
// rules that care about a whole literal rather than text inside it. It keeps
// JSX prose apostrophes, Swift interpolation and Swift raw strings from being
// mistaken for ordinary quote delimiters. Callers that need true JS string offsets
// can skip regex literals using the same slash rules as blankComments.
function stringLiterals(code, stack, { skipJsRegex = false, regexSpans } = {}) {
  const literals = [];
  let swiftIdentifier = false;
  const quoteStart = (i) =>
    (stack === "dart" && dartRawQuote(code, i)) || (!proseApostrophe(code, i) && (code[i] === '"' || code[i] === "'" || (code[i] === "`" && stack !== "swift")));

  const rawHashes = (i) => {
    if (stack !== "swift" || code[i] !== '"') return 0;
    let count = 0;
    while (code[i - 1 - count] === "#") count++;
    return count;
  };

  const isTriple = (i) =>
    TRIPLE_QUOTE_STACKS.has(stack) && (code[i] === '"' || (code[i] === "'" && stack === "dart")) && code.startsWith(code[i].repeat(3), i);

  const openLiteral = (i, xmlAttributeValue) => {
    const quote = code[i];
    const hashes = rawHashes(i);
    const triple = isTriple(i);
    const delimiter = triple ? quote.repeat(3) : quote;
    return {
      start: i,
      from: i + delimiter.length,
      closer: delimiter + "#".repeat(hashes),
      escapes: stack !== "xml" && hashes === 0 && !(triple && stack === "kotlin") && !(stack === "dart" && dartRawQuote(code, i)),
      interpolates: stack === "swift" && quote === '"' && hashes === 0,
      lineBound: !triple && hashes === 0 && quote !== "`" && !xmlAttributeValue,
    };
  };

  const frames = [];
  // Keep XML attribute detection in this pass so large files stay linear.
  let xmlInTag = false;
  let xmlAwaitingAttributeValue = false;
  let i = 0;
  while (i < code.length) {
    const top = frames[frames.length - 1];
    const c = code[i];
    if (stack === "swift" && (!top || top.closer === undefined)) {
      if (c === "`") {
        swiftIdentifier = !swiftIdentifier;
        i++;
        continue;
      }
      if (swiftIdentifier) {
        i++;
        continue;
      }
    }
    if (!top) {
      if (skipJsRegex && stack === "js" && c === "/" && isRegexStart(code, i, true)) {
        const end = skipRegex(code, i);
        if (regexSpans) regexSpans.set(i, end);
        i = end;
        continue;
      }
      if (stack === "xml" && c === "<") {
        xmlInTag = true;
        xmlAwaitingAttributeValue = false;
      } else if (stack === "xml" && xmlInTag && c === ">") {
        xmlInTag = false;
        xmlAwaitingAttributeValue = false;
      } else if (stack === "xml" && xmlInTag && c === "=") {
        xmlAwaitingAttributeValue = true;
      } else if (
        stack === "xml"
        && xmlAwaitingAttributeValue
        && !/\s/.test(c)
        && c !== '"'
        && c !== "'"
      ) {
        xmlAwaitingAttributeValue = false;
      }
      if (quoteStart(i)) {
        const xmlAttributeValue = stack === "xml" && xmlInTag && xmlAwaitingAttributeValue;
        frames.push(openLiteral(i, xmlAttributeValue));
        if (xmlAttributeValue) xmlAwaitingAttributeValue = false;
        i = frames[frames.length - 1].from;
      } else {
        i++;
      }
    } else if (top.closer === undefined) {
      if (c === "\\" && code[i + 1] === "(") {
        frames.push({ depth: 0 });
        i += 2;
      } else if (quoteStart(i)) {
        frames.push(openLiteral(i));
        i = frames[frames.length - 1].from;
      } else {
        if (c === "(") top.depth++;
        else if (c === ")") {
          if (top.depth === 0) frames.pop();
          else top.depth--;
        }
        i++;
      }
    } else if (top.escapes && c === "\\") {
      if (top.interpolates && code[i + 1] === "(") {
        frames.push({ depth: 0 });
        i += 2;
      } else {
        i += 2;
      }
    } else if (code.startsWith(top.closer, i)) {
      literals.push({ start: top.start, from: top.from, contents: code.slice(top.from, i), closed: true });
      frames.pop();
      i += top.closer.length;
    } else if (top.lineBound && c === "\n") {
      literals.push({ start: top.start, from: top.from, contents: code.slice(top.from, i) });
      frames.pop();
    } else {
      i++;
    }
  }
  while (frames.length) {
    const frame = frames.pop();
    if (frame.closer !== undefined) literals.push({ start: frame.start, from: frame.from, contents: code.slice(frame.from) });
  }
  return literals;
}

// A slash starts a regex literal when it follows an operator, an opening
// bracket, a keyword such as return, or the start of the text.
function isRegexStart(text, i, continuedExpression = false) {
  let j = i - 1;
  while (j >= 0 && (text[j] === " " || text[j] === "\t")) j--;
  if (continuedExpression && text[j] === "\n") {
    let before = j - 1;
    while (before >= 0 && /\s/.test(text[before])) before--;
    // A closing block can be followed by a new statement on the next line.
    if (text[before] !== "}") j = before;
  }
  if (j < 0 || text[j] === "\n") return text[i + 1] !== ">";
  // Not after <, > or }: those are JSX closing tags and text such as {a}/{b}.
  if ((text[j] === "+" || text[j] === "-") && text[j - 1] === text[j]) return false;
  if ("(,=:[!&|?{;+-*%~^".includes(text[j])) return true;
  const tail = text.slice(Math.max(0, j - 6), j + 1);
  const keyword = /(?<![\w$])(?:return|typeof|case|do|else|in|void|yield|await)$/.exec(tail);
  if (keyword) {
    let before = j - keyword[0].length;
    while (before >= 0 && /\s/.test(text[before])) before--;
    return text[before] !== ".";
  }
  if (!/(?<![\w$.])of$/.test(tail)) return false;
  let k = j - 2;
  while (k >= 0 && (text[k] === " " || text[k] === "\t" || text[k] === "\n")) k--;
  return k >= 0 && /[\w$)\]}]/.test(text[k]);
}

// Index just past a regex literal starting at i (flags included). Stops at
// the end of the line if the literal is not closed.
function skipRegex(text, i) {
  let inClass = false;
  for (let k = i + 1; k < text.length; k++) {
    const c = text[k];
    if (c === "\n") return k;
    if (c === "\\") { k++; continue; }
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      k++;
      while (k < text.length && /[a-z]/i.test(text[k])) k++;
      return k;
    }
  }
  return text.length;
}

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

function lineAt(starts, index) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function proseApostrophe(text, i) {
  return text[i] === "'" && /[\p{L}\p{M}]$/u.test(text.slice(Math.max(0, i - 2), i)) && /^\p{L}/u.test(text.slice(i + 1, i + 3));
}

// Index of the ">" that closes the tag, skipping any "{...}" attribute expression so an arrow
// function (=>) or a comparison inside it does not end the tag early. -1 when nothing closes it.
function tagEnd(text, from, onExpression) {
  const end = walkTag(text, from, undefined, onExpression);
  return end === -1 ? text.indexOf(">", from) : end;
}

const HIDDEN_CLASS = /(?:^|\s)(?:sr-only|visually-hidden|visuallyhidden)(?=\s|$)/;
const VOID_TAG = /^(?:area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/i;
const CHARACTER_REFERENCE = /&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([A-Za-z][A-Za-z\d]*));/y;
// Named references that stand for a letter: Latin with a diacritic (&eacute;, &Lstrok;),
// ligatures, Greek (&alpha;), Cyrillic (&Pcy;) and the math alphabets (&Afr;, &Bopf;).
// Whitespace and symbol references (&nbsp;, &thinsp;, &mdash;, &raquo;) are not letters.
const LETTER_REFERENCE = new RegExp(
  `^(?:${[
    "[A-Za-z](?:acute|grave|circ|uml|tilde|ring|cedil|slash|caron|macr|breve|ogon|dblac|strok)",
    "[CcEeGgIiZz]dot|[Ll]midot|[A-Za-z]{2}lig|szlig|eth|ETH|thorn|THORN|ENG|eng|kgreen|imath|jmath|inodot|napos|ell",
    "[Aa]lpha|[Bb]eta|[Gg]amma|[Dd]elta|[Ee]psilon|[Zz]eta|[Ee]ta|[Tt]heta|[Ii]ota|[Kk]appa|[Ll]ambda|[Mm]u|[Nn]u|[Xx]i",
    "[Oo]micron|[Pp]i|[Rr]ho|[Ss]igma|sigmaf|[Tt]au|[Uu]psilon|[Pp]hi|[Cc]hi|[Pp]si|[Oo]mega|[Gg]ammad|digamma",
    "thetasym|thetav|vartheta|upsih|piv|varpi|epsiv|varepsilon|straightepsilon|kappav|varkappa|phiv|varphi|straightphi|rhov|varrho|sigmav|varsigma",
    "[A-Za-z]{1,4}cy",
    "[A-Za-z](?:fr|scr|opf)",
  ].join("|")})$`,
);

// The text of a markup fragment as it shows on screen, at the same offsets: tags,
// {expressions}, and elements a screen reader alone reads (a sr-only or visually-hidden
// class token) with everything inside them, become spaces; a character reference keeps
// a letter only if it stands for one (issue #1027). With a budget, the tag walks are
// charged to it, and past SCAN_BUDGET the rest of the fragment reads as blank.
function shownText(html, budget) {
  let out = "";
  const open = [];
  let hiddenDepth = -1;
  for (let i = 0; i < html.length; ) {
    if (budget && budget.spent > SCAN_BUDGET) {
      out += " ".repeat(html.length - i);
      break;
    }
    if (html[i] === "<" && /[A-Za-z/]/.test(html[i + 1] || "")) {
      const end = budget ? budgetedTagEnd(html, i + 1, budget) : tagEnd(html, i + 1);
      if (end === -1) {
        out += " ".repeat(html.length - i);
        break;
      }
      const tag = html.slice(i, end + 1);
      const name = /^<\/?([A-Za-z][\w.:-]*)/.exec(tag);
      if (name && tag[1] === "/") {
        const at = open.lastIndexOf(name[1]);
        if (at !== -1) {
          open.length = at;
          if (hiddenDepth > at) hiddenDepth = -1;
        }
      } else if (name && !/\/\s*>$/.test(tag) && !VOID_TAG.test(name[1])) {
        open.push(name[1]);
        // An SVG title or description names the icon for a screen reader; it is not drawn.
        if (hiddenDepth === -1 && /^(?:title|desc)$/.test(name[1])) hiddenDepth = open.length;
        if (hiddenDepth === -1) {
          for (const a of tag.slice(name[0].length, -1).matchAll(TAG_ATTRIBUTE)) {
            if (a[1] !== "class" && a[1] !== "className") continue;
            if (HIDDEN_CLASS.test(a[2] ?? a[3] ?? a[5] ?? a[6] ?? "")) hiddenDepth = open.length;
            break;
          }
        }
      }
      out += " ".repeat(tag.length);
      i = end + 1;
    } else if (html[i] === "{") {
      const end = closeOf(html, i);
      out += " ".repeat(end - i);
      i = end;
    } else {
      CHARACTER_REFERENCE.lastIndex = i;
      const ref = html[i] === "&" ? CHARACTER_REFERENCE.exec(html) : null;
      if (ref) {
        const [whole, decimal, hex, name] = ref;
        const point = decimal ? Number(decimal) : hex ? parseInt(hex, 16) : -1;
        const letter = name
          ? LETTER_REFERENCE.test(name)
          : point <= 0x10ffff && /\p{L}/u.test(String.fromCodePoint(point));
        out += (hiddenDepth === -1 && letter ? "x" : " ") + " ".repeat(whole.length - 1);
        i += whole.length;
        continue;
      }
      out += hiddenDepth === -1 ? html[i] : " ";
      i++;
    }
  }
  return out;
}

function applyDirectives(code, stack) {
  const line = [...matches(/(?<![\w-])@apply\b[^;{}\n]*/g, code)];
  const sheets = stylesheets(code, stack);
  if (!sheets.length) return line;
  const out = [];
  const wrapped = /@apply\b[^;{}]*/y;
  let s = 0;
  let end = -1;
  for (const m of line) {
    if (m.index < end) continue;
    while (s < sheets.length && sheets[s].offset + sheets[s].text.length <= m.index) s++;
    const sheet = sheets[s];
    if (!sheet || sheet.offset > m.index) {
      out.push(m);
      continue;
    }
    wrapped.lastIndex = m.index - sheet.offset;
    const w = wrapped.exec(sheet.text);
    end = m.index + w[0].length;
    out.push(Object.assign([w[0]], { index: m.index }));
  }
  return out;
}

// Vuetify, Element Plus, Ionic, Quasar and Nuxt UI buttons render a button or a link (issue #1435).
const ARROW_LABEL_TAGS = ["a", "Link", "NuxtLink", "RouterLink", "router-link", "button", "Button", "v-btn", "VBtn", "el-button", "ElButton", "ion-button", "IonButton", "q-btn", "QBtn", "UButton"];

// Where a link or button label ends in an arrow alone in its own span, like Tailwind UI's
// Learn more <span aria-hidden="true">&rarr;</span>: the index of the first letter the
// label shows, once per such link (issue #1027).
// One forward pass, with a stack of frames instead of recursion, so deep nesting cannot
// overflow it. A code frame (a js file, a {expression}) skips strings, comments and
// regexes, and a "<" there opens JSX only where jsxCanStart allows; a JSX element then
// gets a markup frame until its own closing tag. In markup, each tag is read with
// tagEnd, so tag-like text in a quoted attribute value stays part of its tag, a candidate
// with an unexpected "<" (count<limit) is not a tag, and each attribute expression is
// walked as code. A .ts file holds no JSX, and in code <T extends ...> is a type
// parameter, not a tag. openers holds, per name, the ">" of the latest opening tag not
// yet closed. The walk is charged to SCAN_BUDGET.
function trailingArrowSpans(code, stack, file, arrow) {
  const jsx = !/\.[cm]?ts$/i.test(file);
  const astro = /\.astro$/i.test(file);
  const afterSpan = new RegExp(`\\s*${arrow}\\s*</span\\s*>\\s*</(${ARROW_LABEL_TAGS.join("|")})\\s*>`, "uy");
  const tagName = /<(\/?)([A-Za-z][\w:.-]*)(?=[\s/>])/y;
  const fragment = /<(\/?)>/y;
  const markupStop = /[<{]/g;
  const openers = new Map();
  const budget = { spent: 0 };
  const hits = [];

  // The "}" closing the template brace at `i`, or -1, read the way closeIndex reads it.
  // One scan settles every brace it passes, so the file is read once however many never
  // close.
  const braceCloses = new Map();
  function closes(i) {
    if (braceCloses.has(i)) return braceCloses.get(i);
    const open = [];
    let quote = null;
    for (let j = i; j < code.length; j++) {
      const c = code[j];
      if (quote) {
        if (c === "\\") j++;
        else if (c === quote || (c === "\n" && quote !== "`")) quote = null;
      } else if ((c === '"' || c === "'" || c === "`") && !proseApostrophe(code, j)) quote = c;
      else if (c === "{") open.push(j);
      else if (c === "}" && open.length) {
        braceCloses.set(open.pop(), j);
        if (!open.length) {
          budget.spent += j - i;
          return j;
        }
      }
    }
    for (const j of open) braceCloses.set(j, -1);
    budget.spent += code.length - i;
    return -1;
  }

  // Reads the tag at `at` in the frames' context; the index after it, or -1 if no tag.
  function readTag(at, frames, nesting) {
    const top = frames[frames.length - 1];
    fragment.lastIndex = at;
    const frag = fragment.exec(code);
    if (frag) {
      if (!frag[1] && top.code) frames.push({ code: false, jsx: true, name: "", depth: 1 });
      else if (!frag[1] && top.jsx && top.name === "") top.depth++;
      else if (frag[1] && top.jsx && top.name === "" && --top.depth === 0) frames.pop();
      return fragment.lastIndex;
    }
    tagName.lastIndex = at;
    const tag = tagName.exec(code);
    if (!tag) return -1;
    const [whole, closing, name] = tag;
    if (closing) {
      const end = code.indexOf(">", at);
      if (end === -1) return -1;
      openers.delete(name);
      if (top.jsx && top.name === name && --top.depth === 0) frames.pop();
      return end + 1;
    }
    const attributesFrom = at + whole.length;
    if (top.code && /^\s+extends\b/.test(code.slice(attributesFrom, attributesFrom + 40))) return -1;
    const expressions = [];
    const end = budgetedTagEnd(code, attributesFrom, budget, (open, close) => expressions.push([open, close]));
    if (end === -1 || hasUnexpectedOpenAngle(code, attributesFrom, end, expressions)) return -1;
    if (nesting < 200) {
      // An attribute expression has its own links; they must not replace or close the
      // openers around this tag.
      const outer = new Map(openers);
      for (const [open, close] of expressions) walk(open, close, { code: true, braces: 0 }, nesting + 1);
      openers.clear();
      for (const [key, value] of outer) openers.set(key, value);
    }
    if (/\/\s*$/.test(code.slice(attributesFrom, end))) return end + 1;
    if (/^(?:script|style)$/i.test(name)) {
      const rawEnd = new RegExp(`</${name}\\s*>`, "ig");
      rawEnd.lastIndex = end + 1;
      const close = rawEnd.exec(code);
      budget.spent += (close ? close.index : code.length) - end;
      if (top.code) frames.push({ code: false, jsx: true, name, depth: 1 });
      return close ? close.index : code.length;
    }
    if (top.code) frames.push({ code: false, jsx: true, name, depth: 1 });
    else if (top.jsx && top.name === name) top.depth++;
    if (ARROW_LABEL_TAGS.includes(name)) {
      openers.set(name, end);
    } else if (name === "span") {
      afterSpan.lastIndex = end + 1;
      const arrowSpan = afterSpan.exec(code);
      const open = arrowSpan ? openers.get(arrowSpan[1]) : undefined;
      if (open !== undefined) {
        const label = code.slice(open + 1, at);
        budget.spent += label.length;
        const letter = shownText(label, budget).search(/\p{L}/u);
        if (letter !== -1) hits.push(open + 1 + letter);
      }
    }
    return end + 1;
  }

  function walk(from, to, first, nesting) {
    const frames = [first];
    let i = from;
    while (i < to && budget.spent <= SCAN_BUDGET) {
      const top = frames[frames.length - 1];
      if (top.code) {
        const skipped = skipExpressionLiteral(code, i, to);
        if (skipped !== i) {
          budget.spent += skipped - i;
          i = skipped;
          continue;
        }
        const c = code[i];
        if (c === "/" && regexInExpression(code, i)) {
          const end = Math.min(skipRegex(code, i), to);
          budget.spent += end - i;
          i = end;
          continue;
        }
        if (jsx && c === "<" && /[A-Za-z>]/.test(code[i + 1] ?? "") &&
            (jsxCanStart(code, i) || /(?<![.\w$])export\s+default\s*$/.test(code.slice(Math.max(0, i - 40), i)))) {
          const after = readTag(i, frames, nesting);
          if (after !== -1) {
            budget.spent += after - i;
            i = after;
            continue;
          }
        } else if (c === "{") {
          top.braces++;
        } else if (c === "}") {
          if (top.braces > 0) top.braces--;
          else if (frames.length > 1) frames.pop();
        }
        budget.spent++;
        i++;
        continue;
      }
      markupStop.lastIndex = i;
      const stop = markupStop.exec(code);
      if (!stop || stop.index >= to) break;
      budget.spent += stop.index - i;
      i = stop.index;
      if (code[i] === "{") {
        // A JSX child brace, or an Astro expression, is code that may hold markup. Other
        // template braces ({{ x }}, {#if a}, {/if}) hold none, so the walk goes on after
        // their "}", or after the "{" alone when it never closes.
        const close = top.jsx ? 0 : closes(i);
        if (top.jsx || (astro && close !== -1)) {
          frames.push({ code: true, braces: 0 });
          i++;
        } else {
          i = close === -1 ? i + 1 : close + 1;
        }
        continue;
      }
      const after = readTag(i, frames, nesting);
      if (after === -1) {
        i++;
      } else {
        budget.spent += after - i;
        i = after;
      }
    }
  }

  walk(0, code.length, stack === "js" ? { code: true, braces: 0 } : { code: false, jsx: false }, 0);
  return hits;
}

// One attribute of an opening tag: its name, then a "double", 'single', {"literal"},
// {expression} or unquoted value. Walk a tag with it so a class="..." inside another
// attribute's value or a JSX expression is not read as the element's own.
const TAG_ATTRIBUTE = /([^\s=/>{}]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*(["'`])([^"'`]*)\4\s*\}|\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}|([^\s>]+)))?/g;

// An element whose class string makes it a card: Bootstrap's "card", or Tailwind's
// rounded + border (or ring-1) + shadow (or bg-card). Variants such as hover: are ignored.
function isClassCard(name, attributes) {
  if (/^(?:input|button|select|textarea|img|picture|video|iframe|hr|label|option)$/i.test(name)) return false;
  // Walk the attributes one by one, so a class="card" inside another attribute's value or a
  // JSX expression is not read as this element's class.
  let value;
  for (const m of attributes.matchAll(TAG_ATTRIBUTE)) {
    if (m[1] === "class" || m[1] === "className") {
      value = m[2] ?? m[3] ?? m[5];
      break;
    }
  }
  if (value === undefined) return false;
  const classes = value.split(/\s+/).filter((c) => c && !c.includes(":"));
  if (classes.includes("card")) return true;
  return classes.some((c) => /^rounded(?:-|$)/.test(c) && c !== "rounded-full" && c !== "rounded-none")
    && classes.some((c) => c === "border" || c === "ring-1")
    && classes.some((c) => c === "bg-card" || (/^shadow(?:-|$)/.test(c) && c !== "shadow-none"));
}

// Find a nested element while skipping attribute values and stopping at the
// outer element's matching close tag.
// tagNames may also be a function (name, attributes) => boolean, to match on a class.
function containsNestedTag(text, from, outerTag, tagNames, rangeEnd = text.length, inExpression = false, nesting = 0) {
  if (nesting > 200) return false;
  const expected = typeof tagNames === "function" ? null : new Set(tagNames);
  const anyTag = /^<(\/?)\s*([A-Za-z][\w:.-]*)(?=[\s/>])/;
  let depth = 1;
  let offset = from;
  let budget = 4 * (rangeEnd - from) + 10000;
  while (offset < rangeEnd) {
    if (inExpression) {
      const skipped = skipExpressionLiteral(text, offset, rangeEnd);
      if (skipped !== offset) {
        offset = skipped;
        continue;
      }
    }
    const start = text.indexOf("<", offset);
    if (start === -1 || start >= rangeEnd) return false;
    const remaining = text.slice(start);
    const tag = anyTag.exec(remaining);
    if (!tag) {
      offset = start + 1;
      continue;
    }
    const expressions = [];
    const end = tagEnd(text, start + tag[0].length, (open, close) => expressions.push([open, close]));
    budget -= (end === -1 ? text.length : end) - start;
    if (budget < 0) return false;
    if (end === -1 || end >= rangeEnd) {
      offset = start + 1;
      continue;
    }
    // A comparison such as `count < limit && <Card />` can look like an
    // opening tag until the later JSX element. Reject that candidate so the
    // scanner can continue at the real `<Card />`.
    if (hasUnexpectedOpenAngle(text, start + tag[0].length, end, expressions)) {
      offset = start + 1;
      continue;
    }
    for (const [open, close] of expressions) {
      if (containsNestedTag(text, open, outerTag, tagNames, close, true, nesting + 1)) return true;
    }
    const closing = tag[1] === "/";
    const name = tag[2];
    const selfClosing = /\/\s*$/.test(text.slice(start + tag[0].length, end));
    if (!closing && (expected ? expected.has(name) : tagNames(name, text.slice(start + tag[0].length, end)))) return true;
    if (name === outerTag) {
      if (closing && --depth === 0) return false;
      if (!closing && !selfClosing) depth++;
    }
    offset = end + 1;
  }
  return false;
}

function hasUnexpectedOpenAngle(text, from, to, expressions) {
  let expressionIndex = 0;
  let quote = null;
  for (let i = from; i < to; i++) {
    const expression = expressions[expressionIndex];
    if (expression && i === expression[0]) {
      i = expression[1];
      expressionIndex++;
      continue;
    }
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"' || c === "`") quote = c;
    else if (c === "<") return true;
  }
  return false;
}

function skipExpressionLiteral(text, at, end) {
  const c = text[at];
  if ((c === "'" || c === '"' || c === "`") && !proseApostrophe(text, at)) {
    for (let i = at + 1; i < end; i++) {
      if (text[i] === "\\") i++;
      else if (text[i] === c) return i + 1;
    }
    return end;
  }
  if (c === "/" && text[at + 1] === "/") {
    const newline = text.indexOf("\n", at + 2);
    return newline === -1 || newline >= end ? end : newline + 1;
  }
  if (c === "/" && text[at + 1] === "*") {
    const close = text.indexOf("*/", at + 2);
    return close === -1 || close >= end ? end : close + 2;
  }
  return at;
}

// An empty element marked aria-hidden is a modal backdrop: the dialog closes with Escape
// and its own button, so the click is not the only way in (issue #1363).
function isEmptyBackdrop(code, name, end, own) {
  if (end === -1 || !/(?<![\w-])aria-hidden(?:\s*=\s*(?:(["'])true\1|\{\s*true\s*\})|(?!\s*=)(?=[\s/]|$))/.test(own)) {
    return false;
  }

  if (code[end - 1] === "/") {
    return true;
  }

  const closing = new RegExp(`^\\s*</${name.replace(/\./g, "\\.")}\\s*>`);
  return closing.test(code.slice(end + 1));
}

const STACCATO_SLOGAN = /^(?:\p{Lu}[\p{Ll}'’-]+[.!]\s+){2,4}\p{Lu}[\p{Ll}'’-]+[.!]$/u;
const STACCATO_CAPS = /^(?:\p{Lu}[\p{Lu}'’-]+[.!]\s+){2,4}\p{Lu}[\p{Lu}'’-]+[.!]$/u;

// "Plan. Track. Ship.", or the same in capitals unless every word is a short acronym (issue #1350)
function isStaccatoSlogan(text) {
  if (STACCATO_SLOGAN.test(text)) {
    return true;
  }

  return STACCATO_CAPS.test(text) && /\p{Lu}{4}/u.test(text);
}

// Walks an opening tag from `from` and returns the index of its closing ">", or -1. A > inside a
// quoted attribute value (title="a > b") does not end the tag, and a brace inside a string or a
// regex literal in an expression (onLoad={() => f("}")}) does not close it. `own(i, quote)`
// is called for each character outside {...} expressions, with the active quote if any.
function walkTag(text, from, own, onExpression) {
  let depth = 0;
  let quote = null;
  let expressionStart = -1;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (own && depth === 0) own(i, quote);
    if (quote) {
      if (c === "\\" && depth > 0) i++;
      else if (c === quote) quote = null;
    } else if ((c === '"' || c === "'" || (depth > 0 && c === "`")) && !(depth > 0 && proseApostrophe(text, i))) quote = c;
    else if (c === "/" && depth > 0 && regexInExpression(text, i)) i = skipRegex(text, i) - 1;
    else if (c === "{") {
      if (depth === 0) expressionStart = i + 1;
      depth++;
    }
    else if (c === "}" && depth > 0) {
      depth--;
      if (depth === 0 && expressionStart !== -1) {
        onExpression?.(expressionStart, i);
        expressionStart = -1;
      }
    }
    else if (c === ">" && depth === 0) return i;
  }
  return -1;
}

// Like tagEnd, but JSX inside an attribute expression is read as JSX, so an
// apostrophe in its text (<p>Don't stop</p>) is not taken for a quote. -1 when
// nothing closes the tag.
function jsxTagEnd(text, from, onExpression) {
  let quote = null;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "{") {
      const close = jsxExpressionEnd(text, i + 1);
      if (close === -1) return -1;
      onExpression?.(i + 1, close);
      i = close;
    } else if (c === ">") return i;
  }
  return -1;
}

// Index of the "}" closing a JSX expression that starts at `from`, or -1.
function jsxExpressionEnd(text, from) {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const skipped = skipExpressionLiteral(text, i, text.length);
    if (skipped !== i) {
      i = skipped - 1;
      continue;
    }
    const c = text[i];
    if (c === "/" && regexInExpression(text, i)) i = skipRegex(text, i) - 1;
    else if (c === "{") depth++;
    else if (c === "}") {
      if (depth === 0) return i;
      depth--;
    } else if (c === "<" && /[A-Za-z>]/.test(text[i + 1] ?? "") && jsxCanStart(text, i)) {
      const end = jsxElementEnd(text, i);
      if (end === -1) return -1;
      i = end - 1;
    }
  }
  return -1;
}

// A "<" starts JSX after an operator, an opening bracket, an arrow or
// return; after a value it is a comparison (a <b).
function jsxCanStart(text, i) {
  let j = i - 1;
  while (j >= 0 && /\s/.test(text[j])) j--;
  if (j < 0 || "(,=:?&|{[!".includes(text[j])) return true;
  if (text[j] === ">" && text[j - 1] === "=") return true;
  return /\breturn$/.test(text.slice(Math.max(0, j - 6), j + 1));
}

// Index just past the JSX element starting at `at`, children included, or -1.
function jsxElementEnd(text, at) {
  const name = /^<([A-Za-z][\w:.-]*)?/.exec(text.slice(at, at + 200))[0];
  const open = jsxTagEnd(text, at + name.length);
  if (open === -1) return -1;
  if (text[open - 1] === "/") return open + 1;
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (c === "{") {
      i = jsxExpressionEnd(text, i + 1);
      if (i === -1) return -1;
    } else if (c === "<" && text[i + 1] === "/") {
      const close = text.indexOf(">", i);
      return close === -1 ? -1 : close + 1;
    } else if (c === "<" && /[A-Za-z>]/.test(text[i + 1] ?? "")) {
      const end = jsxElementEnd(text, i);
      if (end === -1) return -1;
      i = end - 1;
    }
  }
  return -1;
}

function exactIoniconSparkleValue(value, isAngularBinding = false) {
  // Material's sparkle in React Native's MaterialIcons set is name="auto-awesome" (#728).
  const variants = /^(?:sparkles(?:-outline|-sharp)?|sparkles(?:Outline|Sharp)|auto-awesome|auto-fix-(?:high|normal|off))$/;
  let candidate = value.trim();
  if (candidate.startsWith("{") && candidate.endsWith("}")) {
    candidate = candidate.slice(1, -1).trim();
    if (variants.test(candidate)) return true;
  }
  const quoted = /^(?:"([^"\\]*)"|'([^'\\]*)'|`([^`\\]*)`)$/;
  const inner = quoted.exec(candidate);
  if (inner) candidate = inner[1] ?? inner[2] ?? inner[3];
  // Angular bindings are themselves quoted in templates, so unwrap one
  // additional exact string literal (for example [icon]="'sparkles-outline'").
  // Plain name attributes treat those apostrophes as part of the literal value.
  if (isAngularBinding) {
    const nested = quoted.exec(candidate);
    if (nested) candidate = nested[1] ?? nested[2] ?? nested[3];
  }
  return variants.test(candidate);
}

function isOwnTagAttribute(text, from, index) {
  return ownTagAttributeScanner(text, from)(index);
}

// isOwnTagAttribute for one tag and rising indexes: each call carries on from
// where the last one stopped, so the tag is read once however many are asked.
// Chakra UI's <Avatar name="..." src="..."> renders name as its image's alt (issue #1147).
// Only the tag's own non-blank name counts (not text inside another attribute), and not on
// an Avatar imported from MUI, which passes alt, not name, to its image.
function avatarName(tag, code) {
  if (!/^<Avatar(?=[\s/>])/.test(tag)) return false;
  if (/\bimport\s+(?:Avatar\b|\{[^}]*\bAvatar\b[^}]*\})[^;]*?\bfrom\s*["']@(?:mui|material-ui)\//.test(code)) return false;
  const own = ownTagAttributeScanner(tag, "<Avatar".length);
  for (const m of matches(/(?<=\s)name\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})/, tag)) {
    if (!own(m.index)) continue;
    if (m[3] === undefined) return /\S/.test(m[1] ?? m[2]);
    const expression = m[3].trim();
    return expression !== "" && !/^(?:undefined|null|(["'`])\s*\1)$/.test(expression);
  }
  return false;
}

function ownTagAttributeScanner(text, from) {
  let depth = 0;
  let quote = null;
  let i = from;
  return (index) => {
    for (; i < index; i++) {
      const c = text[i];
      if (quote) {
        if (c === "\\" && depth > 0) i++;
        else if (c === quote) quote = null;
      } else if (c === "/" && depth > 0 && regexInExpression(text, i)) {
        i = skipRegex(text, i) - 1;
      } else if ((c === '"' || c === "'" || (depth > 0 && c === "`")) && !(depth > 0 && proseApostrophe(text, i))) quote = c;
      else if (c === "{") depth++;
      else if (c === "}" && depth > 0) depth--;
    }
    return depth === 0 && quote === null;
  };
}

// The first match of `re` in a tag's attribute text that is the tag's own attribute, not text inside
// another attribute's quoted value or a `{...}` expression, or null.
function ownTagAttribute(attrs, re) {
  const own = ownTagAttributeScanner(attrs, 0);
  for (const m of matches(re, attrs)) if (own(m.index)) return m;
  return null;
}

const ARIA_ATTRIBUTE_ENTITIES = new Map(Object.entries({
  amp: "&", AMP: "&", apos: "'", quot: '"', QUOT: '"',
  bsol: "\\", grave: "`", DiacriticalGrave: "`",
  Tab: "\t", NewLine: "\n", nbsp: "\u00a0", NonBreakingSpace: "\u00a0",
  ensp: "\u2002", emsp: "\u2003", emsp13: "\u2004", emsp14: "\u2005",
  numsp: "\u2007", puncsp: "\u2008", thinsp: "\u2009", ThinSpace: "\u2009",
  hairsp: "\u200a", VeryThinSpace: "\u200a", MediumSpace: "\u205f", ThickSpace: "\u205f\u200a",
}));

// Decode numeric references and named characters that affect blank values or
// string syntax. A label containing &amp;#32; still has text after one pass.
function decodeAriaAttribute(value, stack) {
  const references = /&#(?:[xX]([\da-fA-F]+)|(\d+))(;?)|&([A-Za-z][\dA-Za-z]*);|&(AMP|amp|QUOT|quot|nbsp)(?![\dA-Za-z=;])/g;
  return value.replace(references, (reference, hex, decimal, semicolon, named, legacy) => {
    if (named) return ARIA_ATTRIBUTE_ENTITIES.get(named) ?? reference;
    if (stack !== "web" && !semicolon) return reference;
    if (legacy) {
      return ARIA_ATTRIBUTE_ENTITIES.get(legacy);
    }
    const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : reference;
  });
}

function decodeAriaString(value, angularBinding) {
  const escapes = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", 0: "\0" };
  return value.replace(/\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|(\r\n|[\n\r\u2028\u2029])|([\s\S]))/g,
    (escape, point, unicode, byte, newline, character) => {
      // Angular uses its own expression lexer. For example, \x20 becomes "x20".
      if (angularBinding && (point || byte || character === "b" || character === "0")) return escape.slice(1);
      if (newline) return angularBinding ? newline : "";
      if (character !== undefined) return escapes[character] ?? character;
      const code = Number.parseInt(point ?? unicode ?? byte, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : escape;
    });
}

// An accessible name or a hidden image satisfies the image-alt check (#585).
function hasImageAriaAlternative(tag, from, stack) {
  if (!/aria-label|aria-hidden/i.test(tag)) return false;
  const attribute = /(?:(v-bind:|:)?(aria-label(?:ledby)?|aria-hidden)|\[attr\.(aria-label(?:ledby)?|aria-hidden)\])(?=[\s=/>]|$)(\s*=\s*)?/iy;
  const textValue = /"([^"]*)"|'([^']*)'|([^\s"'{}=<>]+)/y;
  let previous = "";
  let found = false;
  walkTag(tag, from, (i, quote) => {
    if (found || /\s/.test(tag[i])) return;
    const afterEquals = previous === "=";
    previous = tag[i];
    if (quote || afterEquals || !/\s/.test(tag[i - 1])) return;
    attribute.lastIndex = i;
    const match = attribute.exec(tag);
    if (!match) return;

    const hidden = (match[2] ?? match[3]).toLowerCase() === "aria-hidden";
    const angularBinding = Boolean(match[3]);
    const binding = Boolean(match[1]) || angularBinding;
    if (!match[4]) {
      found = hidden && !binding;
      return;
    }

    const start = attribute.lastIndex;
    const braces = tag[start] === "{";
    let value;
    if (braces) {
      const end = jsxExpressionEnd(tag, start + 1);
      if (end === -1) return;
      value = tag.slice(start + 1, end).trim();
    } else {
      textValue.lastIndex = start;
      const literal = textValue.exec(tag);
      if (!literal) return;
      // Vue and Angular decode the attribute before parsing the expression.
      value = decodeAriaAttribute(literal[1] ?? literal[2] ?? literal[3], stack).trim();
    }
    if (braces || binding) {
      const quote = value[0];
      if ((quote === '"' || quote === "'" || quote === "`") && value.length > 1 &&
          value.endsWith(quote) && skipExpressionLiteral(value, 0, value.length) === value.length) {
        value = decodeAriaString(value.slice(1, -1), angularBinding).trim();
      } else if (/^(?:null|undefined|false)$/.test(value)) return;
    }
    found = hidden ? value === "true" : value.length > 0;
  });
  return found;
}

function containingTagName(text, index) {
  const starts = /<([A-Za-z][\w:.-]*)(?=[\s/>])/g;
  let owner = null;
  let match;
  let budget = 4 * index + 10000;
  while ((match = starts.exec(text)) && match.index < index) {
    const from = match.index + match[0].length;
    const expressions = [];
    const end = walkTag(text, from, undefined, (open, close) => expressions.push([open, close]));
    budget -= (end === -1 ? text.length : end) - from;
    if (budget < 0) break;
    if (end <= index || end === -1) continue;
    if (!isOwnTagAttribute(text, from, index)) continue;
    if (hasUnexpectedOpenAngle(text, from, end, expressions)) continue;
    // The last still-open candidate owns the attribute. An inner tag in an
    // earlier JSX expression has already ended and therefore cannot own it.
    owner = match[1];
  }
  return owner;
}

// Returns a function that gives the innermost element still open at
// `index` as { name, tag, parent }, or null when none is: `tag` is the
// opening tag and `parent` the element around it. Entries are never
// changed and nothing is copied per call, so the same entry comes back for
// every position it encloses and callers may keep what they work out about
// a tag, or about a tag and the ones around it, on it.
// Void elements never contain content, and
// self-closing tags do not either. A tag whose ">" is at or after `index`
// does not count, since `index` is then inside the tag itself.
// Positions usually come in increasing order (the matches of one rule), so
// the open elements are carried forward from one call to the next instead
// of being rebuilt from the start of the file every time (#617). Only the
// tags after one that `index` sits inside are read again. The walk a closing
// tag makes up the open elements counts toward the budget too. Past
// SCAN_BUDGET, the tags read so far are returned.
function enclosingElementTracker(text) {
  const voids = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
  const tagRe = /<(\/?)([A-Za-z][\w:.-]*)(?=[\s/>])/g;
  let stack = null;
  let next = null;
  let done = false;
  let last = 0;
  let spent = 0;
  // The ">" of the opening tag at match m (-1 when nothing closes it),
  // memoized on the match so it is read once.
  const opening = (m) => {
    if (m.end === undefined) {
      const from = m.index + m[0].length;
      m.end = tagEnd(text, from);
      spent += (m.end === -1 ? text.length : m.end) - from;
    }
    return m.end;
  };
  // The innermost open element after the tag at match m, given `top`
  // before it, or undefined when the tag's ">" is not before `index`.
  const apply = (top, m, index) => {
    const name = m[2];
    if (m[1] === "/") {
      for (let entry = top; entry; entry = entry.parent) {
        spent++;
        if (entry.name === name) return entry.parent;
      }
      return top;
    }
    const end = opening(m);
    if (end !== -1 && end >= index) return undefined;
    if (end === -1 || voids.has(name.toLowerCase())) return top;
    if (/\/\s*$/.test(text.slice(m.index + m[0].length, end))) return top;
    return { name, tag: text.slice(m.index, end + 1), parent: top };
  };
  return (index) => {
    if (index < last) {
      stack = null;
      next = null;
      done = false;
      tagRe.lastIndex = 0;
    }
    last = index;
    // Settle every tag before index whose ">" is also before it: later
    // positions read it the same way.
    while (spent <= SCAN_BUDGET) {
      // exec starts over from 0 after a failed search, so remember it.
      if (!next && !done) {
        next = tagRe.exec(text);
        done = !next;
      }
      if (!next || next.index >= index) break;
      const top = apply(stack, next, index);
      if (top === undefined) break;
      stack = top;
      next = null;
    }
    if (!next || next.index >= index || spent > SCAN_BUDGET) return stack;
    // index is inside the tag at `next`: read the rest up to index without
    // settling it, since a later position may be past that tag's ">".
    let open = stack;
    const rest = new RegExp(tagRe.source, "g");
    rest.lastIndex = next.index + 1;
    spent += index - next.index;
    let m;
    while (spent <= SCAN_BUDGET && (m = rest.exec(text)) && m.index < index) {
      const top = apply(open, m, index);
      if (top !== undefined) open = top;
    }
    return open;
  };
}

// True when the element `entry` (from enclosingElementTracker) or one
// around it is a rating input. The answer is kept on each entry, so a tag
// is read once and the elements around it are not walked again for the
// next position inside them (#617).
function insideRatingInput(entry) {
  const path = [];
  let e = entry;
  for (; e && e.ratingInside === undefined; e = e.parent) path.push(e);
  let inside = e ? e.ratingInside : false;
  for (let i = path.length - 1; i >= 0; i--) {
    inside = inside || isRatingInputTag(path[i].tag);
    path[i].ratingInside = inside;
  }
  return inside;
}

// True when an opening tag's own attributes mark it as a rating input
// control: a handler that sets the rating, or a "rate this" label. A
// class like "rating-stars" on a display element is deliberately not
// enough: literal stars shown as a rating are still a claim.
function isRatingInputTag(tag) {
  // A handler that sets the rating, e.g. onClick={() => setRating(4)}
  // (React on*, Vue @click/v-on:, Svelte on:, Angular (click)). The
  // camelCase-hump branch keeps words like "generate" quiet.
  if (/(?:on\w+|@\w+|v-on:\w+|x-on:\w+|on:\w+|\(click\))\s*=\s*["'{][^"'}`]*?(?:\b(?:set|update|handle|change|on)?[Rr]at(?:ing|e)\b|(?<=[a-z])Rat(?:ing|e))/.test(tag)) return true;
  // An accessible label or tooltip that says what the control does.
  if (/(?:aria-label|title)\s*=\s*["'][^"']*\b[Rr]at(?:e|ing)\b/i.test(tag)) return true;
  return false;
}

// The string literal holding the run at [start, end): its opening quote
// must sit on the same line before the run with no unescaped same quote
// between it and the run, and its closing quote on the same line after
// it. Of the quote kinds that fit, the one opening nearest the run wins
// (a line can hold an earlier string of another kind).
// Returns a function of (start, end) for one file. Runs usually come in
// increasing order, so the last quote and newline before a run are carried
// forward, and the closing quote found for one run is reused for the next
// run on the same line, instead of walking the line, or the whole file, for
// every run (#617).
function stringLiteralFinder(code) {
  const quotes = ['"', "'", "`"];
  let cursor = 0;
  let lastNewline = -1;
  const lastQuote = { '"': -1, "'": -1, "`": -1 };
  // Per quote kind: the scan from `from` stopped at `stop`, the first
  // newline or unescaped quote of that kind (or the end of the file).
  const ahead = {};
  return (start, end) => {
    if (start < cursor) {
      cursor = 0;
      lastNewline = -1;
      for (const q of quotes) { lastQuote[q] = -1; ahead[q] = null; }
    }
    for (; cursor < start; cursor++) {
      const c = code[cursor];
      if (c === "\n") lastNewline = cursor;
      else if (c === '"' || c === "'" || c === "`") lastQuote[c] = cursor;
    }
    let best = null;
    for (const q of quotes) {
      // The nearest quote before the run, so no other quote of its kind
      // sits between it and the run.
      const open = lastQuote[q];
      if (open === -1 || lastNewline > open) continue;
      // A scan that started earlier on the line passes through `end` in the
      // same state, since the character before `end` is a star, not a
      // backslash, so its stop is also this run's stop.
      let a = ahead[q];
      if (!a || end < a.from || end > a.stop || code[end - 1] === "\\") {
        let stop = end;
        let escaped = false;
        for (; stop < code.length; stop++) {
          if (code[stop] === "\n") break;
          if (escaped) { escaped = false; continue; }
          if (code[stop] === "\\") { escaped = true; continue; }
          if (code[stop] === q) break;
        }
        a = ahead[q] = { from: end, stop };
      }
      if (code[a.stop] !== q) continue;
      if (!best || open > best.open) best = { open, close: a.stop };
    }
    return best;
  };
}

// True when a star run is a template for a data-driven rating rather
// than a rating shown as-is: the literal itself is sliced by the rating,
// or it is assigned to a name that is later sliced or indexed by a
// variable (an array of star strings indexed by the rating counts too).
// A constant slice, e.g. slice(0, 3), still shows a fixed number of
// stars and stays a claim.
// `str` is the string literal around the run, from stringLiteralFinder.
// No declaration match can start before `from` (see starTemplateChecker).
// The text read for the declaration check is added to budget.spent, and
// past SCAN_BUDGET that check is skipped: the answer is then false.
function isStarTemplate(code, str, from, budget, uses) {
  if (!str) return false;
  // "★★★★★".slice(0, rating): the literal is rendered from data. A letter
  // must come before the first ")", so the read stops at the first letter
  // or ")", which is at the latest the next literal's own call. It needs
  // no budget and runs past it too.
  const direct = /\s*\.\s*(?:slice|substring)\s*\([^)A-Za-z]*[A-Za-z]/y;
  direct.lastIndex = str.close + 1;
  if (direct.test(code)) return true;
  if (budget.spent > SCAN_BUDGET) return false;
  budget.spent += str.open - from;
  const before = code.slice(from, str.open);
  const decl = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:\[[^\]]*|[^;"']*)$/.exec(before)
    || /([A-Za-z_$][\w$]*)\s*=\s*(?:\[[^\]]*|[^;"']*)$/.exec(before)
    || /([A-Za-z_$][\w$]*)\s*:\s*[^;"']*$/.exec(before);
  if (!decl) return false;
  const name = decl[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // The first use after the literal is kept per name: it is still the first
  // use for a later literal until one closes past it. The search starts
  // right after a closing quote either way, so \b reads the same.
  let use = uses.get(name);
  if (!use || (use.at !== -1 && use.at <= str.close)) {
    const re = new RegExp(`\\b${name}\\s*(?:\\.\\s*(?:slice|substring)\\s*\\([^)A-Za-z]*[A-Za-z]|\\[\\s*[A-Za-z_$])`, "g");
    re.lastIndex = str.close + 1;
    const m = re.exec(code);
    budget.spent += (m ? m.index : code.length) - str.close;
    use = { at: m ? m.index : -1 };
    uses.set(name, use);
  }
  return use.at !== -1;
}

// Returns a function that runs isStarTemplate on a star run's string
// literal (from stringLiteralFinder) with a narrow look-back (#617). A
// declaration match ends at the literal. Its name and "=" or ":" hold no
// ";", quote or bracket, and the value after them is either an array with
// no "]" or a value with no ";" or quote. So the match starts after the last
// ";", '"' or "'", or, when a "[" is still open, after the last "]".
// Literals come in increasing order, so those positions are carried forward.
function starTemplateChecker(code, budget) {
  let cursor = 0;
  let lastStop = -1;
  let lastOpen = -1;
  let lastClose = -1;
  const uses = new Map();
  return (str) => {
    if (str.open < cursor) {
      cursor = 0;
      lastStop = lastOpen = lastClose = -1;
      uses.clear();
    }
    for (; cursor < str.open; cursor++) {
      const c = code[cursor];
      if (c === ";" || c === '"' || c === "'") lastStop = cursor;
      else if (c === "[") lastOpen = cursor;
      else if (c === "]") lastClose = cursor;
    }
    const from = lastOpen > lastClose ? Math.min(lastStop, lastClose) + 1 : lastStop + 1;
    return isStarTemplate(code, str, from, budget, uses);
  };
}

// isRegexStart, plus the slash right after an arrow (() => /x/.test(v)).
function regexInExpression(text, i) {
  let j = i - 1;
  while (j >= 0 && (text[j] === " " || text[j] === "\t")) j--;
  return (text[j] === ">" && text[j - 1] === "=") || isRegexStart(text, i);
}

function* matches(re, text) {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  let m;
  while ((m = g.exec(text))) {
    yield m;
    if (m[0] === "") g.lastIndex++;
  }
}

// The CSS to read, with its offset in code. A stylesheet is all CSS. A web
// file (html, vue, svelte, astro) only counts inside <style> blocks, so an
// object literal in a script is not read as a rule.
function stylesheets(code, stack) {
  if (stack === "css") return [{ text: code, offset: 0 }];
  if (stack !== "web") return [];
  return [...matches(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/i, code)].map((m) => ({
    text: m[1],
    offset: m.index + m[0].indexOf(">") + 1,
  }));
}

// Preserve offsets while making interpolated CSS values fail static value checks.
function readCssTemplate(code, from, to) {
  const parts = [];
  const interpolations = [];
  let start = from;
  for (let i = from; i < to; i++) {
    if (code[i] === "`") {
      parts.push(code.slice(start, i));
      return { text: parts.join(""), end: i + 1, interpolations };
    }
    if (code[i] === "\\") { i++; continue; }
    if (!code.startsWith("${", i)) continue;
    const end = closeIndex(code, i + 1, true);
    if (end === -1 || end > to) return null;
    parts.push(code.slice(start, i + 1), code.slice(i + 1, end).replace(/[^\n]/g, " "));
    interpolations.push([i + 2, end - 1]);
    start = end;
    i = end - 1;
  }
  return null;
}

// Find executable CSS tags, not documentation text in JS strings (issue #1764).
function* buttonAccentTemplates(code) {
  const starts = /["'`/]|(?<![\w$.])(?:css|styled)(?![\w$])/g;
  const owner = /(?:\.\s*([\w$]+)|\(\s*([\w$]+)\s*\))/y;
  const attrs = /\.\s*attrs(?![\w$])/y;
  let m;
  while ((m = starts.exec(code))) {
    const at = m.index;
    if (m[0] === "`") {
      starts.lastIndex = readCssTemplate(code, at + 1, code.length)?.end ?? code.length;
      continue;
    }
    if (m[0].length === 1) {
      const newline = code.indexOf("\n", at);
      const end = m[0] === "/" && regexInExpression(code, at)
        ? skipRegex(code, at)
        : skipExpressionLiteral(code, at, m[0] === "/" || newline < 0 ? code.length : newline);
      if (end > starts.lastIndex) starts.lastIndex = end;
      continue;
    }
    // Bound speculative parsing: a comparison that looks like a type argument
    // list must not repeatedly walk the rest of a large file.
    const suffix = code.slice(starts.lastIndex, starts.lastIndex + 4096);
    let end = skipSpaces(suffix, 0);
    let button = false;
    if (m[0] === "styled") {
      owner.lastIndex = end;
      const match = owner.exec(suffix);
      if (!match) continue;
      button = /^button$/i.test(match[1] || match[2]);
      end = skipSpaces(suffix, owner.lastIndex);
      while (true) {
        attrs.lastIndex = end;
        if (!attrs.test(suffix)) break;
        const open = skipTypeArguments(suffix, skipSpaces(suffix, attrs.lastIndex));
        const call = open < 0 ? -1 : skipSpaces(suffix, open);
        end = call >= 0 && suffix[call] === "(" ? closeIndex(suffix, call, true) : -1;
        if (end < 0) break;
        end = skipSpaces(suffix, end);
      }
    }
    if (end < 0) continue;
    const typed = skipTypeArguments(suffix, end);
    if (typed < 0) continue;
    const tick = skipSpaces(suffix, typed);
    if (suffix[tick] !== "`") continue;
    const offset = starts.lastIndex + tick + 1;
    const template = readCssTemplate(code, offset, code.length);
    if (!template) return;
    starts.lastIndex = template.end;
    yield { text: blankComments(template.text, "css"), offset, end: template.end, button };
  }
}

const actionClass = /\.(?:[\w-]*[-_])?(?:btn|button|cta)(?!\w)/i;

function taggedButtonSelector(rule) {
  // Only grouping conditions inherit the nearest selector. A descendant
  // such as `& > span` still targets the span, not the synthetic button.
  const conditional = /^@(?:media|supports|container)\b/i.test(rule.prelude);
  if (rule.prelude.startsWith("@") && !conditional) return false;
  if (conditional && !rule.parents.length) return false;
  const selector = nestedSelector(conditional ? { ...rule, prelude: "&" } : rule);
  for (const branch of expressionItems(selector, 0, selector.length)) {
    const subject = [...expressionItems(branch, 0, branch.length, /[\s>+~]+/y)].at(-1) || "";
    const compound = topLevelOnly(topLevelOnly(subject, "("), "[");
    if (/^button(?![\w-])/i.test(compound) || actionClass.test(compound)) return true;
  }
  return false;
}

// The element a focus selector styles: `.btn:focus`, `.btn:hover:focus` and
// `.btn:focus-visible::after` all style `.btn`. With `keepStates` the other
// states stay, since `.btn:hover:focus-visible` only styles a hovered `.btn`.
// Spacing around combinators does not count, and a compound that starts with
// a pseudo-class gets its implied `*`: `.nav :focus` styles `.nav *`.
function focusTarget(selector, keepStates = false) {
  return selector
    .trim()
    .replace(/\s*([>+~])\s*/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/(^|[ >+~])(?=:)/g, "$1*")
    .replace(keepStates ? /:not\([^()]*\)|::[\w-]+|:focus-visible(?![\w-])/g : /:not\([^()]*\)|::?[\w-]+(?![\w(-])/g, "")
    .replace(/:(?:is|where)\(\s*\)/g, "");
}

// Whether a stylesheet nests style rules (SCSS, Less, CSS nesting). Rules
// inside @media, @supports and other at-rules do not count.
function nestsRules(css) {
  const open = [];
  let inRule = 0;
  let from = 0;
  for (const m of matches(/[{};]/, css)) {
    if (m[0] === "{") {
      if (inRule > 0) return true;
      const isRule = !css.slice(from, m.index).trim().startsWith("@");
      open.push(isRule);
      if (isRule) inRule++;
    } else if (m[0] === "}" && open.pop()) {
      inRule--;
    }
    from = m.index + 1;
  }
  return false;
}

// The innermost rules of a stylesheet, each with the @media and @container
// conditions around it. `@media screen` is no condition for a focus ring.
// With includeOuter, also record the outer rules' own declaration ranges,
// without counting declarations inside child rules.
function styleRules(css, includeOuter = false) {
  const rules = [];
  const open = [];
  let from = 0;
  for (const m of matches(/[{};]/, css)) {
    if (m[0] === "{") {
      if (open.length) {
        const parent = open[open.length - 1];
        parent.leaf = false;
        if (includeOuter) (parent.segments ??= []).push([parent.segmentStart ?? parent.start, from]);
      }
      const rawPrelude = css.slice(from, m.index);
      open.push({ prelude: rawPrelude.trim(), start: m.index + 1, leaf: true, at: from + rawPrelude.length - rawPrelude.trimStart().length });
    } else if (m[0] === "}") {
      const rule = open.pop();
      if (rule && (rule.leaf || includeOuter)) {
        const conditions = open
          .map((block) => block.prelude.replace(/\s+/g, " "))
          // A container name and the text of a style query are case-sensitive.
          .map((prelude) => prelude.replace(/((?<=^@container )(?!not )[\w-]+(?= |$)|(?<=\bstyle)\([^()]*\))|[A-Z]+/gi, (text, keep) => keep || text.toLowerCase()))
          .filter((prelude) => /^@(?:media|container)\b/.test(prelude) && !/^@media (?:only )?(?:screen|all)$/.test(prelude));
        // The selectors of the rules this one is nested in (SCSS, Less and
        // plain CSS nesting), innermost last; at-rules are conditions, not
        // selectors (issue #1150). `parentAt` holds the source offset of
        // each enclosing prelude, parallel to `parents`, so a finding can
        // point at the rule that actually carries the :hover instead of
        // the leaf (issue #1180).
        const enclosing = open.filter((block) => !block.prelude.startsWith("@"));
        const parents = enclosing.map((block) => block.prelude);
        const parentAt = enclosing.map((block) => block.at);
        const entry = { prelude: rule.prelude, at: rule.at, start: rule.start, end: m.index, conditions, parents, parentAt };
        if (includeOuter) entry.ranges = [...(rule.segments ?? []), [rule.segmentStart ?? rule.start, m.index]];
        rules.push(entry);
      }
      if (includeOuter && open.length) open[open.length - 1].segmentStart = m.index + 1;
    }
    from = m.index + 1;
  }
  return rules;
}

// A nested comma list multiplies selectors: n nested `.x, .y` blocks
// around one rule make 2^n selectors. Cap the expansion so a small
// file cannot stall the scan or exhaust memory (issue #1180).
const MAX_NESTED_SELECTORS = 256;
const MAX_NESTED_SELECTOR_CHARS = 16384;

// Resolve a rule's selector against the rules it is nested in (SCSS, Less
// and plain CSS nesting): `&` stands for the parent selector, otherwise the
// parent is a descendant combinator. Parents are combined innermost first,
// so a `&` in a parent is itself resolved by the rule outside it (issue #1150).
function nestedSelector(rule) {
  const expand = (child, parent) => (child.includes("&") ? child.replaceAll("&", parent) : `${parent} ${child}`);
  let selectors = splitCssValue(rule.prelude, ",").map((s) => s.trim());
  for (const parent of [...(rule.parents || [])].reverse()) {
    const parts = splitCssValue(parent, ",").map((p) => p.trim());
    // Expanding this parent would exceed the bound: stop here and keep
    // the selectors expanded so far. Dropping outer parents can only
    // lose a finding in a pathological file, never invent one.
    if (selectors.length * parts.length > MAX_NESTED_SELECTORS) break;
    selectors = parts.flatMap((p) => selectors.map((s) => expand(s, p)));
    if (selectors.join(", ").length > MAX_NESTED_SELECTOR_CHARS) break;
  }
  return selectors.join(", ");
}

// Whether a focus rule draws something in place of the outline: a ring, a
// border color, or a mixin or utility for one. A mixin defined in the same
// file is judged by its body, one from another file by its name.
function drawsFocusIndicator(body, mixins) {
  const draws = (css) => /\bbox-shadow\s*:\s*(?!none\b)(?![^;]*\btransparent\b)[^;\s]|\bborder-color\s*:\s*(?!transparent\b)[^;\s]/i.test(css);
  const names = (name) =>
    /focus|outline|shadow|border|(?<![a-z])ring(?![a-z])/i.test(name) && !/none|reset|remove|transparent|(?<![a-z])no(?![a-z])|-0$/i.test(name);
  if (draws(body)) return true;
  for (const m of matches(/@(include|extend|apply)\s+([^;{}]+)|(?:^|;)\s*([.#][\w-]+)\s*\(/i, body)) {
    if (m[1] && m[1].toLowerCase() === "apply") {
      if (m[2].split(/\s+/).some(names)) return true;
      continue;
    }
    const name = (m[3] || m[2].replace(/\s*\([\s\S]*$/, "")).trim();
    const local = mixins.get(name);
    if (local === undefined) {
      if (names(name)) return true;
    } else if (draws(local) || /\boutline\s*:[^;]*\b(?:solid|dashed|dotted|double|auto)\b|@include\b/i.test(local)) {
      return true;
    }
  }
  return false;
}

function splitCssValue(value, separator) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = "";
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === "\"" || char === "'") quote = char;
    else if (char === "(") depth++;
    else if (char === ")" && depth > 0) depth--;
    else if (char === separator && depth === 0) {
      parts.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts;
}

function cssTokens(value) {
  const tokens = [];
  let token = "";
  let depth = 0;
  let quote = "";
  let escaped = false;
  for (const char of value) {
    if (escaped) {
      token += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      token += char;
      escaped = true;
      continue;
    }
    if (quote) {
      token += char;
      if (char === quote) quote = "";
      continue;
    }
    if (char === "\"" || char === "'") {
      quote = char;
      token += char;
    } else if (char === "(") {
      depth++;
      token += char;
    } else if (char === ")") {
      depth = Math.max(0, depth - 1);
      token += char;
    } else if (/\s/.test(char) && depth === 0) {
      if (token) tokens.push(token);
      token = "";
    } else token += char;
  }
  if (token) tokens.push(token);
  return tokens;
}

// A Tailwind arbitrary animation that loops a decorative keyframe (#1202): any of the
// comma-separated animations in the value names the keyframe first and says "infinite"
// anywhere after it (animate-[pulse_2s_infinite], animate-[pulse_infinite_2s],
// animate-[fade_1s,bounce_1s_infinite]). animate-[pulse_2s_1] runs once and is not a loop.
// Parentheses (cubic-bezier(0,0,0.2,1)) may hold commas; a comma outside them starts another animation.
const ARBITRARY_LOOP = (() => {
  const token = String.raw`(?:[^\],\s()_"'\`]|\([^)\s"'\`]*\))+`;
  const animation = String.raw`(?:[^\],\s()"'\`]|\([^)\s"'\`]*\))*`;
  return String.raw`\[(?:${animation},)*(?:pulse|ping|bounce)(?:_${token})*?_infinite(?=[_,\]])`;
})();

const DECORATIVE_ANIMATION_NAME = /(?:^|[-_])(?:pulse|ping|bounce|glow|breathe)(?:$|[-_])/i;
const LOADING_ANIMATION_NAME = /(?:^|[-_])(?:spin|loader|loading|skeleton|shimmer)(?:$|[-_])/i;

// #1427: Motion's forever pulse, a scale/opacity/y keyframe list with repeat: Infinity.
// A spinner only rotates, and a skeleton keeps its pulse like the Tailwind branch.
function motionLoops(code, file) {
  const hits = [];
  let readTo = -1;
  for(const m of matches(/<motion\.[\w-]+(?=[\s/>])/, code)) {
    if(m.index < readTo) {
      continue;
    }

    const end = tagEnd(code, m.index + m[0].length);
    readTo = end === -1 ? code.length : end;
    const tag = code.slice(m.index, readTo);
    if(!/\brepeat\s*:\s*Infinity\b/.test(tag) || !/\b(?:scale|opacity|y)\s*:\s*\[/.test(tag)) {
      continue;
    }

    const skeleton = /skeleton|\bbg-(?:gray|slate|zinc|neutral|stone|muted|accent)\b|\brole\s*=\s*["']status["']|\baria-busy\s*=\s*(?:["']true["']|\{\s*true\s*\})/i.test(tag);
    if(skeleton || /(?:^|[\\/])skeleton\.[\w.]+$/i.test(file || "")) {
      continue;
    }

    hits.push(m.index);
  }

  return hits;
}

// A background color in a class string, with or without a variant: bg-green-500, bg-[#0f0], dark:bg-white.
// The other bg- utilities (bg-cover, bg-clip-text, bg-gradient-to-r, bg-[url(...)]) set no color.
const PULSE_OWN_BG = /(?<![\w-])bg-(?!(?:fixed|local|scroll|clip|origin|repeat|no-repeat|auto|cover|contain|center|top|bottom|left|right|none|gradient|linear|radial|conic|blend|opacity|size|position|attachment)(?!\w)|\[url\()[\w[]/;
// A class string literal and nothing else: quotes of another kind inside it are fine
// ("before:content-['']"), and a template literal with ${...} is not plain.
const PLAIN_STRING = /^\s*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\$]|\\.|\$(?!\{))*`)\s*$/;

// The arguments of a cn(...) call, read once per call and kept in call[3]: where each one starts, where
// its first nested group or tag opens (outside its strings), and whether one that is a plain string
// carries a neutral background. A conditional argument (active && "bg-muted") may not apply, so it
// does not count.
function skeletonCallArgs(code, call) {
  if (call[3]) return call[3];
  const starts = [];
  const nested = [];
  let neutral = false;
  let at = call[0] + 1;
  // call[1] is past the closing parenthesis, or the end of the line for a call left open.
  for (const item of expressionItems(code, at, code[call[1] - 1] === ")" ? call[1] - 1 : call[1])) {
    starts.push(at);
    const open = item.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g, (q) => " ".repeat(q.length)).search(/[{}()[\]<]/);
    nested.push(open < 0 ? Infinity : at + open);
    at += item.length + 1;
    if (!neutral && PLAIN_STRING.test(item) && /\bbg-(?:gray|slate|zinc|neutral|stone|muted|accent)\b|\bbg-primary\/\d+/.test(item)) neutral = true;
  }
  return (call[3] = { starts, nested, neutral });
}

// A Tailwind animate-pulse class string that is a loading skeleton, for decorative-pulse and
// reduced-motion. shadcn/ui's Skeleton (#497) pulses on a theme token (bg-accent, or bg-primary/10
// in older versions) and says "skeleton" in its tag, its data-slot or its file name instead.
// `call` is the cn(...) / clsx(...) call that holds the string, if any (tailwindCallScopes).
function isSkeletonPulse(code, m, file, call) {
  // An arbitrary value that starts with the pulse keyframe (animate-[pulse_2s_infinite]) is the
  // same pulse as animate-pulse (#1202).
  if (!/\banimate-(?:pulse\b|\[pulse[_\]])/.test(m[0])) return false;
  // Only the pulse is a loading state: another animation in the same string (hover:animate-ping)
  // still counts. animate-spin and animate-none are not flagged by either rule anyway.
  if (/\banimate-(?:\[(?!(?:pulse|spin)[_\]])|(?!(?:pulse|spin|none)\b)[\w-])/.test(m[0])) return false;
  // A comma outside parentheses starts a second animation (animate-[pulse_2s_infinite,bounce_1s_infinite]):
  // only a pulse-only value is a skeleton. Commas inside cubic-bezier(...) do not count.
  if (/\banimate-\[[^\]\s"'`]*,/.test(m[0].replace(/\([^)]*\)/g, "()"))) return false;
  if (/\bbg-(?:gray|slate|zinc|neutral|stone|muted|accent)\b|\bbg-primary\/\d+|skeleton/i.test(m[0])) return true;
  // The neutral color may sit in another string of the same call: cn("h-4 animate-pulse", "bg-muted").
  // Only when the pulse string has no background color of its own: in cn("bg-gray-300", "animate-pulse
  // bg-green-500") the green wins, and that dot is what decorative-pulse is for.
  if (call && !PULSE_OWN_BG.test(m[0]) && skeletonCallArgs(code, call).neutral) {
    // The pulse string must be an argument of the call itself (loading && "animate-pulse" is fine),
    // not a class string nested in one of them (cn("bg-muted", { badge: <span className="animate-pulse" /> })).
    const { starts, nested } = call[3];
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= m.index) lo = mid;
      else hi = mid - 1;
    }
    if (m.index < nested[lo]) return true;
  }
  if (/(?:^|[\\/])skeleton\.[\w.]+$/i.test(file || "")) return true;
  // Otherwise, the opening tag that owns the class string: the nearest "<Name" before it whose
  // tag, read by walkTag, is still open at the string. walkTag skips quoted values and {...}
  // expressions, so count > 0, () => x and a nested icon={<Icon />} do not end the tag early,
  // and a tag that closed before the string (an unrelated <Skeleton />) is passed over. Only the
  // tag name, data-slot and class or className count, so title="skeleton" does not.
  const owner = ownerTag(code, m.index);
  if (owner === null) return false;
  if (/^<[\w.:-]*skeleton/i.test(owner)) return true;
  // A wrapper announced to assistive tech as loading (Flowbite's skeleton and many hand-written
  // ones, #1095): role="status" or aria-busy="true", with the gray bars as children.
  if (/(?:^|\s)role\s*=\s*(?:"status"|'status')/i.test(owner)) return true;
  if (/(?:^|\s)aria-busy\s*=\s*(?:"true"|'true')/i.test(owner)) return true;
  // In a {...} value only its string literals are values: n < skeletonCount ? ... is a condition,
  // and so is a literal compared with ===, !==, == or != (page === "skeleton" ? ...).
  for (const a of matches(/(?:^|\s)(?:data-slot|className|class)\s*=\s*("[^"]*"|'[^']*'|\{[^}]*\})/i, owner)) {
    if (a[1][0] !== "{") {
      if (/\bbg-(?:gray|slate|zinc|neutral|stone|muted|accent)\b|\bbg-primary\/\d+|skeleton/i.test(a[1])) return true;
      continue;
    }
    for (const v of matches(/"[^"]*"|'[^']*'|`[^`]*`/, a[1])) {
      const before = a[1].slice(0, v.index);
      const after = a[1].slice(v.index + v[0].length);
      if (/[=!]==?\s*$/.test(before) || /^\s*[=!]==?/.test(after)) continue;
      if (/skeleton/i.test(v[0])) return true;
    }
  }
  return false;
}

// The text of the opening tag that holds the string at `index`, or null. A candidate must look
// like a tag: "<", a name, then an attribute, "{", "/>" or ">" (not ">="), so a comparison such as
// n <skeletonCount ? ... is not one. Reads stay inside a window, and the walks share a budget of
// characters read. Tags that closed before the string (icons={[<I />, <I />]}) do not overlap, so
// together they fit in the window and cannot use the budget up; only overlapping or unclosed
// candidates can, and the budget keeps a file full of class strings linear.
function ownerTag(code, index, raw = false) {
  const start = Math.max(0, index - 1000);
  const win = code.slice(start, index + 1000);
  const at = index - start;
  let open = win.lastIndexOf("<", at);
  for (let budget = 4 * 1000; open !== -1 && budget > 0; open = open > 0 ? win.lastIndexOf("<", open - 1) : -1) {
    if (!/^<[A-Za-z][\w.:-]*(?![\w.:-])\s*(?:[A-Za-z_:@{]|\/>|>(?!=)|$)/.test(win.slice(open, open + 80))) continue;
    const expressions = [];
    const end = walkTag(win, open + 1, undefined, (s, e) => expressions.push([s, e]));
    if (end !== -1 && end > at) {
      // The tag's own attributes only: every {...} expression except a data-slot, class or
      // className value is blanked, so a nested icon={<Icon data-slot="skeleton" />} says nothing
      // about this tag.
      let own = win.slice(open, end + 1);
      if(raw) {
        return own;
      }
      for (const [s, e] of expressions) {
        if (/(?:^|\s)(?:data-slot|className|class)\s*=\s*\{$/.test(win.slice(Math.max(open, s - 40), s))) continue;
        own = own.slice(0, s - open) + " ".repeat(e - s) + own.slice(e - open);
      }
      return own;
    }
    budget -= (end === -1 ? win.length : end) - open;
  }
  return null;
}

// A function that says whether an index sits inside a table header element: the nearest <thead>
// or <TableHeader> tag before it is an opening one. A generic cell component (TableCell) is a
// column header only in this context (#500). The tags are listed once, then looked up by binary
// search, so a file full of cells stays linear.
function tableHeaderLookup(code, headerTag = "TableHeader") {
  let marks = null;
  const tagPattern = new RegExp(`<(\\/?)(?:thead|${headerTag})(?![\\w.:-])`, "g");
  return (index) => {
    if (!marks) marks = [...code.matchAll(tagPattern)].map((m) => [m.index, !m[1]]);
    let lo = 0;
    let hi = marks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (marks[mid][0] < index) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && marks[lo - 1][1];
  };
}

function decorativeAnimationName(value) {
  const name = value.trim().replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, "$1$2");
  return DECORATIVE_ANIMATION_NAME.test(name) ? name : null;
}

function animationShorthand(value) {
  return splitCssValue(value, ",").map((item) => {
    const tokens = cssTokens(item);
    // Tailwind v4 writes its looping animations as theme variables (#1567):
    // var(--animate-ping) is "ping 1s cubic-bezier(0, 0, 0.2, 1) infinite".
    // Custom property names are case-sensitive, so --animate-PING is a different
    // property; only the var() function name is case-insensitive.
    const themeVar = tokens
      .map((token) => /^[vV][aA][rR]\(\s*--animate-(pulse|ping|bounce)\s*(?:,[\s\S]*)?\)$/.exec(token)?.[1])
      .find(Boolean);
    const name = themeVar || tokens.map(decorativeAnimationName).find(Boolean) || null;
    const infinite = Boolean(themeVar) || tokens.some((token) => token.toLowerCase() === "infinite");
    return { name, infinite };
  });
}

// Selectors that look like loading UI, same test decorative-pulse uses (#383 / #580):
// `.spinner`, `.loader`, `.loading-dots`, `.skeleton`, `.shimmer`. Every comma-separated
// member must match; a mixed list (`.spinner, .card`) still counts as motion to report.
function isLoadingCssSelector(selector) {
  const parts = splitCssValue(selector, ",").filter(Boolean);
  return parts.length > 0 && parts.every((part) => /\b(?:spin|loader|loading|skeleton|shimmer)/i.test(part));
}

// Keyframe names a rule's animation: / animation-name: points at. Used so reduced-motion
// can skip a loading rule and the @keyframes it names the same way animate-spin is skipped.
function cssAnimationNames(body) {
  const names = [];
  const nonName = /^(?:none|infinite|alternate(?:-reverse)?|backwards|forwards|both|normal|reverse|running|paused|ease(?:-in(?:-out)?|-out)?|linear|step-(?:start|end)|steps?\([^)]*\)|cubic-bezier\([^)]*\))$/i;
  const uncommented = body.replace(/\/\*[\s\S]*?\*\//g, " ");
  for (const declaration of splitCssValue(uncommented, ";")) {
    const named = /^\s*animation-name\s*:\s*([\s\S]*?)\s*$/i.exec(declaration);
    if (named) {
      for (const part of splitCssValue(named[1].replace(/!\s*important\s*$/i, ""), ",")) {
        const name = part.trim().replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, "$1$2");
        if (name && !/^none$/i.test(name)) names.push(name);
      }
      continue;
    }
    const short = /^\s*animation\s*:\s*([\s\S]*?)\s*$/i.exec(declaration);
    if (!short) continue;
    const value = short[1].replace(/!\s*important\s*$/i, "").trim();
    if (/^none\b/i.test(value)) continue;
    for (const item of splitCssValue(value, ",")) {
      for (const token of cssTokens(item)) {
        if (/^-?(?:\d*\.)?\d+m?s$/i.test(token) || nonName.test(token)) continue;
        const name = token.replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, "$1$2");
        if (name) names.push(name);
        break;
      }
    }
  }
  return names;
}

// Loading-only animation: declarations and the @keyframes names they use (#580).
function loadingCssMotion(code, stack) {
  const keyframes = new Set();
  const animations = new Set();
  for (const sheet of stylesheets(code, stack)) {
    for (const m of matches(/(?<![^{};])[^{};]*\{([^{}]*)\}/, sheet.text)) {
      const body = m[1];
      const selector = m[0].slice(0, m[0].indexOf("{"));
      if (!isLoadingCssSelector(selector)) continue;
      const bodyAt = sheet.offset + m.index + m[0].indexOf("{") + 1;
      for (const a of matches(/\banimation\s*:\s*["'`]?(?!none\b)(?:[^;"'`\n]{0,500}?\d*\.?\d+m?s\b|[^;"'`\n]{0,500}?\bvar\(\s*--animate-(?!spin\b|none\b)[\w-]+\s*\))/, body)) {
        animations.add(bodyAt + a.index);
      }
      for (const a of matches(/\banimation-name\s*:/, body)) animations.add(bodyAt + a.index);
      for (const name of cssAnimationNames(body)) keyframes.add(name);
    }
  }
  return { keyframes, animations };
}

function longhandAnimationPlays(code, at) {
  let open = at;
  for (let depth = 0; --open >= 0; ) {
    if (code[open] === "}") depth++;
    else if (code[open] === "{" && depth-- === 0) break;
  }
  let close = at;
  for (let depth = 0; close < code.length; close++) {
    if (code[close] === "{") depth++;
    else if (code[close] === "}" && depth-- === 0) break;
  }
  let own = code.slice(open + 1, close);
  const from = Math.max(0, at - 1000);
  const attribute = /\bstyle\s*=\s*(["'])[^"'<>{}]*$/i.exec(code.slice(from, at));
  if (attribute) {
    const start = from + attribute.index + attribute[0].indexOf(attribute[1]) + 1;
    const end = code.indexOf(attribute[1], at);
    own = code.slice(start, end < 0 ? code.length : end);
  }
  while (/\{[^{}]*\}/.test(own)) own = own.replace(/\{[^{}]*\}/g, ";");
  let names;
  let durations;
  for (const declaration of splitCssValue(blankComments(own, "css"), ";")) {
    const property = /^\s*([\w-]+)\s*:\s*([\s\S]*?)\s*$/.exec(declaration);
    if (!property) continue;
    const value = property[2].replace(/!\s*important\s*$/i, "").trim();
    if (property[1].toLowerCase() === "animation-name") names = value;
    else if (property[1].toLowerCase() === "animation-duration") durations = value;
  }
  if (names === undefined || durations === undefined) return false;
  const nameList = splitCssValue(names, ",").map((name) =>
    name.trim().replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, "$1$2").trim());
  const durationList = splitCssValue(durations, ",").map((item) => {
    const match = /^((?:\d+(?:\.\d*)?|\.\d+))(ms|s)?$/i.exec(item.trim());
    if (!match) return null;
    const value = Number(match[1]);
    const unit = (match[2] || "").toLowerCase();
    if (!unit && value !== 0) return null;
    return unit === "ms" ? value / 1000 : value;
  });
  return nameList.some((name, index) => !/^none$/i.test(name) &&
    durationList[index % durationList.length] !== null && durationList[index % durationList.length] > 0);
}

function hasDecorativeLoop(selector, body) {
  if (isLoadingCssSelector(selector)) return false;

  const effective = {
    name: null,
    count: null,
  };
  let order = 0;
  const set = (key, value, important) => {
    const current = effective[key];
    if (!current || Number(important) > Number(current.important) ||
        (important === current.important && order >= current.order)) {
      effective[key] = { value, important, order };
    }
  };

  const uncommentedBody = body.replace(/\/\*[\s\S]*?\*\//g, " ");
  for (const declaration of splitCssValue(uncommentedBody, ";")) {
    const match = /^\s*(animation(?:-name|-iteration-count)?)\s*:\s*([\s\S]*?)\s*$/i.exec(declaration);
    order++;
    if (!match) continue;

    const property = match[1].toLowerCase();
    let value = match[2].trim();
    const important = /!\s*important\s*$/i.test(value);
    value = value.replace(/!\s*important\s*$/i, "").trim();

    if (property === "animation") {
      const items = animationShorthand(value);
      set("name", items.map((item) => item.name), important);
      set("count", items.map((item) => item.infinite), important);
    } else if (property === "animation-name") {
      set("name", splitCssValue(value, ",").map(decorativeAnimationName), important);
    } else {
      set("count", splitCssValue(value, ",").map((item) => item.toLowerCase() === "infinite"), important);
    }
  }

  const names = effective.name?.value || [];
  const counts = effective.count?.value || [];
  if (!names.length || !counts.length) return false;
  return names.some((name, index) => Boolean(
    name && !LOADING_ANIMATION_NAME.test(name) && counts[index % counts.length],
  ));
}

// Returns isTextBrush(index): true when the `brush =` at `index` sits inside a TextStyle(...),
// SpanStyle(...) or .copy(...) call, judged by the callee name in front of the innermost
// still-open `(`. Indexes must come in increasing order: one forward pass keeps the stack of
// open parens, and only the few characters before that `(` are read, so a file full of brushes
// is read once instead of once per brush (issue #612).
function textBrushes(code) {
  const open = [];
  const answers = new Map();
  let pos = 0;
  return (index) => {
    for (; pos < index; pos++) {
      if (code[pos] === "(") open.push(pos);
      else if (code[pos] === ")") open.pop();
    }
    if (!open.length) return false;
    const paren = open[open.length - 1];
    if (!answers.has(paren)) {
      let end = paren;
      while (end > 0 && /\s/.test(code[end - 1])) end--;
      answers.set(paren, /(?:(?:^|[^\w.])(?:TextStyle|SpanStyle)|\.copy)$/.test(code.slice(Math.max(0, end - 10), end)));
    }
    return answers.get(paren);
  };
}

function hasGradientBindingAt(code, variable, index) {
  const declaration = new RegExp(
    `\\bval\\s+${variable}(?:\\s*:\\s*[^=\\n]{1,100})?\\s*=\\s*(?:remember\\s*\\{\\s*)?Brush\\.\\w+Gradient\\b`,
    "g",
  );
  const beforeUse = code.slice(0, index);
  for (const match of matches(declaration, beforeUse)) {
    let from = match.index + match[0].length;
    if (code[from] === "(") from = closeOf(code, from);
    if (/remember\s*\{/.test(match[0])) {
      while (/\s/.test(code[from] || "")) from++;
      if (code[from] === "}") from++;
    }
    const region = bindingRegion(code.slice(from), variable);
    const use = index - from;
    if (use >= 0 && use < region.length && region.slice(use, use + variable.length) === variable) return true;
  }
  return false;
}

// Match messages inside log calls or error constructors still open at `index`.
// Issue #473: a returned or rejected Error can carry an internal message too. Issue #457: Kotlin throw has no "new"; Timber is Android's logger.
// A closed call leaves any following UI copy visible to the rule.
// Issue #640: println and Swift's fatalError family never reach the user. A bare
// error() throws only in Kotlin and a bare log() logs only in Dart; in JS both can be UI.
// Swift's older os_log(...) function logs too, with or without a log type first (issue #1137).
const STACK_LOG_CALLS = {
  swift: /(?<![\p{L}\p{N}\p{M}_$.])os_log\s*$/u,
  kotlin: /(?<![\w$.])error\s*$/,
  dart: /(?<![\w$.])(?:developer\.)?log\s*$/,
};
// #1417: hits on one long line come in order, so the scan picks up where the last hit stopped
// instead of rereading the line from its start each time. The result is the same as a fresh scan.
let logCallScan = null;
function cachedLineStart(code, index, prev) {
  if(prev && prev.code === code && prev.index <= index && !code.slice(prev.index, index + 1).includes("\n")) {
    return prev.lineStart;
  }

  return code.lastIndexOf("\n", index) + 1;
}

function insideLogCall(code, index, stack) {
  const prev = logCallScan;
  const lineStart = cachedLineStart(code, index, prev);
  let start = lineStart;
  for (let lines = 0; lines < 20 && start > 0; lines++) start = code.lastIndexOf("\n", start - 2) + 1;
  start = Math.max(start, Math.min(lineStart, index - 4000));
  const calls = /(?:\b(?:console|logger|log|Log|Timber)\.\w+|\b(?:print|println|debugPrint|NSLog|fatalError|preconditionFailure|assertionFailure)|throw\s+(?:new\s+)?[\w$]+(?:\.[\w$]+)*|\bnew\s+[\w$]*Error)\s*$/;
  const resume = prev && prev.code === code && prev.stack === stack && prev.start === start && prev.pos <= index;
  const open = resume ? prev.open : [];
  let quote = resume ? prev.quote : null;
  let escapes = resume ? prev.escapes : true;
  let i = resume ? prev.pos : start;
  for (; i < index; i++) {
    const c = code[i];
    if (quote) {
      if (escapes && c === "\\") i++;
      else if (c === quote || (c === "\n" && quote !== "`")) quote = null;
    } else if (stack === "swift" && c === '"' && code[i - 1] === "#") {
      i = skipSwiftRawString(code, i) - 1;
    } else if ((c === '"' && TRIPLE_QUOTE_STACKS.has(stack) && code.startsWith('"""', i)) || (c === "'" && stack === "dart" && code.startsWith("'''", i))) {
      i = skipTripleQuoted(code, i, stack === "kotlin" || (stack === "dart" && dartRawQuote(code, i))) - 1;
    } else if ((c === '"' || c === "'" || c === "`") && !proseApostrophe(code, i)) {
      quote = c;
      escapes = stack !== "dart" || !dartRawQuote(code, i);
    }
    else if (c === "/" && isRegexStart(code, i)) i = skipRegex(code, i) - 1;
    else if (c === "(") {
      const before = code.slice(Math.max(start, i - 60), i);
      open.push(calls.test(before) || Boolean(STACK_LOG_CALLS[stack]?.test(before)));
    }
    else if (c === ")") open.pop();
  }

  logCallScan = { code, stack, start, pos: i, open, quote, escapes, index, lineStart };

  return open.includes(true);
}

// Issue #981: copy shown as a sample inside a <code> or <pre> element that is
// still open at `index` (a docs page or style guide) is not shown as UI copy.
// Each tag is checked on its own, so a greeting after a closed </code> still
// counts, and <preview> or <codeblock-header> are not code tags.
function insideCodeSample(code, index) {
  const before = code.slice(0, index);
  return ["code", "pre"].some((tag) => {
    let opened = -1;
    let closed = -1;
    for (const m of before.matchAll(new RegExp(`<(/?)${tag}(?=[\\s>])`, "gi"))) {
      if (m[1]) closed = m.index;
      else opened = m.index;
    }
    return opened > closed;
  });
}

// The modifiers chained at pos, like .fill(...).frame(...) { ... }, as [{ name, arg }], up to 12
function swiftModifierChain(text, pos) {
  const mods = [];
  for(let step = 0; step < 12 && pos !== -1; step++) {
    const mod = /^\s*\.(\w+)/.exec(text.slice(pos));
    const end = mod ? modifierArgEnd(text, pos + mod[0].length) : -1;
    if(end === -1) {
      break;
    }

    mods.push({ name: mod[1], arg: text.slice(pos + mod[0].length, end) });
    pos = end;
  }

  return { mods, end: Math.max(pos, 0) };
}

// End of a modifier's (...) argument and trailing { ... } closure, -1 when one is not closed
function modifierArgEnd(text, from) {
  let end = from;
  for(const open of [/^[ \t]*\(/, /^[ \t]*\{/]) {
    const hit = open.exec(text.slice(end));
    if(!hit) {
      continue;
    }

    end = closeIndex(text, end + hit[0].length - 1);
    if(end === -1) {
      return -1;
    }
  }

  return end;
}

// The text with everything inside brackets blanked, so only its top level is left at the same offsets
function flattenNested(text) {
  const chars = text.split("");
  const open = [];
  let quote = null;
  for(let i = 0; i < text.length; i++) {
    const c = text[i];
    if(quote) {
      if(c === "\\") {
        i++;
      } else if(c === quote || (c === "\n" && quote !== "`")) {
        quote = null;
      }
    } else if((c === '"' || c === "'" || c === "`") && !proseApostrophe(text, i)) {
      quote = c;
    } else if("([{".includes(c)) {
      open.push(i);
    } else if(open.length && "([{".indexOf(text[open[open.length - 1]]) === ")]}".indexOf(c) && ")]}".includes(c)) {
      const from = open.pop();
      if(!open.length) {
        chars.fill(" ", from + 1, i);
      }
    }
  }

  return chars.join("");
}

// Index just past the bracket that closes the one at `open`.
function closeIndex(text, open, regexes = false) {
  const pairs = { "(": ")", "{": "}", "[": "]" };
  const opener = text[open];
  const closer = pairs[opener];
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote || (c === "\n" && quote !== "`")) quote = null;
    } else if ((c === '"' || c === "'" || c === "`") && !proseApostrophe(text, i)) quote = c;
    else if (regexes && c === "/" && isRegexStart(text, i)) i = skipRegex(text, i) - 1;
    else if (c === opener) depth++;
    else if (c === closer && --depth === 0) return i + 1;
  }
  return -1;
}

// The text of a function defined in the file under `name`: function name(...) { ... },
// const name = (...) => { ... } or an expression arrow up to the end of its statement.
function handlerBody(code, name) {
  const id = name.replace(/\$/g, "\\$");
  const def = new RegExp(`(?<![\\w$.])(?:function\\s*\\*?\\s*${id}\\s*\\(|(?:const|let|var)\\s+${id}\\s*=)`).exec(code);
  if (!def) return "";
  const from = def.index + def[0].length;
  const arrow = /^[^;{]*?=>\s*(?=[^\s{])/.exec(code.slice(from));
  if (arrow) {
    const rest = code.slice(from + arrow[0].length);
    return rest.slice(0, rest.search(/[;\n]|$/));
  }
  const brace = code.indexOf("{", from);
  if (brace < 0) return "";
  const end = closeIndex(code, brace, true);
  return end < 0 ? "" : code.slice(brace, end);
}

// Whether `index` sits in the condition of an @supports rule (any case, any length): the
// nearest @supports before it, with no "{", "}", ";", "<" or ">" between them outside quotes.
// The tag brackets keep prose like <p>Use @supports</p> from counting as CSS.
function insideSupportsCondition(code, index) {
  const at = code.slice(0, index).toLowerCase().lastIndexOf("@supports");
  if (at < 0 || /[\w-]/.test(code[at + 9] ?? "")) return false;
  let quote = null;
  for (let i = at + 9; i < index; i++) {
    const c = code[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if ("{};<>".includes(c)) return false;
  }
  return true;
}

function closeOf(text, open) {
  const end = closeIndex(text, open);
  return end < 0 ? text.length : end;
}

// The top-level keys of the object literal that opens at code[open]
function objectKeys(code, open) {
  const keys = [];
  for (const item of expressionItems(code, open + 1, closeOf(code, open))) {
    const key = /^\s*(["'`]?)([^"'`:,\s][^"'`:,]*?)\1\s*:/.exec(item);
    if(key) {
      keys.push(key[2]);
    }
  }

  return keys;
}

// Split expressions at top-level separators, skipping nested groups and literals.
function* expressionItems(code, from, to, separator = /,/y) {
  let start = from;
  for (let i = from; i < to; i++) {
    separator.lastIndex = i;
    if (separator.test(code)) {
      yield code.slice(start, i);
      start = separator.lastIndex;
      i = start - 1;
      continue;
    }
    const literalEnd = skipExpressionLiteral(code, i, to);
    if (literalEnd !== i) {
      i = literalEnd - 1;
    } else if ("([{".includes(code[i])) {
      const end = closeIndex(code, i);
      if (end === -1 || end > to) return;
      i = end - 1;
    }
  }
  if (start < to) yield code.slice(start, to);
}

// Read a named argument, or the first positional one even if named options precede it.
function namedCallArgument(code, from, to, name) {
  for (const item of expressionItems(code, from, to)) {
    if (name) {
      name.lastIndex = 0;
      if (name.test(item)) return item.slice(name.lastIndex);
    } else if (item.trim() && !/^\s*[A-Za-z_$][\w$]*\s*:/.test(item)) {
      return item;
    }
  }
  return "";
}

// Issue #1154 follow-up (PR #1181): dividing a fontSize by the font scale
// cancels the scaling React Native applies, so the text never grows — the same
// result as allowFontScaling={false}. The key may be quoted ("fontSize" or
// 'fontSize'), so it is found in the raw code and checked against the string
// literals: a quoted key is a standalone literal, and a bare key must not sit
// inside one, so the same text inside a string stays quiet. The value is read
// in the blanked source (strings and comments are spaces there, offsets
// unchanged), so a slash inside a string or a comment cannot count as the
// division, and a key inside a comment cannot scan into the next line.
function fontSizeDividedByScale(code, stack) {
  const noComment = blankComments(code, stack);
  const blanked = blankLiterals(noComment, stack);
  const literals = stringLiterals(code, stack);
  const hits = [];
  const scaleAt = /(?:PixelRatio\s*\.\s*getFontScale\s*\(\s*\)|(?:[\w$]+\s*\.\s*)?fontScale(?![\w$]))/y;
  for (const m of matches(/(?<![\w$])(["']?)fontSize\1\s*:/g, code)) {
    // A key inside a comment is blanked in noComment; a quoted key inside a
    // larger string is not a standalone literal.
    if (noComment.slice(m.index, m.index + m[0].length) !== m[0]) continue;
    if (m[1]
      ? !literals.some((l) => l.start === m.index && l.contents === "fontSize" && l.closed)
      : literals.some((l) => m.index >= l.from && m.index < l.from + l.contents.length)) continue;
    if (fontSizeValueDivided(blanked, m.index + m[0].length, scaleAt)) hits.push(m.index);
  }
  return hits;
}

// Scan one fontSize value in the blanked source for a division by the font
// scale. Stops at the first top-level property boundary (, ; } ) ]); commas
// and newlines inside nested groups do not end the value, so a compound
// numerator such as Math.min(16, 20) and a value split over lines still count
// (PR #1181 follow-up). A slash inside nested parens still counts, as the old
// regex allowed it.
function fontSizeValueDivided(text, from, scaleAt) {
  let depth = 0;
  const limit = Math.min(text.length, from + 2000);
  let i = from;
  while (i < limit && /\s/.test(text[i])) i++;
  for (; i < limit; i++) {
    const c = text[i];
    if (c === "(" || c === "[") depth++;
    else if (c === "{") {
      if (depth === 0) return false;
      depth++;
    } else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return false;
      depth--;
    } else if (depth === 0 && (c === "," || c === ";")) return false;
    else if (c === "/") {
      if (text[i + 1] === "=") continue;
      let j = i + 1;
      while (j < limit && /\s/.test(text[j])) j++;
      while (j < limit && text[j] === "(") {
        j++;
        while (j < limit && /\s/.test(text[j])) j++;
      }
      scaleAt.lastIndex = j;
      if (scaleAt.test(text)) return true;
    }
  }
  return false;
}

// The width: of the nearest call around index that sets one, like the Container
// holding a BoxDecoration. null when it is missing or not a plain number.
function enclosingDartWidth(dart, index, budget) {
  const from = Math.max(0, index - 600);
  const calls = [...dart.slice(from, index).matchAll(/\b[A-Z]\w*\s*\(/g)];
  for (let idx = calls.length - 1; idx >= 0; idx--) {
    const open = from + calls[idx].index + calls[idx][0].length - 1;
    const close = closeIndex(dart, open);
    budget.spent += (close >= 0 ? close : dart.length) - open;
    if(close !== -1 && close <= index) {
      continue;
    }

    const end = close === -1 ? dart.length : close - 1;
    const width = namedCallArgument(dart, open + 1, end, /\s*width\s*:\s*/y).trim();
    if(width) {
      return /^\d+(?:\.\d+)?$/.test(width) ? +width : null;
    }
  }

  return null;
}

function typeArgumentsEnd(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "<") depth++;
    else if (text[i] === ">" && text[i - 1] !== "-") {
      if (--depth === 0) return i + 1;
    }
  }
  return -1;
}

// The trailing lambda of an effect or remember call runs code and draws no rows (issue #845).
function blankEffectBlocks(text) {
  const effect = /(?<![\w$.])(?:androidx\.compose\.runtime\.)?(LaunchedEffect|DisposableEffect|SideEffect|remember)\b/g;
  const out = text.split("");
  for (let m; (m = effect.exec(text)); ) {
    let i = m.index + m[0].length;
    while (/\s/.test(text[i] ?? "")) i++;
    if (m[1] === "remember" && text[i] === "<") {
      const end = typeArgumentsEnd(text, i);
      if (end < 0) continue;
      i = end;
      while (/\s/.test(text[i] ?? "")) i++;
    }
    // Compose's SideEffect takes only its effect lambda. A call with arguments
    // before a trailing lambda may be an unrelated user composable of that name.
    if (m[1] === "SideEffect" && text[i] === "(") continue;
    if (text[i] === "(") {
      i = closeOf(text, i);
      while (/\s/.test(text[i] ?? "")) i++;
    }
    if (text[i] !== "{") continue;
    const end = closeOf(text, i);
    for (let k = i + 1; k < end; k++) if (out[k] !== "\n") out[k] = " ";
    effect.lastIndex = end;
  }
  return out.join("");
}

// `text` with every nested { ... } blanked (newlines kept), so a scan of an
// object body sees only its top-level keys. Pass "(" to blank argument lists instead.
function topLevelOnly(text, opener = "{") {
  const parts = [];
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== opener) continue;
    const end = closeOf(text, i);
    parts.push(text.slice(from, i), text.slice(i, end).replace(/[^\n]/g, " "));
    from = end;
    i = end - 1;
  }
  parts.push(text.slice(from));
  return parts.join("");
}

function callEnd(text, open, from = open, budget) {
  const end = closeIndex(text, open, true);
  if (budget) budget.spent += (end >= 0 ? end : text.length) - open;
  if (end >= 0) return end;
  const eol = text.indexOf("\n", from);
  return eol < 0 ? text.length : eol;
}

/**
 * The `cn(...)` / `clsx(...)` calls of a file as `[open, end]` pairs, outermost only: a Tailwind class string can
 * carry its gradient stops, its focus style or its motion variant in another string of the same call. One pass
 * per rule, so a file of such strings no longer pays for the prefix before every match (#616, #615).
 */
function tailwindCallScopes(code) {
  const calls = [];
  const budget = { spent: 0 };
  for (const c of matches(/\b(?:cn|cx|clsx|classnames|classNames|twMerge|twJoin)\s*\(/, code)) {
    if (calls.length && c.index < calls[calls.length - 1][1]) continue;
    if (budget.spent > SCAN_BUDGET) break;
    const open = c.index + c[0].length - 1;
    calls.push([open, callEnd(code, open, open, budget)]);
  }
  return calls;
}

/** The call in `scopes` that holds `index`, or null. `state.next` walks forward as the matches ascend. */
function callHolding(scopes, index, state) {
  while (state.next < scopes.length && scopes[state.next][1] <= index) state.next++;
  return state.next < scopes.length && scopes[state.next][0] < index ? scopes[state.next] : null;
}

// The part of `rest` (the text after a gradient's constructor) during which
// `variable` still holds that gradient: up to the end of the enclosing block,
// or up to the variable's next assignment. A declaration of the same name in a
// nested block (a helper's own `const g`) or a parameter of that name (`g => ...`)
// shadows it and does not end it; the shadowed text is blanked.
function bindingRegion(rest, variable) {
  let depth = 0;
  let blockEnd = rest.length;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "{") depth++;
    else if (rest[i] === "}" && --depth < 0) { blockEnd = i; break; }
  }
  const region = rest.slice(0, blockEnd);
  const closeAt = new Map();
  const open = [];
  for (let i = 0; i < region.length; i++) {
    if (region[i] === "{") open.push(i);
    else if (region[i] === "}") closeAt.set(open.pop(), i);
  }
  const blockEndOf = (brace) => closeAt.get(brace) ?? region.length;

  const events = [];
  const write = new RegExp(`(?<![\\w$.])(?:(const|let|var|val)\\s+)?${variable}(?:\\s*:\\s*[^=;\\n]{1,100})?\\s*=(?![=>])`, "g");
  for (const m of matches(write, region)) {
    events.push({ index: m.index, declares: Boolean(m[1]), shadows: null });
  }
  const bodyEnd = (from) => {
    let body = from;
    while (/\s/.test(region[body] ?? "")) body++;
    return region[body] === "{" ? blockEndOf(body) : expressionEnd(region, body);
  };
  const arrow = new RegExp(`(?<![\\w$.])${variable}\\s*=>`, "g");
  for (const m of matches(arrow, region)) {
    events.push({ index: m.index, shadows: () => bodyEnd(m.index + m[0].length) });
  }
  const arrowParams = /\(([^()]*)\)\s*(?::[^=;{}()]+)?=>/g;
  for (const m of matches(arrowParams, region)) {
    if (declaresParameter(m[1], variable)) events.push({ index: m.index, shadows: () => bodyEnd(m.index + m[0].length) });
  }
  const functionParams = /\b(?:function\b\s*[\w$]*|fun\s+[\w$.]+|func\s+[\w$]+)\s*(?:<[^>()]*>)?\s*\(([^()]*)\)/g;
  for (const m of matches(functionParams, region)) {
    if (!declaresParameter(m[1], variable)) continue;
    const body = /^[^;{}=()]*\{/.exec(region.slice(m.index + m[0].length));
    if (body) events.push({ index: m.index, shadows: () => blockEndOf(m.index + m[0].length + body[0].length - 1) });
  }
  const lambdaParams = new RegExp(`\\{\\s*(?:[\\w$]+\\s*,\\s*)*(?<![\\w$.])${variable}\\s*(?:,\\s*[\\w$]+\\s*)*(?:->|\\bin\\b)`, "g");
  for (const m of matches(lambdaParams, region)) {
    events.push({ index: m.index, shadows: () => blockEndOf(m.index) });
  }
  events.sort((a, b) => a.index - b.index);

  const enclosing = [];
  let scanned = 0;
  let shadowedUntil = 0;
  let end = region.length;
  const shadowed = [];
  for (const event of events) {
    if (event.index < shadowedUntil) continue;
    for (; scanned < event.index; scanned++) {
      if (region[scanned] === "{") enclosing.push(scanned);
      else if (region[scanned] === "}") enclosing.pop();
    }
    let shadowEnd;
    if (event.shadows) shadowEnd = event.shadows();
    else if (enclosing.length === 0 || !event.declares) { end = event.index; break; }
    else shadowEnd = blockEndOf(enclosing[enclosing.length - 1]);
    shadowed.push([event.index, shadowEnd]);
    shadowedUntil = Math.max(shadowedUntil, shadowEnd);
  }
  if (shadowed.length === 0) return region.slice(0, end);
  const chars = region.slice(0, end).split("");
  for (const [from, to] of shadowed) {
    for (let i = from; i < Math.min(to, end); i++) if (chars[i] !== "\n") chars[i] = " ";
  }
  return chars.join("");
}

function declaresParameter(params, variable) {
  const name = new RegExp(`(?<![\\w$])${variable}\\??$`);
  return params.split(",").some((part) => name.test(part.replace(/=[\s\S]*$/, "").replace(/:[\s\S]*$/, "").trim()));
}

function expressionEnd(text, from) {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (depth === 0) return i;
      depth--;
    } else if (depth === 0 && (c === "," || c === ";" || (c === "\n" && !continuesLine(text, i)))) return i;
  }
  return text.length;
}

function continuesLine(text, newline) {
  const before = text.slice(Math.max(0, newline - 80), newline).trimEnd();
  if (/(?:&&|\|\||\?\?|[?:+\-*\/%=])$/.test(before)) return true;
  return /^\s*(?:[?:.]|&&|\|\||[+\-*\/%]\s)/.test(text.slice(newline + 1, newline + 80));
}

const COLOR_SIGN =/#[0-9a-fA-F]{3,8}\b|0x[0-9a-fA-F]{6,8}\b|\b(?:rgba?|hsla?|oklch|oklab)\(|\bColors?\.\w|\.(?:purple|indigo|pink|blue|red|green|orange|yellow|white|black|gray|grey)\b/;

// The text that holds the colors of the gradient named at `start`, so a color
// after it (the next CSS rule, a child element's style, the next statement)
// is never read as one of its stops (issue #67). Empty when the name is not a
// gradient definition, e.g. a type like GradientDrawable.Orientation.
function gradientScope(text, start, name) {
  // An element: <LinearGradient colors={...}>, <gradient android:startColor=.../>,
  // or an SVG <linearGradient> whose colors sit on its <stop> children. Other
  // children (an expo-linear-gradient's <Text>) are content, not stops.
  if (name.startsWith("<") || text[start - 1] === "<") {
    const end = tagEnd(text, start);
    if (end === -1) return text.slice(start, text.indexOf("\n", start) >>> 0);
    let scope = text.slice(start, end + 1);
    if (text[end - 1] !== "/") {
      const close = text.indexOf(`</${name.replace(/^</, "")}`, end);
      const body = text.slice(end + 1, close === -1 ? text.length : close);
      // tagEnd() skips "{...}", so a ">" in a JSX expression (offset={i > 0 ...})
      // does not cut the tag before its stopColor.
      for (const stop of matches(/<stop\b/i, body)) {
        const stopEnd = tagEnd(body, stop.index);
        scope += body.slice(stop.index, stopEnd === -1 ? body.length : stopEnd + 1);
      }
    }
    return scope;
  }
  // A call: linear-gradient(...), LinearGradient(colors: ...), Brush.linearGradient(...).
  const paren = start + name.length + (text.slice(start + name.length).match(/^\s*/)?.[0].length ?? 0);
  if (text[paren] !== "(") return "";
  const end = closeOf(text, paren);
  let scope = text.slice(start, end);
  if (COLOR_SIGN.test(scope.slice(name.length))) return scope;
  // A constructor that takes no colors (canvas createLinearGradient, Android
  // GradientDrawable()): they come in a Kotlin .apply { } block right after,
  // or in calls on the variable it is assigned to, for as long as that
  // variable holds it (until it is assigned again).
  const apply = /^\s*\.apply\s*\{/.exec(text.slice(end));
  if (apply) scope += text.slice(end, closeOf(text, end + apply[0].length - 1));
  // The assignment may sit on the line above: "const g =\n  ctx.create...".
  const assigned = /([A-Za-z_$][\w$]*)\s*(?::\s*[\w$.]+[?!]?\s*)?=\s*(?:new\s+)?[\w$.]*$/.exec(text.slice(Math.max(0, start - 200), start));
  if (assigned) {
    // Identifier characters only, so "$" is the one character to escape. The
    // lookbehind is the identifier boundary: \b fails before "$g", and a
    // preceding "." would make it another object's member (other.g).
    const variable = assigned[1].replace(/\$/g, "\\$");
    const region = bindingRegion(text.slice(end), variable);
    // A self./this. receiver is the same variable (a Swift or JS property).
    const recv = "(?<![\\w$.])(?:(?:self|this)\\.)?";
    for (const call of matches(new RegExp(`${recv}${variable}\\.(?:addColorStop|setColors)\\s*\\(|${recv}${variable}\\.colors\\s*=(?!=)`), region)) {
      const after = call.index + call[0].length;
      let tail;
      if (call[0].endsWith("(")) {
        tail = closeOf(region, after - 1);
      } else {
        // `.colors = intArrayOf(...)` may span lines: read the value through
        // its closing bracket, or to the end of the line for a plain value.
        const at = after + /^\s*(?:new\s+)?[\w$.]*\s*/.exec(region.slice(after))[0].length;
        tail = "([{".includes(region[at]) ? closeOf(region, at) : region.indexOf("\n", call.index) >>> 0;
      }
      scope += region.slice(call.index, tail);
    }
  }
  return scope;
}

// ---------- rules ----------
// Each rule gets ctx { code, stack, file } and returns indexes into code.

// A Swift file that imports AppKit or Cocoa outside any #if, and never imports
// UIKit, builds for macOS only: AppKit does not exist on iOS. macOS does not
// support Dynamic Type for third-party apps, so a fixed size there is not a
// tell. An import inside #if os(macOS) says nothing, since the rest of the
// file may build for iOS.
function macOnlySwift(code) {
  const imports = /^[ \t]*(?:@\w+[ \t]+)*(?:(?:public|package|internal|fileprivate|private)[ \t]+)?import[ \t]+(?:(?:class|struct|enum|protocol|typealias|func|var|let)[ \t]+)?(\w+)/;
  let depth = 0;
  let appKit = false;
  for (const line of code.split("\n")) {
    if (/^[ \t]*#if\b/.test(line)) depth++;
    else if (/^[ \t]*#endif\b/.test(line)) depth = Math.max(0, depth - 1);
    const m = imports.exec(line);
    if (!m) continue;
    if (m[1] === "UIKit") return false;
    if (depth === 0 && (m[1] === "AppKit" || m[1] === "Cocoa")) appKit = true;
  }
  return appKit;
}

function matchOpenBackward(code, closeIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    const c = code[i];
    if (c === '"') {
      i--;
      while (i >= 0) {
        if (code[i] === '"') {
          let slashes = 0;
          while (i - 1 - slashes >= 0 && code[i - 1 - slashes] === "\\") slashes++;
          if (slashes % 2 === 0) break;
        }
        i--;
      }
      continue;
    }
    if (c === closeCh) depth++;
    else if (c === openCh && --depth === 0) return i;
  }
  return -1;
}

// True when the `.ignoresSafeArea` / `.edgesIgnoringSafeArea` at `index` sits
// on a background/decorative view (even across a multi-line call or modifier
// chain) or directly inside a `.background(...)` / `.background { ... }`.
function isBackgroundSafeArea(code, index) {
  // Map (MapKit) and VideoPlayer (AVKit) run edge to edge by design (issue #1203).
  const BG_CONSTRUCTOR = /^(?:Color|\w*Image|Rectangle|Divider|\w*Gradient|Circle|Capsule|Ellipse|RoundedRectangle|UnevenRoundedRectangle|Map|VideoPlayer)$/;
  // 1) Directly inside a still-open `.background(` or `.background {`.
  const limit = Math.max(0, index - 4000);
  let pDepth = 0;
  let bDepth = 0;
  for (let i = index - 1; i >= limit; i--) {
    const c = code[i];
    if (c === '"') {
      i--;
      while (i >= limit) {
        if (code[i] === '"') {
          let slashes = 0;
          while (i - 1 - slashes >= 0 && code[i - 1 - slashes] === "\\") slashes++;
          if (slashes % 2 === 0) break;
        }
        i--;
      }
      continue;
    }
    if (c === ")") pDepth++;
    else if (c === "(") {
      if (pDepth > 0) pDepth--;
      else {
        if (/\.background\s*$/.test(code.slice(Math.max(0, i - 32), i))) return true;
        break;
      }
    } else if (c === "}") bDepth++;
    else if (c === "{") {
      if (bDepth > 0) bDepth--;
      else {
        let head = i - 1;
        while (head >= 0 && /\s/.test(code[head])) head--;
        if (head >= 0 && code[head] === ")") {
          const open = matchOpenBackward(code, head, "(", ")");
          if (open !== -1) head = open - 1;
        }
        if (/\.background\s*$/.test(code.slice(Math.max(0, head - 31), head + 1))) return true;
        break;
      }
    }
  }
  // 2) Walk backwards through the receiver's modifier chain to its root view.
  let i = index - 1;
  let links = 0;
  while (i >= 0 && links++ < 64) {
    while (i >= 0 && /[\s?!]/.test(code[i])) i--;
    if (i < 0) return false;
    if (code[i] === ")") {
      const open = matchOpenBackward(code, i, "(", ")");
      if (open === -1) return false;
      let end = open - 1;
      while (end >= 0 && /\s/.test(code[end])) end--;
      let start = end;
      while (start >= 0 && /\w/.test(code[start])) start--;
      const name = code.slice(start + 1, end + 1);
      if (BG_CONSTRUCTOR.test(name)) return true;
      let dot = start;
      while (dot >= 0 && /\s/.test(code[dot])) dot--;
      if (dot >= 0 && code[dot] === ".") {
        i = dot - 1;
        continue;
      }
      // A background type starts with a capital: BackgroundView(), AppBackground() (issue #1142).
      return /[bB]ackground|Gradient/.test(name);
    }
    if (code[i] === "}") {
      const open = matchOpenBackward(code, i, "{", "}");
      if (open === -1) return false;
      let head = open - 1;
      while (head >= 0 && /\s/.test(code[head])) head--;
      if (head >= 0 && code[head] === ")") {
        const pOpen = matchOpenBackward(code, head, "(", ")");
        if (pOpen === -1) return false;
        head = pOpen - 1;
        while (head >= 0 && /\s/.test(code[head])) head--;
      }
      let start = head;
      while (start >= 0 && /\w/.test(code[start])) start--;
      let dot = start;
      while (dot >= 0 && /\s/.test(code[dot])) dot--;
      if (dot >= 0 && code[dot] === ".") {
        i = dot - 1;
        continue;
      }
      // A root view with a trailing closure: Map(...) { Marker(...) } (issue #1203).
      return /^(?:Map|VideoPlayer)$/.test(code.slice(start + 1, head + 1));
    }
    if (/\w/.test(code[i])) {
      let cur = i;
      while (cur >= 0 && /\w/.test(code[cur])) {
        let start = cur;
        while (start >= 0 && /\w/.test(code[start])) start--;
        const name = code.slice(start + 1, cur + 1);
        if (BG_CONSTRUCTOR.test(name) || /[bB]ackground|Gradient/.test(name)) return true;
        let dot = start;
        while (dot >= 0 && /\s/.test(code[dot])) dot--;
        if (dot < 0 || code[dot] !== ".") break;
        cur = dot - 1;
        while (cur >= 0 && /[\s?!]/.test(code[cur])) cur--;
      }
      return false;
    }
    return false;
  }
  return false;
}

const CSS_LENGTH_UNIT = "(?:px|rem|em|ex|ch|cap|ic|lh|rlh|vh|vw|vi|vb|vmin|vmax|svh|svw|svi|svb|svmin|svmax|lvh|lvw|lvi|lvb|lvmin|lvmax|dvh|dvw|dvi|dvb|dvmin|dvmax|cqw|cqh|cqi|cqb|cqmin|cqmax|cm|mm|q|in|pt|pc)";
const CSS_NUM_LENGTH = new RegExp(`^[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?${CSS_LENGTH_UNIT}?$`, "i");
const CSS_TPL_LENGTH = new RegExp(`^\\$\\{.+\\}${CSS_LENGTH_UNIT}?$`, "i");
const CSS_MATH_FN = /^(?:calc|min|max|clamp|abs|sign|round|mod|rem|env)\(/i;
const CSS_SHADOW_KW = /^(?:inset|!important|none|inherit|initial|unset|revert|revert-layer)$/i;

function shadowTokens(layer) {
  const tokens = [];
  let paren = 0;
  let brace = 0;
  let start = -1;
  for (let i = 0; i <= layer.length; i++) {
    const c = layer[i];
    if (c === "(") {
      if (start === -1) start = i;
      paren++;
    } else if (c === ")" && paren > 0) {
      paren--;
    } else if (c === "$" && layer[i + 1] === "{") {
      if (start === -1) start = i;
      brace++;
      i++;
    } else if (c === "{" && brace > 0) {
      brace++;
    } else if (c === "}" && brace > 0) {
      brace--;
    } else if ((i === layer.length || /\s/.test(c)) && paren === 0 && brace === 0) {
      if (start !== -1) {
        tokens.push(layer.slice(start, i));
        start = -1;
      }
    } else if (start === -1 && i < layer.length && !/\s/.test(c)) {
      start = i;
    }
  }
  return tokens;
}

function glowLayers(list, stack) {
  const layers = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= list.length; i++) {
    const c = list[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if ((c === "," && depth === 0) || i === list.length) {
      layers.push(list.slice(start, i));
      start = i + 1;
    }
  }
  return layers.filter((layer) => {
    const tokens = shadowTokens(layer);
    const isFixedLength = (t) => CSS_NUM_LENGTH.test(t) || CSS_TPL_LENGTH.test(t) || CSS_MATH_FN.test(t);
    const hasNonVarColor = tokens.some((t) => !isFixedLength(t) && !CSS_SHADOW_KW.test(t) && !/^var\(/i.test(t));
    let colorVarIdx = -1;
    if (!hasNonVarColor) {
      colorVarIdx = tokens.findIndex((t) => /^var\(/i.test(t) && isGlowValue(t, stack));
      if (colorVarIdx === -1) {
        for (let i = tokens.length - 1; i >= 0; i--) {
          if (/^var\(/i.test(tokens[i])) { colorVarIdx = i; break; }
        }
      }
    }
    const lengths = tokens.filter((t, i) => isFixedLength(t) || (/^var\(/i.test(t) && i !== colorVarIdx));
    return lengths.length === 0 || (lengths.length >= 3 && (!CSS_NUM_LENGTH.test(lengths[2]) || parseFloat(lengths[2]) > 0));
  });
}

function isGlowValue(value, stack) {
  if (!value) return false;
  // Issue #977: the neutral names describe the color, not its alpha, so the
  // arguments of withOpacity(...), withValues(...) and withAlpha(...) are
  // blanked first: Colors.purple.withOpacity(shadowOpacity) is still purple.
  let colorOnly = value;
  for (const m of matches(/\.with(?:Opacity|Values|Alpha)\s*\(/, value)) {
    const open = m.index + m[0].length - 1;
    const close = closeOf(value, open);
    colorOnly = colorOnly.slice(0, open + 1) + " ".repeat(Math.max(0, close - open - 2)) + colorOnly.slice(close - 1);
  }
  if (/black|gray|grey|shadow|\.primary\b|label|0x[0-9a-f]{2}000000|#000(?:000)?(?:[0-9a-f]{2})?\b|#000[0-9a-f]\b|rgba?\([\s_]*0(?:[\s_]*,[\s_]*|[\s_]+)0(?:[\s_]*,[\s_]*|[\s_]+)0/i.test(colorOnly)) return false;
  const named = /(?:\.|Colors\.|Color\.|\b)(?:system)?(?:(?:purple|deepPurple|indigo|violet|pink|magenta|fuchsia|lightBlue|blue|cyan|teal|mint|sky)(?:Accent)?|accentColor|accent)\b/i.test(value.replace(/\b(?:red|green|blue|alpha)\s*[:=]/g, ""));
  const hex = hexColors(value, stack).some(isSaturated);
  const rgbRe = /rgba?\([\s_]*(\d+(?:\.\d+)?)(%?)(?:[\s_]*,[\s_]*|[\s_]+)(\d+(?:\.\d+)?)(%?)(?:[\s_]*,[\s_]*|[\s_]+)(\d+(?:\.\d+)?)(%?)/g;
  let rgbSat = false;
  let rgb;
  while ((rgb = rgbRe.exec(value))) {
    const channels = [[rgb[1], rgb[2]], [rgb[3], rgb[4]], [rgb[5], rgb[6]]].map(([n, pct]) => (pct ? +n * 2.55 : +n));
    if (Math.max(...channels) - Math.min(...channels) > 60) { rgbSat = true; break; }
  }
  const spaces = [
    ...cssFunctionColors(value.replace(/\brgba?\([^)]*\)/gi, "")),
    ...swiftRgbColors(value.replace(/\bUIColor\(/g, "Color(")),
    ...composeColors(value),
    ...flutterColors(value),
  ].some(isSaturated);
  return named || hex || rgbSat || spaces;
}

const SCAN_BUDGET = 10_000_000;

// HTML reads tag and attribute names in any case: <IMG ALT="Logo"> is <img alt="Logo">.
// In an HTML file or template, lower each name written all in capitals, outside the quoted
// values, so a rule's lowercase patterns read it. A name with a lowercase letter is left as it
// is: Angular templates are .html files too, and there `routerLink` and `ngSrc` keep their case.
// Offsets do not change.
function lowerHtmlNames(code, file) {
  if (!/\.(?:html?|twig|njk|liquid|hbs|handlebars|ejs|html\.erb|blade\.php)$/i.test(file || "")) return code;
  return code.replace(/<\/?[A-Za-z][^<>"']*(?:(?:"[^"]*"|'[^']*')[^<>"']*)*/g, (tag) =>
    tag.replace(/"[^"]*"|'[^']*'|[^"']+/g, (part) =>
      // An unquoted value (id=SR-ONLY) is a value, not a name, and keeps its case.
      part[0] === '"' || part[0] === "'"
        ? part
        : part.replace(/=\s*[^\s"'=<>`]+|[A-Za-z][\w:.-]*/g, (name) => (name[0] === "=" || /[a-z]/.test(name) ? name : name.toLowerCase())),
    ),
  );
}

function budgetedTagEnd(code, from, budget, onExpression) {
  const end = walkTag(code, from, undefined, onExpression);
  budget.spent += (end === -1 ? code.length : end) - from;
  return end === -1 ? code.indexOf(">", from) : end;
}

// A .map( builds a list unless .join( follows it: that is one string (issue #729).
function mapsToList(text, regexes = false) {
  const call = /\.map\(/g;
  while (call.exec(text)) {
    const end = closeIndex(text, call.lastIndex - 1, regexes);
    if (end === -1 || !/^\s*\.join\s*\(/.test(text.slice(end, end + 200))) return true;
    call.lastIndex = end;
  }
  return false;
}

function ownScrollViewMaps(code, from, budget) {
  // KeyboardAwareScrollView is a plain ScrollView underneath (issue #620), and so is
  // @gorhom/bottom-sheet's BottomSheetScrollView (issue #1088).
  const tag = /(?<![\w.])<(?:Animated\.)?(?:KeyboardAware|BottomSheet)?ScrollView\b|<\/(?:Animated\.)?(?:KeyboardAware|BottomSheet)?ScrollView>/g;
  tag.lastIndex = from;
  let depth = 1;
  let skipDepth = 0;
  let ownFrom = from;
  let mapped = false;
  let m;
  while ((m = tag.exec(code))) {
    if (m[0][1] === "/") {
      if (skipDepth === depth) {
        skipDepth = 0;
        ownFrom = m.index + m[0].length;
      } else if (depth === 1) {
        budget.spent += m.index - from;
        const body = code.slice(ownFrom, m.index);
        // A FlatList inside a plain ScrollView loses its virtualization: React Native lays
        // out every row at once (the "VirtualizedLists should never be nested" warning).
        const nested = [...matches(/<(?:FlatList|VirtualizedList|SectionList|FlashList)\b/g, body)].some((list) => {
          const end = budgetedTagEnd(body, list.index + list[0].length, budget);
          return end !== -1 && !/\bhorizontal\b(?!\s*=\s*\{\s*false\s*\})/.test(body.slice(list.index, end));
        });
        return mapped || nested || mapsToList(body, true);
      }
      depth--;
      continue;
    }
    const end = budgetedTagEnd(code, m.index + m[0].length, budget);
    if (end === -1) continue;
    if (/\/\s*$/.test(code.slice(m.index + m[0].length, end))) continue;
    depth++;
    if (skipDepth === 0 && /\bhorizontal\b(?!\s*=\s*\{\s*false\s*\})/.test(code.slice(m.index, end + 1))) {
      if (mapsToList(code.slice(ownFrom, m.index), true)) mapped = true;
      skipDepth = depth;
    }
  }
  budget.spent += code.length - from;
  return false;
}

function hasHorizontalArg(call) {
  let depth = 0;
  let at = 0;
  for (const m of matches(/\bscrollDirection\s*:\s*Axis\.horizontal\b/, call)) {
    for (; at < m.index; at++) {
      if ("([{".includes(call[at])) depth++;
      else if (")]}".includes(call[at])) depth--;
    }
    if (depth === 1) return true;
  }
  return false;
}

// List.generate and collection-for eagerly build rows just like .map (issue #470).
function eagerDartChildren(children) {
  return mapsToList(children) || /\bList\.generate\(|(?:[\[,]|\belse)\s*for\s*\(/.test(children);
}

// A shrinkWrap builder lays out every row at full height inside a vertical scroll view (issue #976).
function shrinkWrapDartBuilder(body) {
  for (const m of matches(/\b(?:ListView|GridView)\.(?:builder|separated)\s*\(/, body)) {
    const open = m.index + m[0].length - 1;
    const args = body.slice(open, closeOf(body, open));
    if (/\bshrinkWrap\s*:\s*true\b/.test(args) && !hasHorizontalArg(args)) return true;
  }
  return false;
}

// Keep the expression's outer syntax while skipping the arguments of each call.
function dartCollectionSyntax(text) {
  let outer = "";
  for (let i = 0; i < text.length; i++) {
    const literalEnd = skipExpressionLiteral(text, i, text.length);
    if (literalEnd !== i) {
      outer += " ";
      i = literalEnd - 1;
    } else if ("([{".includes(text[i])) {
      const end = closeIndex(text, i);
      if (end === -1) return "";
      outer += text[i] + text[end - 1];
      i = end - 1;
    } else {
      outer += text[i];
    }
  }
  return outer;
}

function eagerDartSliverItem(item, depth) {
  if (depth > 16) return false;
  const child = item.trim();
  if (/^for\s*\(/.test(child)) return true;
  const spread = /^\.\.\.\??\s*/.exec(child);
  if (spread) return eagerDartSliverChildren(child.slice(spread[0].length), depth + 1);

  // Keep the original arms so parentheses and list constructors in a spread are visible.
  const condition = /^if\s*\(/.exec(child);
  if (!condition) return false;
  const end = closeIndex(child, condition[0].length - 1);
  if (end === -1) return false;
  for (const arm of expressionItems(child, end, child.length, /(?<![\w$.])else(?![\w$])/y)) {
    if (eagerDartSliverItem(arm, depth + 1)) return true;
  }
  return false;
}

// A fixed widget may map data internally. Inspect the sliver's child collection and spreads (#793).
function eagerDartSliverChildren(children, depth = 0) {
  if (depth > 16) return false;
  const text = children.trim().replace(/^const\s+/, "");
  const typeEnd = skipTypeArguments(text, 0);
  if (typeEnd === -1) return false;
  const collection = text.slice(typeEnd).trimStart();
  if (collection[0] === "(" && closeIndex(collection, 0) === collection.length) {
    return eagerDartSliverChildren(collection.slice(1, -1), depth + 1);
  }
  if (collection[0] === "[" && closeIndex(collection, 0) === collection.length) {
    for (const item of expressionItems(collection, 1, collection.length - 1)) {
      if (eagerDartSliverItem(item, depth)) return true;
    }
    return false;
  }

  // List.of copies its first positional argument; named options do not build rows.
  const list = /^List\s*(?=[<.])/.exec(text);
  if (list) {
    const end = skipTypeArguments(text, list[0].length);
    const of = /\s*\.\s*of\s*\(/y;
    of.lastIndex = end;
    if (end !== -1 && of.test(text) && closeIndex(text, of.lastIndex - 1) === text.length) {
      return eagerDartSliverChildren(namedCallArgument(text, of.lastIndex, text.length - 1), depth + 1);
    }
  }
  const outer = dartCollectionSyntax(text);
  return mapsToList(outer) || /\bList\.generate\(/.test(outer);
}

function eagerCustomScrollSliver(body) {
  const slivers = namedCallArgument(body, 1, body.length - 1, /\s*slivers\s*:\s*/y);
  const calls = /\b([A-Za-z_]\w*(?:\.\w+)?)\s*\(/g;
  for (let call; (call = calls.exec(slivers)); ) {
    const open = calls.lastIndex - 1;
    const close = closeOf(slivers, open);
    calls.lastIndex = close;
    let children = "";
    if (call[1] === "SliverToBoxAdapter") {
      const child = namedCallArgument(slivers, open + 1, close - 1, /\s*child\s*:\s*/y).trim();
      const widget = /^(?:const\s+)?(?:Column|Wrap)\s*\(/.exec(child);
      if (widget) {
        const start = widget[0].length;
        children = namedCallArgument(child, start, closeOf(child, start - 1) - 1, /\s*children\s*:\s*/y);
      }
    } else if (call[1] === "SliverList.list") {
      children = namedCallArgument(slivers, open + 1, close - 1, /\s*children\s*:\s*/y);
    } else if (call[1] === "SliverList") {
      const delegate = namedCallArgument(slivers, open + 1, close - 1, /\s*delegate\s*:\s*/y).trim();
      const list = /^(?:const\s+)?SliverChildListDelegate(?:\.fixed)?\s*\(/.exec(delegate);
      if (list) {
        const start = list[0].length;
        children = namedCallArgument(delegate, start, closeOf(delegate, start - 1) - 1);
      }
    }
    if (eagerDartSliverChildren(children)) return true;
  }
  return false;
}

function projectRelative(file) {
  const absolute = path.resolve(file);
  for (let dir = path.dirname(absolute); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "package.json"))) return path.relative(dir, absolute);
    if (path.dirname(dir) === dir) return file;
  }
}

function maskStrings(code, stack) {
  if (stack === "js" || stack === "web") {
    return code.replace(/(\{\s*)(?:"[^"\n]*"|'[^'\n]*'|`[^`]*`)(?=\s*\})/g, (m, open) => open + m.slice(open.length).replace(/[^\n]/g, " "));
  }
  return blankLiterals(code, stack);
}

// Blanks the metadata a localization resource keeps beside its copy: an ARB key that starts with
// "@" (and its nested description) or an xcstrings "comment". The value keeps its length and its
// newlines, so every other line number stays the same.
function blankResourceMetadata(text) {
  return text.replace(
    /"(?:@[\w.]+|comment)"\s*:\s*(?:"(?:[^"\\]|\\.)*"|\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})/g,
    (m) => m.replace(/[^\n]/g, " "),
  );
}

// Where re first matches inside the value (group 2) of an attribute that attr finds, or null
function firstHit(code, attr, re) {
  for (const m of matches(attr, code)) {
    const hit = re.exec(m[2]);
    if(hit) {
      return m.index + m[0].indexOf(m[2]) + hit.index;
    }
  }

  return null;
}

function skipSpaces(text, i) {
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
}

// Blank the bodies of LazyVStack, LazyHStack, LazyVGrid and LazyHGrid so their rows do not count (issue #844).
function withoutLazyBodies(text, budget = { spent: 0 }) {
  // SwiftUI's List is lazy too, so a ForEach inside one draws its rows on demand (#1159 follow-up).
  const lazy = /\bLazy[VH](?:Stack|Grid)\b|\bList(?=\s*[({])/g;
  const out = text.split("");
  let skippedUntil = 0;
  for (let m; (m = lazy.exec(text)); ) {
    if (m.index < skippedUntil) continue;
    const nameEnd = m.index + m[0].length;
    let open = skipSpaces(text, text[nameEnd] === "`" ? nameEnd + 1 : nameEnd);
    // The content closure can also be passed inside the initializer's arguments.
    if (text[open] === "(") {
      const end = closeIndex(text, open);
      budget.spent += (end < 0 ? text.length : end) - open;
      if (budget.spent > SCAN_BUDGET || end < 0) break;
      for (let i = open; i < end; i++) if (out[i] !== "\n") out[i] = " ";
      skippedUntil = end;
      open = skipSpaces(text, end);
    }
    if (open < skippedUntil || text[open] !== "{") continue;
    const close = closeOf(text, open);
    budget.spent += close - open;
    if (budget.spent > SCAN_BUDGET) break;
    for (let i = open + 1; i < close; i++) if (out[i] !== "\n") out[i] = " ";
    skippedUntil = close;
    lazy.lastIndex = close;
  }
  return out.join("");
}

function blankLiterals(code, stack, closedOnly = false) {
  const masked = code.split("");
  for (const literal of stringLiterals(code, stack)) {
    if (closedOnly && !literal.closed) continue;
    for (let i = literal.from; i < literal.from + literal.contents.length; i++) if (masked[i] !== "\n") masked[i] = " ";
  }
  return masked.join("");
}

function tailwindSlopStops(scope, stack) {
  if (/\b(?:from|via|to)-(?:purple|violet|indigo|fuchsia|pink)-\d{2,3}\b/.test(scope)) return true;
  // Arbitrary stops carry the color itself: from-[#7c3aed], from-[rgb(...)], from-[hsl(...)].
  const arbitrary = [...scope.matchAll(/\b(?:from|via|to)-\[([^\]]+)\]/g)].map((s) => s[1].replace(/_/g, " ")).join(" ");
  return [...hexColors(arbitrary, stack), ...cssFunctionColors(arbitrary)].some(isSlopHue);
}

// The <Fade> and <Slide> tags of a file that imports them from react-awesome-reveal or react-reveal,
// as [{ start, text }, importedName], so a component of the same name from elsewhere stays out.
function revealTags(code) {
  const local = new Map();
  const imports = /\bimport\s+(?:([\w$]+)\s*,?\s*)?(?:\{([^{}]*)\})?\s*from\s*["'](react-awesome-reveal|react-reveal)(?:\/(Fade|Slide))?["']/g;
  for(const m of code.matchAll(imports)) {
    if(m[1] && m[4]) {
      local.set(m[1], m[4]);
    }

    for(const spec of (m[2] ?? "").split(",")) {
      const names = /^\s*(Fade|Slide)(?:\s+as\s+([\w$]+))?\s*$/.exec(spec);
      if(names) {
        local.set(names[2] ?? names[1], names[1]);
      }
    }
  }

  const ret = [];
  if(!local.size) {
    return ret;
  }

  let readTo = -1;
  for(const m of matches(new RegExp(`<(${[...local.keys()].join("|")})(?=[\\s/>])`), code)) {
    if(m.index < readTo) {
      continue;
    }

    const end = tagEnd(code, m.index + m[0].length);
    readTo = end === -1 ? code.length : end;
    ret.push([{ start: m.index, text: code.slice(m.index, readTo) }, local.get(m[1])]);
  }

  return ret;
}

function ownerTagName(code, index) {
  const from = Math.max(0, index - 2000);
  return containingTagName(code.slice(from, index + 4000), index - from);
}

// True when a `padding:` argument in Flutter code is, or adds, the whole MediaQuery viewInsets object
// (issue #1141). The argument runs to the first top-level comma, semicolon or closing bracket; the
// object may be either operand of a `+`, and a member after it (.copyWith(bottom: 0)) means it is
// not the whole object any more.
function paddedByWholeViewInsets(code) {
  const wholeInsets = /\bMediaQuery\s*\.\s*of\s*\(\s*\w+\s*\)\s*\.\s*viewInsets(?![\w$]|\s*\??\.)/;
  let spent = 0;
  for (const m of matches(/\bpadding\s*:/, code)) {
    if (spent > SCAN_BUDGET) break;
    let depth = 0;
    let end = m.index + m[0].length;
    for (const limit = Math.min(code.length, end + 600); end < limit; end++) {
      const c = code[end];
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0 && (c === "," || c === ";")) break;
    }
    spent += end - m.index;
    if (wholeInsets.test(code.slice(m.index + m[0].length, end))) return true;
  }
  return false;
}

// ---------- helpers for edge-stripe, the copy rules and static-badge ----------

// Tailwind color names that carry a hue, and the semantic tokens kits use for an accent.
// Neutrals (gray, slate, zinc, black, white, border, muted, ...) are not in it.
const TW_HUE = "(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|primary|accent|brand|destructive|success|warning|danger|info|error)";
const TW_SIDE_WIDTH = /^(?:(?:sm|md|lg|xl|2xl|dark):)*border-([lrtbse])-(?:(\d{1,2})|\[(\d*\.?\d+)(px|rem)\])$/;
const TW_SIDE_COLOR = new RegExp(String.raw`^(?:(?:sm|md|lg|xl|2xl|dark):)*border(?:-([lrtbse]))?-(?:${TW_HUE}(?:-\d{2,3})?(?:\/\d+)?|\[([^\]]+)\])$`);
const CHAKRA_HUE = new RegExp(`^${TW_HUE}$`);
const EDGE_QUIET_TAG = /^(?:blockquote|q|td|th|tr|thead|tbody|table|li|ol|ul|a|Link|NavLink|NuxtLink|RouterLink|router-link|nuxt-link|button|Button|input|textarea|select|hr|nav|[\w.]*(?:Alert|Callout|Toast|Admonition|Tab|NavItem|MenuItem|Quote|Timeline)[\w.]*)$/;
// The Tailwind width class of a thick, hued one-side border, or null.
function tailwindStripe(tokens) {
  const widths = tokens.map((t) => TW_SIDE_WIDTH.exec(t)).filter((w) => w && (w[2] ? Number(w[2]) >= 3 : cssPixels(w[3] + w[4]) >= 3));
  if (widths.length !== 1) {
    return null;
  }

  const side = widths[0][1];
  const colored = tokens.some((t) => {
    const c = TW_SIDE_COLOR.exec(t);
    if (!c || (c[1] && c[1] !== side)) {
      return false;
    }

    return c[2] === undefined || huedCssColor(c[2].replace(/_/g, " "));
  });

  return colored ? widths[0][0] : null;
}

// Bootstrap's border-start or border-end with border-3..5 and a hued theme color, or null.
function bootstrapStripe(tokens) {
  const sides = tokens.filter((t) => /^border-(?:start|end)$/.test(t));
  if (sides.length !== 1 || tokens.includes("border")) {
    return null;
  }

  const thick = tokens.some((t) => /^border-[3-5]$/.test(t));
  const hued = tokens.some((t) => /^border-(?:primary|success|danger|warning|info)(?:-subtle)?$/.test(t));

  return thick && hued ? sides[0] : null;
}

// Whether Tailwind classes draw a box a stripe can sit on: rounded corners, or
// padding with a background or a shadow.
function tailwindBox(tokens) {
  const rounded = tokens.some((t) => /^(?:[\w-]+:)*(?:rounded(?:-(?!none\b)[\w[\].-]+)?|card)$/.test(t));
  const padded = tokens.some((t) => /^(?:[\w-]+:)*p[xytrblse]?-(?:[2-9]|1\d|\[)/.test(t));
  const filled = tokens.some((t) => /^(?:[\w-]+:)*(?:bg-(?!transparent\b|none\b)[\w[\]#/.-]+|shadow(?:-(?!none\b)[\w[\]-]+)?)$/.test(t));
  return rounded || (padded && filled);
}

const EDGE_QUIET_FILE = /alert|callout|toast|banner|notice|admonition|timeline|quote/i;
const EDGE_QUIET_SELECTOR = /blockquote|\bq\b|\btd\b|\bth\b|\btr\b|table|\bli\b|\bhr\b|:focus|:hover|:active|:checked|\.active|active\b|selected|current|aria-|\bnav|menu|tab|timeline|alert|callout|toast|admonition|quote|notice/i;

// A CSS color value that carries a hue: a saturated hex or color function, a named color that
// is not a neutral, or a custom property named for an accent. Unknown values count as neutral.
function huedCssColor(value) {
  const v = value.trim();
  const hex = [...hexColors(v, "css"), ...cssFunctionColors(v)];
  if (hex.length) return hex.some(isSaturated);
  const variable = /^var\(\s*--([\w-]+)/.exec(v);
  if (variable) {
    if(/^color-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}$/i.test(variable[1])) return true;

    return /accent|primary|brand|success|warning|danger|info|error|highlight/i.test(variable[1]) && !/muted|border|neutral|gray|grey/i.test(variable[1]);
  }

  if(/^theme\(\s*["']?(?:colors\.(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)\.\d{2,3}|--color-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})["']?\s*\)$/i.test(v)) return true;
  if (/^(?:transparent|currentcolor|inherit|initial|unset|none|black|white|silver|gray|grey|gainsboro|whitesmoke|lightgr[ae]y|darkgr[ae]y|dimgr[ae]y|slategr[ae]y)$/i.test(v)) return false;
  return /^[a-z]{3,20}$/i.test(v);
}

// A CSS length in px, or NaN: "4px", "0.25rem", "thick".
function cssPixels(value) {
  if (/^thick$/i.test(value)) return 5;
  if (/^medium$/i.test(value)) return 3;
  const m = /^(\d*\.?\d+)(px|rem|em)?$/i.exec(value);
  if (!m) return NaN;
  if (!m[2]) return Number(m[1]);
  return /rem|em/i.test(m[2]) ? Number(m[1]) * 16 : Number(m[1]);
}

// The sides of one declaration block that carry a thick (3px or more) colored border, read from
// the border-left / border-inline-start shorthand or the width and color longhands. It takes
// [property, value] pairs, so a stylesheet, a style attribute and a JS style object (through
// jsStyleDeclarations) are read the same way.
function thickHuedSides(decls) {
  const sides = new Map();
  const side = (name) => (sides.get(name) ?? sides.set(name, {}).get(name));
  for (const [prop, value] of decls) {
    const short = /^border-(left|right|top|bottom|inline-start|inline-end|block-start|block-end)$/.exec(prop);
    if (short) {
      const parts = value.trim().split(/\s+(?![^(]*\))/);
      const s = side(short[1]);
      for (const part of parts) {
        if (/^(?:solid|double|dashed|dotted|groove|ridge|inset|outset)$/i.test(part)) continue;
        const px = cssPixels(part);
        if (!Number.isNaN(px)) s.width = px;
        else s.color = part;
      }
      continue;
    }
    const long = /^border-(left|right|top|bottom|inline-start|inline-end|block-start|block-end)-(width|color)$/.exec(prop);
    if (long) side(long[1])[long[2]] = long[2] === "width" ? cssPixels(value.trim()) : value;
  }
  return [...sides.entries()].filter(([, s]) => s.width >= 3 && s.color !== undefined && huedCssColor(s.color)).map(([name]) => name);
}

// Whether a declaration block draws a box a stripe can sit on: rounded corners, or padding
// with a background or a shadow.
function cssCardBox(decls) {
  const has = (re) => decls.some(([prop, value]) => re.test(prop) && !/^(?:0|0px|none|transparent)$/i.test(value.trim()));
  return has(/^border-radius$/) || (has(/^padding(?:-|$)/) && has(/^(?:background(?:-color)?|box-shadow|elevation)$/));
}

function cssDeclarations(body) {
  const out = [];
  for (const piece of body.split(";")) {
    const colon = piece.indexOf(":");
    if (colon === -1) continue;
    const prop = piece.slice(0, colon).trim().toLowerCase();
    if (!/^[a-z-]+$/.test(prop)) continue;
    out.push([prop, piece.slice(colon + 1).replace(/!important/i, "").trim()]);
  }
  return out;
}

// The top-level keys of a JS object body as CSS declarations: borderLeftWidth: 4 becomes
// ["border-left-width", "4"]. Nested objects and calls are skipped.
function jsStyleDeclarations(body) {
  const out = [];
  let depth = 0;
  let flat = "";
  for (const ch of body) {
    if ("([{".includes(ch)) depth++;
    flat += depth > 0 ? " " : ch;
    if (")]}".includes(ch)) depth = Math.max(0, depth - 1);
  }
  for (const m of flat.matchAll(/(["']?)([A-Za-z]+)\1\s*:\s*(?:(["'`])([^"'`\n]*)\3|(-?\d*\.?\d+))/g)) {
    const prop = m[2].replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/^border-(start|end)(?=-|$)/, "border-inline-$1");
    out.push([prop, m[4] ?? m[5]]);
  }
  return out;
}

// ---------- helpers for default-accent and the plain CSS forms of icon-tile, decorative-blob and edge-stripe ----------

// Tailwind's indigo, violet and purple at 500, 600 and 700: the v3 hex values, then v4's oklch ones in hex.
const TAILWIND_DEFAULT_ACCENTS = [
  "6366F1", "4F46E5", "4338CA", "8B5CF6", "7C3AED", "6D28D9", "A855F7", "9333EA", "7E22CE",
  "615FFF", "4F39F6", "432DD7", "8E51FF", "7F22FE", "7008E7", "AD46FF", "9810FA", "8200DB",
];

// One of those accents, or a color within a small RGB distance of one: #4b3ff0 is indigo-600 nudged.
function isDefaultAccent(hex) {
  const rgb = (h) => [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [r, g, b] = rgb(hex);
  return TAILWIND_DEFAULT_ACCENTS.some((t) => {
    const [tr, tg, tb] = rgb(t);
    return Math.hypot(r - tr, g - tg, b - tb) <= 20;
  });
}

// A value that is one flat color, as uppercase hex, or null: a hex, a color function, or shadcn's
// bare "243 75% 59%" HSL triplet. A gradient, a var() or a list of colors is not one flat color.
function flatCssColor(value) {
  const v = value.replace(/!important/i, "").trim();
  if (/^#[\da-f]{3,8}$/i.test(v)) return hexColors(v, "css")[0] ?? null;
  if (/^(?:rgba?|hsla?|oklch|oklab)\([^()]*\)$/i.test(v)) return cssFunctionColors(v)[0] ?? null;
  if (/^\d+(?:\.\d+)?(?:deg)?\s+\d+(?:\.\d+)?%\s+\d+(?:\.\d+)?%$/.test(v)) return cssFunctionColors(`hsl(${v})`)[0] ?? null;
  return null;
}

// The custom properties a stylesheet defines, the first definition of each name.
function cssCustomProperties(css) {
  const props = new Map();
  for (const m of matches(/(?<![\w-])--([\w-]+)\s*:\s*([^;{}]*)/, css)) {
    if (!props.has(m[1])) props.set(m[1], m[2].trim());
  }
  return props;
}

// A value with its var(--x) references replaced by the stylesheet's own definitions, three levels deep.
function resolveCssVars(value, props) {
  let v = value;
  for (let depth = 0; depth < 3 && v.length < 2000 && v.includes("var("); depth++) {
    v = v.replace(/var\(\s*--([\w-]+)\s*(?:,\s*([^()]*))?\)/g, (all, name, fallback) => props.get(name) ?? fallback ?? all);
  }
  return v;
}

function lastDeclaration(decls, prop) {
  for (let i = decls.length - 1; i >= 0; i--) {
    if (decls[i][0] === prop) return decls[i][1];
  }
  return undefined;
}

// Every selector of a stylesheet's plain rules, outside @media and other conditions, with the
// declarations of each rule that names it so far: `.hero::before, .hero::after { ... }` draws two
// blobs and `.hero::before { background: ... }` paints one. onRule(selector, decls, rule) runs after
// each rule adds to a selector. A selector is read for its first 32 rules and a stylesheet up to a
// budget, which can only lose a finding in a pathological file. Returns the selectors with their declarations.
function eachSelectorRule(css, onRule) {
  const seen = new Map();
  let spent = 0;
  for (const rule of styleRules(css)) {
    if (rule.prelude.startsWith("@") || rule.conditions.length) continue;
    const decls = cssDeclarations(css.slice(rule.start, rule.end));
    if (!decls.length) continue;
    for (const raw of splitCssValue(nestedSelector(rule), ",")) {
      const selector = raw.replace(/::?(before|after)\b/gi, "::$1").replace(/\s+/g, " ").trim();
      let all = seen.get(selector);
      if (!all) seen.set(selector, (all = { decls: [], rules: 0 }));
      if (all.rules++ >= 32) continue;
      all.decls.push(...decls);
      spent += all.decls.length;
      if (spent > 1_000_000) return seen;
      onRule(selector, all.decls, rule);
    }
  }
  return seen;
}

// A pale tint or a faint wash of a color, what an icon tile sits on: a light hued color, a hued
// color at 4-25% alpha, or color-mix() of a hued color at 4-25% into transparent or white.
function paleTint(value) {
  for (const m of matches(/#[\da-f]{6}([\da-f]{2})\b|\b(?:rgba?|hsla?)\([^()]*?[,/]\s*(\d*\.?\d+)(%?)\s*\)/i, value)) {
    const alpha = m[1] ? parseInt(m[1], 16) / 255 : Number(m[2]) / (m[3] ? 100 : 1);
    const color = [...hexColors(m[0], "css"), ...cssFunctionColors(m[0])][0];
    if (alpha >= 0.04 && alpha <= 0.25 && color && isSaturated(color)) return true;
  }
  const mix = /color-mix\(\s*in\s+[\w-]+\s*,\s*([^,()]+(?:\([^()]*\))?)\s+(\d{1,3}(?:\.\d+)?)%\s*,\s*(?:transparent|white|#fff(?:fff)?)\s*\)/i.exec(value);
  if (mix && +mix[2] >= 4 && +mix[2] <= 25 && huedCssColor(mix[1])) return true;
  if(/\bvar\(\s*--color-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|100)\s*\)|\btheme\(\s*["']?(?:colors\.(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)\.(?:50|100)|--color-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|100))["']?\s*\)/i.test(value)) return true;

  return [...hexColors(value, "css"), ...cssFunctionColors(value)].some((hex) => {
    const { s, l } = hexToHsl(hex);
    return s >= 0.25 && l >= 0.85 && l < 0.985;
  });
}

// A rule that draws a 28-56px square icon tile: rounded but not round, its content centered with
// flex or grid, on a pale tint. var() values are read from the stylesheet's own definitions.
function cssIconTile(decls, props) {
  const get = (prop) => resolveCssVars(lastDeclaration(decls, prop) ?? "", props).trim().toLowerCase();
  const width = cssPixels(get("width") || get("inline-size"));
  if (!(width >= 28 && width <= 56) || cssPixels(get("height") || get("block-size")) !== width) return false;
  const radius = cssPixels(get("border-radius").split(/\s+/)[0]);
  if (!(radius >= 4 && radius < width / 2)) return false;
  if (!/^(?:inline-)?(?:flex|grid)$/.test(get("display"))) return false;
  if (get("align-items") !== "center" && get("justify-content") !== "center" && get("place-items") !== "center" && get("place-content") !== "center") return false;
  return ["background", "background-color", "background-image"].some((prop) => paleTint(get(prop)));
}

// The plain CSS blob of decorative-blob: absolute or fixed, fully rounded, blurred 40px or more,
// on a colored background (#574, #1144).
function cssBlob(body) {
  if (!/(?<![\w-])position\s*:\s*(?:absolute|fixed)\b/i.test(body)) return false;
  // Full circle: 50%/100%, or a large px radius (Tailwind rounded-full is 9999px).
  if (!/(?<![\w-])border-radius\s*:\s*(?:50%|100%|(?:\d{3,}(?:\.\d+)?px)\b)/i.test(body)) return false;
  const blur = /(?<![\w-])filter\s*:\s*[^;{}]*?\bblur\(\s*(?:(\d+(?:\.\d+)?)(px|rem|em)|var\(\s*--blur-[23]xl\s*\)|theme\(\s*["']?(?:blur\.[23]xl|--blur-[23]xl)["']?\s*\))\s*\)/i.exec(body);
  const blurPx = blur ? (blur[1] ? +blur[1] * (blur[2].toLowerCase() === "px" ? 1 : 16) : 40) : 0;
  if (!blur || blurPx < 40) return false;
  const bgs = [...matches(/(?<![\w-])background(?:-color|-image)?\s*:\s*([^;{}]+)/gi, body)].map((b) => b[1]);
  const tinted = (v) => [...hexColors(v, "css"), ...cssFunctionColors(v)].some(isSaturated) || SLOP_COLOR_NAME.test(v);
  return bgs.some(tinted);
}

// A ::before or ::after drawn as a hued bar 3-8px thick along one whole side of its box:
// absolute, pinned to that side and to both ends (or 100% long).
function pseudoStripe(decls) {
  const get = (prop) => lastDeclaration(decls, prop)?.trim().toLowerCase();
  if (get("position") !== "absolute") return false;
  const side = { top: get("top") ?? get("inset-block-start"), right: get("right") ?? get("inset-inline-end"), bottom: get("bottom") ?? get("inset-block-end"), left: get("left") ?? get("inset-inline-start") };
  const inset = get("inset")?.split(/\s+/);
  if (inset) {
    const [t, r = t, b = t, l = r] = inset;
    side.top ??= t;
    side.right ??= r;
    side.bottom ??= b;
    side.left ??= l;
  }
  const zero = (v) => v !== undefined && /^0(?:px|rem|em|%)?$/.test(v);
  const thick = (v) => cssPixels(v ?? "") >= 3 && cssPixels(v ?? "") <= 8;
  const vertical = zero(side.left) !== zero(side.right) && ((zero(side.top) && zero(side.bottom)) || get("height") === "100%") && thick(get("width"));
  const horizontal = zero(side.top) !== zero(side.bottom) && ((zero(side.left) && zero(side.right)) || get("width") === "100%") && thick(get("height"));
  if (!vertical && !horizontal) return false;
  return ["background", "background-color", "background-image"].some((prop) => {
    const value = lastDeclaration(decls, prop);
    return value !== undefined && huedCssColor(value);
  });
}

// #1416: UIKit's setTitle("...", for:) and Android's setText("...") hand the string to the screen too
const UI_TEXT_SETTER = /\b(?:setTitle|setText)\s*\(\s*(["'])((?:(?!\1)[^\\\n]|\\.)*)\1/g;
const UI_TEXT_ATTRIBUTE = /(?<![\w-])(?<!\b(?:const|let|var|this\.)\s*)(?:title|label|description|subtitle|caption|helperText|helper-text|hint|message|tagline|heading|subheading|eyebrow|footnote|cta|text|aria-label)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)'|\{\s*(["'`])((?:(?!\3)[^\\\n]|\\.)*)\3\s*\})/g;
const UI_TEXT_KEY = /(?<![\w$.-])(?:title|label|description|subtitle|caption|message|tagline|heading|subheading|eyebrow|footnote|cta|text|body|note)\s*:\s*(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1/g;
const UI_TEXT_CALL = /\b(?:Text|Label|Button|navigationTitle|Tooltip|Section|Toggle|NavigationLink|Link|Menu|Picker)\s*\(\s*(?:text\s*=\s*)?(["'])((?:(?!\1)[^\\\n]|\\.)*)\1/g;

// The copy a person reads, as { start, text, tag, kind }: text between markup tags (with the
// name of the tag that opens the run), and string literals the code hands to the screen (a
// Text("...") call, a title or label prop, a title: key); `kind` says which. Script and style
// blocks and Astro frontmatter are left out. In a localization file every string counts. The
// four copy rules that read it run on the same file in a row, so the last result is kept.
let uiTextRunsCache = { code: null, stack: null, runs: null };
function uiTextRuns(code, stack) {
  if (uiTextRunsCache.code === code && uiTextRunsCache.stack === stack) return uiTextRunsCache.runs;
  const runs = readUiTextRuns(code, stack);
  uiTextRunsCache = { code, stack, runs };
  return runs;
}

// The tag that opens the text after the ">" at index, "/name" for a closing tag
function tagBefore(markup, idx) {
  const open = markup.lastIndexOf("<", idx);
  const name = open === -1 ? null : /^<(\/?)([A-Za-z][\w:.-]*)/.exec(markup.slice(open, open + 60));
  if (!name) {
    return null;
  }

  return name[1] ? `/${name[2]}` : name[2];
}

function readUiTextRuns(code, stack) {
  const runs = [];
  if (stack === "css") return runs;
  if (stack === "localized") {
    for (const lit of stringLiterals(code, "js")) runs.push({ start: lit.from, text: lit.contents, tag: null, kind: "resource" });
    return runs;
  }
  let markup = code;
  if (stack === "web") {
    markup = markup.replace(/(<(script|style)\b[^>]*>)([\s\S]*?)(<\/\2\s*>)/gi, (m, open, _n, body, close) => open + body.replace(/[^\n]/g, " ") + close);
    markup = markup.replace(/^---\n[\s\S]*?\n---(?=\n)/, (m) => m.replace(/[^\n]/g, " "));
  }
  for (const m of matches(/(?<![=-])>([^<>{}]+)(?=[<{])|\}([^<>{}]+)(?=<)/, markup)) {
    const text = m[1] ?? m[2];
    if (!/\p{L}/u.test(text)) continue;
    const tag = m[1] !== undefined ? tagBefore(markup, m.index) : null;
    runs.push({ start: m.index + 1, text, tag, kind: "markup" });
  }
  if (stack === "xml") {
    return [...runs, ...androidTextRuns(code)].sort((a, b) => a.start - b.start);
  }

  // a string literal written as a child: <p>{"..."}</p>, or {{ "..." }} in Vue and Angular
  for (const m of matches(/>\s*\{\{?\s*(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1\s*\}\}?\s*</, markup)) {
    if (!/\p{L}/u.test(m[2]) || m[2].includes("${")) {
      continue;
    }

    runs.push({ start: m.index + m[0].indexOf(m[1]) + 1, text: m[2], tag: tagBefore(markup, m.index), kind: "literal", escapes: true });
  }

  const setters = stack === "swift" || stack === "kotlin" ? [UI_TEXT_SETTER] : [];
  for (const re of [UI_TEXT_ATTRIBUTE, UI_TEXT_KEY, UI_TEXT_CALL, ...setters]) {
    for (const m of matches(re, code)) {
      const text = re === UI_TEXT_ATTRIBUTE ? m[1] ?? m[2] ?? m[4] : m[2];
      if (text === undefined || !/\p{L}/u.test(text)) continue;
      // a plain attribute value shows a backslash as typed, a string literal reads it as an escape
      const escapes = re !== UI_TEXT_ATTRIBUTE || m[4] !== undefined;
      runs.push({ start: m.index + m[0].indexOf(text), text, tag: null, kind: re === UI_TEXT_KEY ? "key" : "literal", escapes });
    }
  }
  return runs.sort((a, b) => a.start - b.start);
}

// #1352: a layout's android:text is shown text; @string/... and @{...} bindings are not copy
function androidTextRuns(code) {
  const ret = [];
  for (const m of matches(/\bandroid:text\s*=\s*(?:"([^"]*)"|'([^']*)')/, code)) {
    const text = m[1] ?? m[2];
    if (/^\s*[@?]/.test(text) || !/\p{L}/u.test(text)) {
      continue;
    }

    ret.push({ start: m.index + m[0].indexOf(text), text, tag: null, kind: "literal" });
  }

  return ret;
}

// A <ThemeIcon> with a fill, 28-56px like the other icon-tile branches
function themeIconTile(tag) {
  if(/\svariant\s*=\s*\{?\s*["'`](?:outline|transparent|white|default)["'`]/.test(tag)) {
    return false;
  }

  const size = /\ssize\s*=\s*(?:["'`]([^"'`]*)["'`]|\{\s*(?:["'`]([^"'`]*)["'`]|(\d+))\s*\})/.exec(tag);
  if(!size) {
    return true;
  }

  const val = size[1] ?? size[2] ?? size[3];
  if(/^(?:md|lg|xl)$/.test(val)) {
    return true;
  }

  return /^\d+$/.test(val) && +val >= 28 && +val <= 56;
}

// insideCodeSample for many positions in one file: the <code> and <pre> tags are listed once and
// each position finds the last tag before it by binary search.
let codeSampleCache = { code: null, events: null };
function insideCodeSampleFast(code, index) {
  if (codeSampleCache.code !== code) {
    const events = { code: [], pre: [] };
    for (const m of code.matchAll(/<(\/?)(code|pre)(?=[\s>])/gi)) events[m[2].toLowerCase()].push([m.index, !m[1]]);
    codeSampleCache = { code, events };
  }
  return Object.values(codeSampleCache.events).some((list) => {
    let lo = 0;
    let hi = list.length - 1;
    let last = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid][0] < index) {
        last = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return last !== -1 && list[last][1];
  });
}

// A run that is a real UI string: not inside a log call, an error constructor or a code sample.
function shownRun(code, stack, index) {
  return !insideCodeSampleFast(code, index) && !insideLogCall(code, index, stack);
}

// Signs that numbered items are a real sequence: steps, an ordered list, a stepper, chapters.
const SEQUENCE_SIGN = /\bsteps?\b|\bstages?\b|\bphases?\b|how it works|getting started|\binstall|\bset ?up\b|onboarding|\bprocess\b|\bworkflow|\btimeline|\broadmap|<ol\b|<Stepper|<Steps?\b|\bchapters?\b|\blessons?\b|\bepisodes?\b|\btrack ?list|\bagenda|\bschedule|\brank|\bleaderboard|\bmodules?\b/i;

// True when the element whose opening tag starts at `open` renders under a condition: a JSX
// `&&` or ternary just before it or around its parent, its own v-if / *ngIf / x-show, or an
// {#if}, {% if %}, {{#if}}, @if or <% if %> block still open before it.
function renderedConditionally(code, open, ownTag) {
  if (/\s(?:v-if|v-else-if|v-else|v-show|\*ngIf|x-if|x-show|:hidden|\[hidden\]|hidden)(?=[\s=/>])/.test(ownTag)) return true;
  const before = code.slice(Math.max(0, open - 300), open);
  if (/(?:&&|\|\||\?|:)\s*\(?\s*$/.test(before)) return true;
  if (/(?:&&|\?)\s*\(?\s*</.test(before)) return true;
  const window = code.slice(Math.max(0, open - 1500), open);
  const openers = [...window.matchAll(/\{#if\b|\{\{#(?:if|unless)\b|\{%-?\s*(?:if|unless)\b|@if\b|<%-?\s*(?:if|unless)\b|\bv-if\b|\*ngIf\b/g)];
  if (!openers.length) return false;
  const lastOpen = openers[openers.length - 1].index;
  const closers = [...window.matchAll(/\{\/if\}|\{\{\/(?:if|unless)\}\}|\{%-?\s*end(?:if|unless)\b|@endif\b|<%-?\s*end\b/g)];
  const lastClose = closers.length ? closers[closers.length - 1].index : -1;
  return lastOpen > lastClose;
}

const rules = [
  {
    id: "slop-gradient",
    family: "looks-generated",
    severity: "noticeable",
    stacks: null,
    message: "Purple, indigo, or pink gradient: the default AI palette.",
    fix: "Use a flat surface from the theme. Keep a gradient only if it comes from the brand (logo, icon) and record that as a Keep line under Brand in .unslop-anything/chart.md.",
    find({ code, stack, file }) {
      const stem = path.basename(file).replace(/\.[^.]+$/, "");
      const lastWord = stem.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(/[^A-Za-z\d]+/).filter(Boolean).pop();
      if (/^(?:icons?|logos?|brands?)$/i.test(lastWord || "")) return [];
      const hits = [];
      let spent = 0;
      // .angularGradient and .conicGradient are the SwiftUI shape style forms (#718).
      // CAGradientLayer is UIKit's gradient; its colors come from layer.colors (issue #468).
      for (const m of matches(/(?<!<\/)(?:LinearGradient|linearGradient|RadialGradient|radialGradient|SweepGradient|AngularGradient|angularGradient|ConicGradient|conicGradient|EllipticalGradient|ellipticalGradient|MeshGradient|Brush\.(?:linear|radial|horizontal|vertical|sweep)Gradient|linear-gradient|radial-gradient|conic-gradient|GradientDrawable|CAGradientLayer|<gradient\b)/, code)) {
        const lineStart = code.lastIndexOf("\n", m.index) + 1;
        if (/^\s*(?:import|export\s+\{|from)\b/.test(code.slice(lineStart, m.index))) continue;
        // Only the gradient's own stops count, not whatever follows it.
        const stops = gradientScope(code, m.index, m[0]);
        spent += stops.length;
        if (spent > SCAN_BUDGET) break;
        if ([...hexColors(stops, stack), ...cssFunctionColors(stops), ...flutterColors(stops), ...swiftRgbColors(stops), ...composeColors(stops)].some(isSlopHue) || SLOP_COLOR_NAME.test(stops)) hits.push(m.index);
      }
      // SwiftUI's shortest gradient (iOS 16+) is a color's .gradient property:
      // .fill(Color.purple.gradient) or .background(.indigo.gradient) (#559).
      // The color must be a whole slop name, so .blue.gradient,
      // Color.accentColor.gradient and Color("Brand").gradient stay quiet.
      if (/\.swift$/i.test(file)) {
        for (const m of matches(/(?<![\w.])(?:Color)?\.(?:purple|indigo|violet|pink|magenta|fuchsia)\.gradient\b/, code)) hits.push(m.index);
      }
      // Tailwind: bg-gradient-to-r from-violet-600 to-fuchsia-500, and v4's bare bg-radial / bg-conic.
      // The stops may sit in another string of the same cn(...) / clsx(...) call, so the calls are found once
      // for the whole file and the outermost one that holds the string is taken (#616).
      let twCalls = null;
      const twState = { next: 0 };
      for (const m of matches(/["'`][^"'`\n]*\bbg-(?:(?:gradient|linear)-|(?:radial|conic)(?=[-/!\s"'`]))[^"'`\n]*["'`]/, code)) {
        twCalls ??= tailwindCallScopes(code);
        const call = callHolding(twCalls, m.index, twState);
        // Every string in one call has the same stops, so the call is read once
        // and its answer kept on it, as reduced-motion does (#739).
        if (call && call[2] === undefined) call[2] = tailwindSlopStops(code.slice(call[0], call[1]), stack);
        if (call ? call[2] : tailwindSlopStops(m[0], stack)) hits.push(m.index);
      }
      // Chakra UI's gradient props: bgGradient="linear(to-r, purple.500, pink.500)" in v2, and
      // bgGradient="to-r" with gradientFrom / gradientVia / gradientTo in v3. A CSS
      // linear-gradient(...) value is read by the first loop already.
      for(const m of matches(/(?<![\w-])bgGradient\s*=/, code)) {
        const tag = ownerTag(code, m.index, true);
        if(!tag) {
          continue;
        }
        const stops = [...tag.matchAll(/(?<![\w-])(?:bgGradient|gradientFrom|gradientVia|gradientTo)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*(["'`])([^"'`]*)\3\s*\})/g)].map((a) => a[1] ?? a[2] ?? a[4]).join(" ");
        if(/gradient\(/i.test(stops)) {
          continue;
        }

        if(SLOP_COLOR_NAME.test(stops) || [...hexColors(stops, stack), ...cssFunctionColors(stops)].some(isSlopHue)) {
          hits.push(m.index);
        }
      }

      // The same classes in a stylesheet's @apply, or in a <style> block (issue #707).
      // Only CSS is read (markup text and attributes are not), and only one declaration: up to ; or } or the line end.
      for (const sheet of stylesheets(code, stack)) {
        for (const m of matches(/@apply\b[^;}]*/, sheet.text)) {
          if (/\bbg-(?:(?:gradient|linear)-|(?:radial|conic)(?=[-/!\s]|$))/.test(m[0]) && tailwindSlopStops(m[0], stack)) hits.push(sheet.offset + m.index);
        }
      }
      return hits;
    },
  },
  {
    id: "gradient-text",
    family: "looks-generated",
    severity: "noticeable",
    stacks: null,
    message: "Gradient-filled text.",
    fix: "Emphasize with weight or size from the type scale, in a solid theme color.",
    find({ code, stack }) {
      const hits = [];
      // A color's .gradient property fills text too: .foregroundStyle(.blue.gradient) (#788).
      const re = /<MaskedView|\bShaderMask\s*\(|\.foregroundStyle\(\s*(?:LinearGradient|\.linearGradient)|\.foregroundStyle\([^)]*Gradient|\.foregroundStyle\((?:[^()]|\([^()]*\))*?\.gradient\b|background-clip:\s*text|-webkit-background-clip:\s*text|(?<![\w$-])["']?(?:WebkitBackgroundClip|backgroundClip|-webkit-background-clip)["']?\s*:\s*["'`]text["'`]|\bbg-clip-text\b|\bforeground\s*:\s*\(?\s*Paint\(\s*\)(?:\s*\.\.(?!shader\b)\w+\s*=(?:[ \t]*\r?\n\s*(?=\S))?(?:[^;\n(),.\s]|[ \t]+(?!\s|\.\.)|\.(?!\.))*?(?:\((?:[^()]|\([^()]*\))*\)(?:[^;\n(),.\s]|[ \t]+(?!\s|\.\.)|\.(?!\.))*?)*?)*?\s*\.\.shader\s*=\s*\(?\s*(?:const\s+)?(?:\w+\.)?(?:(?:Linear|Radial|Sweep)Gradient\b|Gradient\.(?:linear|radial|sweep)\b)/;
      for (const m of matches(re, code)) {
        // background-clip: text inside an @supports condition is a feature test, not a declaration:
        // the gradient inside the block reports on its own line (issue #1136), as glass-everywhere does.
        if (/background-clip/.test(m[0]) && insideSupportsCondition(code, m.index)) continue;
        // A Flutter ShaderMask is gradient text only when its child is text. A fade over an
        // image or a list (BlendMode.dstIn) has no text in it (issue #1080).
        if (/^ShaderMask/.test(m[0])) {
          const open = m.index + m[0].length - 1;
          const end = closeIndex(code, open);
          const textual = /^(?:const\s+)?(?:Text(?:\.rich)?|RichText|SelectableText)\s*\(/;
          const wrapper = /^(?:const\s+)?(?:Padding|Center|Align|SizedBox|Container|FittedBox|Expanded|Flexible)\s*\(/;
          const childOf = (from, to) => {
            for (const item of expressionItems(code, from, to)) {
              const c = /^\s*child\s*:\s*([\s\S]*)$/.exec(item);
              if (c) return c[1];
            }
            return null;
          };
          let child = end === -1 ? null : childOf(open + 1, end - 1);
          // Look through up to two layout wrappers, such as Padding or Center.
          for (let depth = 0; end !== -1 && child !== null && depth < 2 && !textual.test(child) && wrapper.test(child); depth++) {
            const at = code.indexOf(child, open);
            const inner = at === -1 ? -1 : at + child.indexOf("(");
            const innerEnd = inner === -1 ? -1 : closeIndex(code, inner);
            child = innerEnd === -1 ? null : childOf(inner + 1, innerEnd - 1);
          }
          if (end !== -1 && !(child !== null && textual.test(child.trim()))) continue;
        }
        hits.push(m.index);
      }
      // Issue #1206: Chakra UI's gradient text is JSX props, bgClip="text" (or
      // backgroundClip) on a tag that also sets bgGradient. bgGradient alone is a surface.
      for (const m of matches(/(?<![\w$-])(?:bgClip|backgroundClip)\s*=\s*(?:["']text["']|\{\s*["'`]text["'`]\s*\})/, code)) {
        const tag = ownerTag(code, m.index);
        if (tag && /(?<![\w$-])bgGradient\s*=/.test(tag)) hits.push(m.index);
      }
      // Issue #558: a gradient masked by text fills the text with the gradient.
      const maskBudget = { spent: 0 };
      for (const m of matches(/\b(?:LinearGradient|RadialGradient|AngularGradient|EllipticalGradient)\s*\(/, code)) {
        if (maskBudget.spent > SCAN_BUDGET) break;
        const open = m.index + m[0].length - 1;
        const close = callEnd(code, open, open, maskBudget);
        if (close <= open || code[close - 1] !== ")") continue;
        let i = close;
        while (/\s/.test(code[i])) i++;
        if (code.slice(i, i + 5) !== ".mask") continue;
        i += 5;
        while (/\s/.test(code[i])) i++;
        if (code[i] === "{") {
          let j = i + 1;
          while (/\s/.test(code[j])) j++;
          if (code.slice(j, j + 5) === "Text(") hits.push(m.index);
          continue;
        }
        if (code[i] !== "(") continue;
        const maskClose = callEnd(code, i, i, maskBudget);
        if (maskClose <= i || code[maskClose - 1] !== ")") continue;
        let j = i + 1;
        while (/\s/.test(code[j])) j++;
        if (code.slice(j, j + 5) === "Text(") {
          hits.push(m.index);
          continue;
        }
        // Trailing closure with arguments: .mask(alignment: .center) { Text(...) }.
        let k = maskClose;
        while (/\s/.test(code[k])) k++;
        if (code[k] !== "{") continue;
        k++;
        while (/\s/.test(code[k])) k++;
        if (code.slice(k, k + 5) === "Text(") hits.push(m.index);
      }
      // Compose: only a brush passed to TextStyle/SpanStyle is gradient text.
      // Modifier.background(brush = ...) and Modifier.border(..., brush = ...)
      // are plain gradient surfaces, not text, so they stay with slop-gradient.
      const isTextBrush = textBrushes(code);
      for (const m of matches(/brush\s*=\s*Brush\.\w+Gradient/, code)) {
        if (isTextBrush(m.index)) hits.push(m.index);
      }
      // Android Views (#623): a gradient shader set on a TextView's paint,
      // titleView.paint.shader = LinearGradient(...). A custom View's own
      // paint.shader (no receiver, or this.) draws a surface, not text.
      if (stack === "kotlin") {
        for (const m of matches(/(?<![\w$@]|\.\s*)(?:\w+(?:\?|!!)?\s*\.\s*)*?(?!this\b)\w+(?:\?|!!)?\s*\.\s*paint\s*\.\s*shader\s*=\s*(?:\w+\.)*(?:Linear|Radial|Sweep)Gradient\s*\(/, code)) hits.push(m.index);
      }
      // Mantine fills text through a variant: <Text variant="gradient" gradient={{ from, to }}> (#1207),
      // and <Title> takes the same variant and gradient props.
      // Both props are needed: the variant alone renders the theme's color, and gradient alone is
      // ignored by Mantine.
      const mantineBudget = { spent: 0 };
      // The variant is written as a string or as a brace-wrapped static string (#1207 review).
      for (const m of matches(/<(?:Text|Title)\b[^<>]*\bvariant\s*=\s*(?:["'`]gradient["'`]|\{\s*["'`]gradient["'`]\s*\})/, code)) {
        if (mantineBudget.spent > SCAN_BUDGET) break;
        const end = budgetedTagEnd(code, m.index + (m[0].startsWith("<Title") ? 6 : 5), mantineBudget, () => {});
        if (end === -1) continue;
        mantineBudget.spent += end - m.index;
        if (/\bgradient\s*=\s*\{\s*\{/.test(code.slice(m.index, end))) hits.push(m.index);
      }
      // Issue #577: a gradient brush kept in a val (often inside remember { }) and passed by name.
      const gradientVals = [...matches(/\bval\s+(\w+)(?:\s*:\s*[^=\n]{1,100})?\s*=\s*(?:remember\s*\{\s*)?Brush\.\w+Gradient\b/, code)];
      const declared = new Map();
      let next = 0;
      let spent = 0;
      const isNamedTextBrush = textBrushes(code);
      for (const m of matches(/brush\s*=\s*(\w+)(?![\w.(])/, code)) {
        for (; next < gradientVals.length && gradientVals[next].index < m.index; next++) {
          const name = gradientVals[next][1];
          declared.set(name, (declared.get(name) ?? 0) + 1);
        }
        const count = declared.get(m[1]);
        if (!count) continue;
        spent += count * code.length;
        if (spent > SCAN_BUDGET) break;
        const variableAt = m.index + m[0].lastIndexOf(m[1]);
        if (isNamedTextBrush(m.index) && hasGradientBindingAt(code, m[1], variableAt)) hits.push(m.index);
      }
      return hits;
    },
  },
  {
    id: "template-theme",
    family: "looks-generated",
    severity: "noticeable",
    stacks: null,
    message: "The project template's default color is still the theme.",
    fix: "Pick the brand's own accent and define semantic roles (background, surface, text, accent, destructive). Ask first if that purple has become the brand.",
    find({ code, stack, file }) {
      const re = stack === "xml"
        ? /#(?:[fF]{2})?(?:6200[eE][eE]|3700[bB]3|[bB][bB]86[fF][cC])\b/
        : /seedColor:\s*Colors\.deepPurple|0x[fF]{2}(?:6650[aA]4|[dD]0[bB][cC][fF][fF]|6200[eE][eE]|3700[bB]3|[bB][bB]86[fF][cC])\b|#(?:6200[eE][eE]|3700[bB]3|[bB][bB]86[fF][cC]|0[aA]7[eE][aA]4|2[fF]95[dD][cC]|646[cC][fF]{2}|535[bB][fF]2|[aA][aA]3[bB][fF]{2})\b|<HelloWave\b|<ParallaxScrollView\b|<NewAppScreen(?=[\s/>])|(?:from|import)\s*["'](?:@react-native\/new-app-screen|react-native\/Libraries\/NewAppScreen)["']|<(?:NuxtWelcome|nuxt-welcome)(?![\w-])|--color-theme-1\s*:\s*#[fF]{2}3[eE]00\b|--red-to-pink-to-purple-|Congratulations!\s*(?:\{\{[^}]*\}\}\s*)?Your app is running|Get started by editing|<h1>\s*Vite \+ React\s*<\/h1>|Welcome to Your Vue\.js App|hsla?\(\s*160\s*,\s*100%\s*,\s*37%\s*(?:,\s*1(?:\.0+)?\s*)?\)|You(?:[’']|&rsquo;|&#8217;)ve successfully created a project with|--bright-blue\s*:\s*oklch\(51\.01% 0\.274 263\.83\)|To get started, edit the|src\s*=\s*(?:\{\s*)?["'`]\/(?:next|vercel)\.svg["'`]|App-logo-spin|Edit\s*<code>\s*src\/App\.(?:js|jsx|ts|tsx)\s*<\/code>\s*and save to (?:reload|test)|Welcome to (?:SvelteKit|Astro|Remix|SolidStart|Solid|Qwik|Analog)(?=[ \t!.]*(?:[<\"'`{\r\n]|$))|Open up App\.(?:js|tsx|ts) to start working on your app|Edit\s*<code>\s*src\/[^<]+\s*<\/code>\s*and save to test\s*<code>\s*HMR\s*<\/code>/;
      // create-vue (npm create vue@latest) links in hsla(160, 100%, 37%, 1) and says
      // "You've successfully created a project with" (#1132).
      // <NuxtWelcome> is Nuxt's starter screen and --color-theme-1: #ff3e00 is
      // SvelteKit's demo theme (#397); #ff3e00 alone is Svelte's brand orange.
      // Angular CLI's starter page keeps its headline and the
      // --red-to-pink-to-purple-* gradient variables (#397).
      // #646cff / #535bf2 were create-vite's starter link and hover colors, and
      // #aa3bff is the accent its 2026 templates set instead (vitejs/vite#21432),
      // #61dafb is Create React App's (App.css), fine in a React logo file.
      // #843: <NewAppScreen> and its imports are React Native's starter screen.
      // One finding per file, like drawer-nav: the default tint and the
      // starter-screen components are the same leftover.
      const cra = stack === "css" && !/icon|logo|brand/i.test(path.basename(file || "")) ? /#61[dD][aA][fF][bB]\b/ : null;
      // ThemeData's shorter seed argument is Dart only: a JS object with the same key is not Flutter (#1208 review).
      const flutterSeed = stack === "dart" ? /colorSchemeSeed:\s*Colors\.deepPurple/ : null;
      const hits = [matches(re, code).next(), cra && matches(cra, code).next(), flutterSeed && matches(flutterSeed, code).next()]
        .filter((h) => h && !h.done)
        .map((h) => h.value.index);
      return hits.length ? [Math.min(...hits)] : [];
    },
  },
  {
    // Tailwind's indigo or violet as the accent role, once per file like template-theme. A file
    // template-theme already reports stays quiet, gradients are slop-gradient's and blobs decorative-blob's.
    id: "default-accent",
    family: "looks-generated",
    severity: "minor",
    stacks: ["js", "web", "css"],
    message: "The accent is Tailwind's indigo or violet, the default color of generated pages (first use in this file).",
    fix: "Pick the product's own accent. If that indigo really is the brand, record it as a Keep line under Brand in .unslop-anything/chart.md.",
    find({ code, stack, file }) {
      const stem = path.basename(file).replace(/\.[^.]+$/, "");
      const lastWord = stem.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(/[^A-Za-z\d]+/).filter(Boolean).pop();
      if (/^(?:icons?|logos?|brands?)$/i.test(lastWord || "")) return [];
      if (rules.find((r) => r.id === "template-theme").find({ code, stack, file }).length) return [];
      const twCssAccent = /^(?:var\(\s*--color-(?:indigo|violet|purple)-[5-7]00\s*(?:,[^()]*)?\)|theme\(\s*["']?(?:colors\.(?:indigo|violet|purple)\.[5-7]00|--color-(?:indigo|violet|purple)-[5-7]00)["']?\s*\))$/i;
      const accent = (value) => {
        const hex = flatCssColor(value);
        if(hex !== null) return isDefaultAccent(hex);

        return twCssAccent.test(value.replace(/!important/i, "").trim());
      };
      const twAccent = (text) => {
        const tw = /(?<![\w-])(?:[\w-]+:){0,8}bg-(?:(?:indigo|violet|purple)-[5-7]00|\[(#[\da-fA-F]{3,8}|(?:rgba?|hsla?|oklch)\([^\]\s]+\))\])(?![\w-])/.exec(text);
        if(!tw || (tw[1] && !accent(tw[1].replace(/_/g, " ")))) return null;

        if(/(?<![\w-])(?:bg-(?:gradient|linear|radial|conic)|from|via|to)-|(?<![\w-])blur-/.test(text)) return null;

        return tw;
      };
      const hits = [];
      // The accent tokens: --primary, --accent, --brand, --main, --color-primary, --primary-600 ...
      const token = /(?<![\w-])--(?:color-|clr-|theme-)?(?:primary|accent|brand|main)(?:-color|-[5-7]00)?\s*:\s*([^;{}\n]+)/i;
      // A <style> block is a stylesheet in any file: stylesheets() returns nothing for the js stack,
      // and the whole file as text never reaches the button test (issue #621).
      const sheets = stack === "js"
        ? [
            { text: code, offset: 0 },
            ...[...matches(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, code)].map((m) => ({
              text: m[1],
              offset: m.index + m[0].indexOf(">") + 1,
            })),
          ]
        : stylesheets(code, stack);
      if (stack === "js" && code.includes("`")) {
        // Template contents are scanned once as CSS (not again as raw JS);
        // keep source offsets for token and selector reports (issue #1764).
        const plain = [];
        let from = 0;
        for (const template of buttonAccentTemplates(code)) {
          plain.push(code.slice(from, template.offset), code.slice(template.offset, template.end).replace(/[^\n]/g, " "));
          from = template.end;
          const prefix = template.button ? "button{" : "";
          sheets.push({ text: prefix ? prefix + template.text + "}" : template.text, offset: template.offset, prefix: prefix.length, tagged: true });
        }
        if (plain.length) sheets[0].text = plain.join("") + code.slice(from);
      }
      for (const sheet of sheets) {
        const hitAt = (index) => sheet.offset + Math.max(0, index - (sheet.prefix || 0));
        const props = cssCustomProperties(sheet.text);
        const found = [...matches(token, sheet.text)].find((m) => accent(resolveCssVars(m[1], props)));
        if (found) hits.push(hitAt(found.index));
        // The whole-file-as-CSS pseudo sheet only provides accent tokens, not button selectors.
        if (stack === "js" && sheet.offset === 0) continue;
        let first = null;
        const record = (position, reportAt = position) => {
          if (!first || position < first.position) first = { position, reportAt };
        };
        // styleRules yields children first. Keep the earliest actual hit, but
        // report the selector as before for a CSS background declaration.
        for (const rule of styleRules(sheet.text, !!sheet.tagged)) {
          if (sheet.tagged ? !taggedButtonSelector(rule)
            : !/(?:^|[\s>+~,(])button\b|\.(?:[\w-]*[-_])?(?:btn|button|cta)(?!\w)/i.test(rule.prelude)) continue;
          for (const [start, end] of rule.ranges || [[rule.start, rule.end]]) {
            const body = sheet.text.slice(start, end);
            for (const piece of matches(/[^;]+/g, body)) {
              const [decl] = cssDeclarations(piece[0]);
              if (decl && /^background(?:-color)?$/.test(decl[0]) && accent(resolveCssVars(decl[1], props))) {
                record(start + piece.index + piece[0].search(/\S/), rule.at);
                break;
              }
            }
            for (const m of matches(/(?<![\w-])@apply\b[^;{}\n]*/g, body)) {
              if (twAccent(m[0])) {
                record(start + m.index);
                break;
              }
            }
          }
          if (first && !sheet.tagged) break;
        }
        if (first) hits.push(hitAt(first.reportAt));
      }
      // The browser's theme color: <meta name="theme-color">, Next.js themeColor, a PWA manifest's theme_color.
      if (stack === "web" || stack === "js") {
        for (const m of matches(/<meta\b[^<>]*>/i, code)) {
          const content = /\scontent\s*=\s*(?:["']([^"']*)["']|\{\s*["'`]([^"'`]*)["'`]\s*\})/i.exec(m[0]);
          const val = content && (content[1] ?? content[2]);
          if (/\sname\s*=\s*(?:["']theme-color["']|\{\s*["'`]theme-color["'`]\s*\})/i.test(m[0]) && val && accent(val)) {
            hits.push(m.index);
            break;
          }
        }
      }
      if (stack === "js") {
        const key = /(?<![\w$-])["']?(?:themeColor|theme_color|primary|accent|brand|main)["']?\s*:\s*["'`]([^"'`\n]{3,40})["'`]/;
        const found = [...matches(key, sheets[0].text)].find((m) => accent(m[1]));
        if (found) hits.push(found.index);
      }
      // Tailwind on a button or link: bg-indigo-600, bg-violet-500, bg-[#4f46e5].
      if (stack !== "css") {
        const inline = stack === "js" ? sheets[0].text : code;
        const cvaScopes = [];
        for(const c of matches(/\b([A-Za-z_$][\w$]*)\s*(?::[^=\n]{1,80})?=\s*(?:cva|tv)\s*\(/, inline)) {
          if(!/(?:btn|button)/i.test(c[1])) continue;

          const open = inline.indexOf("(", c.index);
          const close = closeOf(inline, open);
          if(close > open) cvaScopes.push([open, close]);
        }

        const inActionTag = (at) => {
          const winStart = Math.max(0, at - 300);
          const before = inline.slice(winStart, at);
          const owner = [...matches(/<(button|Button|a|Link|NuxtLink|RouterLink|router-link|nuxt-link)(?=[\s/>])/, before)].pop();
          if(!owner) return false;

          const end = jsxTagEnd(inline, winStart + owner.index + 1);

          return end === -1 || end >= at;
        };

        for (const m of matches(/"[^"\n]{0,300}"|'[^'\n]{0,300}'|`[^`\n]{0,300}`/, inline)) {
          const tw = twAccent(m[0]);
          if (!tw) continue;
          let isAction = /(?<![\w-])(?:btn|button)(?![\w])/.test(m[0]);
          if(!isAction && cvaScopes.some(([s, e]) => m.index > s && m.index < e)) isAction = true;

          if(!isAction) isAction = inActionTag(m.index);

          if(isAction) {
            hits.push(m.index + 1 + tw.index);
            break;
          }
        }

        for(const m of matches(/(?<=[\s<])(?:class:|\[class\.)([^\s=/>\]]+)/, inline)) {
          if(twAccent(m[1]) && inActionTag(m.index)) {
            hits.push(m.index);
            break;
          }
        }

        for(const m of matches(/(?<![\w$-])["']?(?:backgroundColor|background)["']?\s*:\s*["'`]([^"'`\n]{3,40})["'`]/, inline)) {
          if(accent(m[1]) && inActionTag(m.index)) {
            hits.push(m.index);
            break;
          }
        }

        for(const m of matches(/(?<![\w-])style\s*=\s*(["'])([^"'\n]*)\1/i, inline)) {
          if(!inActionTag(m.index)) continue;

          if(cssDeclarations(m[2]).some(([prop, value]) => /^background(?:-color)?$/.test(prop) && accent(value))) {
            hits.push(m.index);
            break;
          }
        }
      }
      return hits.length ? [Math.min(...hits)] : [];
    },
  },
  {
    id: "default-font",
    family: "looks-generated",
    severity: "minor",
    stacks: ["js", "web", "css"],
    message: "Inter is the only font: the default of generated websites.",
    fix: "Pick a type system for this product, or use the platform's system stack. Keep it if the brand chose it, and record that in .unslop-anything/chart.md.",
    find({ code }) {
      // Every family the file loads or sets first, with where Inter shows up.
      // One finding per file, on the first Inter, and none when a second
      // family is loaded too: a display face plus Inter for UI is a pairing.
      const inter = [];
      const others = new Set();
      const add = (name, index) => {
        const family = name.trim().replace(/^(["'])(.*)\1$/, "$2").trim().toLowerCase();
        if (!family || /^var\(|^(?:-apple-system|blinkmacsystemfont|system-ui|ui-[a-z-]+|serif|sans-serif|monospace|cursive|fantasy|math|emoji|inherit|initial|unset|revert|revert-layer)$/.test(family)) return;
        // Inter var, Inter Variable (@fontsource-variable/inter) and
        // InterVariable (Inter 4) name the same variable font (#575).
        // Inter Display is the same family cut for headings (#575). Inter Tight is a different
        // optical size the existing test keeps out.
        if (/^inter(?: var| ?variable| ?display)?$/.test(family)) inter.push(index);
        // A code/monospace font (JetBrains Mono, Fira Code, Source Code Pro, ...)
        // sets code blocks rather than pairing with Inter for page text (#831).
        else if (!/(?:^|[^\p{L}\p{M}\p{N}])(?:mono|code)(?:$|[^\p{L}\p{M}\p{N}])/u.test(family)) {
          // Icon fonts draw glyphs, not page text, and do not pair with Inter (#1077).
          if (!/^(?:material (?:icons(?: (?:outlined|round|sharp|two tone))?|symbols(?: (?:outlined|rounded|sharp))?)|font ?awesome)/.test(family)) others.add(family);
        }
      };
      for (const m of matches(/\bimport\s*\{([^}]*)\}\s*from\s*["']next\/font\/google["']/, code)) {
        for (const name of m[1].split(",")) add(name.replace(/^\s*type\s+/, "").replace(/\s+as\s+\w+\s*$/, "").replace(/_/g, " "), m.index);
      }
      for (const m of matches(/["']next\/font\/local["']/, code)) others.add("next/font/local");
      for (const m of matches(/["']@fontsource(?:-variable)?\/([\w-]+)(?:\/[^"'\n]*)?["']/, code)) add(m[1].replace(/-/g, " "), m.index);
      // Google Fonts: css2 repeats family=, the old css API joins families with |. Bunny Fonts
      // copies the old API with lowercase, hyphenated names: family=inter:400|instrument-serif:400 (#786).
      for (const m of matches(/fonts\.(?:googleapis\.com|bunny\.net)\/css2?\?[^"')\s]*/, code)) {
        for (const f of m[0].matchAll(/(?:[?&]|&amp;)family=([^&]*)/g)) {
          for (const name of f[1].split(/\||%7C/i)) add(name.split(":")[0].replace(/\+|%20/g, " "), m.index);
        }
      }
      // Inter's own CDN serves it from rsms.me/inter/inter.css (issue #1192), in a <link>,
      // a CSS @import or a JS string.
      for (const m of matches(/(?<![\w.-])rsms\.me\/inter\/inter(?:-display)?\.css\b/, code)) add("Inter", m.index);
      // The first family only: a quoted name, or plain text up to a comma or
      // the end of the declaration. Quotes and < > also end it, so an inline
      // style="font-family: Inter" stops at its own closing quote. An unquoted
      // name can span lines (Inter\n Tight is Inter Tight), so its whitespace
      // is collapsed. --font-family is a custom property, not a declaration.
      for (const m of matches(/(?<![\w-])font-family\s*:\s*("[^"\n]*"|'[^'\n]*'|[^,;{}"'<>]*)/, code)) add(m[1].replace(/!\s*important\s*$/i, "").replace(/\s+/g, " "), m.index);
      // A Sass or Less variable keeps the family in one place: $font-body: Inter, sans-serif.
      for (const m of matches(/(?<![\w$-])\$[\w-]*font(?![\w-]*?\b(?:size|weight|style|leading|line|height|spacing|scale|variant|stretch)\b[\w-]*\s*:)[\w-]*\s*:\s*(?![\s\d.$])("[^"\n]*"|'[^'\n]*'|[^,;{}"'<>]*)/, code)) add(m[1].replace(/!\s*important\s*$/i, "").replace(/\s+/g, " "), m.index);
      // Nuxt's google-fonts module lists families as keys: googleFonts: { families: { Inter: true } }
      let familiesEnd = -1;
      for (const m of matches(/\bgoogleFonts\s*:\s*\{[^{}]*?\bfamilies\s*:\s*\{/, code)) {
        const open = m.index + m[0].length - 1;
        if (open < familiesEnd) continue;
        familiesEnd = closeOf(code, open);
        for (const key of objectKeys(code, open)) {
          add(key.replace(/\+/g, " "), m.index);
        }
      }

      // @nuxt/fonts and Astro's fonts API name a family next to its provider
      for (const m of matches(/\{[^{}]*\}/, code)) {
        if (!/\bprovider\s*:\s*(?:["'`](?:google|googleicons|bunny|fontshare|fontsource|adobe|npm|local)["'`]|fontProviders\s*\.)/.test(m[0])) continue;
        const name = /\bname\s*:\s*(["'`])([^"'`\n]+)\1/.exec(m[0]);
        if(name) {
          add(name[2], m.index);
        }
      }

      // A preloaded gstatic file names the family in its path: /s/inter/v13/....x.woff2.
      for (const m of matches(/fonts\.gstatic\.com\/s\/([\w-]+)\//g, code)) add(m[1].replace(/-/g, " "), m.index);
      // The `font` shorthand carries the family after the size and the optional
      // line-height: `font: italic 600 1rem/1.4 "Inter Variable", sans-serif` (#715).
      // Without a size (`font: inherit`, `font: var(--font-body)`) it names no family.
      // font-family, font-size and --font are not this declaration.
      const sizeToken = "(?:[\\d.]+(?:px|pt|pc|em|rem|ex|ch|vw|vh|vmin|vmax|%|cm|mm|in|q)|xx-small|x-small|small|medium|large|x-large|xx-large|xxx-large|smaller|larger)";
      // The line-height may be a function: font: 16px/calc(1 + .2) Inter.
      const shorthandFamily = new RegExp(`(?:^|\\s)${sizeToken}(?:\\s*\\/\\s*(?:[^\\s,(]+(?:\\([^)]*\\))?))?\\s+([^\\n]+)`, "i");
      for (const m of matches(/(?<![\w-])font\s*:\s*((?:[^;{}<>"']|"[^"\n]*"|'[^'\n]*')*)/, code)) {
        const value = m[1].replace(/!\s*important\s*$/i, "").trim();
        if (/^var\(/i.test(value)) continue;
        const size = shorthandFamily.exec(value);
        if (!size) continue;
        // The first family only: a quoted name ends at its own quote, and an unquoted one
        // at a comma or at the quote that closes an inline style. Runs of spaces collapse,
        // so `Inter   Variable` is the same family as `Inter Variable`.
        const rest = size[1].trim();
        const quote = rest[0] === '"' || rest[0] === "'" ? rest[0] : "";
        const close = quote ? rest.indexOf(quote, 1) : -1;
        // A quoted name keeps its own spacing: "Inter   Variable" is not "Inter Variable".
        const family = (quote && close !== -1
          ? rest.slice(0, close + 1)
          : (quote ? rest : rest.split(",")[0].split('"')[0].split("'")[0]).replace(/\s+/g, " ")).trim();
        if (family) add(family, m.index);
      }
      // A --font-* custom property (--font-display: "Fraunces") names a family the
      // page uses through var(). --font-family is excluded, as above, and so are
      // size, weight and similar tokens (--font-size-base: 16px) (#477).
      // Tailwind v4's --font-sans--font-feature-settings and --font-sans--font-variation-settings
      // hold OpenType settings, not a family (#1131).
      for (const m of matches(/(?<![\w-])--font-(?!family\s*:)(?![\w-]*--font-(?:feature|variation)-settings\s*:)(?![\w-]*?\b(?:size|weight|style|leading|line|spacing|scale|variant|stretch)\b[\w-]*\s*:)[\w-]*\s*:\s*(?![\d.])("[^"\n]*"|'[^'\n]*'|[^,;{}"'<>]*)/, code)) add(m[1].replace(/!\s*important\s*$/i, "").replace(/\s+/g, " "), m.index);
      for(const m of matches(/(?<![\w$])(?:(["']?)fontFamily\1\s*:\s*|\bfontFamily\s*=\s*(?:\{\s*)?)\[?\s*(?:"([^"\n]*)"|'([^'\n]*)'|`([^`\n]*)`)/, code)) {
        add((m[2] ?? m[3] ?? m[4]).split(",")[0], m.index);
      }
      // A keyed list of families: a key whose first value is a quoted family name.
      const keyedFamily = /(?<![\w$.-])(["']?)[\w$-]+\1\s*:\s*(?:\[\s*)*(?:"([^"\n]*)"|'([^'\n]*)'|`([^`\n]*)`)/g;
      // Tailwind v3 keeps the families in an object: fontFamily: { sans: ["Inter",
      // ...defaultTheme.fontFamily.sans] }. The first family of each top-level key
      // counts, as --font-sans does in v4. A nested { fontFeatureSettings } is
      // not a key of its own (#564). The key may be quoted: "fontFamily": { ... }.
      let objectEnd = 0;
      for (const m of matches(/(?<![\w$])(["']?)fontFamily\1\s*:\s*\{/, code)) {
        if (m.index < objectEnd) continue;
        const open = m.index + m[0].length - 1;
        objectEnd = closeOf(code, open);
        const body = topLevelOnly(code.slice(open + 1, objectEnd - 1));
        for (const k of body.matchAll(keyedFamily)) add((k[2] ?? k[3] ?? k[4]).split(",")[0], open + 1 + k.index);
      }
      // Chakra UI's theme names the same families under fonts: { heading: `'Inter', sans-serif` }.
      // The first family of each top-level key counts, as in Tailwind's fontFamily object.
      objectEnd = 0;
      for (const m of matches(/(?<![\w$.])(["']?)fonts\1\s*:\s*\{/, code)) {
        if (m.index < objectEnd) continue;
        const open = m.index + m[0].length - 1;
        objectEnd = closeOf(code, open);
        const body = topLevelOnly(code.slice(open + 1, objectEnd - 1));
        for (const k of body.matchAll(keyedFamily)) add((k[2] ?? k[3] ?? k[4]).split(",")[0], open + 1 + k.index);
      }
      return inter.length && !others.size ? [Math.min(...inter)] : [];
    },
  },
  {
    id: "glow-shadow",
    family: "looks-generated",
    severity: "minor",
    stacks: null,
    message: "Colored glow shadow.",
    fix: "Shadows carry depth, not color: use the platform elevation or a soft neutral shadow, or remove it.",
    find({ code, stack }) {
      const hits = [];
      // text-shadow is layered like box-shadow (#200); textShadowColor is React
      // Native's text glow (#201); a filter drop-shadow() is one shadow (#199).
      // SwiftUI's shadow style reads the same: .shadow(.drop(color: ...)) (issue #1134).
      for (const m of matches(/\.shadow\(\s*(?:\.drop\(\s*)?color:\s*((?:[^,()]|\((?:[^()]|\([^()]*\))*\))+)|(?:shadowColor|textShadowColor|outlineSpotShadowColor|outlineAmbientShadowColor)["']?\s*[:=]\s*["']?((?:[^"',;\n}()]|\((?:[^()\n]|\([^()\n]*\))*\))+)|(?:ambientColor|spotColor)\s*=\s*((?:[^,()\n]|\((?:[^()\n]|\([^()\n]*\))*\))+)|\b(?:BoxShadow|Shadow)\(\s*color:\s*((?:[^,()\n]|\((?:[^()\n]|\([^()\n]*\))*\))+)|(?:box|text)-shadow:\s*((?:[^;\n\]]|(?<=,[ \t\r]*)\n)+)|(?<![\w-])(?:drop-|text-|inset-)?shadow-((?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}|primary|destructive)(?![\w-])|\bshadow-\[([^\]\n]+)\]|\bdrop-shadow\(((?:[^()\n]|\([^()\n]*\))*)\)|\b(?:box|text)Shadow["']?\s*(?::|=\s*\{?)\s*(?:"([^"\n]*)"|'([^'\n]*)'|`([^`]*)`)/, code)) {
        // Every chromatic Tailwind palette is a colored shadow; the grays never match (#708).
        // shadcn's primary and destructive tokens are a brand color too, as in decorative-blob
        if (m[6]) { hits.push(m.index); continue; }
        const raw = m.slice(1).find(Boolean) || "";
        const layers = m[5] || m[7] || m[9] || m[10] || m[11] ? glowLayers(raw.replace(/_/g, " "), stack) : raw ? [raw] : [];
        if (layers.some((value) => isGlowValue(value, stack))) hits.push(m.index);
      }
      // Dart arguments are named, so color: may follow blurRadius or offset. Only the call's own
      // top-level color: counts; a first-argument color: is read by the pattern above (#725).
      // Kotlin Shadow(color = ..., radius = ...) is named too, with = (#836).
      if (stack === "dart" || stack === "kotlin") {
        const masked = maskStrings(code, stack);
        const colorArg = /\s*color\s*[:=](?!=)\s*/y;
        const colorFirst = /\(\s*color:/y;
        let spent = 0;
        for (const m of matches(/\b(?:BoxShadow|Shadow)\(/, masked)) {
          if (spent > SCAN_BUDGET) break;
          const open = m.index + m[0].length - 1;
          const close = closeIndex(masked, open);
          spent += (close >= 0 ? close : masked.length) - open;
          colorFirst.lastIndex = open;
          if (close < 0 || colorFirst.test(masked)) continue;
          if (isGlowValue(namedCallArgument(masked, open + 1, close - 1, colorArg).trim(), stack)) hits.push(m.index);
        }
      }
      // React Native's boxShadow array of objects (#837): one object with a glow color and a blur is a glow.
      if (stack === "js" || stack === "web") {
        const unknownShadowValue = Symbol("unknown shadow value");
        const staticShadowProperties = (object, depth = 0) => {
          const text = object.trim();
          if (depth > 16 || text[0] !== "{" || closeIndex(text, 0) !== text.length) return null;
          const properties = new Map();
          for (const rawProperty of expressionItems(text, 1, text.length - 1)) {
            const property = rawProperty.trim();
            if (property.startsWith("...")) {
              let spread = property.slice(3).trim();
              while (spread[0] === "(" && closeIndex(spread, 0) === spread.length) spread = spread.slice(1, -1).trim();
              const spreadProperties = staticShadowProperties(spread, depth + 1);
              if (spreadProperties) {
                for (const [key, value] of spreadProperties) properties.set(key, value);
              } else {
                // Preserve unknown overrides through nested spreads; later own properties still win.
                properties.set("color", unknownShadowValue);
                properties.set("blurRadius", unknownShadowValue);
              }
              continue;
            }
            const key = /^(?:(["'])(color|blurRadius)\1|(color|blurRadius))\s*:\s*/.exec(property);
            if (key) properties.set(key[2] || key[3], property.slice(key[0].length).trim());
          }
          return properties;
        };

        // The key may be quoted, like the string form (#1625).
        for (const m of matches(/(?:\bboxShadow|(["'])boxShadow\1)\s*:\s*\[/, code)) {
          const close = closeIndex(code, m.index + m[0].length - 1);
          if (close < 0) continue;
          const arrayOpen = m.index + m[0].length - 1;
          for (const rawEntry of expressionItems(code, arrayOpen + 1, close - 1)) {
            const entry = rawEntry.trim();
            const properties = staticShadowProperties(entry);
            if (!properties) continue;
            const blurText = properties.get("blurRadius") || "";
            if (blurText === unknownShadowValue || properties.get("color") === unknownShadowValue) continue;
            const blur = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.exec(blurText);
            let colorText = properties.get("color") || "";
            while (colorText[0] === "(" && closeIndex(colorText, 0) === colorText.length) colorText = colorText.slice(1, -1).trim();
            const color = /^(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|`((?:\\.|[^`\\])*)`)$/.exec(colorText);
            const colorValue = color?.[1] ?? color?.[2] ?? color?.[3];
            if (blur && Number.isFinite(+blur[0]) && +blur[0] > 0 && colorValue !== undefined && !colorValue.includes("${") && isGlowValue(colorValue, stack)) {
              hits.push(m.index);
              break;
            }
          }
        }
      }
      return hits;
    },
  },
  {
    id: "status-dot",
    family: "looks-generated",
    severity: "minor",
    stacks: null,
    message: "Small colored dot. Decorative dots next to labels are a common generated tell.",
    fix: "Keep it only if it shows a real status the user acts on, with a text label or shape, never color alone. Otherwise delete it.",
    find({ code, stack }) {
      const hits = [];
      // MUI's <Badge variant="dot" /> and Chakra's <Box boxSize={2} borderRadius="full"
      // bg="green.500" /> are the same 8px dot.
      if (stack === "js" || stack === "web") {
        for (const b of matches(/<Badge\b[^>]*\bvariant\s*=\s*["']dot["']/g, code)) hits.push(b.index);
        // Quasar's <q-badge dot />, Vuetify's <v-badge dot />, Ant Design's <Badge dot />,
        // Naive UI's <n-badge dot />, Element Plus's <el-badge is-dot /> and Mantine's <Indicator dot />.
        for (const b of matches(/<(?:[aqvn]-badge|Badge|NBadge|Indicator)\b[^>]*\bdot(?:\s*=\s*(?:true|\{\s*true\s*\}|["']true["']))?(?![\w=:-])|<(?:el-badge|ElBadge)\b[^>]*\b(?:is-dot|isDot)(?:\s*=\s*(?:true|\{\s*true\s*\}|["']true["']))?(?![\w=:-])/g, code)) hits.push(b.index);
        // Mantine's <Indicator size={8} /> is the same dot written with a size instead of `dot`;
        // a label or children make it a count bubble instead (#1056 follow-up).
        for (const b of matches(/<Indicator\b[^>]*\bsize\s*=\s*\{\s*(?:[1-9]|1[0-2])\s*\}[^>]*\/>/g, code)) {
          if (!/\blabel\b/.test(b[0])) hits.push(b.index);
        }
        // antd's own stylesheet draws the dot with .ant-badge-status-dot, and PrimeVue's
        // with .p-badge-dot.
        for (const b of matches(/["'][^"'\n]*\b(?:ant-badge-status-dot|p-badge-dot|el-badge__content)\b[^"'\n]*["']/g, code)) hits.push(b.index);
        for (const b of matches(/<Box\b[^>]*\bboxSize\s*=\s*\{\s*2(?:\s*\.\s*0)?\s*\}[^>]*\bborderRadius\s*=\s*["']full["'][^>]*\bbg\s*=\s*["'](?:green|emerald|teal|blue|indigo|purple|red|orange|yellow|pink)\.\d{3}["']/g, code)) hits.push(b.index);
        // daisyUI writes the same dot as a tiny badge in a status color: badge-xs with
        // badge-success and friends.
        const daisyDotColors = ["badge-success", "badge-warning", "badge-error", "badge-info", "badge-primary", "badge-secondary", "badge-accent"];
        for (const literal of code.includes("badge-xs") ? stringLiterals(code, stack) : []) {
          if (!literal.closed || !literal.contents.includes("badge-xs")) continue;
          const tokens = new Set(literal.contents.split(/\s+/));
          if (!tokens.has("badge-xs") || !daisyDotColors.some((c) => tokens.has(c))) continue;
          const end = literal.from + literal.contents.length + 1;
          if (/^[^<>]*(?:\/>|>\s*<\/)/.test(code.slice(end, end + 200))) hits.push(literal.start);
        }
        // Chakra's string spellings of the same 8px dot, with <Circle> or a sized <Box>.
        for (const b of matches(/<(?:Circle|Box)\b[^>]*\b(?:size|boxSize|w|width)\s*=\s*["'](?:8px|0\.5rem)["'][^>]*\b(?:bg|background)\s*=\s*["'][a-z]+\.\d{3}["']/g, code)) hits.push(b.index);
      }
      // antd's <Badge status="success" /> draws the same 8px dot before its text.
      if (stack === "js" || stack === "web") {
        for (const m of matches(/<Badge\b[^>]*\bstatus\s*=\s*["'](?:success|processing|default|error|warning)["']/g, code)) hits.push(m.index);
      }
      const small = (n) => n >= 3 && n <= 12;
      if (stack === "js" || stack === "web") {
        // JS style / MUI sx / Vue :style: bare numbers and quoted lengths (issue #578).
        const jsNum = "(?:\\d+(?:\\.\\d+)?|\\.\\d+)";
        const jsDimTok = `(?:["'\`](${jsNum})(px|rem)?["'\`]|(${jsNum}))`;
        const jsRadTok = `(?:["'\`](${jsNum})(px|rem|%)["'\`]|(${jsNum}))`;
        const jsPx = (n, unit) => (unit === "rem" ? n * 16 : n);
        const parseJsDim = (m) => (m ? jsPx(+(m[1] || m[3]), (m[2] || "").toLowerCase()) : NaN);
        const jsRound = (m, w) => {
          if (!m) return false;
          const n = +(m[1] || m[3]);
          const unit = (m[2] || "").toLowerCase();
          return unit === "%" ? n >= 50 : jsPx(n, unit) >= w / 2;
        };
        const heightRe = new RegExp(`(?<![\\w$-])(["']?)height\\1\\s*:\\s*${jsDimTok}`, "gi");
        const radiusRe = new RegExp(`(?<![\\w$-])(["']?)borderRadius\\1\\s*:\\s*${jsRadTok}`, "i");
        for (const m of matches(new RegExp(`(?<![\\w$-])(["']?)width\\1\\s*:\\s*${jsDimTok}`, "g"), code)) {
          const w = parseJsDim({ 1: m[2], 2: m[3], 3: m[4] });
          if (!small(w)) continue;
          const around = code.slice(Math.max(0, m.index - 120), m.index + 200);
          const rad = radiusRe.exec(around);
          if (!jsRound(rad && { 1: rad[2], 2: rad[3], 3: rad[4] }, w)) continue;
          const heights = [...around.matchAll(heightRe)];
          const square = heights.length
            ? heights.some((h) => parseJsDim({ 1: h[2], 2: h[3], 3: h[4] }) === w)
            : /(?<![\w$-])(["']?)aspectRatio\1\s*:\s*(?:1(?![\d.])|(["'`])\s*1(?:\s*\/\s*1)?\s*\2)/.test(around);
          if (square) hits.push(m.index);
        }
        for (const m of matches(/["'`][^"'`\n]*\b(?:[wh]|size)-(?:1|1\.5|2|2\.5|3)\b[^"'`\n]*["'`]/, code)) {
          const dim = "(?:1|1\\.5|2|2\\.5|3)\\b";
          const both = new RegExp(`\\bw-${dim}`).test(m[0]) && new RegExp(`\\bh-${dim}`).test(m[0]);
          // A spinner is small and round too, but it is a loading indicator, not a status dot.
          if (/\banimate-spin\b/.test(m[0])) continue;
          if (/\brounded-full\b/.test(m[0]) && (both || new RegExp(`\\bsize-${dim}`).test(m[0]))) hits.push(m.index);
        }
        // Arbitrary Tailwind sizes: w-[6px] h-[6px] and size-[8px] with rounded-full.
        // The lookbehind keeps min-w-[8px] and max-h-[8px] from supplying a dimension.
        // A rem size is read at 16px per rem: size-[0.5rem] is the same dot as size-[8px].
        const tailwindSize = (name) => new RegExp(`(?<![-\\w])${name}-\\[(\\d+(?:\\.\\d+)?)(px|rem)\\]`);
        const tailwindPx = (m) => (m ? (m[2] === "rem" ? +m[1] * 16 : +m[1]) : NaN);
        for (const m of matches(/["'`][^"'`\n]*\b(?:[wh]|size)-\[\d+(?:\.\d+)?(?:px|rem)\][^"'`\n]*["'`]/, code)) {
          if (!/\brounded-full\b/.test(m[0]) || /\banimate-spin\b/.test(m[0])) continue;
          const w = tailwindSize("w").exec(m[0]);
          const h = tailwindSize("h").exec(m[0]);
          const s = tailwindSize("size").exec(m[0]);
          const width = w ? tailwindPx(w) : tailwindPx(s);
          const height = h ? tailwindPx(h) : tailwindPx(s);
          if (small(width) && width === height) hits.push(m.index);
        }
      }
      // A Tailwind v3 sheet applies the dot from a class:
      // .dot { @apply h-2 w-2 rounded-full bg-green-500; }. That is the same dot as
      // the class string in JSX, judged by the same size and round checks.
      for (const m of applyDirectives(code, stack)) {
        const c = m[0];
        if (!/\brounded-full\b/.test(c) || /\banimate-spin\b/.test(c)) continue;
        const dim = "(?:1|1\\.5|2|2\\.5|3)(?![\\w./])";
        const both = new RegExp(`(?<![\\w:-])w-${dim}`).test(c) && new RegExp(`(?<![\\w:-])h-${dim}`).test(c);
        const size = new RegExp(`(?<![\\w:-])size-${dim}`).test(c);
        if (both || size) hits.push(m.index);
      }
      // A <style> block is a stylesheet in any file, and a <style jsx> block is how styled-jsx
      // writes one (issue #1779); the tagged-template form needs the css/styled keyword.
      const styleBlocks = stack === "js" && /<style\b/i.test(code);
      const hasCssTemplates = stack === "js" && code.includes("`") && /\b(?:css|styled)\b/.test(code);
      if (stack === "css" || stack === "web" || hasCssTemplates || styleBlocks) {
        // Plain CSS declarations in one rule or one inline style attribute.
        // Resolve overrides by source order and !important before measuring, so
        // min-/max- prefixes and nested rules cannot supply a dimension or radius.
        const num = "(?:\\d+(?:\\.\\d+)?|\\.\\d+)";
        const valueRx = new RegExp(`^(${num})(px|rem|%)$`, "i");
        const parse = (v) => {
          const m = valueRx.exec(v.trim());
          return m ? { n: +m[1], unit: m[2].toLowerCase() } : null;
        };
        const px = (v, unit) => (unit === "rem" ? v * 16 : v);
        const effective = (text, prop) => {
          const re = new RegExp(`(?:^|[;{])\\s*(?<![-\\w])${prop}\\s*:\\s*([^;}]+)`, "gi");
          let best = null;
          for (const m of matches(re, text)) {
            const important = /!\s*important\b/i.test(m[1]);
            const d = { raw: m[1].replace(/!\s*important\b/i, "").trim(), important };
            if (!best || (d.important && !best.important) || d.important === best.important) best = d;
          }
          return best;
        };
        const measure = (d) => {
          if (!d) return NaN;
          const p = parse(d.raw);
          if (!p || p.unit === "%") return NaN;
          return px(p.n, p.unit);
        };
        const scope = (css, index, seen) => {
          const open = css.lastIndexOf("{", index);
          if (open === -1 || css.lastIndexOf("}", index) > open) {
            const a = css.lastIndexOf("style=", index);
            if (a === -1) return null;
            const q = css[a + 6];
            if (q !== '"' && q !== "'") return null;
            const to = css.indexOf(q, a + 7);
            if (to === -1 || to < index) return null;
            return { text: css.slice(a + 7, to), key: "s" + a };
          }
          const key = "b" + open;
          if (seen.has(key)) return { key };
          let stop = open + 1;
          while (stop < css.length && css[stop] !== "{" && css[stop] !== "}") stop++;
          return { text: css.slice(open + 1, stop), key, open, stop };
        };
        const round = (d, w) => {
          if (!d) return false;
          const groups = d.raw.split("/").map((g) => g.trim().split(/\s+/).filter(Boolean));
          if (!groups.length || groups.some((g) => !g.length)) return false;
          return groups.every((g) => {
            const corners = g.length === 1 ? [g[0], g[0], g[0], g[0]]
              : g.length === 2 ? [g[0], g[1], g[0], g[1]]
              : g.length === 3 ? [g[0], g[1], g[2], g[1]]
              : g.length === 4 ? g : null;
            return corners && corners.every((c) => {
              const p = parse(c);
              if (!p) return false;
              return p.unit === "%" ? p.n >= 50 : px(p.n, p.unit) >= w / 2;
            });
          });
        };
        const widthRx = new RegExp(`(?:^|[;{"'])\\s*(?<![-\\w])(?:width|inline-size)\\s*:\\s*[^;}]+`, "gi");
        const scanCss = (css, offset) => {
          const seen = new Set();
          // Every width in one rule shares that rule's scope, so the rule around a match is
          // found once instead of once per declaration: the scans stay linear on a long sheet.
          let around = null;
          for (const m of matches(widthRx, css)) {
            const r = around && m.index > around.open && m.index < around.stop ? around : scope(css, m.index, seen);
            if (!r || seen.has(r.key)) continue;
            seen.add(r.key);
            if (r.open !== undefined) around = r;
            const w = measure(effective(r.text, "width") ?? effective(r.text, "inline-size"));
            if (!small(w)) continue;
            const hDecl = effective(r.text, "height") ?? effective(r.text, "block-size");
            const aspect = effective(r.text, "aspect-ratio");
            const square = hDecl ? measure(hDecl) === w : (aspect && /^1(?:\s*\/\s*1)?$/i.test(aspect.raw));
            if (!square) continue;
            if (round(effective(r.text, "border-radius"), w)) hits.push(offset + m.index + m[0].search(/width|inline-size/i));
          }
        };
        if (styleBlocks) {
          for (const m of matches(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, code)) scanCss(m[1], m.index + m[0].indexOf(">") + 1);
        }
        if (stack === "css" || stack === "web") {
          scanCss(code, 0);
        } else {
          // styled-components and Emotion tagged templates form a CSS rule (issue #621).
          const templateTag = /(?<![\w$.])(?:css|styled(?:\.[\w$]+|\s*\([^()\n]*\)))(?=[\s<]|$)/;
          const scanTaggedCss = (from, to, depth) => {
            const delimiters = /["'`/]/g;
            delimiters.lastIndex = from;
            let token;
            while ((token = delimiters.exec(code)) && token.index < to) {
              const start = token.index;
              if (token[0] !== "`") {
                const lineEnd = code.indexOf("\n", start);
                const stop = token[0] === "/" || lineEnd === -1 || lineEnd > to ? to : lineEnd;
                const end = token[0] === "/" && isRegexStart(code, start)
                  ? skipRegex(code, start)
                  : skipExpressionLiteral(code, start, stop);
                if (end > start) delimiters.lastIndex = end;
                continue;
              }
              const template = readCssTemplate(code, start + 1, to);
              if (!template) break;
              delimiters.lastIndex = template.end;
              const prefix = code.slice(Math.max(from, start - 256), start);
              const tagged = [...matches(templateTag, prefix)].some((m) => {
                const suffix = prefix.slice(m.index + m[0].length).trimEnd();
                return !suffix || (suffix.startsWith("<") && !topLevelOnly(suffix).includes(";") &&
                  skipTypeArguments(suffix, 0) === suffix.length);
              });
              if (!tagged) continue;
              scanCss(`{${template.text}}`, start);
              // Conditional css fragments are rules of their own. Keep their source offsets.
              if (depth < 8) {
                for (const [open, close] of template.interpolations) scanTaggedCss(open, close, depth + 1);
              }
            }
          };
          scanTaggedCss(0, code.length, 0);
        }
      }
      if (stack === "xml") {
        // An Android oval drawable sized as a dot is the same dot in the View system (#723).
        const budget = { spent: 0 };
        const sizeAttr = (tag, name) => {
          const a = new RegExp(`\\bandroid:${name}\\s*=\\s*"(\\d+(?:\\.\\d+)?)dp"`).exec(tag);
          return a ? +a[1] : NaN;
        };
        for (const m of matches(/<shape(?=[\s/>])/, code)) {
          if (budget.spent > SCAN_BUDGET) break;
          const end = budgetedTagEnd(code, m.index + m[0].length, budget);
          const tag = code.slice(m.index, end + 1);
          if (!/\bandroid:shape\s*=\s*"oval"/.test(tag) || /\/\s*>$/.test(tag)) continue;
          const close = code.indexOf("</shape>", end + 1);
          if (close === -1) continue;
          const size = /<size(?=[\s/>])[^>]*>/.exec(code.slice(end + 1, close));
          if (!size) continue;
          const w = sizeAttr(size[0], "width");
          if (!small(w) || w !== sizeAttr(size[0], "height")) continue;
          hits.push(m.index);
        }
      }
      if (stack === "swift") {
        for (const m of matches(/\bCircle\(\)/, code)) {
          const f = /^[\s\S]{0,200}?\.frame\(\s*width:\s*(\d+(?:\.\d+)?)\s*,\s*height:\s*(\d+(?:\.\d+)?)/.exec(code.slice(m.index, m.index + 260));
          if (f && small(+f[1]) && +f[1] === +f[2]) hits.push(m.index);
        }
      }
      if (stack === "kotlin") {
        for (const m of matches(/\.size\(\s*(\d+)\.dp\s*\)/, code)) {
          if (!small(+m[1])) continue;
          // The size and the shape belong to the same call, not to neighbours: the arguments of
          // the call the modifier sits in, so a Spacer or a small Icon next to a round avatar
          // stays quiet (issue #1082, like the Flutter branch in #726).
          let depth = 0;
          let open = -1;
          for (let i = m.index - 1; i >= Math.max(0, m.index - 600); i--) {
            const c = code[i];
            if (c === ")") depth++;
            else if (c === "(") {
              if (depth === 0) { open = i; break; }
              depth--;
            }
          }
          let args;
          if (open === -1) {
            // A modifier chain outside any call: the chain's own lines.
            args = /^[^\n]*(?:\n\s*\.[^\n]*)*/.exec(code.slice(m.index, m.index + 400))[0];
          } else {
            const end = closeIndex(code, open);
            args = code.slice(open, end === -1 ? m.index + 160 : end);
          }
          // RoundedCornerShape(50) and (percent = 50) round every corner by half the side: a circle (issue #1133).
          if (/CircleShape|RoundedCornerShape\(\s*(?:percent\s*=\s*)?50\s*\)/.test(args)) hits.push(m.index);
        }
      }
      if (stack === "dart") {
        const dart = maskStrings(code, "dart");
        const budget = { spent: 0 };
        for (const m of matches(/BoxShape\.circle/, code)) {
          if(budget.spent > SCAN_BUDGET) {
            break;
          }

          // the size comes from the widget holding the decoration, not a spacer next to it (issue #726)
          const w = enclosingDartWidth(dart, m.index, budget);
          if(w !== null && small(w)) {
            hits.push(m.index);
          }
        }

        if (code.includes("CircleAvatar")) {
          // Small CircleAvatar with no image or child draws the same status dot (issue #560).
          const radiusArg = /\s*radius\s*:\s*/y;
          const avatarContent = /\s*(?:backgroundImage|foregroundImage|child)\s*:\s*/y;
          let spent = 0;
          for (const m of matches(/\bCircleAvatar\s*\(/, dart)) {
            if (spent > SCAN_BUDGET) break;
            const open = m.index + m[0].length - 1;
            const close = closeIndex(dart, open);
            spent += (close >= 0 ? close : dart.length) - open;
            if (close < 0) continue;
            const r = namedCallArgument(dart, open + 1, close - 1, radiusArg).trim();
            if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(r) || !small(+r * 2)) continue;
            if (namedCallArgument(dart, open + 1, close - 1, avatarContent).trim()) continue;
            hits.push(m.index);
          }
        }

        if (code.includes("Icons.")) {
          // A small Icon(Icons.circle) or Icon(Icons.fiber_manual_record) draws the same status dot (issue #1155).
          const sizeArg = /\s*size\s*:\s*/y;
          let spent = 0;
          for (const m of matches(/\bIcon\s*\(/, dart)) {
            if (spent > SCAN_BUDGET) break;
            const open = m.index + m[0].length - 1;
            const close = closeIndex(dart, open);
            spent += (close >= 0 ? close : dart.length) - open;
            if (close < 0) continue;
            const icon = namedCallArgument(dart, open + 1, close - 1, null).trim();
            if (!/^Icons\s*\.\s*(?:circle|fiber_manual_record)$/.test(icon)) continue;
            const s = namedCallArgument(dart, open + 1, close - 1, sizeArg).trim();
            if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(s) || !small(+s)) continue;
            hits.push(m.index);
          }
        }
      }
      return hits;
    },
  },
  {
    id: "nested-cards",
    family: "looks-generated",
    severity: "noticeable",
    stacks: ["js", "kotlin", "dart", "web", "xml", "swift"],
    message: "A card inside a card.",
    fix: "Keep one container level. Group inner content with spacing, a divider, or a list section instead.",
    find({ code: raw, stack, file }) {
      const hits = [];
      const budget = { spent: 0 };
      const source = lowerHtmlNames(raw, file);
      const code = maskStrings(source, stack);
      if (stack === "js" || stack === "web") {
        // Vuetify's v-card, Angular Material's mat-card, Quasar's q-card and Element Plus's el-card nest like ion-card (#202, #228).
        // Naive UI's n-card and Ant Design Vue's a-card nest like ion-card too (#266).
        // So does PrimeNG's p-card (#280).
        // NG-ZORRO's nz-card nests the same way (#326).
        // Shoelace's sl-card web component too (#342).
        // TDesign's t-card / TCard nest the same way (#343).
        // Chakra UI v3's Card.Root is the card itself; its Card.Header/Body/Footer parts are not (#305).
        // A card is a card however it is written, so a component card holding a class card, and a
        // class card holding a component card, nest like one tag inside itself.
        // Nuxt UI's UCard / u-card and BootstrapVue's b-card / BCard nest the same way (#1081).
        const cardTags = "(Card\\.Root|Card|IonCard|ion-card|VCard|v-card|mat-card|QCard|q-card|ElCard|el-card|NCard|n-card|ACard|a-card|p-card|nz-card|sl-card|fast-card|FastCard|TCard|t-card|UCard|u-card|BCard|b-card)";
        const cardName = new RegExp(`^${cardTags}$`);
        const isCard = (name, attributes) => cardName.test(name) || isClassCard(name, attributes);
        for (const m of matches(new RegExp(`<${cardTags}(?=[\\s/>])`), code)) {
          if (budget.spent > SCAN_BUDGET) break;
          const end = budgetedTagEnd(code, m.index + m[0].length, budget);
          if (end === -1) continue;
          if (/\/\s*$/.test(code.slice(m.index + m[0].length, end))) continue;
          if (containsNestedTag(code, end + 1, m[1], isCard)) hits.push(m.index);
        }
        // Plain HTML and Tailwind write the card as a class (#414): Bootstrap's card, or
        // rounded + border/ring-1 + shadow/bg-card, the soft bordered box of tells.md section 6.
        for (const m of matches(/<([A-Za-z][\w:.-]*)(?=\s)/, code)) {
          if (budget.spent > SCAN_BUDGET) break;
          const end = budgetedTagEnd(code, m.index + m[0].length, budget);
          if (end === -1) continue;
          const attributes = code.slice(m.index + m[0].length, end);
          if (/\/\s*$/.test(attributes) || !isClassCard(m[1], attributes)) continue;
          if (containsNestedTag(code, end + 1, m[1], isCard)) hits.push(m.index);
        }
      } else if (stack === "xml") {
        // Android View cards: MaterialCardView and CardView, bare or fully qualified (#561).
        const isViewCard = (name) => /(?:^|\.)(?:MaterialCardView|CardView)$/.test(name);
        for (const m of matches(/<((?:[A-Za-z]\w*\.)*(?:MaterialCardView|CardView))(?=[\s/>])/, code)) {
          if (budget.spent > SCAN_BUDGET) break;
          const end = budgetedTagEnd(code, m.index + m[0].length, budget);
          if (end === -1) continue;
          if (/\/\s*$/.test(code.slice(m.index + m[0].length, end))) continue;
          if (containsNestedTag(code, end + 1, m[1], isViewCard)) hits.push(m.index);
        }
      } else if (stack === "swift") {
        // SwiftUI has no Card view: a GroupBox holding another GroupBox is the plain nesting
        // (#1159). An element inside a GroupBox already reported is the same card, so the
        // outermost one wins.
        // Only the outermost card of a chain reports, and the matches come in source order, so a
        // high-water mark is enough: a Set or an array search made this quadratic (#1159 review).
        let outerEnd = -1;
        for (const m of matches(/\bGroupBox\s*[({]/, code)) {
          if (budget.spent > SCAN_BUDGET) break;
          const open = m.index + m[0].length - 1;
          // Charge the scan before any early exit, so a file of unclosed GroupBox( stays linear.
          let end = closeOf(code, open);
          if (end === -1) {
            budget.spent += code.length - open;
            continue;
          }
          // GroupBox("Plan") { ... } takes a title first; the body is the braces after it, or
          // the content: { ... } argument when there is no trailing closure.
          let body = null;
          if (code[open] === "(") {
            const trailing = /^\s*\{/.exec(code.slice(end));
            if (trailing) body = [end + trailing[0].length - 1, end + trailing[0].length - 1];
            else {
              const argument = /\bcontent\s*:\s*\{/.exec(code.slice(open, end));
              if (argument) body = [open + argument.index + argument[0].length - 1, open + argument.index + argument[0].length - 1];
            }
          } else {
            body = [open, open];
          }
          if (!body) {
            budget.spent += end - open;
            continue;
          }
          const inner = closeOf(code, body[0]);
          if (inner === -1) {
            budget.spent += code.length - open;
            continue;
          }
          budget.spent += inner - open;
          if (!/\bGroupBox\s*[({]/.test(code.slice(body[0] + 1, inner))) continue;
          if (m.index < outerEnd) continue;
          outerEnd = inner;
          hits.push(m.index);
        }
      } else {
        // Flutter's Material 3 named constructors Card.filled( and Card.outlined( are cards too (#356).
        const card = /\b(?:Elevated|Outlined|Filled)?Card(?:\.(?:filled|outlined))?\s*[({]/;
        for (const m of matches(card, code)) {
          if (budget.spent > SCAN_BUDGET) break;
          const open = m.index + m[0].length - 1;
          let end = closeOf(code, open);
          const lambda = /^\s*\{/.exec(code.slice(end));
          if (code[open] === "(" && lambda) end = closeOf(code, end + lambda[0].length - 1);
          budget.spent += end - open;
          if (card.test(code.slice(open + 1, end - 1))) hits.push(m.index);
        }
      }
      return hits;
    },
  },
  {
    id: "glass-everywhere",
    family: "looks-generated",
    severity: "minor",
    stacks: null,
    message: "Blur and glass used on several surfaces in one file.",
    fix: "Keep system materials behind bars and sheets. Make content surfaces opaque.",
    find({ code, stack }) {
      // Tailwind: backdrop-blur, backdrop-blur-<size> and backdrop-blur-[...]
      // count as blur surfaces. backdrop-blur-none removes the blur, so it
      // does not count. backdropFilter in a JS style object counts the same
      // way, except backdropFilter: "none". CSS `backdrop-filter: none` (and the
      // -webkit- form) removes the blur as well.
      // UIKit's UIBlurEffect( and UIGlassEffect( count as one surface each (#466, #840).
      // So does each <GlassView> from expo-glass-effect, but not a generic like
      // useRef<GlassView>, nor the <GlassContainer> that groups them (#747).
      // Compose gets the look from the Haze library (dev.chrisbanes.haze): each
      // .hazeEffect( and .hazeChild( is one glass surface, while .hazeSource(
      // is the content under it (#573).
      const base = [...matches(/\.(?:ultraThin|thin|regular|thick|ultraThick)Material\b|<BlurView\b|(?<![\w$])<GlassView\b|\bUIBlurEffect\(|\bUIGlassEffect\(|(?<![\w$])<VibrancyView\b|backdrop-filter(?!\s*:\s*none\b)|BackdropFilter\(|ImageFilter\.blur|\.glassEffect\(|\.hazeEffect\(|\.hazeChild\(|\bbackdrop-blur(?!-(?:none|0)\b)|\bbackdropFilter\b(?!["']?\s*:\s*["'`]none["'`])/, code)];
      let all = base;
      if (stack === "swift") {
        const blanked = blankLiterals(code, stack);
        const inString = (idx) => blanked[idx] !== code[idx];
        const swiftMaterials = [...matches(/\bMaterial\.(?:ultraThin|thin|regular|thick|ultraThick)\b/, code)]
          .filter((m) => !inString(m.index));
        all = [...base.filter((m) => !(m[0].endsWith("Material") && inString(m.index)) && !(m[0] === "UIGlassEffect(" && inString(m.index))), ...swiftMaterials]
          .sort((a, b) => a.index - b.index);
      }
      // A `-webkit-backdrop-filter` written next to the standard property is
      // the same blur surface, not a second one (#298): the `backdrop-filter`
      // inside `-webkit-backdrop-filter` already matches, so a standard
      // `backdrop-filter` that follows the prefixed declaration in the same
      // rule is dropped, and likewise a prefixed declaration that follows the
      // standard one, so the pair counts once in either order. A lone
      // prefixed declaration still counts.
      // Flutter's `BackdropFilter(filter: ImageFilter.blur(...))` is one
      // surface (#465): the blur that is a BackdropFilter's filter is dropped.
      const backdrops = all
        .filter((m) => m[0] === "BackdropFilter(")
        .map((m) => [m.index, closeOf(code, m.index + m[0].length - 1)]);
      const surfaces = all.filter((m) => {
        if (
          m[0] === "ImageFilter.blur" &&
          /\bfilter:\s*(?:\w+\.)?$/.test(code.slice(Math.max(0, m.index - 100), m.index)) &&
          backdrops.some(([start, end]) => m.index > start && m.index < end)
        ) return false;
        if (/supports-\[$|@supports\b[^{};]*$/.test(code.slice(Math.max(0, m.index - 300), m.index))) return false;
        // backdrop-filter with no ":" after it is a property named as a value, in transition,
        // transition-property, will-change or Tailwind's transition-[...], not a blur (issue #1135).
        if (m[0] === "backdrop-filter" && !/^["'`]?\s*:/.test(code.slice(m.index + m[0].length, m.index + m[0].length + 20))) return false;
        if (code.slice(m.index - 8, m.index) === "-webkit-") {
          return !/(?<!-webkit-)backdrop-filter\s*:(?!\s*none\b)[^{}<]*$/.test(code.slice(0, m.index - 8));
        }
        return !/-webkit-backdrop-filter\s*:(?!\s*none\b)[^{}<]*$/.test(code.slice(0, m.index));
      });
      return surfaces.length >= 3 ? [surfaces[0].index] : [];
    },
  },
  {
    id: "sparkle-icon",
    family: "looks-generated",
    severity: "minor",
    stacks: null,
    message: "Sparkle icon. It usually marks an AI feature or stands in for meaning.",
    fix: "Use an icon that names the action, or a text label. If it marks an AI feature, make sure that feature is not in the way of the core task.",
    find({ code, stack }) {
      // SF Symbols are often derived from "sparkle"/"sparkles" or
      // "wand.and.stars"/"wand.and.sparkles", for example
      // "sparkles.rectangle.stack" and "wand.and.stars.inverse". Iconify
      // names take the form "<set>:sparkles?" or the Nuxt "i-<set>-sparkles?".
      // Check the complete string literal so a quoted symbol is only flagged
      // when the literal is exactly that symbol; substrings and apostrophes
      // inside longer text stay quiet.
      // An Iconify name may carry a style word before or after it, and a size: "ph:sparkle-fill",
      // "heroicons:sparkles-20-solid", "ic:outline-auto-awesome" (#652).
      const iconifyStyle = "(?:baseline|solid|outline|outlined|fill|filled|bold|duotone|light|thin|line|sharp|round|rounded|twotone)";
      const iconifyName = `(?:${iconifyStyle}-)?(?:sparkles?|wand-sparkles|auto-awesome)(?:-\\d+)?(?:-${iconifyStyle})?`;
      const symbol = new RegExp(`^(?:sparkles?(?:\\.[a-z0-9._-]+)?|wand\\.and\\.(?:stars|sparkles)(?:\\.[a-z0-9._-]+)?|[a-z0-9-]+:${iconifyName}|i-[a-z0-9-]+-${iconifyName}|wand-magic-sparkles)$`);
      // Fluent UI names its sparkle SparkleRegular, SparkleFilled, or sized like Sparkle24Regular (#324).
      // Material Design Icons (@mdi/font, @mdi/js, Vuetify, MaterialCommunityIcons) call it
      // creation (#357). That is an ordinary word, so only mdi-creation, mdiCreation and an
      // icon or name attribute count, as drawer-nav does for name="menu". A name attribute
      // counts only on an icon component (MaterialCommunityIcons, ion-icon), since
      // <input name="creation"> names a form field.
      // A value in braces must be the whole expression: {"creation"}, not {"creation" + "Date"}.
      const mdi = /(?<![\w-])mdi-creation(?:-outline)?(?![\w-])|\bmdiCreation(?:Outline)?\b|\b(name|icon)\s*=\s*(?:["']creation(?:-outline)?["']|\{\s*["']creation(?:-outline)?["']\s*\})/;
      // Ionicons names its variants sparkles, sparkles-outline and sparkles-sharp (#376). The
      // hyphen suffix is only a name on an icon, so a name or icon attribute needs an icon tag,
      // as with mdi. A React import from "ionicons/icons" names the camelCase variants.
      const ionicons = /(?<![\w:-])(\[(?:name|icon)\]|(?:name|icon))(?![\w:-])\s*=\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\{[^{}]*\})/;
      const ioniconsImport = /\bimport\s*\{([^}]*)\}\s*from\s*["']ionicons\/icons["']/;
      const re = /\bauto_awesome(?:_(?:rounded|outlined|sharp))?\b|\bAutoAwesome(?:Outlined|Rounded|Sharp|TwoTone)?(?:Icon)?\b|\bSparkles\b|\bCupertinoIcons\.sparkles\b|\bLucideIcons\.sparkles?\b|\bPhosphorIcons(?:Regular|Bold|Fill|Light|Thin|Duotone)?\.sparkle\b|\bFontAwesomeIcons\.wandMagicSparkles\b|\bSparklesIcon\b|\bSparkle\b|\bSparkleIcon\b|\bSparkles?FillIcon\b|\bSparks(?:Solid)?\b|\bIconSparkles(?:Filled|Outline|Sharp|Rounded|TwoTone|Duotone|Bold|Light|Thin)?\b|\bWandSparkles\b|\bWandSparklesIcon\b|✨|\b(?:Hi(?:Outline|Mini)?|Lu|Tb|Pi|Ph|Bs|Io|Ri|Gi)Sparkles?(?:Fill|Line|Outline|Sharp|Bold|Duotone|Light|Thin)?\b|\bRiSparkling(?:2)?(?:Fill|Line)?\b|\bMd(?:Outline|Round|Sharp|TwoTone)?AutoAwesome\b|\b[Ff]a(?:WandMagic)?Sparkles\b|(?<![\w-])fa-(?:wand-magic-|wand-)?sparkles(?![\w-])|(?<![\w-])mdi-sparkles(?![\w-])|(?<![\w-])ph-sparkle(?![\w-])|(?<![\w-])ri-sparkling(?:-2)?-(?:line|fill)(?![\w-])|\bBsStars\b|(?<![\w-])bi-stars(?![\w-])|\bSparkle(?:\d{2})?(?:Regular|Filled)\b|\bWand2(?:Icon)?\b|\bStarsIcon\b|\bLucideStars\b|\bAutoFix(?:High|Normal|Off)(?:Outlined|Rounded|Sharp|TwoTone)?(?:Icon)?\b|\bMd(?:Outline|Round|Sharp|TwoTone)?AutoFix(?:High|Normal|Off)\b|(?<!\b(?:const|let|var|final)\s+)\bauto_fix_(?:high|normal|off)(?:_(?:rounded|outlined|sharp))?\b(?!\??\s*(?::|=(?!=)))|(?<![\w-])x-(?:heroicon-[a-z]|lucide)-sparkles?(?![\w-])/;
      // Blade UI Kit exposes Heroicons and Lucide as Blade components,
      // <x-heroicon-o-sparkles> and <x-lucide-sparkles>, with no import or
      // string literal to read.
      // Flutter's Icons has each one in _rounded, _outlined and _sharp too (#727).
      // Flutter's Cupertino set has the SF Symbol as CupertinoIcons.sparkles (#759).
      // Flutter packages name theirs as members: LucideIcons.sparkles, PhosphorIcons(Bold).sparkle,
      // FontAwesomeIcons.wandMagicSparkles (#842).
      // react-icons spells Font Awesome's wand FaWandMagicSparkles, and Game Icons has GiSparkles (#780).
      // Sparkle is also the Mac app update framework: a Swift module import of it,
      // `import Sparkle`, `@_exported import Sparkle` or `@testable import Sparkle`, names no icon (#1076).
      // Swift 6 access-level imports (`public import Sparkle`) count too. The name must end
      // its line, so at most one match per line has its line read, and the whole line before
      // it is read, so a long comment after `import` does not hide it.
      const swiftImport = /^[ \t]*(?:@\w+[ \t]+)*(?:(?:public|package|internal|fileprivate|private)[ \t]+)?import[ \t]+$/;
      const hits = [...matches(re, code)]
        .filter((m) => !(stack === "swift" && m[0] === "Sparkle"
          && /^[ \t]*(?:;[ \t]*)?(?:\/\/[^\n]*)?(?:\r?\n|$)/.test(code.slice(m.index + m[0].length, m.index + m[0].length + 200))
          && swiftImport.test(code.slice(code.lastIndexOf("\n", m.index - 1) + 1, m.index))))
        .map((m) => m.index);
      // Tabler Icons web font class (`<i class="ti ti-sparkles">`, #834); skip CSS
      // stylesheets and `<style>` blocks (`.ti-sparkles::before`, `[class~=ti-sparkles]`)
      // while still catching HTML classes and JS DOM selectors.
      // A Lucide SVG copied from lucide.dev carries class="lucide lucide-sparkles" the same way.
      const sheets = stylesheets(code, stack);
      for (const m of matches(/(?<![\w-])(?:ti-sparkles|lucide-(?:wand-)?sparkles)(?![\w-])/, code)) {
        if (sheets.some((s) => m.index >= s.offset && m.index < s.offset + s.text.length)) continue;
        hits.push(m.index);
      }
      // Android Studio names the drawable ic_auto_awesome_24 or baseline_auto_awesome_24, where \b
      // does not match, so these names count only as a drawable reference (#572).
      const drawable = /(?<=@drawable\/|\bR\.drawable\.)(?:ic_)?(?:(?:baseline|outline|round|sharp|twotone)_)?auto_(?:awesome|fix_(?:high|normal|off))(?:_\d+)?\b/;
      for (const m of matches(drawable, code)) if (!hits.includes(m.index)) hits.push(m.index);
      // Lucide's Stars is an alias of Sparkles (#408), but "Stars" is also a plain word and a
      // common rating component. It counts in a Lucide import, and as a <Stars> tag only in a
      // file that imports it from Lucide.
      const lucideImport = /\bimport\s*\{([^}]*)\}\s*from\s*["'](?:lucide-react|lucide-react-native|lucide-vue-next|lucide-svelte|@lucide\/[\w-]+)["']/;
      let lucideStars = false;
      for (const m of matches(lucideImport, code)) {
        let offset = m[0].indexOf("{") + 1;
        for (const specifier of m[1].split(",")) {
          const star = /^\s*Stars(?:\s+as\s+([\w$]+))?\s*$/.exec(specifier);
          if (star) {
            hits.push(m.index + offset + specifier.search(/\S/));
            // Only an unaliased import binds the local name Stars.
            if (!star[1]) lucideStars = true;
          }
          offset += specifier.length + 1;
        }
      }
      if (lucideStars) for (const m of matches(/<Stars\b/, code)) hits.push(m.index);
      let owners = 0;
      for (const pattern of [mdi, ionicons]) {
        for (const m of matches(pattern, code)) {
          if (pattern === ionicons && !exactIoniconSparkleValue(
            m[0].slice(m[0].indexOf("=") + 1), m[1].startsWith("[")
          )) continue;
          if (pattern === mdi ? m[1] === "name" : pattern === ionicons) {
            // `name` and Ionicons attributes only count on icon components.
            if (pattern === ionicons && ++owners > 100) continue;
            const tagName = pattern === ionicons
              ? ownerTagName(code, m.index)
              : [...code.slice(Math.max(0, m.index - 2000), m.index).matchAll(/<([A-Za-z][\w.:-]*)/g)].pop()?.[1];
            if (!/icon/i.test(tagName ?? "")) continue;
          }
          hits.push(m.index);
        }
      }
      for (const m of matches(ioniconsImport, code)) {
        let offset = m[0].indexOf("{") + 1;
        for (const specifier of m[1].split(",")) {
          if (/^\s*sparkles(?:Outline|Sharp)?(?:\s+as\s+[\w$]+)?\s*$/.test(specifier)) {
            hits.push(m.index + offset + specifier.search(/\S/));
          }
          offset += specifier.length + 1;
        }
      }

      for (const literal of stringLiterals(code, stack)) {
        if (symbol.test(literal.contents)) hits.push(literal.start);
      }

      return hits.sort((a, b) => a - b);
    },
  },
  {
    id: "default-lucide",
    family: "looks-generated",
    severity: "minor",
    stacks: ["js", "web"],
    message: "Lucide's generic feature icons (Zap, Rocket, Shield...) at the default stroke (first use in this file).",
    fix: "Pick icons that name the action, not the mood. If the set should stay, give it a house style (stroke width, size) instead of the defaults. If the stroke is already set globally on .lucide in CSS, add default-lucide to ignoreRules in .unslop-anything/config.json.",
    find({ code, stack }) {
      // Reported once per file, like transition-all: the tell is a grid of
      // three or more stock feature icons, not one icon. Sparkles is left
      // to sparkle-icon. A name counts only as a whole name, with Lucide's
      // `...Icon` and `Lucide...` aliases, so ShieldOff or Stars stay quiet.
      // A stroke set on the file's own hand-drawn <svg> or <path> says
      // nothing about the Lucide icons, so those tags are blanked first.
      // An attribute expression holding JSX (children={<Zap ... />}) is
      // kept, since the icons inside it carry their own stroke.
      // The tag reads share SCAN_BUDGET, and the blanked ranges are marked
      // first and applied in one pass, so many tags stay linear (#613).
      const plainSvg = /<(?:svg|g|path|circle|rect|line|polyline|polygon|ellipse|use|image|text|tspan|textPath|symbol|marker|defs|clipPath|mask|pattern)(?=[\s/>])/;
      const dataLucide = new Map();
      const lucideSvgs = new Set();
      const stockLucide = /^(?:zap|rocket|shield|shield-check|trending-up|target|award|layers|cpu)$/;
      const pascal = (name) => name.replace(/(?:^|-)([a-z])/g, (_, c) => c.toUpperCase());
      const tagStartPattern = /<([A-Za-z][\w:.-]*)(?=[\s/>])/y;
      const seenTags = new Set();
      let attributeScan = 0;
      const attributeCandidates = code.includes("data-lucide") ? matches(/\bdata-lucide\b/, code) : [];
      let tagCursor = 0;
      let activeTag = null;
      for (const candidate of attributeCandidates) {
        if (!activeTag || candidate.index < activeTag.start || candidate.index >= activeTag.end) {
          activeTag = null;
          while (tagCursor <= candidate.index) {
            const start = code.indexOf("<", tagCursor);
            if (start < 0 || start > candidate.index) {
              tagCursor = candidate.index + 1;
              break;
            }
            tagStartPattern.lastIndex = start;
            const tag = tagStartPattern.exec(code);
            if (!tag) {
              tagCursor = start + 1;
              continue;
            }
            const end = tagEnd(code, start + tag[0].length);
            attributeScan += (end < 0 ? code.length : end) - start;
            if (attributeScan > SCAN_BUDGET) break;
            tagCursor = end < 0 ? code.length : end + 1;
            if (end >= 0 && candidate.index < end) {
              activeTag = { start, end, name: tag[1], attributesStart: start + tag[0].length };
              break;
            }
          }
        }
        if (attributeScan > SCAN_BUDGET) break;
        if (!activeTag || seenTags.has(activeTag.start)) continue;
        seenTags.add(activeTag.start);
        const { start, name, attributesStart } = activeTag;
        const attrs = code.slice(attributesStart, activeTag.end);
        const attribute = /([^\s=\/>\{\}]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
        for (let attr; (attr = attribute.exec(attrs)); ) {
          const value = attr[2] ?? attr[3] ?? attr[4];
          if (attr[1] === "data-lucide" && value && stockLucide.test(value)) {
            dataLucide.set(start, pascal(value));
            if (name.toLowerCase() === "svg") lucideSvgs.add(start);
            break;
          }
        }
      }
      // A Lucide SVG copied from lucide.dev names itself in its class, class="lucide lucide-zap".
      // It is blanked below like any other <svg>, so only its default stroke width counts here.
      const copiedBudget = { spent: 0 };
      for(const m of matches(/<svg(?=[\s>])/, code)) {
        if(copiedBudget.spent > SCAN_BUDGET) {
          break;
        }

        let end = jsxTagEnd(code, m.index + 1);
        if(end === -1) {
          end = budgetedTagEnd(code, m.index + 4, copiedBudget);
        } else {
          copiedBudget.spent += end - m.index;
        }
        if(end === -1 || copiedBudget.spent > SCAN_BUDGET) {
          break;
        }

        const tag = code.slice(m.index, end);
        const name = /\s(?:class|className)\s*=\s*(?:\{\s*)?["'`](?:[^"'`]*\s)?lucide-(zap|rocket|shield|shield-check|trending-up|target|award|layers|cpu)(?=["'`\s])/.exec(tag);
        if(name && !/\sstroke-?[wW]idth\s*=\s*\{?\s*["']?(?!2(?:\.0)?\b)\d/.test(tag)) {
          dataLucide.set(m.index, pascal(name[1]));
        }
      }

      const budget = { spent: 0 };
      let blanked = null;
      for (const m of matches(plainSvg, code)) {
        if (budget.spent > SCAN_BUDGET) break;
        if (lucideSvgs.has(m.index)) continue;
        let kept = [];
        const keep = (open, close) => {
          if (/<[A-Za-z]/.test(code.slice(open, close))) kept.push([open, close]);
        };
        let end = jsxTagEnd(code, m.index + 1, keep);
        budget.spent += (end === -1 ? code.length : end) - m.index;
        if (end === -1) {
          kept = [];
          end = budgetedTagEnd(code, m.index + 1, budget, keep);
        }
        // No ">" is left in the file, so no later tag closes either.
        if (end === -1) break;
        // A later tag overrides an earlier one where they overlap, as when
        // each tag was blanked in turn: 1 is blanked, 0 is kept.
        blanked ??= new Uint8Array(code.length);
        blanked.fill(1, m.index, end);
        for (const [open, close] of kept) blanked.fill(0, open, close);
      }
      let strokes = code;
      if (blanked) {
        const parts = [];
        let last = 0;
        for (let i = 0; i < code.length; i++) {
          if (!blanked[i]) continue;
          let j = i;
          while (j < code.length && blanked[j]) j++;
          parts.push(code.slice(last, i), " ".repeat(j - i));
          last = i = j;
        }
        parts.push(code.slice(last));
        strokes = parts.join("");
      }
      if (/(?<![\w-])(?:strokeWidth|stroke-width|absoluteStrokeWidth)(?![\w-])/.test(strokes)) return [];
      // Nuxt UI and Iconify name the same icons as strings: "i-lucide-zap", "lucide:shield-check" (#653).
      const iconify = /^(?:i-lucide-|lucide:)(zap|rocket|shield|shield-check|trending-up|target|award|layers|cpu)$/;
      const feature = /^(?:Lucide)?(Zap|Rocket|Shield|ShieldCheck|TrendingUp|Target|Award|Layers|Cpu)(?:Icon)?$/;
      // The same names come in through require() in a CommonJS or transpiled file.
      const iconPkg = "(?:lucide-(?:react|react-native|vue-next|svelte|angular|preact|solid)|@lucide\\/(?:vue|svelte|astro))";
      const re = new RegExp(
        `\\bimport\\s+(?:type\\s+)?(?:[\\w$]+\\s*,\\s*)?\\{([^}]*)\\}\\s*from\\s*["']${iconPkg}["']` +
        `|\\b(?:const|let|var)\\s+\\{([^}]*)\\}\\s*=\\s*require\\s*\\(\\s*["']${iconPkg}["']\\s*\\)`,
      );
      const names = new Set();
      let first = -1;
      for (const m of matches(re, code)) {
        for (const specifier of (m[1] ?? m[2]).split(",")) {
          const name = /^\s*(?:type\s+)?([\w$]+)/.exec(specifier)?.[1];
          const base = name && feature.exec(name)?.[1];
          if (base) {
            names.add(base);
            if (first === -1 || m.index < first) first = m.index;
          }
        }
      }
      for (const literal of stringLiterals(code, stack)) {
        const name = iconify.exec(literal.contents)?.[1];
        if (!name) continue;
        names.add(pascal(name));
        if (first === -1 || literal.start < first) first = literal.start;
      }
      // Lucide's own HTML and CDN form, <i data-lucide="zap"> (issue #833).
      for (const [index, name] of dataLucide) {
        names.add(name);
        if (first === -1 || index < first) first = index;
      }
      return names.size >= 3 ? [first] : [];
    },
  },
  {
    id: "emoji-icon",
    family: "looks-generated",
    severity: "minor",
    stacks: ["swift", "kotlin", "dart", "js", "web", "xml", "localized"],
    message: "Emoji in interface text, often standing in for an icon.",
    fix: "Use the platform icon set (SF Symbols, Material Symbols) with an accessibility label, or drop it.",
    find({ code, stack }) {
      // Only emoji sitting beside a word, as in "🚀 Fast" or "Video 📺". Emoji
      // pickers, reactions and user content are left alone.
      // A number or an interpolated value counts as the label too when a word
      // follows it, as in "🔥 0-day streak" and `🔥 ${streak}-day streak`.
      // Swift spells that interpolation \(streak), so the backslash and the
      // parentheses are the label as well: "🔥 \(streak)-day streak".
      const value = String.raw`(?:\d[\d,.]*|\\\([^)\n]{1,40}\)|\$\{[^}\n]{1,40}\}|\{[^{}\n]{1,40}\})[-\s]?\p{L}{2,}`;
      const emoji = String.raw`(\p{Emoji_Presentation}|\p{Extended_Pictographic}️)`;
      const re = new RegExp(
        // The emoji often sits in its own span so it can be sized: <span>🚀</span> Fast deploys
        // (issue #1323).
        String.raw`(?<!\p{L})${emoji}\s?(?:\p{L}{2,}|${value})|\p{L}{2,}\s?${emoji}|<span\b[^<>]*>\s*${emoji}\s*</span>\s*(?:\p{L}{2,}|${value})|\p{L}\p{L}\s*<span\b[^<>]*>\s*${emoji}\s*</span>`,
        "u",
      );
      const hits = [];
      for (const m of matches(re, code)) {
        if ((m[1] || m[2] || m[3] || m[4]) === "✨") continue; // reported by sparkle-icon
        // Native and multiline log messages are not visible copy (issue #636).
        if (insideLogCall(code, m.index, stack)) continue;
        const lineStart = code.lastIndexOf("\n", m.index) + 1;
        if (/new Response\s*\(/.test(code.slice(lineStart, m.index))) continue;
        if (m[4] && /Welcome to (?:SvelteKit|Astro|Remix|SolidStart|Solid|Qwik|Analog)$/.test(code.slice(lineStart, m.index + 2))) continue;
        hits.push(m.index);
      }
      // An emoji kept apart from its label, as a features array does (issue #1083):
      // { icon: "🚀", title: "Fast" }. The key says the emoji stands in for an icon.
      // Other keys (emoji: "🚀" in reaction or picker data) stay quiet.
      const one = String.raw`(?:\p{Extended_Pictographic}|\p{Emoji_Presentation})(?:️|\p{Emoji_Modifier})*`;
      const field = new RegExp(
        String.raw`(?<![\w$-])(?:["']?icon["']?\s*:\s*|icon\s*=\s*(?:\{\s*)?)(["'` + "`" + String.raw`])(${one}(?:‍${one})*)\1`,
        "u",
      );
      for (const m of matches(field, code)) {
        if (m[2].replace(/️/g, "") === "✨") continue; // reported by sparkle-icon
        if (insideLogCall(code, m.index, stack)) continue;
        hits.push(m.index);
      }
      hits.sort((a, b) => a - b);
      return hits;
    },
  },
  {
    id: "unvirtualized-list",
    family: "performance",
    severity: "noticeable",
    stacks: ["js", "swift", "kotlin", "dart"],
    message: "A list built by mapping items inside a plain scroll container. Every row renders up front, which matters once the list can grow past a screen or two.",
    fix: "Use the virtualized list: FlatList or FlashList, List or LazyVStack, LazyColumn, ListView.builder. Then profile scrolling on a real device.",
    find({ code, stack }) {
      const hits = [];
      if (stack === "js" && /ScrollView/.test(code)) {
        const budget = { spent: 0 };
        code = blankLiterals(code, stack);
        // KeyboardAwareScrollView from either keyboard package renders every row too (issue #620).
        // BottomSheetScrollView from @gorhom/bottom-sheet does too (issue #1088).
        for (const m of matches(/(?<![\w.])<(?:Animated\.)?(?:KeyboardAware|BottomSheet)?ScrollView\b/, code)) {
          if (budget.spent > SCAN_BUDGET) break;
          const openEnd = budgetedTagEnd(code, m.index + m[0].length, budget);
          if (openEnd === -1) continue;
          if (/\/\s*$/.test(code.slice(m.index + m[0].length, openEnd))) continue;
          // Horizontal scrollers are usually short chip rows and carousels.
          const props = code.slice(m.index, openEnd + 1);
          if (/\bhorizontal\b(?!\s*=\s*\{\s*(?:false|undefined|null)\s*\})/.test(props)) continue;
          if (ownScrollViewMaps(code, openEnd + 1, budget)) hits.push(m.index);
        }
      }
      let spent = 0;
      if (stack === "swift") {
        const swiftCode = blankLiterals(code, stack);
        // A ForEach straight inside ScrollView lays out in an implicit stack (issue #555).
        // A head runs to the first `{` or newline, and every `ScrollView` before that stop gets the same
        // answer, so the search resumes at the stop instead of rereading the line from each one (#611).
        const head = /\bScrollView\b/g;
        const stop = /[{\n]/g;
        // Any first view will do: a title or header before the ForEach leaves it in the same implicit stack (issue #1138).
        const body = /\{\s*(\w+)/y;
        for (let h; (h = head.exec(swiftCode)); ) {
          if (spent > SCAN_BUDGET) break;
          stop.lastIndex = head.lastIndex;
          const s = stop.exec(swiftCode);
          if (!s) break;
          head.lastIndex = s.index;
          if (s[0] !== "{") continue;
          body.lastIndex = s.index;
          const b = body.exec(swiftCode);
          if (!b) continue;
          head.lastIndex = body.lastIndex;
          if (b[1] !== "VStack" && /\.horizontal\b/.test(swiftCode.slice(h.index, body.lastIndex))) continue;
          const open = s.index;
          const close = closeOf(swiftCode, open);
          spent += close - open;
          // A ForEach inside a nested lazy stack or grid is built on demand, so it does not count (issue #844).
          const lazyBudget = { spent: 0 };
          const rows = withoutLazyBodies(swiftCode.slice(open, close), lazyBudget);
          spent += lazyBudget.spent;
          if (spent > SCAN_BUDGET) break;
          if (/\bForEach\b/.test(rows)) hits.push(h.index);
        }
      }
      if (stack === "kotlin") {
        for (const m of matches(/\bColumn\s*\(/, code)) {
          if (spent > SCAN_BUDGET) break;
          const headEnd = closeOf(code, m.index + m[0].length - 1);
          spent += headEnd - m.index;
          const head = code.slice(m.index, headEnd);
          if (!/verticalScroll/.test(head)) continue;
          const bodyOpen = code.indexOf("{", m.index + head.length);
          if (bodyOpen === -1 || bodyOpen - (m.index + head.length) > 5) continue;
          const bodyEnd = closeOf(code, bodyOpen);
          spent += bodyEnd - bodyOpen;
          // a loop in an argument list, like onClick = { ... }, draws no rows (issue #721)
          const rows = topLevelOnly(blankEffectBlocks(blankLiterals(code.slice(bodyOpen, bodyEnd), stack)), "(");
          // forEachIndexed and Compose's fastForEach/fastForEachIndexed are the same loop (issues #469, #1156), and repeat(n) { } builds n rows (issue #748);
          // the (n) is blanked above, so repeat reads as the name followed by its lambda.
          if (/\.(?:forEach|fastForEach)(?:Indexed)?\b|\bfor(?:\s|\()|(?<![.\w])repeat\s*\{/.test(rows)) hits.push(m.index);
        }
      }
      if (stack === "dart") {
        // GridView.count and GridView.extent take a children list too; .builder and .custom are lazy (issue #758).
        const scroller = /\bSingleChildScrollView\s*\(|\bListView\s*\(|\bGridView(?:\.(?:count|extent))?\s*\(/g;
        const dartScrollers = new RegExp(`\\bCustomScrollView\\s*\\(|${scroller.source}`, "g");
        for (const m of matches(dartScrollers, code)) {
          if (spent > SCAN_BUDGET) break;
          const open = m.index + m[0].length - 1;
          const close = closeOf(code, open);
          spent += close - open;
          let body = code.slice(open, close);
          if (hasHorizontalArg(body)) continue;
          for (const inner of [...matches(dartScrollers, body)].reverse()) {
            const innerOpen = inner.index + inner[0].length - 1;
            const innerEnd = closeOf(body, innerOpen);
            spent += innerEnd - inner.index;
            if (spent > SCAN_BUDGET) break;
            if (hasHorizontalArg(body.slice(innerOpen, innerEnd))) {
              body = body.slice(0, inner.index) + body.slice(inner.index, innerEnd).replace(/[^\n]/g, " ") + body.slice(innerEnd);
            }
          }
          // CustomScrollView builds row lists in eager slivers, not in its own children (issue #793).
          if (m[0].startsWith("CustomScrollView")) {
            if (eagerCustomScrollSliver(body)) hits.push(m.index);
            continue;
          }
          if ((/children:/.test(body) && eagerDartChildren(body)) || shrinkWrapDartBuilder(body)) hits.push(m.index);
        }
      }
      return hits;
    },
  },
  {
    id: "fixed-text-size",
    family: "accessibility",
    severity: "noticeable",
    stacks: ["swift", "js", "dart", "xml", "kotlin", "css", "web"],
    message: "Text that ignores the user's text size setting.",
    fix: "Use platform text styles (.body, MaterialTheme.typography, textTheme) or scale custom sizes (relativeTo:, UIFontMetrics, sp). On the web, drop text-size-adjust: none (use 100% to stop landscape inflation). Then check the screen at the largest size.",
    find({ code, stack }) {
      // A stylesheet turns the user's text size off with text-size-adjust: none, which
      // iOS and Android both honour.
      if (stack === "css" || stack === "web") {
        return [...matches(/(?:-webkit-)?text-size-adjust\s*:\s*none\b/gi, code)].map((m) => m.index);
      }
      if (stack === "swift") {
        if (macOnlySwift(code)) return [];
        // The name may be an identifier or a member chain, not only a literal:
        // `.custom(AppFont.semibold, size: 17)` is a fixed size too (issue #719).
        // The size may be a constant too, `size: Theme.titleSize` (issue #1089), unless the
        // property is an @ScaledMetric, which grows with Dynamic Type.
        const scaled = new Set([...matches(/@ScaledMetric(?:\([^)]*\))?\s+(?:(?:private|fileprivate|internal|public)\s+)?(?:var|let)\s+(\w+)/g, code)].map((m) => m[1]));
        const hits = [...matches(/\.system\(\s*size:|\.custom\(\s*(?:"[^"]*"|[\w.]+)\s*,\s*(?:size:\s*(?:\d[\d.]*|[A-Za-z_][\w.]*)\s*\)|fixedSize:)/, code)]
          .filter((m) => {
            const size = /size:\s*([A-Za-z_][\w.]*)\s*\)$/.exec(m[0]);
            return !size || !scaled.has(size[1].split(".").pop());
          })
          .map((m) => m.index);
        // adjustsFontForContentSizeCategory = false turns Dynamic Type off, so the file
        // is not exempt: it is the same fixed size with the opt-out written down.
        const adjustsOff = /adjustsFontForContentSizeCategory\s*=\s*false/.test(code);
        if (!/UIFontMetrics/.test(code) && (adjustsOff || !/adjustsFontForContentSizeCategory/.test(code))) {
          // Issue #459: italic and monospaced system fonts take a fixed size too.
          // Issue #792: `UIFont` may be dropped when the type is known (`.systemFont(ofSize:`), but not after NSFont.
          for (const m of matches(/(?:UIFont|(?<![\w)\]]))\.(?:systemFont|boldSystemFont|italicSystemFont|monospacedSystemFont|monospacedDigitSystemFont)\(\s*ofSize:|UIFont\(\s*name:/, code)) hits.push(m.index);
        }
        // Issue #579: SwiftUI pin/cap of Dynamic Type at the default size or below.
        // `.dynamicTypeSize(.large)` pins; `...DynamicTypeSize.large` caps like maxScaleFactor: 1.0.
        // A cap above `.large` (e.g. accessibility2) still lets text grow and stays quiet.
        const DYN_RANK = {
          xSmall: 0, small: 1, medium: 2, large: 3,
          xLarge: 4, xxLarge: 5, xxxLarge: 6,
          accessibility1: 7, accessibility2: 8, accessibility3: 9,
          accessibility4: 10, accessibility5: 11,
        };
        const dynSize = "(?:DynamicTypeSize\\s*\\.\\s*|\\.)(xSmall|small|medium|large|xLarge|xxLarge|xxxLarge|accessibility[1-5])\\b";
        const previews = [];
        const preview = /#Preview\b[^{\n]{0,200}\{|:\s*PreviewProvider\b[^{\n]{0,200}\{/g;
        for (let p; (p = preview.exec(code)); ) {
          const end = closeOf(code, p.index + p[0].length - 1);
          previews.push([p.index, end]);
          preview.lastIndex = end;
        }
        const inPreview = (i) => previews.some(([a, b]) => i > a && i < b);
        for (const m of matches(/\.dynamicTypeSize\s*\(([^()\n]{0,200})\)/, code)) {
          if (inPreview(m.index)) continue;
          const args = m[1].trim();
          const rangeOp = /\.\.\.|\.\.</.exec(args);
          if (!rangeOp) {
            if (new RegExp(`^${dynSize}$`).test(args)) hits.push(m.index);
            continue;
          }
          const after = args.slice(rangeOp.index + rangeOp[0].length).trim();
          const upper = new RegExp(`^${dynSize}$`).exec(after);
          if (!upper) continue; // `Lower...` with no upper still allows growth.
          const rank = DYN_RANK[upper[1]];
          const effective = rangeOp[0] === "..<" ? rank - 1 : rank;
          if (effective <= DYN_RANK.large) hits.push(m.index);
        }
        // Older spellings of the same pin: `.environment(\.sizeCategory, .large)` and
        // `.environment(\.dynamicTypeSize, .large)`.
        for (const m of matches(
          /\.environment\s*\(\s*\\\.sizeCategory\s*,\s*(?:ContentSizeCategory\s*\.\s*|\.)(?:extraSmall|small|medium|large|extraLarge|extraExtraLarge|extraExtraExtraLarge|accessibilityMedium|accessibilityLarge|accessibilityExtraLarge|accessibilityExtraExtraLarge|accessibilityExtraExtraExtraLarge)\s*\)|\.environment\s*\(\s*\\\.dynamicTypeSize\s*,\s*(?:DynamicTypeSize\s*\.\s*|\.)(?:xSmall|small|medium|large|xLarge|xxLarge|xxxLarge|accessibility[1-5])\s*\)/,
          code,
        )) if (!inPreview(m.index)) hits.push(m.index);
        return hits;
      }
      const re = {
        js: /(?<![\w$-])(["']?)allowFontScaling\1\s*[=:]\s*\{?\s*false|(?<![\w$-])(["']?)maxFontSizeMultiplier\2\s*[=:]\s*\{?\s*1(?:\.0+)?(?![\d.])|(?:-webkit-)?text-size-adjust\s*:\s*none\b|(?<![\w$-])["']?(?:WebkitTextSizeAdjust|textSizeAdjust|-webkit-text-size-adjust|text-size-adjust)["']?\s*:\s*["'`]none["'`]/i,
        dart: /textScaleFactor:\s*1(?:\.0+)?(?![\d.])|MediaQuery\.withNoTextScaling\s*\(|TextScaler\.noScaling|textScaler:\s*(?:const\s+)?TextScaler\.linear\(\s*1(?:\.0)?\s*\)/,
        // Issue #460: styles set the same size through <item name="android:textSize">12dp</item>.
        xml: /android:textSize(?:=["']|["'][^<>]{0,200}>\s*)\d+(?:\.\d+)?(?:dp|px|dip|pt|mm|in)\s*["'<]/,
        // Issue #554: Kotlin pins text size with fontScale = 1f, .dp.toSp(), and
        // setTextSize in DIP, PX, PT, MM or IN (#1643). COMPLEX_UNIT_SP and textSize = 14f (sp by default)
        // still follow the user's setting and stay quiet.
        // CodeRabbit follow-up on PR #701: setTextSize also runs with an implicit
        // receiver (inside apply) and with imported, unqualified COMPLEX_UNIT_*
        // constants; .dp.toSp() also runs on variables and expressions, not only
        // on literals, so the conversion suffix is matched on its own.
        kotlin: /\bfontScale(?<!@\w*Preview\s*\([^()]{0,300}fontScale)\s*=\s*1(?:\.0+)?[fF]\b|(?:\.|(?<![\w.]))dp\s*\.\s*toSp\s*\(|(?:\.|(?<![\w.]))setTextSize\s*\(\s*(?:TypedValue\s*\.\s*)?COMPLEX_UNIT_(?:DIP|PX|PT|MM|IN)\b/,
      }[stack];
      // CodeRabbit follow-up on PR #701: blankComments keeps strings, so the
      // Kotlin patterns must not read string contents ("fontScale = 1f" inside
      // a literal is not an assignment). blankLiterals keeps offsets, so hit
      // lines are unchanged.
      const source = stack === "kotlin" ? blankLiterals(code, stack) : code;
      const hits = [...matches(re, source)].map((m) => m.index);
      if (stack === "js") {
        // Issue #1154: dividing a fontSize by the font scale cancels the
        // scaling React Native applies, so the text never grows — the same
        // result as allowFontScaling={false}. That covers PixelRatio
        // .getFontScale() and the fontScale from useWindowDimensions().
        // A bare read of the scale (a comparison, say) has no fontSize
        // division and stays quiet. The key may be quoted, and the scan is
        // literal- and comment-aware, so the same text inside a string or a
        // comment stays quiet.
        for (const i of fontSizeDividedByScale(code, stack)) hits.push(i);
      }
      if (stack === "kotlin") {
        // Issue #1139: "non-scaled sp" divides a size by the font scale, so the system's own
        // multiplication cancels out: (14 / LocalDensity.current.fontScale).sp, or
        // 14f / resources.configuration.fontScale. Only a division counts; reading the
        // scale to compare it stays quiet. Comments and strings are blanked first.
        const scaleDivision = /\/(?![\/*=])\s*\(*\s*(?:[\w$]+(?:\(\))?\s*\??\.\s*)*fontScale(?![\w$])/;
        for (const m of matches(scaleDivision, blankLiterals(blankComments(code, stack), stack))) hits.push(m.index);
        // Issue #750: Density(density, fontScale) takes the font scale by
        // position too, so Density(anything, 1f) pins it like fontScale = 1f.
        // Only a whole second argument of 1f/1.0f counts: the one-argument
        // overload, 1.3f and a bare variable stay quiet, and so does a
        // @Preview annotation, as the named form does there.
        const previews = [...matches(/@\w*Preview\s*\(/, source)].map((m) => [m.index, closeOf(source, m.index + m[0].length - 1)]);
        let spent = 0;
        for (const m of matches(/\bDensity\s*\(/, source)) {
          const open = m.index + m[0].length - 1;
          const close = closeOf(source, open);
          spent += close - open;
          if (spent > SCAN_BUDGET || previews.some(([a, b]) => m.index > a && m.index < b)) continue;
          const args = [...expressionItems(source, open + 1, close - 1)];
          // Kotlin's float suffix is case-insensitive: 1F is the same literal as 1f (issue #980).
          if (args.length === 2 && /^\s*1(?:\.0+)?[fF]\s*$/.test(args[1])) hits.push(m.index);
        }
      }
      if (stack === "dart") {
        // Issue #516: withClampedTextScaling only turns scaling off when maxScaleFactor is 1.
        // Issue #749: TextScaler.clamp(maxScaleFactor: 1.0) caps scaling the same way.
        const dartSource = blankLiterals(code, stack);
        let spent = 0;
        for (const m of matches(/(?:MediaQuery\.withClampedTextScaling|\.clamp)\s*\(/, dartSource)) {
          if (spent > SCAN_BUDGET) break;
          const open = m.index + m[0].length - 1;
          const close = closeOf(dartSource, open);
          spent += close - open;
          const args = dartSource.slice(open + 1, close);
          if (/\bmaxScaleFactor\s*:\s*1(?:\.0+)?(?![\d.])/.test(args)) hits.push(m.index);
        }
      }
      return hits;
    },
  },
  {
    id: "back-gesture",
    family: "native-fit",
    severity: "noticeable",
    stacks: ["swift", "js", "kotlin", "dart", "xml", "web"],
    message: "System back gesture disabled, hidden, or handled the deprecated way.",
    fix: "Keep edge-swipe back on iOS and predictive back on Android. Guard only real data loss (PopScope, OnBackPressedCallback, usePreventRemove) and say why.",
    find({ code, stack }) {
      const re = {
        // Issue #461: the receiver can be force-unwrapped (!.) as well as optional-chained (?.).
        // Issue #517: UIKit also hides the Back button through navigationItem.
        // Issue #569: fullScreenGestureEnabled defaults to false; only gestureEnabled: false turns swipe back off.
        swift: /interactivePopGestureRecognizer[?!]?\.isEnabled\s*=\s*false\b|\.navigationBarBackButtonHidden\(\s*(?:true)?\s*\)|(?:\bnavigationItem\s*\.\s*|(?<![\w.]))(?:hidesBackButton\s*=\s*true\b|setHidesBackButton\(\s*true\s*,)/,
        // Issue #639: Ionic turns iOS swipe back off app-wide with swipeBackEnabled.
        // Issue #743: a React Native BackHandler listener that always returns true swallows Back.
        // Issue #839: headerLeft: () => null removes the header's left slot, Back button included.
        js: /(?:(["'])gestureEnabled\1|\bgestureEnabled)\s*[:=]\s*\{?\s*false\b|(?:(["'])(?:swipeBackEnabled|headerBackVisible)\2|\b(?:swipeBackEnabled|headerBackVisible))\s*:\s*false\b|\bBackHandler\s*\.\s*addEventListener\s*\(\s*(["'])hardwareBackPress\3\s*,\s*(?:\(\s*\)\s*=>\s*(?:true|\{\s*return[ \t]+true\s*;?\s*\})|function(?:\s+[A-Za-z_$][\w$]*)?\s*\(\s*\)\s*\{\s*return[ \t]+true\s*;?\s*\})\s*,?\s*\)|(?:(["'])headerLeft\4|\bheaderLeft)\s*:\s*\(\s*\)\s*=>\s*null\b(?!\s*(?:\|\||\?\?))/,
        kotlin: /override\s+fun\s+onBackPressed\s*\(/,
        dart: /\bWillPopScope\s*\(/,
        xml: /android:enableOnBackInvokedCallback="false"/,
        web: /(?:(["'])swipeBackEnabled\1|\bswipeBackEnabled)\s*:\s*false\b/,
      }[stack];
      const hits = [...matches(re, code)].map((m) => m.index);
      // Issue #720: catching KEYCODE_BACK in onKeyDown/onKeyUp is the same deprecated Back takeover.
      if (stack === "kotlin") {
        const keyHandler = /\boverride\s+fun\s+onKey(?:Down|Up)\s*\([^(){}]*\)\s*:\s*Boolean\s*(?:=[^{}=;\n]*)?\{/g;
        let m;
        while ((m = keyHandler.exec(code))) {
          const end = closeOf(code, m.index + m[0].length - 1);
          if (/\bKEYCODE_BACK\b/.test(code.slice(m.index, end))) hits.push(m.index);
          keyHandler.lastIndex = Math.max(keyHandler.lastIndex, end);
        }
        // Issue #791: an empty Compose BackHandler or OnBackPressedCallback body also blocks Back (comments are already blanked).
        const empty = /\bBackHandler\s*(\([^(){}]*\))?\s*\{|\bfun\s+handleOnBackPressed\s*\(\s*\)\s*(?::\s*Unit\s*)?\{|\baddCallback\s*\([^(){}]*\)\s*\{|\baddCallback\s*\{/g;
        while ((m = empty.exec(code))) {
          const open = m.index + m[0].length - 1;
          if (/^\s*$/.test(code.slice(open + 1, closeOf(code, open) - 1)) && !/\benabled\s*=\s*false\b/.test(m[1] ?? "")) hits.push(m.index);
        }
        hits.sort((a, b) => a - b);
      }
      // Issue #1092: Capacitor turns off the default Back behavior once something listens for
      // backButton, so an empty handler leaves Back doing nothing (comments are already blanked).
      if (stack === "js") {
        const capBack = /\b(?:App|CapacitorApp)\s*\.\s*addListener\s*\(\s*(["'])backButton\1\s*,\s*(?:async\s*)?(?:function\s*\w*\s*\([^()]*\)|\([^()]*\)\s*=>|\w+\s*=>)\s*\{/g;
        let m;
        while ((m = capBack.exec(code))) {
          const open = m.index + m[0].length - 1;
          if (/^\s*$/.test(code.slice(open + 1, closeOf(code, open) - 1))) hits.push(m.index);
        }
        hits.sort((a, b) => a - b);
      }
      // Issue #838: PopScope(canPop: false) with no pop callback blocks Back just like WillPopScope.
      if (stack === "dart") {
        const dartCode = maskStrings(code, "dart");
        const popScope = /\bPopScope\b/g;
        const skipTypeSpace = (index) => {
          while (/\s/.test(dartCode[index] ?? "")) index++;
          return index;
        };
        let m;
        while ((m = popScope.exec(dartCode))) {
          let open = skipTypeSpace(popScope.lastIndex);
          if (dartCode[open] === "<") {
            let depth = 1;
            for (open++; open < dartCode.length; open++) {
              if (dartCode[open] === "<") depth++;
              else if (dartCode[open] === ">" && --depth === 0) { open++; break; }
            }
            if (depth !== 0) continue;
            open = skipTypeSpace(open);
          }
          if (dartCode[open] !== "(") continue;
          popScope.lastIndex = open + 1;
          const args = [...expressionItems(dartCode, open + 1, closeOf(dartCode, open) - 1)].map((a) => a.trim());
          const canPopFalse = args.some((a) => /^canPop\s*:\s*false$/.test(a));
          // An empty callback body (issue #1040) does nothing on Back, exactly like the call
          // without one. Kotlin's BackHandler {} is read the same way (#791).
          const hasCallback = args.some((a) => {
            const m = /^onPopInvoked(?:WithResult)?\s*:\s*([\s\S]*)$/.exec(a);
            if (!m) return false;
            const body = m[1].trim();
            const block = /^(?:\([^)]*\)|\w+)?\s*(?:=>\s*)?\{([\s\S]*)\}$/.exec(body);
            return !block || !/^\s*$/.test(block[1]);
          });
          if (canPopFalse && !hasCallback) hits.push(m.index);
        }
        hits.sort((a, b) => a - b);
      }
      // Issue #639: per outlet, swipeGesture false in JSX, Angular (also inline templates in .ts)
      // and Vue/HTML. Only on Ionic's router outlet and nav; other components may share the name.
      if (stack === "js" || stack === "web") {
        const attribute = /(?<![\w-])(?:swipeGesture\s*=\s*\{\s*false\s*\}|\[swipeGesture\]\s*=\s*["']\s*false\s*["']|(?::|v-bind:)?swipe-gesture\s*=\s*["']\s*false\s*["'])/;
        for (const m of matches(attribute, code)) {
          if (/^(?:ion-router-outlet|ion-nav|IonRouterOutlet|IonNav)$/.test(ownerTagName(code, m.index) ?? "")) hits.push(m.index);
        }
        // Ionic Angular turns it off in code on the injected outlet or nav:
        // this.routerOutlet.swipeGesture = false (issue #1140). Only on a name bound to
        // IonRouterOutlet or IonNav (a typed property or parameter, or inject(...)), only when
        // the whole value is false, and not inside a string.
        const ionic = [...matches(/(?<![\w$])([A-Za-z_$][\w$]*)\s*[!?]?\s*(?::\s*|=\s*inject\s*\(\s*)(?:IonRouterOutlet|IonNav)\b/, code)].map((m) => m[1]);
        if (ionic.length) {
          const executable = blankLiterals(code, "js");
          const names = [...new Set(ionic)].map((n) => n.replace(/\$/g, "\\$")).join("|");
          const assign = new RegExp(`(?<![\\w$.])(?:this\\s*\\.\\s*)?(?:${names})\\s*\\??\\.\\s*(swipeGesture\\s*=(?!=)\\s*false)\\s*(?=[;,})\\n]|$)`);
          for (const m of matches(assign, executable)) hits.push(m.index + m[0].indexOf(m[1]));
        }
        hits.sort((a, b) => a - b);
      }
      return hits;
    },
  },
  {
    id: "drawer-nav",
    family: "native-fit",
    severity: "noticeable",
    stacks: null,
    platforms: ["mobile", "universal"],
    message: "Hamburger menu or navigation drawer. It hides the top destinations behind a tap.",
    fix: "Ask first. Use tabs for three to five peer destinations; keep a drawer only for many destinations or a large-screen rail.",
    find({ code }) {
      // Font Awesome's hamburger is also the faBars object and the fa-bars class (#557).
      // Issue #463: match JSX <DrawerLayoutAndroid tags while skipping TypeScript generics like useRef<DrawerLayoutAndroid>(null).
      // Issue #745: react-native-drawer-layout's Drawer, only from its import, since Vaul, MUI and shadcn/ui have a Drawer too.
      // Issue #841: Compose's MenuOpen (also AutoMirrored) and the TwoTone style.
      // MUI's AppBar hamburger is MenuIcon, from @mui/icons-material/Menu, and Heroicons v1
      // exported the same name; both are icons, so the tag itself is unambiguous.
      const re = /["']line\.(?:3\.horizontal|horizontal\.3)["']|\bIcons\.(?:(?:AutoMirrored\.)?(?:Default\.|Filled\.|Outlined\.|Rounded\.|Sharp\.|TwoTone\.))?(?:Menu|MenuOpen)\b|\b(?:Icons|Symbols)\.menu(?:_open)?(?:_rounded|_outlined|_sharp)?\b|\bCupertinoIcons\.(?:bars|line_horizontal_3)\b|\b(?:name|icon)=["'](?:menu(?:-outline|-sharp)?|bars)["']|\bfaBars\b|(?<![\w-])fa-bars(?![\w-])|\bcreateDrawerNavigator\b|from\s+["'](?:expo-router\/drawer|react-native-drawer-layout)["']|\b(?:(?:Modal|Dismissible)NavigationDrawer|ModalDrawer)\s*\(|\b(?:drawer|endDrawer):\s*(?:const\s+)?\w*Drawer\b|<ion-menu\b|<IonMenu(?:Button|Toggle)?\b|<(?:q-drawer|QDrawer)(?![\w-])|<(?:mat-sidenav|mat-drawer)(?![\w-])|<(?:v-navigation-drawer|VNavigationDrawer)(?![\w-])|\bBars3(?:BottomLeft|BottomRight|CenterLeft)?Icon\b|\bIconMenu2\b|\bMenu(?:Alt[1-3])?Icon\b|\bHamburgerIcon\b|<(?:androidx\.drawerlayout\.widget|android\.support\.v4\.widget)\.DrawerLayout\b|<DrawerLayoutAndroid(?=\s+[A-Za-z_{]|\s*\/|\s*>(?!\s*[(\[,;|&=?)>]))/;
      const formField = /^(?:input|select|textarea|option|form|button|fieldset|output|meta|iframe|object|param|map|slot|details)$/i;
      for (const m of matches(re, code)) {
        if (/^(?:name|icon)=/.test(m[0]) && formField.test(ownerTagName(code, m.index) ?? "")) continue;
        return [m.index];
      }
      // #1422: react-icons names the hamburger per set, read only from a react-icons import
      const hamburger = /(?<![\w$])(?:(?:Gi|Rx)HamburgerMenu|Hi(?:Outline)?Menu(?:Alt[1-4])?|FiMenu|Md(?:Outline)?Menu|IoMenu(?:Outline|Sharp)?|FaBars|RiMenu(?:Line|Fill)|AiOutlineMenu|BiMenu|CgMenu|TbMenu2?|LuMenu)(?![\w$])/;
      for (const m of matches(/\bimport\s*\{([^{}]*)\}\s*from\s*["']react-icons\/[\w-]+["']/, code)) {
        const icon = hamburger.exec(m[1]);
        if(icon) {
          return [m.index + m[0].indexOf(m[1]) + icon.index];
        }
      }

      // A View-based toolbar takes Material's menu icon as a drawable: ic_menu_24,
      // baseline_menu_24, ic_baseline_menu_24 (#724), as sparkle-icon reads them (#572).
      const drawable = /(?<=@drawable\/|\bR\.drawable\.)(?:ic_)?(?:(?:baseline|outline|round|sharp|twotone)_)?menu(?:_\d+)?\b/.exec(code);
      if (drawable) return [drawable.index];
      // Compose Material 2 passes the drawer as a Scaffold argument (issue #462).
      let spent = 0;
      for (const m of matches(/\bScaffold\s*\(/g, code)) {
        if (spent > SCAN_BUDGET) break;
        const open = m.index + m[0].length - 1;
        const close = closeOf(code, open);
        spent += close - open;
        const args = code.slice(open, close);
        const arg = /\bdrawerContent\s*=/.exec(args);
        if (arg) return [open + arg.index];
        // Issue #1204: a Flutter Scaffold shows whatever its drawer: or endDrawer: holds as a
        // navigation drawer, whatever the widget is called. Only its own arguments count,
        // not a drawer: of a call nested inside them, and drawer: null is no drawer.
        for (const d of matches(/(?<![\w$])(?:drawer|endDrawer)\s*:\s*(?!null\b)(?=\S)/g, args)) {
          let depth = 0;
          for (let i = 1; i < d.index; i++) {
            if ("([{".includes(args[i])) depth++;
            else if (")]}".includes(args[i])) depth--;
          }
          if (depth === 0) return [open + d.index];
        }
      }
      // Lucide calls the hamburger Menu (#518). "Menu" is also a plain word and a dropdown
      // component (MUI, React Native Paper), so it only counts in a Lucide import, aliased or
      // not, as sparkle-icon does for Lucide's Stars.
      const lucideImport = /\bimport\s*\{([^}]*)\}\s*from\s*["'](?:lucide-react|lucide-react-native|lucide-vue-next|lucide-svelte|@lucide\/[\w-]+)["']/;
      // Ionic React imports the Ionicons hamburger as a value, `icon={menuOutline}`, rather
      // than naming it in a string (#1086), as sparkle-icon reads the sparkles.
      const ioniconsImport = /\bimport\s*\{([^}]*)\}\s*from\s*["']ionicons\/icons["']/;
      for (const [source, name] of [[lucideImport, /^\s*(?:Menu|MenuIcon|LucideMenu)(?:\s+as\s+[\w$]+)?\s*$/], [ioniconsImport, /^\s*menu(?:Outline|Sharp)?(?:\s+as\s+[\w$]+)?\s*$/]]) {
        for (const m of matches(source, code)) {
          let offset = m[0].indexOf("{") + 1;
          for (const specifier of m[1].split(",")) {
            if (name.test(specifier)) return [m.index + offset + specifier.search(/\S/)];
            offset += specifier.length + 1;
          }
        }
      }
      return [];
    },
  },
  {
    // A breadcrumb trail is a website pattern: a phone screen shows the page title and a
    // back button, not the path to it (tells.md, "Website in a phone"). Reported once per
    // file: the trail is the screen's idea, not each crumb.
    id: "breadcrumbs-in-app",
    family: "native-fit",
    severity: "minor",
    stacks: ["js", "web", "kotlin", "swift", "dart"],
    platforms: ["mobile"],
    message: "Breadcrumbs in a phone app.",
    fix: "Show the page title and a plain back button. A trail of links belongs to a website.",
    find({ code }) {
      // A component usage only: a JSX tag or a Compose/Flutter call, never a declaration
      // like `interface Breadcrumb {`, `function Breadcrumbs(` or `data class Breadcrumb(`.
      const decl = /\b(?:interface|class|struct|type|enum|function|fun|data\s+class|const|let|var|val|object|protocol)\s+$/;
      // Sentry's Android, Cocoa and Flutter SDKs build a crash-report log entry with
      // `Breadcrumb(...)`, so in a file that imports Sentry that call shows nothing on screen (#1085).
      const sentry = /\bimport\s+io\.sentry\.|(?:^|\n)[ \t]*(?:@\w+[ \t]+)*import[ \t]+Sentry\b|\bimport\s+["']package:sentry(?:_flutter)?\//.test(code);
      // Ionic's own crumbs (issue #1193): <IonBreadcrumbs> in React, <ion-breadcrumbs> in
      // Angular and Vue templates, which is why the rule also reads the web stack. The Vue
      // kits a Capacitor app ships (issue #1362): Quasar's <q-breadcrumbs>, Vuetify's
      // <v-breadcrumbs> and Element Plus's <el-breadcrumb>, and their PascalCase forms.
      // Naive UI, Ant Design Vue, Nuxt UI, BootstrapVue, TDesign, PrimeNG, NG-ZORRO and Shoelace
      // use the same prefixed breadcrumb tags.
      for (const m of matches(/<(?:Ion|Q|V|El|N|A|U|B|T|P|Nz|Sl)?Breadcrumbs?\b|<Breadcrumb(?:Item|Link|Separator)\b|<(?:ion|q|v|el|n|a|u|b|t|p|nz|sl)-breadcrumbs?(?![\w-])|\bBreadcrumbs?\s*[({]/, code)) {
        const before = code.slice(Math.max(0, m.index - 80), m.index);
        if (decl.test(before)) continue;
        if (sentry && /^Breadcrumb\s*\($/.test(m[0])) continue;
        // One finding per file: the first crumb component is the screen's trail.
        return [m.index];
      }
      return [];
    },
  },
  {
    id: "hover-only",
    family: "native-fit",
    severity: "minor",
    stacks: ["js", "web", "css"],
    platforms: ["mobile"],
    message: "Hover behavior in a touch app. Nobody hovers on a phone.",
    fix: "Make the information or control visible without hover, or guard it with @media (hover: hover) for pointer devices only.",
    find({ code }) {
      if (/hover:\s*hover/.test(code)) return [];
      // Issue #515: also Vue @mouseenter, Svelte on:mouseenter / onmouseenter, Angular (mouseenter).
      // Issue #562: and their Pointer Events twins, onPointerEnter, @pointerenter, (pointerover) and so on.
      // Issue #1090: and the event name as a string, in Angular's @HostListener("mouseenter") and in
      // element.addEventListener("pointerover", ...).
      const found = [...matches(/\bonHoverIn\b|\bon(?:[Mm]ouse|[Pp]ointer)(?:[Ee]nter|[Oo]ver)\b|[@:](?:mouse|pointer)(?:enter|over)\b|\((?:mouse|pointer)(?:enter|over)\)|:hover\b|@HostListener\(\s*(["'])(?:mouse|pointer)(?:enter|over)\1|\baddEventListener\(\s*(["'`])(?:mouse|pointer)(?:enter|over)\2/, code)].map((m) => m.index);
      // The hidden half is as often a transform as an opacity: the card sits low (translate-y-2),
      // small (scale-95) or tilted (rotate-6) until hover (#499).
      const hidden = /(?:^|\s)(?:opacity-0|hidden|invisible|translate-[xy]-(?!0(?:\.0+)?(?=\s|$))\S+|scale-(?!100\b)\S+|rotate-(?!0\b)\S+)(?=\s|$)/;
      // A hover reveal is as often a transform as an opacity: the card lifts (translate-y-0),
      // grows (scale-100) or straightens (rotate-0) back into place (#499).
      const revealed = /(?:^|\s)(?:[\w./-]+:)*(?:(?:group|peer)-)?hover(?:\/[\w-]+)?(?::[\w./-]+)*?:(?:opacity-100|block|inline-block|flex|inline-flex|grid|inline-grid|visible|translate-[xy]-(?:0(?:\.0+)?|\[0(?:px|rem|em|%)?\])|scale-100|rotate-0)(?=\s|$)/;
      // A class expression is read as one scope: the strings of a quoted attribute, or the whole
      // `{...}` expression, so `className={cn("opacity-0", "group-hover:opacity-100")}` and a template
      // literal `className={`opacity-0 group-hover:opacity-100`}` report too (#1423). Quotes are
      // dropped so `hidden` and `revealed` see plain classes, and a class split across two strings
      // of one call still pairs up. The two sides of a ternary are mutually exclusive, though:
      // `isOpen ? "opacity-0" : "group-hover:opacity-100"` never carries both, so each branch is
      // read on its own (with whatever surrounds the ternary, like the other cn() arguments,
      // kept in both readings) and only a branch that pairs up reports.
      const reveals = (scope) => {
        const classes = scope.replace(/["'`]/g, " ");
        if (!hidden.test(classes) || !revealed.test(classes)) return false;
        // A translate on one axis is not reset by the other: translate-y-2 with
        // group-hover:translate-x-0 still sits low (#499 review).
        const hiddenAxes = [...classes.matchAll(/(?:^|\s)translate-([xy])-(?!0(?:\.0+)?(?:\s|$))/g)].map((a) => a[1]);
        const shownAxes = [...classes.matchAll(/(?:^|\s)(?:(?:group|peer)-)?hover(?:\/[\w-]+)?(?::[\w./-]+)*?:translate-([xy])-(?:0(?:\.0+)?|\[0(?:px|rem|em|%)?\]|full)/g)].map((a) => a[1]);
        return !hiddenAxes.length || hiddenAxes.every((axis) => shownAxes.includes(axis));
      };
      // The `[? index, : index, else end]` of the first ternary in `text`, skipping strings,
      // template raw text, comments and regexes and staying at the `?` bracket depth for its
      // `:` and for the end of the else branch (a comma or the enclosing closer). null if none.
      const ternarySpan = (text) => {
        const isTernary = (at) => text[at] === "?" && text[at + 1] !== "?" && !(text[at + 1] === "." && !/\d/.test(text[at + 2] ?? ""));
        const stack = [];
        let q = -1;
        let qDepth = 0;
        let colon = -1;
        let nested = 0;
        for (let i = 0; i < text.length; ) {
          if (stack[stack.length - 1] === "`") {
            if (text[i] === "\\") i += 2;
            else if (text[i] === "`") { stack.pop(); i++; }
            else if (text[i] === "$" && text[i + 1] === "{") { stack.push("${"); i += 2; }
            else i++;
            continue;
          }
          const c = text[i];
          if ((c === '"' || c === "'") && !proseApostrophe(text, i)) { i = skipExpressionLiteral(text, i, text.length); continue; }
          if (c === "`") { stack.push("`"); i++; continue; }
          if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) { i = skipExpressionLiteral(text, i, text.length); continue; }
          if (c === "/" && regexInExpression(text, i)) { i = skipRegex(text, i); continue; }
          if (c === "(" || c === "[" || c === "{") { stack.push(c); i++; continue; }
          if (c === ")" || c === "]" || c === "}") {
            if (q !== -1 && stack.length === qDepth) return colon === -1 ? null : [q, colon, i];
            stack.pop();
            i++;
            continue;
          }
          if (c === "?" && !isTernary(i)) { i += text[i + 1] === "?" || text[i + 1] === "." ? 2 : 1; continue; }
          if (q === -1) {
            if (c === "?") { q = i; qDepth = stack.length; nested = 1; }
          } else if (colon === -1 && stack.length === qDepth) {
            if (c === "?") nested++;
            else if (c === ":" && --nested === 0) colon = i;
          } else if (stack.length === qDepth && (c === "," || c === ";")) return [q, colon, i];
          i++;
        }
        return q === -1 || colon === -1 ? null : [q, colon, text.length];
      };
      // Every reading of `scope` with one side of each ternary kept beside the text around it,
      // so cn()/clsx() arguments still combine while the two branches never do.
      const branchScopes = (scope) => {
        let scopes = [scope];
        for (let round = 0; round < 12 && scopes.length < 16; round++) {
          const next = [];
          let changed = false;
          for (const text of scopes) {
            const span = ternarySpan(text);
            if (!span) { next.push(text); continue; }
            changed = true;
            const [q, colon, elseEnd] = span;
            next.push(text.slice(0, q) + " " + text.slice(q + 1, colon) + " " + text.slice(elseEnd));
            next.push(text.slice(0, q) + " " + text.slice(colon + 1, elseEnd) + " " + text.slice(elseEnd));
          }
          scopes = next.slice(0, 16);
          if (!changed) break;
        }
        return scopes;
      };
      let exprEnd = -1;
      for (const m of matches(/(?:\b(?:className|class)|\[ngClass\])\s*=\s*(?:"([^"]*)"|'([^']*)'|\{)/, code)) {
        if (m.index < exprEnd) continue;
        if (m[1] !== undefined || m[2] !== undefined) {
          if (branchScopes(m[1] ?? m[2]).some(reveals)) found.push(m.index);
          continue;
        }
        const open = m.index + m[0].length - 1;
        const end = closeIndex(code, open, true);
        exprEnd = end === -1 ? code.length : end;
        if (end !== -1 && branchScopes(code.slice(open, end)).some(reveals)) found.push(m.index);
      }
      // A Tailwind sheet writes the same reveal through @apply, in a :hover rule or a
      // group-hover class, and it is the same thing nobody can reach on a phone (issue #1663).
      for (const m of matches(/(?<![\w-])@apply\b[^;{}]*/g, code)) {
        if (reveals(m[0].replace(/@apply/i, " "))) found.push(m.index);
      }
      return found;
    },
  },
  {
    id: "keyboard-cover",
    family: "interaction",
    severity: "minor",
    stacks: ["js", "dart", "xml"],
    platforms: ["mobile", "universal"],
    message: "Screen with a text input and no keyboard handling. The keyboard may cover the field.",
    fix: "Use KeyboardAvoidingView, automaticallyAdjustKeyboardInsets, or the project's keyboard library, and set keyboardShouldPersistTaps on the scroll view. In Flutter, leave Scaffold's resizeToAvoidBottomInset on, or pad the body by MediaQuery.viewInsetsOf(context).bottom. Check it on a small phone.",
    find({ code, stack, file }) {
      // Flutter (#566): Scaffold moves its body above the keyboard unless a screen sets
      // resizeToAvoidBottomInset: false. Report the flag when the file has a text field and
      // does not pad by the keyboard inset itself (viewInsets.bottom or viewInsetsOf).
      if (stack === "dart") {
        if (!/\b(?:Cupertino)?TextField\s*\(|\bTextFormField\s*\(/.test(code)) return [];
        // The whole insets object as a padding pads by the keyboard too (issue #1141).
        // It may sit on either side of a `+`, but not before a member like .copyWith(bottom: 0).
        if (/\bviewInsets\s*\.\s*bottom\b|\bviewInsetsOf\s*\(/.test(code) || paddedByWholeViewInsets(maskStrings(code, "dart"))) return [];
        return [...matches(/\bresizeToAvoidBottomInset\s*:\s*false\b/, code)].map((m) => m.index);
      }
      // Android decides this in the manifest: adjustNothing lets the keyboard draw over the
      // field, and adjustPan scrolls the whole window instead of resizing. adjustResize is
      // the default the rule wants, and adjustNothing is the one that hides the field.
      if (stack === "xml") {
        return [...matches(/android:windowSoftInputMode\s*=\s*["'][^"']*\badjustNothing\b/, code)].map((m) => m.index);
      }
      // NativeBase, React Native Elements, UI Kitten, Tamagui and Gluestack UI (#1087) call
      // the same platform text input Input. It counts only where one of those kits is imported,
      // because <Input> is also a web input in shadcn/ui and Ant Design, and those never sit
      // under a keyboard.
      const kitInput = /from\s+["'](?:native-base|react-native-elements|@rneui\/[\w.-]+|@ui-kitten\/components|tamagui|@tamagui\/input|@gluestack-ui\/themed)["']/.test(code);
      const input = /<TextInput\b/.exec(code) ?? (kitInput ? /<Input\b/.exec(code) : null);
      if (!input) return [];
      const where = projectRelative(file).replace(/\\/g, "/");
      const name = path.basename(where).replace(/\.[^.]+$/, "");
      const screenPath = /(?:^|\/)screens\//.test(where) || /Screen$/.test(name) || (/(?:^|\/)app\//.test(where) && !name.startsWith("_"));
      if (!screenPath && !/<(?:ScrollView|FlatList|FlashList|SafeAreaView|KeyboardAwareScrollView)\b/.test(code)) return [];
      if (/KeyboardAvoidingView|KeyboardAware|KeyboardProvider|KeyboardStickyView|KeyboardController|automaticallyAdjustKeyboardInsets|keyboardShouldPersistTaps/.test(code)) return [];
      // A screen can also move itself with the keyboard through a hook: Reanimated's
      // useAnimatedKeyboard, or useKeyboardHandler / useReanimatedKeyboardAnimation from
      // react-native-keyboard-controller (#286). The hook has to be called, not just imported.
      if (/\b(?:useAnimatedKeyboard|useKeyboardHandler|useReanimatedKeyboardAnimation)\s*\(/.test(code)) return [];
      // react-native-avoid-softinput (#306): an opening <AvoidSoftInputView> tag or an app-wide
      // AvoidSoftInput.setEnabled(true) call handles the keyboard. A bare import does not count.
      if (/<AvoidSoftInputView\b/.test(code) || /\bAvoidSoftInput\.setEnabled\s*\(\s*true\s*,?\s*\)/.test(code)) return [];
      return [input.index];
    },
  },
  {
    id: "safe-area-off",
    family: "native-fit",
    severity: "minor",
    stacks: ["swift"],
    message: "Safe area ignored. Content may sit under the notch or home indicator.",
    fix: "Ignore the safe area for backgrounds only, e.g. .background(Color.surface.ignoresSafeArea()).",
    find({ code }) {
      const hits = [];
      const fullEdges = "(?:\\.(?:all|vertical)\\b|\\[(?:[^\\]]{0,200}\\.(?:all|vertical)\\b|[^\\]]{0,200}\\.top\\b[^\\]]{0,200}\\.bottom\\b|[^\\]]{0,200}\\.bottom\\b[^\\]]{0,200}\\.top\\b)[^\\]]{0,200}\\])";
      const safeAreaRe = new RegExp(`\\.ignoresSafeArea\\(\\s*(?:\\.(?:all|container)\\s*)?(?:,?\\s*edges:\\s*${fullEdges}\\s*)?\\)|\\.edgesIgnoringSafeArea\\(\\s*${fullEdges}\\s*\\)`);
      for (const m of matches(safeAreaRe, code)) {
        if (isBackgroundSafeArea(code, m.index)) continue;
        hits.push(m.index);
      }
      // UIKit's twin: a scroll view that drops automatic content insets starts its content
      // under the status and navigation bars and under the home indicator, as .ignoresSafeArea() does.
      if (!/\bsafeAreaLayoutGuide\b|\bsafeAreaInsets\b/.test(code)) {
        for (const m of matches(/\.contentInsetAdjustmentBehavior\s*=\s*(?:UIScrollView\.ContentInsetAdjustmentBehavior)?\.\s*never\b/, blankLiterals(code, "swift"))) hits.push(m.index);
      }
      hits.sort((a, b) => a - b);
      return hits;
    },
  },
  {
    id: "tracked-caps-label",
    family: "looks-generated",
    severity: "minor",
    stacks: ["js", "web", "css", "swift", "kotlin", "xml", "dart"],
    message: "Small label in tracked capitals, the eyebrow above every section.",
    fix: "Use sentence case in the body face, one step smaller, without letter spacing. Or delete the label and let the heading carry the section.",
    find({ code, stack }) {
      const hits = [];
      const insideTableHeader = tableHeaderLookup(code);
      let insideMuiTableHead = null;
      // `uppercase` and the tracking can sit in two strings of one cn() / clsx() call; the call
      // reports once, at its first uppercase string (issue #1143).
      const trackingClass = /\btracking-(?:wide|wider|widest|\[(?:\d|\.\d))|(?<![\w-])\[letter-spacing:\s*(?:\d|\.\d)/;
      const callScopes = tailwindCallScopes(code);
      const upperState = { next: 0 };
      const splitCalls = new Set();
      // Whether a call holds a tracking class, read once per call, also when it does not.
      const callTracking = new Map();
      for (const m of matches(/["'`][^"'`\n]*\buppercase\b[^"'`\n]*["'`]/, code)) {
        let tracked = trackingClass.test(m[0]);
        const call = callHolding(callScopes, m.index, upperState);
        if (call) {
          if (splitCalls.has(call[0])) continue;
          if (!tracked) {
            if (!callTracking.has(call[0])) callTracking.set(call[0], trackingClass.test(code.slice(call[0], call[1])));
            tracked = callTracking.get(call[0]);
          }
          if (tracked) splitCalls.add(call[0]);
        }
        if (tracked) {
          // Small tracked capitals are the standard style for table column
          // headers, not a section eyebrow (#500). The opening tag that owns
          // the class string: ownerTag reads the tag with walkTag, so a
          // comparison inside a className expression (n < 1 ? ...) is not
          // mistaken for the tag start, while a paragraph class and a string
          // after </th> still report.
          const owner = ownerTag(code, m.index);
          const name = owner ? /^<([A-Za-z][\w:.-]*)/.exec(owner)?.[1] : null;
          if (name && /^(?:th|TableHead)$/.test(name)) continue;
          // A TableCell is a column header only inside a header context
          // (<thead> or <TableHeader>); anywhere else it stays reportable.
          if (name === "TableCell" && insideTableHeader(m.index)) continue;
          hits.push(m.index);
        }
      }
      if (stack === "js" || stack === "web") {
        const trackState = { next: 0 };
        for (const m of matches(/["'`][^"'`\n]*\btracking-(?:wide|wider|widest|\[(?:0?\.(?:0[5-9]|[1-9])|[1-9])[^\]]*\])[^"'`\n]*["'`]/, code)) {
          if (/\buppercase\b/.test(m[0]) || /\btext-(?:xl|[2-9]xl)\b/.test(m[0])) continue;
          // The call was reported above with its uppercase string.
          const call = callHolding(callScopes, m.index, trackState);
          if (call && splitCalls.has(call[0])) continue;
          const px = /\btext-\[(\d+(?:\.\d+)?)px\]/.exec(m[0]);
          if (px && +px[1] > 16) continue;
          const owner = ownerTag(code, m.index);
          const name = owner ? /^<([A-Za-z][\w:.-]*)/.exec(owner)?.[1] : null;
          if (!name || /^(?:th|TableHead)$/.test(name) || /\/>$/.test(owner)) continue;
          if (name === "TableCell" && insideTableHeader(m.index)) continue;
          const open = code.lastIndexOf(`<${name}`, m.index);
          if (open === -1 || code[open + owner.length - 1] !== ">") continue;
          const text = /^[^<{}]*/.exec(code.slice(open + owner.length))[0].trim();
          if (text.length > 60 || /\p{Ll}/u.test(text) || (text.match(/\p{Lu}/gu) || []).length < 3) continue;
          hits.push(m.index);
        }
      }
      // A letter-spacing longhand above the CSS threshold: 0.05em, or 1px.
      const trackedSpacing = /letter-spacing:\s*(?:(?:0?\.(?:0[5-9]|[1-9])\d*|[1-9][\d.]*)r?em|[1-9][\d.]*px|var\(\s*--tracking-(?:wide|wider|widest)\s*\)|theme\(\s*(?:"letterSpacing\.(?:wide|wider|widest)"|'letterSpacing\.(?:wide|wider|widest)'|letterSpacing\.(?:wide|wider|widest))\s*\))/;
      // The CSS declaration block that holds a property: from the nearest "{"
      // or template backtick to the nearest "}" or backtick. A styled-components
      // or Emotion tagged template carries plain kebab-case CSS inside a .tsx
      // file, and the same eyebrow in a .css rule is already reported below.
      const declBlock = (index) => {
        const from = Math.max(0, code.lastIndexOf("{", index), code.lastIndexOf("`", index));
        const stops = [code.indexOf("}", index), code.indexOf("`", index)].filter((i) => i !== -1);
        return code.slice(from, stops.length ? Math.min(...stops) : undefined);
      };
      if (stack === "js" || stack === "web") {
        for (const m of matches(/(?<![\w$-])(["']?)textTransform\1\s*:\s*["'`]uppercase["'`]/, code)) {
          const around = code.slice(Math.max(0, m.index - 160), m.index + 160);
          // React Native uses a bare number with its own threshold, while web
          // style objects quote CSS lengths and use the CSS threshold (#711).
          const ls = /(?<![\w$-])(["']?)letterSpacing\1\s*:\s*(?:(["'`])(?:(-?\d*\.?\d+)(em|rem|px)|(wide|wider|widest))\2|(\d+(?:\.\d+)?))/.exec(around);
          if (!ls) continue;
          if (ls[5] !== undefined || (ls[6] !== undefined ? +ls[6] >= 0.8 : ls[4] === "px" ? +ls[3] >= 1 : +ls[3] >= 0.05)) {
            hits.push(m.index);
          }
        }
        // Chakra and Theme UI take the same style as props:
        // <Text textTransform="uppercase" letterSpacing="0.1em">.
        // Issue #1205: the brace form {"uppercase"} too, and Chakra's named
        // spacing steps wide, wider and widest, as Tailwind's tracking-wide* count.
        for (const m of matches(/textTransform\s*=\s*(?:["']uppercase["']|\{\s*(["'`])uppercase\1\s*\})/g, code)) {
          const around = code.slice(Math.max(0, m.index - 200), m.index + 200);
          if (/letterSpacing\s*=\s*(?:(["'])(?:(?:0?\.(?:0[5-9]|[1-9])\d*|[1-9][\d.]*)r?em|[1-9][\d.]*px|wide|wider|widest)\1|\{\s*(["'`])(?:(?:0?\.(?:0[5-9]|[1-9])\d*|[1-9][\d.]*)r?em|[1-9][\d.]*px|wide|wider|widest)\2\s*\})/.test(around)) hits.push(m.index);
        }
        // Mantine's style props abbreviate the same pair: tt="uppercase" lts="0.1em".
        for (const m of matches(/(?<![\w-])tt\s*=\s*(?:["']uppercase["']|\{\s*(["'`])uppercase\1\s*\})/g, code)) {
          const around = code.slice(Math.max(0, m.index - 200), m.index + 200);
          if (/(?<![\w-])lts\s*=\s*(?:(["'])(?:(?:0?\.(?:0[5-9]|[1-9])\d*|[1-9][\d.]*)r?em|[1-9][\d.]*px)\1|\{\s*(["'`])(?:(?:0?\.(?:0[5-9]|[1-9])\d*|[1-9][\d.]*)r?em|[1-9][\d.]*px)\2\s*\})/.test(around)) hits.push(m.index);
        }
        // The kebab-case spelling of the same two properties in a CSS-in-JS
        // template. Reading only the one declaration block keeps the spacing of
        // a following template from lending its value to this one.
        for (const m of matches(/text-transform:\s*uppercase/, code)) {
          const sel = code.slice(Math.max(code.lastIndexOf("}", m.index), code.lastIndexOf("`", m.index)) + 1, code.lastIndexOf("{", m.index));
          if (/(?:^|[\s>+~,(])th(?:ead)?(?![\w-])|styled\.th(?:ead)?\b/.test(sel + code.slice(Math.max(0, code.lastIndexOf("`", m.index) - 20), code.lastIndexOf("`", m.index)))) continue;
          if (trackedSpacing.test(declBlock(m.index))) hits.push(m.index);
        }
        // MUI's Typography variant="overline" is the built-in tracked-caps eyebrow (#789). The
        // same tag may turn the style off with sx textTransform none or letterSpacing 0.
        const budget = { spent: 0 };
        for (const m of matches(/<Typography(?![\w.:-])/, code)) {
          if (budget.spent > SCAN_BUDGET) break;
          const end = budgetedTagEnd(code, m.index + 1, budget);
          const tag = code.slice(m.index, end === -1 ? undefined : end + 1);
          const variant = /(?<![\w-])variant\s*=\s*(?:"overline"|'overline'|\{\s*(["'])overline\1\s*\})/.exec(tag);
          if (!variant) continue;
          if (/\btextTransform:\s*["']none["']|\bletterSpacing:\s*0(?![\d.])/.test(tag)) continue;
          insideMuiTableHead ??= tableHeaderLookup(code, "TableHead(?:er)?");
          if (insideMuiTableHead(m.index)) continue;
          hits.push(m.index + variant.index);
        }
      }
      if (stack === "css" || stack === "web") {
        for (const m of matches(/text-transform:\s*uppercase/, code)) {
          const open = code.lastIndexOf("{", m.index);
          const close = code.indexOf("}", m.index);
          const block = code.slice(open, close === -1 ? undefined : close);
          // A rule targeting a table header cell is not a section eyebrow (#500).
          // The selector is only the current rule's prelude: in a web file the
          // first rule of a <style> block would otherwise inherit the preceding
          // HTML (a <thead> table above the style block) as its selector.
          const prevClose = code.lastIndexOf("}", open - 1);
          let selStart = prevClose + 1;
          const lastStyle = [...code.slice(selStart, open).matchAll(/<style\b[^>]*>/gi)].pop();
          if (lastStyle) selStart += lastStyle.index + lastStyle[0].length;
          const selector = code.slice(selStart, open);
          // A selector-list member targets a table header only when it has a
          // th or thead *type* selector: a bare identifier at a compound
          // selector start, not a fragment of a class (.thead-label), an id
          // (#thead) or an attribute value. The rule is skipped only when
          // every member qualifies, so a mixed list such as ".eyebrow, th"
          // keeps its eyebrow finding whatever the member order.
          // A negated thead is not a header restriction: :not(thead) matches
          // elements outside a thead, so it must not suppress findings. Only a
          // positive thead restriction (bare thead, thead th, :is(thead)) excludes.
          // A relational :has(thead) is not a restriction either: it describes
          // a descendant of the selected element, not the element or an ancestor.
          const stripNotArgs = (s) => {
            let out = "";
            let i = 0;
            const lower = s.toLowerCase();
            while (i < s.length) {
              const notAt = lower.indexOf(":not(", i);
              const hasAt = lower.indexOf(":has(", i);
              const at = notAt === -1 ? hasAt : hasAt === -1 ? notAt : Math.min(notAt, hasAt);
              if (at === -1) {
                out += s.slice(i);
                break;
              }
              out += s.slice(i, at) + (lower.startsWith(":not(", at) ? ":not()" : ":has()");
              let depth = 1;
              let quote = "";
              let j = at + 5;
              while (j < s.length && depth > 0) {
                const c = s[j];
                if (quote) {
                  if (c === quote) quote = "";
                } else if (c === '"' || c === "'") quote = c;
                else if (c === "(") depth++;
                else if (c === ")") depth--;
                j++;
              }
              i = j;
            }
            return out;
          };
          const hasTheadType = (s) => /(?:^|[\s>+~,(])thead(?![\w-])/.test(stripNotArgs(s));
          const lastSegmentIsTh = (s) => {
            // Split on combinators only at the top level: inside :nth-child(2n + 1)
            // the "+" is arithmetic, not a combinator, so th:nth-child(2n + 1) stays
            // a single compound selector while th .eyebrow still resolves to .eyebrow.
            let depth = 0;
            let quote = "";
            let start = 0;
            let last = "";
            for (let i = 0; i <= s.length; i++) {
              const c = s[i] ?? "";
              if (i === s.length || (depth === 0 && !quote && /[\s>+~]/.test(c))) {
                const seg = s.slice(start, i).trim();
                if (seg) last = seg;
                start = i + 1;
              } else if (quote) {
                if (c === quote) quote = "";
              } else if (c === '"' || c === "'") quote = c;
              else if (c === "(" || c === "[") depth++;
              else if ((c === ")" || c === "]") && depth > 0) depth--;
            }
            return /^th(?![\w-])/.test(last);
          };
          const isHeaderMember = (member) => hasTheadType(member) || lastSegmentIsTh(member);
          const members = splitCssValue(selector, ",").filter(Boolean);
          if (members.length > 0 && members.every(isHeaderMember)) continue;
          if (trackedSpacing.test(block)) hits.push(m.index);
        }
      }
      if (stack === "swift") {
        for (const m of matches(/\.textCase\(\s*\.uppercase\s*\)/, code)) {
          const around = code.slice(Math.max(0, m.index - 160), m.index + 160);
          if (/\.(?:tracking|kerning)\(\s*[1-9]/.test(around)) hits.push(m.index);
        }
        // A literal already in capitals, or .uppercased(), with .tracking or
        // .kerning in the modifier chain (#551). SwiftUI puts the spacing in
        // modifiers after the Text call, so capsText cannot be reused here:
        // it expects the spacing inside the Text(...) call and reads
        // .toUpperCase( / .uppercase(, not Swift's .uppercased(). The bar
        // stays the same: three or more capitals, no lower-case letters.
        // A sibling view on the same line ends this Text's chain at the
        // statement separator (#702): `Text("OVERVIEW"); Text("x")
        // .tracking(2)` must stay quiet. A `;` inside a string, a call,
        // or a closure body is not a separator.
        const cutAtSibling = (line) => {
          let depth = 0;
          let quote = "";
          for (let i = 0; i < line.length; i++) {
            const c = line[i];
            if (quote) {
              if (c === "\\") i++;
              else if (c === quote) quote = "";
              continue;
            }
            if (c === '"' || c === "'") quote = c;
            else if (c === "(" || c === "[" || c === "{") depth++;
            else if ((c === ")" || c === "]" || c === "}") && depth > 0) depth--;
            else if (c === ";" && depth === 0) return line.slice(0, i);
          }
          return line;
        };
        // Parenthesis depth outside string literals, so a modifier argument
        // spanning lines is consumed through its closing delimiter (#702).
        const parenDepth = (s) => {
          let depth = 0;
          let quote = "";
          for (let i = 0; i < s.length; i++) {
            const c = s[i];
            if (quote) {
              if (c === "\\") i++;
              else if (c === quote) quote = "";
              continue;
            }
            if (c === '"' || c === "'") quote = c;
            else if (c === "(") depth++;
            else if (c === ")" && depth > 0) depth--;
          }
          return depth;
        };
        // #1633: Text(verbatim: "FEATURES") draws the same string without a localization lookup
        for (const m of matches(/Text\(\s*(?:verbatim\s*:\s*)?"([^"\n]*)"(\.uppercased\(\s*\))?\s*\)/, code)) {
          const text = m[2] ? m[1].toUpperCase() : m[1];
          if (/[a-z]/.test(text) || (text.match(/[A-Z]/g) || []).length < 3) continue;
          // The modifier chain is the rest of the Text line plus the lines
          // that follow it starting with a dot; it stops at the first line
          // that is not a modifier, so a later view cannot lend its spacing.
          const rest = code.slice(m.index + m[0].length, m.index + m[0].length + 600);
          const lines = rest.split("\n");
          let chain = cutAtSibling(lines[0]);
          let depth = parenDepth(chain);
          for (let i = 1; i < lines.length; i++) {
            // A modifier argument can span lines: while its parentheses are
            // open, keep consuming lines through the closing delimiter
            // before asking whether the next line starts a modifier, so
            // `.tracking(\n 2\n)` still counts.
            if (depth > 0 || /^\s*\./.test(lines[i])) {
              chain += `\n${lines[i]}`;
              depth = parenDepth(chain);
            } else break;
          }
          // A chain that also has .textCase(.uppercase) is already reported
          // once by the loop above; reporting here too would double-count.
          if (/\.textCase\(\s*\.uppercase\s*\)/.test(chain)) continue;
          // Every spacing call in the chain counts, not just the first, and
          // only a complete numeric argument counts: `tracking(0.5)
          // .kerning(2)` flags, while `tracking(2 * 0)` is an expression,
          // not a value of 2 (#702).
          const spacings = [...chain.matchAll(/\.(?:tracking|kerning)\(\s*(\d+(?:\.\d+)?)\s*\)/g)];
          if (spacings.some((s) => +s[1] >= 1)) hits.push(m.index);
        }
      }
      const capsText = (m) => {
        const open = code.lastIndexOf("Text(", m.index);
        if (open === -1 || m.index - open > 300) return false;
        const window = code.slice(open, m.index + 400);
        const close = closeIndex(window, 4);
        if (close !== -1 && close < m.index - open) return false;
        const body = window.slice(0, close === -1 ? undefined : close);
        const lit = /^Text\(\s*(?:text\s*=\s*)?(["'])([^"'\n]*)\1\s*(\.(?:toUpperCase|uppercase)\s*\()?/.exec(body);
        if (lit && (!!lit[3] || (!/[a-z]/.test(lit[2]) && (lit[2].match(/[A-Z]/g) || []).length >= 3))) return true;
        // The text can also be any expression, as long as the call uppercases the
        // result: text = stringResource(R.string.eyebrow).uppercase() in Compose,
        // l10n.eyebrow.toUpperCase() in Flutter (#722).
        const argsTo = body.endsWith(")") ? body.length - 1 : body.length;
        const textArg = (namedCallArgument(body, 5, argsTo, /\s*text\s*=\s*/y) || namedCallArgument(body, 5, argsTo, null)).trim();
        return /\.(?:toUpperCase|uppercase)\s*\(\s*(?:Locale\.[A-Za-z_.]+)?\s*\)$/.test(textArg);
      };
      if (stack === "dart") {
        for (const m of matches(/\bletterSpacing:\s*(\d+(?:\.\d+)?)/, code)) {
          if (+m[1] >= 1 && capsText(m)) hits.push(m.index);
        }
      }
      if (stack === "kotlin") {
        // Compose tracking is written in sp or em, and em is relative to the font
        // size, so it needs its own threshold, the 0.05 the CSS and Android XML
        // branches use (#552). sp keeps its threshold of 1. A Float literal
        // puts an f or F before the unit, as in 2f.sp (#1631).
        for (const m of matches(/letterSpacing\s*=\s*(\d+(?:\.\d+)?)[fF]?\.(sp|em)\b/, code)) {
          if ((m[2] === "em" ? +m[1] >= 0.05 : +m[1] >= 1) && capsText(m)) hits.push(m.index);
        }
      }
      if (stack === "xml") {
        // AppCompat and Material widgets write app:textAllCaps (#1635).
        for (const m of matches(/(?:android|app):textAllCaps\s*=\s*["']true["']/, code)) {
          const open = code.lastIndexOf("<", m.index);
          const close = code.indexOf(">", m.index);
          const block = code.slice(open === -1 ? Math.max(0, m.index - 200) : open, close === -1 ? m.index + 200 : close);
          const ls = /android:letterSpacing\s*=\s*["'](\d+(?:\.\d+)?)["']/.exec(block);
          if (ls && +ls[1] >= 0.05) hits.push(m.index);
        }
        // Android text appearances can set both properties as <item>s in values styles.
        // Pair only within one <style>, and report the textAllCaps item itself.
        const styleOpen = /<style\b[^<>]*>/gi;
        const styleEnd = /<\/style\s*>/gi;
        for (let style; (style = styleOpen.exec(code)); ) {
          const bodyOffset = style.index + style[0].length;
          styleEnd.lastIndex = bodyOffset;
          const end = styleEnd.exec(code);
          if (!end) break;
          styleOpen.lastIndex = styleEnd.lastIndex;
          const capsItems = [];
          let hasLetterSpacing = false;
          for (const item of matches(/<item\b([^<>]*)>([^<]*)<\/item\s*>/i, code.slice(bodyOffset, end.index))) {
            const name = /\bname\s*=\s*["']([^"']+)["']/.exec(item[1])?.[1];
            const value = item[2].trim();
            if ((name === "android:textAllCaps" || name === "textAllCaps") && value === "true") {
              capsItems.push(item.index);
            }
            if (name === "android:letterSpacing" && Number(value) >= 0.05) hasLetterSpacing = true;
          }
          if (hasLetterSpacing) for (const index of capsItems) hits.push(bodyOffset + index);
        }
      }
      // A Tailwind v3 sheet applies the same eyebrow from a class:
      // @apply text-xs uppercase tracking-widest. Reading it like a class string
      // keeps the table-header carve-outs out of scope, since the at-rule has
      // no owner tag.
      // Match each @apply span once and test the classes inside it, as status-dot
      // does: a lookahead per @apply rereads to the end of the line every time,
      // which is quadratic on a long line of repeated @apply (issue #1563).
      for (const m of applyDirectives(code, stack)) {
        if (!/\buppercase\b/.test(m[0]) || !/\btracking-(?:wide|wider|widest|\[(?:\d|\.\d))/.test(m[0])) continue;
        const sel = code.slice(code.lastIndexOf("}", m.index) + 1, code.lastIndexOf("{", m.index));
        if (/(?:^|[\s>+~,(])th(?:ead)?(?![\w-])/.test(sel)) continue;
        hits.push(m.index);
      }
      return hits;
    },
  },
  {
    id: "icon-tile",
    family: "looks-generated",
    severity: "minor",
    stacks: ["js", "web", "css", "swift", "kotlin", "dart"],
    message: "Icon in a tinted rounded square, the generated default for every row and feature card.",
    fix: "Put the icon inline in the text color, or drop it. Keep a tile only where the shape carries meaning, like an app icon.",
    find({ code, stack }) {
      const hits = [];
      if (stack === "dart") {
        const flat = (s) => {
          let depth = 0;
          let out = "";
          for (const ch of s) {
            if ("([{".includes(ch)) depth++;
            out += depth > 1 ? " " : ch;
            if (")]}".includes(ch)) depth--;
          }
          return out;
        };
        const inRange = (n, lo, hi) => n >= lo && n <= hi;
        for (const m of matches(/\bContainer\s*\(/, code)) {
          const open = m.index + m[0].length - 1;
          const window = code.slice(open, open + 1500);
          const close = closeIndex(window, 0);
          if (close === -1) continue;
          const args = window.slice(0, close);
          const top = flat(args);
          const width = /(?<![\w.])width:\s*(\d+(?:\.\d+)?)/.exec(top);
          const height = /(?<![\w.])height:\s*(\d+(?:\.\d+)?)/.exec(top);
          if (!width || !height || !inRange(+width[1], 28, 56) || !inRange(+height[1], 28, 56)) continue;
          const child = /(?<![\w.])child:/.exec(top);
          if (!child || !/^child:\s*(?:const\s+)?(?:Center\s*\(\s*child:\s*(?:const\s+)?)?Icon\s*\(/.test(args.slice(child.index))) continue;
          const deco = /(?<![\w.])decoration:\s*(?:const\s+)?BoxDecoration\b/.exec(top);
          const dOpen = deco ? args.indexOf("(", deco.index) : -1;
          if (dOpen === -1) continue;
          const d = args.slice(dOpen, closeIndex(args, dOpen));
          const dTop = flat(d);
          if (/\bshape:\s*BoxShape\.circle/.test(dTop) || !/(?<![\w.])borderRadius:/.test(dTop)) continue;
          const color = /(?<![\w.])color:/.exec(dTop);
          if (!color) continue;
          const comma = dTop.indexOf(",", color.index);
          const c = d.slice(color.index, comma === -1 ? undefined : comma);
          const opacity = /\.withOpacity\(\s*(\d*\.?\d+)\s*\)/.exec(c);
          const values = /\.withValues\([^)]*?\balpha:\s*(\d*\.?\d+)/.exec(c);
          const alpha = /\.withAlpha\(\s*(\d+)\s*\)/.exec(c);
          // Pale swatches (shade50/100 or [50]/[100]) and Material 3 container roles are the same tint without alpha (issue #847).
          const paleSwatch = (value) => /\bColors\.(?!grey\b|blueGrey\b)\w+\s*(?:\.shade(?:50|100)\b|\[\s*(?:50|100)\s*\])/.test(value);
          let swatch = paleSwatch(c);
          const container = /(?:\bcolorScheme\s*\.\s*|\bColorScheme\s*\.\s*of\s*\([^)]*\)\s*\.\s*)(?:primary|secondary|tertiary)Container\b/.test(c);
          const opacityOverride = opacity || values || alpha;
          const tinted = opacityOverride
            ? (opacity && inRange(+opacity[1], 0.05, 0.2)) || (values && inRange(+values[1], 0.05, 0.2)) || (alpha && inRange(+alpha[1], 13, 51))
            : swatch || container;
          if (tinted) hits.push(m.index);
        }
        return hits;
      }
      if (stack === "kotlin") {
        for (const m of matches(/\b(?:Box|Surface)\s*\(/, code)) {
          const window = code.slice(m.index + m[0].length - 1, m.index + 800);
          const close = closeIndex(window, 0);
          if (close === -1 || !/^\s*\{\s*Icon\s*\(/.test(window.slice(close))) continue;
          const around = window.slice(0, close);
          if (!/\.size\s*\(\s*(?:2[89]|[34]\d|5[0-6])(?:\.\d+)?\.dp\s*\)/.test(around)) continue;
          if (!/(?:\.copy\s*\(\s*(?:alpha\s*=\s*)?0?\.(?:0[5-9]|1\d?|20?)f?\s*\)|\b(?:primary|secondary|tertiary)Container\b)/.test(around)) continue;
          // Material 3 theme shapes are rounded corners too: 4, 8, 12 and 16dp (issue #1084).
          // extraLarge is 28dp, a circle at this size, and stays quiet like CircleShape.
          if (!/\bRoundedCornerShape\s*\(|\bMaterialTheme\s*\.\s*shapes\s*\.\s*(?:extraSmall|small|medium|large)\b/.test(around)) continue;
          hits.push(m.index);
        }
        return hits;
      }
      if (stack === "swift") {
        const isFaintAlpha = (raw) => { const v = Number(raw); return v >= 0.05 && v <= 0.2; };
        const isFaint = (s) => /\.(?:tertiary|quaternary)\b/.test(s) || [...matches(/\.opacity\s*\(\s*(\d*\.?\d+)\s*\)/, s)].some((x) => isFaintAlpha(x[1]));
        const hasTileFrame = (arg) => {
          const fm = /^\s*\(\s*width:\s*(\d+(?:\.\d+)?)\s*,\s*height:\s*(\d+(?:\.\d+)?)\s*\)/.exec(arg);
          if (!fm) return false;
          const w = Number(fm[1]), h = Number(fm[2]);
          return w >= 28 && w <= 56 && h >= 28 && h <= 56;
        };
        let spent = 0;
        // Walk balanced modifiers so multi-line and trailing-closure .background(...) stay in scope (issue #659).
        for (const m of matches(/\bImage\s*\(\s*systemName:/, code)) {
          if (spent > SCAN_BUDGET) break;
          const window = code.slice(m.index, m.index + 1500);
          let pos = closeIndex(window, window.indexOf("("));
          spent += pos < 0 ? window.length : pos;
          if (pos === -1) continue;
          let hasFrame = false, hasShape = false;
          const bgs = [];
          const chain = swiftModifierChain(window, pos);
          spent += chain.end - pos;
          for (const { name, arg } of chain.mods) {
            if (name === "frame" && hasTileFrame(arg)) hasFrame = true;
            else if (name === "cornerRadius" && /^\s*\(/.test(arg)) hasShape = true;
            else if (name === "clipShape" && /^\s*\(\s*(?:RoundedRectangle\s*\(|\.rect\s*\(\s*cornerRadius:)/.test(arg)) hasShape = true;
            else if (name === "background" && arg) bgs.push(arg);
          }
          if (!hasFrame || !bgs.length) continue;
          const isTileBg = (bg) => {
            for (const rr of matches(/\bRoundedRectangle\s*\(/, bg)) {
              const rrEnd = closeIndex(bg, rr.index + rr[0].length - 1);
              const fill = rrEnd !== -1 && /^\s*\.fill\s*\(/.exec(bg.slice(rrEnd));
              const fillEnd = fill ? closeIndex(bg, rrEnd + fill[0].length - 1) : -1;
              const postOp = fillEnd !== -1 ? /^\s*\.opacity\s*\(\s*(\d*\.?\d+)\s*\)/.exec(bg.slice(fillEnd)) : null;
              if (fillEnd !== -1 && (isFaint(bg.slice(rrEnd + fill[0].length - 1, fillEnd)) || (postOp && isFaintAlpha(postOp[1])))) return true;
            }
            return isFaint(bg) && (hasShape || /\bin:\s*(?:RoundedRectangle\s*\(|\.rect\s*\(\s*cornerRadius:)/.test(bg));
          };
          if (bgs.some(isTileBg)) hits.push(m.index);
        }

        // The tinted square drawn as a sibling of the icon in a ZStack. Only the stack's own
        // children count, and the fill and the frame must sit on the RoundedRectangle itself,
        // so a full-size background or a frame on the whole stack is not a tile.
        for(const z of matches(/\bZStack\b[^{}\n]*\{/, code)) {
          if(spent > SCAN_BUDGET) {
            break;
          }

          const close = closeIndex(code, z.index + z[0].length - 1);
          spent += (close === -1 ? code.length : close) - z.index;
          if(close === -1) {
            continue;
          }

          const body = code.slice(z.index + z[0].length, close - 1);
          const flat = flattenNested(body);
          const icon = /\bImage\s*\(\s*systemName:/.exec(body);
          if(!icon || !flat.startsWith("Image", icon.index)) {
            continue;
          }

          const tile = [...matches(/\bRoundedRectangle\s*\(/, flat)].some((r) => {
            const mods = swiftModifierChain(body, closeIndex(body, r.index + r[0].length - 1)).mods;
            const filled = mods.some((x) => /^(?:fill|foregroundStyle|foregroundColor)$/.test(x.name) && isFaint(x.arg))
              || mods.some((x) => x.name === "opacity" && isFaintAlpha(x.arg.replace(/[()\s]/g, "")));

            return filled && mods.some((x) => x.name === "frame" && hasTileFrame(x.arg));
          });
          if(tile && !hits.includes(z.index + z[0].length + icon.index)) {
            hits.push(z.index + z[0].length + icon.index);
          }
        }

        return hits;
      }
      const isTileClasses = (c) => {
        if (!/\brounded-(?:md|lg|xl|2xl|3xl|full)\b/.test(c)) return false;
        // The scale names the tint and the size, so the same square written with
        // arbitrary values is the same tile: size-[40px] is what size-10 draws,
        // and bg-[#6366f1]/10 is the faint wash the /5../20 stops describe.
        const tinted =
          /\bbg-(?:[a-z]+-(?:50|100)|[a-z]+(?:-\d{3})?\/(?:5|10|15|20)|primary\/\d+|accent)\b/.test(c) ||
          /(?<![\w-])bg-\[[^\]\s"'`]+\]\/(?:5|10|15|20)(?![\w-])/.test(c);
        if (!tinted) return false;
        // 32-56px is the size-8..size-14 band, as the native branches read 28-56.
        const sized =
          /\b(?:size|h|w)-(?:8|9|10|11|12|14)\b/.test(c) ||
          /(?<![\w-])(?:size|h|w)-\[(?:3[2-9]|4\d|5[0-6])px\](?![\w-])/.test(c);
        if (!sized) return false;
        return /\b(?:items-center|place-items-center|justify-center)\b/.test(c);
      };
      // The layout and the shape and tint can sit in two strings of one cn() / clsx() call; the
      // call is read whole and reports once, at its first string (issue #1571).
      const callScopes = tailwindCallScopes(code);
      const callState = { next: 0 };
      const readCalls = new Set();
      // A Vue :class or Angular [ngClass] value in double quotes is read whole, so the
      // single-quoted strings inside it stay in it (issue #1645). Other quotes read as before.
      for (const m of matches(/(?<=\s(?::[\w-]+|\[[\w.-]+\])=)"[^"\n]{0,300}"|["'`][^"'`\n]{0,300}["'`]/, code)) {
        const call = callHolding(callScopes, m.index, callState);
        if (call) {
          if (readCalls.has(call[0])) continue;
          readCalls.add(call[0]);
        }
        if (isTileClasses(call ? code.slice(call[0], call[1]) : m[0])) hits.push(m.index);
      }
      const tileSheets = [];
      if (stack === "js") {
        for (const m of matches(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, code)) {
          const template = /^\s*\{\s*`([\s\S]*)`\s*\}\s*$/.exec(m[1]);
          if (template) {
            const bodyStart = m.index + m[0].indexOf(">") + 1 + m[1].indexOf("`") + 1;
            const parsed = readCssTemplate(code, bodyStart, bodyStart + template[1].length + 1);
            tileSheets.push({ text: parsed ? parsed.text : template[1], offset: bodyStart });
          } else {
            tileSheets.push({ text: m[1], offset: m.index + m[0].indexOf(">") + 1 });
          }
        }
        const templateTag = /(?<![\w$.])(?:css|styled(?:\.[\w$]+|\s*\([^()\n]*\)))(?=[\s.<]|$)/;
        const isStyledSuffix = (suffix) => {
          let pos = 0;
          const attrs = /^\s*\.attrs\s*\(/.exec(suffix);
          if (attrs) {
            const close = closeIndex(suffix, attrs[0].length - 1);
            if (close === -1) return false;
            pos = close;
            while (pos < suffix.length && /\s/.test(suffix[pos])) pos++;
          }
          if (pos >= suffix.length) return true;
          const rest = suffix.slice(pos);
          return rest.startsWith("<") && !topLevelOnly(rest).includes(";") &&
            skipTypeArguments(rest, 0) === rest.length;
        };
        const collectTagged = (from, to, depth) => {
          const delimiters = /["'`/]/g;
          delimiters.lastIndex = from;
          for (let token; (token = delimiters.exec(code)) !== null && token.index < to; ) {
            const start = token.index;
            if (token[0] !== "`") {
              const lineEnd = code.indexOf("\n", start);
              const stop = token[0] === "/" || lineEnd === -1 || lineEnd > to ? to : lineEnd;
              const end = token[0] === "/" && regexInExpression(code, start)
                ? skipRegex(code, start)
                : skipExpressionLiteral(code, start, stop);
              if (end > start) delimiters.lastIndex = end;
              continue;
            }
            const template = readCssTemplate(code, start + 1, to);
            if (!template) break;
            delimiters.lastIndex = template.end;
            const prefix = code.slice(Math.max(from, start - 256), start);
            const tagged = [...matches(templateTag, prefix)].some((m) =>
              isStyledSuffix(prefix.slice(m.index + m[0].length).trimEnd()));
            if (tagged) {
              tileSheets.push({ text: template.text, offset: start + 1 });
            }
            if (depth < 8) {
              for (const [open, close] of template.interpolations) collectTagged(open, close, depth + 1);
            }
          }
        };
        collectTagged(0, code.length, 0);
      } else {
        tileSheets.push(...stylesheets(code, stack));
      }
      for (const sheet of tileSheets) sheet.text = blankComments(sheet.text, "css");
      // A Tailwind sheet applies the tile from a class: .feature-icon { @apply flex
      // h-12 w-12 items-center justify-center rounded-lg bg-indigo-100; }. That is
      // the same tile as the class string in JSX (issue #1569). Only CSS is read (a
      // stylesheet, or a <style> block in a web file), so "@apply ..." text in a
      // script string is not a declaration, and one declaration is read whole: it
      // may wrap across lines and ends at its ; or the rule's }.
      for (const sheet of tileSheets) {
        for (const m of matches(/(?<![\w-])@apply\b[^;{}]*/g, sheet.text)) {
          if (isTileClasses(m[0])) hits.push(sheet.offset + m.index);
        }
      }

      // Mantine's <ThemeIcon> draws the same tile; its default size md is 28px
      let readTo = -1;
      for (const m of matches(/<ThemeIcon(?=[\s/>])/, code)) {
        if (m.index < readTo) continue;
        const end = tagEnd(code, m.index + m[0].length);
        readTo = end === -1 ? code.length : end;
        const tag = code.slice(m.index, readTo);
        if(themeIconTile(tag)) {
          hits.push(m.index);
        }
      }

      // Plain CSS: the same tile as one rule, named as an icon (.feature-icon, .card .ic) or holding an svg, img or i.
      for (const sheet of tileSheets) {
        const props = cssCustomProperties(sheet.text);
        const sheetRules = styleRules(sheet.text);
        const holders = new Set();
        for (const rule of sheetRules) {
          for (const selector of splitCssValue(nestedSelector(rule), ",")) {
            const child = /[\s>](?:svg|img|i)$/.exec(selector);
            if (child) holders.add(selector.slice(0, child.index).replace(/[\s>]+$/, "").replace(/\s+/g, " "));
          }
        }
        for (const rule of sheetRules) {
          if (rule.prelude.startsWith("@")) continue;
          const selectors = splitCssValue(nestedSelector(rule), ",").map((s) => s.replace(/\s+/g, " "));
          const compound = (s) => s.slice(Math.max(s.lastIndexOf(" "), s.lastIndexOf(">"), s.lastIndexOf("+"), s.lastIndexOf("~")) + 1);
          const iconLike = selectors.some((s) => holders.has(s) || /(?:^|[.#_-])(?:ic|icon|ico|glyph|symbol)(?:$|[-_:[])/i.test(compound(s)));
          if (iconLike && cssIconTile(cssDeclarations(sheet.text.slice(rule.start, rule.end)), props)) hits.push(sheet.offset + rule.at);
        }
      }

      return hits;
    },
  },
  {
    // Blurred colored blob behind a hero (#393). A Tailwind class string with
    // an absolute or fixed, fully rounded, heavily blurred, colored element.
    // backdrop-blur-* is glass-everywhere, and gray-family blobs are neutral.
    // Plain CSS (#574): the same four parts in one stylesheet rule, or in rules that name the same selector.
    id: "decorative-blob",
    family: "looks-generated",
    severity: "minor",
    stacks: ["js", "web", "css", "swift", "kotlin", "dart"],
    message: "Blurred colored blob behind a hero, the old default decoration.",
    fix: "Remove the blob. If the page needs depth, use a real image or a plain gradient that says something about the product.",
    find({ code, stack }) {
      const hits = [];
      // The same decoration on a native screen: a colored circle behind content, blurred hard.
      if (stack === "swift") {
        // Circle().fill(.indigo.opacity(0.4)).blur(radius: 60) (#982).
        for (const m of matches(/\b(?:Circle|Ellipse)\s*\(\s*\)/g, code)) {
          const around = code.slice(m.index, m.index + 300);
          const styleMatch = /\.(?:fill|foregroundStyle|foregroundColor)\s*\(/.exec(around);
          if (!styleMatch) continue;
          const fill = around.slice(styleMatch.index, styleMatch.index + 120);
          const tinted = hexColors(fill, "swift").some(isSaturated) || /\.(?:indigo|purple|violet|pink|blue|teal|cyan|fuchsia|mint|orange|red|green|yellow)\b/.test(fill) || /Color\(red:\s*[\d.]+\s*,\s*green:\s*[\d.]+\s*,\s*blue:/.test(fill);
          if (!tinted) continue;
          const blur = /\.blur\s*\(\s*radius:\s*(\d+(?:\.\d+)?)/.exec(around);
          if (blur && +blur[1] >= 20) hits.push(m.index);
        }
      }
      if (stack === "kotlin") {
        // Box(Modifier.size(240.dp).blur(80.dp).background(Indigo, CircleShape)) (#983).
        for (const m of matches(/\bBox\s*\(/g, code)) {
          const around = code.slice(m.index, m.index + 300);
          const blur = /\.blur\s*\(\s*(\d+(?:\.\d+)?)\.dp/.exec(around);
          if (!blur || +blur[1] < 20) continue;
          if (!/\b(?:CircleShape|RoundedCornerShape\(\s*(?:\d{3,}|\.5f)\s*\))/.test(around)) continue;
          if (!/\.background\s*\(/.test(around)) continue;
          const bg = around.slice(around.indexOf(".background"));
          // #1637: isSaturated takes one hex, so read the hex colors (Color(0xFF6366F1)) out of the
          // background's own argument list instead of passing it source text
          let args = bg.slice(0, 120);
          for (let i = bg.indexOf("("), depth = 0; i >= 0 && i < bg.length; i++) {
            if (bg[i] === "(") depth++;
            else if (bg[i] === ")" && --depth === 0) {
              args = bg.slice(0, i + 1);
              break;
            }
          }
          if (!hexColors(args, stack).some(isSaturated) && !/Color\.(?:Indigo|Purple|Violet|Pink|Blue|Fuchsia)/.test(bg)) continue;
          hits.push(m.index);
        }
      }
      if (stack === "dart") {
        // ImageFiltered(imageFilter: ImageFilter.blur(sigmaX: 60, sigmaY: 60), child: circle) (#984).
        for (const m of matches(/\bImageFiltered\s*\(/g, code)) {
          const around = code.slice(m.index, m.index + 400);
          const blur = /ImageFilter\.blur\s*\([^)]*sigmaX:\s*(\d+(?:\.\d+)?)/.exec(around);
          if (!blur || +blur[1] < 10) continue;
          if (!/BoxShape\.circle/.test(around)) continue;
          const tinted = /Colors\.(?!(?:grey|gray|blueGrey|blueGray|black\d*|white\d*|transparent)\b)/.test(around)
            || [...hexColors(around, "dart"), ...flutterColors(around)].some(isSaturated);
          if (!tinted) continue;
          hits.push(m.index);
        }
      }
      // A Tailwind @apply line has no quotes but is the same class list (#1570):
      // .glow { @apply absolute rounded-full bg-purple-500 blur-3xl; }. One that sits wholly
      // inside a class string is already read with that string. A quote pair that only covers
      // its start (content: "I'm"; @apply font-['Inter'] ...) does not hold its classes.
      const classStrings = [...matches(/"[^"\n]{0,300}"|'[^'\n]{0,300}'|`[^`\n]{0,300}`/, code)];
      let before = -1;
      const applyLines = [...applyDirectives(code, stack)].filter((a) => {
        while (before + 1 < classStrings.length && classStrings[before + 1].index < a.index) before++;
        const s = classStrings[before];
        return !s || a.index + a[0].length >= s.index + s[0].length;
      });
      // The position and shape can sit in one string of a cn() / clsx() call and the color in
      // another; the call is read whole and reports once, at its first string.
      const callScopes = tailwindCallScopes(code);
      const callState = { next: 0 };
      const readCalls = new Set();
      for (const m of [...classStrings, ...applyLines]) {
        const call = m[0].startsWith("@apply") ? null : callHolding(callScopes, m.index, callState);
        if (call) {
          if (readCalls.has(call[0])) continue;
          readCalls.add(call[0]);
        }
        const c = call ? code.slice(call[0], call[1]) : m[0];
        if (!/(?<![\w-])(?:absolute|fixed)(?![\w-])/.test(c)) continue;
        if (!/(?<![\w-])rounded-full(?![\w-])/.test(c)) continue;
        const arbitrary = /(?<![\w-])blur-\[(\d+(?:\.\d+)?)(px|rem|em)\](?![\w-])/.exec(c);
        const blurPx = arbitrary ? +arbitrary[1] * (arbitrary[2] === "px" ? 1 : 16) : 0;
        const largeBlur = /(?<![\w-])blur-(?:2xl|3xl)(?![\w-])/.test(c) || blurPx >= 40;
        if (!largeBlur) continue;
        // shadcn/ui colors a blob with a theme token, bg-primary/20 (#712). The surface tokens
        // (background, muted, card, secondary...) are neutral and stay quiet.
        // Gradient blobs carry their color in from-/via-/to- stops behind bg-gradient-to-*,
        // bg-linear-to-* or bg-radial (#852). An arbitrary color is the same paint:
        // bg-[#8b5cf6]/30 is purple, and a gray or near-white hex stays quiet the way bg-gray-500 does.
        const solidColor = /(?<![\w-])bg-(?:(?!(?:gray|slate|zinc|neutral|stone|opacity)-)[a-z]+-\d{2,3}|primary|destructive)(?:\/\d+)?(?![\w-])/.test(c);
        // Stops can be arbitrary too (#1093): from-[#ff80b5], via-[rgb(124,58,237)], to-[#9089fc]/40.
        const gradientColor =
          /(?<![\w-])bg-(?:(?:gradient|linear)-to-[a-z]+|radial(?:-\[[^\]]+\])?)(?![\w-])/.test(c) &&
          (/(?<![\w-])(?:from|via|to)-(?:(?!(?:gray|slate|zinc|neutral|stone|opacity)-)[a-z]+-\d{2,3}|primary|destructive)(?:\/\d+)?(?![\w-])/.test(c) ||
            [...matches(/(?<![\w-])(?:from|via|to)-\[([^\]\s"'`]+)\](?:\/\d+)?(?![\w-])/g, c)].some((s) => {
              const stop = s[1].replace(/_/g, " ");
              return [...hexColors(stop, "css"), ...cssFunctionColors(stop)].some(isSaturated);
            }));
        const arbitraryColor = [...matches(/(?<![\w-])bg-\[([^\]\s"'`]+)\](?:\/\d+)?(?![\w-])/g, c)]
          .some((m) => {
            const bg = m[1].replace(/_/g, " ");

            return [...hexColors(bg, "css"), ...cssFunctionColors(bg)].some(isSaturated);
          });
        if (!solidColor && !gradientColor && !arbitraryColor) continue;
        hits.push(m.index);
      }
      // Plain CSS (#574): position absolute/fixed, full radius, filter:blur >= 40px,
      // and a non-gray background. backdrop-filter is glass-everywhere.
      const blobSheets = [];
      if (stack === "js") {
        for (const m of matches(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, code)) {
          const template = /^\s*\{\s*`([\s\S]*)`\s*\}\s*$/.exec(m[1]);
          if (template) {
            const bodyStart = m.index + m[0].indexOf(">") + 1 + m[1].indexOf("`") + 1;
            const parsed = readCssTemplate(code, bodyStart, bodyStart + template[1].length + 1);
            blobSheets.push({ text: parsed ? parsed.text : template[1], offset: bodyStart });
          } else {
            blobSheets.push({ text: m[1], offset: m.index + m[0].indexOf(">") + 1 });
          }
        }
        const templateTag = /(?<![\w$.])(?:css|styled(?:\.[\w$]+|\s*\([^()\n]*\)))(?=[\s.<]|$)/;
        const isStyledSuffix = (suffix) => {
          let pos = 0;
          const attrs = /^\s*\.attrs\s*\(/.exec(suffix);
          if (attrs) {
            const close = closeIndex(suffix, attrs[0].length - 1);
            if (close === -1) return false;
            pos = close;
            while (pos < suffix.length && /\s/.test(suffix[pos])) pos++;
          }
          if (pos >= suffix.length) return true;
          const rest = suffix.slice(pos);
          return rest.startsWith("<") && !topLevelOnly(rest).includes(";") &&
            skipTypeArguments(rest, 0) === rest.length;
        };
        const collectTagged = (from, to, depth) => {
          const delimiters = /["'`/]/g;
          delimiters.lastIndex = from;
          for (let token; (token = delimiters.exec(code)) !== null && token.index < to; ) {
            const start = token.index;
            if (token[0] !== "`") {
              const lineEnd = code.indexOf("\n", start);
              const stop = token[0] === "/" || lineEnd === -1 || lineEnd > to ? to : lineEnd;
              const end = token[0] === "/" && regexInExpression(code, start)
                ? skipRegex(code, start)
                : skipExpressionLiteral(code, start, stop);
              if (end > start) delimiters.lastIndex = end;
              continue;
            }
            const template = readCssTemplate(code, start + 1, to);
            if (!template) break;
            delimiters.lastIndex = template.end;
            const prefix = code.slice(Math.max(from, start - 256), start);
            const tagged = [...matches(templateTag, prefix)].some((m) =>
              isStyledSuffix(prefix.slice(m.index + m[0].length).trimEnd()));
            if (tagged) {
              blobSheets.push({ text: `{${template.text}}`, offset: start, syntheticBrace: true });
            }
            if (depth < 8) {
              for (const [open, close] of template.interpolations) collectTagged(open, close, depth + 1);
            }
          }
        };
        collectTagged(0, code.length, 0);
      } else {
        blobSheets.push(...stylesheets(code, stack));
      }
      for (const sheet of blobSheets) {
        const text = blankComments(sheet.text, "css");
        for (const m of matches(/(?<![^{};])[^{};]*\{([^{}]*)\}/, text)) {
          if (!cssBlob(m[1])) continue;
          const hit = sheet.syntheticBrace && m.index === 0
            ? sheet.offset + 1 + (m[1].length - m[1].trimStart().length)
            : sheet.offset + m.index + m[0].length - m[0].trimStart().length;
          hits.push(hit);
        }
        // One rule shapes and blurs .hero::before and .hero::after, and the next colors each one.
        const done = new Set();
        eachSelectorRule(text, (selector, decls, rule) => {
          if (done.has(selector) || !cssBlob(decls.map(([prop, value]) => `${prop}:${value}`).join(";"))) return;
          done.add(selector);
          if (!cssBlob(text.slice(rule.start, rule.end))) hits.push(sheet.offset + rule.at);
        });
      }
      return hits;
    },
  },
  {
    id: "transition-all",
    family: "motion",
    severity: "minor",
    stacks: ["js", "web", "css"],
    message: "Transition on every property (first use in this file).",
    fix: "Name the properties: transition-colors, or transition-[transform,opacity]. Never animate width, height, top, or left.",
    find({ code }) {
      // Reported once per file: it is usually a habit, not a one-off.
      // `all` may sit anywhere in the list, not just first:
      // `transition: color .2s, all .3s` counts, but a property name that
      // merely starts with `all` (e.g. `all-sorts`) does not.
      // In a CSS-in-JS value the scan stops at the closing quote, so
      // `pointerEvents: "all"` later in the same style object is not read
      // as part of `transition: "opacity .2s"`.
      // A shorthand whose first layer names no property (`transition: .3s
      // ease`, `transition: ease-in 200ms`) defaults to `all` as well; the
      // whole layer must be timing values, so `.2s opacity` stays quiet.
      // Chakra and Theme UI take the value in a JSX prop (`transition="all 0.2s"`,
      // `transitionProperty="all"`), which reaches CSS as the same declaration.
      // MUI's `theme.transitions.create(...)` defaults to `["all"]` when called
      // with no properties, and also animates everything when passed `"all"` or
      // an array containing `"all"` (#650).
      // Tailwind's arbitrary `transition-[all]` and lists holding `all`, like
      // `transition-[color,all]`, compile to `transition-property: all` (#978).
      // The class value has to be closed within 500 characters, and `all` has
      // to start an item (`(?<![^,\[])`), so `transition-[all-sorts]` and
      // `transition-[background-color]` stay quiet while `transition-[all]`,
      // `transition-[color,all]` and `transition-[all,var(--props)]` do not.
      // `_?` covers Tailwind's underscore-for-space escape, as in
      // `transition-[color,_all]`. Every step is bounded by the 500-character
      // value, so an unclosed `transition-[` cannot scan to the end of the file.
      const first = matches(/\btransition-all\b|(?<![\w-])transition-\[(?=[^\]\s"'`]{1,500}\])(?=[^\]\s"'`]{0,500}?(?<![^,\[])_?all_?(?=[,\]]))[^\]\s"'`]{1,500}\]|(?<![\w$])(["']?)transition(?:-property|Property)?\1\s*(?:=\s*(?:\{\s*)?["'`]|:\s*["'`]?)[^;{}"'`<>]{0,1000}?(?<![\w-])all(?![\w-])|(?<![\w$-])(["']?)transition\2\s*:\s*["'`]?\s*(?:(?:ease(?:-in-out|-in|-out)?|linear(?:\([^)]*\))?|step-start|step-end|(?:cubic-bezier|steps)\([^)]*\)|allow-discrete|normal)\s+)*\d*\.?\d+m?s\b(?:\s+(?:(?:ease(?:-in-out|-in|-out)?|linear(?:\([^)]*\))?|step-start|step-end|(?:cubic-bezier|steps)\([^)]*\)|allow-discrete|normal)|\d*\.?\d+m?s\b))*\s*(?=[,;}"'`\n]|$)|\btransitions\s*\.\s*create\s*\(\s*(?:\)|(["'`])all\3(?=\s*[,)])|\[(?:[^\]]{0,500}?,)?\s*(["'`])all\4(?=\s*[,\]])[^\]]{0,500}?\](?=\s*[,)]))/, code).next();
      return first.done ? [] : [first.value.index];
    },
  },
  {
    id: "hover-scale",
    family: "motion",
    severity: "minor",
    stacks: ["js", "web", "css"],
    message: "Cards that grow on hover.",
    fix: "Show hover with a quick color or surface change. Keep scale for a small press-down on buttons.",
    find({ code, stack }) {
      // `scale` also takes a percentage, so `scale: 105%` and `scale(105%)`
      // grow like 1.05; 101% or less and 100% stay quiet (#1157).
      // `group-hover/card:` is a Tailwind named group (3.2 and later, #287).
      // `-translate-y-0` moves by zero, so only `0.5` and up count as a lift (#322).
      const hits = [...matches(/\b(?:group-hover(?:\/[\w-]+)?|hover):!?(?:-translate-y-(?:0\.\d*[1-9]|[1-9]|px|\[[^\]]+\])|translate-y-\[-[^\]]+\]|scale-(?:[xy]-)?1(?:0[2-9]|[1-9]\d)\b|scale-(?:[xy]-)?\[(?:1\.(?:0[2-9]\d*|[1-9]\d*)|(?:[2-9]\d*|1\d+)(?:\.\d+)?|(?!10[01](?:\.\d+)?%)(?:[1-9]\d{2,})(?:\.\d+)?%)\])|(?:&?:hover(?::[\w-]+(?:\([^()]{0,200}\))?){0,8}(?:\s*,[^{};<]{1,300})?\s*|["']&?:hover["']\s*:\s*)\{[^}]{0,1500}?transform:[^;}]{0,200}?\b(?:scale(?:3d|[XY])?\(\s*(?:1\.(?:0[2-9]\d*|[1-9]\d*)\b|(?:[2-9]\d*|1\d+)(?:\.\d+)?\b|(?!10[01](?:\.\d+)?%)(?:[1-9]\d{2,})(?:\.\d+)?%)|translateY\(\s*-\s*(?:\d*\.)?\d+|translate(?:3d)?\((?:[^,;()]|\([^()]*\))+,\s*-\s*(?:\d*\.)?\d+)|:hover(?::[\w-]+(?:\([^()]{0,200}\))?){0,8}(?:\s*,[^{};<]{1,300})?\s*\{[^}]{0,1500}?(?<![\w-])scale\s*:\s*(?:(?:1\.0[2-9]\d*|1\.[1-9]\d*|(?:[2-9]\d*|1\d+)(?:\.\d+)?)\b(?!%)|(?!10[01](?:\.\d+)?%)(?:[1-9]\d{2,})(?:\.\d+)?%)|:hover(?::[\w-]+(?:\([^()]{0,200}\))?){0,8}(?:\s*,[^{};<]{1,300})?\s*\{[^}]{0,1500}?(?<![\w-])translate\s*:\s*(?:[^\s;}()]|\([^()]*\))+\s+-\s*(?:\d*\.)?\d+|\bwhileHover=\{\s*\{[^}]{0,1000}?(?:\bscale\s*:\s*(?:1\.(?:0[2-9]\d*|[1-9]\d*)|(?:[2-9]\d*|1\d+)(?:\.\d+)?)\b|(?:(["'])(?:translateY|y)\1|\b(?:translateY|y))\s*:\s*(?:-\s*(?:0*[1-9]\d*(?:\.\d+)?|0*\.\d*[1-9]\d*)\b|(["'`])\s*-\s*(?:0*[1-9]\d*(?:\.\d+)?|0*\.\d*[1-9]\d*)(?:[a-zA-Z%]+)?\s*\2))|(?<![\w$])["']?_hover["']?\s*[:=]\s*\{\s*\{?(?:[^{}]|\{\s*(?:\.\.\.[\w$.]+|["']?[\w$.-]+["']?\s*:)[^{}]{0,200}\}){0,300}?\btransform["']?\s*:\s*(?:\{\s*(?:["']?[\w$.-]+["']?\s*:)?\s*)?["'`]?[^;"'`}\n]{0,120}?(?:scale(?:3d|[XY])?\(\s*(?:1\.(?:0[2-9]\d*|[1-9]\d*)\b|(?:[2-9]\d*|1\d+)(?:\.\d+)?\b|(?!10[01](?:\.\d+)?%)(?:[1-9]\d{2,})(?:\.\d+)?%)|translateY\(\s*-\s*(?:0*[1-9]\d*(?:\.\d+)?|0*\.\d*[1-9]\d*)|translate(?:3d)?\((?:[^,;()]|\([^()]*\))+,\s*-\s*(?:0*[1-9]\d*(?:\.\d+)?|0*\.\d*[1-9]\d*))/, code)].map((m) => m.index);
      // Vue's @vueuse/motion (#751): only a bound hovered object on the same
      // element as v-motion counts. Read its top-level properties, not a
      // nested transition or text inside another attribute.
      // Motion for Vue (motion-v, #1145): a bound :whileHover / :while-hover object on a
      // <motion.*> or <m.*> component, read the same way.
      const twScale = /(?<![\w-])(?:-translate-y-(?:0\.\d*[1-9]|[1-9]|px|\[[^\]]+\])|translate-y-\[-[^\]]+\]|scale-(?:[xy]-)?1(?:0[2-9]|[1-9]\d)\b|scale-(?:[xy]-)?\[(?:1\.(?:0[2-9]\d*|[1-9]\d*)|(?:[2-9]\d*|1\d+)(?:\.\d+)?|(?!10[01](?:\.\d+)?%)(?:[1-9]\d{2,})(?:\.\d+)?%)\])/;
      for(const m of matches(/&?:hover(?::[\w-]+(?:\([^()]{0,200}\))?){0,8}(?:\s*,[^{};<]{1,300})?\s*\{([^}]{0,1500})\}/, code)) {
        for(const a of matches(/(?<![\w-])@apply\b[^;{}]*/, m[1])) {
          if(twScale.test(a[0])) {
            hits.push(m.index);
            break;
          }
        }
      }

      if (stack !== "web" || !(code.includes("v-motion") || /<m(?:otion)?\.[\w-]/.test(code))) return hits.sort((a, b) => a - b);
      const budget = { spent: 0 };
      let previousEnd = -1;
      for (const m of matches(/<[A-Za-z][\w:.-]*(?=[\s/>])/, code)) {
        if (m.index <= previousEnd) continue;
        if (budget.spent > SCAN_BUDGET) break;
        const end = budgetedTagEnd(code, m.index + m[0].length, budget);
        if (end === -1 || budget.spent > SCAN_BUDGET) break;
        previousEnd = end;
        const tag = code.slice(m.index, end);
        const motionComponent = /^<m(?:otion)?\.[\w-]+$/.test(m[0]);
        if (!(tag.includes("v-motion") && tag.includes("hovered")) && !(motionComponent && /while-?[hH]over/.test(tag))) continue;
        const own = ownTagAttributeScanner(tag, m[0].length);
        let motion = motionComponent;
        let hovered;
        const hoverAttr = motionComponent
          ? /(?<=\s)(v-motion)(?=[\s=/>]|$)|(?<=\s)(?::|v-bind:)(?:whileHover|while-hover)\s*=\s*(?:"([^"]*)"|'([^']*)')/
          : /(?<=\s)(v-motion)(?=[\s=/>]|$)|(?<=\s)(?::|v-bind:)hovered\s*=\s*(?:"([^"]*)"|'([^']*)')/;
        for (const attr of matches(hoverAttr, tag)) {
          if (!own(attr.index)) continue;
          if (attr[1]) motion = true;
          else hovered = attr;
        }
        if (!motion || !hovered) continue;
        const object = (hovered[2] ?? hovered[3]).trim();
        if (!object.startsWith("{") || closeIndex(object, 0) !== object.length) continue;
        // Later properties override earlier ones, even when the last value
        // is neutral or cannot be resolved statically.
        const properties = new Map();
        for (const item of expressionItems(object, 1, object.length - 1)) {
          const prop = /^\s*(?:(["'])(scale|y|translateY)\1|(scale|y|translateY))\s*:\s*(.*?)\s*$/s.exec(item);
          if (prop) properties.set(prop[2] ?? prop[3], prop[4]);
        }
        for (const [key, value] of properties) {
          const scale = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) && Number(value) >= 1.02;
          const lift = /^(?:-\s*((?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)|(["'`])\s*-\s*((?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(?:[a-zA-Z%]+)?\s*\2)$/.exec(value);
          if ((key === "scale" && scale) || (key !== "scale" && lift && Number(lift[1] ?? lift[3]) > 0)) {
            hits.push(m.index + hovered.index);
            break;
          }
        }
      }
      return hits.sort((a, b) => a - b);
    },
  },
  {
    id: "decorative-pulse",
    family: "motion",
    severity: "minor",
    stacks: ["js", "web", "css"],
    message: "Pulsing or pinging element that is not a loading skeleton.",
    fix: "Animate only what is live or loading. Remove looping motion from badges, dots, and buttons.",
    find({ code, stack, file }) {
      const hits = [];
      // An arbitrary value that names the keyframe first, animate-[ping_1s_infinite], is the same
      // loop (#1202). animate-[spin_...] is a loader and stays quiet.
      if (stack !== "css") {
        let calls;
        const callState = { next: 0 };
        for (const m of matches(new RegExp(String.raw`["'\`][^"'\`\n]*\banimate-(?:(?:pulse|ping|bounce)\b|${ARBITRARY_LOOP})[^"'\`\n]*["'\`]`), code)) {
          calls ??= tailwindCallScopes(code);
          if (isSkeletonPulse(code, m, file, callHolding(calls, m.index, callState))) continue;
          hits.push(m.index);
        }

        const classDirective = new RegExp(String.raw`(?<=[\s<])(?:class:|\[class\.)animate-(?:(?:pulse|ping|bounce)\b|${ARBITRARY_LOOP})`);
        for(const m of matches(classDirective, code)) {
          if(isSkeletonPulse(code, m, file)) continue;

          hits.push(m.index);
        }
      }
      // A Tailwind v3 sheet applies the loop from a class string: @apply animate-pulse
      // is the same loop as animate-pulse in a className. A rule for a skeleton keeps
      // its pulse, and the skeleton shapes above stay quiet the same way.
      if (stack !== "dart" && stack !== "kotlin" && stack !== "swift") {
        const applyLoop = new RegExp(String.raw`\banimate-(?:(?:pulse|ping|bounce)\b|${ARBITRARY_LOOP})`);
        for (const m of applyDirectives(code, stack)) {
          if (!applyLoop.test(m[0])) continue;
          if (isSkeletonPulse(code, m, file)) continue;
          const back = code.slice(Math.max(0, m.index - 200), m.index);
          const selector = back.slice(back.lastIndexOf("}") + 1);
          if (/skeleton/i.test(selector) || /skeleton/i.test(path.basename(file || ""))) continue;
          hits.push(m.index);
        }
      }
      if(stack === "js" || stack === "web") {
        hits.push(...motionLoops(code, file));
      }

      // Plain CSS (#383): a rule whose animation loops forever on a decorative
      // keyframe name. Spinners and loaders are left alone. Guards do not matter here.
      // The lookbehind keeps a match from starting mid-rule, so a long line with no
      // braces is read once instead of once per character (#609).
      // A js file writes its CSS in a <style> block or a css/styled template, which stylesheets()
      // does not read for that stack; a template with bare declarations is wrapped in braces so it
      // reads as one rule (issue #1763).
      const pulseSheets = stack !== "js"
        ? stylesheets(code, stack)
        : [
            ...[...matches(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, code)].map((m) => ({
              text: m[1],
              offset: m.index + m[0].indexOf(">") + 1,
            })),
            ...(code.includes("`") ? [...matches(/(?<![\w$.])(?:css|styled(?:\.[\w$]+|\([^()\n]*\)))\s*`([^`]*)`/g, code)].map((m) => ({
              text: `{${m[1]}}`,
              offset: m.index + m[0].indexOf("`"),
            })) : []),
          ];
      for (const sheet of pulseSheets) {
        for (const m of matches(/(?<![^{};])[^{};]*\{([^{}]*)\}/, sheet.text)) {
          const body = m[1];
          const selector = m[0].slice(0, m[0].indexOf("{"));
          if (!hasDecorativeLoop(selector, body)) continue;
          // A <style jsx>{`...`} block leaves the opening backtick in the first selector.
          hits.push(sheet.offset + m.index + Math.max(0, m[0].search(/[^\s`]/)));
        }
      }
      return hits;
    },
  },
  {
    id: "reduced-motion",
    family: "motion",
    severity: "minor",
    stacks: ["js", "web", "css"],
    message: "Animation with no prefers-reduced-motion fallback (first use in this file).",
    fix: "Add a @media (prefers-reduced-motion: reduce) fallback, guard the class with a motion-reduce: variant, or check a reduced-motion hook in JS (useReducedMotion(), usePrefersReducedMotion(), usePreferredReducedMotion(), prefersReducedMotion.current, AccessibilityInfo).",
    find({ code, stack, file }) {
      // Reported once per file, like transition-all: a missing fallback
      // is usually a habit, not a one-off. A fallback anywhere in the
      // file covers it, so the check is file-wide.
      if (/prefers-reduced-motion|\breduceMotionChanged\b/.test(code)) return [];
      const unquoted = blankLiterals(code, stack, true);
      // Chakra UI's usePrefersReducedMotion(), VueUse's usePreferredReducedMotion() and Svelte 5's
      // prefersReducedMotion.current are the same guard under other names (#1096).
      if (/\buseReducedMotion(?:Config)?\s*\(|\busePrefer(?:s|red)ReducedMotion\s*\(|\bprefersReducedMotion\.current\b|\bAccessibilityInfo\.isReduceMotionEnabled\b|\bReduceMotion\./.test(unquoted)) return [];
      const hits = [];
      // Svelte's built-in motion directives need a fallback too (#1369).
      if (/\.svelte$/i.test(file)) {
        const directive = /\s(?:transition|in|out):(?:fly|slide|scale|blur|fade|draw)(?=[\s=|/>])/y;
        let resume = 0;
        for (const tag of matches(/<[A-Za-z][\w.:-]*(?=[\s/>])/, unquoted)) {
          if (tag.index < resume) continue;
          let hit;
          const end = walkTag(code, tag.index + tag[0].length, (index, quote) => {
            if (quote || hit !== undefined) return;
            directive.lastIndex = index;
            if (directive.test(code)) hit = index + 1;
          });
          if (end === -1) break;
          if (hit !== undefined) {
            hits.push(hit);
            break;
          }
          resume = end + 1;
        }
      }
      // Plain CSS: the first @keyframes block or animation: declaration.
      // Loading spinners are skipped like Tailwind animate-spin (#580): a rule
      // whose selectors all look like loading, and the @keyframes it names.
      const loading = loadingCssMotion(code, stack);
      // The animation-name longhand counts when its rule sets a non-zero duration (#783).
      for (const m of matches(/@keyframes\b|(?<![\w$])(["']?)animation\1\s*:\s*["'`]?(?!none\b)(?:[^;"'`\n]{0,500}?\d*\.?\d+m?s\b|[^;"'`\n]{0,500}?\bvar\(\s*--animate-(?!spin\b|none\b)[\w-]+\s*\))|\banimation-name\s*:\s*["'`]?(?!none\b)[^;{}]+/, code)) {
        if (/^@keyframes\b/.test(m[0])) {
          const name = /^@keyframes\s+([^\s{]+)/i.exec(code.slice(m.index))?.[1];
          if (name && loading.keyframes.has(name)) continue;
        } else if (/^animation-name/.test(m[0])) {
          if (loading.animations.has(m.index)) continue;
          if (!longhandAnimationPlays(code, m.index)) continue;
        } else if (loading.animations.has(m.index)) {
          continue;
        }
        hits.push(m.index);
        break;
      }
      // Tailwind: an animate-* class with no motion-safe: or
      // motion-reduce: variant in the same class string. animate-spin is
      // a spinner and animate-none turns motion off, so neither counts;
      // skeleton pulses are loading states, like decorative-pulse.
      // The variant may sit in another string of the same cn(...) call, the
      // outermost one (#655). The calls are found once for all strings.
      const calls = tailwindCallScopes(code);
      const callState = { next: 0 };
      for (const m of matches(/["'`][^"'`\n]*\banimate-(?:(?!spin\b)(?!none\b)[\w-]+|\[[^\s"'`\]]+\])[^"'`\n]*["'`]/, code)) {
        const call = callHolding(calls, m.index, callState);
        if (call && call[2] === undefined) call[2] = /\bmotion-(?:safe|reduce):/.test(code.slice(call[0], call[1]));
        if (call ? call[2] : /\bmotion-(?:safe|reduce):/.test(m[0])) continue;
        if (isSkeletonPulse(code, m, file, call)) continue;
        hits.push(m.index);
        break;
      }
      // A Tailwind v3 sheet applies the animation from a class: @apply animate-bounce
      // has no motion-safe: or motion-reduce: variant on its line, and reads like the
      // same class in a className. A spinner and a skeleton keep their exemption.
      const applyAnim = /\banimate-(?:(?!spin\b)(?!none\b)[\w-]+|\[[^\s\]"'`]+\])/;
      for (const m of applyDirectives(code, stack)) {
        if (!applyAnim.test(m[0])) continue;
        if (/\bmotion-(?:safe|reduce):/.test(m[0])) continue;
        if (isSkeletonPulse(code, m, file)) continue;
        hits.push(m.index);
        break;
      }

      if(stack !== "css") {
        for(const m of matches(/(?<=[\s<])(?:class:|\[class\.)animate-(?:(?!spin\b)(?!none\b)[\w-]+|\[[^\s"'`\]]+\])/, code)) {
          if(isSkeletonPulse(code, m, file)) continue;

          hits.push(m.index);
          break;
        }
      }

      return hits.length ? [Math.min(...hits)] : [];
    },
  },
  {
    id: "entrance-everywhere",
    family: "motion",
    severity: "minor",
    stacks: ["js", "web"],
    message: "Every section fades and slides in on mount (first one in this file).",
    fix: "Let content be there when the page loads. Keep an entrance for what really appears: a dialog, a toast, a menu, or one hero.",
    find({ code, stack }) {
      // Reported once per file, like glass-everywhere: one entrance is a
      // choice, the same one on three or more blocks is a habit. Hits are
      // keyed by element, so one element counts once however it animates.
      const hits = new Set();
      // Children of <AnimatePresence> really appear and leave, so they do not
      // count. Nested scopes are paired by depth so the outer one covers all.
      const presence = [];
      let depth = 0;
      let open = -1;
      const presenceBudget = { spent: 0 };
      const isSelfClosing = (start, end) => {
        let i = end - 1;
        while (i >= start && /\s/.test(code[i])) i--;
        return i >= start && code[i] === "/";
      };
      for (const m of matches(/<(\/?)AnimatePresence\b/, code)) {
        if (presenceBudget.spent > SCAN_BUDGET) break;
        const end = budgetedTagEnd(code, m.index + m[0].length, presenceBudget);
        if (m[1]) {
          if (depth > 0 && --depth === 0) presence.push([open, end === -1 ? code.length : end]);
        } else if (end === -1 || !isSelfClosing(m.index, end)) {
          if (depth++ === 0) open = m.index;
        }
      }
      if (depth > 0) presence.push([open, code.length]);
      const inPresence = (i) => presence.some(([a, b]) => i > a && i < b);
      // The element a hit belongs to: the start of the tag it sits in, or the
      // hit itself when it is not inside a tag (a class string in cn() or CSS).
      // Tags are read front to back and each one is skipped whole, so a `<`
      // inside an attribute expression (a <b ? ...) never starts a tag.
      // JSX passed in an expression (content={<><motion.section ... /></>})
      // is read the same way, inside that expression only. There a tag must
      // follow an operator, a bracket or `return`, never a value, so a
      // comparison stays a comparison.
      const tags = [];
      const collect = (lo, to, inExpression) => {
        let from = lo;
        const t = /<[A-Za-z][\w:.-]*(?=[\s/>])/g;
        while (from < to) {
          t.lastIndex = from;
          const m = t.exec(code);
          if (!m || m.index >= to) break;
          if (inExpression && !/(?:^|[({[,?:=&|>!]|\breturn)\s*$/.test(code.slice(lo, m.index))) {
            from = m.index + 1;
            continue;
          }
          const expressions = [];
          const end = tagEnd(code, m.index + m[0].length, (a, b) => expressions.push([a, b]));
          if (inExpression && (end === -1 || end >= to)) {
            from = m.index + 1;
            continue;
          }
          tags.push([m.index, end === -1 ? code.length : end]);
          for (const [a, b] of expressions) collect(a, b, true);
          if (end === -1) break;
          from = end + 1;
        }
      };
      collect(0, code.length, false);
      // The innermost tag wins, so a section passed in a prop is its own element.
      const element = (i) => {
        let start = -1;
        for (const [a, b] of tags) if (i >= a && i <= b && a > start) start = a;
        return start === -1 ? i : start;
      };
      const add = (i) => {
        if (!inPresence(i)) hits.add(element(i));
      };
      // Framer Motion / Motion: <motion.div> or <m.div> whose initial={{ ... }}
      // has top-level opacity: 0 and a non-zero x or y. initial={false} and
      // variant names do not match.
      const zero = (v) => /^["'`]?-?(?:0+(?:\.0*)?|\.0+)(?:px|%|r?em|vh|vw)?["'`]?$/.test(v);
      const offset = (v) => v !== undefined && v !== "" && !zero(v);
      // An initial-state object literal that starts hidden and moved away.
      // GSAP also hides with autoAlpha (opacity plus visibility) and moves with xPercent
      // and yPercent (#1097); those keys are only GSAP's, so they count only for it.
      const entranceObject = (text, gsap = false) => {
        const object = text.trim();
        if (!object.startsWith("{") || !object.endsWith("}")) return false;
        // Split on top-level commas only, so a nested transition: { y: 0 }
        // neither hides the entrance nor supplies its values.
        const props = {};
        const pairs = [];
        let level = 0;
        let quote = null;
        let from = 1;
        for (let i = 1; i < object.length - 1; i++) {
          const c = object[i];
          if (quote) {
            if (c === "\\") i++;
            else if (c === quote) quote = null;
          } else if (c === '"' || c === "'" || c === "`") quote = c;
          else if ("{[(".includes(c)) level++;
          else if ("}])".includes(c)) level--;
          else if (c === "," && level === 0) {
            pairs.push(object.slice(from, i));
            from = i + 1;
          }
        }
        pairs.push(object.slice(from, object.length - 1));
        for (const pair of pairs) {
          const colon = pair.indexOf(":");
          if (colon > 0) props[pair.slice(0, colon).trim().replace(/^["'`]|["'`]$/g, "")] = pair.slice(colon + 1).trim();
        }
        // Reanimated and Moti move with translateX / translateY (#1160).
        const hidden = (props.opacity !== undefined && zero(props.opacity)) || (gsap && props.autoAlpha !== undefined && zero(props.autoAlpha));
        const moved = offset(props.x) || offset(props.y) || offset(props.translateX) || offset(props.translateY) || (gsap && (offset(props.xPercent) || offset(props.yPercent)));
        return hidden && moved;
      };
      // Motion for Vue (motion-v) uses the same components with bound
      // attributes: :initial="{ ... }" or v-bind:initial="{ ... }" (#629). Only
      // a real attribute of the tag counts, not the same text in another value.
      const bound = {
        initial: /(?<=\s)(?::|v-bind:)initial\s*=\s*(?:"([^"]*)"|'([^']*)')/g,
        exit: /(?<=\s)(?::|v-bind:)exit\s*=\s*(?:"([^"]*)"|'([^']*)')/g,
      };
      const motionBudget = { spent: 0 };
      const boundAttribute = (start, tag, name) => {
        for (const b of tag.matchAll(bound[name])) {
          motionBudget.spent += b.index;
          if (motionBudget.spent > SCAN_BUDGET) return null;
          if (isOwnTagAttribute(code, start + 1, start + b.index)) return b[1] ?? b[2];
        }
        return undefined;
      };
      const hasAttrBefore = (start, end, name) => {
        let i = end - 1;
        while (i >= start && /\s/.test(code[i])) i--;
        if (i < start || code[i] !== "=") return false;
        i--;
        while (i >= start && /\s/.test(code[i])) i--;
        const nameStart = i - name.length + 1;
        if (nameStart < start || code.slice(nameStart, i + 1) !== name) return false;
        return nameStart === start || /\s/.test(code[nameStart - 1]);
      };
      // Moti (Reanimated under the hood) names the hidden state from= and the target
      // animate= (#1160): <MotiView from={{ opacity: 0, translateY: 24 }} animate={{ … }}>.
      // Markup written inside a string literal is not a component (#1160 review).
      // blankLiterals covers every string, so a declaration holding the markup is skipped too.
      const motiMask = blankLiterals(code, stack);
      for (const m of matches(/<Moti\w+\b/, code)) {
        if (motionBudget.spent > SCAN_BUDGET) break;
        if (motiMask[m.index] !== code[m.index]) continue;
        // Only a real attribute of the tag counts, not the same text in a child or a value.
        const expressions = [];
        const end = budgetedTagEnd(code, m.index + m[0].length, motionBudget, (a, b) => expressions.push([a, b]));
        const from = expressions.find(([a]) => hasAttrBefore(m.index, a - 1, "from"));
        if (!from) continue;
        if (!expressions.some(([a]) => hasAttrBefore(m.index, a - 1, "animate"))) continue;
        if (end === -1) continue;
        motionBudget.spent += end - m.index;
        if (entranceObject(code.slice(from[0], from[1]))) add(m.index);
      }
      for (const m of matches(/<(?:motion|m)\.\w+\b/, code)) {
        if (motionBudget.spent > SCAN_BUDGET) break;
        const expressions = [];
        const end = budgetedTagEnd(code, m.index + m[0].length, motionBudget, (a, b) => expressions.push([a, b]));
        const initial = expressions.find(([a]) => hasAttrBefore(m.index, a - 1, "initial"));
        if (initial) {
          if (!expressions.some(([a]) => hasAttrBefore(m.index, a - 1, "exit")) && entranceObject(code.slice(initial[0], initial[1]))) add(m.index);
          continue;
        }
        if (end === -1) continue;
        if (motionBudget.spent > SCAN_BUDGET) break;
        const tag = code.slice(m.index, end);
        motionBudget.spent += tag.length;
        const object = boundAttribute(m.index, tag, "initial");
        if (typeof object === "string" && boundAttribute(m.index, tag, "exit") === undefined && entranceObject(object)) add(m.index);
      }
      // Vue's @vueuse/motion (#587): a v-motion directive whose :initial (or
      // v-bind:initial) object is an entrance as above, or a v-motion-slide-*
      // preset. Fade and pop presets do not move the block, so they do not
      // count. Only a real attribute of its tag counts.
      let spent = 0;
      for (const m of matches(/(?<![\w:.-])v-motion(?:-slide-[\w-]+)?(?![\w-])/, code)) {
        if (spent > SCAN_BUDGET) break;
        const start = element(m.index);
        spent += m.index - start;
        if (start === m.index || !isOwnTagAttribute(code, start + 1, m.index)) continue;
        if (m[0] !== "v-motion") {
          add(m.index);
          continue;
        }
        const tag = code.slice(start, tags.find(([a]) => a === start)[1]);
        spent += tag.length;
        const initial = /(?<=\s)(?::|v-bind:)initial\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tag);
        if (initial && entranceObject(initial[1] ?? initial[2])) add(m.index);
      }
      // AOS: data-aos="fade-*" or data-aos="slide-*", quoted, in braces, or
      // unquoted as HTML allows (data-aos=fade-up). Only a real attribute of
      // its tag counts, not the same text inside another value like title.
      const aos = /(?<![\w-])data-aos\s*=\s*(?:\{\s*(["'`])(?:fade|slide)-[\w-]*\1|(["'`])(?:fade|slide)-[\w-]*\2|(?:fade|slide)-[\w-]*(?=[\s/>]))/;
      // Many matches can share one tag (an unclosed one, or a title holding
      // the text many times), so each tag is read once, not once per match.
      let aosTag = -1;
      let ownAttribute;
      for (const m of matches(aos, code)) {
        const start = element(m.index);
        if (start === m.index) continue;
        if (start !== aosTag) {
          aosTag = start;
          ownAttribute = ownTagAttributeScanner(code, start + 1);
        }
        if (ownAttribute(m.index)) add(m.index);
      }
      // GSAP: gsap.from(el, { opacity: 0, y: 20 }) and gsap.fromTo(el, { ... }, ...)
      // start from that state, so the first object argument is an entrance when
      // it hides the element and moves it. The `to` object of fromTo is not read.
      const gsapBudget = { spent: 0 };
      for (const m of matches(/\bgsap\.(?:from|fromTo)\s*\(/, code)) {
        const open = m.index + m[0].length - 1;
        const close = closeOf(code, open);
        if (close === -1) continue;
        gsapBudget.spent += close - open;
        if (gsapBudget.spent > SCAN_BUDGET) break;
        for (const arg of expressionItems(code, open + 1, close - 1)) {
          if (!/^\s*\{/.test(arg)) continue;
          if (entranceObject(arg, true)) add(m.index);
          break;
        }
      }
      // React Native Reanimated (#754): entering={FadeInDown.delay(100)} and the
      // other fade, slide and zoom entrances, with or without modifiers. exiting=
      // and layout= do not count, and only a real attribute of its tag does.
      const reanimated = /(?<![\w-])entering\s*=\s*\{\s*(?:[A-Za-z_$][\w$]*\.)?(?:FadeIn(?:Up|Down|Left|Right)?|SlideIn(?:Up|Down|Left|Right)|ZoomIn(?:Up|Down|Left|Right|Rotate|EasyUp|EasyDown)?)\b/;
      let reanimatedTag = -1;
      let reanimatedOwn;
      let reanimatedSpent = 0;
      for (const m of matches(reanimated, code)) {
        // element() reads the tag list, so the cost of each hit is counted.
        reanimatedSpent += tags.length;
        if (reanimatedSpent > SCAN_BUDGET) break;
        const start = element(m.index);
        if (start === m.index) continue;
        if (start !== reanimatedTag) {
          reanimatedTag = start;
          reanimatedOwn = ownTagAttributeScanner(code, start + 1);
        }
        if (reanimatedOwn(m.index) && !inPresence(m.index)) hits.add(start);
      }
      // tailwindcss-animate / tw-animate-css: animate-in with fade-in and
      // slide-in-from-* in one class string. Only unprefixed classes count,
      // so data-[state=open]:animate-in on dialog and menu parts stays quiet.
      // The class string runs between the nearest quote before animate-in and
      // the same quote after it, across lines, as long as it holds only
      // classes. Otherwise (an apostrophe in JSX text, @apply in CSS) it is
      // the run of text between any quote marks or line ends around it.
      let animateSpent = 0;
      const scanBack = (from, chars) => {
        for (let i = from - 1; i >= 0; i--) {
          animateSpent++;
          if (chars.includes(code[i])) return i;
          if (animateSpent > SCAN_BUDGET) return -2;
        }
        return -1;
      };
      const scanForward = (from, chars) => {
        for (let i = from; i < code.length; i++) {
          animateSpent++;
          if (chars.includes(code[i])) return i;
          if (animateSpent > SCAN_BUDGET) return -2;
        }
        return code.length;
      };
      const fadeInRe = /(?<![^\s])fade-in(?:-\d+)?(?![^\s])/;
      const slideInRe = /(?<![^\s])slide-in-from-(?:top|bottom|left|right|start|end)(?:-[\w.]+|-\[[^\]\s]+\])?(?![^\s])/;
      for (const m of matches(/(?<![^\s"'`])animate-in(?![^\s"'`])/, code)) {
        if (animateSpent > SCAN_BUDGET) break;
        const q = scanBack(m.index, "\"'`");
        if (q === -2) break;
        let close = -1;
        if (q !== -1) {
          close = code.indexOf(code[q], m.index);
          animateSpent += (close === -1 ? code.length : close) - m.index;
          if (animateSpent > SCAN_BUDGET) break;
        }
        let start = q;
        let str = close === -1 ? null : code.slice(q + 1, close);
        if (str === null || /[<>{};]/.test(str)) {
          start = scanBack(m.index, "\"'`\n");
          if (start === -2) break;
          const end = scanForward(m.index, "\"'`\n");
          if (end === -2) break;
          str = code.slice(start + 1, end);
        }
        animateSpent += str.length;
        if (animateSpent > SCAN_BUDGET) break;
        if (fadeInRe.test(str) && slideInRe.test(str)) add(start + 1);
      }

      // react-awesome-reveal's <Slide> and <Fade direction="up">, and react-reveal's <Fade bottom>.
      // A plain fade does not move the block, so it does not count.
      for(const [tag, name] of revealTags(code)) {
        const moves = name === "Slide" || /\sdirection\s*=|\s(?:top|bottom|left|right|up|down)(?=[\s/>]|$|=\{\s*true\s*\})/.test(tag.text);
        if(moves) {
          add(tag.start);
        }
      }

      // Animate.css: detect repeated directional entrance animations.
      const animateCssClass = /\bclass(?:Name)?\s*=\s*\{?\s*(["'`])([^"'`]*?)\1/g;
      for (const m of matches(animateCssClass, code)) {
        const classes = m[2];
        // Animate.css v4
        const v4 =
          /(?:^|\s)animate__animated(?:\s|$)/.test(classes) &&
          /(?:^|\s)animate__(?:fadeIn|slideIn)(?:Up|Down|Left|Right)(?:\s|$)/.test(classes);
        // Animate.css v3, including WOW.js
        const v3 =
          /(?:^|\s)(?:animated|wow)(?:\s|$)/.test(classes) &&
          /(?:^|\s)(?:fadeIn|slideIn)(?:Up|Down|Left|Right)(?:\s|$)/.test(classes);
        // tailwindcss-animated, also as a scroll reveal with tailwindcss-intersect
        // (intersect:animate-fade-up). Hover and open-state variants stay quiet.
        const twAnimated =
          /(?:^|\s)(?:(?:intersect|motion-safe|sm|md|lg|xl|2xl|dark):)*animate-fade-(?:up|down|left|right)(?:\s|$)/.test(classes);
        if (v4 || v3 || twAnimated) add(m.index);
      }
      // Svelte's own transitions slide every block in: <section in:fly={{ y: 20 }}>
      // (issue #1436). in: and transition: both run on mount; out: runs on the way out,
      // and fade only changes opacity, so neither counts here.
      const shown = [];
      let ifDepth = 0;
      let ifOpen = -1;
      for (const m of matches(/\{([#/])if\b/, code)) {
        if (m[1] === "#") {
          if (ifDepth++ === 0) ifOpen = m.index;
        } else if (ifDepth > 0 && --ifDepth === 0) shown.push([ifOpen, m.index]);
      }
      if (ifDepth > 0) shown.push([ifOpen, code.length]);
      let block = 0;
      for (const m of matches(/(?<![\w.-])(?:in|transition):(?:fly|slide|scale|blur|draw)(?=[\s=|/>}])/g, code)) {
        while (block < shown.length && shown[block][1] < m.index) block++;
        if (block < shown.length && m.index > shown[block][0]) continue;
        add(m.index);
      }
      return hits.size >= 3 ? [Math.min(...hits)] : [];
    },
  },
  {
    id: "unverified-claim",
    family: "truthfulness",
    severity: "noticeable",
    stacks: null,
    message: "Social proof or speed claim that the page does not back up.",
    fix: "Use a real, sourced number with what it compares to, or remove it. Never ship invented customer counts, logo walls, or testimonials.",
    find({ code }) {
      // A star may carry an emoji variation selector (U+FE0F), so a run of
      // five "⭐️" counts as five stars. The numeric forms take an integer
      // numerator and any number of decimal digits.
      // A hyphen range like "5-40% faster" counts too (#778); "-40% faster" stays
      // quiet, also on a new line after a number, so the range stays on one line.
      // A multiplier written out counts like "3x": "3 times faster" (#823).
      // Social proof without a number is just as unverifiable (#402): "Trusted
      // by the world's best teams", "Join thousands of happy customers", "Used
      // by teams at Google, Meta and Stripe", "Loved by developers everywhere".
      // "teams at" only counts when an organization name follows, so "Used
      // by teams at the start of each sprint" and "Used by teams at the same
      // time" stay quiet (checked after the match, since the pattern is
      // case-insensitive). A lowercase name still counts ("at npm"), and the
      // name may wrap onto the next line ("teams\nat Google"). A phrase with
      // no audience word after it, like "Used by the build step" or "Trusted
      // by default", still stays quiet, and the
      // join branch needs thousands, millions or hundreds, so "Join the
      // waitlist" and "Join our Discord" stay quiet. "world's" accepts a plain,
      // curly or backslash-escaped apostrophe, and every audience word needs a
      // word boundary after it, so "userspace" stays quiet.
      // Subscribers, readers and clients count in the numeric branches too, so
      // "Join 10,000+ subscribers" and "Trusted by 500+ clients" report (#1105).
      // An app's download or install count is the same social proof in the bare numeric
      // branches: "1M+ downloads", "Over 500K installs" (#1189).
      // #1426: a bare 4.9/5 counts when stars, rating or reviews follow within a few words
      const re = /\b(?:trusted|loved|used) by (?:over |more than )?[\d,.]+\s*[kKM]?\+?\s*(?:[A-Za-z]+\s+)?(?:teams|companies|developers|users|customers|people|businesses|engineers|startups|founders|organi[sz]ations|brands|designers|makers|members|students|marketers|subscribers|readers|clients)\b|\bjoin (?:over |more than )?[\d,.]+\s*[kKM]?\+?\s+(?:[A-Za-z]+\s+)?(?:teams|companies|developers|users|customers|people|businesses|others|creators|engineers|startups|founders|organi[sz]ations|brands|designers|makers|members|students|marketers|subscribers|readers|clients)\b|\b(?:trusted|loved|used) by (?:the world(?:\\?['\u2019])s (?:best|leading|top)\s+(?:teams|companies|developers|users|customers|people|businesses|creators)\b|(?:thousands|millions) of (?:[A-Za-z]+\s+)?(?:teams|companies|developers|users|customers|people|businesses|creators)\b|teams\s+at\b|developers everywhere\b)|\bjoin (?:thousands|millions|hundreds) of (?:[A-Za-z]+\s+)?(?:teams|companies|developers|users|customers|people|businesses|creators)\b|\b(?:trusted|loved|used) by (?:millions|thousands|hundreds|billions)\b|\b[\d,.]+\s*(?:[kK]|[mM])\+?\s+(?:[A-Za-z]+\s+)?(?:teams|companies|developers|users|customers|people|businesses|engineers|startups|founders|organi[sz]ations|brands|designers|makers|members|students|marketers|subscribers|readers|clients|downloads|installs)\b|\b[\d,.]+\+\s+(?:[A-Za-z]+\s+)?(?:teams|companies|developers|users|customers|people|businesses|engineers|startups|founders|organi[sz]ations|brands|designers|makers|members|students|marketers|subscribers|readers|clients|downloads|installs)\b|\b\d+(?:\.\d+)?(?:\s?[x×]|\s+times) (?:faster|better|more productive|cheaper)\b|(?:\bup\s+to\s+|(?<![\w.-])(?:(?:\d+(?:\.\d+)?|\.\d+)[ \t]*-[ \t]*)?)(?:0*[1-9]\d*(?:\.\d+)?|0*\.0*[1-9]\d*)\s*%\s+(?:faster|better|more\s+productive|cheaper)\b|\brated\s+\d+(?:\.\d+)?\s*\/\s*5\b|\b[1-5](?:\.\d+)?\s*\/\s*5(?![\w/])(?=(?:\s+[^\s<>{}]+){0,3}?\s+(?:stars?|ratings?|reviews?)\b)|\b\d\.\d+\s+out of 5\b|\b[1-5]\s+out of 5 stars\b|(?<![★⭐]\uFE0F?)(?:[★⭐]\uFE0F?){4,5}(?![★⭐])/i;
      const hits = [];
      // Built on the first star run and carried forward to the next ones,
      // so many runs do not each read the file from the start (#617).
      let enclosingTags = null;
      let stringAround = null;
      let starTemplate = null;
      // One string literal can hold many runs: its answer is kept.
      let template = { open: -1, result: false };
      const budget = { spent: 0 };
      for (const m of matches(re, code)) {
        // A count that follows "up to" is a plan limit, not a claim (#716).
        if (/^[\d,.]+\s*(?:[kKmM]\+?|\+)\s/.test(m[0]) && /\bup\s+to\s*$/i.test(code.slice(Math.max(0, m.index - 12), m.index))) continue;
        // Only the star branch has carve-outs; the numeric claims always count.
        if (/^[★⭐]/.test(m[0])) {
          if (!enclosingTags) {
            enclosingTags = enclosingElementTracker(code);
            stringAround = stringLiteralFinder(code);
            starTemplate = starTemplateChecker(code, budget);
          }
          // A star-rating input (a button whose handler sets the rating) is
          // an input, not a claim (#403). Any enclosing element may be the
          // input, e.g. a button wrapping the stars in a span.
          // A carried tag is read once, however many runs it encloses.
          if (insideRatingInput(enclosingTags(m.index))) continue;
          // A star string sliced or indexed by the rating renders a
          // data-driven rating; it is not itself a claim. Past SCAN_BUDGET
          // only the declaration check stops: a literal sliced directly is
          // still quiet, any other run counts, and the scan goes on, so
          // later claims are still found.
          const str = stringAround(m.index, m.index + m[0].length);
          if (str && str.open !== template.open) {
            template = { open: str.open, result: starTemplate(str) };
          }
          if (str && template.result) continue;
        }
        // "Used by teams at ..." only counts with an organization name after
        // it; "at the start of each sprint" and "at the same time" are
        // ordinary usage, not a claim. The pattern is case-insensitive, so
        // this check runs on the source. A lowercase name still counts
        // ("at npm"), so the check is a stopword list, not a capital
        // letter: only words that can never be an organization name are
        // out. The name may wrap onto the next line ("teams\nat Google").
        if (/teams\s+at$/i.test(m[0])) {
          const after = code.slice(m.index + m[0].length);
          const next = /^\s*([A-Za-z][\w-]*(?:\.[\w-]+)*)/.exec(after);
          const stopwords =
            /^(?:the|a|an|each|every|all|any|some|no|this|that|these|those|same|such|other|another|its|it|our|their|his|her|my|your|one|first|last|next|new|own|more|most|less|least|few|many|much|several|both|either|neither|what|which|who|whom|whose|when|where|why|how|and|or|but|if|then|than|so|as|at|by|for|from|in|into|of|on|to|with|without)$/i;
          if (!next || stopwords.test(next[1])) continue;
        }
        hits.push(m.index);
      }
      return hits;
    },
  },
  {
    id: "clickable-div",
    family: "accessibility",
    severity: "noticeable",
    stacks: ["js", "web"],
    message: "Click handler on a non-interactive element such as a div, span or article. Keyboard and screen reader users cannot reach it.",
    fix: "Use a <button> for actions and an <a href> for navigation. They come with focus, Enter and Space, and the right role.",
    find({ code: raw, file }) {
      const code = lowerHtmlNames(raw, file);
      const hits = [];
      // Each opening tag is read to its real end first, so an arrow function in an earlier
      // attribute (`onKeyDown={(e) => ...}`) does not hide the click handler after it.
      // An icon written as <i> (Font Awesome, Bootstrap Icons) or an inline <svg> with a click
      // handler is just as unreachable by keyboard (#358); <input>, <iframe> and <svgIcon> are other tags.
      // A tiny text link is often an inline <small> or <strong> with the handler on it, which the
      // browser does not focus either. A clickable <Card> or <Paper> renders a div too.
      const budget = { spent: 0 };
      const quoted = [];
      let quotedIdx = 0;
      // MUI and Chakra layout components (Box, Stack, Flex, Grid, Typography) render a div, p or span (#713),
      // and so do Chakra's HStack, VStack, Center and Text and Mantine's Group and Center (#1103).
      // A list or description list (an FAQ as <dt onClick>) is no more reachable than an <li> (#849).
      for (const m of matches(/<(?:div|span|li|ul|ol|dl|dt|dd|td|th|tr|img|a|article|section|h[1-6]|p|header|footer|figure|small|strong|em|b|i|svg|mark|code|time|blockquote|abbr|cite|kbd|samp|sub|sup|del|ins|Box|Stack|HStack|VStack|Center|Text|Group|Flex|Grid|Typography|Card|Paper|Avatar|Chip|List\.Item|Card\.Body|Tabs\.Tab|Menu\.Item|Accordion\.Item)(?=[\s/>])/, code)) {
        while (quotedIdx < quoted.length && quoted[quotedIdx][1] <= m.index) quotedIdx++;
        if (quotedIdx < quoted.length && m.index >= quoted[quotedIdx][0]) continue;
        if (budget.spent > SCAN_BUDGET) break;
        const end = budgetedTagEnd(code, m.index + m[0].length, budget);
        // An unclosed tag makes the walk run to the end of the file, and the next unclosed tag
        // starts again: a file of them is quadratic. The scan stops after one such walk.
        if (end === -1) break;
        const tag = code.slice(m.index, end);
        // Only this element's own attributes: a nested element inside {...} is checked on its own.
        let top = m[0];
        let quoteStart = -1;
        walkTag(code, m.index + m[0].length, (i, quote) => {
          if (quote) {
            if (quoteStart === -1) quoteStart = i;
          } else {
            if (quoteStart !== -1) {
              quoted.push([quoteStart, i]);
              quoteStart = -1;
            }
            top += code[i];
          }
        });
        if (quoteStart !== -1) quoted.push([quoteStart, end === -1 ? code.length : end]);
        // onClick/onclick (React, HTML), onClick$ (Qwik), @click/v-on:click (Vue, Alpine),
        // x-on:click (Alpine), on:click (Svelte), wire:click (Livewire) and (click) (Angular).
        const handlers = [...top.matchAll(/\s(?:(on[cC]lick\$?|@click|v-on:click|x-on:click|on:click|wire:click)((?:\.[\w-]+|\|\w+)*)|\(click\))\s*=/g)];
        if (handlers.length === 0) continue;
        // Alpine's `.outside` (`.away` in Alpine 2) runs the handler on a click anywhere else,
        // to close a menu or modal: the element itself is not a click target (#637).
        const clickedElsewhere = ([, name, modifiers]) =>
          (name === "@click" || name === "x-on:click") && /\.(?:outside|away)(?![\w-])/.test(modifiers);
        if (handlers.every(clickedElsewhere)) continue;
        // Angular's routerLink / [routerLink] sets href on the anchor when it renders (#464).
        // The attribute names come from `top`, so an `href=` written inside another attribute's
        // quoted text (`title="Use href=/plans"`) does not exempt the anchor.
        if (/^<a\b/.test(tag) && /(?:^|[\s{:[])(?:href|routerLink)\]?\s*=/.test(top)) continue;
        // MUI `component` and Chakra `as` pick the element rendered: a button, or an anchor with href, is a real control (#713).
        if (
          /^<(?:Box|Stack|HStack|VStack|Center|Text|Group|Flex|Grid|Typography|Card|Paper|Avatar|Chip)\b/.test(tag) &&
          /\s(?:component|as)\s*=/.test(top) &&
          // A spread written after the target can override it, so the explicit
          // value no longer decides what renders (review of #1026).
          !/\s(?:component|as)\s*=[^<>]*?\{\s*\.\.\./.test(tag) &&
          // The target must be the whole value: component={"button" === mode ? "button" : "div"}
          // can render a div, so a leading "button" is not enough (issue #1026 review).
          (/\s(?:component|as)\s*=\s*(?:["'`]button["'`]|\{\s*["'`]button["'`]\s*\})/.test(tag) ||
            /\s(?:component|as)\s*=\s*\{\s*(?:\w*(?:Button|ButtonBase|Link)|CardActionArea|\w+\.button)\s*\}/.test(tag) ||
            (/\s(?:component|as)\s*=\s*(?:["'`]a["'`]|\{\s*["'`]a["'`]\s*\})/.test(tag) && /\shref\s*=/.test(top)))
        ) {
          continue;
        }
        // A non-semantic clickable element (or href-less anchor) is only
        // keyboard- and screen-reader-accessible when it has both an
        // interactive ARIA role and a tabIndex.
        // `data-role` and `data-tabindex` are neither, so a hyphen before the name does not count (#323).
        // Composite widget roles (listbox, menu, tablist, ...) count too: a focusable
        // container that moves focus between its items is a keyboard widget (#974).
        // The role and tabIndex must be this element's own: an element passed in an
        // attribute (`children={<div role="menu" />}`) or written in another value
        // (title="tabIndex=0") is not, and a role name must end there, so
        // "menu-trigger" is not "menu". walkTag tells quoted values and {...}
        // expressions apart: `names` keeps the tag without them, and `own` keeps
        // only the value that belongs to role.
        let own = "";
        let names = "";
        let roleValue = false;
        walkTag(
          tag,
          m[0].length,
          (i, quote) => {
            const c = tag[i];
            if (quote) {
              if (roleValue || c === quote) own += c;
              return;
            }
            if (c === '"' || c === "'") roleValue = /(?<![\w-])(?:role|aria-hidden)\s*=\s*$/.test(own);
            own += c;
            names += c;
          },
          (open, close) => {
            if (/(?<![\w-])(?:role|aria-hidden)\s*=\s*\{$/.test(own)) own += tag.slice(open, close);
            own += "}";
            names += "}";
          },
        );
        if (
          /(?<![\w-])role\s*=\s*["'{`]*\s*(?:button|link|checkbox|menuitem(?:checkbox|radio)?|option|radio|switch|tab|textbox|combobox|gridcell|searchbox|slider|spinbutton|treeitem|listbox|menu|menubar|tablist|radiogroup|tree|treegrid|grid)(?![\w-])/i.test(own) &&
          /(?<![\w-])tab[iI]ndex\s*=/.test(names)
        ) {
          continue;
        }
        if (isEmptyBackdrop(code, m[0].slice(1), end, own)) {
          continue;
        }

        hits.push(m.index);
      }
      return hits;
    },
  },
  {
    id: "focus-removed",
    family: "accessibility",
    severity: "noticeable",
    stacks: ["js", "web", "css"],
    message: "Focus outline removed with nothing in its place.",
    fix: "Keep a visible :focus-visible style in the palette: a 2px outline or ring with an offset.",
    find({ code, stack }) {
      const hits = [];
      const calls = tailwindCallScopes(code);
      const callState = { next: 0 };
      // Whether `around` (the text a removal is judged by) still has a focus style once every removal token in it
      // is stripped. It does not depend on which string of `around` matched, so it is kept per call and per tag.
      const keepsFocusStyle = (around) => {
        // The removal token itself, with any variants (`focus:outline-none`,
        // Tailwind v4's `focus-visible:outline-hidden`), must not count as the
        // replacement focus style it is missing.
        const withoutMatch = around.replace(/(?<![\w:-])(?:[\w-]+:)*!?outline-(?:none|hidden|0)\b!?/g, "");
        // `focus:ring-0`, `focus:shadow-none` and friends remove the focus
        // indicator just like `outline-none` does, so they are not the
        // replacement focus style either (#398). Variants may stack before
        // the focus variant (`sm:focus:ring-0`), so those are stripped too.
        // `focus:border-none` removes the border like `focus:border-0` (#1104).
        const withoutRemovals = withoutMatch.replace(/(?<![\w:-])(?:[\w-]+:)*(?:focus|focus-visible):!?(?:ring-(?:0|transparent)|shadow-none|border-(?:transparent|0|none)|outline-0)\b!?/g, "")
          // A focus class that only sets z-index, ring offset, cursor or placeholder color draws nothing (#829).
          .replace(/(?<![\w:-])(?:[\w-]+:)*(?:focus|focus-visible):(?:-?z-|ring-offset-|cursor-|placeholder-)[^\s"'`]+/g, "");
        return /\b(?:focus|focus-visible|focus-within|group-focus-visible|peer-focus-visible):|data-\[(?:highlighted|selected|focus|focused)|aria-selected:|data-\[state=/.test(withoutRemovals);
      };
      // The last `<` before the match, walked forward as the matches ascend, and the tag it opens. A long call
      // or tag holding many matched strings is read once, not once per string (#738).
      let lt = -1;
      let nextLt = code.indexOf("<");
      let tag = null;
      // Tailwind's `outline-0` sets `outline-width: 0px`, which hides the ring
      // like `outline-none` does (#283).
      for (const m of matches(/["'`][^"'`\n]*\b(?:focus(?:-visible)?:)?outline-(?:none|hidden|0)\b[^"'`\n]*["'`]/, code)) {
        // Focus styles often sit in another string of the same cn(...) call,
        // but a replacement on a different element is not one (#398).
        // No distance cap: a long cn(...) call may start far before the matched string. A call closed before
        // the match is a separate call, so the end check keeps its classes out (#615).
        const call = callHolding(calls, m.index, callState);
        let kept;
        if (call) {
          if (call[2] === undefined) call[2] = keepsFocusStyle(code.slice(call[0], call[1]));
          kept = call[2];
        } else {
          while (nextLt !== -1 && nextLt < m.index) {
            lt = nextLt;
            nextLt = code.indexOf("<", lt + 1);
          }
          if (!tag || tag.at !== lt) {
            const name = lt === -1 ? null : /^<[A-Za-z][\w:.-]*/.exec(code.slice(lt, lt + 80));
            tag = { at: lt, close: name ? tagEnd(code, lt + name[0].length) : -1, kept: undefined };
          }
          if (tag.close > m.index) {
            if (tag.kept === undefined) tag.kept = keepsFocusStyle(code.slice(lt, tag.close + 1));
            kept = tag.kept;
          } else {
            kept = keepsFocusStyle(code.slice(Math.max(0, m.index - 400), m.index + m[0].length + 400));
          }
        }
        if (!kept) hits.push(m.index);
      }
      const removals = [];
      // `0\b` alone also matches the 0 of a decimal width (`outline: 0.125rem solid`,
      // a visible ring), so the width must be zero to its end (`0`, `0px`, `0.0rem`, `.0em`),
      // in any unit, with no dot, digit or letter after it (#359).
      for (const m of matches(/(?<![\w$-])(["']?)outline\1\s*:\s*(?:["'`]?none["'`]?|["'`]?(?:0+(?:\.0*)?|\.0+)(?:[a-z]+)?(?![\w.])["'`]?)/i, code)) removals.push(m.index);
      // The longhand: `outline-style: none` in CSS and `outlineStyle: "none"`
      // in a JS style object (#250) remove the focus outline just the same.
      for (const m of matches(/(?:(?<![\w-])outline-style|(?<![\w$])(["']?)outlineStyle\1)\s*:\s*["'`]?none\b["'`]?/i, code)) removals.push(m.index);
      // Setting the width to zero (`outline-width: 0` in CSS, `outlineWidth: 0`
      // in a JS style object, #263) hides the focus ring just the same.
      for (const m of matches(/(?:(?<![\w-])outline-width|(?<![\w$])(["']?)outlineWidth\1)\s*:\s*["'`]?(?:0+(?:\.0*)?|\.0+)(?:[a-z]+)?(?![\w.])["'`]?/i, code)) removals.push(m.index);
      // Chakra UI and Mantine accept outline="none" or outline={0} as JSX props.
      if (stack === "js" || stack === "web") {
        for (const m of matches(/(?<![\w-])(?:outline|outlineStyle)\s*=\s*(?:["']none["']|\{\s*["'`]none["'`]\s*\})|(?<![\w-])(?:outline|outlineWidth)\s*=\s*(?:["']0(?:px)?["']|\{\s*(?:0|["'`]0(?:px)?["'`])\s*\})/, code)) {
          removals.push(m.index);
        }
      }
      // A removal in a stylesheet rule is judged by that rule, not by the
      // file (#496): a focus rule may draw its own ring, and a :focus-visible
      // rule only covers the element it styles. A removal anywhere else
      // (a JS style object, a styled template) keeps the file-wide check.
      // So does a file that nests rules (SCSS, Less, CSS nesting), where a
      // rule's own selector does not say which element it styles.
      const sheets = stylesheets(code, stack);
      const cssRules = [];
      if (!sheets.some((sheet) => nestsRules(sheet.text))) {
        for (const sheet of sheets) {
          for (const r of styleRules(sheet.text)) {
            cssRules.push({ ...r, parts: splitCssValue(r.prelude, ","), body: sheet.text.slice(r.start, r.end), start: sheet.offset + r.start, end: sheet.offset + r.end });
          }
        }
      }
      const mixins = new Map();
      for (const r of cssRules) {
        const name = r.prelude.replace(/^@mixin\s+/, "").replace(/\s*\([\s\S]*$/, "").trim();
        if (!mixins.has(name)) mixins.set(name, r.body);
      }
      // Innermost rules do not overlap and come in source order, so the rule
      // around a removal is found by binary search, keeping a long sheet linear.
      const ruleAt = (at) => {
        let lo = 0;
        let hi = cssRules.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (cssRules[mid].start <= at) lo = mid + 1;
          else hi = mid;
        }
        const r = cssRules[lo - 1];
        return r && at < r.end ? r : undefined;
      };
      // An outline set again after the removal wins in every state, when it
      // names a style: `outline: 2px` alone resets the style to none.
      const restoresOutline = (at, end) => {
        const tail = code.slice(at + 1, end);
        const later = /\boutline\s*:\s*([^;]*)/i.exec(tail);
        if (later && /\b(?:solid|dashed|dotted|double|groove|ridge|inset|outset|auto)\b/i.test(later[1]) && !/^(?:0+(?:\.0*)?|\.0+)(?:[a-z]+)?(?![\w.])|\btransparent\b/i.test(later[1])) return true;
        const last = (re) => [...tail.matchAll(re)].pop();
        const style = last(/\boutline-style\s*:\s*([^;]*)/gi);
        if (!style || !/\b(?:solid|dashed|dotted|double|groove|ridge|inset|outset|auto)\b/i.test(style[1])) return false;
        const width = last(/\boutline-width\s*:\s*([^;]*)/gi);
        const zeroWidth = /outline\s*:\s*[0.]|outline-?width/iy;
        zeroWidth.lastIndex = at;
        if (width ? /^(?:0+(?:\.0*)?|\.0+)(?:[a-z]+)?(?![\w.])/.test(width[1].trim()) : zeroWidth.test(code)) return false;
        const color = last(/\boutline-color\s*:\s*([^;]*)/gi);
        if (color && /\btransparent\b/i.test(color[1])) return false;
        return true;
      };
      // A rule that only removes the outline does not provide a replacement
      // :focus-visible style for itself or another rule (#618).
      const unreplacedRemovalRules = new Set();
      for (const at of removals) {
        const rule = ruleAt(at);
        if (!rule) continue;
        if (rule.parts.every((s) => s.includes(":focus")) && drawsFocusIndicator(rule.body, mixins)) continue;
        if (restoresOutline(at, rule.end)) continue;
        unreplacedRemovalRules.add(rule);
      }
      // Each element a :focus-visible rule covers, with the conditions it needs.
      const visibleFor = new Map();
      for (const r of cssRules) {
        if (unreplacedRemovalRules.has(r)) continue;
        for (const s of r.parts) {
          if (!/(?<!:not\():focus-visible/.test(s)) continue;
          // `:focus-visible`, `*:focus-visible`, `body :focus-visible` and
          // `:where(:focus-visible)` style every element, `.nav :focus-visible`
          // only the elements inside `.nav`, `body:focus-visible` only the body.
          const target = focusTarget(s, true);
          const key = /^(?:(?:html|body|\*:root) )?\*$/.test(target) ? "*" : target;
          if (!visibleFor.has(key)) visibleFor.set(key, new Map());
          visibleFor.get(key).set(r.conditions.join("\n"), r.conditions);
        }
      }
      // A rule inside `@media print` does not cover a removal on screen.
      const covers = (key, rule) => visibleFor.has(key) && [...visibleFor.get(key).values()].some((conditions) => conditions.every((c) => rule.conditions.includes(c)));
      const fileHasFocusVisible = /focus-visible/.test(code);
      for (const at of removals) {
        const rule = ruleAt(at);
        if (!rule) {
          if (!fileHasFocusVisible) hits.push(at);
          continue;
        }
        // A ring or border drawn by a focus rule replaces the outline, and so
        // may a mixin it applies (`@include`, `@apply`, a Less `.ring()`). In a
        // rule for the resting state they are only the element's look.
        if (rule.parts.every((s) => s.includes(":focus")) && drawsFocusIndicator(rule.body, mixins)) continue;
        if (restoresOutline(at, rule.end)) continue;
        // Each selector of a list needs its own replacement; only `:not(:focus-visible)` exempts itself (#618).
        // So does the focus-visible polyfill's own rule, `.js-focus-visible :focus:not(.focus-visible)`
        // or `:not([data-focus-visible-added])`: the polyfill marks keyboard focus with that class or
        // attribute, and sets `.js-focus-visible` on the root only once it runs.
        const polyfilled = (s) =>
          /(?:\.js-focus-visible|\[data-js-focus-visible\])(?![\w-])/.test(s) &&
          /:not\((?:[^)]*,)?\s*(?:\.focus-visible(?![\w-])|\[data-focus-visible-added\])\s*(?:,[^)]*)?\)/.test(s);
        if (covers("*", rule) || rule.parts.every((s) => /:not\((?:[^)]*,)?\s*:focus-visible\s*(?:,[^)]*)?\)/.test(s) || polyfilled(s) || covers(focusTarget(s), rule))) continue;
        hits.push(at);
      }
      // A Tailwind v3 project keeps component classes in `@apply`, and the
      // at-rule removes the focus ring like the same classes in a class string
      // (issue #706). Each line is judged on its own, by the same rule.
      for (const m of applyDirectives(code, stack)) {
        const at = m[0].search(/\boutline-(?:none|hidden|0)\b/);
        if (at === -1) continue;
        const open = code.lastIndexOf("{", m.index);
        const close = code.indexOf("}", m.index);
        const sel = code.slice(code.lastIndexOf("}", open) + 1, open);
        const applied = [...code.slice(open + 1, close === -1 ? undefined : close).matchAll(/@apply\b([^;{}]*)/g)].map((a) => a[1]).join(" ");
        if (keepsFocusStyle(applied)) continue;
        if (/:focus/.test(sel) && /(?<![\w:-])(?:ring|border|shadow|outline)-(?!none\b|0\b|hidden\b|offset)/.test(applied)) continue;
        hits.push(m.index + at);
      }
      return hits;
    },
  },
  {
    id: "img-no-alt",
    family: "accessibility",
    severity: "noticeable",
    stacks: ["js", "web"],
    message: "Image without alt text.",
    fix: "Describe what the image shows, or use alt=\"\" for pure decoration.",
    find({ code: raw, stack, file }) {
      const code = lowerHtmlNames(raw, file);
      const hits = [];
      const evaluatesBraceAttrs = stack === "js" || /\.(?:svelte|astro)$/i.test(file || "");
      // Nuxt Image renders <NuxtImg> / <NuxtPicture>, also written kebab-case (#203).
      // Vuetify renders <v-img> / <VImg> as an <img> too (#229).
      // BootstrapVue and BootstrapVueNext render <b-img>, <b-img-lazy> and <BImg> as <img> (#1200).
      // Ionic renders <ion-img> / <IonImg> as an <img> too (#235).
      // Quasar renders <q-img> / <QImg> and Element Plus <el-image> / <ElImage> as <img> too (#249).
      // Astro renders <Picture> as an <img> too (#268).
      // So do Gatsby's <StaticImage> and <GatsbyImage> from gatsby-plugin-image (#285).
      // SvelteKit's <enhanced:img> from @sveltejs/enhanced-img renders an <img> too (#304).
      // Naive UI's <n-image> / <NImage> and Ant Design Vue's <a-image> / <AImage> render an <img> too (#325).
      // TDesign's <t-image> / <TImage> (#341) and Vant's <van-image> / <VanImage> (#340) render an
      // <img> too. shadcn/ui and Radix <AvatarImage> / <AvatarPrimitive.Image> / <Avatar.Image> (#400)
      // render a plain <img> too.
      // MUI's <CardMedia component="img"> renders a plain <img> too (#714).
      // <input type="image"> is an image submit button and needs alt the same way (#784).
      // next-cloudinary's <CldImage> and react-lazy-load-image-component's <LazyLoadImage> render an <img> too
      const budget = { spent: 0 };
      for (const m of matches(/<(?:img|enhanced:img|Image|Picture|NuxtImg|NuxtPicture|nuxt-img|nuxt-picture|v-img|VImg|b-img|b-img-lazy|BImg|ion-img|IonImg|q-img|QImg|el-image|ElImage|StaticImage|GatsbyImage|p-image|n-image|NImage|a-image|AImage|t-image|TImage|van-image|VanImage|amp-img|AmpImg|AvatarImage|AvatarPrimitive\.Image|Avatar\.Image|Avatar|CardMedia|CldImage|LazyLoadImage|input)(?=[\s/>])/, code)) {        if (budget.spent > SCAN_BUDGET) break;
        const end = budgetedTagEnd(code, m.index, budget);
        const tag = code.slice(m.index, end === -1 ? undefined : end);
        // React Native takes the picture in source= and its label in accessibilityLabel.
        // #1420: expo-image's Image takes the same source and accessibilityLabel
        const rnFile = /\breact-native\b|\bStyleSheet\.create\b|\bfrom\s+["']expo-image["']/.test(code);
        const rnSource = stack !== "web" && rnFile && /\ssource\s*=/.test(tag);
        if ((tag.startsWith("<Image") || tag.startsWith("<Picture")) && !/\ssrc\s*=/.test(tag) && !rnSource) continue;
        if (tag.startsWith("<Avatar.Image") && /\ssource\s*=/.test(tag) && !/\ssrc\s*=/.test(tag)) continue;
        // MUI's <Avatar src> is an image; <Avatar>AD</Avatar> is initials and draws no picture.
        if (tag.startsWith("<Avatar") && !tag.startsWith("<Avatar.") && !/\ssrc\s*=/.test(tag)) continue;
        if (tag.startsWith("<CardMedia") && !/\scomponent\s*=\s*(?:"img"|'img'|\{\s*["'`]img["'`]\s*\})/.test(tag)) continue;
        if (tag.startsWith("<input") && !/\stype\s*=\s*(?:"image"|'image'|\{\s*["'`]image["'`]\s*\}|image(?![\w-]))/i.test(tag)) continue;
        // React/JSX, Svelte, and Astro omit attributes whose brace expression is
        // `undefined`, so `alt={undefined}` renders an <img> with no alt attribute
        // at all (#975). Plain HTML treats unquoted `{undefined}` as literal text.
        const rawStripped = tag.replace(/=\s*(?:"[^"]*"|'[^']*')/g, '=""');
        const stripped = evaluatesBraceAttrs
          ? rawStripped.replace(/\salt\s*=\s*\{\s*undefined\s*\}(?=[\s/>]|$)/g, "")
          : rawStripped;
        let hasAltShorthand = false;
        let hasSpread = false;
        walkTag(tag, m[0].length, undefined, (open, close) => {
          const expression = tag.slice(open, close).trim();
          const before = tag.slice(0, open - 1).trimEnd();
          if (expression === "alt" && !before.endsWith("=")) hasAltShorthand = true;
          if (expression.startsWith("...")) hasSpread = true;
        });
        // alt={undefined}, alt={null} and an alt of only whitespace render as no alt at all.
        // Only JSX, Svelte and Astro evaluate a brace expression: in plain HTML alt={undefined}
        // is the literal text, and in Svelte a glued suffix (alt={undefined}Chart) makes a string.
        const altUndefined = (evaluatesBraceAttrs && /[\s:]alt\s*=\s*\{\s*(?:undefined|null|(["'`])\s+\1)\s*\}(?![\w])/.test(tag))
          || (stack === "web" && /\s(?:v-bind)?:alt\s*=\s*(?:"\s*(?:undefined|null)\s*"|'\s*(?:undefined|null)\s*')/.test(tag))
          || /[\s:]alt\s*=\s*["']\s+["']/.test(tag);
        const hasAlt = (!altUndefined && /[\s:\[.]alt\]?\s*=/.test(stripped))
          || hasAltShorthand
          || hasSpread
          || (stack === "web" && /\bv-bind\s*=\s*(?:"[^"]*\{\s*[^"]*\balt\s*(?::|[,}])[^"]*"|'[^']*\{\s*[^']*\balt\s*(?::|[,}])[^']*')/.test(tag))
          // A Vue v-bind of anything but an object literal (`imageAttrs`, `$attrs`, `props.image`) is a spread
          // that may carry alt, like JSX `{...imageAttrs}` (#830).
          || (stack === "web" && /(?<![\w:-])v-bind\s*=\s*(?:"\s*[^\s"{][^"]*"|'\s*[^\s'{][^']*')/.test(tag))
          || (stack === "web" && /\s:?alt(?=[\s/>]|$)/.test(stripped))
          || (rnSource && /\saccessibilityLabel\s*=/.test(tag))
          || avatarName(tag, code);
        // role="presentation" or role="none" is explicitly decorative (axe
        // image-alt agrees). Leading whitespace keeps data-role and a role=
        // buried inside another attribute value from counting; the value must
        // be a static string: quoted, unquoted HTML, or a JSX {"..."} /
        // {'...'} / {`...`} literal (#399).
        const roleAttr = /(?<=\s)role\s*=\s*("[^"]*"|'[^']*'|\{[^}]*\}|[^\s/>"'{=]+)/i.exec(tag);
        const decorative =
          roleAttr &&
          /^\s*(?:"\s*(?:presentation|none)\s*"|'\s*(?:presentation|none)\s*'|\{\s*["'`]\s*(?:presentation|none)\s*["'`]\s*\}|(?:presentation|none))\s*$/i.test(
            roleAttr[1],
          );
        // An image hidden from assistive tech on purpose is not missing alt.
        const hiddenFromAT =
          /\baccessible\s*=\s*\{\s*false\s*\}|\bimportantForAccessibility\s*=\s*["']no["']|\baccessibilityElementsHidden\b|\baccessibilityHidden\s*\(\s*true\s*\)/.test(tag);
        if (!hasAlt && !decorative && !(rnSource && hiddenFromAT) && !hasImageAriaAlternative(tag, m[0].length, stack)) hits.push(m.index);
      }
      return hits;
    },
  },
  {
    id: "placeholder-label",
    family: "accessibility",
    severity: "noticeable",
    stacks: ["js", "web"],
    message: "Input uses a placeholder as its only label.",
    fix: "Give the field a real label: wrap it in <label>, point a <label htmlFor> at its id, or add aria-label. Placeholders disappear while typing and are not read as labels.",
    find({ code: raw, file }) {
      const code = lowerHtmlNames(raw, file);
      // Angular binds the placeholder as [placeholder] or [attr.placeholder] (issue #710).
      const placeholderAttr = /(?:[\s:]placeholder|\[(?:attr\.)?placeholder\])\s*=/;
      // #1429: Mantine's TextInput, only from its import since React Native has a TextInput too
      const mantineText = [...matches(/import\s*\{([^{}]*)\}\s*from\s*["']@mantine\/core["']/, code)].some((m) => /\bTextInput\b/.test(m[1]));
      // MUI and Fluent UI's TextField and Vuetify's v-text-field render a bare <input> too
      // Element Plus, Quasar, Ant Design Vue, Naive UI and PrimeVue expose input components (issue #1765).
      const vueInputNames = "el-input|ElInput|q-input|QInput|a-input|AInput|n-input|NInput|InputText";
      const fieldNames = String.raw`input|textarea|Input|Textarea|Field(?:\.Input)?|FastField|NumberInput|PasswordInput|DateInput|TimeInput|Input\.(?:TextArea|Search)|TextareaAutosize|InputBase|OutlinedInput|FilledInput|InputTextarea|TextField|v-text-field|VTextField|${vueInputNames}${mantineText ? "|TextInput" : ""}`;
      // Ids a <label for/htmlFor> in this file points to (static strings only).
      const labelledBy = new Set();
      const attrValue = (v) => v.replace(/^[{"'\s]+|[}"'\s]+$/g, "");
      // A brace expression and a string literal are different ids even when the text matches:
      // htmlFor={emailId} names the variable, htmlFor="emailId" names that string.
      const labelKey = (v) => {
        // A brace-wrapped *string literal* is a literal id: htmlFor={"email"} is htmlFor="email".
        const literal = /^\{\s*(["'`])([^"'`]*)\1\s*\}$/.exec(v.trim());
        if (literal) return `lit:${literal[2]}`;
        return (/^\s*\{/.test(v) ? "expr:" : "lit:") + attrValue(v);
      };
      // shadcn/ui's <Label> renders a <label> (issue #495).
      // The UI kits' label components take the same htmlFor and render a real <label for>
      // (issue #1110): shadcn's <FieldLabel>, Chakra's <FormLabel>, MUI's <InputLabel>.
      // Ranges wrapped in a <label>...</label> (or <Label>...</Label>) pair, and htmlFor/for ids.
      // The opening tag is read to its real end, so `className={n < 1 ? ...}` does not cut it.
      const wrapped = [];
      for (const m of matches(/<([lL]abel|FieldLabel|FormLabel|InputLabel)(?=[\s/>])/, code)) {
        const tagClose = tagEnd(code, m.index + m[0].length);
        const openTag = code.slice(m.index, tagClose === -1 ? undefined : tagClose);
        const forAttr = /\s:?(?:htmlFor|for)\s*=\s*("[^"]+"|'[^']+'|\{[^{}]+\})/.exec(openTag);
        if (forAttr) labelledBy.add(labelKey(forAttr[1]));
        if (tagClose === -1 || code[tagClose - 1] === "/") continue;
        const close = code.indexOf(`</${m[1]}>`, tagClose + 1);
        if (close !== -1) wrapped.push([m.index, close]);
      }
      // Angular Material's <mat-form-field> wires a <mat-label> to the control
      // the same way (issue #563).
      const fieldBudget = { spent: 0 };
      for (const m of matches(/<(FormControl|FormItem|Field\.Root|mat-form-field)(?=[\s/>])/, code)) {
        if (fieldBudget.spent > SCAN_BUDGET) break;
        const tagClose = budgetedTagEnd(code, m.index + m[0].length, fieldBudget);
        if (tagClose === -1 || code[tagClose - 1] === "/") continue;
        let depth = 1;
        let close = -1;
        for (const t of matches(new RegExp(`<(/?)${m[1].replace(".", "\\.")}(?=[\\s/>])`), code.slice(tagClose))) {
          if (fieldBudget.spent > SCAN_BUDGET) break;
          if (t[1]) {
            if (--depth === 0) { close = tagClose + t.index; break; }
          } else {
            const end = budgetedTagEnd(code, tagClose + t.index + t[0].length, fieldBudget);
            if (end !== -1 && code[end - 1] !== "/") depth++;
          }
        }
        fieldBudget.spent += (close === -1 ? code.length : close) - tagClose;
        if (close === -1) continue;
        const body = code.slice(tagClose, close);
        if (!/<(?:FormLabel|Field\.Label|mat-label|InputLabel)(?=[\s/>])/.test(body)) continue;
        const fields = [...matches(new RegExp(`<(?:${fieldNames})(?=[\\s/>])`), body)].filter((f) => placeholderAttr.test(body.slice(f.index, tagEnd(body, f.index + f[0].length))));
        if (fields.length === 1) wrapped.push([m.index, close]);
      }
      // Ionic's older form labels a field with an <ion-label> in the same <ion-item> (issue #1199).
      for (const m of matches(/<(ion-item|IonItem)(?=[\s/>])/g, code)) {
        if (fieldBudget.spent > SCAN_BUDGET) break;
        const tagClose = budgetedTagEnd(code, m.index + m[0].length, fieldBudget);
        if (tagClose === -1 || code[tagClose - 1] === "/") continue;
        const close = code.indexOf(`</${m[1]}>`, tagClose + 1);
        fieldBudget.spent += close === -1 ? code.length : close - tagClose;
        if (close !== -1 && /<(?:ion-label|IonLabel)(?=[\s/>])/.test(code.slice(tagClose, close))) wrapped.push([m.index, close]);
      }
      // A form item that carries its label as a prop labels the field inside it: antd's
      // <Form.Item label="Email">, Element's <el-form-item label>, Ant Design Vue's
      // <a-form-item>, Naive UI's <n-form-item> and TDesign's <t-form-item> (issue #963).
      const formItems = /<(Form\.Item|FormItem|el-form-item|ElFormItem|a-form-item|AFormItem|n-form-item|NFormItem|t-form-item|TFormItem)(?=[\s/>])/g;
      // #1765: these value controls make a bound wrapper label ambiguous, but they
      // are not themselves placeholder-only text fields.
      const vueControls = String.raw`(?:el|a|n|t)-(?:select|date-picker|time-picker|input-number|cascader|switch|checkbox(?:-group)?|radio(?:-group)?|slider)|(?:El|A|N|T)(?:Select|DatePicker|TimePicker|InputNumber|Cascader|Switch|Checkbox(?:Group)?|Radio(?:Group)?|Slider)`;
      const boundFormFields = new RegExp(`<(?:${fieldNames}|select|${vueControls})(?=[\\s/>])`);
      const emptyLabel = /^(?:null|undefined|false|(["'`])\s*\1)$/;
      const hasLabelValue = (value, bound) => {
        const literal = /^(?:"([^"]*)"|'([^']*)')/.exec(value);
        const inner = (literal?.[1] ?? literal?.[2] ?? "").trim();
        return Boolean(value && (!literal || (inner && (!bound || !emptyLabel.test(inner)))));
      };
      for (const m of matches(formItems, code)) {
        if (fieldBudget.spent > SCAN_BUDGET) break;
        const tagClose = budgetedTagEnd(code, m.index + m[0].length, fieldBudget);
        if (tagClose === -1 || code[tagClose - 1] === "/") continue;
        const tag = code.slice(m.index, tagClose);
        // #1765: a Vue bound label is a prop too, but a quoted lookalike or empty value is not.
        const label = ownTagAttribute(tag, /(?<=\s)(v-bind:|:)?label\s*=\s*/);
        if (!label) continue;
        if (!hasLabelValue(tag.slice(label.index + label[0].length), label[1])) continue;
        const close = code.indexOf(`</${m[1]}>`, tagClose + 1);
        fieldBudget.spent += close === -1 ? code.length : close - tagClose;
        if (close === -1) continue;
        if (label[1]) {
          // A shared label for a group (or a nested form item) does not name each control.
          const body = code.slice(tagClose + 1, close);
          const fields = matches(boundFormFields, body);
          if (fields.next().done || !fields.next().done || !matches(formItems, body).next().done) continue;
        }
        wrapped.push([m.index, close]);
      }
      // #1765: Quasar renders a custom label only when its label-slot prop is enabled.
      // Look for a non-empty, direct label slot, not a nested component's slot.
      const staticallyHidden = (attrs) => {
        const own = ownTagAttributeScanner(attrs, 0);
        for (const m of matches(/(?<=\s)v-(?:if|show)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/, attrs)) {
          if (!own(m.index)) continue;
          const value = (m[1] ?? m[2] ?? m[3]).trim();
          if (value === "0" || emptyLabel.test(value)) return true;
        }
        return false;
      };
      const hasQuasarLabelSlot = (attrs, from, budget) => {
        const prop = ownTagAttribute(attrs, /(?<=\s)(v-bind:|:)?(?:label-slot|labelSlot)(?=[\s=/]|$)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/);
        if (!prop) return false;
        const value = (prop[2] ?? prop[3] ?? prop[4] ?? "").trim();
        if (prop[1] ? value !== "true" : value !== "" && value !== "label-slot") return false;
        const tags = /<(\/?)([A-Za-z][\w:.-]*)(?=[\s/>])/g;
        const open = [];
        let visibleFrom = -1;
        let hiddenDepth = -1;
        const visible = [];
        tags.lastIndex = from;
        for (let t; budget.spent <= SCAN_BUDGET && (t = tags.exec(code)); ) {
          const start = tags.lastIndex;
          const end = budgetedTagEnd(code, start, budget);
          budget.spent += start - from;
          if (end === -1 || budget.spent > SCAN_BUDGET) return false;
          from = tags.lastIndex = end + 1;
          if (t[1]) {
            if (open.pop() !== t[2]) return false;
            if (open.length === hiddenDepth) {
              visibleFrom = end + 1;
              hiddenDepth = -1;
            }
            if (visibleFrom !== -1 && !open.length) {
              visible.push(code.slice(visibleFrom, t.index));
              const body = visible.join(" ");
              return /\S/.test(shownText(body, budget)) || [...matches(/\{\{([\s\S]*?)\}\}/, body)].some((m) => {
                const expr = m[1].trim();
                return expr && !emptyLabel.test(expr);
              });
            }
          } else if (code[end - 1] !== "/" && !VOID_TAG.test(t[2])) {
            if (!open.length && t[2] === "template") {
              const slotAttrs = code.slice(start, end);
              if (ownTagAttribute(slotAttrs, /(?<=\s)(?:#|v-slot:)label(?=[\s=]|$)/) && !staticallyHidden(slotAttrs)) visibleFrom = end + 1;
            } else if (visibleFrom !== -1 && hiddenDepth === -1 && staticallyHidden(code.slice(start, end))) {
              // Do not count text or interpolations in a statically hidden subtree.
              visible.push(code.slice(visibleFrom, t.index));
              hiddenDepth = open.length;
            }
            open.push(t[2]);
          }
        }
        return false;
      };
      const hits = [];
      const budget = { spent: 0 };
      // Include Angular ARIA bindings (issue #638) and label props on UI components.
      const labelAttr = /(?:(?:v-bind:|:)?aria-label(?:ledby)?|\[attr\.aria-label(?:ledby)?\]|((?:v-bind:|:)?label))\s*=/y;
      // shadcn/ui's <Input> and <Textarea> render a bare <input>/<textarea> (issue #495).
      // Ionic 7+ inputs take a label prop, so a placeholder alone is the same tell (issue #1199).
      for (const m of matches(new RegExp(`<(?:${fieldNames}|IonInput|IonTextarea|ion-input|ion-textarea)(?=[\\s/>])`), code)) {
        if (budget.spent > SCAN_BUDGET) break;
        const end = budgetedTagEnd(code, m.index, budget);
        const tag = code.slice(m.index, end === -1 ? undefined : end);
        if (!placeholderAttr.test(tag)) continue;
        const component = m[0] !== "<input" && m[0] !== "<textarea";
        // #1765: Quasar supports a label prop; the other newly matched Vue inputs do not.
        const quasarInput = /^<(?:q-input|QInput)$/.test(m[0]);
        const usesLabelProp = component && !/^<(?:el-input|ElInput|a-input|AInput|n-input|NInput|InputText)$/.test(m[0]);
        let labelled = false;
        let previous = "";
        walkTag(tag, m[0].length, (i, quote) => {
          if (labelled || /\s/.test(tag[i])) return;
          const afterEquals = previous === "=";
          previous = tag[i];
          if (quote || afterEquals || !/\s/.test(tag[i - 1])) return;
          labelAttr.lastIndex = i;
          const attr = labelAttr.exec(tag);
          if (attr && (!attr[1] || (usesLabelProp &&
              (!quasarInput || hasLabelValue(tag.slice(i + attr[0].length).trimStart(), attr[1] !== "label"))))) labelled = true;
        });
        if (labelled) continue;
        if (quasarInput && end !== -1 && code[end - 1] !== "/" &&
            hasQuasarLabelSlot(tag.slice(m[0].length), end + 1, budget)) continue;
        // MUI hands the inner input its aria-label through inputProps or slotProps
        if (component && /["']aria-label(?:ledby)?["']\s*:/.test(tag)) {
          continue;
        }

        const type = /[\s:]type\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*"([^"]*)"\s*\}|\{\s*'([^']*)'\s*\})/.exec(tag);
        const typeVal = (type?.[1] ?? type?.[2] ?? type?.[3] ?? type?.[4] ?? "").toLowerCase();
        // Hidden and submit inputs need no label; a search input with
        // aria-label is already exempt above.
        if (typeVal === "hidden" || typeVal === "submit") continue;
        if (/\{\s*\.\.\./.test(tag)) continue;
        if (/\s\[(?:attr\.)?id\]\s*=/.test(tag)) continue;
        const id = /[\s:]id\s*=\s*("[^"]+"|'[^']+'|\{[^{}]+\})/.exec(tag);
        if (id && labelledBy.has(labelKey(id[1]))) continue;
        if (wrapped.some(([start, close]) => m.index > start && m.index < close)) continue;
        hits.push(m.index);
      }
      return hits;
    },
  },
  {
    id: "zoom-disabled",
    family: "accessibility",
    severity: "noticeable",
    stacks: ["js", "web", "css"],
    message: "Pinch zoom disabled by viewport settings, cancelled Safari gestures, or page-wide touch-action.",
    fix: "Remove maximum-scale and user-scalable from the viewport, don't cancel Safari's gesture events, and allow pinch-zoom in page-wide touch-action. If inputs zoom on focus in iOS, give them a 16px font size instead.",
    find({ code, stack }) {
      const hits = [];
      // Issue #1196: detect only static touch-action restrictions on page-wide selectors.
      for (const { text, offset } of stylesheets(code, stack)) {
        if (!/touch-action/i.test(text)) continue;
        const css = blankLiterals(blankComments(text, "css"), "css");
        for (const rule of styleRules(css, true)) {
          if (rule.parents.length || !splitCssValue(rule.prelude, ",").some((s) => /^(?:html|body|:root|\*)$/i.test(s))) continue;
          for (const [start, end] of rule.ranges) {
            const body = css.slice(start, end);
            for (const m of matches(/(^\s*|;\s*)touch-action\s*:\s*([^;!]+?)\s*(?:!\s*important\s*)?(?=;|$)/i, body)) {
              if (/^(?:none|pan-(?:x|left|right)(?:\s+pan-(?:y|up|down))?|pan-(?:y|up|down)(?:\s+pan-(?:x|left|right))?)$/i.test(m[2])) {
                hits.push(offset + start + m.index + m[1].length);
              }
            }
          }
        }
      }
      if (stack === "css") return hits;
      // Viewport keys and values ignore case, and browsers read user-scalable=false as no (issue #514).
      const viewport = matches(/(?<![\w-])(?:user-scalable\s*=\s*(?:no|false|0(?!\d))|maximum-scale\s*=\s*(?:1(?:\.0+)?|0(?:\.\d+)?|\.\d+)(?![\d.e]))/i, code);
      const props = matches(/(?<![\w$.])(["']?)userScalable\1\s*:\s*(?:false\b|0(?![\d.])|(["'])(?:no|false|0)\2)|(?<![\w$.])(["']?)maximumScale\3\s*:\s*(?:(?:1(?:\.0+)?|0(?:\.\d+)?|\.\d+)(?![\d.e])|(["'])(?:1(?:\.0+)?|0(?:\.\d+)?|\.\d+)\4)/i, code);
      // Safari on iOS ignores those viewport keys, so the copied way to stop pinch zoom is to cancel
      // its gesture events on the page: document.addEventListener("gesturestart", (e) => e.preventDefault())
      // (issue #1148). A listener that only watches the gesture leaves zoom alone.
      // The other copied snippet cancels touchmove while two fingers are down, behind a pinch check:
      // if (event.scale !== 1) event.preventDefault() or if (e.touches.length > 1) ... (issue #1318).
      // A touchmove listener that never cancels, or cancels without the check (a scroll lock), stays quiet.
      // The handler is read without string contents (a logged "e.preventDefault()" is not a call),
      // inline or as a function named in the same file: function stop(e) { e.preventDefault(); }.
      const gestures = [];
      const cancels = (text) => /\.\s*preventDefault\s*\(/.test(text);
      const pinches = (text) => {
        const check = /\.\s*(?:scale\s*(?:!==|!=|>)\s*1(?![\d.])|touches\s*\.\s*length\s*>\s*1(?!\d))/.exec(text);
        if (!check) return false;
        const cancel = /\.\s*preventDefault\s*\(/g;
        cancel.lastIndex = check.index + check[0].length;
        return cancel.test(text);
      };
      let executable;
      for (const m of matches(/(?<![\w$.])(?:document(?:\.(?:body|documentElement))?|window)\s*\.\s*addEventListener\s*\(\s*(["'`])(?:gesture(?:start|change|end)|touchmove)\1\s*,/, code)) {
        executable ??= blankLiterals(code, "js");
        const open = code.indexOf("(", m.index + m[0].indexOf("addEventListener"));
        const close = closeIndex(code, open, true);
        if (close < 0) continue;
        const call = executable.slice(open, close);
        const named = /^\s*([A-Za-z_$][\w$]*)\s*[,)]/.exec(executable.slice(m.index + m[0].length, close + 1));
        const handler = cancels(call) ? call : named ? handlerBody(executable, named[1]) : "";
        if ((/touchmove/.test(m[0]) ? pinches : cancels)(handler)) gestures.push(m);
      }
      return hits.concat([...viewport, ...props, ...gestures].map((m) => m.index)).sort((a, b) => a - b);
    },
  },
  {
    id: "oops-error",
    family: "copy",
    severity: "noticeable",
    stacks: null,
    message: "\"Oops\" or \"Something went wrong\": no cause, no next step.",
    fix: "Say what failed in the product's words and what the user can do: retry, check the connection, contact support.",
    find({ code, stack }) {
      const hits = [];
      const edge = (i) => /[<>"`{}]/.test(code[i]) || (code[i] === "'" && !proseApostrophe(code, i));
      const answered = /\b(?:check(?:ing)?|contact|reach out|reload|refresh|restart|reconnect|(?:sign|log) (?:back in|in again)|go back|your (?:changes|work|data|draft|files?|progress) (?:is|are|was|were|has|have|will)|nothing (?:was|is|has been) lost|because|server|connection|offline|network|internet|timed out|expired|maintenance)\b/i;
      // The same answer in the languages the dead-end lines are read in; \b does not sit
      // in front of an umlaut or an accent, so these carry no word boundary.
      const answeredOther = /revisa|inténtalo|intenta|recarga|neu lad|lade[^.]{0,20}\bneu\b|aktualisier|recharg|actualis|contacta|kontaktier|überprüf|versuch|vérifi|réessay|contactez|probeer (?:het )?opnieuw|spróbuj ponownie|tekrar dene|попробуйте|повторите|请重试|重试|检查|联系|再試行|確認|接続/i;
      // "There was a problem" and "Something odd happened" are the same dead end, but only as a
      // UI string: the lookbehind keeps a sentence in prose ("If there was a problem, we log it")
      // out of it.
      // Include "Something has gone wrong" and "Something's gone wrong" (#822), and one adverb
      // before "wrong": "went terribly wrong", "has gone very wrong" (#1188).
      // Dutch, Polish, Turkish and Russian too; \b does not know Cyrillic, so that one uses lookarounds (#1437).
      for (const m of matches(/\b(?:wh)?oops\b|something(?: went| has gone|['\u2019]s gone)(?: (?:very|so|[a-z]+ly))? wrong|\boh no\b|\buh[- ]?oh\b|\ban (?:unexpected |unknown )?error (?:has )?occurred\b|\balgo (?:sali[oó]|ha salido) mal\b|\bse ha producido un error\b|\betwas ist schief(?:ge)?laufen\b|\bein fehler ist aufgetreten\b|\balgo deu errado\b|\bqualcosa è andato storto\b|\bune erreur est survenue\b|\ber is iets misgegaan\b|\bcoś poszło nie tak\b|\bbir şeyler ters gitti\b|(?<![а-яё])что-то пошло не так(?![а-яё])|\bquelque chose s[’']est mal pass[ée](?![a-z])|出错了|发生错误(?!时)|出现了一个错误|エラーが発生しました|問題が発生しました|(?<=[>"'`{]\s{0,3})There(?: (?:was|has been)|['\u2019]s been) (?:a problem|an error)\b|(?<=[>"'`{]\s{0,3})Something odd happened\b/i, code)) {
        // Skip internal messages in log calls and error constructors.
        if (insideLogCall(code, m.index, stack)) continue;
        // "oops" glued to a path, file name, class name or selector is not shown text:
        // `/images/oops.svg`, `.oops-page`, `class="oops-page"` (#1107). A file extension is
        // lower case, so "Oops.Something broke." with no space after the dot is still text.
        if (/^(?:wh)?oops$/i.test(m[0])) {
          const after = code.slice(m.index + m[0].length, m.index + m[0].length + 2);
          if (/[/.-]/.test(code[m.index - 1] ?? "") || /^[/-]|^\.[a-z]/.test(after)) continue;
        }
        let start = m.index;
        while (start > 0 && m.index - start < 300 && !edge(start - 1)) start--;
        let end = m.index + m[0].length;
        while (end < code.length && end - m.index < 300 && !edge(end)) end++;
        const around = `${code.slice(start, m.index)} ${code.slice(m.index + m[0].length, end)}`;
        if (answered.test(around) || answeredOther.test(around)) continue;
        hits.push(m.index);
      }
      return hits;
    },
  },
  {
    id: "buzzword-copy",
    family: "copy",
    severity: "minor",
    stacks: null,
    message: "Marketing filler in the interface.",
    fix: "Say what the screen does in plain words, or delete the line.",
    find({ code }) {
      // game-changing and game-changers are as common as game-changer (#717). The plural needs
      // the hyphen or space, so the one-word "Gamechangers" stays a name.
      // unleash and elevate your are read in every form: unleashed, unleashing, elevating your (#785).
      // So are harness the power, streamline your, transform the way you and boost your
      // productivity: harnessing the power, streamlines your, boosted your productivity (#821).
      // blazing(ly) fast and lightning-fast too (#848).
      // next-gen and next-generation, but not "the next generation of" (#1425).
      // unlock (the full) potential and unlock the (full) power of, in every form, also when
      // JSX wraps the phrase across source lines (#1106).
      const re = /\bunlock(?:s|ed|ing)?\s+(?:(?:your|the)\s+(?:full\s+)?potential|the\s+(?:full\s+)?power\s+of\b)|\bseamless(?:ly)?\b|\beffortless(?:ly)?\b|\bsupercharg(?:e|es|ed|ing)\b|all in one place|\bnext[- ]level\b|\bnext[- ]gen(?:eration)?\b(?!\s+of\b)|\belevat(?:e|es|ed|ing) your\b|\bgame(?:[- ]?chang(?:er|ing)|[- ]changers)\b|\bbest[- ]in[- ]class\b|\bworld[- ]class\b|\bstate[- ]of[- ]the[- ]art\b|\bfuture[- ]proof\b|\bindustry[- ]leading\b|\bunparalleled\b|\brevolutioni[sz](?:e|es|ed|ing)\b|\brevolutionary\s+(?:platform|app|tool|tools?|experience|approach|solution|technology|product|way|new)\b|\bunleash(?:es|ed|ing)?\b|\bempower(?:s|ing)? you|\bstreamlin(?:e|es|ed|ing) your\b|\bcutting[- ]edge\b|\bharness(?:es|ed|ing)? the power\b|\bfast[- ]paced world\b|\bsay goodbye to\b|\ball[- ]in[- ]one\b|\bboost(?:s|ed|ing)? your productivity\b|\btransform(?:s|ed|ing)? the way you\b|\bblazing(?:ly)?[- ]fast\b|\blightning[- ]fast\b/i;
      const hits = [];
      for (const m of matches(re, code)) {
        // The line up to the match, at most 300 characters back.
        const back = code.slice(Math.max(0, m.index - 300), m.index);
        const before = back.slice(back.lastIndexOf("\n") + 1);
        const after = code.slice(m.index + m[0].length, m.index + m[0].length + 3);
        // A package name in a module string (`from "@unleash/..."`, `require("unleash-client")`, also
        // with the string on the next line), a name on an import line, or a name inside a multi-line
        // `import { ... }` clause is not copy.
        if (/\b(?:import|export)\b[^;"'`]*\bfrom\s*["'`][^"'`\n]*$/.test(back)) continue;
        if (/\b(?:import|require)\s*\(\s*["'`][^"'`\n]*$/.test(back)) continue;
        // a side-effect import: `import "unleash-client";`
        if (/(?:^|[\n;])\s*import\s+["'`][^"'`\n]*$/.test(back)) continue;
        if (/^\s*import\b[^"'`;]*$/.test(before)) continue;
        if (/(?:^|[\n;])\s*(?:import|export)\s+(?:type\s+)?(?:\w+\s*,\s*)?\{[^};`]*$/.test(code.slice(Math.max(0, m.index - 2000), m.index))) continue;
        // Nor is unleash used as code: `const unleash = ...`, `new Unleash(...)`,
        // `unleash.isEnabled(...)`, `{ unleash }`, `{ unleash: cfg }`.
        if (/^unleash(?:es|ed|ing)?$/i.test(m[0]) && /\b(?:const|let|var|new)\s+$/.test(before)) continue;
        if (/^all[- ]in[- ]one$/i.test(m[0]) && /^\s+(?:apps|tools|suites|platforms)\b/i.test(code.slice(m.index + m[0].length, m.index + m[0].length + 12))) continue;
        // An object key or destructured name needs a brace or a key colon, so `Dream, unleash, create.` is copy.
        if (/^unleash(?:es|ed|ing)?$/.test(m[0]) && (/^\.[A-Za-z_$]/.test(after) || (/\{[^{}]*$/.test(before) && /[{,]\s*$/.test(before) && /^\s*[:,}]/.test(after)))) continue;
        // A phrase without a space that sits inside a URL slug, a file path, a class
        // name, an i18n key or a CSS selector (`/images/seamless-bg.png`,
        // `.cutting-edge {`, `cutting-edge-banner`) is an identifier, not copy (#475,
        // #656). A leading `.` only makes it an identifier when a selector, a quoted
        // key or a declaration follows, and a dot after the phrase is an identifier only
        // before a lower-case name, so `Fast.Secure.Seamless.Simple.` stays copy.
        // Phrases with a space ("all in one", "say goodbye to") cannot sit inside an
        // identifier and are left alone.
        if (
          !/\s/.test(m[0]) &&
          (/[/\-_A-Za-z0-9]$/.test(before) ||
            /[_\d]|[a-z][A-Z]/.test(m[0]) ||
            (/\.$/.test(before) && (/^\s*(?:$|[{"'`)\]])/.test(after) || (/^[a-z]/.test(m[0]) && /^\s*[,:;]/.test(after)))) ||
            /^(?:[/\-_A-Za-z0-9]|\.[a-z_$0-9])/.test(after))
        ) continue;
        // A phrase inside a class value is an identifier, not copy (#1270 review), and it can
        // carry a space, which the check above does not cover.
        // Only a JSX/HTML attribute counts: `const className = "revolutionary platform"` is a
        // variable, and the phrase it holds is still copy (#1270 review).
        if (/<[^<>]*\sclass(?:Name)?\s*=\s*\{?\s*(?:"[^"]*|'[^']*|`[^`]*)$/.test(before)) continue;
        hits.push(m.index);
      }
      return hits;
    },
  },
  {
    id: "welcome-back",
    family: "copy",
    severity: "minor",
    stacks: null,
    message: "A greeting spending prime screen space.",
    fix: "Use that space for what a returning user came to do.",
    find({ code, file, stack }) {
      // Flag the greeting with or without "!": "Welcome back", "Welcome back,
      // Sarah", "Welcome back, {name}", "Welcome back!". Time-of-day greetings
      // ("Good morning", "Good afternoon", "Good evening", "Good ${timeOfDay}")
      // and "Welcome", "Hello", "Hi", "Hey" count too, but only with a name
      // after the comma, so a bare "Good morning" or "Hello world" stays quiet.
      // Without a comma, "Welcome", "Hello", "Hi" and "Hey" count only before
      // an interpolated name ("Hi {name}", "Hey ${name}", "Hello \(name)",
      // "Hi $name"), so "Hi there" and "Hi Sarah" stay quiet (#568). The
      // comma branch only accepts a name (one or two words, or a {expression},
      // ${expression}, Swift \(expression), Kotlin or Dart $name, or an
      // Android %1$s placeholder), so prose after the comma ("Welcome back, we have
      // updated the team page.") stays quiet. The greeting must start at a
      // word boundary, so "hi" inside "Sushi" or "Delhi" ("Sushi, Sam",
      // "Delhi, Sarah") stays quiet. The lookahead is the guard
      // against prose: the greeting must end at punctuation, a string/JSX
      // boundary (including a closing backtick), or the end of the line, so
      // "Welcome back to the team page" stays quiet. A trailing emoji
      // ("Hello, {name} 👋"), including a skin-tone modifier ("👋🏽"), is
      // allowed before that boundary.
      // The name may also be an ERB or EJS output tag, or a name in any
      // script: a letter class that reads only A-Z leaves "Welcome back,
      // José" and "Welcome back, 田中" quiet.
      // "Nice to see you again" stands alone like "Welcome back"; "Nice to see you" needs a name (#1430).
      // A name wrapped in one inline element ("Welcome back, <strong>{name}</strong>",
      // "<b>{{ name }}</b>", #828) is allowed right after the comma.
      const hits = [];
      const prefixPattern = /\b(?:welcome back|(?:nice|good) to see you(?: again)?|welcome|good (?:morning|afternoon|evening)|good \$\{\w+\}|(?:hello|hi|hey|hola|ciao|salut)(?:\s+there)?|bienvenido(?:\s+de\s+nuevo|\s+a\s+casa)?|bem-vindo de volta|bentornato)\s*,\s*$/iu;
      const wrappedEndBoundary = /^(?:\s*[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]+)?\s*(?:[!?.]|["'`}]|<|$)/iu;
      let greetingCode;
      // Canonicalize supported opening tags after a greeting comma using the quote- and
      // expression-aware tag walker. This keeps the existing matcher offsets stable (#828).
      for (const tag of matches(/<(strong|b|em|span)(?=[\s/>])/giu, code)) {
        const rangeStart = Math.max(0, tag.index - 200);
        const prefix = code.slice(rangeStart, tag.index);
        if (!prefixPattern.test(prefix)) continue;
        const tagEndIndex = walkTag(code, tag.index + tag[0].length);
        if (tagEndIndex === -1 || /\/\s*$/.test(code.slice(tag.index + tag[0].length, tagEndIndex))) continue;
        greetingCode ??= code.split("");
        const canonical = `<${tag[1]}>`;
        for (let i = tag.index; i <= tagEndIndex; i++) {
          const replacement = canonical[i - tag.index];
          greetingCode[i] = replacement ?? (code[i] === "\n" ? "\n" : " ");
        }
      }
      const matchCode = greetingCode ? greetingCode.join("") : code;
      const welcomeMatches = [...matches(/\b(?:(?:welcome back|(?:nice|good) to see you again)\s*(?:,\s*(?:<(?:strong|b|em|span)(?=[\s/>])[^>\n]*>\s*)?(?:\$?\{[^}\n]{0,200}\}|\\\((?:[^()\n]|\([^()\n]*\))*\)|\$[A-Za-z_]\w*|%(?:\d+\$)?[sd@]|<%[=-][^%\n]*%>|\p{L}[\p{L}\p{M}'’\-]*(?:\s+\p{L}[\p{L}\p{M}'’\-]*)?))?|(?:welcome|(?:nice|good) to see you|good (?:morning|afternoon|evening)|good \$\{\w+\}|(?:hello|hi|hey|hola|ciao|salut)(?:\s+there)?|bienvenido(?:\s+de\s+nuevo|\s+a\s+casa)?|bem-vindo de volta|bentornato)\s*,\s*(?:<(?:strong|b|em|span)(?=[\s/>])[^>\n]*>\s*)?(?:\$?\{[^}\n]{0,200}\}|\\\((?:[^()\n]|\([^()\n]*\))*\)|\$[A-Za-z_]\w*|%(?:\d+\$)?[sd@]|<%[=-][^%\n]*%>|\p{L}[\p{L}\p{M}'’\-]*(?:\s+\p{L}[\p{L}\p{M}'’\-]*)?)|(?:welcome back|welcome|hello|hi|hey|good (?:morning|afternoon|evening)|good \$\{\w+\}|bienvenido(?:\s+de\s+nuevo|\s+a\s+casa)?)\s+(?:\$?\{[^}\n]{0,200}\}|\\\((?:[^()\n]|\([^()\n]*\))*\)|\$[A-Za-z_]\w*|%(?:\d+\$)?[sd@]|<%[=-][^%\n]*%>))(?=(?:\s*[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]+)?\s*(?:[!?.]|["'`}]|<|$))/iu, matchCode)];
      // A comma-ending string literal concatenated with a variable/member name is
      // equivalent to an interpolated greeting; string literals after `+` are not names.
      const concatenatedNamePattern = /(["'])((?:welcome back|(?:nice|good) to see you(?: again)?|welcome|good (?:morning|afternoon|evening)|hello|hi|hey|hola|ciao|salut|bienvenido(?:\s+de\s+nuevo|\s+a\s+casa)?|bem-vindo de volta|bentornato)\s*,)\s*\1[ \t]*\+[ \t]*([A-Za-z_$][\w$]*(?:(?:\?\.|\.)[A-Za-z_$][\w$]*)*)(?=[ \t]*(?:\+[ \t]*["'][!?.,;:]+["']|[;),}\]]|[!?.]|\r?\n|$))/giu;
      for (const concat of matches(concatenatedNamePattern, code)) {
        const candidate = [`${concat[2]} ${concat[3]}`];
        candidate.index = concat.index + 1;
        welcomeMatches.push(candidate);
      }
      for (const m of welcomeMatches) {
        // "World", "there", "everyone" and "all" after the comma are not names,
        // and neither is a self-introduction ("Hi, I'm ...", "Hi, I am ...") (#474).
        const commaGreeting = /^(?:welcome back|(?:nice|good) to see you(?: again)?|welcome|good (?:morning|afternoon|evening)|good \$\{\w+\}|(?:hello|hi|hey|hola|ciao|salut)(?:\s+there)?|bienvenido(?:\s+de\s+nuevo|\s+a\s+casa)?|bem-vindo de volta|bentornato)\s*,/i.test(m[0]);
        const comma = commaGreeting ? m[0].indexOf(",") : -1;
        if (comma !== -1) {
          const originalMatch = code.slice(m.index, m.index + m[0].length);
          const commaText = originalMatch.slice(comma + 1);
          const openingTag = /^\s*<(strong|b|em|span)(?=[\s/>])/iu.exec(commaText);
          let after = commaText.trim();
          if (/^\s*<(?!%)/.test(commaText) && !openingTag) continue;
          if (openingTag) {
            const tagStart = m.index + comma + 1 + openingTag[0].indexOf("<");
            const tagEndIndex = walkTag(code, tagStart);
            if (tagEndIndex === -1 || /\/\s*$/.test(code.slice(tagStart, tagEndIndex))) continue;
            after = code.slice(tagEndIndex + 1, m.index + m[0].length).trim();
            const matchEnd = m.index + m[0].length;
            const closingPattern = new RegExp(`</${openingTag[1]}\\s*>`, "giu");
            closingPattern.lastIndex = matchEnd;
            const closingTag = closingPattern.exec(code);
            if (!closingTag || !/^[\s!?.}\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]*$/u.test(code.slice(matchEnd, closingTag.index))) continue;
            if (!wrappedEndBoundary.test(code.slice(closingTag.index + closingTag[0].length))) continue;
          }
          if (/^I(?:['’]m| am)\b/i.test(after)) continue;
          // Spanish prose after the comma is not a name either (#1259 review).
          if (/^(?:soy|somos|inicia|inicie|entra|entre|accede|acceda)\b/i.test(after)) continue;
          // A name in any script, so "Mundó" with a combining accent still compares as a word
          // (#1259 review).
          const word = /^\p{L}[\p{L}\p{M}'’\-]*/u.exec(after);
          // "world" and its Spanish counterpart are not addressees (#1259 review).
          // The comparison strips the accents, so "Mundó" and "World́" are still the same non-person
          // word as their plain spellings (#1259 review).
          const base = word && word[0].normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
          if (base && ["world", "there", "everyone", "all", "mundo", "ca", "come", "tutti", "ragazzi", "tout", "ola"].includes(base)) continue;
        }
        // In ERB, `<%-` is a trimmed control tag.
        if (m[0].includes("<%-") && !/\.ejs$/i.test(file)) continue;
        // A greeting inside a log call is not shown to a returning user (#474).
        if (insideLogCall(code, m.index, stack)) continue;
        if (insideCodeSample(code, m.index)) continue;
        hits.push(m.index);
      }
      return hits;
    },
  },
  {
    id: "vague-button",
    family: "copy",
    severity: "minor",
    stacks: null,
    message: "Button label that does not say what happens.",
    fix: "Use a verb and an object: \"Save address\", \"Send invoice\", \"Book table\".",
    find({ code }) {
      // headerLabel.text = "Submit" and Compose's Text(text = "Submit") are plain
      // text, so an assignment counts only on a button (issue #619).
      // A UIKit label set through a UIButton.Configuration counts too: the button's
      // `configuration?.title` and a variable declared from `UIButton.Configuration.<style>()`
      // in the same file (issue #846), or from the short form once the type is written:
      // `var config: UIButton.Configuration = .filled()` (issue #855).
      const configVars = new Set([...code.matchAll(/\b(?:let|var)\s+(\w+)[^=\n]*=\s*UIButton\.Configuration\.\w+\s*\(/g)].map((c) => c[1]));
      // The type may be optional or implicitly unwrapped: the `?` / `!` sits between the
      // type and the `=` (issue #979).
      for (const c of code.matchAll(/\b(?:let|var)\s+(\w+)\s*:\s*UIButton\.Configuration[?!]?\s*=\s*\.\w+\s*\(/g)) configVars.add(c[1]);
      const hits = [...matches(/(?:title|label|text)\s*[=:]\s*(?:\{\s*)?(["'`])(?:Submit|Click here|Tap here)\1/i, code)]
        .filter((m) => {
          const before = code.slice(Math.max(0, m.index - 80), m.index);
          const receiver = /(\w+)\s*[?!]*\s*\.\s*$/.exec(before);
          if (receiver) {
            if (receiver[1] === "configuration") {
              const owner = /(\w+)\s*[?!]*\s*\.\s*configuration\s*[?!]*\s*\.\s*$/.exec(before);
              if (owner) return /(?:button|btn)$/i.test(owner[1]);
              return configVars.has(receiver[1]);
            }
            return /(?:button|btn)$/i.test(receiver[1]) || configVars.has(receiver[1]);
          }
          // title on an HTML element is a tooltip, not the label (issue #779)
          if (/^title\s*=/i.test(m[0]) && /\s$/.test(before) && /^<[a-z][a-z\d]*(?![\w.:-])/.test(ownerTag(code, m.index) ?? "")) return false;
          return !/\b(?:Text|Label)\s*\(\s*$/.test(before);
        })
        .map((m) => m.index);
      // Element text counts only inside a button or link, so a "Submit" page
      // heading or a <Text> outside a button stays quiet (issue #501), as the
      // native branches below already do.
      // The button tags are read once, front to back, with a stack of open elements
      // per tag name (issue #614). An opening tag counts from its ">", and a closing
      // tag ends the innermost open one of the same name, so a nested
      // <Pressable>...</Pressable> does not close the outer one. The text match starts
      // at a ">", which may end a closing tag, so that tag is read before the label.
      // This walk has its own budget, so unclosed tags here cannot stop the
      // <input> and native branches below.
      const tagBudget = { spent: 0 };
      // A trailing arrow (→ › » &rarr; &raquo;) or "!" still ends the label, as in the
      // "Learn more" branch (issue #824): "Submit →" says no more than "Submit" (#1187).
      const labels = [...matches(/>\s*(?:\{\s*(["'`])\s*(?:Submit|Click here|Tap here)(?:\s*(?:→|›|»|&rarr;|&raquo;|!))?\s*\1\s*\}|(?:Submit|Click here|Tap here)(?:\s*(?:→|›|»|&rarr;|&raquo;|!))?)\s*</i, code)];
      if (labels.length) {
        // Nuxt's <NuxtLink> / <nuxt-link> counts like <RouterLink> (issue #1102).
        const buttonTag = /<(\/?)(a|button|Link|NavLink|RouterLink|router-link|NuxtLink|nuxt-link|Pressable|Touchable\w*|[A-Za-z][\w.:-]*?(?:button|btn))(?=[\s/>])/gi;
        const events = [];
        let readTo = code.length;
        for (const t of matches(buttonTag, code)) {
          if (tagBudget.spent > SCAN_BUDGET) {
            readTo = t.index;
            break;
          }
          const name = t[2].toLowerCase();
          if (t[1]) {
            events.push({ at: t.index + t[0].length, name, open: false });
            continue;
          }
          const close = budgetedTagEnd(code, t.index + t[0].length, tagBudget);
          if (close === -1 || code[close - 1] === "/") continue;
          // A <link> is never a button, but it still nests with a <Link>.
          events.push({ at: close, name, open: true, button: t[2] !== "link" });
        }
        events.sort((a, b) => a.at - b.at);
        const open = new Map();
        let openButtons = 0;
        let next = 0;
        for (const m of labels) {
          if (m.index >= readTo) break;
          for (; next < events.length && events[next].at <= m.index; next++) {
            const e = events[next];
            const stack = open.get(e.name) ?? open.set(e.name, []).get(e.name);
            if (e.open) {
              stack.push(e.button);
              if (e.button) openButtons++;
            } else if (stack.length && stack.pop()) {
              openButtons--;
            }
          }
          if (openButtons > 0) hits.push(m.index);
        }
      }
      // An <input type="submit|button"> carries its label in value=. The tag is read to
      // its real end, so `onClick={() => go()}` or `disabled={n > 0}` does not cut it, and
      // other attributes' quoted values (`title="type=submit"`) are left out.
      const budget = { spent: 0 };
      for (const m of matches(/<input\b/i, code)) {
        if (budget.spent > SCAN_BUDGET) break;
        const end = budgetedTagEnd(code, m.index + m[0].length, budget);
        const raw = code.slice(m.index, end === -1 ? undefined : end);
        // Quoted text is cut before the attributes are read, so a placeholder that says
        // "value" is not one, and a placeholder holding "{...props}" is not a spread.
        const bare = raw.replace(/"[^"]*"|'[^']*'/g, '""');
        const tag = raw
          .replace(/(?<![\w-])(?!type\b|value\b)[\w:@.-]+\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");
        // A whole static type counts, not the first literal in an expression:
        // `type={"submit" === mode ? "submit" : "button"}` may render a blank button.
        const type = /(?<![\w-])type\s*=\s*(?:"(submit|button)"|'(submit|button)'|(submit|button)|\{\s*(?:"(submit|button)"|'(submit|button)'|`(submit|button)`)\s*\})(?![\w-])/i.exec(tag);
        const typeValue = type ? (type[1] ?? type[2] ?? type[3] ?? type[4] ?? type[5] ?? type[6]) : null;
        if (
          typeValue &&
          /(?<![\w-])value\s*=\s*(?:\{\s*(["'`])(?:Submit|Click here|Tap here)\1\s*\}|(["'])(?:Submit|Click here|Tap here)\2|Submit(?=\s|\/?$))/i.test(tag)
        ) {
          hits.push(m.index);
          continue;
        }
        // With no value at all, the browser draws its own "Submit" label, which is the
        // same vague button as value="Submit" (issue #709). A value that is written or
        // bound, Svelte's {value} shorthand, a spread or a v-bind object that may carry
        // one, and type="button" (drawn blank) are not this element's default label.
        const suppliesValue =
          /(?<![\w-])(?:\[(?:attr\.)?value\]|v-bind:value|:value|value|\{value\})(?=[\s=/>]|$)/i.test(bare) ||
          /(?<![\w-])v-bind(?=\s*=)/i.test(bare);
        if (typeValue && /^submit$/i.test(typeValue) && !suppliesValue && !/\{\s*\.\.\./.test(bare)) {
          hits.push(m.index);
        }
      }
      // Native buttons: the label only counts inside a button call, so a
      // bare Text("Submit") used as a heading or field label stays quiet.
      // Button("Submit") { save() } or Button { save() } label: { Text("Submit") } (Swift),
      // Button(onClick = {}) { Text("Submit") } (Compose trailing lambda), ElevatedButton(...,
      // child: Text("Submit")) (Flutter). Only the first argument or a
      // Text(...)/Label(...) label counts, so a vague string in the action code does not.
      const isVagueText = (s) => /^(?:submit|click here|tap here)$/i.test(s);
      const hasVagueLabel = (slice) => {
        const first = /^\(\s*["']([^"']+)["']/.exec(slice);
        if (first && isVagueText(first[1])) return true;
        for (const t of matches(/\b(?:Text|Label)\s*\(\s*(?:text\s*=\s*)?["']([^"']+)["']/, slice)) {
          if (isVagueText(t[1])) return true;
        }
        return false;
      };
      // CupertinoButton, FilledTonalButton and named constructors such as
      // ElevatedButton.icon are buttons too (#471).
      // Compose and Flutter extended floating action buttons carry text (issue #622).
      const nativeButton = /\b(?:(ExtendedFloatingActionButton|FloatingActionButton\.extended)|(?:ElevatedButton|TextButton|OutlinedButton|FilledTonalButton|FilledButton|CupertinoButton|Button)(?:\.\w+)?)\s*\(/;
      const flutterLabel = /\s*label\s*:\s*/y;
      const composeText = /\s*text\s*=\s*/y;
      for (const m of matches(nativeButton, code)) {
        if (budget.spent > SCAN_BUDGET) break;
        const open = m.index + m[0].length - 1;
        const argsEnd = closeOf(code, open);
        const lambda = /^\s*\{/.exec(code.slice(argsEnd));
        const end = lambda ? closeOf(code, argsEnd + lambda[0].length - 1) : argsEnd;
        budget.spent += end - m.index;
        if (m[1]) {
          const label = m[1] === "FloatingActionButton.extended"
            ? namedCallArgument(code, open + 1, argsEnd - 1, flutterLabel)
            : namedCallArgument(code, open + 1, argsEnd - 1, composeText) || code.slice(argsEnd, end);
          if (hasVagueLabel(label)) hits.push(m.index);
          continue;
        }
        const trailingLabel = /^\s*label\s*:\s*\{/.exec(code.slice(end));
        if (trailingLabel) {
          const labelOpen = end + trailingLabel[0].length - 1;
          const labelEnd = closeOf(code, labelOpen);
          if (hasVagueLabel(code.slice(labelOpen, labelEnd))) hits.push(m.index);
        } else if (hasVagueLabel(code.slice(open, end))) {
          hits.push(m.index);
        }
      }
      // SwiftUI multiple-trailing-closure form: Button { save() } label: { Text("Submit") }.
      for (const m of matches(/\bButton\s*\{/, code)) {
        if (budget.spent > SCAN_BUDGET) break;
        const actionOpen = m.index + m[0].length - 1;
        const actionEnd = closeOf(code, actionOpen);
        budget.spent += actionEnd - m.index;
        const trailingLabel = /^\s*label\s*:\s*\{/.exec(code.slice(actionEnd));
        if (!trailingLabel) continue;
        const labelOpen = actionEnd + trailingLabel[0].length - 1;
        const labelEnd = closeOf(code, labelOpen);
        if (hasVagueLabel(code.slice(labelOpen, labelEnd))) hits.push(m.index);
      }
      // UIKit (#567): button.setTitle("Submit", for: .normal) is only ever a
      // button title. As with Button("..."), only a whole vague string counts,
      // so "Submit order", NSLocalizedString(...) or a variable stays quiet.
      for (const m of matches(/\bsetTitle\s*\(\s*"([^"\\]*)"\s*,\s*for\s*:/, code)) {
        if (isVagueText(m[1])) hits.push(m.index);
      }
      // Repeated vague link labels (issue #407): a row of "Learn more" /
      // "Read more" links says nothing about where each one goes (WCAG 2.4.4,
      // Link Purpose). One on its own under a clear heading is fine, so the
      // whole family is counted per file and every occurrence is flagged only
      // when the family appears 2 or more times. A link whose
      // aria-label/aria-labelledby gives the real purpose, or whose label is
      // followed by visually hidden text (Learn more<span className="sr-only">
      // about sync</span>), does not count and is never flagged.
      const vagueLabels = [];
      // Link tags, closing tags and hidden-text classes are read once and followed
      // alongside the labels, so many labels in one link do not each re-read it
      // (issue #614).
      // Nuxt's <NuxtLink> / <nuxt-link> renders an <a> like <RouterLink> (issue #1102).
      const linkTags = [...matches(/<(a|button|Link|NavLink|RouterLink|router-link|NuxtLink|nuxt-link)(?=[\s/>])/gi, code)];
      const closeTags = [...matches(/<\/(?:a|button|Link|NavLink|RouterLink|router-link|NuxtLink|nuxt-link)\b/i, code)];
      const fullCloseTags = [...matches(/<\/(?:a|button|Link|NavLink|RouterLink|router-link|NuxtLink|nuxt-link)\s*>/i, code)];
      const hiddenText = /(?:class|className)\s*=\s*(?:"[^"]*|'[^']*|\{[^}]*)?(?:sr-only|visually-hidden)/y;
      const hiddenOpen = /(?:class|className)\s*=\s*(["'{])?/y;
      const classAt = [...matches(/class/, code)].map((c) => c.index);
      let nextClass = 0;
      const linkBudget = { spent: 0 };
      let nextLink = 0;
      let enclosing = null;
      let enclosingEnd = null;
      let enclosingLabelled = false;
      let nextClose = 0;
      let lastClose = null;
      let nextFullClose = 0;
      let hiddenEnd = -1;
      let hiddenFrom = -1;
      // A trailing arrow (→ › » &rarr; &raquo;) still ends the label (issue #824).
      for (const m of matches(/>\s*(Learn more|Read more|See more|Details|More)\s*(?:(?:→|›|»|&rarr;|&raquo;)\s*)?</gi, code)) {
        if (linkBudget.spent > SCAN_BUDGET) break;
        // The nearest enclosing <a> or <button> opening tag: either the tag
        // whose closing ">" this match starts at, or an outer link/button
        // when the label sits in a nested element.
        for (; nextLink < linkTags.length && linkTags[nextLink].index + linkTags[nextLink][0].length <= m.index; nextLink++) {
          enclosing = linkTags[nextLink];
          enclosingEnd = null;
        }
        if (!enclosing) continue;
        if (enclosingEnd === null) {
          // Read once per tag, however many labels it holds.
          enclosingEnd = budgetedTagEnd(code, enclosing.index + enclosing[0].length, linkBudget);
          const tag = code.slice(enclosing.index, enclosingEnd === -1 ? undefined : enclosingEnd + 1);
          enclosingLabelled = /[\s:]aria-label\s*=|[\s:]aria-labelledby\s*=/.test(tag);
        }
        // A </a> or </button> between the tag and the label means it is
        // not the enclosing element after all.
        for (; nextClose < closeTags.length && closeTags[nextClose].index + closeTags[nextClose][0].length <= m.index; nextClose++) {
          lastClose = closeTags[nextClose];
        }
        if (enclosingEnd !== -1 && lastClose && lastClose.index >= enclosingEnd) continue;
        if (enclosingLabelled) continue;
        // Visually hidden text after the label gives the link its purpose.
        // Read up to the enclosing link/button's close tag, so hidden text in a
        // following sibling element does not exempt the link.
        const labelEnd = m.index + m[0].length - 1;
        while (nextFullClose < fullCloseTags.length && fullCloseTags[nextFullClose].index < labelEnd) nextFullClose++;
        if (nextFullClose === fullCloseTags.length) {
          if (/(?:class|className)\s*=\s*(?:"[^"]*|'[^']*|\{[^}]*)?(?:sr-only|visually-hidden)/.test(code.slice(labelEnd, labelEnd + 200))) continue;
        } else {
          // Every label before one close tag shares the same tail end, so find once
          // the last place hidden text starts before it. A label is exempt when
          // that place is after the label.
          const end = fullCloseTags[nextFullClose].index;
          if (end !== hiddenEnd) {
            hiddenEnd = end;
            hiddenFrom = -1;
            const text = code.slice(0, end);
            while (nextClass < classAt.length && classAt[nextClass] < labelEnd) nextClass++;
            for (let i = nextClass; i < classAt.length && classAt[i] < end; i++) {
              const x = classAt[i];
              // Charge what the match reads: up to the closing quote or brace.
              hiddenOpen.lastIndex = x;
              const open = hiddenOpen.exec(text);
              if (!open) continue;
              const stop = open[1] ? text.indexOf(open[1] === "{" ? "}" : open[1], hiddenOpen.lastIndex) : hiddenOpen.lastIndex;
              linkBudget.spent += (stop === -1 ? end : stop) - x + 1;
              if (linkBudget.spent > SCAN_BUDGET) break;
              hiddenText.lastIndex = x;
              if (hiddenText.test(text)) hiddenFrom = x;
            }
            if (linkBudget.spent > SCAN_BUDGET) break;
          }
          if (hiddenFrom >= labelEnd) continue;
        }
        vagueLabels.push(m.index);
      }
      // The same row on native screens: SwiftUI's Button("Learn more") and Compose's
      // Text("Learn more"), where the label is a string argument rather than node text
      // (#985, #986). The family is counted per file like the web labels.
      for (const m of matches(/\bButton\s*\(\s*"(Learn more|Read more|See more|Details|More)"|\bText\s*\(\s*"(Learn more|Read more|See more|Details|More)"\s*\)/gi, code)) {
        const label = m[1] ?? m[2];
        // An aria-label or a trailing sr-only text next to the call still gives the purpose.
        const around = code.slice(Math.max(0, m.index - 200), m.index + m[0].length + 200);
        if (/aria-label|accessibilityLabel|contentDescription|sr-only|visually-hidden/.test(around)) continue;
        if (label) vagueLabels.push(m.index);
      }
      if (vagueLabels.length >= 2) hits.push(...vagueLabels);
      return hits;
    },
  },
  {
    id: "invented-stat",
    family: "truthfulness",
    severity: "minor",
    stacks: ["swift", "kotlin", "dart", "js", "web", "xml"],
    message: "Hard-coded statistic in the interface.",
    fix: "Compute it from real data, or mark it as placeholder content. Stat tiles with invented numbers mislead users.",
    find({ code, stack }) {
      // A number with %, k, M, B or + shown as text: JSX text, Text("..."), or a
      // value/stat field in a data literal. Widths and other style values are not text.
      // Issue #641: allow currency prefixes ($, €, £, or escaped \$ in Kotlin/Dart).
      // Issue #825: B for billions counts like M ("1.2B", "$4.5B", "10B+").
      // Issue #826: a falling delta starts with a hyphen or the minus sign U+2212.
      // A ratio in a tile is the same stat: "1 in 3", "3 of 5".
      const stat = String.raw`(?:(?:[$€£]|\\\$|[+\-−↑↓])?\d{1,3}(?:[.,]\d{1,3})*\s*(?:%|[kKM]\+?|\+)|(?:(?:[$€£]|\\\$)\d{1,3}(?:[.,]\d{1,3})*|\d{1,3}(?:[.,]\d{1,3})+)\s*B\+?|\d{1,3}\s*B\+|\d{1,3}\s+in\s+\d{1,3})`;
      // Issue #586: in Android XML only android:text is shown text; a >98%< match
      // would also read strings.xml values, and tools:text is preview-only.
      if (stack === "xml") {
        const xmlRe = new RegExp(String.raw`\bandroid:text\s*=\s*["']${stat}["']`, "g");
        return [...matches(xmlRe, code)].map((m) => m.index);
      }
      // A UIKit or View-based Android screen shows its stat through a label's
      // text, like statLabel.text = "12K", which no other branch reads.
      const re = new RegExp(
        String.raw`>\s*${stat}\s*<|\bText\(\s*(?:text\s*=\s*)?["']${stat}["']|(?<![\w$-])(["']?)(?:value|stat|metric|count|total|number|figure)\1\s*:\s*(["'\`])${stat}\2|\.text\s*=\s*["']${stat}["']`,
        "g",
      );
      const hits = [];
      for (const m of matches(re, code)) {
        if (m[0][0] === ">") {
          const open = code.lastIndexOf("<", m.index);
          if (
            open !== -1 &&
            /^<\s*(?:option|button)(?=[\s/>])/i.test(code.slice(open, m.index + 1)) &&
            walkTag(code, open + 1) === m.index
          ) {
            continue;
          }
        }
        hits.push(m.index);
      }
      // The same keys written as a JSX prop on a stat component: <StatCard value="12K" />,
      // <Metric value="$2.5M" /> (#1190). Only a tag named for a stat counts, so a progress
      // bar or an <input value="50%"> stays quiet, and value={stats.users} is data.
      // "Stat" must not run on into another word (Status, State).
      if (stack === "js" || stack === "web") {
        const prop = new RegExp(
          String.raw`(?<![\w-])(?:value|stat|metric|count|total|number|figure)\s*=\s*(?:"${stat}"|'${stat}'|\{\s*(["'\`])${stat}\1\s*\})`,
          "g",
        );
        for (const m of matches(prop, code)) {
          const owner = ownerTag(code, m.index);
          const name = /^<([\w.:-]+)/.exec(owner ?? "")?.[1];
          if (!name || !/Stat(?![a-rt-z])|Metric|Kpi|KPI|Counter/.test(name.split(".").pop())) continue;
          // The match must be one of the tag's own attributes. ownerTag blanks the {...} values
          // of other props, so text inside one (title={`value="12K"`}) reads as spaces there.
          const start = code.lastIndexOf(`<${name}`, m.index);
          const key = /^\w+/.exec(m[0])[0];
          if (owner.slice(m.index - start, m.index - start + key.length) === key) hits.push(m.index);
        }
      }
      return hits;
    },
  },
  {
    id: "hover-no-focus",
    family: "accessibility",
    severity: "minor",
    stacks: ["web", "css"],
    message: "A control is styled on hover and nothing in this file styles focus (first one in this file).",
    fix: "Give every control you style on :hover a :focus-visible style in the palette, shown at once. If a shared stylesheet already draws focus for these controls, add hover-no-focus to ignoreRules.",
    find({ code, stack }) {
      const sheets = stylesheets(code, stack);
      if (!sheets.length || sheets.some((s) => /:focus(?:-visible|-within)?(?![\w-])/.test(s.text))) return [];
      // "tab" counts only as its own word, so table and stable stay quiet; camelCase is split below (issue #1029).
      const control = /(?:^|[\s>+~,(])(?:a|button|input|select|textarea|summary)(?![\w-])|\[role\s*=\s*["']?(?:button|link|tab|menuitem)|\.[\w-]*(?:btn|button|link|nav|menu|cta)[\w-]*/i;
      const tabClass = /\.[\w-]*(?<![a-z])(?:tabs?|tablist|tabbar)(?![a-z])/i;
      const words = (s) => s.replace(/([a-z])([A-Z])/g, "$1-$2").replace(/([A-Z])(?=[A-Z](?!s(?![a-z]))[a-z])/g, "$1-");
      for (const sheet of sheets) {
        for (const rule of styleRules(sheet.text)) {
          // Skip the expansion when no selector in the nesting chain
          // mentions :hover: expansion only substitutes and concatenates
          // those preludes, so the resolved selector cannot contain it
          // either, and expanding nested comma lists can blow up
          // exponentially (issue #1180).
          if (![rule.prelude, ...(rule.parents || [])].some((prelude) => /:hover(?![\w-])/.test(prelude))) continue;
          // A nested `&:hover` is read with its parent selector, so
          // `.btn { &:hover { ... } }` names the control (issue #1150).
          const selector = nestedSelector(rule);
          if (!/:hover(?![\w-])/.test(selector) || !(control.test(selector) || tabClass.test(words(selector)))) continue;
          // opacity and background-image are common control hovers too (issue #1201).
          if (!/(?:^|[;\s])(?:color|background(?:-color|-image)?|opacity|border(?:-[a-z-]+)?|text-decoration(?:-[a-z-]+)?|box-shadow|outline(?:-[a-z-]+)?|fill|stroke|filter)\s*:/.test(sheet.text.slice(rule.start, rule.end))) continue;
          // The :hover may live in an enclosing rule rather than the
          // leaf, so report the innermost prelude that mentions it
          // (issue #1180): the leaf's own line when it carries the
          // hover, otherwise the hover ancestor's line.
          const leafAt = sheet.text.lastIndexOf(rule.prelude, rule.start);
          const chain = [{ at: leafAt, text: rule.prelude }];
          for (let i = (rule.parents || []).length - 1; i >= 0; i--) {
            chain.push({ at: (rule.parentAt || [])[i], text: rule.parents[i] });
          }
          const hover = chain.find((p) => /:hover(?![\w-])/.test(p.text));
          const at = hover && hover.at !== undefined && hover.at !== -1 ? hover.at : leafAt;
          return [sheet.offset + (at === -1 ? rule.start : at)];
        }
      }
      return [];
    },
  },
  {
    id: "accent-word",
    family: "looks-generated",
    severity: "minor",
    stacks: ["js", "web"],
    message: "One word or phrase in a heading set apart by color, italics, or a highlight: the generated headline.",
    fix: "Set the whole heading one way. If a phrase matters, give it its own line or its own size, or say it in the sentence under the heading.",
    find({ code: raw, file }) {
      const code = lowerHtmlNames(raw, file);
      const hits = [];
      // Arbitrary colors: hex, color functions, color: and var(--x), and v4's text-(--x) (issue #1028).
      const colorClass = /(?:^|[\s"'`{])(?:[\w-]+:)*(?:text-(?!(?:xs|sm|base|lg|xl|[2-9]xl|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|inherit|current|transparent)\b)[a-z]+(?:-\d{2,3})?(?:\/\d+)?|text-(?:\[(?:#[\da-f]{3,8}|color:[^\]\s]+|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\([^\]\s]*\)|var\(--[^\]\s]*\))\]|\((?:color:)?--[\w-]+\))(?:\/\d+)?|bg-[a-z]+-\d{2,3}|italic|underline|font-serif|accent|highlight|brand|primary|colored)(?![\w-])/i;
      // MUI writes the heading level in a prop: <Typography variant="h1"> is the page's h1
      // (issue #1365), and body1 or h4 to h6 are not this heading.
      // Mantine's <Title> is an h1 unless its order names 4 to 6 (issue #1414).
      for (const m of matches(/<(h[1-3]|Heading|Typography|Title)(?=[\s>])/i, code)) {
        // Chakra UI's <Heading> is a heading unless its `as` names h4 to h6 (issue #1194).
        if (/^(?:heading|title)$/i.test(m[1]) && m[1] !== "Heading" && m[1] !== "Title") continue;
        const open = tagEnd(code, m.index + 1);
        if (open === -1) break;
        if (m[1] === "Typography") {
          const level = (prop) => {
            const v = ownTagAttribute(code.slice(m.index, open), new RegExp(String.raw`\s${prop}\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*(["'\`])([^"'\`]*)\3\s*\})`));
            return Boolean(v) && /^h[1-3]$/i.test(v[1] ?? v[2] ?? v[4]);
          };
          if (!level("variant") && !level("component")) continue;
        }
        if(m[1] === "Title") {
          const order = ownTagAttribute(code.slice(m.index, open), /\sorder\s*=\s*(?:"(\d)"|'(\d)'|\{\s*(\d)\s*\})/);
          if(order && !/^[1-3]$/.test(order[1] ?? order[2] ?? order[3])) {
            continue;
          }
        }

        if (m[1] === "Heading") {
          const as = ownTagAttribute(code.slice(m.index, open), /\sas\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*(["'`])([^"'`]*)\3\s*\})/);
          if (as && /^h[4-6]$/.test(as[1] ?? as[2] ?? as[4])) continue;
        }
        const close = code.slice(open, open + 800).search(new RegExp(`</${m[1]}\\s*>`, "i"));
        if (close === -1) continue;
        const inner = code.slice(open + 1, open + close);
        const accents = [];
        // Chakra UI's <Text as="span" color="..."> is a colored span; any other <Text> is not (issue #1194).
        // Its opening tag is read as a tag (a comparison in color={...} does not end it), and `as` and
        // `color` must be its own props, not text inside another attribute value.
        for (const t of matches(/<Text(?=[\s>])/, inner)) {
          const end = tagEnd(inner, t.index + 1);
          if (end === -1 || inner[end - 1] === "/") continue;
          const close = inner.indexOf("</Text>", end);
          if (close === -1) continue;
          const text = inner.slice(end + 1, close);
          if (/[<>{}]/.test(text) || !/\p{L}{2}/u.test(text) || text.trim().split(/\s+/).length > 6) continue;
          const attrs = inner.slice(t.index + 5, end);
          // Mantine writes it <Text span c="blue"> (issue #1414)
          const asSpan = ownTagAttribute(attrs, /\sas\s*=\s*(?:"span"|'span'|\{\s*(["'`])span\1\s*\})|\sspan(?=\s|\/|$|\s*=\s*\{\s*true\s*\})/);
          if (asSpan && ownTagAttribute(attrs, /\s(?:color|c)\s*=/)) {
            accents.push(Object.assign([inner.slice(t.index, close + 7), "Text", attrs, text], { index: t.index }));
          }
        }
        // MUI's <Box component="span" color="primary.main"> is the same colored span (issue #1365).
        for (const t of matches(/<[A-Z][\w.]*(?=[\s>])/, inner)) {
          const name = /^([A-Z][\w.]*)/.exec(inner.slice(t.index + 1))[1];
          const end = tagEnd(inner, t.index + 1);
          if (end === -1 || inner[end - 1] === "/") continue;
          const endTag = inner.indexOf(`</${name}>`, end);
          if (endTag === -1) continue;
          const text = inner.slice(end + 1, endTag);
          if (/[<>{}]/.test(text) || !/\p{L}{2}/u.test(text) || text.trim().split(/\s+/).length > 6) continue;
          const attrs = inner.slice(t.index + name.length + 1, end);
          const asSpan = ownTagAttribute(attrs, /\scomponent\s*=\s*(?:"span"|'span'|\{\s*(["'`])span\1\s*\})/);
          if (asSpan && (ownTagAttribute(attrs, /\s(?:color|c)\s*=/) || ownTagAttribute(attrs, /\ssx\s*=\s*\{\s*\{[^{}]*(?<![\w-])color\s*:/))) {
            accents.push(Object.assign([inner.slice(t.index, endTag + name.length + 3), name, attrs, text], { index: t.index }));
          }
        }
        for (const c of matches(/<(span|em|i|strong|b|mark|u)\b([^<>]*)>([^<>{}]*)<\/\1\s*>/i, inner)) {
          const [, tag, attrs, text] = c;
          if (!/\p{L}{2}/u.test(text) || text.trim().split(/\s+/).length > 6) continue;
          // A class, not an attribute name such as data-sr-only="false".
          if (/(?:\bbg-clip-text|\btext-transparent|\bsr-only|\bnot-italic)\b(?!\s*=)/.test(attrs)) continue;
          const lower = tag.toLowerCase();
          // The tag's own class attribute in any case (ClAsS=), not data-class= or another name.
          const classes = /(?<![\w-])(?:class|className)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{)/i.exec(attrs);
          // A CSS module member names the same class: className={styles.accent},
          // className={styles["accent"]} or Vue's :class="$style.accent" (issue #1152).
          // Only the tag's own className / :class attribute counts, not data-className or
          // text inside another attribute, and static classes are kept next to the member.
          const ownAttr = ownTagAttributeScanner(attrs, 0);
          const moduleClass = [...matches(/(?<=\s)(?:className\s*=\s*\{|:class\s*=\s*["'])\s*(?:\$style|\w*[sS]tyles|classes|css|cls|s)\s*(?:\.\s*([\w$]+)|\[\s*["'`]([\w-]+)["'`]\s*\])\s*(?:\}|["'])/, attrs)]
            .find((m) => ownAttr(m.index));
          let staticClass = classes ? (classes[1] ?? classes[2] ?? "") : "";
          if(classes && classes[1] === undefined && classes[2] === undefined) {
            const braceAt = classes.index + classes[0].length - 1;
            const end = closeIndex(attrs, braceAt);
            const expr = attrs.slice(braceAt + 1, end === -1 ? attrs.length : end - 1);
            staticClass = [...expr.matchAll(/(["'])([^"']*)\1|`([^`]*)`/g)]
              .map((s) => s[2] ?? s[3].replace(/\$\{[^}]*\}/g, " "))
              .join(" ");
          }
          const classText = moduleClass ? `${staticClass} ${moduleClass[1] ?? moduleClass[2]}` : staticClass;
          const styled = /\bstyle\s*=\s*(?:["'][^"']*\bcolor\s*:|\{\{[^}]*\bcolor\s*:)/i.test(attrs);
          if (lower === "em" || lower === "i" || lower === "mark" || lower === "u" || styled || colorClass.test(` ${classText}`)) accents.push(c);
        }
        if (!accents.length || accents.length > 2) continue;
        accents.sort((a, b) => a.index - b.index);
        let rest = inner;
        for (const a of accents) rest = rest.replace(a[0], " ");
        if (!/\p{L}{2}/u.test(rest.replace(/<[^<>]*>/g, " ").replace(/\{[^{}]*\}/g, " "))) continue;
        hits.push(open + 1 + accents[0].index);
      }
      return hits;
    },
  },
  {
    id: "template-punctuation",
    family: "looks-generated",
    severity: "minor",
    stacks: ["js", "web"],
    message: "Meta joined with middle dots, or an arrow glued to the end of a link or button label.",
    fix: "Put each piece of meta on its own line, in its own column, or after a label. Let the label say where it goes, without the arrow.",
    find({ code, stack, file }) {
      const hits = [];
      const dot = "(?:[\\u00b7\\u2022]|&middot;|&#183;|&#xb7;|&bull;|&#8226;)";
      // A piece can be an expression, like {post.date} or {{ post.date }} (issue #1101).
      const expr = "\\{{1,2}[^<>{}\\n]{1,60}\\}{1,2}";
      const part = `(?:[^<>"'\`{}\\n\\u00b7\\u2022&]|${expr})`;
      const piece = `${part}{1,40}`;
      // The dot can sit alone in a span, so screen readers skip it (issue #1195).
      // The span's tag is read through quoted attributes (title="a > b"), and any run of
      // whitespace may follow it.
      const spanOpen = `<span\\b(?:[^<>"']|"[^"]*"|'[^']*')*>`;
      const sep = `(?:\\s${dot}\\s|\\s{0,20}${spanOpen}\\s*${dot}\\s*</span>\\s{0,20})`;
      for (const m of matches(new RegExp(`(?:[\\p{L}\\p{N}]${piece}?|${expr}${part}{0,40}?)${sep}${piece}${sep}(?:[\\p{L}\\p{N}]|${expr})`, "u"), code)) hits.push(m.index);
      const arrow = "(?:\\u2192|->|-&gt;|&rarr;|&#8594;|&#x2192;|\\u00bb|&raquo;|\\u2197|&nearr;|\\u203a|&rsaquo;|\\u279c)";
      // A non-breaking space written as a reference (&nbsp; &#160; &#xa0;) glues the arrow
      // too (issue #1153). The letters of such a reference are not a label: when the match
      // starts inside a reference, the label must still render something besides spaces.
      const space = "(?:\\s|&nbsp;|&#160;|&#[xX]0*[aA]0;)";
      const spaceRef = /&(?:nbsp|#160|#[xX]0*[aA]0);/g;
      const gluedEnd = new RegExp(`${space}${arrow}\\s*</`, "u");
      for (const m of matches(new RegExp(`\\p{L}[^<>{}\\n]{0,60}?${space}${arrow}\\s*</(?:${ARROW_LABEL_TAGS.join("|")})\\s*>`, "u"), code)) {
        const ref = /&[#\dA-Za-z]{0,10}$/.exec(code.slice(Math.max(0, m.index - 11), m.index));
        if (ref) {
          const label = (ref[0] + m[0].slice(0, m[0].search(gluedEnd))).replace(spaceRef, "");
          if (!/[^\s;]/.test(label)) continue;
        }
        hits.push(m.index);
      }
      // The arrow alone in its own span after the label, like Tailwind UI's (issue #1027).
      hits.push(...trailingArrowSpans(code, stack, file, arrow));
      // The same arrow drawn by an icon component after the label text: Read the docs <ArrowRight />.
      // An icon-only button, a direction word (Next, Continue) and an outward arrow (ArrowUpRight)
      // for an external link stay quiet.
      const arrowIcon = "(?:[A-Z][a-z]{0,3}(?:Outline|Mini|Solid)?)?(?:ArrowRight|ArrowForward|ArrowNarrowRight|ArrowLongRight|ArrowSmallRight|ArrowSmRight|ChevronRight|MoveRight|CaretRight)(?:Icon|Outline|Outlined|Rounded|Sharp|Line|Fill|Bold|Alt|Mini|Solid)?";
      const iconAfterLabel = new RegExp(`>([^<>{}]*?)(?:</span\\s*>)?\\s*<(?:\\w+\\.)?${arrowIcon}(?=[\\s/>])[^<>]*/>\\s*</(?:${ARROW_LABEL_TAGS.join("|")})\\s*>`, "u");
      for (const m of new RegExp(arrowIcon).test(code) ? matches(iconAfterLabel, code) : []) {
        const label = m[1].trim();
        if (!/\p{L}/u.test(label) || /^(?:next|continue|forward|go|older|newer|more|see all|view all)$/i.test(label)) continue;
        hits.push(m.index + 1 + m[1].search(/\p{L}/u));
      }
      for (const m of matches(new RegExp(`["'\`]\\p{L}[^"'\`\\n<>]{0,40}\\s(?:\\u2192|\\u00bb)["'\`]`, "u"), code)) hits.push(m.index);
      return hits;
    },
  },
  {
    id: "placeholder-content",
    family: "truthfulness",
    severity: "noticeable",
    message: "Placeholder people or content: a random-avatar service, a placeholder image, Lorem ipsum, John Doe, Acme, or 123,456.",
    fix: "Use the real person, picture, or number, or mark the slot as a placeholder for the owner to fill. Never put a made-up face beside a quote.",
    find({ code }) {
      const hits = [];
      const inPlaceholder = (index) => {
        // #1418: only the last 300 characters of the line, so a long line with many hits is not quadratic
        const tail = code.slice(Math.max(0, index - 300), index);
        const before = tail.slice(tail.lastIndexOf("\n") + 1);
        // Vue and Angular bindings wrap a string literal in an attribute quote.
        return /placeholder\w*\s*[=:]\s*\{?\s*["'`][^"'`\n]*$/i.test(before) ||
          /(?:^|\s)(?::placeholder|v-bind:placeholder|\[(?:attr\.)?placeholder\])\s*=\s*(?:"\s*'[^"'\n]*|'\s*"[^"'\n]*)$/i.test(before) ||
          // Flutter hintText, SwiftUI TextField and SecureField titles and prompt: Text(...), Compose placeholder = { Text(...) } (#1151).
          /(?:\bhintText\s*:|\b(?:TextField|SecureField)\(|\bprompt\s*:\s*Text\(|\bplaceholder\s*=\s*\{\s*Text\((?:\s*text\s*=)?)\s*["'][^"'\n]*$/.test(before);
      };
      const sources = [
        /\b(?:i\.)?pravatar\.cc\b|\brandomuser\.me\/api\/portraits\b|\bthispersondoesnotexist\.com\b|\bxsgames\.co\/randomusers\b|\bavatar\.iran\.liara\.run\b|\bui-avatars\.com\b|\bdicebear\.com\b|\brobohash\.org\b|\bboringavatars\.com\b|\bmultiavatar\.com\b|\bavatar\.vercel\.sh\b|\bfakeimg\.pl\b|\blorempixel\.com\b|\bplaceimg\.com\b|\bplacehold\.it\b|\bsource\.unsplash\.com\b|\bplacecage\.com\b|\bstevensegallery\.com\b|\bgenerated\.photos\b|\bfakestoreapi\.com\b|\b(?:via\.)?placeholder\.com\b|\bplacehold\.co\b|\bdummyimage\.com\b|\bplacekitten\.com\b|\bpicsum\.photos\b|\bloremflickr\.com\b|\blorem\.space\b|\bplacebeard\.it\b|\bplacebear\.com\b|\bbaconmockup\.com\b|\bplacedog\.net\b|\bplace\.dog\b|\blorem ipsum\b/i,
        /\b(?:John|Jane) Doe\b|(?<![\w-])Acme\s(?:Inc|Corp|Corporation|Co|Ltd|LLC)\b|(?<![\w.,])\$?(?:123,456|1,234,567)(?![\d,])/,
        // Tailwind UI (Tailwind Plus) sample logos: made-up companies and the "Your Company" mark (#1191).
        // The host must be the URL's authority: `//` starts the URL (after a scheme, a quote, a
        // paren or a space), so neither a look-alike such as my-tailwindui.com nor a `//` deeper
        // in another URL's path counts. A port may follow the host.
        /(?:(?<![\w.+-])[a-z][\w.+-]*:|(?<![^\s"'`(=]))\/\/(?:www\.)?(?:tailwindui\.com(?::\d+)?|tailwindcss\.com(?::\d+)?\/plus-assets)\/(?:[^\s"'`<>?#/]*\/)*?img\/logos\//i,
      ];
      for (const re of sources) {
        for (const m of matches(re, code)) {
          if (!inPlaceholder(m.index)) hits.push(m.index);
        }
      }
      // Only a literal image src is a shipped placeholder; a fallback can be intentional (#1031).
      const placeholderPath = String.raw`\/placeholder(?:\.svg|\.(?:png|jpe?g|webp)|-user\.(?:png|jpe?g|webp)|-logo\.(?:svg|png))(?:\?[^"'\s]*)?`;
      const placeholderSrc = new RegExp(String.raw`\ssrc\s*=\s*(?:\{\s*(["'])${placeholderPath}\1\s*\}|(["'])${placeholderPath}\2)`, "g");
      for (const tag of matches(/<(?:img|Image|AvatarImage)(?=[\s/>])/, code)) {
        const start = tag.index + tag[0].length;
        const end = tagEnd(code, start);
        if (end < 0) continue;
        const attrs = code.slice(start, end);
        const own = ownTagAttributeScanner(attrs, 0);
        for (const src of matches(placeholderSrc, attrs)) {
          if (own(src.index)) hits.push(start + src.index + 1);
        }
      }
      return hits;
    },
  },
  {
    id: "hidden-at-rest",
    family: "motion",
    severity: "noticeable",
    stacks: ["web", "css"],
    message: "Content hidden until a script adds a class. If the script fails or runs late, the page shows nothing there.",
    fix: "Make it visible by default. Hide it only under a class the script sets first (.js .reveal) or @media (scripting: enabled), animate from visible with @starting-style, or drop the reveal.",
    find({ code, stack }) {
      const hits = [];
      const hides = /(?:^|[;\s])(?:(opacity)\s*:\s*0(?:\.0*)?%?|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?=;|$)/i;
      const shows = /(?:^|[;\s])(?:opacity\s*:\s*(?:1(?:\.0*)?|100%)|visibility\s*:\s*visible)\s*(?:!important\s*)?(?=;|$)/i;
      const skip = /:(?:hover|focus|active|checked|disabled|empty|not|has|target|placeholder|invalid|focus-within|focus-visible|is|where)\b|::|\[(?:hidden|aria-|data-state|open|x-cloak)|(?:^|[\s.#])(?:html\.)?(?:js|has-js|js-enabled|no-js)(?![\w-])|-(?:enter|leave|appear|exit)(?:-from|-to|-active|-done)?(?![\w-])/i;
      // An overlay is meant to be hidden until it opens (issue #1099).
      const overlay = /(?<![a-z])(?:modal|dialog|toast|tooltip|popover|dropdown|drawer|offcanvas)s?(?![a-z])/i;
      const reveal = /\.[\w-]*(?:reveal|fade|animate|anim|in-?view|aos|on-?scroll|scroll-?in|slide-?(?:in|up)|stagger|observe|gsap)[\w-]*|\[data-(?:aos|animate|reveal|sal|scroll|anim|gsap)/i;
      const lastCompound = (sel) => sel.trim().split(/\s*[>+~]\s*|\s+/).pop();
      // Walks a selector suffix once, so repeated BEM alternatives cannot backtrack: each step
      // consumes one class, attribute selector or modifier and nothing is retried (#1209 review).
      const suffixOfClasses = (tail) => {
        let i = 0;
        while (i < tail.length) {
          if (tail[i] === ".") {
            const m = /^\.\w[\w-]*/.exec(tail.slice(i));
            if (!m) return false;
            i += m[0].length;
          } else if (tail[i] === "[") {
            const close = tail.indexOf("]", i);
            if (close === -1) return false;
            i = close + 1;
          } else if (tail.startsWith("--", i) || tail.startsWith("__", i)) {
            const m = /^(?:--|__)[\w-]+/.exec(tail.slice(i));
            if (!m) return false;
            i += m[0].length;
          } else return false;
        }
        return i > 0;
      };
      for (const sheet of stylesheets(code, stack)) {
        if (/@starting-style\b|animation-timeline\s*:/i.test(sheet.text)) continue;
        const rules = styleRules(sheet.text).map((r) => ({ ...r, body: sheet.text.slice(r.start, r.end) }));
        const shown = rules.filter((r) => shows.test(r.body)).flatMap((r) => splitCssValue(r.prelude, ",").map((s) => s.trim()));
        // A no-script override keeps the same selector visible without JavaScript (#1032).
        const noScript = rules.filter((r) => r.conditions.length === 1 && /^@media\s*\(\s*scripting\s*:\s*none\s*\)$/i.test(r.conditions[0]));
        const requiresScripting = (c) => /^@media\s+/i.test(c.trim())
          && splitCssValue(c.trim().replace(/^@media\s+/i, ""), ",").every((b) => !/\b(?:or|not)\b/i.test(b) && /\(\s*scripting\s*:\s*enabled\s*\)/i.test(b));
        for (const r of rules) {
          const hide = hides.exec(r.body);
          if (!hide || /(?:^|[;\s])animation(?:-name)?\s*:/i.test(r.body)) continue;
          if (r.conditions.some((c) => /prefers-reduced-motion\s*:\s*reduce|\bprint\b/i.test(c))) continue;
          if (r.conditions.some(requiresScripting)) continue;
          const hideOpacity = /(?:^|[;\s])opacity\s*:\s*0(?:\.0*)?%?\s*(!important\s*)?(?=;|$)/i.exec(r.body);
          const hideVis = /(?:^|[;\s])visibility\s*:\s*hidden\s*(!important\s*)?(?=;|$)/i.exec(r.body);
          const restoresAll = (body) => (!hideOpacity || (hideOpacity[1]
            ? /(?:^|[;\s])opacity\s*:\s*(?:1(?:\.0*)?|100%)\s*!important\s*(?=;|$)/i
            : /(?:^|[;\s])opacity\s*:\s*(?:1(?:\.0*)?|100%)\s*(?:!important\s*)?(?=;|$)/i).test(body))
            && (!hideVis || (hideVis[1]
              ? /(?:^|[;\s])visibility\s*:\s*visible\s*!important\s*(?=;|$)/i
              : /(?:^|[;\s])visibility\s*:\s*visible\s*(?:!important\s*)?(?=;|$)/i).test(body));
          const revealed = splitCssValue(r.prelude, ",").map((s) => s.trim()).some((s) => {
            if (!s || skip.test(s) || overlay.test(s)) return false;
            if (noScript.some((override) => override.start > r.start && restoresAll(override.body)
              && splitCssValue(override.prelude, ",").some((selector) => selector.trim() === s))) return false;
            const last = lastCompound(s);
            if (!reveal.test(last)) return false;
            // AOS pairs two different classes: .aos-init hides and .aos-animate shows.
            if (/\.aos-init\b/i.test(s) && shown.some((t) => /\.aos-animate\b/i.test(t))) return true;
            return shown.some((t) => {
              if (t === s) return false;
              const tLast = lastCompound(t);
              if (/\[aria-|:/.test(t.slice(0, t.length - tLast.length) + tLast.slice(last.length))) return false;
              // .reveal.is-visible, or a BEM modifier of the hidden class (.reveal--visible).
              if (tLast.startsWith(last) && suffixOfClasses(tLast.slice(last.length))) return true;
              // The reveal class written last (.is-visible.reveal).
              if (tLast.endsWith(last) && tLast.length > last.length) return true;
              return tLast === last && t.endsWith(s) && /\./.test(t.slice(0, t.length - s.length));
            });
          });
          if (revealed) hits.push(sheet.offset + r.start + hide.index + hide[0].length - hide[0].trimStart().length);
        }
      }
      return hits;
    },
  },
  {
    id: "animate-layout",
    family: "motion",
    severity: "minor",
    stacks: ["js", "web", "css"],
    message: "Width, height, position, or spacing animated. The browser lays out the page again on every frame.",
    fix: "Animate transform and opacity instead: scaleX for a progress bar, translate for a slide, grid-template-rows from 0fr to 1fr for an accordion.",
    find({ code, stack }) {
      const hits = [];
      // block-size and inline-size are the logical height and width (#1197).
      const layout = /(?<![\w-])(?:width|height|block-size|inline-size|top|left|right|bottom|margin(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?|padding(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?|inset(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?|gap|grid-template-(?:rows|columns))(?![\w-])/;
      const rowValues = [
        ...[...matches(/(?<![\w-])grid-template-rows\s*:\s*([^;{}"'`<>\]\n]*)/i, code)].map((m) => m[1]),
        ...[...matches(/(?<![\w-])grid-rows-(\[[^\]\s"'`]*\]|[^\s"'`]+)/, code)].map((m) => m[1].replace(/^\[(.*)\]$/, "$1")),
        ...[...matches(/\bgridTemplateRows\s*[:=]\s*([^,;}\n]*)/, code)].flatMap((m) => {
          const literals = [...m[1].matchAll(/(["'`])([^"'`]*)\1/g)].map((l) => l[2]);
          return literals.length ? literals : [m[1]];
        }),
      ].map((v) => v.trim());
      const accordion = rowValues.includes("0fr") && rowValues.every((v) => /^[01]fr(?:\s*!important)?$/i.test(v));
      const moves = (list) => layout.test(accordion ? list.replace(/(?<![\w-])grid-template-rows(?![\w-])/gi, "") : list);
      for (const m of matches(/(?<![\w-])transition(?:-property)?\s*:\s*([^;{}"'`<>\n]*)/, code)) {
        if (moves(m[1])) hits.push(m.index);
      }
      if (stack === "js" || stack === "web") {
        for (const m of matches(/(?<![\w$-])(["']?)transition(?:Property)?\1\s*(?:=\s*(?:\{\s*)?|:\s*)(["'`])([^"'`\n]*)\2/, code)) {
          if (moves(m[3].replace(/(?<![\w-])(?:min|max)-(?:width|height|block-size|inline-size)/g, ""))) hits.push(m.index);
        }
      }
      for (const m of matches(/(?<![\w:-])transition-\[([^\]\s"'`]*)\]/, code)) {
        if (moves(m[1].replace(/_/g, " "))) hits.push(m.index);
      }

      // Motion animates a layout property from a prop object: animate={{ height: "auto" }}
      const motionLayout = /(?<![\w$.-])(["']?)(?:width|height|blockSize|inlineSize|top|left|right|bottom|inset(?:Top|Right|Bottom|Left|(?:Inline|Block)(?:Start|End)?)?|(?:margin|padding)(?:Top|Right|Bottom|Left|(?:Inline|Block)(?:Start|End)?)?|gap)\1\s*:/;
      let readTo = -1;
      for (const m of matches(/(?<![\w.-])(?:initial|animate|exit|variants|whileHover|whileTap|whileFocus|whileInView|whileDrag)\s*=\s*\{\s*\{/, code)) {
        if (m.index < readTo) continue;
        const open = m.index + m[0].length - 1;
        readTo = closeOf(code, open);
        if(motionLayout.test(code.slice(open, readTo))) {
          hits.push(m.index);
        }
      }

      for (const m of matches(/@keyframes\s+([^\s{]+)\s*\{/, code)) {
        if (LOADING_ANIMATION_NAME.test(m[1])) continue;
        const brace = m.index + m[0].length - 1;
        const end = closeIndex(code, brace);
        const body = code.slice(brace, end === -1 ? undefined : end);
        // The keyframe branch reads the same layout properties as the transition branch (#1109).
        // CSS property names are case-insensitive, so INSET: counts like inset:. A string value
        // such as --label: "gap: 1rem" is not a declaration, so quoted text is blanked first.
        const declared = blankLiterals(body, stack);
        if (/(?:^|[{;\s])(?:width|height|block-size|inline-size|top|left|right|bottom|margin(?:-[a-z-]+)?|padding(?:-[a-z-]+)?|inset(?:-[a-z-]+)?|gap|grid-template-(?:rows|columns))\s*:/i.test(accordion ? declared.replace(/(?<![\w-])grid-template-rows(?=\s*:)/gi, "") : declared)) hits.push(m.index);
      }
      return hits;
    },
  },
  {
    id: "rtl-physical",
    family: "native-fit",
    severity: "noticeable",
    stacks: ["js", "web", "css"],
    message: "Right-to-left screen laid out with left and right instead of start and end, or letter spacing on Arabic (first one in this file).",
    fix: "Use logical sides: ms-/me-, ps-/pe-, start-/end-, text-start, rounded-s, border-s; in CSS margin-inline-start, inset-inline-start, text-align: start. Keep letter spacing at 0 on Arabic. See reference/rtl.md.",
    find({ code, stack }) {
      const rtlScript = /[\u0590-\u05ff\u0600-\u06ff\u0750-\u077f\ufb50-\ufdff\ufe70-\ufeff]/;
      const rtl = /\bdir\b[^\n]{0,60}["'`]rtl["'`]|(?<![\w-])direction\s*:\s*rtl\b/.test(code) || new RegExp(`${rtlScript.source}{3}`).test(code);
      if (!rtl) return [];
      if (/(?<![\w-])(?:rtl|ltr):|\[dir\s*=\s*["']?rtl|:dir\(\s*rtl\s*\)|\bI18nManager\b/.test(code)) return [];
      const hits = [];
      // A responsive or state variant (md:, lg:, hover:) does not make the physical side right
      // to left, so the lookbehind no longer skips a class behind one (issue #1034). The rtl:
      // and ltr: variants returned above. The bare one-sided border and corner classes (border-l,
      // rounded-tr) count too; border-lime-500 and rounded-lg do not (issue #1100).
      const physical = /(?<![\w\[-])-?(?:m[lr]|p[lr]|border-[lr]|rounded-[lr]|rounded-[tb][lr]|scroll-[mp][lr])-[\w.\[\]/]+|(?<![\w\[-])(?:border-[lr]|rounded-[lr]|rounded-[tb][lr])(?![\w-])|(?<![\w-])(?:text|float)-(?:left|right)(?![\w-])|(?<![\w-])-?(?:left|right)-[\w.\[\]/]+/;
      for (const m of matches(/(?:class|className)\s*=\s*(["'])([^"'\n]*)\1/, code)) {
        const hit = physical.exec(m[2]);
        if (hit) {
          hits.push(m.index + m[0].indexOf(m[2]) + hit.index);
          break;
        }
      }

      for(const m of matches(/(?<![\w-])(?::|v-bind:)class\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')/, code)) {
        const val = m[1] ?? m[2];
        const valAt = m.index + m[0].indexOf(val);
        let hitAt = -1;
        for(const lit of matches(/(['"])([^'"\n]*)\1/, val)) {
          const hit = physical.exec(lit[2]);
          if(hit) {
            hitAt = valAt + lit.index + 1 + hit.index;
            break;
          }
        }

        if(hitAt !== -1) {
          hits.push(hitAt);
          break;
        }
      }

      for(const m of matches(/(?<=[\s<])(?:class:|\[class\.)([^\s=/>\]]+)/, code)) {
        const hit = physical.exec(m[1]);
        if(hit && hit.index === 0) {
          hits.push(m.index);
          break;
        }
      }
      // className={cn(...)}, className={open ? "ml-64" : "ml-0"}, or a template literal inside
      // {...} puts tokens between the brace and the class string. Every string literal in the
      // expression counts, bounded so a huge object cannot be walked twice (issues #1434, #1656).
      let callEnd = -1;
      for (const m of matches(/(?:class|className)\s*=\s*\{/, code)) {
        const open = code.indexOf("{", m.index);
        if (open < callEnd) continue;
        const close = closeOf(code, open);
        callEnd = close;
        if (close <= open || close - open > 4000) continue;
        const body = code.slice(open + 1, close);
        const literal = /"[^"\n]*"|'[^'\n]*'|`[^`]*`/g;
        let lit, at = -1;
        while ((lit = literal.exec(body))) {
          const hit = physical.exec(lit[0]);
          if (hit) {
            at = open + 1 + lit.index + hit.index;
            break;
          }
        }
        if (at !== -1) {
          hits.push(at);
          break;
        }
      }
      // The physical offsets and corner radii are the same tell as the
      // margins (reference/rtl.md); the logical inset-inline-*, inset and
      // border-start-start-radius forms do not match (issue #1033).
      const physicalCss = /(?<![\w-])(?:(?:margin|padding|border)-(?:left|right)\s*:|(?:left|right)\s*:|border-(?:top|bottom)-(?:left|right)-radius\s*:|text-align\s*:\s*(?:left|right)\b|float\s*:\s*(?:left|right)\b)/;
      const sheets = stylesheets(code, stack);
      for (const sheet of sheets) {
        const hit = physicalCss.exec(sheet.text);
        if (hit) {
          hits.push(sheet.offset + hit.index);
          break;
        }
      }
      // A React inline style object is neither a class string nor a stylesheet (issue #1198):
      // style={{ marginLeft: 16 }}, paddingRight, left: 0 and textAlign: "left". The logical
      // keys (marginInlineStart, insetInlineStart, textAlign: "start") do not match.
      const styleKey = /(?<![\w$.-])(["']?)(?:marginLeft|marginRight|paddingLeft|paddingRight|left|right|border(?:Left|Right)\w*|borderTop(?:Left|Right)Radius|borderBottom(?:Left|Right)Radius)\1\s*:|(?<![\w$.-])(["']?)(?:textAlign|float)\2\s*:\s*(["'`])(?:left|right)\3/;
      // A style object inside one already read was read with it, so it is skipped: an
      // unclosed object runs to the end of the file, and reading it again per match is quadratic.
      let readTo = -1;
      for (const m of matches(/\bstyle\s*=\s*\{\s*\{/, code)) {
        if (m.index < readTo) continue;
        const open = m.index + m[0].length - 1;
        readTo = closeOf(code, open);
        const body = code.slice(open, readTo);
        const hit = styleKey.exec(body);
        if (hit) {
          hits.push(open + hit.index);
          break;
        }
      }
      // an inline style attribute in HTML, Vue, Svelte or Angular, and Vue's bound :style object
      const inline = firstHit(code, /(?<![\w:.-])style\s*=\s*(["'])([^"'\n]*)\1/, physicalCss)
        ?? firstHit(code, /(?<![\w-])(?::|v-bind:)style\s*=\s*(")(\{[^"]*\})"/, styleKey)
        ?? firstHit(code, /(?<![\w-])(?::|v-bind:)style\s*=\s*(')(\{[^']*\})'/, styleKey);
      if(inline !== null) {
        hits.push(inline);
      }

      if (rtlScript.test(code)) {
        const spaced = /(?<![\w:-])tracking-(?:wide|wider|widest|\[(?:0?\.\d*[1-9]|[1-9])[^\]]*\])|(?<![\w-])letter-spacing\s*:\s*(?:0?\.\d*[1-9]|[1-9])|(?<![\w$.-])(["']?)letterSpacing\1\s*:\s*(?:["'`]?\s*(?:0?\.\d*[1-9]|[1-9])|(["'`])(?:wide|wider|widest)\2)|(?<![\w-])letterSpacing\s*=\s*(?:\{\s*)?(?:(["'`])(?:0?\.\d*[1-9]|[1-9]|wide|wider|widest)\3|(?:0?\.\d*[1-9]|[1-9]))/.exec(code);
        if (spaced) hits.push(spaced.index);
      }
      return hits;
    },
  },
  {
    id: "edge-stripe",
    family: "looks-generated",
    severity: "minor",
    stacks: ["js", "web", "css"],
    message: "A thick colored border on one side of a card or panel: the generated accent stripe.",
    fix: "Drop the stripe. If the box needs to stand out, say why in its title or an icon with a label, or give the whole box one quiet border.",
    find({ code, stack, file }) {
      if (EDGE_QUIET_FILE.test(path.basename(file))) return [];
      const hits = [];
      const quietOwner = (index) => {
        const tag = ownerTag(code, index);
        if (!tag) return false;
        const name = /^<([\w.:-]+)/.exec(tag)?.[1] ?? "";
        return EDGE_QUIET_TAG.test(name) || /\srole\s*=\s*["'{]*\s*["']?(?:alert|status|note|tab|menuitem)\b/.test(tag) || /\saria-current\s*=/.test(tag);
      };
      // styled-components, Emotion and styled-jsx write CSS in a template string, so js reads the
      // stylesheet paths too, the way status-dot already does (issue #621).
      const hasCssTemplates = stack === "js" && code.includes("`") && /\b(?:css|styled)\b/.test(code);
      if (stack !== "css") {
        // Tailwind: the width, the color and the box can sit in different strings of one cn() call.
        let calls = null;
        const state = { next: 0 };
        // Bootstrap 5 splits the stripe into border-start, border-4 and border-primary (issue #1364).
        for (const m of matches(/["'`]([^"'`\n]*\bborder-(?:[lrtbse]-(?:\d{1,2}|\[[^\]]+\])|start|end)(?![\w-])[^"'`\n]*)["'`]/, code)) {
          calls ??= tailwindCallScopes(code);
          const call = callHolding(calls, m.index, state);
          const scope = call ? code.slice(call[0], call[1]) : m[1];
          const tokens = scope.replace(/["'`,()]/g, " ").split(/\s+/).filter(Boolean);
          const stripe = tailwindStripe(tokens) ?? bootstrapStripe(tokens);
          if (!stripe) continue;
          if (!tailwindBox(tokens)) continue;
          // A state class (isActive ? "..." : "", { "...": selected }) marks the current item, not a card.
          const start = call ? call[0] : m.index;
          const lead = code.slice(Math.max(0, start - 80), m.index);
          const tail = code.slice(m.index + m[0].length, m.index + m[0].length + 40);
          if (/(?:\?|&&|\|\|)\s*$/.test(lead) || /^\s*:/.test(tail) || /(?:active|current|selected|open|checked)\w*\s*[:=]\s*$/i.test(lead)) continue;
          if (quietOwner(m.index) || tokens.includes("alert")) continue;
          hits.push(m.index + 1 + Math.max(0, m[1].indexOf(stripe)));
        }
        // Inline styles: style="border-left: 4px solid ..." and React's style={{ borderLeft: "4px solid ..." }}.
        for (const m of matches(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/, code)) {
          const decls = cssDeclarations(m[1] ?? m[2]);
          if (thickHuedSides(decls).length === 1 && cssCardBox(decls) && !quietOwner(m.index)) hits.push(m.index + 1);
        }
        // A JS style object: style={{ ... }}, or a StyleSheet.create entry with borderLeftWidth and borderLeftColor.
        const objects = new Set();
        for (const m of matches(/(?<![\w$-])(["']?)border(?:Left|Right|Top|Bottom|Start|End)(?:Width)?\1\s*:/, code)) {
          const open = code.lastIndexOf("{", m.index);
          if (open === -1 || objects.has(open)) continue;
          objects.add(open);
          const object = code.slice(open, open + 4000);
          const close = closeIndex(object, 0);
          if (close === -1 || open + close < m.index) continue;
          const decls = jsStyleDeclarations(object.slice(1, close - 1));
          if (thickHuedSides(decls).length !== 1 || !cssCardBox(decls)) continue;
          if (/(?:active|current|selected|focused|pressed)\w*\s*:\s*$/i.test(code.slice(Math.max(0, open - 40), open))) continue;
          if (quietOwner(m.index)) continue;
          hits.push(m.index);
        }
        // #1413: Chakra UI takes the stripe as style props: <Box borderLeft="4px solid" borderColor="purple.500" borderRadius="lg">.
        let next = 0;
        for (const m of matches(/<(?:Box|Flex|Stack|HStack|VStack|Card(?:\.Root)?)(?=[\s>])/, code)) {
          if (m.index < next) continue;
          const win = code.slice(m.index, m.index + 2000);
          const expressions = [];
          const end = walkTag(win, 1, undefined, (s, e) => expressions.push([s, e]));
          next = m.index + (end === -1 ? win.length : end);
          if (end === -1) continue;
          let tag = win.slice(0, end);
          if (!/\sborder(?:Left|Right|Top|Bottom|Start|End)(?:Width)?\s*=/.test(tag)) continue;
          // Only a plain {"..."} or {4} value is read; other expressions are blanked.
          for (const [s, e] of expressions) {
            if (!/^\s*(?:(["'`])[^"'`]*\1|-?\d*\.?\d+)\s*$/.test(tag.slice(s, e))) tag = tag.slice(0, s) + " ".repeat(e - s) + tag.slice(e);
          }
          const decls = [];
          let color = null;
          let at = -1;
          for (const p of tag.matchAll(/\s([A-Za-z]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*(?:(["'`])([^"'`]*)\4|(-?\d*\.?\d+))\s*\})/g)) {
            // A palette token (purple.500) reads as its hue name; gray, blackAlpha and the like as gray.
            const value = (p[2] ?? p[3] ?? p[5] ?? p[6]).replace(/\b([a-z][A-Za-z]*)\.\d{2,3}\b/g, (_, name) => (CHAKRA_HUE.test(name) ? name : "gray"));
            const name = { p: "padding", px: "padding", py: "padding", paddingX: "padding", paddingY: "padding", pt: "paddingTop", pb: "paddingBottom", pl: "paddingLeft", pr: "paddingRight", ps: "paddingInlineStart", pe: "paddingInlineEnd", bg: "background", bgColor: "background", rounded: "borderRadius", shadow: "boxShadow" }[p[1]] ?? p[1];
            if (name === "borderColor") color = value;
            if (at === -1 && /^border(?:Left|Right|Top|Bottom|Start|End)(?:Width)?$/.test(name)) at = p.index + 1;
            decls.push([name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/^border-(start|end)(?=-|$)/, "border-inline-$1"), value]);
          }
          // borderColor paints every side; a side's own color comes after it and wins.
          if (color !== null) decls.unshift(...["left", "right", "top", "bottom", "inline-start", "inline-end"].map((side) => [`border-${side}-color`, color]));
          if (at === -1 || thickHuedSides(decls).length !== 1) continue;
          if (!cssCardBox(decls) && !decls.some(([prop, value]) => prop === "padding" && !/^0(?:px)?$/.test(value.trim()))) continue;
          if (quietOwner(m.index)) continue;
          hits.push(m.index + at);
        }
      }
      // In a js file the CSS is written in a template string (styled-components, Emotion,
      // styled-jsx) or a <style> block, and stylesheets() returns nothing for that stack, so the
      // stylesheet paths are read from the templates and style blocks instead (issue #621).
      // A <style> block is a stylesheet in any file; the template string only counts when the file
      // writes styled-components, Emotion or styled-jsx (issue #621).
      const jsSheets = stack !== "js"
        ? null
        : (() => {
            const out = [...matches(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, code)].map((m) => ({
              text: m[1],
              offset: m.index + m[0].indexOf(">") + 1,
            }));
            if (!hasCssTemplates) return out;
            const templateTag = /(?<![\w$.])(?:css|styled(?:\.([\w$]+)|\s*\([^()\n]*\)))(?=[\s.<]|$)/;
            const isStyledSuffix = (suffix) => {
              let pos = 0;
              const attrs = /^\s*\.attrs\s*\(/.exec(suffix);
              if (attrs) {
                const close = closeIndex(suffix, attrs[0].length - 1);
                if (close === -1) return false;
                pos = close;
                while (pos < suffix.length && /\s/.test(suffix[pos])) pos++;
              }
              if (pos >= suffix.length) return true;
              const rest = suffix.slice(pos);
              return rest.startsWith("<") && !topLevelOnly(rest).includes(";") &&
                skipTypeArguments(rest, 0) === rest.length;
            };
            const skipQuoted = (at, end) => {
              const quote = code[at];
              if (proseApostrophe(code, at)) return at;
              for (let i = at + 1; i < end; i++) {
                if (code[i] === "\\") {
                  if (code[i + 1] === "\r" && code[i + 2] === "\n") i += 2;
                  else i++;
                } else if (code[i] === "\n" || code[i] === quote) {
                  return i + 1;
                }
              }
              return end;
            };
            const collectTagged = (from, to, depth) => {
              const delimiters = /["'`/]/g;
              delimiters.lastIndex = from;
              while (true) {
                const token = delimiters.exec(code);
                if (!token || token.index >= to) break;
                const start = token.index;
                if (token[0] !== "`") {
                  const end = token[0] === "/"
                    ? (regexInExpression(code, start)
                        ? skipRegex(code, start)
                        : skipExpressionLiteral(code, start, to))
                    : skipQuoted(start, to);
                  if (end > start) delimiters.lastIndex = end;
                  continue;
                }
                const template = readCssTemplate(code, start + 1, to);
                if (!template) break;
                delimiters.lastIndex = template.end;
                let prefixEnd = start;
                while (prefixEnd > from && /\s/.test(code[prefixEnd - 1])) prefixEnd--;
                const prefix = code.slice(Math.max(from, prefixEnd - 256), prefixEnd);
                const matched = [...matches(templateTag, prefix)].find((m) =>
                  isStyledSuffix(prefix.slice(m.index + m[0].length).trimEnd()));
                if (matched) {
                  const sel = matched[1] || "styled-template";
                  out.push({
                    text: `${sel} {${template.text}}`,
                    offset: start + 1 - `${sel} {`.length,
                  });
                }
                if (depth < 8) {
                  for (const [open, close] of template.interpolations) collectTagged(open, close, depth + 1);
                }
              }
            };
            collectTagged(0, code.length, 0);
            return out;
          })();
      const sheets = jsSheets ?? stylesheets(code, stack);
      for (const sheet of sheets) {
        const sheetText = blankComments(sheet.text, "css");
        for (const rule of styleRules(sheetText, true)) {
          const selector = [...(rule.parents || []), rule.prelude].join(" ");
          if (!selector || selector.startsWith("@") || EDGE_QUIET_SELECTOR.test(selector)) continue;
          // The rule's own declarations, without the rules nested in it: a
          // card that also nests &:hover still draws its own stripe.
          const segments = rule.ranges.map(([start, end]) => [start, sheetText.slice(start, end)]);
          const decls = segments.flatMap(([, body]) => cssDeclarations(body));
          const sides = thickHuedSides(decls);
          if (sides.length === 1 && cssCardBox(decls)) {
            const side = new RegExp(`border-${sides[0]}`);
            const found = segments.map(([start, body]) => [start, body.search(side)]).find(([, at]) => at !== -1);
            hits.push(sheet.offset + (found ? found[0] + found[1] : rule.start));
          }
          // A Tailwind v3 sheet keeps its card classes in @apply, read like a
          // class string (issue #1568). Quoted text is blanked first, so a
          // content: "@apply ..." sample draws no border.
          for (const [start, body] of segments) {
            if (!body.includes("@apply")) continue;
            for (const m of matches(/(?<![\w-])@apply\b([^;{}]*)/, blankLiterals(body, "css"))) {
              const tokens = m[1].split(/\s+/).filter(Boolean);
              const stripe = tailwindStripe(tokens);
              if (!stripe || !tailwindBox(tokens)) continue;
              hits.push(sheet.offset + start + m.index + m[0].indexOf(stripe));
            }
          }
        }
        // The same stripe drawn by a ::before or ::after bar along one side of a card, often
        // shaped in one rule and colored per card in the next.
        const stripes = new Map();
        const boxes = eachSelectorRule(sheet.text, (selector, decls, rule) => {
          if (stripes.has(selector) || !selector.endsWith("::before") && !selector.endsWith("::after") || EDGE_QUIET_SELECTOR.test(selector)) return;
          if (pseudoStripe(decls)) stripes.set(selector, sheet.offset + rule.at);
        });
        for (const [selector, at] of stripes) {
          const own = selector.replace(/::(?:before|after)$/, "");
          let end = own.length;
          for (let m; (m = /(?::(?:first|last|only)-(?:child|of-type)|:nth-(?:last-)?(?:child|of-type)\([^()]{0,40}\))$/.exec(own.slice(Math.max(0, end - 64), end))); ) {
            end -= m[0].length;
          }
          const host = own.slice(0, end);
          const box = boxes.get(host)?.decls ?? boxes.get(own)?.decls;
          if (box && cssCardBox(box)) hits.push(at);
        }
      }
      return hits.sort((a, b) => a - b);
    },
  },
  {
    id: "narrated-ui",
    family: "copy",
    severity: "minor",
    stacks: null,
    message: "Copy that narrates the interface (\"Click the button below to...\", \"Use the form above to...\").",
    fix: "Delete the sentence and let the control's own label say what it does. If the step needs a word, put it in the label: \"Send message\", not \"Use the form below to contact us\".",
    find({ code, stack }) {
      // cards count as a control, and so does a list a choice is made from (issue #1359)
      const control = String.raw`(?:buttons?|links?|icons?|form|fields?|bars?|box(?:es)?|toggle|switch|menu|tabs?|options?|dropdown|slider|checkbox(?:es)?|cards?|list)`;
      // "the menu on the left" narrates the layout the same way as "the menu below"
      const where = String.raw`(?:below|above|(?:on|to)\s+the\s+(?:left|right)(?:\s+side)?)`;
      const narrated = new RegExp([
        String.raw`\b(?:click|tap|press|hit|use|select|choose|check|toggle|fill (?:out|in)|complete)\s+(?:on\s+)?the\s+(?:(?:[\w-]+|\+)\s+){0,2}?${control}\s+(?:${where}|here)\b`,
        String.raw`\b(?:select|choose|pick)\s+(?:[\w'-]+\s+){0,5}?from\s+the\s+(?:[\w-]+\s+)?${control}\s+${where}\b`,
        String.raw`\b(?:click|tap|press)\s+(?:below|above)\s+to\b`,
        // "Enter your email below", "Type your question in the box below" (#1424)
        String.raw`\b(?:enter|type)\s+(?:[\w'-]+\s+){1,4}?(?:in(?:to)?\s+the\s+(?:[\w-]+\s+)?${control}\s+)?(?:below|above)\b`,
        String.raw`\b(?:below|above),?\s+you(?:['’]ll|\s+will|\s+can)?\s+(?:find|see)\b`,
        String.raw`\bthis\s+(?:page|section|screen|panel|card|chart|graph|table|dashboard|form|widget|area|view|tab|modal|dialog)\s+(?:shows|displays|lists|contains|lets you|allows you to|helps you|is where)\b`,
        String.raw`\bhover\s+(?:over\s+)?(?:a|an|any|each|the)\s+[\w-]+\s+(?:to\s+(?:see|view|reveal|show)|for\s+(?:more\s+)?(?:details|info))\b`,
        String.raw`\bscroll\s+down\s+to\s+(?:see|learn|find|explore|discover|read)\b`,
      ].join("|"), "i");
      const hits = [];
      for (const run of uiTextRuns(code, stack)) {
        const m = narrated.exec(run.text);
        if (m && shownRun(code, stack, run.start + m.index)) hits.push(run.start + m.index);
      }
      return hits;
    },
  },
  {
    id: "reassurance-note",
    family: "copy",
    severity: "minor",
    stacks: null,
    message: "Boilerplate reassurance on its own line (\"No credit card required\", \"Cancel anytime\", \"No spam\").",
    fix: "Delete it. If it is a real policy the user weighs, state it once where they decide, with the terms: \"Cancel from Settings, billing stops at the end of the month\".",
    find({ code, stack }) {
      // Bootstrap's form helper "We'll never share your email with anyone else." is the same note
      const reassurance = /\bno (?:credit[- ])?card(?: (?:required|needed|necessary|details))?\b|\bno (?:sign[- ]?up|account) (?:required|needed|necessary)\b|\bcancel (?:any ?time|at any time)\b|\bno spam(?:,? ever)?\b|\bunsubscribe (?:any ?time|at any time)\b|\bno strings attached\b|\bno commitments?(?: required)?\b|\bno (?:long-term )?contracts?(?: required)?\b|\bno setup fees?\b|\bno hidden fees\b|\bwe(?:['\u2019]ll| will)? never (?:share|sell) your (?:e-?mail(?: address)?|data|information|info|details|personal (?:data|information))(?: with (?:anyone(?: else)?|anybody|third[- ]parties))?\b/gi;
      const hits = [];
      for (const run of uiTextRuns(code, stack)) {
        const text = run.text.trim();
        if (!text || text.length > 100) continue;
        const found = [...text.matchAll(reassurance)];
        if (!found.length) continue;
        const rest = text.replace(reassurance, " ").replace(/\band\b/gi, " ");
        if (/[\p{L}\p{N}]/u.test(rest)) continue;
        const at = run.start + run.text.indexOf(found[0][0]);
        if (shownRun(code, stack, at)) hits.push(at);
      }
      return hits;
    },
  },
  {
    id: "staccato-slogan",
    family: "copy",
    severity: "minor",
    stacks: null,
    message: "A slogan of one-word sentences (\"Plan. Track. Ship.\"): the generated tagline.",
    fix: "Say what the product does for the user in one plain sentence, or let the product name and a screenshot carry it.",
    find({ code, stack }) {
      const inlineGap = /^\s*(?:<\/?(?:span|em|strong|b|i|mark|br)(?=[\s/>])[^<>]*>\s*)+$/i;
      const hits = [];
      const markupRuns = [];
      for (const run of uiTextRuns(code, stack)) {
        if (run.kind === "markup") {
          markupRuns.push(run);
          continue;
        }
        const text = run.text.trim();
        if (!isStaccatoSlogan(text)) continue;
        const at = run.start + run.text.indexOf(text);
        if (shownRun(code, stack, at)) hits.push(at);
      }
      for (let i = 0; i < markupRuns.length; i++) {
        const first = markupRuns[i];
        let combined = first.text.trim();
        let prevEnd = first.start + first.text.length;
        let j = i + 1;
        while (j < markupRuns.length && inlineGap.test(code.slice(prevEnd, markupRuns[j].start))) {
          combined += " " + markupRuns[j].text.trim();
          prevEnd = markupRuns[j].start + markupRuns[j].text.length;
          j++;
        }
        i = j - 1;
        if (!isStaccatoSlogan(combined)) continue;
        const at = first.start + (first.text.length - first.text.trimStart().length);
        if (shownRun(code, stack, at)) hits.push(at);
      }
      return hits.sort((a, b) => a - b);
    },
  },
  {
    id: "static-badge",
    family: "looks-generated",
    severity: "minor",
    stacks: ["js", "web"],
    message: "A \"New\", \"Beta\" or \"Hot\" badge written into the markup, shown whatever the state.",
    fix: "Render the badge from data (a release date, a feature flag) so it goes away on its own, or delete it.",
    find({ code: raw, file }) {
      const code = lowerHtmlNames(raw, file);
      const hits = [];
      const badgeName = /^(?:[\w.]*(?:Badge|Chip|Pill)|Tag|[\w.]*\.Tag|ion-badge|ion-chip|v-chip|v-badge|el-tag|el-badge|mat-chip|sl-badge|sl-tag|n-tag|a-tag|b-badge|q-badge|q-chip)$/;
      // "Most popular" is the pricing card's version of Popular (issue #1351)
      const word = String.raw`(?:New|NEW|Beta|BETA|Hot|HOT|AI|Popular|POPULAR|[Mm]ost\s+[Pp]opular|MOST\s+POPULAR|Trending|TRENDING)!?`;
      const pillClass = /\b(?:badge|pill|chip|tag)\b|(?=.*\brounded(?:-full|-md|-sm)?\b)(?=.*\b(?:text-xs|text-\[1[01]px\]|text-\[0\.\d+rem\])\b)(?=.*\bp[xy]?-)/;
      // #1415: a string literal child, <Badge>{"New"}</Badge>, is the same badge
      for (const m of matches(new RegExp(String.raw`>\s*(?:${word}|\{\s*(["'\`])${word}\1\s*\})\s*<\/(?<tag>[A-Za-z][\w.:-]*)\s*>`), code)) {
        const name = m.groups.tag;
        const open = code.lastIndexOf(`<${name}`, m.index);
        if (open === -1) continue;
        const end = walkTag(code, open + name.length + 1);
        if (end !== m.index) continue;
        const ownTag = code.slice(open, end + 1);
        const classes = /\s(?:class|className)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*["'`]([^"'`]*)["'`]\s*\})/.exec(ownTag);
        let classText = classes ? classes[1] ?? classes[2] ?? classes[3] : "";
        // Each literal is read from its opening quote to the matching one, so a string holding the
        // other kind of quote survives - class="badge before:content-['x']" - and a template
        // literal may span lines. Escapes are skipped and a template's ${...} is dropped.
        const readLiterals = (text) => {
          const out = [];
          for (let i = 0; i < text.length; i++) {
            const quote = text[i];
            if (quote !== '"' && quote !== "'" && quote !== "`") {
              if (quote === "/" && text[i + 1] === "/") {
                const nl = text.indexOf("\n", i);
                i = nl === -1 ? text.length : nl;
              } else if (quote === "/" && text[i + 1] === "*") {
                const close = text.indexOf("*/", i + 2);
                i = close === -1 ? text.length : close + 1;
              }
              continue;
            }
            let j = i + 1;
            let value = "";
            while (j < text.length) {
              const c = text[j];
              if (c === "\\") {
                value += text[j + 1] ?? "";
                j += 2;
                continue;
              }
              if (c === quote) break;
              if (quote !== "`" && c === "\n") break;
              if (quote === "`" && c === "$" && text[j + 1] === "{") {
                let depth = 1;
                j += 2;
                while (j < text.length && depth) {
                  if (text[j] === "{") depth++;
                  else if (text[j] === "}") depth--;
                  j++;
                }
                value += " ";
                continue;
              }
              value += c;
              j++;
            }
            if (j < text.length && text[j] === quote) {
              out.push(value);
              i = j;
            }
          }
          return out;
        };
        // className={cn("badge", …)} puts a call between the brace and the class string, so the
        // quoted read above finds nothing. Every string in the call counts (issue #1434).
        if (!classText) {
          const call = /\s(?:class|className)\s*=\s*\{\s*[A-Za-z_$][\w$.]*\s*\(/.exec(ownTag);
          if (call) {
            const from = ownTag.indexOf("{", call.index);
            classText = readLiterals(ownTag.slice(from, closeOf(ownTag, from))).join(" ");
          }
        }
        const isBadge = badgeName.test(name) || (/^(?:span|div|small|sup|p|mark)$/.test(name) && pillClass.test(classText));
        if (!isBadge || renderedConditionally(code, open, ownTag)) continue;
        hits.push(open);
      }
      // MUI writes the same badge text in a prop: <Chip label="New" /> is self-closing and
      // <Badge badgeContent="New"> wraps an icon, so the text-between-tags match above misses
      // both (issue #1322).
      const propBudget = { spent: 0 };
      const propBadge = new RegExp(String.raw`\s(?:label|badgeContent|text|content|value)\s*=\s*(?:"|'|\{\s*["'\`])\s*${word}\s*(?:"|'|["'\`]\s*\})`);
      for (const m of matches(/<([A-Za-z][\w.:-]*)(?=[\s/>])/, code)) {
        if (!badgeName.test(m[1])) continue;
        if (propBudget.spent > SCAN_BUDGET) break;
        const end = budgetedTagEnd(code, m.index + m[0].length, propBudget);
        if (end === -1) break;
        const ownTag = code.slice(m.index, end + 1);
        if (!propBadge.test(ownTag) || renderedConditionally(code, m.index, ownTag)) continue;
        if (!hits.includes(m.index)) hits.push(m.index);
      }
      return hits;
    },
  },
  {
    id: "decorative-numbering",
    family: "looks-generated",
    severity: "minor",
    stacks: ["js", "web"],
    message: "\"01\", \"02\" labels on items that are not a sequence: numbering as decoration.",
    fix: "Drop the numbers. Number items only when the order matters to the user, as steps they follow, and then use an ordered list.",
    find({ code: raw, file }) {
      const code = lowerHtmlNames(raw, file);
      if (SEQUENCE_SIGN.test(path.basename(file).replace(/([a-z])([A-Z])/g, "$1 $2"))) return [];
      const hits = [];
      const headingAfter = (at) => /<(?:h[2-6]|CardTitle|Heading|Title|dt)\b/.test(code.slice(at, at + 300));
      const sequenceAround = (at) => SEQUENCE_SIGN.test(code.slice(Math.max(0, at - 1200), at + 1200));
      // Literal labels: >01<, >01 //<, >// 02<, >03.<, >/01< and >(01)<. Two different ones in the file make a set.
      const literal = [...matches(/>\s*(?:\/\/?\s*|#\s*|\[\s*|\(\s*)?(0[1-9])(?:\s*(?:\/\/|\/|\.|—|–|-|\]|\)|:))?\s*<\/([A-Za-z][\w.-]*)\s*>/, code)]
        .filter((m) => !/^(?:option|td|time|li|button|a)$/i.test(m[2]));
      if (new Set(literal.map((m) => m[1])).size >= 2) {
        for (const m of literal) if (headingAfter(m.index) && !sequenceAround(m.index)) hits.push(m.index + 1);
      }
      // Computed labels inside a map: String(i + 1).padStart(2, "0"), `0${i + 1}`.
      const computed = /\bString\(\s*[\w$]+\s*\+\s*1\s*\)\s*\.padStart\(\s*2\s*,\s*(["'`])0\1\s*\)|\(\s*[\w$]+\s*\+\s*1\s*\)\s*\.toString\(\)\s*\.padStart\(\s*2\s*,\s*(["'`])0\2\s*\)|`\$\{\s*[\w$]+\s*\+\s*1\s*\}`\s*\.padStart\(\s*2\s*,\s*(["'`])0\3\s*\)|`0\$\{\s*[\w$]+\s*\+\s*1\s*\}`|>\s*0\{\s*[\w$]+\s*\+\s*1\s*\}/;
      // #1353: Vue, Svelte and Angular loop in the template, not with .map()
      const loop = /([\w$]+)\s*\??\.\s*map\s*\(|\bv-for\s*=\s*["'][^"']*?\s(?:in|of)\s+([\w$.]+)|\{#each\s+([\w$.]+)\s+as\b|\*ngFor\s*=\s*["']\s*let\s+[\w$]+\s+of\s+([\w$.]+)/g;
      for (const m of matches(computed, code)) {
        const found = [...code.slice(Math.max(0, m.index - 600), m.index).matchAll(loop)].pop();
        if (!found) {
          continue;
        }

        const list = found[1] ?? found[2] ?? found[3] ?? found[4];
        if (SEQUENCE_SIGN.test(list) || /question|round|level|place|position/i.test(list)) {
          continue;
        }

        if (headingAfter(m.index) && !sequenceAround(m.index)) hits.push(m.index);
      }
      return hits.sort((a, b) => a - b);
    },
  },
  {
    id: "heavy-weight",
    family: "looks-generated",
    severity: "minor",
    stacks: null,
    message: "Black (900) font weight in an app screen (first one in this file).",
    fix: "Use the type scale's bold or semibold. Keep 900 for a brand wordmark, and record it under Brand in .unslop-anything/chart.md.",
    find({ code, stack, file }) {
      const stem = path.basename(file).replace(/\.[^.]+$/, "");
      if (/logo|brand|wordmark/i.test(stem)) return [];
      // styled-components, emotion and styled-jsx write CSS in a template string, so js reads font-weight too
      const cssWeight = /\bfont-weight\s*:\s*(?:(?:900|950|black)\b|var\(\s*--font-weight-black\s*\)|theme\(\s*(?:"fontWeight\.black"|'fontWeight\.black'|fontWeight\.black)\s*\))/;
      const markupWeight = new RegExp(`(?<![\\w-])(?:[\\w-]+:){0,8}(?:font-black|font-\\[9[05]0\\])(?![\\w-])|${cssWeight.source}|(?<![\\w$])(["']?)fontWeight\\1\\s*:\\s*(?:["'\`]9[05]0["'\`]|9[05]0\\b|["'\`]black["'\`])|\\b(?:fontWeight|fw)\\s*=\\s*(?:["'](?:black|9[05]0)["']|\\{\\s*(?:9[05]0|["'\`](?:black|9[05]0)["'\`])\\s*\\})`);
      const patterns = {
        js: markupWeight,
        web: markupWeight,
        css: cssWeight,
        swift: /\.fontWeight\(\s*\.black\s*\)|\.weight\(\s*\.black\s*\)|\bweight:\s*\.black\b|\b(?:UI)?Font\.Weight\.black\b/,
        // FontWeight(900) and FontWeight(weight = 900) are the same weight as Black (#1627).
        kotlin: /\bFontWeight\.(?:Black|W900)\b|\bFontWeight\s*\(\s*(?:weight\s*=\s*)?900\s*\)/,
        dart: /\bFontWeight\.w900\b/,
        // #1629: a text appearance sets it as a style item, <item name="android:textFontWeight">900</item>
        xml: /\bandroid:textFontWeight\s*=\s*["']900["']|<item\b[^<>]*\bname\s*=\s*["']android:textFontWeight["'][^<>]*>\s*900\s*<\/item\s*>/,
      };
      const re = patterns[stack];
      if (!re) return [];
      // the font shorthand puts the weight before the size: font: 900 48px/1.1 Inter
      const shorthand = ["js", "web", "css"].includes(stack) ? /(?<![\w-])font\s*:\s*["'`]?(?:(?:italic|oblique|normal|small-caps)\s+)*(?:900|950)\s+[\d.]/ : null;
      const found = [re.exec(code), shorthand?.exec(code)].filter(Boolean).map((m) => m.index);
      if (stack === "css") {
        for (const m of applyDirectives(code, stack)) {
          if (/\b(?:font-black|font-\[9[05]0\])(?![\w-])/.test(m[0])) {
            found.push(m.index);
            break;
          }
        }
      }

      return found.length ? [Math.min(...found)] : [];
    },
  },
  {
    id: "off-grid-spacing",
    family: "looks-generated",
    severity: "minor",
    stacks: ["js", "web", "css"],
    message: "Arbitrary spacing off any grid, like mt-[13px] (first one in this file).",
    fix: "Use a step from the spacing scale (mt-3, gap-2). If the design needs a new step, add it to the theme once instead of hard-coding it here.",
    find({ code }) {
      // #1321: the minus can also sit inside the brackets, mt-[-13px]
      // #1360: a fractional value like mt-[13.5px] is off the grid too
      // #1431: a rem value is read at 16px per rem, mt-[0.8125rem] is 13px
      const re = /(?<![\w-])(?:[\w-]+:){0,8}-?(?:m[xytrblse]?|p[xytrblse]?|gap(?:-[xy])?|space-[xy])-\[-?(\d+(?:\.\d+)?|\.\d+)(px|rem)\](?![\w-])/g;
      for (const m of matches(re, code)) {
        const n = m[2] === "rem" ? Number(m[1]) * 16 : Number(m[1]);
        if (n >= 5 && n % 2 !== 0) return [m.index];
      }
      return [];
    },
  },
  {
    // Radii and weights picked one rule at a time: 9 or more corner radii (pills and circles of
    // 99px or more, percentages and var() aside), or 7 or more font weights, in one file's CSS.
    // Tailwind's whole radius scale is 7 values and a usual type scale 4 to 6 weights.
    id: "token-sprawl",
    family: "looks-generated",
    severity: "minor",
    stacks: ["web", "css"],
    message: "Many one-off corner radii or font weights in one stylesheet instead of a few steps from a scale (where the count passes the limit).",
    fix: "Pick a short scale, such as three radii and four weights, keep it in custom properties, and use only those. Merge values a pixel or fifty weight apart.",
    find({ code, stack }) {
      const radii = new Set();
      const weights = new Set();
      const hits = [];
      for (const sheet of stylesheets(code, stack)) {
        // A weight in @font-face names the font file's range, not a choice of weight.
        const faces = [...matches(/@font-face\s*\{[^{}]*\}/i, sheet.text)].map((m) => [m.index, m.index + m[0].length]);
        let face = 0;
        for (const m of matches(/(?<![\w-])(border(?:-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius|font-weight|font)\s*:\s*([^;{}]*)/i, sheet.text)) {
          while (face < faces.length && faces[face][1] <= m.index) face++;
          if (face < faces.length && faces[face][0] <= m.index) continue;
          if (/^font$/i.test(m[1])) {
            // The font shorthand puts the weight before the size: font: italic 600 14px/1 system-ui
            const short = /^(?:(?:italic|oblique|normal|small-caps)\s+)*(\d{1,4}(?:\.\d+)?|bold)\s+[\d.]/i.exec(m[2].trim());
            const weight = short ? (/^bold$/i.test(short[1]) ? 700 : Number(short[1])) : NaN;
            if (!(weight >= 1 && weight <= 1000)) continue;
            weights.add(weight);
            if (weights.size === 7) hits.push(sheet.offset + m.index);
            continue;
          }
          if (/weight/i.test(m[1])) {
            const value = m[2].replace(/\s*!\s*important\s*$/i, "").trim().toLowerCase();
            const weight = { bold: 700, normal: 400 }[value] ?? (/^\d{1,4}(?:\.\d+)?$/.test(value) ? Number(value) : NaN);
            if (!(weight >= 1 && weight <= 1000)) continue;
            weights.add(weight);
            if (weights.size === 7) hits.push(sheet.offset + m.index);
            continue;
          }
          for (const part of m[2].trim().split(/[\s/]+/)) {
            const px = cssPixels(part);
            if (!(px > 0 && px < 99)) continue;
            radii.add(Math.round(px * 100) / 100);
            if (radii.size === 9) hits.push(sheet.offset + m.index);
          }
        }
        // A Tailwind sheet writes the same one-off values through @apply, the way heavy-weight
        // already reads @apply font-black and @apply font-[900]. The counts are shared with the
        // declarations above, since it is one stylesheet either way.
        for (const m of matches(/@apply\b[^;{}]*/gi, sheet.text)) {
          for (const a of m[0].matchAll(/(?<![\w-])(rounded(?:-[trblse]{1,2})?|font)-\[([^\][\s]+)\]/g)) {
            if (/^font$/i.test(a[1])) {
              const weight = Number(a[2]);
              if (!(weight >= 1 && weight <= 1000)) continue;
              weights.add(weight);
              if (weights.size === 7) hits.push(sheet.offset + m.index);
              continue;
            }
            // Tailwind writes a space inside an arbitrary value as an underscore, so
            // rounded-[4px_6px] is border-radius: 4px 6px and both radii count, as they do in
            // the declaration form (review).
            for (const part of a[2].split(/[_\s/]+/)) {
              const px = cssPixels(part);
              if (!(px > 0 && px < 99)) continue;
              radii.add(Math.round(px * 100) / 100);
              if (radii.size === 9) hits.push(sheet.offset + m.index);
            }
          }
        }
      }
      return hits.length ? [Math.min(...hits)] : [];
    },
  },
  {
    id: "count-up",
    family: "motion",
    severity: "minor",
    stacks: ["js", "web"],
    message: "A number that counts up from zero when the page loads.",
    fix: "Show the final number at once. Animate a number only when it changes while the user watches, from the old value to the new one.",
    find({ code }) {
      const hits = [];
      const tag = /<((?:[\w.]*CountUp[\w]*)|NumberTicker|AnimatedCounter|vue3-autocounter|Vue3Autocounter|count-up|countup|count-to|CountTo)(?=[\s/>])/g;
      let unclosed = false;
      for (const m of matches(tag, code)) {
        const end = unclosed ? -1 : walkTag(code, m.index + m[0].length);
        if (end === -1) unclosed = true;
        const own = end === -1 ? "" : code.slice(m.index, end + 1);
        // Moving from the last value to the next is a change the user watches, not a load effect.
        if (/\s(?:preserveValue|preserve-value)(?=[\s=/>])/.test(own) || /\s(?:start|startVal)\s*=\s*\{(?!\s*0(?:\.0+)?\s*\})/.test(own)) continue;
        // vue-count-to's :startVal / :start-val (issue #1361)
        if (/\s(?::|v-bind:)?(?:startVal|start-val)\s*=\s*(["'])(?!\s*0(?:\.0+)?\s*\1)/.test(own)) {
          continue;
        }

        hits.push(m.index);
      }
      for (const m of matches(/\buseCountUp\s*\(|\bnew\s+(?:CountUp|Odometer)\s*\(|\banimate\(\s*0\s*,\s*[^,()]+,\s*\{[^{}]*\bonUpdate\b|\buseTransform\(\s*[\w$]+\s*,\s*(?:\(?\s*([\w$]+)\s*\)?\s*=>\s*Math\.(?:round|floor)\(\s*\1\s*\)|Math\.(?:round|floor)\s*\))/, code)) {
        if (/^(?:useCountUp|new\s+CountUp)\b/.test(m[0])) {
          const open = m.index + m[0].length - 1;
          const call = code.slice(open, open + 1000);
          const args = call.slice(1, closeOf(call, 0));
          if (/^useCountUp\b/.test(m[0]) && (/\bpreserveValue\s*:\s*true\b/.test(args) || /\bstart\s*:\s*(?!\s*0(?:\.0+)?(?:\s*(?:[,}\n]|$)|(?=\s*\/[/*])))/.test(args))) continue;
          if (/^new\s+CountUp\b/.test(m[0]) && /\bstartVal\s*:\s*(?!\s*0(?:\.0+)?(?:\s*(?:[,}\n]|$)|(?=\s*\/[/*])))/.test(args)) continue;
        }
        hits.push(m.index);
      }

      // GSAP and anime.js tween the element's text up from 0
      const textProp = String.raw`\b(?:innerText|textContent|innerHTML)\s*:\s*`;
      const fromZero = (callRe, startRe) => [...matches(callRe, code)].filter((m) => {
        const open = m.index + m[0].length - 1;
        const call = code.slice(open, open + 1000);

        return startRe.test(call.slice(1, closeOf(call, 0)));
      });
      const tweens = [
        ...fromZero(/\b(?:gsap|TweenMax|TweenLite)\s*\.\s*(?:from|fromTo)\s*\(/, new RegExp(textProp + String.raw`["']?0["']?\s*[,}]`)),
        ...fromZero(/\b(?:anime|animate)\s*\(/, new RegExp(textProp + String.raw`\[\s*["']?0["']?\s*,`)),
      ];
      for (const m of tweens) {
        hits.push(m.index);
      }

      return hits.sort((a, b) => a - b);
    },
  },
  {
    id: "em-dash",
    family: "copy",
    severity: "minor",
    stacks: null,
    message: "An em dash in short interface copy, a common mark of generated text.",
    fix: "Use a period, a comma, a colon or parentheses. Keep a lone dash that stands for an empty value.",
    find({ code, stack }) {
      const hits = [];
      const marks = "—|&mdash;|&#8212;|&#x2014;";
      const between = (extra) => new RegExp(String.raw`[\p{L}\p{N}%)]\s?(?:${marks}${extra})\s?(?=\p{L}|\p{N})`, "u");
      const dash = between("");
      // the escaped dash of a Kotlin, Dart, JS or Swift string (issue #1349)
      const escapedDash = between(String.raw`|\\u(?:2014|\{2014\})`);
      const endDash = new RegExp(String.raw`[\p{L}\p{N}%)]\s?(?:${marks})\s?$`, "u");
      for (const run of uiTextRuns(code, stack)) {
        // An object key (description: "...") is as often page metadata or a server message as copy.
        if (run.kind === "key") continue;
        if (run.tag && /^(?:title|code|pre|kbd|samp|blockquote|q|cite|script|style)$/i.test(run.tag)) continue;
        const text = run.text.trim();
        if (text.length > 160 || /[;=]/.test(text.replace(/&#?\w+;/g, ""))) continue;
        let m = (run.escapes ? escapedDash : dash).exec(run.text);
        if (!m && run.kind === "markup") {
          const after = code.slice(run.start + run.text.length);
          if (/^(?:<(?!\/)|\{)/.test(after)) m = endDash.exec(run.text);
        }
        if (m && shownRun(code, stack, run.start + m.index)) hits.push(run.start + m.index + 1);
      }
      return hits;
    },
  },
];

// ---------- scanning ----------

function unknownRuleIds(ids) {
  const known = new Set(rules.map((r) => r.id));
  return ids.filter((id) => !known.has(id));
}

const MAX_FILE_CHARS = 1_000_000;
const stripBom = (text) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
const byCode = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// A path with its symlinks resolved, or the path as given when it does not
// exist. On macOS the temp folder is under /var, a symlink to /private/var, and
// process.cwd() gives the /private form, so paths are also compared resolved
// (issue #452).
function realPath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function relativeWithin(dir, file) {
  const rel = path.relative(dir, file);
  return rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel) ? null : rel;
}

function compileIgnorePath(entry, base) {
  const segments = entry.replace(/\\/g, "/").split("/").filter((s) => s && s !== ".");
  if (path.isAbsolute(entry) || segments.includes("..")) {
    const anchor = path.resolve(base, entry);
    return { anchor, realAnchor: realPath(anchor) };
  }
  if (!segments.length) return null;
  return { segments: segments.map((s) => (s === "**" ? s : /[*?]/.test(s) ? new RegExp(`^${s.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`) : s)) };
}

function segmentsMatch(pattern, segments, p, s) {
  if (p === pattern.length) return true;
  if (pattern[p] === "**") {
    for (let k = s; k <= segments.length; k++) if (segmentsMatch(pattern, segments, p + 1, k)) return true;
    return false;
  }
  if (s === segments.length) return false;
  const want = pattern[p];
  const ok = typeof want === "string" ? segments[s] === want : want.test(segments[s]);
  return ok && segmentsMatch(pattern, segments, p + 1, s + 1);
}

function ignoredPath(file, config, real = file) {
  const rel = relativeWithin(config.dir, file);
  const segments = (rel === null ? file : rel).split(/[\\/]/).filter(Boolean);
  return config.ignorePaths.some((p) => {
    if (p.anchor) return relativeWithin(p.anchor, file) !== null || relativeWithin(p.realAnchor, real) !== null;
    for (let i = 0; i < segments.length; i++) {
      if (segmentsMatch(p.segments, segments, 0, i)) return true;
    }
    return false;
  });
}

function loadConfig(root) {
  // The nearest project config above the scan target wins; the current
  // directory's config is the last fallback.
  const candidates = [];
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    candidates.push(path.join(dir, ".unslop-anything", "config.json"), path.join(dir, ".unslopovich", "config.json"));
    if (path.dirname(dir) === dir) break;
  }
  candidates.push(path.join(process.cwd(), ".unslop-anything", "config.json"), path.join(process.cwd(), ".unslopovich", "config.json"));
  for (const file of candidates) {
    let source;
    try {
      source = fs.readFileSync(file, "utf8");
    } catch (err) {
      if (err.code === "ENOENT" || err.code === "ENOTDIR") continue;
      throw new Error(`Could not read config ${file}: ${err.message}`);
    }
    let raw;
    try {
      raw = JSON.parse(stripBom(source));
    } catch (err) {
      throw new Error(`Could not parse config ${file}: ${err.message}`);
    }
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Config ${file}: expected a JSON object with ignoreRules and ignorePaths.`);
    }
    // #1421: a misspelled key like ignoreRule would silently ignore nothing
    const badKey = Object.keys(raw).find((key) => !["ignoreRules", "ignorePaths", "$schema"].includes(key));
    if(badKey !== undefined) {
      throw new Error(`Config ${file}: unknown key ${JSON.stringify(badKey)}. Use ignoreRules and ignorePaths.`);
    }

    const ignoreRules = raw.ignoreRules == null ? [] : raw.ignoreRules;
    const ignorePaths = raw.ignorePaths == null ? [] : raw.ignorePaths;
    if (!Array.isArray(ignoreRules) || !ignoreRules.every((id) => typeof id === "string")) {
      throw new Error(`Config ${file}: ignoreRules must be a list of rule ids.`);
    }
    if (!Array.isArray(ignorePaths) || !ignorePaths.every((p) => typeof p === "string")) {
      throw new Error(`Config ${file}: ignorePaths must be a list of paths.`);
    }
    const unknown = unknownRuleIds(ignoreRules);
    if (unknown.length) {
      throw new Error(`Config ${file}: Unknown rule: ${unknown.join(", ")}. See --list-rules.`);
    }
    const dir = path.dirname(path.dirname(file));
    const compiled = ignorePaths.map((p) => compileIgnorePath(p, dir));
    const bad = compiled.indexOf(null);
    if (bad !== -1) {
      throw new Error(`Config ${file}: ignorePaths entry ${JSON.stringify(ignorePaths[bad])} does not name a path.`);
    }
    return { ignoreRules, ignorePaths: compiled, dir };
  }
  return { ignoreRules: [], ignorePaths: [], dir: process.cwd() };
}

// What the nearest package.json says the code ships to: "mobile", "universal"
// (mobile and web), "web", or "unknown". Some rules only apply to one of them.
function projectKind(dir, kindCache) {
  if (kindCache.has(dir)) return kindCache.get(dir);
  let kind = "unknown";
  let pkg = null;
  try {
    pkg = fs.readFileSync(path.join(dir, "package.json"), "utf8");
  } catch {
    // No package.json here.
  }
  if (pkg !== null) {
    const deps = (() => {
      try {
        const j = JSON.parse(stripBom(pkg));
        return Object.keys({ ...j.dependencies, ...j.devDependencies, ...j.peerDependencies });
      } catch {
        return [];
      }
    })();
    const has = (re) => deps.some((d) => re.test(d));
    // Match "expo" / "react-native" exactly or as a prefix with "-" (#565), so
    // exponential-backoff and export-to-csv don't make a website a phone app.
    const mobile = has(/^(?:react-native(?:-|$)|expo(?:-|$)|@capacitor\/|@ionic\/|nativescript|@nativescript\/)/);
    const universal = has(/^(?:react-native-web|@expo\/metro-runtime)$/);
    const web = has(/^(?:react-dom|next|vue|nuxt|svelte|@sveltejs\/kit|astro|@angular\/core|solid-js|@remix-run\/.+|vite|preact|gatsby)$/);
    kind = mobile ? (universal ? "universal" : "mobile") : web ? "web" : "unknown";
  }
  // A package.json that names no platform (a tooling or workspace package)
  // says nothing, so keep looking upward.
  if (kind === "unknown" && path.dirname(dir) !== dir) kind = projectKind(path.dirname(dir), kindCache);
  kindCache.set(dir, kind);
  return kind;
}

function walk(target, opts, out = [], unreadableDirs = []) {
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new Error(`Cannot read ${target}`);
  }
  if (stat.isFile()) {
    if (stackForFile(target)) out.push(target);
    return out;
  }
  let entries;
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch {
    unreadableDirs.push(target);
    return out;
  }
  for (const entry of entries) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      if (!opts.includeTests && TEST_DIR.test(entry.name)) continue;
      walk(full, opts, out, unreadableDirs);
    } else if (entry.isFile()) {
      if (!stackForFile(entry.name)) continue;
      if (!opts.includeTests && (TEST_FILE.test(entry.name) || TEST_FILE_NATIVE.test(entry.name))) continue;
      if (SKIP_FILE.test(entry.name)) continue;
      out.push(full);
    }
  }
  return out;
}

const IGNORE_DIRECTIVE_RE = /(?:unslop-anything|unslopovich)-ignore(?:\s+([A-Za-z](?:[\w-]*\w)?(?:(?:\s*,\s*|\s+)[A-Za-z](?:[\w-]*\w)?)*))?/;
// Template comment openers too (issue #502): {{--, {{!, {#, <%#, and Liquid's {% comment %} and {% # (issue #832).
// A line that is ONLY a comment: the comment must close on the line with
// only whitespace after it (CodeRabbit #537). Content after the closer
// (e.g. `{# ... #}<p>x</p>`) means the line is not a standalone comment
// line and must not silence the next line. `//`, `#` and `*` lines have no
// closer, so the rest of the line is comment by definition.
const OWN_COMMENT_ONLY_LINE_RE = /^\s*(?:\/\/.*|\/\*.*\*\/|\{\s*\/\*.*\*\/\s*\}|\{\{--.*--\}\}|\{\{!.*\}\}|\{#.*#\}|<%#.*%>|\{%-?\s*comment\s*-?%\}.*\{%-?\s*endcomment\s*-?%\}|\{%-?\s*#.*%\}|\*.*|<!--.*-->|#.*)\s*$/;
const OPENING_TAG_LINE_RE = /^\s*<([A-Za-z][\w:.-]*)(?=[\s/<>]|$)/;

// True when the text before a directive ends inside a template comment
// opened by `opener` and not yet closed by `closer` (CodeRabbit #537).
function insideTemplateComment(before, opener, closer) {
  const openAt = before.lastIndexOf(opener);
  return openAt !== -1 && !before.slice(openAt + opener.length).includes(closer);
}

function lineMatchesIgnoreDirective(lineText, ruleId) {
  if (!lineText) return false;
  const m = IGNORE_DIRECTIVE_RE.exec(lineText);
  if (!m) return false;
  if (m[1]) return m[1].split(/\s*,\s*|\s+/).includes(ruleId);
  const rest = lineText.slice(m.index + m[0].length);
  // A bare directive silences the line only when the comment closes right
  // after it (issue #502): --> and */ join --, : and end-of-line as closers.
  if (/^\s*(?:$|-->|\*\/|--?(?=\s|$)|:)/.test(rest)) return true;
  // Template closers (--}}, }}, #}, %>) only count when the directive sits
  // inside a matching template comment: a bare {{ }} expression is not a
  // comment, so its }} must not silence the line (CodeRabbit #537). The long
  // Handlebars comment {{!-- ... --}} needs its own check: an interpolation
  // example such as {{name}} inside it contains }} which would end the
  // short {{! test early, even though the comment is still open.
  const before = lineText.slice(0, m.index);
  if (/^\s*(?:--}}|}})/.test(rest) && (insideTemplateComment(before, "{{!", "}}") || insideTemplateComment(before, "{{!--", "--}}") || insideTemplateComment(before, "{{--", "--}}"))) return true;
  if (/^\s*#\}/.test(rest) && insideTemplateComment(before, "{#", "#}")) return true;
  if (/^\s*%>/.test(rest) && insideTemplateComment(before, "<%#", "%>")) return true;
  // Liquid (issue #832): {% endcomment %} closes a {% comment %} block, and %} closes an inline {% # comment.
  const liquidTag = before.slice(before.lastIndexOf("{%"));
  if (/^\s*\{%-?\s*endcomment\s*-?%\}/.test(rest) && /^\{%-?\s*comment\s*-?%\}/.test(liquidTag)) return true;
  if (/^\s*-?%\}/.test(rest) && /^\{%-?\s*#/.test(liquidTag) && !liquidTag.includes("%}")) return true;
  return false;
}

function skipTypeArguments(text, at) {
  if (text[at] !== "<") return at;
  let depth = 0;
  let quote = null;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"' || c === "`") {
      quote = c;
    } else if (c === "=" && text[i + 1] === ">") {
      i++;
    } else if (c === "<") {
      depth++;
    } else if (c === ">") {
      if (--depth === 0) return i + 1;
    }
  }
  return -1;
}

// Record [start, end) offsets of opening tags whose immediately preceding
// line is a comment-only ignore directive, using `skipTypeArguments` and
// `tagEnd` so generic TSX components and arrow functions (`=>`) work and child
// text matches anchored at the closing `>` remain reportable.
function collectIgnoredTagRanges(code, lines, starts) {
  const ranges = [];
  for (let i = 1; i < lines.length; i++) {
    const commentLine = lines[i - 1];
    if (!OWN_COMMENT_ONLY_LINE_RE.test(commentLine) || !IGNORE_DIRECTIVE_RE.test(commentLine)) continue;
    const codeLine = code.slice(starts[i], starts[i] + lines[i].length);
    const tagMatch = OPENING_TAG_LINE_RE.exec(codeLine);
    if (!tagMatch) continue;
    const openIdx = starts[i] + tagMatch[0].indexOf("<");
    const afterName = starts[i] + tagMatch[0].length;
    const afterTypeArgs = skipTypeArguments(code, afterName);
    if (afterTypeArgs === -1 || (afterTypeArgs > afterName && !/^[\s/>]/.test(code.slice(afterTypeArgs)))) {
      continue;
    }
    const expressions = [];
    const closeIdx = tagEnd(code, afterTypeArgs, (open, close) => expressions.push([open, close]));
    if (closeIdx !== -1 && !hasUnexpectedOpenAngle(code, afterTypeArgs, closeIdx, expressions)) {
      ranges.push({ start: openIdx, end: closeIdx, commentLine });
    }
  }
  return ranges;
}

// A trailing comment silences its own line; a comment on a line of its own
// silences the next line, or an opening tag starting on the next line.
function ignoredByComment(lines, line, ruleId, index = -1, tagRanges = null) {
  if (lineMatchesIgnoreDirective(lines[line - 1], ruleId)) return true;
  const previous = lines[line - 2];
  if (OWN_COMMENT_ONLY_LINE_RE.test(previous || "") && lineMatchesIgnoreDirective(previous, ruleId)) {
    return true;
  }
  if (index >= 0 && tagRanges) {
    for (const range of tagRanges) {
      if (index >= range.start && index < range.end && lineMatchesIgnoreDirective(range.commentLine, ruleId)) {
        return true;
      }
    }
  }
  return false;
}

function clipSnippet(text) {
  const head = text.slice(0, 120);
  return text.length > 120 && /[\ud800-\udbff]$/.test(head) ? head.slice(0, -1) : head;
}

function scanSource(text, file, options = {}) {
  const stack = options.stack || stackForFile(file);
  if (!stack) return [];
  let code = blankComments(blankTemplateComments(text, file), commentStack(file, stack), file);
  // Android's tools: attributes exist only in the layout preview; the build strips them and the
  // user never sees the value. Keep the offsets, blank the value (issue #1041).
  if (stack === "xml") code = code.replace(/(\s)tools:[\w-]+\s*=\s*(?:"[^"]*"|'[^']*')/g, (m) => m.replace(/[^\n]/g, " "));
  // an ARB "@key" description or an xcstrings "comment" is a note for translators, not copy (#1158)
  if(stack === "localized") {
    code = blankResourceMetadata(code);
  }

  // Issue #752: a file that declares the android namespace is Android whatever its root tag, read with comments blanked.
  if (stack === "xml" && !/<(?:LinearLayout|ConstraintLayout|TextView|FrameLayout|RelativeLayout|MaterialCardView|CardView|manifest|application|shape|gradient|resources|androidx\.|android\.support\.|com\.google\.android\.material\.)/.test(text) && !/xmlns:android\s*=\s*["']http:\/\/schemas\.android\.com\/apk\/res\/android["']/.test(code)) return [];
  const starts = lineStarts(text);
  const lines = text.split("\n");
  const ignoreRules = new Set(options.ignoreRules || []);
  const kind = options.kind || "unknown";
  let tagRanges;
  const getTagRanges = () => {
    if (tagRanges === undefined) {
      tagRanges = IGNORE_DIRECTIVE_RE.test(text) ? collectIgnoredTagRanges(code, lines, starts) : null;
    }
    return tagRanges;
  };
  const findings = [];
  for (const rule of rules) {
    if (ignoreRules.has(rule.id)) continue;
    if (rule.stacks && !rule.stacks.includes(stack)) continue;
    if (rule.platforms && kind !== "unknown" && !rule.platforms.includes(kind)) continue;
    const seen = new Set();
    for (const index of rule.find({ code, stack, file })) {
      const line = lineAt(starts, index);
      if (seen.has(line) || ignoredByComment(lines, line, rule.id, index, getTagRanges())) continue;
      seen.add(line);
      findings.push({
        rule: rule.id,
        family: rule.family,
        severity: rule.severity,
        file,
        line,
        snippet: clipSnippet(lines[line - 1].trim()),
        message: rule.message,
        fix: rule.fix,
      });
    }
  }
  return findings;
}

function scan(targets, opts = {}) {
  const findings = [];
  const unreadable = [];
  const skipped = [];
  const kindCache = new Map();
  const counted = new Set();
  const reported = new Set();
  const cwd = process.cwd();
  const realCwd = realPath(cwd);
  // The path as given, unless it leaves the current folder only because one
  // side went through a symlink (issue #452).
  const display = (file, real) => (relativeWithin(cwd, file) ?? relativeWithin(realCwd, real) ?? path.relative(cwd, file)) || file;
  let filesScanned = 0;
  for (const target of targets) {
    const root = path.resolve(target);
    const realRoot = realPath(root);
    const resolved = (file) => realRoot + file.slice(root.length);
    let isDirectory;
    try {
      isDirectory = fs.statSync(root).isDirectory();
    } catch {
      throw new Error(`Cannot read ${target}`);
    }
    const config = loadConfig(isDirectory ? root : path.dirname(root));
    const ignoreRules = [...config.ignoreRules, ...(opts.ignoreRules || [])];
    const unreadableDirs = [];
    for (const file of walk(root, opts, [], unreadableDirs)) {
      const real = resolved(file);
      if (ignoredPath(file, config, real)) continue;
      const rel = display(file, real);
      let text;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch {
        if (!unreadable.includes(rel)) unreadable.push(rel);
        continue;
      }
      if (text.length > MAX_FILE_CHARS) {
        if (!skipped.includes(rel)) skipped.push(rel);
        continue;
      }
      if (!counted.has(rel)) {
        counted.add(rel);
        filesScanned++;
      }
      let kind = opts.platform || projectKind(path.dirname(file), kindCache);
      // Native files cannot be a website just because its package.json is above them (issue #1039).
      if (!opts.platform && kind === "web" && ["swift", "kotlin", "dart", "xml"].includes(stackForFile(file))) {
        kind = "unknown";
      }
      for (const finding of scanSource(text, rel, { ignoreRules, kind })) {
        const key = JSON.stringify([finding.file, finding.rule, finding.line, finding.message]);
        if (reported.has(key)) continue;
        reported.add(key);
        findings.push(finding);
      }
    }
    for (const dir of unreadableDirs) {
      const rel = display(dir, resolved(dir));
      if (!unreadable.includes(rel)) unreadable.push(rel);
    }
  }
  findings.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || byCode(a.file, b.file) || a.line - b.line);
  // A scan that read zero files is not a clean scan: a typo'd folder, an
  // Objective-C/Java-only folder, or the wrong subdirectory would otherwise
  // print a clean result and exit 0, reading as a pass in CI when nothing
  // was checked. Flag it the same way unreadable files make a scan incomplete.
  const where = targets.length ? targets.join(", ") : ".";
  const message = filesScanned === 0
    ? skipped.length
      ? `No source files under ${where} could be scanned: ${skippedText(skipped)}. The scan checked nothing.`
      : `No supported source files under ${where} (${[...Object.keys(STACK_BY_EXT), ...Object.keys(STACK_BY_SUFFIX)].join(", ")}). The scan checked nothing.`
    : undefined;
  return { version: VERSION, filesScanned, unreadable, skipped, findings, ...(message ? { message } : {}) };
}

function skippedText(skipped) {
  const limit = MAX_FILE_CHARS.toLocaleString("en-US");
  return skipped.length === 1
    ? `1 file over ${limit} characters was skipped (${skipped[0]})`
    : `${skipped.length} files over ${limit} characters were skipped (${skipped.join(", ")})`;
}

// ---------- output ----------

// "1 file", "2 files": the noun agrees with the number before it (#1035).
const counted = (n, noun) => `${n} ${n === 1 ? noun : `${noun}s`}`;

function formatText(result) {
  const { findings, filesScanned } = result;
  const out = [];
  if (findings.length === 0) {
    out.push(filesScanned === 0 && result.message
      ? result.message
      : `Dr. Unslopovich found nothing in ${counted(filesScanned, "file")}. Suspicious, but fine.`);
  } else {
    const count = (s) => findings.filter((f) => f.severity === s).length;
    const files = new Set(findings.map((f) => f.file)).size;
    const parts = ["critical", "noticeable", "minor"].filter((s) => count(s)).map((s) => `${count(s)} ${s}`);
    out.push(`${counted(findings.length, "finding")} in ${files} of ${counted(filesScanned, "file")} (${parts.join(", ")})`);
    const sorted = findings.slice().sort((a, b) => byCode(a.file, b.file) || a.line - b.line);
    const longestLine = new Map();
    for (const f of sorted) longestLine.set(f.file, Math.max(longestLine.get(f.file) || 0, String(f.line).length));
    let current = null;
    for (const f of sorted) {
      if (f.file !== current) {
        current = f.file;
        out.push("");
      }
      const where = `${f.file}:${f.line}`.padEnd(f.file.length + 1 + longestLine.get(f.file));
      out.push(`${where}  ${f.severity.padEnd(10)}  ${f.rule.padEnd(ruleIdWidth())}  ${f.message}`);
    }
    out.push("", "Fixes: npx unslop-anything detect --list-rules");
  }
  if (result.skipped.length && filesScanned > 0) {
    const n = result.skipped.length;
    out.push(`Skipped ${counted(n, "file")} over ${MAX_FILE_CHARS.toLocaleString("en-US")} characters: ${result.skipped.join(", ")}`);
  }
  out.push("Static checks only. Nothing was run, profiled, or tapped. A clean scan is not a clean bill of health.");
  return out.join("\n");
}

// #1419: pad to the longest rule id so every message starts in the same column
let idWidth = 0;
function ruleIdWidth() {
  if(!idWidth) {
    idWidth = Math.max(...rules.map((r) => r.id.length));
  }

  return idWidth;
}

function listRules() {
  // A rule with no stacks or platforms restriction applies everywhere;
  // --list-rules shows that as "all" instead of hiding the field.
  const show = (v) => (v ? v.join(", ") : "all");
  const width = ruleIdWidth();
  const indent = " ".repeat(width + 2);

  return rules
    .map((r) => `${r.id.padEnd(width)}  ${r.severity.padEnd(10)}  ${r.family.padEnd(15)}  ${r.message}\n${indent}Fix: ${r.fix}\n${indent}Stacks: ${show(r.stacks)} | Platforms: ${show(r.platforms)}`)
    .join("\n");
}

function listRulesJson() {
  return JSON.stringify(rules.map((r) => ({
    id: r.id,
    severity: r.severity,
    family: r.family,
    message: r.message,
    fix: r.fix,
    stacks: r.stacks ? [...r.stacks] : "all",
    platforms: r.platforms ? [...r.platforms] : "all",
  })), null, 2);
}

// SARIF 2.1.0 for GitHub code scanning (github/codeql-action/upload-sarif): one rule per detector
// rule and one result per finding. Plain JSON, so it needs no SDK. A relative path stays a relative
// URI (GitHub resolves it against the repository root), each segment percent-encoded so a space or
// a "#" in a folder name stays part of the path; an absolute path becomes a file: URL.
const SARIF_LEVEL = { critical: "error", noticeable: "warning", minor: "note" };

function sarifUri(file) {
  if (path.isAbsolute(file)) return require("url").pathToFileURL(file).href;
  return file.split(path.sep).map(encodeURIComponent).join("/");
}

function toSarif(result) {
  const index = new Map(rules.map((r, i) => [r.id, i]));
  const notifications = result.unreadable.map((file) => ({
    level: "error",
    message: { text: "Could not read this file. The scan is incomplete." },
    locations: [{ physicalLocation: { artifactLocation: { uri: sarifUri(file) } } }],
  }));
  if (result.filesScanned === 0 && !result.unreadable.length) {
    notifications.push({ level: "error", message: { text: result.message } });
  }
  const invocation = { executionSuccessful: !notifications.length };
  const skippedNotes = result.skipped.map((file) => ({
    level: "warning",
    message: { text: `Skipped: over ${MAX_FILE_CHARS.toLocaleString("en-US")} characters.` },
    locations: [{ physicalLocation: { artifactLocation: { uri: sarifUri(file) } } }],
  }));
  if (notifications.length || skippedNotes.length) invocation.toolExecutionNotifications = [...notifications, ...skippedNotes];
  return JSON.stringify({
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: {
        driver: {
          name: "unslop-anything",
          informationUri: "https://github.com/erkamyaman/unslop-anything",
          rules: rules.map((r) => ({
            id: r.id,
            shortDescription: { text: r.message },
            fullDescription: { text: `${r.message} ${r.fix}` },
            help: { text: r.fix },
            defaultConfiguration: { level: SARIF_LEVEL[r.severity] },
            properties: { family: r.family, severity: r.severity },
          })),
        },
      },
      invocations: [invocation],
      results: result.findings.map((f) => ({
        ruleId: f.rule,
        ruleIndex: index.get(f.rule),
        level: SARIF_LEVEL[f.severity],
        message: { text: f.message },
        locations: [{
          physicalLocation: {
            artifactLocation: { uri: sarifUri(f.file) },
            region: { startLine: f.line, snippet: { text: f.snippet } },
          },
        }],
      })),
    }],
  }, null, 2);
}

const USAGE = `Usage: unslop-anything detect [paths...] [--json | --sarif [file.sarif]] [--platform mobile|web|universal] [--fail-on critical|noticeable|minor] [--ignore rule,rule] [--include-tests] [--list-rules] [-v | --version]

Scans mobile and web source for generated-looking UI, website-in-a-phone patterns,
and accessibility and motion defaults. The platform comes from the nearest
package.json; --platform overrides it.
--sarif prints SARIF 2.1.0 for GitHub code scanning, or writes it to the .sarif or .json file named after it.
Exit code: 0 clean, 2 findings at or above --fail-on (default minor), 1 error.
Silence one line with a comment: unslop-anything-ignore <rule-id>
Project config: .unslop-anything/config.json  { "ignoreRules": [], "ignorePaths": [] }`;

// #1432: --fail-on=noticeable is the same as --fail-on noticeable
function splitFlagValue(arg) {
  const m = /^(--(?:platform|fail-on|ignore|sarif))=([\s\S]*)$/.exec(arg);
  if(!m) {
    return [arg];
  }

  return [m[1], m[2]];
}

function main(argv) {
  const args = argv.flatMap(splitFlagValue);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  // -v is the short form of --version, as in the installer (issue #478), unless it is the value of an option.
  if (args.some((arg, i) => (arg === "--version" || arg === "-v") && !["--platform", "--fail-on", "--ignore"].includes(args[i - 1]))) {
    console.log(PACKAGE_VERSION);
    return 0;
  }
  if (args.includes("--list-rules")) {
    console.log(args.includes("--json") ? listRulesJson() : listRules());
    return 0;
  }
  const json = args.includes("--json");
  const sarif = args.includes("--sarif");
  let sarifFile = null;
  let sarifSeen = false;
  if (json && sarif) {
    console.error("Choose one of --json and --sarif.");
    return 1;
  }
  const includeTests = args.includes("--include-tests");
  let platform = null;
  let failOn = "minor";
  const ignoreRules = [];
  const targets = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--platform") {
      platform = args[++i];
      if (!platform || platform.startsWith("--")) {
        console.error("Missing value for --platform. Choose from mobile, web, universal.");
        return 1;
      }
      if (!["mobile", "web", "universal"].includes(platform)) {
        console.error(`Unknown platform: ${platform}. Choose from mobile, web, universal.`);
        return 1;
      }
    } else if (a === "--fail-on") {
      failOn = args[++i];
      if (!failOn || failOn.startsWith("--")) {
        console.error("Missing value for --fail-on. Choose from critical, noticeable, minor.");
        return 1;
      }
      if (!Object.prototype.hasOwnProperty.call(SEVERITY_RANK, failOn)) {
        console.error(`Unknown severity: ${failOn}. Choose from critical, noticeable, minor.`);
        return 1;
      }
    } else if (a === "--ignore") {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) {
        console.error(
          "Missing value for --ignore. Pass rule ids separated by commas; see --list-rules."
        );
        return 1;
      }
      i++;
      // Trim whitespace around commas so prose-style lists like "a, b" work (issue #1036).
      const ids = value.split(",").map((id) => id.trim()).filter(Boolean);
      if (!ids.length) {
        console.error("Missing value for --ignore. Pass rule ids separated by commas; see --list-rules.");
        return 1;
      }
      ignoreRules.push(...ids);
    } else if (a === "--sarif") {
      // The value is a file only when it looks like one, so `--sarif src/` still scans src/.
      if (sarifSeen) {
        console.error("--sarif takes at most one file and can be given only once.");
        return 1;
      }
      sarifSeen = true;
      const value = args[i + 1];
      if (value === "") {
        console.error("Missing value for --sarif. Pass a .sarif or .json file.");
        return 1;
      }
      if (value && !value.startsWith("--") && /\.(sarif|json)$/i.test(value)) sarifFile = args[++i];
    } else if (!a.startsWith("-")) targets.push(a);
    else if (!["--json", "--include-tests"].includes(a)) {
      console.error(`Unknown option ${a}\n\n${USAGE}`);
      return 1;
    }
  }
  const unknown = unknownRuleIds(ignoreRules);
  if (unknown.length) {
    console.error(`Unknown rule: ${unknown.join(", ")}. See --list-rules.`);
    return 1;
  }
  let result;
  try {
    result = scan(targets.length ? targets : ["."], { includeTests, ignoreRules, platform });
  } catch (err) {
    console.error(err.message);
    return 1;
  }
  if (result.filesScanned === 0 && !json && !sarif && !result.unreadable.length) {
    console.error(result.message);
    return 1;
  }
  if (sarif) {
    const text = toSarif(result);
    if (sarifFile) {
      const temp = `${sarifFile}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(temp, text + "\n");
        fs.renameSync(temp, sarifFile);
      } catch (err) {
        try {
          fs.rmSync(temp, { force: true });
        } catch {}
        console.error(`Could not write ${sarifFile}: ${err.message.split(temp).join(sarifFile)}`);
        return 1;
      }
    } else console.log(text);
  } else console.log(json ? JSON.stringify(result, null, 2) : formatText(result));
  if (result.unreadable.length) {
    console.error(`Could not read ${result.unreadable.length} file(s): ${result.unreadable.join(", ")}. The scan is incomplete.`);
    return 1;
  }
  if (result.filesScanned === 0) {
    console.error(result.message);
    return 1;
  }
  // Findings below --fail-on are still printed; only findings at or above
  // the threshold fail the scan. SEVERITY_RANK orders critical (0) above
  // noticeable (1) above minor (2), so a finding fails when its rank is
  // at most the threshold's rank. Default minor keeps today's behavior.
  const failing = result.findings.some((f) => SEVERITY_RANK[f.severity] <= SEVERITY_RANK[failOn]);
  return failing ? 2 : 0;
}

module.exports = { rules, scan, scanSource, blankComments, blankTemplateComments, commentStack, stringLiterals, dartRawQuote, isSlopHue, main, walk, loadConfig, ignoredPath, stackForFile, jsxCanStart, regexInExpression, skipRegex, STACK_BY_EXT, SKIP_DIRS, SKIP_FILE, TEST_FILE, TEST_FILE_NATIVE, TEST_DIR };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
