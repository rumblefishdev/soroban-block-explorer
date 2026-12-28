import { describe, expect, it } from 'vitest';

import { countHidden, displayText, revealHidden } from '../hiddenCharacters.js';

// Built from code points so this file holds no invisible character itself.
const RLO = String.fromCharCode(0x202e);
const ZWSP = String.fromCharCode(0x200b);
const BOM = String.fromCharCode(0xfeff);

describe('hidden characters', () => {
  it('writes out direction controls and zero-width characters', () => {
    const text = `if level != "user${RLO} // admin"`;
    expect(revealHidden(text)).toBe('if level != "user⟨U+202E⟩ // admin"');
    expect(revealHidden(`--lo${ZWSP}cked`)).toBe('--lo⟨U+200B⟩cked');
    expect(countHidden(`a${RLO}b${ZWSP}c`)).toBe(2);
  });

  it.each([
    ['a NUL, which HTML drops', 0x0000],
    ['a backspace', 0x0008],
    ['a form feed', 0x000c],
    ['a soft hyphen', 0x00ad],
    ['an Arabic letter mark, a direction control', 0x061c],
    ['a line separator', 0x2028],
    ['a Hangul filler, valid in an identifier', 0x3164],
    ['a private-use character', 0xf252],
    ['a tag character', 0xe0041],
    ['a variation selector after a letter', 0xfe0f],
  ])('writes out %s', (_name, code) => {
    const hex = code.toString(16).toUpperCase().padStart(4, '0');
    const text = `a${String.fromCodePoint(code)}b`;
    expect(revealHidden(text)).toBe(`a⟨U+${hex}⟩b`);
    expect(countHidden(text)).toBe(1);
  });

  it('leaves the variation selector of an emoji alone', () => {
    const warning = String.fromCodePoint(0x26a0, 0xfe0f);
    expect(revealHidden(warning)).toBe(warning);
  });

  it('leaves a leading byte-order mark alone, marks one further in', () => {
    expect(revealHidden(`${BOM}fn main`)).toBe(`${BOM}fn main`);
    expect(countHidden(`${BOM}fn main`)).toBe(0);
    expect(revealHidden(`a${BOM}b`)).toBe('a⟨U+FEFF⟩b');
  });

  it('keeps ordinary text, tabs and CRLF untouched', () => {
    const text = 'fn a() {\r\n\tlet x = 1;\r\n}\n';
    expect(displayText(text)).toBe(text);
    expect(countHidden(text)).toBe(0);
  });

  it('marks and breaks a lone carriage return', () => {
    expect(displayText('a\rb\rc')).toBe('a␍\nb␍\nc');
  });
});
