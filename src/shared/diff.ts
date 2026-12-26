import type { DiffLine } from './types'

export function tryFormatJson(raw: string): { formatted: string; isJson: boolean } {
  const trimmed = raw.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
    return { formatted: raw, isJson: false }
  }
  try {
    return { formatted: JSON.stringify(JSON.parse(trimmed), null, 2), isJson: true }
  } catch {
    return { formatted: raw, isJson: false }
  }
}

/**
 * Computes a clean line-level diff for comparing two API responses.
 * Caps LCS DP table for huge responses by falling back to line-by-line comparison above 600 lines.
 */
export function diffLines(leftText: string, rightText: string): DiffLine[] {
  const a = leftText.replace(/\r\n/g, '\n').split('\n')
  const b = rightText.replace(/\r\n/g, '\n').split('\n')

  if (a.length * b.length > 360000) {
    return simpleFallbackDiff(a, b)
  }

  const n = a.length
  const m = b.length
  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1))

  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1]
      }
    }
  }

  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'equal', text: a[i], leftLine: i + 1, rightLine: j + 1 })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'remove', text: a[i], leftLine: i + 1 })
      i++
    } else {
      out.push({ type: 'add', text: b[j], rightLine: j + 1 })
      j++
    }
  }
  while (i < n) {
    out.push({ type: 'remove', text: a[i], leftLine: i + 1 })
    i++
  }
  while (j < m) {
    out.push({ type: 'add', text: b[j], rightLine: j + 1 })
    j++
  }
  return out
}

function simpleFallbackDiff(a: string[], b: string[]): DiffLine[] {
  const max = Math.max(a.length, b.length)
  const out: DiffLine[] = []
  for (let i = 0; i < max; i++) {
    const la = a[i]
    const rb = b[i]
    if (la === rb && la !== undefined) {
      out.push({ type: 'equal', text: la, leftLine: i + 1, rightLine: i + 1 })
    } else {
      if (la !== undefined) out.push({ type: 'remove', text: la, leftLine: i + 1 })
      if (rb !== undefined) out.push({ type: 'add', text: rb, rightLine: i + 1 })
    }
  }
  return out
}
