import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { looksLikeMarkdown } from '../../lib/markdownHelpers';

const smartShortcutsPluginKey = new PluginKey('smartMarkdownShortcuts');

interface HardBreakContext {
  /** Offset inside the parent paragraph where the last hardBreak begins. */
  hbStartOffset: number;
  /** Document position where the parent paragraph's content starts. */
  blockStart: number;
  /** Plain text typed after the last hardBreak up to the caret. */
  textSinceBreak: string;
}

/**
 * Checks whether the caret is inside a paragraph after at least one `hardBreak`
 * node (e.g. from Shift+Enter) with only plain text since that break.
 */
function getHardBreakContext(view: EditorView, pos: number): HardBreakContext | null {
  const $pos = view.state.doc.resolve(pos);
  const parent = $pos.parent;
  if (parent.type.name !== 'paragraph') return null;

  const blockStart = $pos.start();
  const parentOffset = $pos.parentOffset;

  let offset = 0;
  let lastHbStart = -1;
  let lastHbEnd = -1;

  for (let i = 0; i < parent.childCount; i++) {
    const child = parent.child(i);
    const childStart = offset;
    const childEnd = offset + child.nodeSize;
    if (childStart >= parentOffset) break;

    if (child.type.name === 'hardBreak' && childEnd <= parentOffset) {
      lastHbStart = childStart;
      lastHbEnd = childEnd;
    }
    offset = childEnd;
  }

  if (lastHbStart === -1) return null;

  // Ensure no non-text inline nodes exist between the hardBreak and the caret.
  let validInline = true;
  parent.nodesBetween(lastHbEnd, parentOffset, (node) => {
    if (!node.isText) validInline = false;
  });
  if (!validInline) return null;

  const textSinceBreak = parent.textBetween(lastHbEnd, parentOffset, '', '');
  return { hbStartOffset: lastHbStart, blockStart, textSinceBreak };
}

/**
 * Deletes the `hardBreak` and trigger prefix, splits the paragraph at that
 * boundary, and places the caret at the start of the new second paragraph.
 */
function splitParagraphAtHardBreak(view: EditorView, ctx: HardBreakContext, to: number): boolean {
  const splitPos = ctx.blockStart + ctx.hbStartOffset;
  const tr = view.state.tr.delete(splitPos, to).split(splitPos);
  // After splitting `<p>before</p>` at `splitPos`, the new paragraph content begins at `splitPos + 2`.
  const newCaretPos = Math.min(splitPos + 2, tr.doc.content.size);
  tr.setSelection(TextSelection.create(tr.doc, newCaretPos));
  view.dispatch(tr);
  return true;
}

/**
 * Enhances live Markdown typing UX:
 * - Converts `- [ ] ` / `- [x] ` inside a bullet list item into a task list item
 * - Evaluates block Markdown triggers (`# `, `- `, `1. `, `[ ] `, `> `, `---`, ```` ``` ````)
 *   immediately after a Shift+Enter (`hardBreak`)
 * - Tab / Shift-Tab list indentation and table cell navigation
 * - Smart Markdown paste when clipboard has plain Markdown text
 */
export const SmartMarkdownShortcuts = Extension.create({
  name: 'smartMarkdownShortcuts',

  addKeyboardShortcuts() {
    return {
      Tab: () => {
        if (this.editor.isActive('table')) {
          return this.editor.commands.goToNextCell();
        }
        return (
          this.editor.commands.sinkListItem('listItem') ||
          this.editor.commands.sinkListItem('taskItem')
        );
      },
      'Shift-Tab': () => {
        if (this.editor.isActive('table')) {
          return this.editor.commands.goToPreviousCell();
        }
        return (
          this.editor.commands.liftListItem('listItem') ||
          this.editor.commands.liftListItem('taskItem')
        );
      },
    };
  },

  addProseMirrorPlugins() {
    const editor = this.editor;

    return [
      new Plugin({
        key: smartShortcutsPluginKey,
        props: {
          handleTextInput(view, from, to, text) {
            if (!view.editable || from !== to) return false;

            const $from = view.state.doc.resolve(from);
            if ($from.parent.type.name === 'codeBlock') return false;

            // 1. Convert `- [ ] ` or `- [x] ` typed inside a bullet list item into a task item.
            if (
              text === ' ' &&
              $from.parent.type.name === 'paragraph' &&
              $from.depth >= 2 &&
              $from.node($from.depth - 1).type.name === 'listItem' &&
              $from.index($from.depth - 1) === 0
            ) {
              const prefix = $from.parent.textBetween(0, $from.parentOffset, '', '\ufffc');
              const taskMatch = prefix.match(/^\[([ xX])\]$/);
              if (taskMatch) {
                const checked = taskMatch[1].toLowerCase() === 'x';
                editor
                  .chain()
                  .deleteRange({ from: from - prefix.length, to })
                  .toggleTaskList()
                  .updateAttributes('taskItem', { checked })
                  .run();
                return true;
              }
            }

            // 2. Support Markdown block triggers right after Shift+Enter (hardBreak).
            const hbCtx = getHardBreakContext(view, from);
            if (!hbCtx) return false;

            const lineWithInput = hbCtx.textSinceBreak + text;

            if (text === ' ') {
              const headingMatch = lineWithInput.match(/^(#{1,6}) $/);
              if (headingMatch) {
                splitParagraphAtHardBreak(view, hbCtx, to);
                editor.commands.setHeading({ level: headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6 });
                return true;
              }

              if (/^([-*+]) $/.test(lineWithInput)) {
                splitParagraphAtHardBreak(view, hbCtx, to);
                editor.commands.toggleBulletList();
                return true;
              }

              const orderedMatch = lineWithInput.match(/^(\d+)\. $/);
              if (orderedMatch) {
                splitParagraphAtHardBreak(view, hbCtx, to);
                editor.commands.toggleOrderedList();
                const start = parseInt(orderedMatch[1], 10);
                if (start !== 1) {
                  editor.commands.updateAttributes('orderedList', { start });
                }
                return true;
              }

              const taskMatch = lineWithInput.match(/^\[([ xX])\] $/);
              if (taskMatch) {
                const checked = taskMatch[1].toLowerCase() === 'x';
                splitParagraphAtHardBreak(view, hbCtx, to);
                editor
                  .chain()
                  .toggleTaskList()
                  .updateAttributes('taskItem', { checked })
                  .run();
                return true;
              }

              if (/^> $/.test(lineWithInput)) {
                splitParagraphAtHardBreak(view, hbCtx, to);
                editor.commands.toggleBlockquote();
                return true;
              }

              const codeMatch = lineWithInput.match(/^```([a-zA-Z0-9_-]*) $/);
              if (codeMatch) {
                splitParagraphAtHardBreak(view, hbCtx, to);
                editor.commands.setCodeBlock(codeMatch[1] ? { language: codeMatch[1] } : undefined);
                return true;
              }
            }

            if ((text === '-' || text === '*') && /^(---|\*\*\*)$/.test(lineWithInput)) {
              splitParagraphAtHardBreak(view, hbCtx, to);
              editor.commands.setHorizontalRule();
              return true;
            }

            return false;
          },

          handleKeyDown(view, event) {
            if (!view.editable || event.key !== 'Enter' || event.shiftKey) return false;
            const { from, empty } = view.state.selection;
            if (!empty) return false;

            const hbCtx = getHardBreakContext(view, from);
            if (!hbCtx) return false;

            const codeMatch = hbCtx.textSinceBreak.match(/^```([a-zA-Z0-9_-]*)$/);
            if (!codeMatch) return false;

            event.preventDefault();
            splitParagraphAtHardBreak(view, hbCtx, from);
            editor.commands.setCodeBlock(codeMatch[1] ? { language: codeMatch[1] } : undefined);
            return true;
          },

          handlePaste(view, event) {
            if (!view.editable) return false;
            const $from = view.state.doc.resolve(view.state.selection.from);
            if ($from.parent.type.name === 'codeBlock') return false;

            const clipboard = event.clipboardData;
            if (!clipboard) return false;

            const html = clipboard.getData('text/html');
            if (html && html.trim().length > 0) return false;

            const plainText = clipboard.getData('text/plain');
            if (!plainText || !looksLikeMarkdown(plainText)) return false;

            event.preventDefault();
            try {
              return editor.commands.insertContent(plainText, { contentType: 'markdown' });
            } catch {
              return false;
            }
          },
        },
      }),
    ];
  },
});
