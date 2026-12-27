import * as crypto from 'node:crypto'
import * as util from 'node:util'
import * as vm from 'node:vm'
import { redactTextSecrets, redactUrl } from '../shared/redaction'
import type { AssertionResult, TimingBreakdown } from '../shared/types'

export interface ScriptRequestData {
  method: string
  url: string
  headers: Record<string, string>
  body: string
}

export interface ScriptResponseData {
  status: number
  statusText: string
  ok: boolean
  url: string
  headers: Record<string, string>
  body: string
  timing?: TimingBreakdown
}

export interface ScriptLogEntry {
  level: 'log' | 'info' | 'warn' | 'error'
  phase: 'pre' | 'post'
  message: string
  timestamp: number
}

export interface ScriptRunOptions {
  /** Must be explicitly `true`; otherwise execution is refused without creating a VM context. */
  allowScripts: boolean
  /** Current variable map exposed to `env.get`/`env.has`/`env.resolve`. */
  vars: Record<string, string>
  /** Optional secret values (len >= 6) masked in captured console logs and errors. */
  secretValues?: string[]
  /** Optional template resolver injected by the worker (e.g. `resolveTemplateNode`). */
  resolveTemplate?: (template: string, vars: Record<string, string>) => string
  /** Execution timeout in ms (defaults to 1500, clamped to 50..5000). */
  timeoutMs?: number
}

export interface ScriptRunOutput {
  ok: boolean
  mutatedReq?: ScriptRequestData
  mutatedVars: Record<string, string>
  unsetVars?: string[]
  assertions: AssertionResult[]
  logs: ScriptLogEntry[]
  error?: string
  durationMs: number
}

const DEFAULT_TIMEOUT_MS = 1500
const MIN_TIMEOUT_MS = 50
const MAX_TIMEOUT_MS = 5000
const MAX_SCRIPT_BYTES = 32 * 1024
const MAX_VAR_MUTATIONS = 100
const MAX_VAR_VALUE_BYTES = 8 * 1024
const MAX_ASSERTIONS = 100
const MAX_LOG_LINES = 50
const MAX_LOG_TOTAL_BYTES = 4 * 1024
const MAX_LOG_LINE_CHARS = 2000
const MAX_CRYPTO_INPUT_BYTES = 1024 * 1024
const MAX_REQ_URL_CHARS = 64 * 1024
const MAX_REQ_BODY_BYTES = 4 * 1024 * 1024
const MAX_REQ_HEADERS = 200

const VALID_METHODS = new Set<string>([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS'
])
const VALID_VAR_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/
const VALID_HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/
const VALID_HEADER_VALUE_RE = /^[\t\x20-\x7e]*$/
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/
const FORBIDDEN_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype'])
const VALID_HMAC_ALGS = new Set<string>(['sha256', 'sha384', 'sha512', 'sha1', 'md5'])
const URL_IN_TEXT_RE = /(?:https?|wss?):\/\/[^\s`"')>]+/gi
const HEX_RE = /^[0-9a-fA-F]+$/
const ASYNC_DISABLED_MSG =
  'Async/Promise APIs are disabled in synchronous API Studio scripts.'

const REGEX_PREV_KEYWORDS = new Set<string>([
  'return',
  'throw',
  'case',
  'delete',
  'void',
  'typeof',
  'in',
  'instanceof',
  'new',
  'yield',
  'do',
  'else',
  'export',
  'default',
  'break',
  'continue',
  'debugger'
])

const EXPR_PREFIX_KEYWORDS = new Set<string>([
  'throw',
  'case',
  'delete',
  'void',
  'typeof',
  'in',
  'instanceof',
  'new',
  'yield',
  'extends'
])

const STMT_PREFIX_KEYWORDS = new Set<string>([
  'else',
  'do',
  'export',
  'default',
  'try',
  'finally',
  'catch'
])

const REGEX_PREV_PUNCT = new Set<string>([
  '(',
  '[',
  '{',
  '${',
  ',',
  ';',
  ':',
  '?',
  '??',
  '=',
  '!',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '/',
  '%',
  '<',
  '>',
  '=>',
  '...'
])

type LexParenKind =
  | 'paren-expr'
  | 'paren-stmt-regex'
  | 'paren-block-header'
  | 'paren-fn-decl'
  | 'paren-fn-expr'

type LexBraceKind = 'brace-block' | 'brace-expr' | 'brace-template'

interface PendingClassHeader {
  kind: 'brace-block' | 'brace-expr'
  inExtends: boolean
}

interface LexScope {
  open: '(' | '[' | '{'
  kind: LexParenKind | 'bracket' | LexBraceKind
  ternaryDepth: number
  pendingClasses: PendingClassHeader[]
  pendingFnKind: 'paren-fn-decl' | 'paren-fn-expr' | null
}

interface SimpleJsToken {
  kind: 'ident' | 'punct' | 'literal'
  value: string
  lineBefore: boolean
  allowsRegexAfter?: boolean
  isLabelOrCaseColon?: boolean
  closedParenKind?: LexParenKind
}

interface AsyncLexResult {
  tokens: SimpleJsToken[]
  unterminated: boolean
}

function isLineTerminator(ch: string): boolean {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029'
}

function isJsWhitespace(ch: string): boolean {
  return !isLineTerminator(ch) && (ch === '\uFEFF' || /\s/.test(ch))
}

function isIdentStart(ch: string): boolean {
  if (isLineTerminator(ch) || isJsWhitespace(ch)) return false
  const c = ch.charCodeAt(0)
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 36 ||
    c === 92 ||
    c >= 128
  )
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0)
  return isIdentStart(ch) || (c >= 48 && c <= 57)
}

function readUnicodeEscape(src: string, pos: number): { char: string; nextPos: number } | null {
  if (src[pos] !== '\\' || src[pos + 1] !== 'u') return null
  if (src[pos + 2] === '{') {
    const closeIdx = src.indexOf('}', pos + 3)
    if (closeIdx === -1 || closeIdx === pos + 3) return null
    const hex = src.slice(pos + 3, closeIdx)
    if (hex.length > 8 || !HEX_RE.test(hex)) return null
    const cp = parseInt(hex, 16)
    if (!Number.isFinite(cp) || cp > 0x10ffff) return null
    return { char: String.fromCodePoint(cp), nextPos: closeIdx + 1 }
  }
  const hex = src.slice(pos + 2, pos + 6)
  if (hex.length !== 4 || !HEX_RE.test(hex)) return null
  const cp = parseInt(hex, 16)
  return { char: String.fromCodePoint(cp), nextPos: pos + 6 }
}

/**
 * Lightweight JS lexer used to reject `async` functions/arrows/methods, `for await`,
 * dynamic `import(...)`, and unterminated literals/comments before compilation.
 * Tracks expression vs statement contexts for `(` / `{` so `/` after `if`/`while`/`for`/`with` `)`
 * and statement-block `}` is lexed as a RegExp literal while object/function/class expression `}`
 * is lexed as division, and scans inside template `${ ... }` expressions.
 */
function tokenizeJsForAsyncCheck(src: string): AsyncLexResult {
  const tokens: SimpleJsToken[] = []
  const scopeStack: LexScope[] = [
    {
      open: '{',
      kind: 'brace-block',
      ternaryDepth: 0,
      pendingClasses: [],
      pendingFnKind: null
    }
  ]
  let i = 0
  let sawNewline = false
  let unterminated = false

  const topScope = (): LexScope => scopeStack[scopeStack.length - 1]

  const isMemberAccessAt = (idx: number): boolean => {
    if (idx < 0 || idx >= tokens.length) return false
    const tok = tokens[idx]
    return tok.kind === 'punct' && (tok.value === '.' || tok.value === '?.' || tok.value === '#')
  }

  const isStatementPosition = (lineBefore: boolean): boolean => {
    if (tokens.length === 0) return true
    const prev = tokens[tokens.length - 1]
    const curScope = topScope()

    if (prev.kind === 'punct') {
      if (prev.value === ';') return true
      if (prev.value === '{') return curScope.kind === 'brace-block'
      if (prev.value === '}') return Boolean(prev.allowsRegexAfter) || (lineBefore && curScope.kind === 'brace-block')
      if (prev.value === ':') return Boolean(prev.isLabelOrCaseColon)
      if (prev.value === ')') return Boolean(prev.allowsRegexAfter) || (lineBefore && curScope.kind === 'brace-block')
      if (prev.value === ']' || prev.value === '++' || prev.value === '--') {
        return lineBefore && curScope.kind === 'brace-block'
      }
      return false
    }

    if (prev.kind === 'ident') {
      if (isMemberAccessAt(tokens.length - 2)) {
        return lineBefore && curScope.kind === 'brace-block'
      }
      if (STMT_PREFIX_KEYWORDS.has(prev.value)) return true
      if (prev.value === 'return') return lineBefore && curScope.kind === 'brace-block'
      if (EXPR_PREFIX_KEYWORDS.has(prev.value)) return false
      return lineBefore && curScope.kind === 'brace-block'
    }

    // Literal
    return lineBefore && curScope.kind === 'brace-block'
  }

  const canStartRegex = (): boolean => {
    if (tokens.length === 0) return true
    const prev = tokens[tokens.length - 1]
    if (prev.allowsRegexAfter) return true
    if (prev.kind === 'punct') return REGEX_PREV_PUNCT.has(prev.value)
    if (prev.kind === 'ident') {
      if (isMemberAccessAt(tokens.length - 2)) return false
      return REGEX_PREV_KEYWORDS.has(prev.value)
    }
    return false
  }

  const scanTemplateTail = () => {
    while (i < src.length) {
      const ch = src[i]
      if (ch === '\\') {
        if (src[i + 1] === '\r' && src[i + 2] === '\n') i += 3
        else i += 2
        continue
      }
      if (ch === '`') {
        i += 1
        tokens.push({ kind: 'literal', value: '`', lineBefore: sawNewline })
        sawNewline = false
        return
      }
      if (ch === '$' && src[i + 1] === '{') {
        i += 2
        tokens.push({ kind: 'punct', value: '${', lineBefore: sawNewline })
        sawNewline = false
        scopeStack.push({
          open: '{',
          kind: 'brace-template',
          ternaryDepth: 0,
          pendingClasses: [],
          pendingFnKind: null
        })
        return
      }
      i += 1
    }
    unterminated = true
    tokens.push({ kind: 'literal', value: '`', lineBefore: sawNewline })
    sawNewline = false
  }

  while (i < src.length) {
    const ch = src[i]

    // Line terminators (\n, \r, \u2028, \u2029)
    if (isLineTerminator(ch)) {
      sawNewline = true
      i += 1
      continue
    }

    // All Unicode whitespace (including \u00A0, \u3000, \uFEFF) classified BEFORE isIdentStart
    if (isJsWhitespace(ch)) {
      i += 1
      continue
    }

    // Line comment
    if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < src.length && !isLineTerminator(src[i])) i += 1
      continue
    }

    // Annex B HTML-open comment (`<!--`) anywhere in Script mode
    if (ch === '<' && src.startsWith('<!--', i)) {
      i += 4
      while (i < src.length && !isLineTerminator(src[i])) i += 1
      continue
    }

    // Annex B HTML-close comment (`-->`) at start of line
    if (ch === '-' && src.startsWith('-->', i) && (tokens.length === 0 || sawNewline)) {
      i += 3
      while (i < src.length && !isLineTerminator(src[i])) i += 1
      continue
    }

    // Block comment
    if (ch === '/' && src[i + 1] === '*') {
      i += 2
      let closed = false
      while (i < src.length) {
        if (src[i] === '*' && src[i + 1] === '/') {
          i += 2
          closed = true
          break
        }
        if (isLineTerminator(src[i])) sawNewline = true
        i += 1
      }
      if (!closed) unterminated = true
      continue
    }

    // Single / double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch
      i += 1
      let closed = false
      while (i < src.length) {
        if (src[i] === '\\') {
          if (src[i + 1] === '\r' && src[i + 2] === '\n') i += 3
          else i += 2
          continue
        }
        if (src[i] === quote) {
          i += 1
          closed = true
          break
        }
        if (isLineTerminator(src[i])) {
          break
        }
        i += 1
      }
      if (!closed) unterminated = true
      tokens.push({ kind: 'literal', value: quote, lineBefore: sawNewline })
      sawNewline = false
      continue
    }

    // Template literal start
    if (ch === '`') {
      i += 1
      scanTemplateTail()
      continue
    }

    // Regex literal
    if (ch === '/' && canStartRegex()) {
      i += 1
      let inClass = false
      let closed = false
      while (i < src.length) {
        const c = src[i]
        if (c === '\\') {
          if (i + 1 >= src.length || isLineTerminator(src[i + 1])) break
          i += 2
          continue
        }
        if (isLineTerminator(c)) break
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) {
          i += 1
          while (i < src.length && /[a-z]/i.test(src[i])) i += 1
          closed = true
          break
        }
        i += 1
      }
      if (!closed) unterminated = true
      tokens.push({ kind: 'literal', value: '/re/', lineBefore: sawNewline })
      sawNewline = false
      continue
    }

    // Identifier / keyword (scans and decodes \uXXXX and \u{HEX} escapes)
    if (isIdentStart(ch)) {
      let decoded = ''
      while (i < src.length) {
        if (src[i] === '\\') {
          const esc = readUnicodeEscape(src, i)
          if (esc) {
            decoded += esc.char
            i = esc.nextPos
            continue
          }
          decoded += src[i]
          i += 1
          break
        }
        if (!isIdentPart(src[i])) break
        decoded += src[i]
        i += 1
      }
      const ident = decoded
      const isMember = isMemberAccessAt(tokens.length - 1)
      if (!isMember) {
        const cur = topScope()
        const inClassExtends =
          cur.pendingClasses.length > 0 &&
          cur.pendingClasses[cur.pendingClasses.length - 1].inExtends
        if (ident === 'class') {
          cur.pendingClasses.push({
            kind: !inClassExtends && isStatementPosition(sawNewline) ? 'brace-block' : 'brace-expr',
            inExtends: false
          })
        } else if (ident === 'extends' && cur.pendingClasses.length > 0) {
          cur.pendingClasses[cur.pendingClasses.length - 1].inExtends = true
        } else if (ident === 'function') {
          cur.pendingFnKind =
            !inClassExtends && isStatementPosition(sawNewline)
              ? 'paren-fn-decl'
              : 'paren-fn-expr'
        }
      }
      tokens.push({ kind: 'ident', value: ident, lineBefore: sawNewline })
      sawNewline = false
      continue
    }

    // Numeric literal (including leading-dot decimals like `.5` and exponents like `1e+2`)
    if (
      (ch >= '0' && ch <= '9') ||
      (ch === '.' && i + 1 < src.length && src[i + 1] >= '0' && src[i + 1] <= '9')
    ) {
      const start = i
      const isRadix =
        ch === '0' &&
        i + 1 < src.length &&
        (src[i + 1] === 'x' ||
          src[i + 1] === 'X' ||
          src[i + 1] === 'b' ||
          src[i + 1] === 'B' ||
          src[i + 1] === 'o' ||
          src[i + 1] === 'O')
      i += isRadix ? 2 : 1
      while (i < src.length) {
        const c = src[i]
        if (!isRadix && (c === 'e' || c === 'E') && (src[i + 1] === '+' || src[i + 1] === '-')) {
          i += 2
          continue
        }
        if (isRadix ? /[0-9a-fA-Fn_]/.test(c) : /[0-9a-fA-FxXoObBn._]/.test(c)) {
          i += 1
          continue
        }
        break
      }
      tokens.push({ kind: 'literal', value: src.slice(start, i), lineBefore: sawNewline })
      sawNewline = false
      continue
    }

    // Multi-char punctuators relevant to async / regex / ternary detection
    if (src.startsWith('...', i)) {
      tokens.push({ kind: 'punct', value: '...', lineBefore: sawNewline })
      sawNewline = false
      i += 3
      continue
    }
    const two = src.slice(i, i + 2)
    if (
      two === '=>' ||
      two === '++' ||
      two === '--' ||
      two === '??' ||
      (two === '?.' && !(src[i + 2] >= '0' && src[i + 2] <= '9'))
    ) {
      tokens.push({ kind: 'punct', value: two, lineBefore: sawNewline })
      sawNewline = false
      i += 2
      continue
    }

    // Delimiters and context-sensitive punctuators
    if (ch === '(') {
      const cur = topScope()
      const prev = tokens.length > 0 ? tokens[tokens.length - 1] : null
      const prev2 = tokens.length >= 2 ? tokens[tokens.length - 2] : null
      let parenKind: LexParenKind = 'paren-expr'
      if (cur.pendingFnKind) {
        parenKind = cur.pendingFnKind
        cur.pendingFnKind = null
      } else if (
        prev?.kind === 'ident' &&
        !isMemberAccessAt(tokens.length - 2) &&
        (prev.value === 'if' ||
          prev.value === 'while' ||
          prev.value === 'for' ||
          prev.value === 'with')
      ) {
        parenKind = 'paren-stmt-regex'
      } else if (
        prev?.kind === 'ident' &&
        prev.value === 'await' &&
        prev2?.kind === 'ident' &&
        prev2.value === 'for' &&
        !isMemberAccessAt(tokens.length - 3)
      ) {
        parenKind = 'paren-stmt-regex'
      } else if (
        prev?.kind === 'ident' &&
        !isMemberAccessAt(tokens.length - 2) &&
        (prev.value === 'switch' || prev.value === 'catch')
      ) {
        parenKind = 'paren-block-header'
      }
      if (
        cur.pendingClasses.length > 0 &&
        !cur.pendingClasses[cur.pendingClasses.length - 1].inExtends
      ) {
        // Method shorthand named `class(...)` inside an object/class body
        cur.pendingClasses.pop()
      }
      scopeStack.push({
        open: '(',
        kind: parenKind,
        ternaryDepth: 0,
        pendingClasses: [],
        pendingFnKind: null
      })
      tokens.push({ kind: 'punct', value: '(', lineBefore: sawNewline })
      sawNewline = false
      i += 1
      continue
    }

    if (ch === ')') {
      let closedParenKind: LexParenKind | undefined
      if (scopeStack.length > 1 && topScope().open === '(') {
        const frame = scopeStack.pop()!
        closedParenKind = frame.kind as LexParenKind
      }
      tokens.push({
        kind: 'punct',
        value: ')',
        lineBefore: sawNewline,
        ...(closedParenKind === 'paren-stmt-regex' ? { allowsRegexAfter: true } : {}),
        ...(closedParenKind ? { closedParenKind } : {})
      })
      sawNewline = false
      i += 1
      continue
    }

    if (ch === '[') {
      scopeStack.push({
        open: '[',
        kind: 'bracket',
        ternaryDepth: 0,
        pendingClasses: [],
        pendingFnKind: null
      })
      tokens.push({ kind: 'punct', value: '[', lineBefore: sawNewline })
      sawNewline = false
      i += 1
      continue
    }

    if (ch === ']') {
      if (scopeStack.length > 1 && topScope().open === '[') {
        scopeStack.pop()
      }
      tokens.push({ kind: 'punct', value: ']', lineBefore: sawNewline })
      sawNewline = false
      i += 1
      continue
    }

    if (ch === '{') {
      const cur = topScope()
      const prev = tokens.length > 0 ? tokens[tokens.length - 1] : null
      const prevIsKeyword = prev?.kind === 'ident' && !isMemberAccessAt(tokens.length - 2)
      const pendingClass =
        cur.pendingClasses.length > 0
          ? cur.pendingClasses[cur.pendingClasses.length - 1]
          : null
      let braceKind: 'brace-block' | 'brace-expr'
      if (
        pendingClass &&
        pendingClass.inExtends &&
        prevIsKeyword &&
        (prev.value === 'extends' || prev.value === 'new')
      ) {
        // Object literal inside `class ... extends { ... }` or `class ... extends new { ... }`
        braceKind = 'brace-expr'
      } else if (
        pendingClass &&
        pendingClass.inExtends &&
        prev?.kind === 'punct' &&
        prev.value === ')' &&
        (prev.closedParenKind === 'paren-fn-expr' || prev.closedParenKind === 'paren-fn-decl')
      ) {
        // Function expression body inside `class ... extends function() { ... }`
        braceKind = 'brace-expr'
      } else if (pendingClass) {
        cur.pendingClasses.pop()
        braceKind = pendingClass.kind
      } else if (prev?.kind === 'punct' && prev.value === '=>') {
        braceKind = 'brace-block'
      } else if (prev?.kind === 'punct' && prev.value === ')') {
        braceKind = prev.closedParenKind === 'paren-fn-expr' ? 'brace-expr' : 'brace-block'
      } else if (
        prevIsKeyword &&
        (prev.value === 'else' ||
          prev.value === 'do' ||
          prev.value === 'try' ||
          prev.value === 'finally' ||
          prev.value === 'catch' ||
          prev.value === 'static')
      ) {
        braceKind = 'brace-block'
      } else {
        braceKind = isStatementPosition(sawNewline) ? 'brace-block' : 'brace-expr'
      }
      scopeStack.push({
        open: '{',
        kind: braceKind,
        ternaryDepth: 0,
        pendingClasses: [],
        pendingFnKind: null
      })
      tokens.push({ kind: 'punct', value: '{', lineBefore: sawNewline })
      sawNewline = false
      i += 1
      continue
    }

    if (ch === '}') {
      if (scopeStack.length > 1 && topScope().open === '{') {
        const frame = scopeStack.pop()!
        if (frame.kind === 'brace-template') {
          tokens.push({ kind: 'punct', value: '}', lineBefore: sawNewline })
          sawNewline = false
          i += 1
          scanTemplateTail()
          continue
        }
        tokens.push({
          kind: 'punct',
          value: '}',
          lineBefore: sawNewline,
          ...(frame.kind === 'brace-block' ? { allowsRegexAfter: true } : {})
        })
        sawNewline = false
        i += 1
        continue
      }
      tokens.push({ kind: 'punct', value: '}', lineBefore: sawNewline })
      sawNewline = false
      i += 1
      continue
    }

    if (ch === '?') {
      topScope().ternaryDepth += 1
      tokens.push({ kind: 'punct', value: '?', lineBefore: sawNewline })
      sawNewline = false
      i += 1
      continue
    }

    if (ch === ':') {
      const cur = topScope()
      cur.pendingClasses.length = 0
      cur.pendingFnKind = null
      let isLabelOrCaseColon = false
      if (cur.ternaryDepth > 0) {
        cur.ternaryDepth -= 1
      } else if (cur.kind === 'brace-block') {
        isLabelOrCaseColon = true
      }
      tokens.push({
        kind: 'punct',
        value: ':',
        lineBefore: sawNewline,
        ...(isLabelOrCaseColon ? { isLabelOrCaseColon: true } : {})
      })
      sawNewline = false
      i += 1
      continue
    }

    if (ch === ';' || ch === ',') {
      topScope().pendingClasses.length = 0
      topScope().pendingFnKind = null
    }

    tokens.push({ kind: 'punct', value: ch, lineBefore: sawNewline })
    sawNewline = false
    i += 1
  }

  if (scopeStack.some((s) => s.kind === 'brace-template')) {
    unterminated = true
  }

  return { tokens, unterminated }
}

function checkDisallowedScriptSyntax(src: string): string | null {
  const { tokens, unterminated } = tokenizeJsForAsyncCheck(src)
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i]
    const prev = i > 0 ? tokens[i - 1] : null
    const next = i + 1 < tokens.length ? tokens[i + 1] : null
    const next2 = i + 2 < tokens.length ? tokens[i + 2] : null

    // Reject `for await (...)`
    if (cur.kind === 'ident' && cur.value === 'for' && next?.kind === 'ident' && next.value === 'await') {
      return ASYNC_DISABLED_MSG
    }

    // Reject dynamic `import(...)` (allowing only member access `obj.import(...)`)
    if (
      cur.kind === 'ident' &&
      cur.value === 'import' &&
      !(prev && prev.kind === 'punct' && (prev.value === '.' || prev.value === '?.')) &&
      next?.kind === 'punct' &&
      next.value === '('
    ) {
      return ASYNC_DISABLED_MSG
    }

    // Reject `async` function / arrow / method / private method / generator (not member access `obj.async`)
    if (cur.kind === 'ident' && cur.value === 'async') {
      if (prev && prev.kind === 'punct' && (prev.value === '.' || prev.value === '?.' || prev.value === '#')) {
        continue
      }
      if (!next || next.lineBefore) continue
      // `async function ...` (ECMAScript requires [no LineTerminator here] after `async`)
      if (next.kind === 'ident' && next.value === 'function') return ASYNC_DISABLED_MSG
      // `async *gen() {}`
      if (next.kind === 'punct' && next.value === '*') return ASYNC_DISABLED_MSG
      // `class C { async #m() {} }`
      if (next.kind === 'punct' && next.value === '#') return ASYNC_DISABLED_MSG
      // `async () =>` or `async (a) =>` (scan matching `)` to confirm arrow or reject `async (...) =>`)
      if (next.kind === 'punct' && next.value === '(') {
        let parenDepth = 1
        let j = i + 2
        while (j < tokens.length && parenDepth > 0) {
          if (tokens[j].kind === 'punct' && tokens[j].value === '(') parenDepth += 1
          else if (tokens[j].kind === 'punct' && tokens[j].value === ')') parenDepth -= 1
          j += 1
        }
        if (j < tokens.length && tokens[j].kind === 'punct' && tokens[j].value === '=>') {
          return ASYNC_DISABLED_MSG
        }
      }
      // `async x => ...`, `{ async foo() {} }`, `{ async "foo"() {} }`, `{ async 1e+2() {} }`, `class C { async foo() {} }`
      if (next.kind === 'ident' || next.kind === 'literal') {
        if (next2?.kind === 'punct' && (next2.value === '=>' || next2.value === '(')) {
          return ASYNC_DISABLED_MSG
        }
      }
      // `{ async [expr]() {} }` or `class C { async [expr]() {} }`
      if (next.kind === 'punct' && next.value === '[') {
        let brDepth = 1
        let j = i + 2
        while (j < tokens.length && brDepth > 0) {
          if (tokens[j].kind === 'punct' && tokens[j].value === '[') brDepth += 1
          else if (tokens[j].kind === 'punct' && tokens[j].value === ']') brDepth -= 1
          j += 1
        }
        if (j < tokens.length && tokens[j].kind === 'punct' && tokens[j].value === '(') {
          return ASYNC_DISABLED_MSG
        }
      }
    }
  }
  if (unterminated) {
    return 'SyntaxError: Unterminated string, template, regex, or comment literal.'
  }
  return null
}

function roundMs(ms: number): number {
  return Math.max(0, Math.round(ms * 10) / 10)
}

function scrubMessage(text: string, secrets: string[]): string {
  if (!text) return text
  let out = redactTextSecrets(
    text.replace(URL_IN_TEXT_RE, (u) => redactUrl(u, secrets)),
    secrets
  )
  for (const secret of secrets) {
    if (secret.length >= 6 && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]')
    }
  }
  return out
}

function prepareSecrets(raw: string[] | undefined): string[] {
  if (!raw || raw.length === 0) return []
  const unique = new Set<string>()
  for (const s of raw) {
    if (typeof s !== 'string' || s.length < 6) continue
    unique.add(s)
    try {
      const enc = encodeURIComponent(s)
      if (enc.length >= 6) unique.add(enc)
    } catch {
      // ignore invalid surrogate sequences
    }
    const b64 = Buffer.from(s, 'utf8').toString('base64')
    if (b64.length >= 6) unique.add(b64)
    const b64url = Buffer.from(s, 'utf8').toString('base64url')
    if (b64url.length >= 6) unique.add(b64url)
  }
  // Mask longer secrets first to avoid partial-substring leakage
  return Array.from(unique).sort((a, b) => b.length - a.length)
}

function defaultResolveTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : match
  )
}

function clonePlainHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>
  if (!headers) return out
  for (const [k, v] of Object.entries(headers)) {
    if (typeof k === 'string') {
      out[k] = v === undefined || v === null ? '' : String(v)
    }
  }
  return out
}

function clonePlainReq(req: ScriptRequestData): ScriptRequestData {
  return {
    method: String(req.method || 'GET').toUpperCase(),
    url: String(req.url || ''),
    headers: clonePlainHeaders(req.headers),
    body: req.body === undefined || req.body === null ? '' : String(req.body)
  }
}

function clonePlainRes(res: ScriptResponseData): ScriptResponseData {
  const timing = res.timing
    ? {
        dnsMs: Number(res.timing.dnsMs) || 0,
        tcpMs: Number(res.timing.tcpMs) || 0,
        tlsMs: Number(res.timing.tlsMs) || 0,
        ttfbMs: Number(res.timing.ttfbMs) || 0,
        downloadMs: Number(res.timing.downloadMs) || 0,
        totalMs: Number(res.timing.totalMs) || 0
      }
    : undefined
  return {
    status: Number(res.status) || 0,
    statusText: String(res.statusText || ''),
    ok: Boolean(res.ok),
    url: String(res.url || ''),
    headers: clonePlainHeaders(res.headers),
    body: res.body === undefined || res.body === null ? '' : String(res.body),
    ...(timing ? { timing } : {})
  }
}

const SAFE_HOST_ERROR_PROTOS = new Set<object>([
  Error.prototype,
  SyntaxError.prototype,
  TypeError.prototype,
  RangeError.prototype,
  ReferenceError.prototype,
  URIError.prototype,
  EvalError.prototype
])

function extractSafeHostErrorMessage(err: unknown): string {
  try {
    if (typeof err === 'string') return err
    if (!err || typeof err !== 'object') return 'Script execution failed'
    // Never touch Proxy objects or walk untrusted prototype chains outside the VM timeout.
    if (util.types.isProxy(err)) return 'Script execution failed'

    const msgDesc = Object.getOwnPropertyDescriptor(err, 'message')
    if (msgDesc && 'value' in msgDesc && typeof msgDesc.value === 'string' && msgDesc.value) {
      return msgDesc.value
    }
    const nameDesc = Object.getOwnPropertyDescriptor(err, 'name')
    if (nameDesc && 'value' in nameDesc && typeof nameDesc.value === 'string' && nameDesc.value) {
      return nameDesc.value
    }
    const proto: unknown = Object.getPrototypeOf(err)
    if (proto && typeof proto === 'object' && SAFE_HOST_ERROR_PROTOS.has(proto)) {
      const protoNameDesc = Object.getOwnPropertyDescriptor(proto, 'name')
      if (
        protoNameDesc &&
        'value' in protoNameDesc &&
        typeof protoNameDesc.value === 'string' &&
        protoNameDesc.value
      ) {
        return protoNameDesc.value
      }
    }
    return 'Script execution failed'
  } catch {
    return 'Script execution failed'
  }
}

/**
 * VM-realm bootstrap source.
 *
 * Security model:
 * - Captures `globalThis.__bridge` into an opaque closure and deletes all bootstrap globals
 *   BEFORE user code runs, leaving zero internal properties on `globalThis`.
 * - Every call across the host boundary passes ONLY primitive strings and receives ONLY
 *   a tagged primitive string (`'S'`, `'U'`, `'T'`, `'F'`, `'E'`).
 * - Host bridge NEVER throws into VM code; errors return as `'E' + msg` and are re-thrown
 *   as VM-realm `new VmError(msg)`.
 * - All exposed objects (`env`, `assert`, `crypto`, `console`, `res`) and functions are
 *   created strictly inside the VM realm so `.constructor.constructor` resolves to VM-realm
 *   `Function`, which V8 blocks via `codeGeneration: { strings: false }`.
 * - User code is compiled via `vm.compileFunction` and invoked inside a VM-realm `try/catch`
 *   so hostile thrown objects/Proxies are formatted strictly inside the VM timeout and never
 *   execute unguarded getters/traps in the host realm.
 */
const VM_BOOTSTRAP_SOURCE = `'use strict';
(() => {
  const bridge = globalThis.__bridge;
  const initJson = globalThis.__initJson;
  delete globalThis.__bridge;
  delete globalThis.__initJson;

  const VmCreate = Object.create;
  const VmFreeze = Object.freeze;
  const VmDefineProperty = Object.defineProperty;
  const VmKeys = Object.keys;
  const VmError = Error;
  const VmTypeError = TypeError;
  const VmString = String;
  const VmNumber = Number;
  const VmBoolean = Boolean;
  const VmArrayIsArray = Array.isArray;
  const VmJsonParse = JSON.parse;
  const VmJsonStringify = JSON.stringify;
  const VmIsNaN = Number.isNaN;
  const VmWeakSet = WeakSet;
  const fnCall = Function.prototype.call;
  const strCharAt = fnCall.bind(String.prototype.charAt);
  const strSlice = fnCall.bind(String.prototype.slice);
  const strTrim = fnCall.bind(String.prototype.trim);
  const arrPush = fnCall.bind(Array.prototype.push);
  const arrJoin = fnCall.bind(Array.prototype.join);
  const wsHas = fnCall.bind(WeakSet.prototype.has);
  const wsAdd = fnCall.bind(WeakSet.prototype.add);

  // Harden synchronous-only VM realm against runaway Promise / microtask loops
  // (prevents Node async_hooks stack corruption when AsyncLocalStorage is active).
  const ASYNC_DISABLED_ERROR = 'Async/Promise APIs are disabled in synchronous API Studio scripts.';
  function freezeWithMethods(obj) {
    const keys = VmKeys(obj);
    for (let i = 0; i < keys.length; i++) {
      const val = obj[keys[i]];
      if (typeof val === 'function') VmFreeze(val);
    }
    return VmFreeze(obj);
  }
  function denyAsyncApi() {
    throw new VmTypeError(ASYNC_DISABLED_ERROR);
  }
  VmFreeze(denyAsyncApi);
  const DisabledPromise = function Promise() {
    throw new VmTypeError(ASYNC_DISABLED_ERROR);
  };
  const promiseStaticNames = ['resolve', 'reject', 'all', 'race', 'any', 'allSettled', 'try', 'withResolvers'];
  for (let i = 0; i < promiseStaticNames.length; i++) {
    VmDefineProperty(DisabledPromise, promiseStaticNames[i], {
      value: denyAsyncApi,
      writable: false,
      enumerable: false,
      configurable: false
    });
  }
  if (typeof Promise === 'function' && Promise.prototype) {
    const proto = Promise.prototype;
    VmDefineProperty(proto, 'constructor', { value: DisabledPromise, writable: false, enumerable: false, configurable: false });
    VmDefineProperty(proto, 'then', { value: denyAsyncApi, writable: false, enumerable: false, configurable: false });
    VmDefineProperty(proto, 'catch', { value: denyAsyncApi, writable: false, enumerable: false, configurable: false });
    VmDefineProperty(proto, 'finally', { value: denyAsyncApi, writable: false, enumerable: false, configurable: false });
    VmFreeze(proto);
    VmDefineProperty(DisabledPromise, 'prototype', { value: proto, writable: false, enumerable: false, configurable: false });
  }
  VmFreeze(DisabledPromise);
  VmDefineProperty(globalThis, 'Promise', {
    value: DisabledPromise,
    writable: false,
    enumerable: false,
    configurable: false
  });
  VmDefineProperty(globalThis, 'queueMicrotask', {
    value: denyAsyncApi,
    writable: false,
    enumerable: false,
    configurable: false
  });

  function callHost(op, a0, a1, a2) {
    const res = bridge(
      VmString(op),
      a0 === undefined ? '' : VmString(a0),
      a1 === undefined ? '' : VmString(a1),
      a2 === undefined ? '' : VmString(a2)
    );
    const tag = strCharAt(res, 0);
    const rest = strSlice(res, 1);
    if (tag === 'E') throw new VmError(rest || 'Script bridge error');
    if (tag === 'S') return rest;
    if (tag === 'T') return true;
    if (tag === 'F') return false;
    return undefined;
  }

  function toNullProtoMap(obj) {
    const m = VmCreate(null);
    if (obj && typeof obj === 'object') {
      const keys = VmKeys(obj);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        m[k] = VmString(obj[k]);
      }
    }
    return m;
  }

  function formatShortValue(val) {
    if (val === undefined) return 'undefined';
    if (val === null) return 'null';
    if (typeof val === 'string') return val;
    if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint' || typeof val === 'symbol') {
      return VmString(val);
    }
    try {
      if (val instanceof VmError) {
        const name = typeof val.name === 'string' ? val.name : 'Error';
        const msg = typeof val.message === 'string' ? val.message : '';
        return msg ? (name + ': ' + msg) : name;
      }
    } catch {
      return '[Unserializable]';
    }
    try {
      const seen = new VmWeakSet();
      const s = VmJsonStringify(val, (_k, v) => {
        if (typeof v === 'bigint') return VmString(v);
        if (typeof v === 'object' && v !== null) {
          if (wsHas(seen, v)) return '[Circular]';
          wsAdd(seen, v);
        }
        return v;
      });
      if (typeof s === 'string') return s;
    } catch {
      // fall through
    }
    try {
      return VmString(val);
    } catch {
      return '[Unserializable]';
    }
  }

  function formatThrownError(val) {
    try {
      if (val instanceof VmError) {
        const name = typeof val.name === 'string' ? val.name : 'Error';
        const msg = typeof val.message === 'string' ? val.message : '';
        return name === 'Error' && msg ? msg : (msg ? (name + ': ' + msg) : name);
      }
      return formatShortValue(val);
    } catch {
      return '[Unserializable]';
    }
  }

  function formatLogArgs(args) {
    const parts = [];
    for (let i = 0; i < args.length; i++) {
      arrPush(parts, formatShortValue(args[i]));
    }
    return arrJoin(parts, ' ');
  }

  const init = VmJsonParse(initJson);

  const envApi = VmCreate(null);
  envApi.get = function get(key) {
    return callHost('env.get', key);
  };
  envApi.set = function set(key, value) {
    const valStr = value === null || value === undefined ? '' : VmString(value);
    callHost('env.set', key, valStr);
  };
  envApi.unset = function unset(key) {
    callHost('env.unset', key);
  };
  envApi.has = function has(key) {
    return VmBoolean(callHost('env.has', key));
  };
  envApi.resolve = function resolve(template) {
    return callHost('env.resolve', template);
  };
  freezeWithMethods(envApi);

  const assertFn = function assert(condition, message) {
    const passed = VmBoolean(condition);
    const rule = message !== undefined && message !== null && strTrim(VmString(message))
      ? VmString(message)
      : 'assert';
    const actual = passed ? 'true' : formatShortValue(condition);
    callHost('assert', rule, passed ? '1' : '0', actual);
    return passed;
  };
  assertFn.equal = function equal(actualVal, expectedVal, message) {
    const passed = actualVal === expectedVal || (VmIsNaN(actualVal) && VmIsNaN(expectedVal));
    const rule = message !== undefined && message !== null && strTrim(VmString(message))
      ? VmString(message)
      : ('equal(' + formatShortValue(expectedVal) + ')');
    callHost('assert', rule, passed ? '1' : '0', formatShortValue(actualVal));
    return passed;
  };
  freezeWithMethods(assertFn);

  const cryptoApi = VmCreate(null);
  cryptoApi.sha256 = function sha256(data) {
    return callHost('crypto.sha256', data);
  };
  cryptoApi.sha512 = function sha512(data) {
    return callHost('crypto.sha512', data);
  };
  cryptoApi.md5 = function md5(data) {
    return callHost('crypto.md5', data);
  };
  cryptoApi.hmacSha256 = function hmacSha256(key, data) {
    return callHost('crypto.hmac', 'sha256', key, data);
  };
  cryptoApi.hmac = function hmac(alg, secret, data) {
    return callHost('crypto.hmac', alg, secret, data);
  };
  cryptoApi.base64Encode = function base64Encode(data) {
    return callHost('crypto.base64Encode', data);
  };
  cryptoApi.base64Decode = function base64Decode(data) {
    return callHost('crypto.base64Decode', data);
  };
  cryptoApi.randomUUID = function randomUUID() {
    return callHost('crypto.uuid');
  };
  cryptoApi.uuid = function uuid() {
    return callHost('crypto.uuid');
  };
  cryptoApi.randomHex = function randomHex(bytes) {
    const n = bytes === undefined ? 16 : VmNumber(bytes);
    return callHost('crypto.randomHex', VmString(n));
  };
  freezeWithMethods(cryptoApi);

  const consoleApi = VmCreate(null);
  consoleApi.log = function log() {
    callHost('console', 'log', formatLogArgs(arguments));
  };
  consoleApi.info = function info() {
    callHost('console', 'info', formatLogArgs(arguments));
  };
  consoleApi.warn = function warn() {
    callHost('console', 'warn', formatLogArgs(arguments));
  };
  consoleApi.error = function error() {
    callHost('console', 'error', formatLogArgs(arguments));
  };
  freezeWithMethods(consoleApi);

  const reqObj = VmCreate(null);
  reqObj.method = VmString(init.req.method);
  reqObj.url = VmString(init.req.url);
  reqObj.headers = toNullProtoMap(init.req.headers);
  reqObj.body = VmString(init.req.body);

  if (init.phase === 'post') {
    VmFreeze(reqObj.headers);
    VmFreeze(reqObj);
  }

  VmDefineProperty(globalThis, 'env', { value: envApi, writable: false, enumerable: true, configurable: false });
  VmDefineProperty(globalThis, 'assert', { value: assertFn, writable: false, enumerable: true, configurable: false });
  VmDefineProperty(globalThis, 'crypto', { value: cryptoApi, writable: false, enumerable: true, configurable: false });
  VmDefineProperty(globalThis, 'console', { value: consoleApi, writable: false, enumerable: true, configurable: false });

  if (init.phase === 'pre') {
    VmDefineProperty(globalThis, 'req', { value: reqObj, writable: true, enumerable: true, configurable: false });
  } else {
    VmDefineProperty(globalThis, 'req', { value: reqObj, writable: false, enumerable: true, configurable: false });
    const rawBody = VmString(init.res.body);
    const resHeaders = VmFreeze(toNullProtoMap(init.res.headers));
    const resObj = VmCreate(null);
    resObj.status = VmNumber(init.res.status);
    resObj.statusText = VmString(init.res.statusText);
    resObj.ok = VmBoolean(init.res.ok);
    resObj.url = VmString(init.res.url);
    resObj.headers = resHeaders;
    resObj.body = rawBody;
    if (init.res.timing && typeof init.res.timing === 'object') {
      const timingObj = VmCreate(null);
      timingObj.dnsMs = VmNumber(init.res.timing.dnsMs);
      timingObj.tcpMs = VmNumber(init.res.timing.tcpMs);
      timingObj.tlsMs = VmNumber(init.res.timing.tlsMs);
      timingObj.ttfbMs = VmNumber(init.res.timing.ttfbMs);
      timingObj.downloadMs = VmNumber(init.res.timing.downloadMs);
      timingObj.totalMs = VmNumber(init.res.timing.totalMs);
      resObj.timing = VmFreeze(timingObj);
    }
    resObj.json = function json() {
      return VmJsonParse(rawBody);
    };
    freezeWithMethods(resObj);
    VmDefineProperty(globalThis, 'res', { value: resObj, writable: false, enumerable: true, configurable: false });
  }

  function commitPreReq() {
    const currentReq = globalThis.req;
    if (!currentReq || typeof currentReq !== 'object' || VmArrayIsArray(currentReq)) {
      throw new VmError('req must remain an object.');
    }
    const method = typeof currentReq.method === 'string' ? currentReq.method : VmString(currentReq.method);
    const url = typeof currentReq.url === 'string' ? currentReq.url : VmString(currentReq.url);
    let body = '';
    if (currentReq.body === undefined || currentReq.body === null) {
      body = '';
    } else if (typeof currentReq.body === 'string') {
      body = currentReq.body;
    } else {
      body = VmJsonStringify(currentReq.body);
      if (typeof body !== 'string') body = VmString(currentReq.body);
    }
    callHost('__reqBegin', method, url, body);
    const hdrs = currentReq.headers;
    if (hdrs !== undefined && hdrs !== null) {
      if (typeof hdrs !== 'object' || VmArrayIsArray(hdrs)) {
        throw new VmError('req.headers must be a plain key-value object.');
      }
      const keys = VmKeys(hdrs);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = hdrs[k];
        if (v === undefined || v === null) continue;
        callHost('__reqHeader', VmString(k), VmString(v));
      }
    }
    callHost('__reqEnd');
  }

  // One-shot runner deleted BEFORE invoking userFn so zero internal symbols remain on globalThis.
  VmDefineProperty(globalThis, '__apiStudioExec', {
    value: function apiStudioExec() {
      const fn = globalThis.__apiStudioUserFn;
      delete globalThis.__apiStudioUserFn;
      delete globalThis.__apiStudioExec;
      try {
        fn();
        if (init.phase === 'pre') {
          commitPreReq();
        }
      } catch (thrown) {
        let msg = 'Script execution failed';
        try {
          const formatted = formatThrownError(thrown);
          if (typeof formatted === 'string' && formatted) {
            msg = formatted;
          }
        } catch {
          msg = '[Unserializable]';
        }
        try {
          callHost('__errMsg', msg);
        } catch {
          // ignore secondary error reporting failures inside VM
        }
      }
    },
    writable: false,
    enumerable: false,
    configurable: true
  });
})();
`

function executeSandboxedScript(
  phase: 'pre' | 'post',
  code: string,
  req: ScriptRequestData,
  res: ScriptResponseData | undefined,
  options: ScriptRunOptions
): ScriptRunOutput {
  if (options.allowScripts !== true) {
    return {
      ok: false,
      mutatedVars: {},
      assertions: [],
      logs: [],
      error: 'Scripts are disabled in API Studio Settings (allowScripts: false).',
      durationMs: 0
    }
  }

  const startedAt = performance.now()
  const secrets = prepareSecrets(options.secretValues)
  const scriptText = typeof code === 'string' ? code : ''

  if (Buffer.byteLength(scriptText, 'utf8') > MAX_SCRIPT_BYTES) {
    return {
      ok: false,
      mutatedVars: {},
      assertions: [],
      logs: [],
      error: `Script exceeds maximum size of ${MAX_SCRIPT_BYTES} bytes.`,
      durationMs: roundMs(performance.now() - startedAt)
    }
  }

  const syntaxRejection = checkDisallowedScriptSyntax(scriptText)
  if (syntaxRejection) {
    return {
      ok: false,
      mutatedVars: {},
      assertions: [],
      logs: [],
      error: syntaxRejection,
      durationMs: roundMs(performance.now() - startedAt)
    }
  }

  const timeoutMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(
      MIN_TIMEOUT_MS,
      Math.floor(
        typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
          ? options.timeoutMs
          : DEFAULT_TIMEOUT_MS
      )
    )
  )

  const currentVars = new Map<string, string>()
  for (const [k, v] of Object.entries(options.vars || {})) {
    if (typeof k === 'string') {
      currentVars.set(k, v === undefined || v === null ? '' : String(v))
    }
  }
  const mutatedVars = new Map<string, string>()
  const unsetVars = new Set<string>()
  const assertions: AssertionResult[] = []
  const logs: ScriptLogEntry[] = []
  let totalLogBytes = 0
  let logTruncated = false

  let stagedReq: ScriptRequestData | undefined
  let committedReq: ScriptRequestData | undefined
  let stagedHeaderCount = 0
  let capturedVmErrorMsg: string | undefined

  const assertCryptoInputBound = (val: string, label: string): void => {
    if (Buffer.byteLength(val, 'utf8') > MAX_CRYPTO_INPUT_BYTES) {
      throw new Error(`crypto.${label} input exceeds ${MAX_CRYPTO_INPUT_BYTES} bytes.`)
    }
  }

  const bridge = (op: unknown, a0: unknown, a1: unknown, a2: unknown): string => {
    try {
      const opStr = typeof op === 'string' ? op : ''
      const s0 = typeof a0 === 'string' ? a0 : ''
      const s1 = typeof a1 === 'string' ? a1 : ''
      const s2 = typeof a2 === 'string' ? a2 : ''

      switch (opStr) {
        case 'env.get': {
          if (!currentVars.has(s0)) return 'U'
          return `S${currentVars.get(s0) ?? ''}`
        }
        case 'env.has': {
          return currentVars.has(s0) ? 'T' : 'F'
        }
        case 'env.set': {
          if (FORBIDDEN_KEYS.has(s0) || !VALID_VAR_KEY_RE.test(s0)) {
            return `EInvalid environment variable key: ${s0}`
          }
          if (Buffer.byteLength(s1, 'utf8') > MAX_VAR_VALUE_BYTES) {
            return `EEnvironment variable "${s0}" exceeds ${MAX_VAR_VALUE_BYTES} byte limit.`
          }
          if (!mutatedVars.has(s0) && mutatedVars.size >= MAX_VAR_MUTATIONS) {
            return `EEnvironment variable mutation limit (${MAX_VAR_MUTATIONS}) exceeded.`
          }
          currentVars.set(s0, s1)
          mutatedVars.set(s0, s1)
          unsetVars.delete(s0)
          return 'U'
        }
        case 'env.unset': {
          if (FORBIDDEN_KEYS.has(s0) || !VALID_VAR_KEY_RE.test(s0)) {
            return `EInvalid environment variable key: ${s0}`
          }
          currentVars.delete(s0)
          mutatedVars.delete(s0)
          unsetVars.add(s0)
          return 'U'
        }
        case 'env.resolve': {
          const snapshot: Record<string, string> = {}
          for (const [k, v] of currentVars.entries()) snapshot[k] = v
          const resolver = options.resolveTemplate || defaultResolveTemplate
          return `S${resolver(s0, snapshot)}`
        }
        case 'assert': {
          if (assertions.length >= MAX_ASSERTIONS) {
            return `EAssertion limit (${MAX_ASSERTIONS}) exceeded.`
          }
          assertions.push({
            rule: scrubMessage(s0, secrets).slice(0, 500),
            passed: s1 === '1',
            actual: scrubMessage(s2, secrets).slice(0, 500)
          })
          return 'U'
        }
        case 'crypto.sha256': {
          assertCryptoInputBound(s0, 'sha256')
          return `S${crypto.createHash('sha256').update(s0, 'utf8').digest('hex')}`
        }
        case 'crypto.sha512': {
          assertCryptoInputBound(s0, 'sha512')
          return `S${crypto.createHash('sha512').update(s0, 'utf8').digest('hex')}`
        }
        case 'crypto.md5': {
          assertCryptoInputBound(s0, 'md5')
          return `S${crypto.createHash('md5').update(s0, 'utf8').digest('hex')}`
        }
        case 'crypto.hmac': {
          const alg = s0.trim().toLowerCase()
          if (!VALID_HMAC_ALGS.has(alg)) {
            return `EUnsupported crypto.hmac algorithm: ${s0}`
          }
          assertCryptoInputBound(s1, 'hmac')
          assertCryptoInputBound(s2, 'hmac')
          return `S${crypto.createHmac(alg, s1).update(s2, 'utf8').digest('hex')}`
        }
        case 'crypto.base64Encode': {
          assertCryptoInputBound(s0, 'base64Encode')
          return `S${Buffer.from(s0, 'utf8').toString('base64')}`
        }
        case 'crypto.base64Decode': {
          assertCryptoInputBound(s0, 'base64Decode')
          return `S${Buffer.from(s0, 'base64').toString('utf8')}`
        }
        case 'crypto.uuid': {
          return `S${crypto.randomUUID()}`
        }
        case 'crypto.randomHex': {
          const parsed = Number(s0)
          const bytes = Number.isFinite(parsed)
            ? Math.min(64, Math.max(1, Math.floor(parsed)))
            : 16
          return `S${crypto.randomBytes(bytes).toString('hex')}`
        }
        case 'console': {
          if (logTruncated) return 'U'
          const level =
            s0 === 'info' || s0 === 'warn' || s0 === 'error' ? s0 : 'log'
          if (logs.length >= MAX_LOG_LINES) {
            logTruncated = true
            return 'U'
          }
          let scrubbed = scrubMessage(s1, secrets)
          if (scrubbed.length > MAX_LOG_LINE_CHARS) {
            scrubbed = `${scrubbed.slice(0, MAX_LOG_LINE_CHARS)}... [truncated]`
          }
          const lineBytes = Buffer.byteLength(scrubbed, 'utf8')
          if (totalLogBytes + lineBytes > MAX_LOG_TOTAL_BYTES) {
            const remaining = MAX_LOG_TOTAL_BYTES - totalLogBytes
            if (remaining > 16) {
              const clipped = Buffer.from(scrubbed, 'utf8')
                .subarray(0, remaining)
                .toString('utf8')
              logs.push({
                level,
                phase,
                message: clipped,
                timestamp: Date.now()
              })
              totalLogBytes = MAX_LOG_TOTAL_BYTES
            }
            logTruncated = true
            return 'U'
          }
          totalLogBytes += lineBytes
          logs.push({
            level,
            phase,
            message: scrubbed,
            timestamp: Date.now()
          })
          return 'U'
        }
        case '__reqBegin': {
          if (phase !== 'pre') return 'Ereq mutation is only allowed in pre-script.'
          if (CTRL_CHAR_RE.test(s0)) {
            return 'EInvalid control characters in HTTP method.'
          }
          const method = s0.trim().toUpperCase()
          if (!VALID_METHODS.has(method)) {
            return `EInvalid HTTP method in pre-script: ${s0}`
          }
          if (CTRL_CHAR_RE.test(s1)) {
            return 'EInvalid control characters in req.url.'
          }
          const trimmedUrl = s1.trim()
          if (
            !trimmedUrl ||
            (!/^https?:\/\//i.test(trimmedUrl) && !/^\{\{[^{}]+\}\}/.test(trimmedUrl))
          ) {
            return 'Ereq.url must start with http://, https://, or a {{variable}} template.'
          }
          if (s1.length > MAX_REQ_URL_CHARS) {
            return `Ereq.url exceeds maximum length of ${MAX_REQ_URL_CHARS} characters.`
          }
          if (Buffer.byteLength(s2, 'utf8') > MAX_REQ_BODY_BYTES) {
            return `Ereq.body exceeds maximum size of ${MAX_REQ_BODY_BYTES} bytes.`
          }
          stagedReq = {
            method,
            url: s1,
            headers: Object.create(null) as Record<string, string>,
            body: s2
          }
          stagedHeaderCount = 0
          return 'U'
        }
        case '__reqHeader': {
          if (phase !== 'pre' || !stagedReq) {
            return 'Ereq mutation is only allowed in pre-script.'
          }
          if (CTRL_CHAR_RE.test(s0)) {
            return 'EInvalid control characters in HTTP header name.'
          }
          const name = s0.trim()
          if (
            !name ||
            FORBIDDEN_KEYS.has(name) ||
            FORBIDDEN_KEYS.has(name.toLowerCase()) ||
            !VALID_HEADER_NAME_RE.test(name)
          ) {
            return `EInvalid HTTP header name in pre-script: ${s0}`
          }
          if (!VALID_HEADER_VALUE_RE.test(s1)) {
            return `EInvalid characters in header value for "${name}".`
          }
          stagedHeaderCount += 1
          if (stagedHeaderCount > MAX_REQ_HEADERS) {
            return `EHeader count exceeds maximum of ${MAX_REQ_HEADERS}.`
          }
          stagedReq.headers[name] = s1
          return 'U'
        }
        case '__reqEnd': {
          if (phase !== 'pre' || !stagedReq) {
            return 'Ereq mutation is only allowed in pre-script.'
          }
          committedReq = stagedReq
          stagedReq = undefined
          return 'U'
        }
        case '__errMsg': {
          capturedVmErrorMsg = scrubMessage(s0, secrets).slice(0, 2000)
          return 'U'
        }
        default:
          return `EUnknown script bridge op: ${opStr}`
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return `E${msg}`
    }
  }

  const initPayload = JSON.stringify({
    phase,
    req: clonePlainReq(req),
    ...(phase === 'post' && res ? { res: clonePlainRes(res) } : {})
  })

  const sandbox = Object.create(null) as Record<string, unknown>
  Object.defineProperty(sandbox, '__bridge', {
    value: bridge,
    writable: false,
    enumerable: false,
    configurable: true
  })
  Object.defineProperty(sandbox, '__initJson', {
    value: initPayload,
    writable: false,
    enumerable: false,
    configurable: true
  })

  const ctx = vm.createContext(sandbox, {
    name: `api-studio-${phase}-script`,
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: 'afterEvaluate'
  })

  try {
    const bootstrap = new vm.Script(VM_BOOTSTRAP_SOURCE, {
      filename: 'api-studio-bootstrap.js'
    })
    bootstrap.runInContext(ctx, {
      timeout: 500,
      breakOnSigint: true,
      displayErrors: false
    })
  } finally {
    delete sandbox.__bridge
    delete sandbox.__initJson
  }

  const filename = phase === 'pre' ? 'api-studio-pre-script.js' : 'api-studio-post-script.js'

  const snapshotMutatedVars = (): Record<string, string> => {
    const out: Record<string, string> = Object.create(null) as Record<string, string>
    for (const [k, v] of mutatedVars.entries()) {
      if (FORBIDDEN_KEYS.has(k)) continue
      out[k] = v
    }
    return out
  }

  try {
    // Compile user script strictly as a FunctionBody inside ctx (prevents wrapper breakout).
    // Dynamic `import()` is rejected ahead of compilation by checkDisallowedScriptSyntax().
    const userFn = vm.compileFunction(`'use strict';\n${scriptText}\n`, [], {
      parsingContext: ctx,
      filename
    })
    Object.defineProperty(sandbox, '__apiStudioUserFn', {
      value: userFn,
      writable: false,
      enumerable: false,
      configurable: true
    })
    const runner = new vm.Script(`'use strict'; globalThis.__apiStudioExec();`, {
      filename: 'api-studio-exec.js'
    })
    runner.runInContext(ctx, {
      timeout: timeoutMs,
      breakOnSigint: true,
      displayErrors: false
    })

    if (capturedVmErrorMsg !== undefined) {
      return {
        ok: false,
        mutatedVars: snapshotMutatedVars(),
        ...(unsetVars.size > 0 ? { unsetVars: Array.from(unsetVars) } : {}),
        assertions,
        logs,
        error: capturedVmErrorMsg,
        durationMs: roundMs(performance.now() - startedAt)
      }
    }

    return {
      ok: true,
      ...(phase === 'pre' && committedReq ? { mutatedReq: committedReq } : {}),
      mutatedVars: snapshotMutatedVars(),
      ...(unsetVars.size > 0 ? { unsetVars: Array.from(unsetVars) } : {}),
      assertions,
      logs,
      durationMs: roundMs(performance.now() - startedAt)
    }
  } catch (err) {
    const rawMsg = extractSafeHostErrorMessage(err)
    return {
      ok: false,
      mutatedVars: snapshotMutatedVars(),
      ...(unsetVars.size > 0 ? { unsetVars: Array.from(unsetVars) } : {}),
      assertions,
      logs,
      error: scrubMessage(rawMsg, secrets).slice(0, 2000),
      durationMs: roundMs(performance.now() - startedAt)
    }
  } finally {
    delete sandbox.__apiStudioUserFn
    delete sandbox.__apiStudioExec
  }
}

/**
 * Runs a gated `# @pre-script` inside a hardened `node:vm` sandbox.
 * Refuses execution when `options.allowScripts !== true`.
 */
export function runPreScript(
  code: string,
  req: ScriptRequestData,
  options: ScriptRunOptions
): ScriptRunOutput {
  return executeSandboxedScript('pre', code, req, undefined, options)
}

/**
 * Runs a gated `# @post-script` inside a hardened `node:vm` sandbox.
 * Refuses execution when `options.allowScripts !== true`.
 */
export function runPostScript(
  code: string,
  req: ScriptRequestData,
  res: ScriptResponseData,
  options: ScriptRunOptions
): ScriptRunOutput {
  return executeSandboxedScript('post', code, req, res, options)
}
