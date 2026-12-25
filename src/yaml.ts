// Zero-dependency YAML subset parser for `.ccloud.yml` and local Spring/YAML config files.
// Supports mappings, sequences, inline flow arrays/objects, single/double-quoted strings,
// block scalars (`|`, `>`), comments, numbers, booleans, null, and JSON documents.

type Line = { indent: number; text: string; raw: string; lineNo: number }

export class YamlParseError extends Error {
  constructor(message: string, readonly lineNo?: number) {
    super(lineNo ? `YAML parse error at line ${lineNo}: ${message}` : `YAML parse error: ${message}`)
  }
}

/** Strips an unquoted `# ...` comment from a YAML line (only when `#` is at start or preceded by whitespace). */
function stripComment(line: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote === '"') {
      if (ch === '\\') { i++; continue }
      if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'") {
        if (line[i + 1] === "'") { i++; continue }
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
      return line.slice(0, i)
    }
  }
  return line
}

function unquoteDouble(raw: string): string {
  let out = ''
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i]
    if (ch !== '\\') { out += ch; continue }
    const next = raw[++i]
    if (next === undefined) break
    switch (next) {
      case 'n': out += '\n'; break
      case 'r': out += '\r'; break
      case 't': out += '\t'; break
      case '\\': out += '\\'; break
      case '"': out += '"'; break
      case '/': out += '/'; break
      case '0': out += '\0'; break
      case 'u': {
        const hex = raw.slice(i + 1, i + 5)
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16))
          i += 4
        } else {
          out += 'u'
        }
        break
      }
      default: out += next
    }
  }
  return out
}

function splitFlowItems(inner: string): string[] {
  const items: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let depth = 0
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (quote === '"') {
      current += ch
      if (ch === '\\' && i + 1 < inner.length) current += inner[++i]
      else if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      current += ch
      if (ch === "'") {
        if (inner[i + 1] === "'") current += inner[++i]
        else quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue }
    if (ch === '[' || ch === '{') { depth++; current += ch; continue }
    if (ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); current += ch; continue }
    if (ch === ',' && depth === 0) {
      items.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim() !== '') items.push(current.trim())
  return items
}

function findMappingColon(text: string): number {
  let quote: '"' | "'" | null = null
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote === '"') {
      if (ch === '\\') { i++; continue }
      if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") { i++; continue }
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '[' || ch === '{') { depth++; continue }
    if (ch === ']' || ch === '}') { depth = Math.max(0, depth - 1); continue }
    if (ch === ':' && depth === 0) {
      const next = text[i + 1]
      if (next === undefined || next === ' ' || next === '\t') return i
    }
  }
  return -1
}

function parseScalar(raw: string, lineNo?: number): unknown {
  const value = raw.trim()
  if (value === '' || value === 'null' || value === 'Null' || value === 'NULL' || value === '~') return null
  if (value === 'true' || value === 'True' || value === 'TRUE') return true
  if (value === 'false' || value === 'False' || value === 'FALSE') return false
  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) throw new YamlParseError('unterminated double-quoted string', lineNo)
    return unquoteDouble(value)
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) throw new YamlParseError('unterminated single-quoted string', lineNo)
    return value.slice(1, -1).replace(/''/g, "'")
  }
  if (value.startsWith('[')) {
    if (!value.endsWith(']')) throw new YamlParseError('unterminated flow sequence', lineNo)
    const inner = value.slice(1, -1).trim()
    if (!inner) return []
    return splitFlowItems(inner).map((item) => parseScalar(item, lineNo))
  }
  if (value.startsWith('{')) {
    if (!value.endsWith('}')) throw new YamlParseError('unterminated flow mapping', lineNo)
    const inner = value.slice(1, -1).trim()
    if (!inner) return {}
    const obj: Record<string, unknown> = {}
    for (const part of splitFlowItems(inner)) {
      const colon = findMappingColon(part)
      if (colon < 0) throw new YamlParseError(`invalid flow mapping entry: ${part}`, lineNo)
      const key = parseKey(part.slice(0, colon), lineNo)
      obj[key] = parseScalar(part.slice(colon + 1), lineNo)
    }
    return obj
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) {
    const num = Number(value)
    if (Number.isSafeInteger(num) || value.includes('.') || value.includes('e') || value.includes('E')) return num
  }
  if (/^0x[0-9a-fA-F]+$/.test(value)) return parseInt(value, 16)
  return value
}

function parseKey(raw: string, lineNo?: number): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"') || trimmed.length < 2) throw new YamlParseError('unterminated quoted key', lineNo)
    return unquoteDouble(trimmed)
  }
  if (trimmed.startsWith("'")) {
    if (!trimmed.endsWith("'") || trimmed.length < 2) throw new YamlParseError('unterminated quoted key', lineNo)
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
}

function isSeqItem(text: string): boolean {
  return text === '-' || text.startsWith('- ') || text.startsWith('-\t')
}

function countIndent(line: string): number {
  let indent = 0
  while (indent < line.length && line[indent] === ' ') indent++
  return indent
}

/** Parses YAML (or JSON) text into plain JS values. Throws `YamlParseError` on malformed YAML. */
export function parseYaml(input: string): unknown {
  const cleaned = input.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const trimmed = cleaned.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return JSON.parse(trimmed) } catch { /* fall through to YAML parser */ }
  }

  const rawLines = cleaned.split('\n')
  const lines: Line[] = []
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]
    if (/^\t+/.test(raw)) throw new YamlParseError('tabs are not allowed for indentation', i + 1)
    const stripped = stripComment(raw).trimEnd()
    const content = stripped.trimStart()
    if (!content) continue
    if (content === '---' || content === '...') continue
    lines.push({ indent: countIndent(stripped), text: content, raw, lineNo: i + 1 })
  }
  if (lines.length === 0) return null

  let pos = 0

  function parseBlockScalar(parentIndent: number, style: string, startLineNo: number): string {
    const folded = style.startsWith('>')
    const chomp = style.endsWith('-') ? 'strip' : style.endsWith('+') ? 'keep' : 'clip'
    const collected: string[] = []
    let blockIndent = -1
    let rawIdx = startLineNo // rawLines is 0-indexed, startLineNo is 1-indexed -> next line
    while (rawIdx < rawLines.length) {
      const rawLine = rawLines[rawIdx]
      if (!rawLine.trim()) {
        collected.push('')
        rawIdx++
        continue
      }
      const indent = countIndent(rawLine)
      if (indent <= parentIndent) break
      if (blockIndent < 0) blockIndent = indent
      collected.push(rawLine.slice(Math.min(blockIndent, rawLine.length)))
      rawIdx++
    }
    // Advance `pos` past all logical lines consumed by the block scalar.
    while (pos < lines.length && lines[pos].lineNo <= rawIdx) pos++
    while (collected.length && collected[collected.length - 1] === '' && chomp !== 'keep') {
      collected.pop()
    }
    let body = folded
      ? collected.join('\n').replace(/([^\n])\n([^\n])/g, '$1 $2')
      : collected.join('\n')
    if (chomp === 'clip' && body.length > 0) body += '\n'
    return body
  }

  function parseNode(minIndent: number): unknown {
    if (pos >= lines.length) return null
    const line = lines[pos]
    if (line.indent < minIndent) return null
    if (isSeqItem(line.text)) return parseSequence(line.indent)
    if (findMappingColon(line.text) >= 0) return parseMapping(line.indent)
    pos++
    return parseScalar(line.text, line.lineNo)
  }

  function parseSequence(seqIndent: number): unknown[] {
    const arr: unknown[] = []
    while (pos < lines.length) {
      const line = lines[pos]
      if (line.indent < seqIndent) break
      if (line.indent > seqIndent || !isSeqItem(line.text)) break
      pos++
      const rest = line.text.length > 1 ? line.text.slice(1).trimStart() : ''
      if (!rest) {
        if (pos < lines.length && lines[pos].indent > seqIndent) {
          arr.push(parseNode(lines[pos].indent))
        } else {
          arr.push(null)
        }
        continue
      }
      if (/^[|>][+-]?$/.test(rest)) {
        arr.push(parseBlockScalar(seqIndent, rest, line.lineNo))
        continue
      }
      const itemIndent = line.indent + (line.text.length - rest.length)
      if (isSeqItem(rest)) {
        lines.splice(pos, 0, { indent: itemIndent, text: rest, raw: line.raw, lineNo: line.lineNo })
        arr.push(parseSequence(itemIndent))
        continue
      }
      const colon = findMappingColon(rest)
      if (colon >= 0) {
        const obj: Record<string, unknown> = {}
        const key = parseKey(rest.slice(0, colon), line.lineNo)
        const valText = rest.slice(colon + 1).trim()
        if (!valText) {
          if (pos < lines.length && lines[pos].indent > itemIndent) {
            obj[key] = parseNode(lines[pos].indent)
          } else if (pos < lines.length && lines[pos].indent === itemIndent && isSeqItem(lines[pos].text)) {
            obj[key] = parseSequence(itemIndent)
          } else {
            obj[key] = null
          }
        } else if (/^[|>][+-]?$/.test(valText)) {
          obj[key] = parseBlockScalar(itemIndent, valText, line.lineNo)
        } else {
          obj[key] = parseScalar(valText, line.lineNo)
        }
        // Remaining sibling keys belonging to this inline sequence-item mapping.
        while (pos < lines.length && lines[pos].indent >= itemIndent) {
          if (lines[pos].indent > itemIndent) {
            throw new YamlParseError(`unexpected indentation`, lines[pos].lineNo)
          }
          if (isSeqItem(lines[pos].text)) break
          const sibling = lines[pos]
          const c = findMappingColon(sibling.text)
          if (c < 0) throw new YamlParseError(`expected mapping entry`, sibling.lineNo)
          pos++
          const sKey = parseKey(sibling.text.slice(0, c), sibling.lineNo)
          const sVal = sibling.text.slice(c + 1).trim()
          obj[sKey] = parseMappingValue(itemIndent, sVal, sibling.lineNo)
        }
        arr.push(obj)
        continue
      }
      arr.push(parseScalar(rest, line.lineNo))
    }
    return arr
  }

  function parseMappingValue(mapIndent: number, valText: string, lineNo: number): unknown {
    if (!valText) {
      if (pos < lines.length && lines[pos].indent > mapIndent) {
        return parseNode(lines[pos].indent)
      }
      if (pos < lines.length && lines[pos].indent === mapIndent && isSeqItem(lines[pos].text)) {
        return parseSequence(mapIndent)
      }
      return null
    }
    if (/^[|>][+-]?$/.test(valText)) {
      return parseBlockScalar(mapIndent, valText, lineNo)
    }
    return parseScalar(valText, lineNo)
  }

  function parseMapping(mapIndent: number): Record<string, unknown> {
    const obj: Record<string, unknown> = {}
    while (pos < lines.length) {
      const line = lines[pos]
      if (line.indent < mapIndent) break
      if (line.indent > mapIndent) throw new YamlParseError('unexpected indentation', line.lineNo)
      if (isSeqItem(line.text)) break
      const colon = findMappingColon(line.text)
      if (colon < 0) throw new YamlParseError(`expected key: value mapping`, line.lineNo)
      pos++
      const key = parseKey(line.text.slice(0, colon), line.lineNo)
      const valText = line.text.slice(colon + 1).trim()
      obj[key] = parseMappingValue(mapIndent, valText, line.lineNo)
    }
    return obj
  }

  return parseNode(lines[0].indent)
}
