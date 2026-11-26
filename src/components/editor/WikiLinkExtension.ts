import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { Node as PMNode } from '@tiptap/pm/model';

export interface WikiLinkOptions {
  onNavigate?: (title: string) => boolean | void;
}

const WIKILINK_RE = /\[\[([^\]\n]+)\]\]/g;
const wikiLinkPluginKey = new PluginKey('wikiLinkHighlight');

function buildWikiLinkDecorations(doc: PMNode): DecorationSet {
  const decorations: Decoration[] = [];

  doc.descendants((node, pos) => {
    if (node.type.name === 'codeBlock') {
      return false;
    }

    if (node.isText && node.text) {
      const hasCodeOrLink = node.marks.some(
        (m) => m.type.name === 'code' || m.type.name === 'link'
      );
      if (hasCodeOrLink) return;

      WIKILINK_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = WIKILINK_RE.exec(node.text)) !== null) {
        const from = pos + match.index;
        const to = from + match[0].length;
        const title = match[1].trim();
        if (!title) continue;

        decorations.push(
          Decoration.inline(from, to, {
            class: 'wikilink-token',
            'data-wikilink': title,
          })
        );
      }
    }
  });

  return DecorationSet.create(doc, decorations);
}

/**
 * Styles `[[wiki-links]]` inline via ProseMirror decorations without altering
 * the underlying text, and handles Cmd/Ctrl+Click navigation for both
 * wiki-links and external hyperlinks.
 */
export const WikiLinkExtension = Extension.create<WikiLinkOptions>({
  name: 'wikiLink',

  addOptions() {
    return {
      onNavigate: undefined,
    };
  },

  addProseMirrorPlugins() {
    const extension = this;

    return [
      new Plugin({
        key: wikiLinkPluginKey,
        state: {
          init(_, state) {
            return buildWikiLinkDecorations(state.doc);
          },
          apply(tr, oldSet, _oldState, newState) {
            if (!tr.docChanged) return oldSet;
            return buildWikiLinkDecorations(newState.doc);
          },
        },
        props: {
          decorations(state) {
            return wikiLinkPluginKey.getState(state);
          },
          handleClick(_view, _pos, event) {
            const target = event.target as HTMLElement | null;
            if (!target) return false;

            const wikiEl = target.closest('[data-wikilink]') as HTMLElement | null;
            if (wikiEl && !event.altKey && !window.getSelection()?.toString()) {
              const title = wikiEl.getAttribute('data-wikilink');
              if (title && extension.options.onNavigate) {
                const navigated = extension.options.onNavigate(title);
                if (navigated !== false) {
                  event.preventDefault();
                  return true;
                }
              }
            }

            if (!(event.metaKey || event.ctrlKey)) return false;

            const anchorEl = target.closest('a[href]') as HTMLAnchorElement | null;
            if (anchorEl) {
              const href = anchorEl.getAttribute('href') || '';
              if (/^https?:\/\//i.test(href)) {
                event.preventDefault();
                window.open(href, '_blank', 'noopener,noreferrer');
                return true;
              }
            }

            return false;
          },
        },
      }),
    ];
  },
});
