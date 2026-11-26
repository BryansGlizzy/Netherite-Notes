import type { Editor } from '@tiptap/core';

/**
 * Unescapes backslash-escaped punctuation inside `[[wiki-link]]` tokens
 * produced by `@tiptap/markdown` serialization, while leaving fenced code
 * blocks and inline code spans untouched.
 */
export function unescapeWikiLinks(markdown: string): string {
  if (!markdown || !markdown.includes('[')) return markdown;

  const lines = markdown.split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of lines) {
    if (!inFence) {
      const openMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (openMatch) {
        const marker = openMatch[1];
        // A backtick fence cannot contain backticks in its info string.
        const rest = line.slice(openMatch[0].length);
        if (marker[0] !== '`' || !rest.includes('`')) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
          out.push(line);
          continue;
        }
      }
      out.push(unescapeWikiLinksInLine(line));
    } else {
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      out.push(line);
    }
  }

  return out.join('\n');
}

function unescapeWikiLinksInLine(line: string): string {
  let result = '';
  let i = 0;

  while (i < line.length) {
    // Preserve inline code spans (`...`, ``...``, etc.) verbatim.
    if (line[i] === '`') {
      let tickLen = 1;
      while (i + tickLen < line.length && line[i + tickLen] === '`') tickLen++;
      const closer = '`'.repeat(tickLen);
      const closeIdx = line.indexOf(closer, i + tickLen);
      if (closeIdx !== -1) {
        // Ensure the closer is an exact run of `tickLen` backticks.
        let end = closeIdx + tickLen;
        while (end < line.length && line[end] === '`') end++;
        if (end - closeIdx === tickLen) {
          result += line.slice(i, end);
          i = end;
          continue;
        }
      }
      result += line.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }

    // Match escaped or unescaped [[...]] wiki-link tokens.
    const remaining = line.slice(i);
    const wikiMatch = remaining.match(/^\\?\[\\?\[([^\n]+?)\\?\]\\?\]/);
    if (wikiMatch) {
      const inner = wikiMatch[1].replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/g, '$1');
      result += `[[${inner}]]`;
      i += wikiMatch[0].length;
      continue;
    }

    // Skip escaped single character so `\\[[` does not misalign.
    if (line[i] === '\\' && i + 1 < line.length) {
      result += line.slice(i, i + 2);
      i += 2;
      continue;
    }

    result += line[i];
    i++;
  }

  return result;
}

/**
 * Serializes the current Tiptap editor document to clean Markdown, preserving
 * empty documents as `''` and keeping `[[wiki-links]]` unescaped.
 */
export function serializeEditorMarkdown(editor: Editor): string {
  const { doc } = editor.state;
  if (
    doc.childCount === 1 &&
    doc.firstChild?.type.name === 'paragraph' &&
    doc.firstChild.content.size === 0
  ) {
    return '';
  }

  const raw = editor.getMarkdown().replace(/\r\n/g, '\n');
  return unescapeWikiLinks(raw);
}

const BLOCK_MD_RE =
  /^\s{0,3}(?:#{1,6}\s+|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|>\s+|\d+\.\s+|```|~~~|([-*_])(?:\s*\1){2,}\s*$|\|.+\|)/m;
const INLINE_MD_RE =
  /(\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\n]+\)|`[^`\n]+`)/;

/**
 * Returns true if plain clipboard text appears to contain Markdown syntax
 * suitable for structured paste into the live editor.
 */
export function looksLikeMarkdown(text: string): boolean {
  if (!text) return false;
  return BLOCK_MD_RE.test(text) || INLINE_MD_RE.test(text);
}
