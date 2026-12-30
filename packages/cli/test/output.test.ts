import { describe, expect, it } from 'vitest'
import { formatTable } from '../src/ui/output.js'

describe('formatTable', () => {
  it('pads columns to the widest header or cell with a two-space gutter', () => {
    expect(
      formatTable(
        ['ID', 'NAME'],
        [
          ['a', 'Alice'],
          ['long-id', 'Bo'],
        ],
      ),
    ).toEqual(['ID       NAME', 'a        Alice', 'long-id  Bo'])
  })

  it('does not leave trailing whitespace on the last column', () => {
    const lines = formatTable(
      ['A', 'B'],
      [
        ['1', ''],
        ['2', 'value'],
      ],
    )
    expect(lines).toEqual(['A  B', '1', '2  value'])
    expect(lines.every((line) => line === line.trimEnd())).toBe(true)
  })

  it('handles empty rows and missing cells', () => {
    expect(formatTable(['A', 'B'], [])).toEqual(['A  B'])
    expect(formatTable(['A', 'B'], [['x']])).toEqual(['A  B', 'x'])
  })
})
