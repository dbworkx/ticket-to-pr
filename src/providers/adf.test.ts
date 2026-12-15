import { assert, test } from 'orca/testing'
import { adfToMarkdown, textToAdf } from './adf'

const text = (t: string, marks?: unknown[]) => ({ type: 'text', text: t, ...(marks ? { marks } : {}) })
const p = (...content: unknown[]) => ({ type: 'paragraph', content })

test('ADF descriptions become Markdown', () => {
  const doc = {
    type: 'doc',
    version: 1,
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [text('Goal')] },
      p(text('Make it '), text('blue', [{ type: 'strong' }]), text(', see '), text('docs', [{ type: 'link', attrs: { href: 'https://example.com' } }])),
      {
        type: 'bulletList',
        content: [
          { type: 'listItem', content: [p(text('one'))] },
          { type: 'listItem', content: [p(text('two')), { type: 'bulletList', content: [{ type: 'listItem', content: [p(text('nested'))] }] }] }
        ]
      },
      { type: 'orderedList', attrs: { order: 3 }, content: [{ type: 'listItem', content: [p(text('third'))] }] },
      { type: 'codeBlock', attrs: { language: 'ts' }, content: [text('const a = 1')] },
      { type: 'blockquote', content: [p(text('quoted'))] },
      {
        type: 'table',
        content: [
          { type: 'tableRow', content: [{ type: 'tableHeader', content: [p(text('A'))] }, { type: 'tableHeader', content: [p(text('B'))] }] },
          { type: 'tableRow', content: [{ type: 'tableCell', content: [p(text('1'))] }, { type: 'tableCell', content: [p(text('x|y'))] }] }
        ]
      },
      p({ type: 'mention', attrs: { text: '@Sam' } }, text(' please'), { type: 'hardBreak' }, text('thanks')),
      { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'x' } }] }
    ]
  }
  assert.equal(
    adfToMarkdown(doc),
    [
      '## Goal',
      'Make it **blue**, see [docs](https://example.com)',
      '- one\n- two\n  - nested',
      '3. third',
      '```ts\nconst a = 1\n```',
      '> quoted',
      '| A | B |\n| --- | --- |\n| 1 | x\\|y |',
      '@Sam please\nthanks'
    ].join('\n\n')
  )
})

test('missing or plain descriptions stay readable', () => {
  assert.equal(adfToMarkdown(null), '')
  assert.equal(adfToMarkdown('plain'), 'plain')
  assert.equal(adfToMarkdown({ type: 'doc', content: [{ type: 'unknownBlock', content: [p(text('kept'))] }] }), 'kept')
})

test('comments become ADF paragraphs with links', () => {
  assert.deepEqual(textToAdf('Draft PR: https://github.com/o/r/pull/7\n(not reviewed)'), {
    type: 'doc',
    version: 1,
    content: [
      p(text('Draft PR: '), text('https://github.com/o/r/pull/7', [{ type: 'link', attrs: { href: 'https://github.com/o/r/pull/7' } }])),
      p(text('(not reviewed)'))
    ]
  })
})
