import { describe, expect, it } from 'vitest';

import { renderWithProviders } from '../../../test-utils.js';
import CodeHighlight, { type CodeLanguage } from '../CodeHighlight.js';

const NBSP = String.fromCharCode(0xa0);

describe('CodeHighlight', () => {
  it('keeps a no-break space through highlighting', () => {
    const { container } = renderWithProviders(
      <CodeHighlight source={`let a${NBSP}= 1;`} language="rust" />
    );
    expect(container.querySelector('pre')?.textContent).toBe(
      `let a${NBSP}= 1;`
    );
  });

  it.each<[CodeLanguage, string, string]>([
    ['go', 'func main() {}', 'func'],
    ['typescript', 'interface A {}', 'interface'],
    ['tsx', 'const a = <b />;', 'const'],
    ['javascript', 'const a = 1;', 'const'],
    ['yaml', 'on: true', 'true'],
    ['sql', 'SELECT 1;', 'SELECT'],
    ['python', 'def f(): pass', 'def'],
    ['solidity', 'contract A {}', 'contract'],
    ['markup', '<svg width="1" />', 'svg'],
    ['markup', '<svg width="1" />', '"1"'],
    ['python', 'len(a)', 'len'],
    ['css', 'a { color: red }', 'a'],
    ['docker', 'FROM rust:1', 'FROM'],
  ])('colours %s: %s', (language, source, word) => {
    const { container } = renderWithProviders(
      <CodeHighlight source={source} language={language} />
    );
    const pre = container.querySelector('pre');
    expect(pre?.textContent).toBe(source);
    const token = [...(pre?.querySelectorAll('.token') ?? [])].find((t) =>
      t.textContent?.endsWith(word)
    );
    const plain = getComputedStyle(pre as Element).color;
    expect(token).toBeDefined();
    expect(getComputedStyle(token as Element).color).not.toBe(plain);
  });

  it('numbers lines without one for a final newline', () => {
    const { container } = renderWithProviders(
      <CodeHighlight source={'a\nb\n'} language="none" />
    );
    const gutter = container.querySelector('[aria-hidden]');
    expect(gutter?.textContent).toBe('12');
  });

  it('draws a lone carriage return as a marked line break', () => {
    const { container } = renderWithProviders(
      <CodeHighlight source={'a\rb'} language="none" />
    );
    expect(container.querySelector('pre')?.textContent).toBe('a␍\nb');
  });
});
