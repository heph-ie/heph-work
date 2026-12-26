export const secretMask = "••••••••"

const sensitive =
  /api[-_]?key|token|secret|password|passwd|private[-_]?key|authorization|cookie|credential|bearer/i
const known =
  /\b[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+[A-Za-z0-9._~+/-]+=*|sk-[A-Za-z0-9_-]{12,}|gh[po]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{25,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g

function quotedEnd(text: string, start: number, quote: string) {
  for (let i = start; i < text.length; i++) {
    if (text[i] === "\\") i++
    else if (text.startsWith(quote, i)) {
      if (quote === "'" && text[i + 1] === "'") i++
      else return i
    }
  }
  return text.length
}

// A sensitive field can hold a list or an inline map. Never leave its
// remaining elements visible after the first comma.
function collectionEnd(text: string, start: number) {
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const char = text[i]
    if (char === '"' || char === "'") i = quotedEnd(text, i + 1, char)
    else if (char === "[" || char === "{") depth++
    else if ((char === "]" || char === "}") && --depth === 0) return i + 1
  }
  return text.length
}

export function maskSensitiveConfig(content: string) {
  let redactedCount = 0
  function redact() {
    redactedCount++
    return secretMask
  }
  // Scan assignments without reserializing comments, whitespace or quotes.
  const assignment = /(?<![\w.-])(["']?)([\w.-]+)\1[ \t]*([:=])[ \t]*/g
  let masked = ""
  let cursor = 0
  for (
    let match = assignment.exec(content);
    match;
    match = assignment.exec(content)
  ) {
    const key = match[2]
    if (
      !sensitive.test(key) ||
      /^(?:max|input|output)[_-]?(?:output[_-]?)?tokens$/i.test(key)
    )
      continue
    let start = assignment.lastIndex
    const line = content.slice(
      content.lastIndexOf("\n", match.index - 1) + 1,
      match.index,
    )
    const standalone = /^\s*(?:export\s+)?$/.test(line)
    const block = /^[|>][+-]?\d?[ \t]*(?:#.*)?\r?\n/.exec(content.slice(start))
    let end: number
    if (block || (standalone && /^[\r\n]/.test(content[start]))) {
      start += block?.[0].length ?? 0
      const indent = line.search(/\S|$/)
      const next = new RegExp(`^[ ]{0,${indent}}\\S`, "gm")
      next.lastIndex = start
      end = next.exec(content)?.index ?? content.length
      const body = content.slice(start, end)
      start += body.length - body.trimStart().length
      end -= body.length - body.trimEnd().length
    } else {
      while (start < content.length && /\s/.test(content[start])) start++
      const quote = /^(?:"""|'''|"|')/.exec(content.slice(start))?.[0]
      if (quote) {
        start += quote.length
        end = quotedEnd(content, start, quote)
      } else if (content[start] === "[" || content[start] === "{") {
        end = collectionEnd(content, start)
      } else {
        const stop =
          standalone && (!match[1] || match[3] === "=")
            ? /[\r\n]/
            : /[,}\]\r\n]/
        end = start
        while (end < content.length && !stop.test(content[end])) {
          if (
            content[end] === "#" &&
            ((end === start && match[3] === ":") ||
              (end > start && /\s/.test(content[end - 1])))
          )
            break
          end++
        }
        while (end > start && /\s/.test(content[end - 1])) end--
      }
    }
    if (end <= start) continue
    assignment.lastIndex = end
    const value = content.slice(start, end)
    if (/^(?:true|false|\.\.\.)$/i.test(value) || value === secretMask) continue
    masked += content.slice(cursor, start) + redact()
    cursor = end
  }
  masked += content.slice(cursor)
  return {
    masked: masked.replace(known, (value) =>
      /\s\.\.\.$/.test(value) ? value : redact(),
    ),
    redactedCount,
  }
}
