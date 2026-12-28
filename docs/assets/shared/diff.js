// Generated from src/shared/diff.ts by scripts/build-pages-bundle.mjs (zero-dep browser ESM)
                                       

export function tryFormatJson(raw        )                                         {
  const safe = typeof raw === 'string' ? raw : String(raw ?? '')
  const trimmed = safe.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
    return { formatted: safe, isJson: false }
  }
  try {
    return { formatted: JSON.stringify(JSON.parse(trimmed), null, 2), isJson: true }
  } catch {
    return { formatted: safe, isJson: false }
  }
}

/**
 * Computes a clean line-level diff for comparing two API responses.
 * Trims common prefix/suffix lines first so large payloads with localized edits stay fast and accurate.
 */
export function diffLines(leftText        , rightText        )             {
  const a = leftText === '' ? [] : leftText.replace(/\r\n/g, '\n').split('\n')
  const b = rightText === '' ? [] : rightText.replace(/\r\n/g, '\n').split('\n')
  if (a.length === 0 && b.length === 0) return []

  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++
  }

  let aEnd = a.length
  let bEnd = b.length
  while (aEnd > prefix && bEnd > prefix && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--
    bEnd--
  }

  const out             = []
  for (let i = 0; i < prefix; i++) {
    out.push({ type: 'equal', text: a[i], leftLine: i + 1, rightLine: i + 1 })
  }

  const midA = a.slice(prefix, aEnd)
  const midB = b.slice(prefix, bEnd)
  const n = midA.length
  const m = midB.length

  if (n > 0 || m > 0) {
    if (n * m > 360000) {
      simpleFallbackDiff(midA, midB, prefix, out)
    } else {
      const dp               = Array.from({ length: n + 1 }, () => new Int32Array(m + 1))
      for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
          if (midA[i] === midB[j]) {
            dp[i][j] = dp[i + 1][j + 1] + 1
          } else {
            dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1]
          }
        }
      }

      let i = 0
      let j = 0
      while (i < n && j < m) {
        if (midA[i] === midB[j]) {
          out.push({
            type: 'equal',
            text: midA[i],
            leftLine: prefix + i + 1,
            rightLine: prefix + j + 1
          })
          i++
          j++
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
          out.push({ type: 'remove', text: midA[i], leftLine: prefix + i + 1 })
          i++
        } else {
          out.push({ type: 'add', text: midB[j], rightLine: prefix + j + 1 })
          j++
        }
      }
      while (i < n) {
        out.push({ type: 'remove', text: midA[i], leftLine: prefix + i + 1 })
        i++
      }
      while (j < m) {
        out.push({ type: 'add', text: midB[j], rightLine: prefix + j + 1 })
        j++
      }
    }
  }

  for (let i = 0; i < a.length - aEnd; i++) {
    out.push({
      type: 'equal',
      text: a[aEnd + i],
      leftLine: aEnd + i + 1,
      rightLine: bEnd + i + 1
    })
  }

  return out
}

function simpleFallbackDiff(
  a          ,
  b          ,
  offset        ,
  out            
)       {
  const max = Math.max(a.length, b.length)
  for (let i = 0; i < max; i++) {
    const la = a[i]
    const rb = b[i]
    if (la === rb && la !== undefined) {
      out.push({ type: 'equal', text: la, leftLine: offset + i + 1, rightLine: offset + i + 1 })
    } else {
      if (la !== undefined) out.push({ type: 'remove', text: la, leftLine: offset + i + 1 })
      if (rb !== undefined) out.push({ type: 'add', text: rb, rightLine: offset + i + 1 })
    }
  }
}
