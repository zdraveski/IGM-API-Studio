export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const REDACTED_RE = /(\[REDACTED[^\][\r\n]{0,48}\]|%5BREDACTED%5D|&lt;REDACTED[^&<>\r\n]{0,48}&gt;|&lt;YOUR_[A-Z0-9_]{1,48}&gt;)/g
const BRIEF_RE = /(^## .+$)|(\[REDACTED[^\][\r\n]{0,48}\]|%5BREDACTED%5D|&lt;REDACTED[^&<>\r\n]{0,48}&gt;)/gm
const CODE_RE = /(\[REDACTED[^\][\r\n]{0,48}\]|%5BREDACTED%5D|&lt;REDACTED[^&<>\r\n]{0,48}&gt;|&lt;YOUR_[A-Z0-9_]{1,48}&gt;)|(^(?:###? .*|\/\/.*|# .*)$)|(&quot;(?:\\(?:&quot;|[^\r\n])|[^&\\\r\n]|&(?!quot;))*&quot;)(\s*:)?|\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|import|from|const|let|var|await|async|return|package|func|def|fn|use|syntax|service|rpc|message|returns|stream|query|mutation)\b/gm

export function highlightCodeHtml(text, mode = 'code') {
  const safe = escapeHtml(text)
  if (mode === 'brief') {
    return safe.replace(BRIEF_RE, (match, head, redacted) => {
      if (head) return `<span class="hl-head">${head}</span>`
      if (redacted) return `<span class="hl-redacted">${redacted}</span>`
      return match
    })
  }
  return safe.replace(CODE_RE, (match, redacted, comment, str, colon, kw) => {
    if (redacted) return `<span class="hl-redacted">${redacted}</span>`
    if (comment) return `<span class="hl-com">${comment}</span>`
    if (str) {
      const inner = str.replace(REDACTED_RE, '<span class="hl-redacted">$1</span>')
      return colon
        ? `<span class="hl-key">${inner}</span>${colon}`
        : `<span class="hl-str">${inner}</span>`
    }
    if (kw) return `<span class="hl-kw">${kw}</span>`
    return match
  })
}
