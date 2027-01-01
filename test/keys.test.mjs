import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keyToInput } from '../public/keys.js'

for (const [name, event, input] of [
  ['letter is left to xterm', { key: 'a' }, null],
  ['capital is left to xterm', { key: 'A', shiftKey: true }, null],
  ['space is left to xterm', { key: ' ' }, null],
  ['option letter is left to xterm', { key: 'å', altKey: true }, null],
  ['cmd shortcut is left to the app', { key: 'v', metaKey: true }, null],
  ['composing text is left alone', { key: 'Enter', isComposing: true }, null],
  ['modifier alone does nothing', { key: 'Shift', shiftKey: true }, null],
  ['enter', { key: 'Enter' }, { key: 'enter' }],
  ['ctrl c', { key: 'c', ctrlKey: true }, { key: 'ctrl+c' }],
  ['ctrl space', { key: ' ', ctrlKey: true }, { key: 'ctrl+space' }],
  ['shift tab', { key: 'Tab', shiftKey: true }, { key: 'shift+tab' }],
  ['option left', { key: 'ArrowLeft', altKey: true }, { key: 'alt+left' }],
  ['f5', { key: 'F5' }, { key: 'f5' }],
  ['page up', { key: 'PageUp' }, { text: '\x1b[5~' }],
]) test(`keys: ${name}`, () => assert.deepEqual(keyToInput(event), input))
