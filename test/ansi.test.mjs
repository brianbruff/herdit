import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ansiToHtml } from '../public/ansi.js'

for (const [name, input, output] of [
  ['plain text', 'a\r\nb', 'a\nb'],
  ['256 colours, then reset', '\x1b[38;5;232m\x1b[48;5;4mx\x1b[0my', '<span style="color:rgb(8,8,8);background:#2744c7">x</span>y'],
  ['colour cube', '\x1b[38;5;76mx', '<span style="color:rgb(95,215,0)">x</span>'],
  ['true colour next to bold', '\x1b[38;2;1;2;3;1mx', '<span style="color:rgb(1,2,3);font-weight:700">x</span>'],
  ['bright, then default', '\x1b[91mx\x1b[39my', '<span style="color:#dd7975">x</span>y'],
  ['inverse with no colours', '\x1b[7mx\x1b[27my', '<span style="color:#000;background:#c7c7c7">x</span>y'],
  ['empty code is a reset', '\x1b[1mx\x1b[my', '<span style="font-weight:700">x</span>y'],
  ['other codes are dropped', '\x1b[2J\x1b]0;title\x07x\x1b[?25l', 'x'],
  ['html is escaped', '\x1b[31m<img src=x onerror="a">', '<span style="color:#b43c2a">&#60;img src=x onerror=&#34;a&#34;&#62;</span>'],
]) test(`ansi: ${name}`, () => assert.equal(ansiToHtml(input), output))
