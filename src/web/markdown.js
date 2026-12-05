// Safe zero-dependency Markdown renderer, syntax highlighter, diff parser, and formatting utilities.
// Security invariant: ALL untrusted text is HTML-escaped BEFORE any markup wrapping.

const ESC_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

export function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (ch) => ESC_MAP[ch])
}

export function safeUrl(url) {
  if (typeof url !== 'string') return null
  const trimmed = url.trim()
  if (!/^https?:\/\/[^\s"'<>]+$/i.test(trimmed)) return null
  return trimmed
}

const KW = 'const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|import|from|export|default|class|extends|new|async|await|try|catch|finally|throw|def|lambda|self|elif|pass|with|as|in|of|not|and|or|fn|pub|struct|impl|use|mod|match|enum|type|interface|package|func|defer|true|false|null|undefined|None|True|False|nil'

export function highlightCode(rawCode, lang = '') {
  const code = String(rawCode ?? '')
  const cleanLang = String(lang ?? '').trim().toLowerCase()

  if (cleanLang === 'diff' || cleanLang === 'patch') {
    return code
      .split('\n')
      .map((line) => {
        const esc = escapeHtml(line)
        if (line.startsWith('+++') || line.startsWith('---')) return `<span class="hl-com">${esc}</span>`
        if (line.startsWith('+')) return `<span class="hl-add">${esc}</span>`
        if (line.startsWith('-')) return `<span class="hl-del">${esc}</span>`
        if (line.startsWith('@@')) return `<span class="hl-hunk">${esc}</span>`
        return esc
      })
      .join('\n')
  }

  const hashComment = /^(py|python|sh|bash|zsh|shell|console|yaml|yml|toml|rb|ruby)$/.test(cleanLang) ? '|#.*$' : ''
  const tokenRe = new RegExp(
    `(\\/\\/.*$${hashComment}|\\/\\*[\\s\\S]*?\\*\\/)|("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\`(?:[^\`\\\\]|\\\\.)*\`)|(\\b\\d+(?:\\.\\d+)?\\b)|\\b(${KW})\\b`,
    'gm',
  )

  let out = ''
  let lastIdx = 0
  for (const m of code.matchAll(tokenRe)) {
    const idx = m.index ?? 0
    if (idx > lastIdx) out += escapeHtml(code.slice(lastIdx, idx))
    const [full, comment, str, num] = m
    const cls = comment ? 'hl-com' : str ? 'hl-str' : num ? 'hl-num' : 'hl-kw'
    out += `<span class="${cls}">${escapeHtml(full)}</span>`
    lastIdx = idx + full.length
  }
  if (lastIdx < code.length) out += escapeHtml(code.slice(lastIdx))
  return out
}

function renderInline(raw) {
  // Split out inline code spans first so markdown characters inside backticks stay literal.
  const parts = []
  const text = String(raw ?? '')
  const codeRe = /`([^`\n]+)`/g
  let last = 0
  for (const m of text.matchAll(codeRe)) {
    const idx = m.index ?? 0
    if (idx > last) parts.push({ kind: 'text', value: text.slice(last, idx) })
    parts.push({ kind: 'code', value: m[1] })
    last = idx + m[0].length
  }
  if (last < text.length) parts.push({ kind: 'text', value: text.slice(last) })

  return parts
    .map((p) => {
      if (p.kind === 'code') return `<code>${escapeHtml(p.value)}</code>`
      const rawSeg = p.value
      const tokens = []
      const stash = (html) => {
        const idx = tokens.push(html) - 1
        return `\u0000L${idx}\u0000`
      }
      const makeAnchor = (urlRaw, labelHtml) => {
        const clean = safeUrl(urlRaw)
        if (!clean) return null
        const attrUrl = escapeHtml(clean)
        return `<a href="${attrUrl}" target="_blank" rel="noopener noreferrer" data-external-url="${attrUrl}">${labelHtml}</a>`
      }

      // Single-pass token extraction for markdown links and bare URLs on raw text so formatting never corrupts hrefs
      // and markdown links never get nested <a> tags.
      let tokenized = rawSeg.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi, (full, label, url) => {
        const a = makeAnchor(url, escapeHtml(label))
        return a ? stash(a) : full
      })
      tokenized = tokenized.replace(/(^|[\s(])(https?:\/\/[^\s<>()]+)/gi, (match, pre, rawUrl) => {
        let url = rawUrl
        let trail = ''
        while (/[.,;:!?]$/.test(url)) { trail = url.slice(-1) + trail; url = url.slice(0, -1) }
        const a = makeAnchor(url, escapeHtml(url))
        return a ? `${pre}${stash(a)}${trail}` : match
      })

      let s = escapeHtml(tokenized)
      // Bold, italic, strikethrough (never touches stashed <a> tags)
      s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
      s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
      s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
      return s.replace(/\u0000L(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] ?? '')
    })
    .join('')
}

function renderCodeBlock(code, lang) {
  const cleanLang = escapeHtml(lang || 'text')
  const highlighted = highlightCode(code, lang)
  const rawAttr = escapeHtml(code)
  return (
    `<div class="code-block">` +
      `<div class="code-block-header">` +
        `<span>${cleanLang}</span>` +
        `<button class="btn btn-ghost btn-xs" type="button" data-copy-text="${rawAttr}">Copy</button>` +
      `</div>` +
      `<pre><code>${highlighted}</code></pre>` +
    `</div>`
  )
}

export function renderMarkdown(rawMd) {
  const src = String(rawMd ?? '').replace(/\r\n?/g, '\n')
  if (!src.trim()) return ''

  const lines = src.split('\n')
  const html = []
  let i = 0

  const isTableSep = (line) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)
  const splitTableRow = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())

  while (i < lines.length) {
    const line = lines[i]

    // Blank line
    if (!line.trim()) {
      i++
      continue
    }

    // Fenced code block
    const fence = line.match(/^\s*```([a-zA-Z0-9_+-]*)\s*$/)
    if (fence) {
      const lang = fence[1] || ''
      i++
      const codeLines = []
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++ // consume closing fence
      html.push(renderCodeBlock(codeLines.join('\n'), lang))
      continue
    }

    // Heading
    const heading = line.match(/^(#{1,6})\s+(.+)$/)
    if (heading) {
      const level = heading[1].length
      html.push(`<h${level}>${renderInline(heading[2].trim())}</h${level}>`)
      i++
      continue
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      html.push('<hr />')
      i++
      continue
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const qLines = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ''))
        i++
      }
      html.push(`<blockquote>${renderInline(qLines.join('\n')).replace(/\n/g, '<br />')}</blockquote>`)
      continue
    }

    // Markdown Table
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const headers = splitTableRow(line)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]))
        i++
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`
      const tbody = `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join('')}</tr>`).join('')}</tbody>`
      html.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`)
      continue
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items = []
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*•]\s+/, ''))
        i++
      }
      html.push(`<ul>${items.map((it) => `<li>${renderInline(it)}</li>`).join('')}</ul>`)
      continue
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''))
        i++
      }
      html.push(`<ol>${items.map((it) => `<li>${renderInline(it)}</li>`).join('')}</ol>`)
      continue
    }

    // Paragraph (gather until blank line or next block opener)
    const para = [line]
    i++
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i])
    ) {
      para.push(lines[i])
      i++
    }
    html.push(`<p>${renderInline(para.join('\n')).replace(/\n/g, '<br />')}</p>`)
  }

  return html.join('\n')
}

/**
 * Parse a git unified diff patch into per-file sections with line numbers.
 */
export function parseUnifiedDiff(patch) {
  const text = String(patch ?? '')
  if (!text.trim()) return []

  const files = []
  let current = null
  let oldLn = 0
  let newLn = 0

  for (const rawLine of text.split('\n')) {
    if (rawLine.startsWith('diff --git ')) {
      const m = rawLine.match(/^diff --git a\/(.+?) b\/(.+)$/)
      current = {
        path: m ? m[2] : rawLine.slice(11),
        oldPath: m ? m[1] : null,
        binary: false,
        lines: [],
      }
      files.push(current)
      continue
    }
    if (!current) continue

    if (rawLine.startsWith('Binary files ') || rawLine.startsWith('GIT binary patch')) {
      current.binary = true
      continue
    }
    if (rawLine.startsWith('+++ b/')) {
      current.path = rawLine.slice(6)
      continue
    }
    if (rawLine.startsWith('index ') || rawLine.startsWith('--- ') || rawLine.startsWith('+++ ') ||
        rawLine.startsWith('new file mode') || rawLine.startsWith('deleted file mode') ||
        rawLine.startsWith('old mode') || rawLine.startsWith('new mode') ||
        rawLine.startsWith('rename from') || rawLine.startsWith('rename to') ||
        rawLine.startsWith('similarity index')) {
      continue
    }

    const hunk = rawLine.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/)
    if (hunk) {
      oldLn = Number(hunk[1])
      newLn = Number(hunk[2])
      current.lines.push({ kind: 'hunk', oldLn: '', newLn: '', sign: '', text: rawLine }) // text already starts with @@
      continue
    }

    if (rawLine.startsWith('+')) {
      current.lines.push({ kind: 'add', oldLn: '', newLn: newLn++, sign: '+', text: rawLine.slice(1) })
    } else if (rawLine.startsWith('-')) {
      current.lines.push({ kind: 'del', oldLn: oldLn++, newLn: '', sign: '-', text: rawLine.slice(1) })
    } else if (rawLine.startsWith(' ')) {
      current.lines.push({ kind: 'ctx', oldLn: oldLn++, newLn: newLn++, sign: ' ', text: rawLine.slice(1) })
    } else if (rawLine.startsWith('\\')) {
      current.lines.push({ kind: 'hunk', oldLn: '', newLn: '', sign: '', text: rawLine })
    }
  }

  return files
}

export function langFromPath(filePath) {
  const ext = String(filePath ?? '').split('.').pop()?.toLowerCase() ?? ''
  const map = {
    js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'ts', tsx: 'ts',
    py: 'python', sh: 'sh', bash: 'sh', zsh: 'sh', yml: 'yaml', yaml: 'yaml',
    toml: 'toml', rb: 'ruby', rs: 'rust', go: 'go', json: 'json',
    css: 'css', html: 'html', md: 'md', sql: 'sql',
  }
  return map[ext] || ''
}

/* ============================================================================
 * Formatting Helpers (aligned with src/render.js)
 * ============================================================================ */

export function formatTokens(n) {
  const num = Number(n) || 0
  if (!num) return '0'
  return num >= 1000 ? `${(num / 1000).toFixed(num >= 10000 ? 0 : 1)}k` : String(num)
}

export function formatCost(costUsd, partial = false) {
  if (typeof costUsd !== 'number' || !Number.isFinite(costUsd)) return ''
  const formatted = costUsd < 0.01 ? costUsd.toFixed(4) : costUsd.toFixed(2)
  return `$${formatted}${partial ? '+' : ''}`
}

export function formatUsage(u) {
  if (!u) return ''
  const tok = (u.inputTokens || 0) + (u.outputTokens || 0)
  const parts = []
  if (typeof u.costUsd === 'number' && Number.isFinite(u.costUsd)) {
    parts.push(formatCost(u.costUsd, !!u.partialCost))
  }
  if (tok) parts.push(`${formatTokens(tok)} tok`)
  return parts.join(' · ')
}

export function formatElapsed(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rem = s % 60
  return `${m}m${String(rem).padStart(2, '0')}s`
}

export function formatTimeAgo(isoOrTs) {
  if (!isoOrTs) return ''
  const ts = typeof isoOrTs === 'number' ? isoOrTs : Date.parse(String(isoOrTs).includes('T') ? isoOrTs : `${isoOrTs}Z`)
  if (!Number.isFinite(ts)) return ''
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diff < 60) return 'just now'
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  return `${Math.floor(diff / 86400)}d ago`
}

export function domainOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}
