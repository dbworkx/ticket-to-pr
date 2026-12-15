// Jira Cloud writes rich text as ADF (Atlassian Document Format), a JSON tree.
// Ardea reads descriptions as Markdown and writes short comments as plain paragraphs.

type Mark = { type?: string; attrs?: Record<string, unknown> }
type AdfNode = { type?: string; text?: string; content?: AdfNode[]; attrs?: Record<string, unknown>; marks?: Mark[] }

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')

export function adfToMarkdown(doc: unknown): string {
  if (typeof doc === 'string') return doc
  if (!doc || typeof doc !== 'object') return ''
  return blocks((doc as AdfNode).content ?? []).trim()
}

function blocks(nodes: readonly AdfNode[]): string {
  return nodes
    .map(block)
    .filter((b) => b.trim())
    .join('\n\n')
}

function block(n: AdfNode): string {
  const content = n.content ?? []
  switch (n.type) {
    case 'paragraph':
      return inline(content)
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(n.attrs?.level) || 1))
      return `${'#'.repeat(level)} ${inline(content)}`
    }
    case 'bulletList':
      return list(content, () => '- ')
    case 'orderedList': {
      const start = Number(n.attrs?.order) || 1
      return list(content, (i) => `${start + i}. `)
    }
    case 'taskList':
      return list(content, (_i, item) => (item.attrs?.state === 'DONE' ? '- [x] ' : '- [ ] '))
    case 'codeBlock':
      return `\`\`\`${str(n.attrs?.language)}\n${plain(content)}\n\`\`\``
    case 'blockquote':
    case 'panel':
      return quote(blocks(content))
    case 'rule':
      return '---'
    case 'table':
      return table(content)
    case 'expand':
    case 'nestedExpand': {
      const title = str(n.attrs?.title)
      return [title ? `**${title}**` : '', blocks(content)].filter(Boolean).join('\n\n')
    }
    case 'mediaSingle':
    case 'mediaGroup':
    case 'media':
      return ''
    default:
      return content.length ? blocks(content) : inline([n])
  }
}

function list(items: readonly AdfNode[], marker: (i: number, item: AdfNode) => string): string {
  return items
    .map((item, i) => {
      const m = marker(i, item)
      const body = item.type === 'taskItem' ? inline(item.content ?? []) : (item.content ?? []).map(block).join('\n')
      const [first = '', ...rest] = body.split('\n')
      return [m + first, ...rest.map((l) => (l ? ' '.repeat(m.length) + l : l))].join('\n')
    })
    .join('\n')
}

function quote(text: string): string {
  return text
    .split('\n')
    .map((l) => (l ? `> ${l}` : '>'))
    .join('\n')
}

function table(rows: readonly AdfNode[]): string {
  const cells = rows.map((r) => (r.content ?? []).map((c) => blocks(c.content ?? []).replace(/\n+/g, ' ').replace(/\|/g, '\\|')))
  if (!cells.length) return ''
  const width = Math.max(...cells.map((r) => r.length))
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? '').join(' | ')} |`
  return [line(cells[0]), `|${' --- |'.repeat(width)}`, ...cells.slice(1).map(line)].join('\n')
}

function plain(nodes: readonly AdfNode[]): string {
  return nodes.map((n) => (n.type === 'hardBreak' ? '\n' : (n.text ?? plain(n.content ?? [])))).join('')
}

function inline(nodes: readonly AdfNode[]): string {
  return nodes.map(inlineNode).join('')
}

function inlineNode(n: AdfNode): string {
  switch (n.type) {
    case 'text':
      return withMarks(n.text ?? '', n.marks ?? [])
    case 'hardBreak':
      return '\n'
    case 'mention':
      return str(n.attrs?.text) || '@someone'
    case 'emoji':
      return str(n.attrs?.text) || str(n.attrs?.shortName)
    case 'inlineCard':
    case 'blockCard':
      return str(n.attrs?.url)
    case 'status':
      return str(n.attrs?.text)
    case 'date': {
      const ms = Number(n.attrs?.timestamp)
      return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : ''
    }
    default:
      return n.text ?? inline(n.content ?? [])
  }
}

function withMarks(text: string, marks: readonly Mark[]): string {
  let out = text
  for (const m of marks) {
    if (m.type === 'code') out = `\`${out}\``
    else if (m.type === 'strong') out = `**${out}**`
    else if (m.type === 'em') out = `*${out}*`
    else if (m.type === 'strike') out = `~~${out}~~`
  }
  const link = marks.find((m) => m.type === 'link')
  const href = str(link?.attrs?.href)
  return href ? `[${out}](${href})` : out
}

/** Plain text as ADF: one paragraph per non-empty line, web addresses as links. */
export function textToAdf(text: string): Record<string, unknown> {
  const content = text
    .split('\n')
    .filter((l) => l.trim())
    .map((line) => ({
      type: 'paragraph',
      content: line
        .split(/(https?:\/\/\S+)/)
        .filter(Boolean)
        .map((part) =>
          /^https?:\/\//.test(part)
            ? { type: 'text', text: part, marks: [{ type: 'link', attrs: { href: part } }] }
            : { type: 'text', text: part }
        )
    }))
  return { type: 'doc', version: 1, content }
}
