import { Box } from '@mui/material';
import { alpha } from '@mui/material/styles';
import Prism from 'prismjs';
import { useMemo, useState } from 'react';

import 'prismjs/components/prism-rust';
import 'prismjs/components/prism-wasm';
// The files of a verified source archive (task 0639): a Cargo project, often
// with the clients, services and sites of its repository (task 0697). Prism
// itself brings javascript, css and markup; tsx needs jsx and typescript first.
import 'prismjs/components/prism-toml';
import 'prismjs/components/prism-json';
import 'prismjs/components/prism-markdown';
import 'prismjs/components/prism-makefile';
import 'prismjs/components/prism-go';
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-jsx';
import 'prismjs/components/prism-tsx';
import 'prismjs/components/prism-yaml';
import 'prismjs/components/prism-sql';
import 'prismjs/components/prism-python';
import 'prismjs/components/prism-solidity';
import 'prismjs/components/prism-docker';

import { displayText } from './hiddenCharacters.js';

import type { Theme } from '@mui/material/styles';

/**
 * Above this source size highlighting is skipped and plain text renders
 * instead: Prism tokenization is synchronous, and the largest WAT outputs
 * (~600 KB for a 100 KB wasm) would block the main thread for long enough
 * to jank. The threshold comfortably covers every Rust output seen in the
 * task-0465 mainnet sweep (max ~130 KB). Line numbers render regardless.
 */
const HIGHLIGHT_LIMIT = 400_000;
const NBSP_STAND_IN = '\uE000';

/**
 * Above this line count the gutter (and with it the click-to-highlight
 * band) is skipped: each number is a DOM element, and the largest WAT
 * outputs run to ~57k lines (measured on mainnet, task 0465) — enough to
 * jank the tab. Every Rust output stays far below this.
 */
const GUTTER_LIMIT = 10_000;

/** Fixed metrics so the gutter, the text and the line-highlight band stay
 *  aligned; `pre` never wraps (horizontal overflow scrolls instead). */
const LINE_HEIGHT = 21;
const PAD_Y = 16;

/**
 * Token palette mapped onto the explorer theme, following the syntax-color
 * conventions of the Interface tab (`ContractInterface.typeColor`): types
 * blue, literals green. Keywords are the theme accent in dark mode, but
 * the accent yellow is illegible on the light surface — light mode uses
 * the violet scale instead. Macros get the warning color on purpose:
 * `todo!()` holes are the honesty signal of the whole feature and should
 * pop out of the reconstructed source.
 */
const tokenSx = (theme: Theme) => {
  const keyword =
    theme.palette.mode === 'light'
      ? theme.palette.violet[600]
      : theme.palette.text.accent;
  return {
    '& .token.comment': {
      color: theme.palette.text.tertiary,
      fontStyle: 'italic',
    },
    // A markup tag token holds the whole tag; the one inside it is its name.
    '& .token.keyword, & .token.tag .token.tag, & .token.selector': {
      color: keyword,
    },
    '& .token.string, & .token.char, & .token.number, & .token.boolean, & .token.attr-value':
      {
        color: theme.palette.text.success,
      },
    '& .token.class-name, & .token.type-definition, & .token.namespace, & .token.builtin':
      {
        color: theme.palette.blue[600],
      },
    '& .token.macro, & .token.macro .token.function': {
      color: theme.palette.warning.main,
    },
    '& .token.attribute': { color: theme.palette.text.tertiary },
    '& .token.lifetime-annotation': { color: keyword },
    '& .token.punctuation, & .token.operator': {
      color: theme.palette.text.secondary,
    },
  };
};

/** Prism grammar names this viewer loads; `none` renders plain text. */
export type CodeLanguage =
  | 'rust'
  | 'wasm'
  | 'toml'
  | 'json'
  | 'markdown'
  | 'makefile'
  | 'go'
  | 'typescript'
  | 'tsx'
  | 'javascript'
  | 'yaml'
  | 'sql'
  | 'python'
  | 'solidity'
  | 'markup'
  | 'css'
  | 'docker'
  | 'none';

/**
 * Scrollable source viewer: Prism-highlighted code (Rust/WAT for the
 * Decompilation tab, the files of a Cargo project for Verified Code), a
 * sticky line-number gutter (excluded from text selection so copied code
 * stays clean), and click-a-number line highlighting. Loaded lazily so
 * Prism stays out of the main bundle.
 */
export default function CodeHighlight({
  source,
  language,
  height,
}: {
  source: string;
  language: CodeLanguage;
  /** Fixed height, so a file tree beside the viewer lines up with it;
   *  unset, the viewer grows with the source up to 640 px. */
  height?: number;
}) {
  const [selectedLine, setSelectedLine] = useState<number | null>(null);

  // Drawn with hidden characters made visible (see `displayText`).
  const shown = useMemo(() => displayText(source), [source]);

  const html = useMemo(() => {
    if (shown.length > HIGHLIGHT_LIMIT) return null;
    const grammar = Prism.languages[language];
    if (grammar == null) return null;
    // Prism's encoder turns a no-break space into a plain one; carry it
    // through on a private-use stand-in instead (plain view if the text
    // already holds one).
    if (shown.includes(NBSP_STAND_IN)) return null;
    return Prism.highlight(
      shown.replaceAll('\u00A0', NBSP_STAND_IN),
      grammar,
      language
    ).replaceAll(NBSP_STAND_IN, '\u00A0');
  }, [shown, language]);

  // A final newline ends the last line; it does not start another.
  const lineCount = useMemo(() => {
    const lines = shown.split('\n').length;
    return shown.endsWith('\n') && lines > 1 ? lines - 1 : lines;
  }, [shown]);
  const showGutter = lineCount <= GUTTER_LIMIT;

  return (
    <Box
      sx={(theme) => ({
        borderRadius: `${theme.shape.radius.s}px`,
        border: `1px solid ${theme.palette.stroke.default}`,
        backgroundColor: theme.palette.surface.grayMainAlt,
        overflow: 'auto',
        maxHeight: height ?? 640,
        ...(height != null && { height }),
        fontFamily: 'monospace',
        fontSize: 13,
        lineHeight: `${LINE_HEIGHT}px`,
      })}
    >
      <Box sx={{ display: 'flex', minWidth: 'max-content' }}>
        {showGutter && (
          <Box
            aria-hidden
            sx={(theme) => ({
              position: 'sticky',
              left: 0,
              zIndex: 1,
              flexShrink: 0,
              userSelect: 'none',
              textAlign: 'right',
              py: `${PAD_Y}px`,
              px: 1.5,
              color: theme.palette.text.tertiary,
              backgroundColor: theme.palette.surface.grayMainAlt,
              borderRight: `1px solid ${theme.palette.stroke.default}`,
            })}
          >
            {Array.from({ length: lineCount }, (_, i) => i + 1).map((n) => (
              <Box
                key={n}
                onClick={() =>
                  setSelectedLine((prev) => (prev === n ? null : n))
                }
                sx={(theme) => ({
                  cursor: 'pointer',
                  '&:hover': { color: theme.palette.text.primary },
                  ...(n === selectedLine && {
                    color: theme.palette.text.primary,
                  }),
                })}
              >
                {n}
              </Box>
            ))}
          </Box>
        )}
        <Box
          sx={{
            position: 'relative',
            flex: 1,
            py: `${PAD_Y}px`,
            pl: 1.5,
            pr: 2,
          }}
        >
          {showGutter && selectedLine != null && (
            <Box
              sx={(theme) => ({
                position: 'absolute',
                left: 0,
                right: 0,
                top: PAD_Y + (selectedLine - 1) * LINE_HEIGHT,
                height: LINE_HEIGHT,
                backgroundColor: alpha(theme.palette.text.accent, 0.14),
                pointerEvents: 'none',
              })}
            />
          )}
          {html == null ? (
            <Box component="pre" sx={{ m: 0, font: 'inherit' }}>
              {shown}
            </Box>
          ) : (
            // Prism escapes the input during tokenization, so the produced
            // HTML is safe to inject; this is the library's canonical usage.
            <Box
              component="pre"
              sx={(theme) => ({ m: 0, font: 'inherit', ...tokenSx(theme) })}
              dangerouslySetInnerHTML={{ __html: html }}
            />
          )}
        </Box>
      </Box>
    </Box>
  );
}
