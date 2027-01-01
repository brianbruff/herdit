import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bars, ring, ticks, trend } from '../public/charts.js'

test('ticks are round and reach the highest value', () => {
  assert.deepEqual(ticks(0), [0, 1])
  assert.deepEqual(ticks(3), [0, 1, 2, 3])
  assert.deepEqual(ticks(7), [0, 2, 4, 6, 8])
  assert.deepEqual(ticks(41), [0, 20, 40, 60])
})
test('empty and zero data draw no marks and no NaN', () => {
  for (const html of [ring(0, 0, '--blue'), bars([{ label: 'a', value: 0, parts: [[0, '--blue']] }]), trend([['2027-01-01', 0], ['2027-01-02', 0]], 'commit')]) {
    assert.doesNotMatch(html, /NaN|Infinity/)
  }
  assert.doesNotMatch(ring(0, 5, '--blue'), /dasharray/)
  assert.match(ring(1, 4, '--blue'), /dasharray="25 100"/)
})
test('labels are escaped', () => assert.doesNotMatch(bars([{ label: '<b>', value: 1, parts: [[1, '--blue']] }]), /<b>/))
