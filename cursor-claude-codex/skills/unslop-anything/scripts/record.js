#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const { walk, loadConfig, ignoredPath, stackForFile, blankComments, blankTemplateComments, commentStack, stringLiterals, dartRawQuote, jsxCanStart, regexInExpression, skipRegex } = require("./detect.js");

const BRACE_LIMIT = 4000;

const KINDS = [
  ["link", "links"],
  ["field", "fields"],
  ["handler", "handlers"],
  ["testid", "test ids"],
  ["id", "ids"],
  ["route", "routes"],
  ["file", "files"],
];

const usage = `Usage:
  node record.js [paths...]           record the wiring before a treatment
  node record.js --check [paths...]   check that nothing recorded went missing
Options:
  --file <path>   where the record lives (default .unslop-anything/wiring.json)
  --json          print the result as JSON`;

// index just past the ")" matching the "(" at `at`, or -1; bounded so hostile input cannot stall record
function closeParen(text, at) {
  let depth = 0;
  let quote = "";
  for (let i = at; i < text.length && i < at + 4000; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")" && --depth === 0) {
      return i + 1;
    }
  }
  return -1;
}

function callee(expression) {
  let body = expression
    .trim()
    .replace(/^async\s+/, "")
    .replace(/^(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{?\s*/, "")
    .replace(/^function\s*\w*\s*\([^()]*\)\s*\{\s*/, "")
    .replace(/^\{\s*/, "");
  // #1626: a leading e.preventDefault(); or event.stopPropagation(); on the handler's own
  // parameter is not the work the handler does, so name the call after it. Alone, it is still named.
  const param = /^(?:async\s+)?(?:function\s*\w*\s*)?\(\s*([A-Za-z_$][\w$]*)|^(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/.exec(expression.trim());
  const event = param && (param[1] || param[2]);
  if (event && event !== "function") {
    const cancel = new RegExp(`^${event.replace(/\$/g, "\\$")}\\??\\.(?:preventDefault|stopPropagation)(?:\\?\\.)?\\s*\\(\\s*\\)\\s*(?:;\\s*|\\n\\s*)(?=[^\\s}])`);
    for (let lead; (lead = cancel.exec(body)); ) {
      body = body.slice(lead[0].length);
    }
  }
  // #1556: a Swift handler wraps its call in try/await and often a Task,
  // so strip those prefixes to reach the call itself
  for(let prev = ""; prev !== body; ) {
    prev = body;
    body = body
      .replace(/^(?:(?:await|return|void|try)\s+|try[?!]\s*)+/, "")
      .replace(/^Task(?:\.detached)?\s*(?:\([^()]*\))?\s*\{\s*/, "");
  }
  // #1555: a conditional body names the call inside it, not the if: { if (enabled) { vm.open() } }
  while (/^if\s*\(/.test(body)) {
    const end = closeParen(body, body.indexOf("("));
    if (end === -1) break;
    body = body.slice(end).replace(/^\s*(?:\{\s*)?/, "").replace(/^return(?:@[A-Za-z_$][\w$]*)?\s*(?:;|\r?\n)\s*/, "").replace(/^(?:await|return|void)\s+/, "");
  }
  // #1412: a Kotlin method reference keeps its method, vm::save and ::logOut
  const ref = /^((?:[A-Za-z_$][\w$.]*)?::[A-Za-z_$][\w$]*)/.exec(body);
  if(ref) {
    return ref[1];
  }

  const m = /^[!]?\s*([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)/.exec(body);
  return m ? m[1].replace(/\?\./g, ".") : null;
}

function valueAfter(code, at) {
  const rest = code.slice(at);
  const quoted = /^\s*(["'`])([\s\S]*?)\1/.exec(rest);
  if (quoted) return quoted[2];
  if (/^\s*\{/.test(rest)) {
    const open = at + rest.indexOf("{");
    let depth = 0;
    for (let i = open; i < code.length && i < open + BRACE_LIMIT; i++) {
      if (code[i] === "{") depth++;
      else if (code[i] === "}" && --depth === 0) return code.slice(open + 1, i);
    }
    return null;
  }
  const bare = /^\s*((?:[A-Za-z_$][\w$.]*)?::[A-Za-z_$][\w$]*|[A-Za-z_$][\w$.]*)/.exec(rest);
  return bare ? bare[1] : null;
}

// #1560: Pair braces once so unclosed Button actions do not rescan each other.
function braceEnds(code) {
  const ends = new Map();
  const opens = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "{") opens.push(i);
    else if (code[i] === "}" && opens.length) {
      const open = opens.pop();
      if (i - open < BRACE_LIMIT) ends.set(open, i);
    }
  }
  return ends;
}

// #1622: braceEnds for template expressions: a quote inside braces opens a JS string, so the
// `}` in onclick={() => alert("}")} does not end the expression. Text outside braces is prose,
// where quotes mean nothing. One pass; a quote with no closer is read as a plain character.
function expressionBraceEnds(code) {
  const ends = new Map();
  const opens = [];
  const unclosed = {};
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === "{") opens.push(i);
    else if (ch === "}" && opens.length) {
      const open = opens.pop();
      if (i - open < BRACE_LIMIT) ends.set(open, i);
    } else if (opens.length && ch === "/" && regexInExpression(code, i)) {
      i = skipRegex(code, i) - 1;
    } else if (opens.length && (ch === '"' || ch === "'" || ch === "`") && !(i >= (unclosed[ch] ?? Infinity))) {
      let j = i + 1;
      while (j < code.length && code[j] !== ch) j += code[j] === "\\" ? 2 : 1;
      if (j >= code.length) unclosed[ch] = i;
      else i = j;
    }
  }
  return ends;
}

function jsQuoteEnd(code, from) {
  const quote = code[from];
  for (let i = from + 1; i < code.length; i++) {
    if (code[i] === "\\") i++;
    else if (code[i] === quote) return i + 1;
    else if (code[i] === "\n" || code[i] === "\r") return i;
  }
  return code.length;
}

// #1774: index real JSX opening tags and expression braces in one pass. JSX
// prose is not JavaScript; quoted props are opaque, but every braced prop and
// child can re-enter JS and contain another JSX element. No recursive rescans.
function jsMarkup(code, allowJsx) {
  const tags = new Set();
  const ends = new Map();
  const opaque = [];
  const comments = new Map();
  const frames = [{ kind: "code", braces: [] }];
  const tag = /<(\/?)([A-Za-z_$][\w$:.-]*)(?=[\s/>])|<(\/?)>/y;
  const textEnd = /[<{]/g;
  const expression = (at) => frames.push({ kind: "code", braces: [at], expression: true });
  const beforeComments = (at, space) => {
    let before = at;
    for (let i = at; i > 0;) {
      if (comments.has(i)) before = i = comments.get(i);
      else if (space.test(code[i - 1])) i--;
      else break;
    }
    return before;
  };
  for (let i = 0; i < code.length;) {
    const frame = frames[frames.length - 1];
    const ch = code[i];
    if (frame.kind === "template") {
      // Only raw template text is opaque. Enter JavaScript at each unescaped ${.
      const start = frame.start;
      while (i < code.length && code[i] !== "`" && !code.startsWith("${", i)) {
        i += code[i] === "\\" ? 2 : 1;
      }
      if (code.startsWith("${", i)) {
        opaque.push([start, i + 1]);
        expression(i + 1);
        i += 2;
      } else {
        i = Math.min(i + 1, code.length);
        opaque.push([start, i]);
        frames.pop();
      }
      continue;
    }
    if (frame.kind === "tag") {
      if (ch === '"' || ch === "'") {
        const close = code.indexOf(ch, i + 1);
        const stop = close === -1 ? code.length : close + 1;
        opaque.push([i, stop]);
        i = stop;
        continue;
      }
      if (ch === "{") expression(i);
      else if (ch === ">") {
        frames.pop();
        if (frame.closing) {
          if (frames[frames.length - 1].name === frame.name) frames.pop();
        } else {
          if (frame.name) tags.add(frame.start);
          if (code[i - 1] !== "/") frames.push({ kind: "text", name: frame.name });
        }
      } else if (ch === "<") {
        // An unmatched tag is not allowed to swallow the next candidate.
        frames.pop();
        continue;
      }
    } else {
      if (allowJsx && ch === "<") {
        tag.lastIndex = i;
        const m = tag.exec(code);
        const before = comments.size ? beforeComments(i, /\s/) : i;
        const tail = code.slice(Math.max(0, before - 64), before);
        const canStart = frame.kind === "text" || jsxCanStart(code, before) ||
          /(?:[;\n]\s*|\bexport\s+default\s*)$/.test(tail) ||
          (before !== i && code.slice(before, i).includes("\n"));
        if (m && canStart && !(frame.kind === "code" && (m[1] || m[3] ||
            /^\s+extends\b/.test(code.slice(tag.lastIndex, tag.lastIndex + 32))))) {
          frames.push({ kind: "tag", start: i, name: m[2] ?? "", closing: Boolean(m[1] || m[3]) });
          i = m[2] ? tag.lastIndex : tag.lastIndex - 1; // fragments include their closing angle
          continue;
        }
      }
      if (frame.kind === "text") {
        if (ch === "{") expression(i);
        else {
          textEnd.lastIndex = i + 1;
          const stop = textEnd.exec(code)?.index ?? code.length;
          opaque.push([i, stop]);
          i = stop;
          continue;
        }
      } else if (ch === "`") {
        frames.push({ kind: "template", start: i++ });
        continue;
      } else if (ch === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
        // Mask only actual JavaScript comments, not comment-like template text.
        const line = code[i + 1] === "/";
        const end = code.indexOf(line ? "\n" : "*/", i + 2);
        const stop = end === -1 ? code.length : end + (line ? 0 : 2);
        comments.set(stop, i);
        opaque.push([i, stop]);
        i = stop;
        continue;
      } else if (ch === '"' || ch === "'" ||
                 (ch === "/" && regexInExpression(code, comments.size ? beforeComments(i, /[ \t]/) : i))) {
        const stop = ch === "/" ? skipRegex(code, i) : jsQuoteEnd(code, i);
        opaque.push([i, stop]);
        i = stop;
        continue;
      } else if (ch === "{") frame.braces.push(i);
      else if (ch === "}" && frame.braces.length) {
        const open = frame.braces.pop();
        if (i - open < BRACE_LIMIT) ends.set(open, i);
        if (frame.expression && frame.braces.length === 0) {
          frames.pop();
          const parent = frames[frames.length - 1];
          if (parent.kind === "template") parent.start = i + 1;
        }
      }
    }
    i++;
  }
  // Leave the text intact for indices and attributes, except for JS comments.
  const parts = [];
  let start = 0;
  for (const [to, from] of comments) {
    parts.push(code.slice(start, from), code.slice(from, to).replace(/[^\r\n]/g, " "));
    start = to;
  }
  parts.push(code.slice(start));
  return { tags, ends, opaque, source: parts.join("") };
}

// valueAfter stops at a Dart closure's parameter list, so read past it here (issue #1355)
function closureBody(code, at) {
  const head = /^\([^()]*\)\s*(?:async\s*)?(?:=>|\{)\s*/.exec(code.slice(at, at + 200));
  if (!head) {
    return null;
  }

  return code.slice(at + head[0].length, at + 200);
}

function routeTagProps(code, from, prop = "path", ends) {
  // the whole attribute name: `data-name=` is not `name=` (issue #1632)
  const before = new RegExp(String.raw`(?:^|\s)(?:v-bind:|:)?${prop}\s*=\s*$`);
  let top = "";
  let depth = 0;
  let q = "";
  let keepQ = false;
  let keepBrace = false;

  for(let i = from; i < code.length; i++) {
    const ch = code[i];
    if(q) {
      if(keepQ) top += ch;
      if(ch === "\\") {
        if(keepQ && i + 1 < code.length) top += code[i + 1];
        i++;
        continue;
      }

      if(ch === q) {
        q = "";
        keepQ = false;
      }

      continue;
    }

    if(ch === '"' || ch === "'" || ch === "`") {
      keepQ = (depth === 0 && before.test(top)) || keepBrace;
      if(keepQ) top += ch;
      q = ch;
      continue;
    }

    if(ch === "{") {
      const end = ends?.get(i);
      if (end !== undefined) {
        top += depth === 0 && before.test(top) ? code.slice(i, end + 1) : " ";
        i = end;
        continue;
      }
      if(depth === 0) {
        keepBrace = before.test(top);
      }

      if(keepBrace) top += ch;
      depth++;
      continue;
    }

    if(ch === "}") {
      if(depth > 0) {
        depth--;
        if(keepBrace) {
          top += ch;
          if(depth === 0) keepBrace = false;
        } else if(depth === 0) {
          // JSX allows `component={Home}name="Home"`: keep the props apart once the value is dropped
          top += " ";
        }
      }

      continue;
    }

    if(depth === 0) {
      if(ch === ">") {
        return { top, end: i };
      }

      top += ch;
    } else if(keepBrace) {
      top += ch;
    }
  }

  return null;
}

// #1774: read the final top-level writes to an object-valued router prop. Nested
// query/params objects are not destinations, and an unknown write can override one.
function objectLinkValue(value) {
  if (value.length > BRACE_LIMIT) return null;
  const object = /^\s*\{([\s\S]*)\}\s*$/.exec(value);
  if (!object) return null;
  const body = object[1];
  const destinations = new Map();
  let depth = 0;
  let start = 0;
  const readEntry = (end) => {
    const entry = body.slice(start, end).trim();
    if (/^(?:\.\.\.|(?:(?:get|set|async)\s+|(?:async\s*)?\*\s*)?\[)/.test(entry)) {
      destinations.clear();
    } else {
      const key = /^(?:(?:get|set|async)\s+|(?:async\s*)?\*\s*)?(?:(name|path|pathname)|"(name|path|pathname)"|'(name|path|pathname)')(?=\s*(?:[:(]|$))/.exec(entry);
      if (!key) return;
      const literal = /^\s*:\s*(["'`])([^"'\x60\s{}\\]+)\1\s*$/.exec(entry.slice(key[0].length));
      destinations.set(key[1] ?? key[2] ?? key[3], literal?.[2] ?? null);
    }
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      for (i++; i < body.length; i++) {
        if (body[i] === "\\") i++;
        else if (body[i] === ch) break;
      }
    } else if (ch === "/" && regexInExpression(body, i)) {
      i = skipRegex(body, i) - 1;
    } else if ("{[(".includes(ch)) depth++;
    else if ("}])".includes(ch)) {
      if (--depth < 0) return null;
    } else if (ch === "," && depth === 0) {
      readEntry(i);
      start = i + 1;
    }
  }
  if (depth !== 0) return null;
  readEntry(body.length);
  // Router-specific precedence is unknown: do not guess from key order.
  const [first, ...others] = destinations.values();
  return first != null && others.every((value) => value === first) ? first : null;
}

// #1801: stay inside Angular route arrays and their children; an unrelated
// settings object's redirectTo key is not part of the wiring.
function angularRedirects(code, file, add) {
  const spans = new Map();
  const literals = stringLiterals(code, "js", { skipJsRegex: true, regexSpans: spans });
  const literalStarts = new Set();
  for (const lit of literals) {
    spans.set(lit.start, lit.from + lit.contents.length + Number(Boolean(lit.closed)));
    if (lit.closed) literalStarts.add(lit.from);
  }

  const angularSource = /(?:^|[./\\-])(?:routes|routing)(?:\.module)?\.[cm]?[jt]sx?$/.test(file)
    || literals.some((lit) => lit.contents === "@angular/router");
  // A local alias counts only if it imports Angular's Routes, not an application type.
  const routesTypes = new Set(["Routes"]);
  for (const m of code.matchAll(/\bimport\s+(?:type\s+)?\{([^{}]*)\}\s*from\s*(["'])@angular\/router\2/dg)) {
    if (!literalStarts.has(m.indices[2][0] + 1)) continue;
    for (const specifier of m[1].split(",")) {
      const alias = /^\s*(?:type\s+)?Routes\s+as\s+([A-Za-z_$][\w$]*)\s*$/.exec(specifier);
      if (alias) routesTypes.add(alias[1]);
    }
  }

  const routeArrays = new Set();
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*([A-Za-z_$][\w$]*(?:\s*\[\s*\])?))?\s*=\s*(\[)/dg)) {
    const type = m[2];
    const isRoutes = type ? routesTypes.has(type) || /^Route\s*\[\s*\]$/.test(type)
      : angularSource && /^(?:routes|[\w$]+Routes)$/.test(m[1]);
    if (isRoutes) routeArrays.add(m.indices[3][0]);
  }
  if (angularSource) {
    for (const m of code.matchAll(/(?<![\w$.])(?:provideRouter|RouterModule\s*\.\s*for(?:Root|Child))\s*\(\s*(\[)/dg)) {
      routeArrays.add(m.indices[1][0]);
    }
  }
  if (!routeArrays.size) return;

  const children = new Set();
  for (const m of code.matchAll(/(?<=[{,])\s*(?:children|"children"|'children')\s*:\s*(\[)/dg)) {
    children.add(m.indices[1][0]);
  }
  const links = new Map();
  for (const m of code.matchAll(/(?<=[{,])\s*(redirectTo|"redirectTo"|'redirectTo')\s*:\s*(["'\x60])([^"'\x60\s{}\\]+)\2(?=\s*(?:as\s+const\s*)?[,}])/dg)) {
    if (literalStarts.has(m.indices[3][0])) links.set(m.indices[1][0], m[3]);
  }
  if (!links.size) return;

  const stack = [];
  for (let i = 0; i < code.length; i++) {
    const parent = stack.at(-1);
    if (parent?.route && links.has(i)) add("link", links.get(i), i);
    if (spans.has(i)) {
      i = spans.get(i) - 1;
      continue;
    }
    const ch = code[i];
    if (ch === "[") stack.push({ close: "]", routeArray: routeArrays.has(i) || (parent?.route && children.has(i)) });
    else if (ch === "{") stack.push({ close: "}", route: parent?.routeArray });
    else if (ch === "(") stack.push({ close: ")" });
    else if (ch === parent?.close) stack.pop();
  }
}

function extract(text, file) {
  const stack = stackForFile(file);
  if (!stack) return [];
  const code = blankComments(blankTemplateComments(text, file), commentStack(file, stack), file);
  const items = [];
  const starts = [0];
  for (let i = 0; i < code.length; i++) if (code[i] === "\n") starts.push(i + 1);
  const lineOf = (index) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const add = (kind, value, index) => {
    const v = String(value || "").trim();
    if (v && v.length <= 200 && !/\$\{|\{\{/.test(v)) items.push({ kind, value: v, line: lineOf(index) });
  };
  const each = (re, fn, source = code) => {
    const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    for (let m; (m = g.exec(source)); ) {
      fn(m);
      if (m[0] === "") g.lastIndex++;
    }
  };

  each(/(?<![\w:-])(?:href|to|routerLink|:href|:to|v-bind:href|v-bind:to)\s*=\s*\{?\s*["'`]([^"'`\s{}]+)["'`]/, (m) => add("link", m[1], m.index));
  each(/(?<![\w:-])(?:v-bind:|:)(?:href|to)\s*=\s*(?:"\s*'([^'\s{}]+)'\s*"|'\s*"([^"\s{}]+)"\s*')/, (m) => add("link", m[1] ?? m[2], m.index));
  // htmx declares its request endpoint as an attribute (issue #1755): hx-get, hx-post, hx-put,
  // hx-patch and hx-delete. The attribute names the URL exactly as href or action does.
  // #1767: htmx reads the data- prefixed form too (data-hx-post), which keeps the markup valid HTML;
  // a longer attribute name (x.data-hx-post, x-hx-post) is not htmx's
  each(/(?<![\w:.-])(?:data-)?hx-(?:get|post|put|patch|delete)\s*=\s*\{?\s*["'`]([^"'`\s{}]+)["'`]/, (m) => add("link", m[1], m.index));
  // a bound [routerLink] value starting with `[` is Angular's array form, read below (issue #1623)
  each(/(?<![\w:-])\[routerLink\]\s*=\s*\{?\s*["'`]([^"'`\s{}[][^"'`\s{}]*)["'`]/, (m) => add("link", m[1], m.index));
  // #1623: [routerLink]="['/orders', id]" links to its first quoted segment
  each(/(?<![\w:-])\[routerLink\]\s*=\s*["']\s*\[\s*["'`]([^"'`\s{}]+)["'`]/, (m) => add("link", m[1], m.index));
  // #1775: a bound string literal, [routerLink]="'/settings'", is the plain path, as [formControlName] reads it;
  // an expression like "base + '/edit'" is not
  each(/(?<![\w:-])\[routerLink\]\s*=\s*(?:"\s*'([^'\s{}]+)'\s*"|'\s*"([^"\s{}]+)"\s*')/, (m) => add("link", m[1] ?? m[2], m.index));
  each(/(?:\b(?:navigate|navigateByUrl|navigateTo|createUrlTree)|(?<![\w$])(?:\$?\w*[Rr]outer|navigation|history)\s*\??\.\s*(?:push|replace))\s*\(\s*\[?\s*["'`]([^"'`\s]+)["'`]/, (m) => add("link", m[1], m.index));
  each(/\bnavigate\s*\(\s*\{\s*to\s*:\s*["'`]([^"'`\s]+)["'`]/, (m) => add("link", m[1], m.index));
  // #1768: SvelteKit's redirect(303, "/login") passes the status first, and Next.js also has permanentRedirect.
  // A member call is not one even with a space after the dot (res. redirect), and the path must be the
  // whole argument, so "/account/" + id records no prefix. #1795: a typed route cast, "/login" as Route, still is one.
  each(/(?<![\w$.]|\.\s+)(?:redirect|permanentRedirect)\s*\(\s*(?:\d{3}\s*,\s*)?["'`](\/[^"'`\s]*)["'`](?=\s*(?:(?:as|satisfies)\s+[\w$]+(?:\.[\w$]+)*(?:\s*<(?:[^<>()]|<[^<>()]*>)*>)?\s*)?[,)])/, (m) => add("link", m[1], m.index));
  // #1805: Next.js middleware redirects with NextResponse.redirect(new URL("/login", request.url));
  // the path is new URL's first argument and must be the whole of it, so a variable or
  // "/account/" + id records nothing, and another object's redirect is still not read
  each(/(?<![\w$.])NextResponse\s*\.\s*redirect\s*\(\s*new\s+URL\s*\(\s*["'`](\/[^"'`\s]*)["'`](?=\s*[,)])/, (m) => add("link", m[1], m.index));
  each(/(?<![\w$.])(?:window\.)?location\s*\.\s*(?:assign|replace)\s*\(\s*["'`]([^"'`\s]+)["'`]/, (m) => add("link", m[1], m.index));
  each(/(?<![\w$.])(?:window\.)?history\s*\.\s*(?:pushState|replaceState)\s*\([^,()]+,[^,()]+,\s*["'`]([^"'`\s]+)["'`]/, (m) => add("link", m[1], m.index));
  each(/(?<![\w$.])window\s*\.\s*open\s*\(\s*["'`]([^"'`\s]+)["'`]/, (m) => add("link", m[1], m.index));
  each(/(?<![\w$])(?:\$?\w*[Rr]outer|navigation|history)\s*\??\.\s*(?:push|replace)\s*\(\s*\{\s*(?:pathname|name)\s*:\s*["'`]([^"'`\s]+)["'`]/, (m) => add("link", m[1], m.index));

  if (stack === "js" && code.includes("redirectTo")) angularRedirects(code, file, add);

  // SvelteKit's goto, only where it comes from $app/navigation
  if(/["']\$app\/navigation["']/.test(code)) {
    each(/(?<![\w$.])goto\s*\(\s*["'`]([^"'`\s]+)["'`]/, (m) => add("link", m[1], m.index));
  }

  // Flutter's Navigator and go_router (issue #1354)
  if (stack === "dart") {
    each(/(?:\bNavigator\s*\.\s*(?:of\s*\([^()]*\)\s*\.\s*)?(?:pushNamed|pushReplacementNamed|pushNamedAndRemoveUntil|popAndPushNamed|restorablePushNamed)\s*\(\s*(?:\w+\s*,\s*)?|(?<![\w$.])(?:context|GoRouter\s*\.\s*of\s*\(\s*\w+\s*\))\s*\.\s*(?:go|goNamed|push|pushNamed|pushReplacement|pushReplacementNamed|replace|replaceNamed)\s*\(\s*)["']([^"'\s]+)["']/, (m) => add("link", m[1], m.index));
    // Restorable variants accept type arguments; record only a complete first route argument.
    let typeArgEnds;
    const restorableArgs = /\(\s*(?:[A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*\s*,\s*)?(?:r(?:"([^"\s]+)"|'([^'\s]+)')|"([^"\s$]+)"|'([^'\s$]+)')(?=\s*[,)])/y;
    each(/\bNavigator\s*\.\s*(?:of\s*\([^()]*\)\s*\.\s*)?(?:restorablePushReplacementNamed|restorablePushNamedAndRemoveUntil|restorablePopAndPushNamed)\b/, (m) => {
      let i = m.index + m[0].length;
      while (i < code.length && /\s/.test(code[i])) i++;
      if (code[i] === "<") {
        if (!typeArgEnds) {
          typeArgEnds = new Map();
          const opens = [];
          for (const token of code.matchAll(/[<>;(]/g)) {
            if (token[0] === "<") opens.push(token.index);
            else if (token[0] === ">") {
              if (opens.length) typeArgEnds.set(opens.pop(), token.index + 1);
            } else opens.length = 0;
          }
        }
        i = typeArgEnds.get(i);
        if (i === undefined) return;
        while (i < code.length && /\s/.test(code[i])) i++;
      }
      restorableArgs.lastIndex = i;
      const args = restorableArgs.exec(code);
      const route = args && (args[1] ?? args[2] ?? args[3] ?? args[4]);
      if (route) add("link", route, m.index);
    });
    // #1769: GetX navigates by route name with Get.toNamed, offNamed, offAllNamed and offAndToNamed;
    // Get.to(SettingsPage()) takes a widget and names no route. Another object's Get (x.Get, x. Get) is not
    // GetX's; the string must be the whole argument ('/a' '/b' is one concatenated path) and a `$`
    // interpolation ('/user/$id') is not a route name.
    each(/(?<![\w$.]|\.\s+)Get\s*\.\s*(?:toNamed|offNamed|offAllNamed|offAndToNamed)\s*(?:<(?:[^<>()]|<[^<>()]*>)*>\s*)?\(\s*["']([^"'\s$]+)["'](?=\s*[,)])/, (m) => add("link", m[1], m.index));
  }

  // react-hook-form's Controller, shadcn's FormField, Formik's Field and Ant Design's Form.Item name the field too;
  // so do React-Bootstrap's Form.Control, Form.Select and Form.Check (issue #1771), not its Form.Label or Form.Group;
  // Mantine's named PasswordInput, NumberInput and MultiSelect are fields too (issue #1798).
  let fieldUnclosed = false;
  let fieldEnd = -1;
  each(/<(?:(?:input|select|textarea|Input|Select|Textarea|TextField|TextInput|Checkbox|Radio|Switch)\b|(?:PasswordInput|NumberInput|MultiSelect)\b(?!-|\s*\.)|(?:FormField|Controller|Field|FastField|Form\.Item|Form\.Control|Form\.Select|Form\.Check|a-form-item)\b(?![.-]))/, (m) => {
    if(fieldUnclosed || m.index < fieldEnd) return;

    const tag = routeTagProps(code, m.index + m[0].length, "name");
    if(!tag) {
      fieldUnclosed = true;
      return;
    }

    fieldEnd = tag.end;
    const f = /(?:^|\s)(?:v-bind:|:)?name\s*=\s*(?:\{?\s*["'`]([^"'`]+)["'`]|"\s*'([^']+)'\s*"|'\s*"([^"]+)"\s*')/.exec(tag.top);
    if(f) add("field", f[1] ?? f[2] ?? f[3], m.index);
  });
  each(/(?<![\w-])(?:formControlName|v-model(?::[\w-]+)?(?:\.[\w]+)*|\[\(ngModel\)\]|bind:value|bind:checked|bind:group)\s*=\s*\{?\s*["'`]?([\w$.[\]]+)/, (m) => add("field", m[1], m.index));
  each(/(?<![\w-])\[formControlName\]\s*=\s*(?:"\s*'([^'\s{}]+)'\s*"|'\s*"([^"\s{}]+)"\s*')/, (m) => add("field", m[1] ?? m[2], m.index));
  each(/\bregister\(\s*["'`]([^"'`]+)["'`]/, (m) => add("field", m[1], m.index));
  // #1778: Mantine's form.getInputProps("email") and Formik's formik.getFieldProps("password") spread a field the same way,
  // and Formik's object form names it too: getFieldProps({ name: "terms", type: "checkbox" }). The string must be the
  // whole name, so a computed path ("users." + i) records nothing.
  each(/\b(?:getInputProps\s*\(|getFieldProps\s*\(\s*(?:\{\s*name\s*:\s*)?)\s*["'`]([^"'`]+)["'`](?=\s*[,)}])/, (m) => add("field", m[1], m.index));
  // VeeValidate's hook form of the same field: useField("email") (issue #1803).
  each(/\buseField\s*\(\s*["'`]([^"'`]+)["'`]\s*[,)]/, (m) => add("field", m[1], m.index));

  // #1628: Qwik's onClick$, Alpine's x-on:click and Livewire's wire:click, as detect's clickable-div reads them.
  // Livewire's own directives (wire:model, wire:key, wire:loading, ...) are not events.
  const wire = String.raw`wire:(?!(?:model|key|loading|target|navigate|ignore|dirty|offline|transition|stream|replace|confirm|show|text|cloak|current|ref|id)(?![\w-]))[a-z][\w.-]*`;
  const handlerNames = String.raw`on[A-Z]\w*\$?|@[a-z][\w.:-]*|v-on:[a-z][\w.-]*|x-on:[a-z][\w.:-]*|${wire}|on:[a-z][\w|]*|\([a-z][\w.]*\)`;
  const handlerAttr = new RegExp(String.raw`(?<![\w.:-])(${stack === "web" ? `${handlerNames}|on[a-z]{4,}` : handlerNames})\s*=\s*`);
  if (stack === "js" || stack === "web") each(handlerAttr, (m) => {
    const value = valueAfter(code, m.index + m[0].length);
    const name = value == null ? null : callee(value);
    if (name) add("handler", `${m[1]} ${name}`, m.index);
  });
  if (stack === "swift" || stack === "kotlin" || stack === "dart") {
    const handler = (label, at, index) => {
      const value = closureBody(code, at) ?? valueAfter(code, at);
      const name = value == null ? null : callee(value.replace(/^\(\)\s*(?:=>|\{)?\s*/, ""));
      if (name && !/^(?:true|false|null|nil)$/.test(name)) add("handler", `${label} ${name}`, index);
    };
    let parenUnclosed = -1;
    // #1433: Compose fields, switches and dialogs take onValueChange, onCheckedChange and onDismissRequest
    // #1557: Flutter's TextFormField and RefreshIndicator take onFieldSubmitted, onSaved and onRefresh
    // #1555: Compose rows take Modifier.clickable { ... }, and combinedClickable takes onLongClick
    // #1773: Flutter's GestureDetector, TextField, PopupMenuButton, NavigationBar and Dismissible take
    // onDoubleTap, onEditingComplete, onSelected, onDestinationSelected and onDismissed
    each(/\b(onTapGesture|onLongPressGesture|onPressed|onTap|onDoubleTap|onLongPress|onChanged|onSubmitted|onFieldSubmitted|onEditingComplete|onSaved|onRefresh|onSelected|onDestinationSelected|onDismissed|onReorder|onStepTapped|onStepContinue|onStepCancel|onClick|onLongClick|clickable|onValueChange|onCheckedChange|onDismissRequest|action)\b\s*[:=]?\s*(?=[{A-Za-z_(]|::)/, (m) => {
      let at = m.index + m[0].length;
      // a method declaration after its return type or keyword, void onDismissed(int d) { ... } or
      // fun onClick(v: View) { ... }, is not a callback passed to a widget
      if (code[at] === "(" && !/[:=]/.test(m[0]) && /[\w$>?\]]\s+$/.test(code.slice(Math.max(0, m.index - 40), m.index))) return;
      if (m[1] === "clickable" || m[1] === "onLongClick") {
        // #1555: clickable is the Modifier call (Modifier.clickable { ... }), not a plain name like a Boolean parameter
        if (m[1] === "clickable" && !/\.\s*$/.test(code.slice(Math.max(0, m.index - 20), m.index))) return;
        if (code[at] === "(" && !/[:=]/.test(m[0])) {
          // skip a balanced argument list, nested parens included, to reach the trailing lambda;
          // the named onClick form is recorded once, as onClick, so clickable leaves it alone
          if (at < parenUnclosed) return;
          const end = closeParen(code, at);
          if (end === -1) parenUnclosed = at + 4000;
          if (end === -1 || (m[1] === "clickable" && /\bonClick\s*=/.test(code.slice(at, end)))) return;
          at = end;
          while (at < code.length && /\s/.test(code[at])) at++;
          if (code[at] !== "{") return;
        } else if (m[1] === "clickable" && code[at] !== "{") {
          return;
        }
      }
      handler(m[1], at, m.index);
    });
    // #1556: SwiftUI's .onSubmit and .refreshable are modifiers, so the dot
    // is required; a plain `let refreshable = ...` is not a handler
    if (stack === "swift") {
      // #1630: UIKit's addTarget(self, action: #selector(logIn), for: ...) and UIBarButtonItem's action:,
      // by method name: #selector(self.logIn) and #selector(resetPassword(_:)) record logIn and resetPassword
      each(/\baction\s*:\s*#selector\s*\(\s*(?:[A-Za-z_]\w*\s*\.\s*)*([A-Za-z_]\w*)/, (m) => add("handler", `action ${m[1]}`, m.index));
      // #1802: TextField, SecureField, TextEditor and .searchable bind their value as text: $email, as
      // v-model does on the web; a text: with no $ binding, or on any other call, is not a field.
      // Names may be Unicode ($café) and keep subscripts ($names[0]); dots stay on one line, so a
      // .padding() modifier on the next line is not part of the name; string literals are not read.
      if (/\btext\s*:\s*\$/.test(code)) {
        const inString = new Uint8Array(code.length);
        for (const lit of stringLiterals(code, "swift")) {
          const end = lit.closed ? lit.from + lit.contents.length + (lit.from - lit.start) : lit.from + lit.contents.length;
          inString.fill(1, lit.start, end);
        }
        const name = String.raw`[\p{L}\p{Nl}_][\p{L}\p{N}\p{M}_]*(?:\[[^\[\]\n]{0,200}\])*`;
        const binding = new RegExp(String.raw`\btext\s*:\s*\$(${name}(?:[ \t]*\.[ \t]*${name})*)`, "u");
        let skipUntil = 0;
        each(/(?:\b(?:TextField|SecureField|TextEditor)|\.\s*searchable)\s*\(/, (m) => {
          const at = m.index + m[0].length - 1;
          if (inString[m.index] || at < skipUntil) return;
          // an unclosed call skips the window closeParen already scanned, so repeats stay linear
          const end = closeParen(code, at);
          skipUntil = end === -1 ? at + 4000 : end;
          const b = binding.exec(code.slice(at, skipUntil));
          if (b && !inString[at + b.index]) add("field", b[1].replace(/[ \t]*\.[ \t]*/g, "."), at + b.index);
        });
      }
      let ends;
      // #1777: a List's .onDelete and .onMove (swipe to delete, drag to reorder) take the action
      // as perform: name or a trailing closure, whose parameters (`offsets in`) are skipped
      each(/\.\s*(onSubmit|refreshable|onDelete|onMove)\b\s*(?=[{(])/, (m) => {
        let at = m.index + m[0].length;
        if (code[at] === "(" && (m[1] === "onDelete" || m[1] === "onMove")) {
          const perform = /^\(\s*perform\s*:\s*/.exec(code.slice(at, at + 200));
          if (!perform) return;
          at += perform[0].length;
        }
        if (code[at] !== "{") return handler(m[1], at, m.index);
        ends ??= braceEnds(code);
        const end = ends.get(at);
        const body = end === undefined ? null : code.slice(at + 1, end).replace(/^\s*(?:\[[^\]]*\]\s*)?(?:\([^()]*\)|[A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)?\s*\bin\s+/, "");
        const name = body == null ? null : callee(body);
        if (name && !/^(?:true|false|null|nil)$/.test(name)) add("handler", `${m[1]} ${name}`, m.index);
      });
    }
    // #1772: an Android View wires its buttons with setOnClickListener and setOnLongClickListener,
    // a trailing lambda ({ v -> viewModel.logIn() }), a lambda or SAM constructor in the parentheses
    // (({ v -> ... }), (View.OnClickListener { ... })) or a listener argument ((::openSignUp)).
    // Braces are paired once, as for .onSubmit, so unclosed lambdas don't rescan each other. String
    // contents are masked first, as for Flutter's route table, so a listener named in a string is not
    // read and a brace in a string doesn't move a lambda's end.
    if (stack === "kotlin" && /setOn(?:LongClick|Click|CheckedChange)Listener/.test(code)) {
      const masked = code.split("");
      for (const lit of stringLiterals(code, "kotlin")) {
        const end = lit.closed ? lit.from + lit.contents.length + (lit.from - lit.start) : lit.from + lit.contents.length;
        for (let k = lit.start; k < end; k++) if (masked[k] !== "\n") masked[k] = " ";
      }
      const text = masked.join("");
      const ends = braceEnds(text);
      const listener = /\.\s*(setOnClickListener|setOnLongClickListener|setOnCheckedChangeListener)\s*(?=[{(]|[A-Za-z_]\w*@\s*\{)/g;
      for (let m; (m = listener.exec(text)); ) {
        const at = m.index + m[0].length;
        let open = at;
        if (text[open] === "(") {
          const emptyParen = /^\(\s*\)\s*(?=(?:[A-Za-z_]\w*@\s*)?\{)/.exec(text.slice(open, open + 200));
          open += emptyParen ? emptyParen[0].length : /^\(\s*/.exec(text.slice(open))[0].length;
        }
        const sam = /^(?:(?:[A-Za-z_]\w*\.)*(?:OnClickListener|OnLongClickListener|OnCheckedChangeListener)\b\s*(?:\(\s*(?=[A-Za-z_:]|\{)|\s*(?=(?:[A-Za-z_]\w*@\s*)?\{))|[A-Z]\w*\s*(?:\(\s*)?(?=(?:[A-Za-z_]\w*@\s*)?\{))/.exec(text.slice(open, open + 200));
        if (sam) open += sam[0].length;
        const label = /^[A-Za-z_]\w*@\s*(?=\{)/.exec(text.slice(open, open + 200));
        if (label) open += label[0].length;
        let value;
        if (text[open] === "{") {
          const end = ends.get(open);
          value = end === undefined ? null : text.slice(open + 1, end).replace(/^\s*(?:[A-Za-z_]\w*\s*(?::\s*[\w.?]+\s*)?(?:,\s*[A-Za-z_]\w*\s*(?::\s*[\w.?]+\s*)?)*)?->/, "");
        } else {
          value = valueAfter(text, open);
        }
        const name = value == null ? null : callee(value);
        if (name && !/^(?:true|false|null|this)$/.test(name)) add("handler", `${m[1]} ${name}`, m.index);
      }
    }
  }

  // #1411: SwiftUI's Button("Save") { ... } and Button { ... } label: pass the action as a trailing closure
  if(stack === "swift") {
    let ends;
    each(/\bButton\s*(\((?:[^()]|\([^()]*\))*\))?\s*(?=\{)/, (m) => {
      if(m[1] && /\baction\s*:/.test(m[1])) {
        return;
      }

      ends ??= braceEnds(code);
      const open = m.index + m[0].length;
      const end = ends.get(open);
      if(end === undefined) return;
      const name = callee(code.slice(open + 1, end));
      if(name) {
        add("handler", `action ${name}`, m.index);
      }
    });
  }

  each(/(?<![\w-])(?:data-testid|data-test-id|data-test|data-cy|data-qa|data-e2e|testID|testId)\s*=\s*\{?\s*["'`]([^"'`]+)["'`]/, (m) => add("testid", m[1], m.index));
  each(/(?<![\w-])(?:v-bind:|:)(?:data-testid|data-test-id|data-test|data-cy|data-qa|data-e2e|testID|testId)\s*=\s*(?:"\s*'([^'\n]+)'\s*"|'\s*"([^"\n]+)"\s*')/, (m) => add("testid", m[1] ?? m[2], m.index));
  each(/\b(?:accessibilityIdentifier|testTag)\s*(?:\(\s*"([^"]+)"|=\s*"([^"]+)")/, (m) => add("testid", m[1] ?? m[2], m.index));
  each(/\b(?:Key|ValueKey)\(\s*["']([^"']+)["']\s*\)/, (m) => add("testid", m[1], m.index));
  // #1770: in Dart, a typed key, ValueKey<String>('password'), names the same test id; a trailing comma is allowed.
  // A TypeScript generic call with the same name is not a Flutter key.
  if (stack === "dart") each(/\b(?:Key|ValueKey)\s*<\s*String\s*>\s*\(\s*["']([^"']+)["']\s*,?\s*\)/, (m) => add("testid", m[1], m.index));

  // where a form posts is wiring too: <form action="/login">, <button formAction="/save">
  if(stack === "js" || stack === "web") {
    each(/(?<![\w:.-])(?:action|formAction|formaction)\s*=\s*\{?\s*["'`]([^"'`\s{}#][^"'`\s{}]*)["'`]/, (m) => add("link", m[1], m.index));
    each(/(?<![\w:.-])(?:v-bind:|:)(?:action|formAction|formaction)\s*=\s*(?:"\s*'([^'\s{}#][^'\s{}]*)'\s*"|'\s*"([^"\s{}#][^"\s{}]*)"\s*')/, (m) => add("link", m[1] ?? m[2], m.index));
  }

  if (stack === "web" || stack === "js") each(/(?<![\w:.-])id\s*=\s*\{?\s*["'`]([^"'`\s{}$]+)["'`]/, (m) => add("id", m[1], m.index));

  // #1622: HTML also allows an unquoted value (href=/orders), which runs to whitespace or `>`.
  // Each tag is walked attribute by attribute, stepping over quoted values and framework syntax
  // ((input)="...", [prop]="...", {...props}), so a script's `let href=url;` is never read as one.
  // A value holding a template expression (`{url}`, `/users/{{id}}`, `user${id}`) is skipped
  // whole rather than recorded by its prefix.
  const js = stack === "js" ? jsMarkup(text, !/\.[cm]?ts$/i.test(file)) : null;
  const markup = js?.source ?? code;
  const linkExpressions = [];
  const readLinkExpression = (from, to, index) => {
    linkExpressions.push([from, to]);
    add("link", objectLinkValue(markup.slice(from, to)), index);
  };
  const inJsOpaque = (at) => {
    if (!js) return false;
    let lo = 0;
    let hi = js.opaque.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (js.opaque[mid][0] <= at) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && at < js.opaque[lo - 1][1];
  };
  if (stack === "web" || stack === "js") {
    // no prototype, so `constructor=x` or `toString=x` is not read as a kind
    const kinds = Object.assign(Object.create(null), { href: "link", action: "link", formaction: "link", id: "id" });
    for (const name of ["data-testid", "data-test-id", "data-test", "data-cy", "data-qa", "data-e2e", "testid"]) kinds[name] = "testid";
    const fieldTags = new Set(["input", "select", "textarea"]);
    // #1794: htmx request URLs can be unquoted in either spelling.
    for (const verb of ["get", "post", "put", "patch", "delete"]) {
      kinds[`hx-${verb}`] = kinds[`data-hx-${verb}`] = "link";
    }
    const noClose = {};
    let ends = js?.ends;
    const skipBraces = (at) => {
      ends ??= expressionBraceEnds(markup);
      const end = ends.get(at);
      return end === undefined ? -1 : end + 1;
    };
    const tagStart = js ? /<([A-Za-z_$][\w$:.-]*)(?=[\s/>])/g : /<([A-Za-z][\w:.-]*)(?=[\s/>])/g;
    for (let m; (m = tagStart.exec(markup)); ) {
      if (js && !js.tags.has(m.index)) continue;
      const tag = m[1].toLowerCase();
      let i = tagStart.lastIndex;
      while (i < markup.length) {
        while (i < markup.length && /[\s/]/.test(markup[i])) i++;
        if (i >= markup.length || markup[i] === ">" || markup[i] === "<") break;
        if (markup[i] === "{") {
          i = skipBraces(i);
          if (i < 0) break;
          continue;
        }
        const nameStart = i;
        while (i < markup.length && !/[\s"'`<>=/{};]/.test(markup[i])) i++;
        // a quote, `=`, `;` or `}` where a name should be: this is not markup
        if (i === nameStart) break;
        const name = markup.slice(nameStart, i).toLowerCase();
        let j = i;
        while (j < markup.length && /\s/.test(markup[j])) j++;
        if (markup[j] !== "=") continue;
        j++;
        while (j < markup.length && /\s/.test(markup[j])) j++;
        const q = markup[j];
        const boundLink = /^(?:v-bind:|:)(?:href|to)$/.test(name);
        if (q === '"' || q === "'" || q === "`") {
          const close = j < (noClose[q] ?? Infinity) ? markup.indexOf(q, j + 1) : -1;
          if (close < 0) {
            noClose[q] = Math.min(noClose[q] ?? Infinity, j);
            break;
          }
          if (boundLink) readLinkExpression(j + 1, close, nameStart);
          i = close + 1;
          continue;
        }
        if (q === "{") {
          i = skipBraces(j);
          if (i < 0) break;
          if (name === "href" || name === "to") readLinkExpression(j + 1, i - 1, nameStart);
          continue;
        }
        const valueStart = j;
        // Only ASCII whitespace or > ends an unquoted HTML value. A nonbreaking space can be part of a URL.
        while (j < markup.length && !/[ \t\n\f\r>]/.test(markup[j])) j++;
        i = j;
        const value = markup.slice(valueStart, j);
        const kind = name === "name" ? (fieldTags.has(tag) ? "field" : null) : kinds[name];
        if (stack !== "web" || !kind || /[{}"'`<]/.test(value) || (kind === "id" && value.includes("$"))) continue;
        if ((name === "action" || name === "formaction") && value.startsWith("#")) continue;
        add(kind, value, nameStart);
      }
      // The JS index already distinguishes nested tags from quoted values.
      if (!js && i > tagStart.lastIndex) tagStart.lastIndex = i;
    }
  }

  // #1636, #1776: Android IDs and click handlers belong to actual XML start-tag attributes,
  // not references or example text inside another attribute.
  if (stack === "xml") {
    const tags = /<[A-Za-z_:][\w:.-]*(?=[\s/>])/g;
    const attrs = /\s+([^\s"'<>/=]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/dy;
    const entities = { amp: "&", apos: "'", gt: ">", lt: "<", quot: '"' };
    const decodeXml = (value) => value.replace(/&(amp|apos|gt|lt|quot);|&#(?:x([0-9a-fA-F]+)|([0-9]+));/g, (entity, name, hex, dec) => {
      if (name) return entities[name];
      const point = Number.parseInt(hex ?? dec, hex ? 16 : 10);
      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
        ? String.fromCodePoint(point) : entity;
    });

    for (let tag; (tag = tags.exec(code)); ) {
      attrs.lastIndex = tags.lastIndex;
      for (let attr; (attr = attrs.exec(code)); ) {
        tags.lastIndex = attrs.lastIndex;
        const name = attr[1];
        const raw = attr[2] ?? attr[3];
        const index = attr.indices[1][0];
        if (name === "android:id") {
          const id = /^@\+?id\/([\w.]+)$/.exec(raw);
          if (id) add("id", id[1], index);
        } else if (name === "android:onClick") {
          let handler = /^[A-Za-z_]\w*$/.test(raw) ? raw : null;
          const value = decodeXml(raw);
          if (value.startsWith("@{") && value.endsWith("}")) {
            const body = value.slice(2, -1).trim();
            const ref = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*::\s*([A-Za-z_$][\w$]*)$/.exec(body);
            if (ref) handler = `${ref[1]}::${ref[2]}`;
            else {
              const call = /^(?:\([\w$,\s]*\)|[A-Za-z_$][\w$]*)\s*->\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/.exec(body);
              if (call && closeParen(body, call[0].length - 1) === body.length) handler = call[1];
            }
          }
          if (handler) add("handler", `android:onClick ${handler}`, index);
        }
      }
    }
  }

  // <Route path="..."> and React Navigation's <Stack.Screen name="..."> for any navigator (issue #1632)
  const tagRoutes = (re, prop) => {
    const value = new RegExp(String.raw`(?:^|\s)${prop}\s*=\s*\{?\s*["'\x60]([^"'\x60]*)["'\x60]`);
    let unclosed = false;
    let end = -1;
    each(re, (m) => {
      if(unclosed || m.index < end || (js && !js.tags.has(m.index))) return;
      const tag = routeTagProps(markup, m.index + m[0].length, prop, js?.ends);
      if(!tag) {
        unclosed = true;
        return;
      }

      end = tag.end;
      const p = value.exec(tag.top);
      if(p) add("route", p[1], m.index);
    }, markup);
  };
  tagRoutes(/<Route\b(?=[\s/>])/, "path");
  tagRoutes(/<[A-Za-z_$][\w$]*\.Screen(?=[\s/>])/, "name");
  // Nested JSX can put earlier spans after later ones, and link spans can overlap.
  // Consume the union in source order so neither case lets a link path through.
  linkExpressions.sort((a, b) => a[0] - b[0]);
  let linkExpression = 0;
  let linkEnd = -1;
  each(/\bpath\s*:\s*["'`]([^"'`]*)["'`]/, (m) => {
    while (linkExpression < linkExpressions.length && linkExpressions[linkExpression][0] <= m.index) {
      linkEnd = Math.max(linkEnd, linkExpressions[linkExpression++][1]);
    }
    if (m.index >= linkEnd && !inJsOpaque(m.index)) add("route", m[1], m.index);
  }, markup);
  each(/\bcomposable\(\s*(?:route\s*=\s*)?["']([^"']+)["']/, (m) => add("route", m[1], m.index));

  // #1634: Flutter's named route table, MaterialApp(routes: {'/settings': (context) => ...}).
  // Strings are masked first, so builder text can neither start a table nor move its braces,
  // and each map's own entries are walked once, jumping over nested brackets, so the work
  // stays linear however large the table is. Only the map's own string keys count.
  if (stack === "dart" && /\broutes\s*:|\bGetPage\b/.test(code)) {
    const literalAt = new Map();
    const masked = code.split("");
    for (const lit of stringLiterals(code, "dart")) {
      const end = lit.closed ? lit.from + lit.contents.length + (lit.from - lit.start) : lit.from + lit.contents.length;
      literalAt.set(lit.start, { lit, end });
      for (let k = lit.start; k < end; k++) if (masked[k] !== "\n") masked[k] = " ";
    }
    const text = masked.join("");
    const pairs = new Map();
    const opens = [];
    const closer = { "(": ")", "[": "]", "{": "}" };
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (closer[ch]) opens.push(i);
      else if ((ch === ")" || ch === "]" || ch === "}") && opens.length && closer[text[opens[opens.length - 1]]] === ch) pairs.set(opens.pop(), i);
    }
    const table = /\broutes\s*:\s*(?:const\s+)?(?:<[^<>{}]*>\s*)?\{/g;
    for (let m; (m = table.exec(text)); ) {
      const open = m.index + m[0].length - 1;
      const end = pairs.get(open);
      if (end === undefined) continue;
      let entryStart = true;
      for (let i = open + 1; i < end; i++) {
        const found = literalAt.get(i);
        if (found) {
          let j = found.end;
          while (j < end && /\s/.test(text[j])) j++;
          // a raw key (r'/price/$usd') keeps its `$`; an ordinary one interpolates, so it is skipped
          if (entryStart && found.lit.closed && text[j] === ":" && (dartRawQuote(code, i) || !found.lit.contents.includes("$"))) {
            add("route", found.lit.contents, i);
          }
          entryStart = false;
          i = found.end - 1;
        } else if (pairs.has(i)) {
          entryStart = false;
          i = pairs.get(i);
        } else if (text[i] === ",") {
          entryStart = true;
        } else if (!/\s/.test(text[i]) && !(text[i] === "r" && literalAt.has(i + 1))) {
          entryStart = false;
        }
      }
    }
    // #1796: GetX's route list, GetPage(name: '/settings', page: ...). Only the call's own
    // top-level `name:` argument counts, so FormBuilderTextField(name: 'email') saves nothing.
    const getPage = /\bGetPage\s*(?:<[^<>()]*>\s*)?\(/g;
    for (let m; (m = getPage.exec(text)); ) {
      const open = m.index + m[0].length - 1;
      const end = pairs.get(open);
      if (end === undefined) continue;
      for (let i = open + 1; i < end; i++) {
        if (pairs.has(i)) {
          i = pairs.get(i);
          continue;
        }
        const arg = text.startsWith("name", i) && /^name\s*:\s*r?/.exec(code.slice(i, i + 400));
        if (!arg || /[\w$]/.test(text[i - 1])) continue;
        const found = literalAt.get(i + arg[0].length);
        if (found && found.lit.closed && (dartRawQuote(code, found.lit.start) || !found.lit.contents.includes("$"))) {
          add("route", found.lit.contents, i);
        }
      }
    }
  }

  return items;
}

function collect(targets) {
  const cwd = process.cwd();
  const items = [];
  const files = new Set();
  for (const target of targets) {
    const root = path.resolve(target);
    let stat;
    try {
      stat = fs.statSync(root);
    } catch {
      throw new Error(`Cannot read ${target}`);
    }
    const config = loadConfig(stat.isDirectory() ? root : path.dirname(root));
    for (const file of walk(root, {})) {
      if (ignoredPath(file, config, file)) continue;
      const rel = path.relative(cwd, file).split(path.sep).join("/") || file;
      if (files.has(rel)) continue;
      let text;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      files.add(rel);
      items.push({ kind: "file", value: rel, file: rel, line: 1 });
      for (const item of extract(text, file)) items.push({ ...item, file: rel });
    }
  }
  return items;
}

function tally(items) {
  const counts = new Map();
  for (const item of items) {
    const key = `${item.kind}\t${item.value}`;
    if (!counts.has(key)) counts.set(key, { kind: item.kind, value: item.value, at: [] });
    counts.get(key).at.push(`${item.file}:${item.line}`);
  }
  return counts;
}

function summary(items) {
  return KINDS.map(([kind, plural]) => `${items.filter((i) => i.kind === kind).length} ${plural}`).join(", ");
}

function main(argv) {
  // #1558: Accept --file=path like --file path, keeping any further "=" in the path.
  const args = argv.flatMap((arg) => arg.startsWith("--file=") ? ["--file", arg.slice("--file=".length)] : [arg]);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    return 0;
  }
  const check = args.includes("--check");
  const json = args.includes("--json");
  let recordFile = path.join(".unslop-anything", "wiring.json");
  const fileAt = args.indexOf("--file");
  if (fileAt !== -1) {
    if (!args[fileAt + 1] || args[fileAt + 1].startsWith("--")) {
      console.error(`Missing value for --file. Pass the path of the wiring record.\n\n${usage}`);
      return 1;
    }
    recordFile = args[fileAt + 1];
    args.splice(fileAt, 2);
  }
  const unknown = args.find((a) => a.startsWith("-") && !["--check", "--json"].includes(a));
  if (unknown) {
    console.error(`Unknown option ${unknown}\n\n${usage}`);
    return 1;
  }
  const targets = args.filter((a) => !a.startsWith("-"));

  if (!check) {
    let items;
    try {
      items = collect(targets.length ? targets : ["."]);
    } catch (e) {
      console.error(e.message);
      return 1;
    }
    if (!items.some((i) => i.kind === "file")) {
      console.error(`No supported source files under ${(targets.length ? targets : ["."]).join(", ")}. Nothing was recorded.`);
      return 1;
    }
    const record = { version: 1, targets: targets.length ? targets : ["."], items };
    fs.mkdirSync(path.dirname(path.resolve(recordFile)), { recursive: true });
    fs.writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`);
    if (json) console.log(JSON.stringify({ recorded: items.length, file: recordFile }));
    else console.log(`Wiring recorded: ${summary(items)}.\nSaved to ${recordFile}. After the treatment, run it again with --check.`);
    return 0;
  }

  let record;
  try {
    record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      console.error(`No wiring record at ${recordFile}. Run it without --check before the first edit.`);
    } else if (error instanceof SyntaxError) {
      console.error(`${recordFile} is not valid JSON. Fix it or restore it before checking the wiring.`);
    } else {
      console.error(`Could not read the wiring record at ${recordFile}. ${error.message}`);
    }
    return 1;
  }
  const validTargets = record?.targets === undefined || (Array.isArray(record.targets) && record.targets.every((t) => typeof t === "string"));
  if (!record || typeof record !== "object" || Array.isArray(record) || record.version !== 1 || !Array.isArray(record.items) || !validTargets) {
    console.error(`${recordFile} is not a wiring record, so nothing was checked. Restore it from git or record again before the first edit.`);
    return 1;
  }
  let items;
  try {
    items = collect(targets.length ? targets : record.targets || ["."]);
  } catch (e) {
    console.error(e.message);
    return 1;
  }
  const before = tally(record.items || []);
  const after = tally(items);
  const missing = [];
  for (const [key, entry] of before) {
    const now = after.get(key)?.at.length || 0;
    if (now < entry.at.length) missing.push({ kind: entry.kind, value: entry.value, before: entry.at.length, after: now, was: entry.at });
  }
  if (json) {
    console.log(JSON.stringify({ missing }, null, 2));
    return missing.length ? 2 : 0;
  }
  const kept = KINDS.map(([kind, plural]) => {
    const total = (record.items || []).filter((i) => i.kind === kind).length;
    const lost = missing.filter((m) => m.kind === kind).reduce((n, m) => n + m.before - m.after, 0);
    return `${total - lost}/${total} ${plural}`;
  }).join(", ");
  console.log(`Wiring kept: ${kept}.`);
  if (!missing.length) return 0;
  console.log("\nMissing:");
  for (const m of missing) {
    const count = m.before > 1 ? ` (${m.before - m.after} of ${m.before})` : "";
    console.log(`  ${m.kind.padEnd(8)} ${m.value}${count}   was at ${m.was.slice(0, 3).join(", ")}${m.was.length > 3 ? ", ..." : ""}`);
  }
  console.log("\nRestore each one, or list it in the report under Ask first with the reason it went.");
  return 2;
}

module.exports = { extract, main };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
