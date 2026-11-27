import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { chunkText } from './chunkingService.ts'

describe('chunkText', () => {
  it('handles empty, short, exact and overlapping boundaries', () => {
    assert.deepEqual(chunkText('  \n '), [])
    assert.deepEqual(chunkText('one   two', 3, 1), ['one two'])
    assert.deepEqual(chunkText('one two three', 3, 1), ['one two three'])
    assert.deepEqual(chunkText('one two three four five six', 3, 1), [
      'one two three',
      'three four five',
      'five six',
    ])
    assert.deepEqual(chunkText('one two three four', 2, 0), ['one two', 'three four'])
    const words = Array.from({ length: 600 }, (_, i) => String(i))
    const chunks = chunkText(words.join(' '))
    assert.deepEqual(chunks.map((chunk) => chunk.split(' ').length), [200, 200, 200, 90])
  })

  it('rejects invalid chunk settings', () => {
    for (const [size, overlap] of [[0, 0], [2, 2], [2, -1], [2.5, 1], [3, 1.5]]) {
      assert.throws(() => chunkText('text', size, overlap), /Invalid chunk configuration/)
    }
  })
})
