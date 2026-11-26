import React, { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import type { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import Placeholder from '@tiptap/extension-placeholder';
import { Table, TableRow, TableHeader, TableCell } from '@tiptap/extension-table';
import { Markdown } from '@tiptap/markdown';
import { SplitSquareHorizontal, X, Bot, Code } from 'lucide-react';
import { WikiLinkExtension } from './editor/WikiLinkExtension';
import { SmartMarkdownShortcuts } from './editor/SmartMarkdownShortcuts';
import { serializeEditorMarkdown } from '../lib/markdownHelpers';

interface MarkdownEditorProps {
  noteId?: string;
  content: string;
  title: string;
  onChangeContent: (value: string, noteId?: string) => void;
  onChangeTitle: (value: string, noteId?: string) => void;
  readOnly?: boolean;
  noteTitles?: string[];
  onOpenNoteByTitle?: (title: string) => boolean | void;
  onSplit?: () => void;
  onClosePane?: () => void;
  showCloseButton?: boolean;
  isFocused?: boolean;
  aiPaneOpen?: boolean;
  onToggleAIPane?: () => void;
  disableAIToggle?: boolean;
  saveStatus?: 'saved' | 'saving' | 'offline';
}

type EditorViewMode = 'live' | 'raw';

interface SuggestionCoords {
  top: number;
  left: number;
  openUpwards: boolean;
}

function escapeRegExp(str: string) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const getTextareaCaretOffset = (
  element: HTMLTextAreaElement,
  position: number,
  container: HTMLElement | null
): SuggestionCoords => {
  const style = window.getComputedStyle(element);
  const div = document.createElement('div');

  const styleProperties = [
    'direction', 'boxSizing', 'width', 'height', 'overflowX', 'overflowY',
    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
    'borderStyle', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch', 'fontSize',
    'fontSizeAdjust', 'lineHeight', 'fontFamily', 'textAlign',
    'textTransform', 'whiteSpace', 'wordBreak', 'wordWrap', 'letterSpacing',
    'tabSize',
  ] as const;

  styleProperties.forEach((prop) => {
    // @ts-ignore
    div.style[prop] = style[prop];
  });

  div.style.position = 'absolute';
  div.style.visibility = 'hidden';
  div.style.whiteSpace = 'pre-wrap';
  div.style.wordWrap = 'break-word';
  div.textContent = element.value.substring(0, position);

  const span = document.createElement('span');
  span.textContent = element.value.substring(position) || '.';
  div.appendChild(span);

  element.parentNode?.appendChild(div);

  const lineHeight = parseFloat(style.lineHeight || '24');
  const rawTop = span.offsetTop - element.scrollTop + element.offsetTop + lineHeight;
  const rawLeft = span.offsetLeft - element.scrollLeft + element.offsetLeft;

  element.parentNode?.removeChild(div);

  const containerWidth = container?.clientWidth || 320;
  const containerHeight = container?.clientHeight || 480;
  const clampedLeft = Math.max(8, Math.min(rawLeft, Math.max(8, containerWidth - 260)));
  const openUpwards = rawTop + 210 > containerHeight + (container?.scrollTop || 0);

  return {
    top: openUpwards ? Math.max(8, rawTop - lineHeight - 6) : rawTop,
    left: clampedLeft,
    openUpwards,
  };
};

const MarkdownEditor: React.FC<MarkdownEditorProps> = ({
  noteId,
  content,
  title,
  onChangeContent,
  onChangeTitle,
  readOnly = false,
  noteTitles = [],
  onOpenNoteByTitle,
  onSplit,
  onClosePane,
  showCloseButton = false,
  isFocused = false,
  aiPaneOpen = false,
  onToggleAIPane,
  disableAIToggle = false,
  saveStatus = 'saved',
}) => {
  const [viewMode, setViewMode] = useState<EditorViewMode>('live');
  const [localTitle, setLocalTitle] = useState(title);
  const [localRawContent, setLocalRawContent] = useState(content);

  // Refs to avoid stale closures in Tiptap handlers without recreating the editor
  const noteIdRef = useRef(noteId);
  noteIdRef.current = noteId;

  const onChangeContentRef = useRef(onChangeContent);
  onChangeContentRef.current = onChangeContent;

  const onChangeTitleRef = useRef(onChangeTitle);
  onChangeTitleRef.current = onChangeTitle;

  const onOpenNoteByTitleRef = useRef(onOpenNoteByTitle);
  onOpenNoteByTitleRef.current = onOpenNoteByTitle;

  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  const lastEmittedTitleRef = useRef(title);
  const lastEmittedContentRef = useRef(content);
  const isDirtyRef = useRef(false);
  const serializeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushPendingMarkdownRef = useRef<() => void>(() => {});
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const rawTextareaRef = useRef<HTMLTextAreaElement>(null);

  // Wiki-link autocomplete state + refs
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [suggestionsCoords, setSuggestionsCoords] = useState<SuggestionCoords>({
    top: 0,
    left: 0,
    openUpwards: false,
  });
  const [query, setQuery] = useState('');
  const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState(0);

  const suggestionsOpenRef = useRef(suggestionsOpen);
  suggestionsOpenRef.current = suggestionsOpen;

  const selectedSuggestionIndexRef = useRef(selectedSuggestionIndex);
  selectedSuggestionIndexRef.current = selectedSuggestionIndex;

  const filteredSuggestions = useMemo(() => {
    if (!noteTitles.length) return [];
    const lowercaseQuery = query.toLowerCase();
    if (!lowercaseQuery) return noteTitles.slice(0, 10);

    const wordBoundaryRe = new RegExp(`\\b${escapeRegExp(lowercaseQuery)}`);
    return noteTitles
      .filter((t) => t && t.toLowerCase().includes(lowercaseQuery))
      .map((t) => {
        const lowerTitle = t.toLowerCase();
        let score = 40;
        if (lowerTitle === lowercaseQuery) score = 100;
        else if (lowerTitle.startsWith(lowercaseQuery)) score = 80;
        else if (wordBoundaryRe.test(lowerTitle)) score = 60;
        return { title: t, score };
      })
      .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
      .slice(0, 15)
      .map((item) => item.title);
  }, [noteTitles, query]);

  const filteredSuggestionsRef = useRef(filteredSuggestions);
  filteredSuggestionsRef.current = filteredSuggestions;

  const checkLiveWikilinkQuery = useCallback((ed: Editor) => {
    if (readOnlyRef.current || !ed.isEditable) {
      setSuggestionsOpen(false);
      return;
    }

    const { selection } = ed.state;
    if (!selection.empty) {
      setSuggestionsOpen(false);
      return;
    }

    const { $from } = selection;
    if ($from.parent.type.name === 'codeBlock') {
      setSuggestionsOpen(false);
      return;
    }

    const textBefore = $from.parent.textBetween(0, $from.parentOffset, '\n', '\ufffc');
    const lastBreak = textBefore.lastIndexOf('\n');
    const lineBeforeCursor = textBefore.slice(lastBreak + 1);

    const lastOpen = lineBeforeCursor.lastIndexOf('[[');
    const lastClose = lineBeforeCursor.lastIndexOf(']]');

    if (lastOpen !== -1 && lastOpen > lastClose) {
      const textAfter = $from.parent.textBetween(
        $from.parentOffset,
        $from.parent.content.size,
        '\n',
        '\ufffc'
      );
      const nextBreak = textAfter.indexOf('\n');
      const lineAfterCursor = nextBreak === -1 ? textAfter : textAfter.slice(0, nextBreak);
      const nextClose = lineAfterCursor.indexOf(']]');
      const nextOpen = lineAfterCursor.indexOf('[[');
      if (nextClose !== -1 && (nextOpen === -1 || nextClose < nextOpen)) {
        setSuggestionsOpen(false);
        return;
      }

      const nextQuery = lineBeforeCursor.slice(lastOpen + 2);
      setQuery((prev) => {
        if (prev !== nextQuery) setSelectedSuggestionIndex(0);
        return nextQuery;
      });

      const container = scrollContainerRef.current;
      if (container) {
        const coords = ed.view.coordsAtPos($from.pos);
        const rect = container.getBoundingClientRect();
        const relTop = coords.bottom - rect.top + container.scrollTop + 4;
        const relLeft = coords.left - rect.left + container.scrollLeft;
        const clampedLeft = Math.max(8, Math.min(relLeft, Math.max(8, container.clientWidth - 260)));
        const openUpwards = coords.bottom - rect.top + 210 > container.clientHeight;

        setSuggestionsCoords({
          top: openUpwards ? Math.max(8, coords.top - rect.top + container.scrollTop - 4) : relTop,
          left: clampedLeft,
          openUpwards,
        });
      }
      setSuggestionsOpen(true);
    } else {
      setSuggestionsOpen(false);
    }
  }, []);

  const checkRawWikilinkQuery = useCallback((textarea: HTMLTextAreaElement) => {
    if (!textarea || readOnlyRef.current) {
      setSuggestionsOpen(false);
      return;
    }

    const text = textarea.value;
    const cursorPos = textarea.selectionStart;
    const textBeforeCursor = text.slice(0, cursorPos);
    const lastLineBreak = textBeforeCursor.lastIndexOf('\n');
    const currentLineText = textBeforeCursor.slice(lastLineBreak + 1);

    const lastOpenBracket = currentLineText.lastIndexOf('[[');
    const lastCloseBracket = currentLineText.lastIndexOf(']]');

    if (lastOpenBracket !== -1 && lastOpenBracket > lastCloseBracket) {
      const textAfterCursor = text.slice(cursorPos);
      const nextLineBreak = textAfterCursor.indexOf('\n');
      const lineAfterCursor = nextLineBreak === -1 ? textAfterCursor : textAfterCursor.slice(0, nextLineBreak);
      const nextClose = lineAfterCursor.indexOf(']]');
      const nextOpen = lineAfterCursor.indexOf('[[');
      if (nextClose !== -1 && (nextOpen === -1 || nextClose < nextOpen)) {
        setSuggestionsOpen(false);
        return;
      }

      const q = currentLineText.slice(lastOpenBracket + 2);
      setQuery((prevQ) => {
        if (prevQ !== q) setSelectedSuggestionIndex(0);
        return q;
      });
      setSuggestionsCoords(getTextareaCaretOffset(textarea, cursorPos, scrollContainerRef.current));
      setSuggestionsOpen(true);
    } else {
      setSuggestionsOpen(false);
    }
  }, []);

  const handleSelectNoteRef = useRef<(noteTitle: string) => void>(() => {});

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        link: {
          openOnClick: false,
          autolink: true,
          linkOnPaste: true,
        },
        heading: {
          levels: [1, 2, 3, 4, 5, 6],
        },
      }),
      TaskList,
      TaskItem.configure({
        nested: true,
      }),
      Table.configure({
        resizable: false,
      }),
      TableRow,
      TableHeader,
      TableCell,
      Placeholder.configure({
        placeholder: 'Start writing… (# heading, - list, [ ] task, [[link]])',
      }),
      Markdown.configure({
        markedOptions: {
          gfm: true,
          breaks: true,
        },
      }),
      WikiLinkExtension.configure({
        onNavigate: (noteTitle: string) => {
          flushPendingMarkdownRef.current();
          return onOpenNoteByTitleRef.current?.(noteTitle);
        },
      }),
      SmartMarkdownShortcuts,
    ],
    content: content || '',
    contentType: 'markdown',
    editable: !readOnly,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: {
        class: 'ProseMirror-body',
      },
      handleKeyDown: (_view, event) => {
        if (!suggestionsOpenRef.current || filteredSuggestionsRef.current.length === 0) {
          return false;
        }
        const suggestions = filteredSuggestionsRef.current;
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          setSelectedSuggestionIndex((prev) => (prev + 1) % suggestions.length);
          return true;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          setSelectedSuggestionIndex((prev) => (prev - 1 + suggestions.length) % suggestions.length);
          return true;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault();
          const chosen = suggestions[selectedSuggestionIndexRef.current] ?? suggestions[0];
          if (chosen) handleSelectNoteRef.current(chosen);
          return true;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          setSuggestionsOpen(false);
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ editor: ed }) => {
      if (readOnlyRef.current) return;
      isDirtyRef.current = true;
      if (serializeTimerRef.current) clearTimeout(serializeTimerRef.current);
      serializeTimerRef.current = setTimeout(() => {
        serializeTimerRef.current = null;
        if (!isDirtyRef.current || readOnlyRef.current) return;
        isDirtyRef.current = false;
        const md = serializeEditorMarkdown(ed);
        if (md !== lastEmittedContentRef.current) {
          lastEmittedContentRef.current = md;
          onChangeContentRef.current(md, noteIdRef.current);
        }
      }, 200);
      checkLiveWikilinkQuery(ed);
    },
    onSelectionUpdate: ({ editor: ed }) => {
      checkLiveWikilinkQuery(ed);
    },
    onBlur: ({ editor: ed }) => {
      if (serializeTimerRef.current) {
        clearTimeout(serializeTimerRef.current);
        serializeTimerRef.current = null;
      }
      if (isDirtyRef.current && !readOnlyRef.current) {
        isDirtyRef.current = false;
        const md = serializeEditorMarkdown(ed);
        if (md !== lastEmittedContentRef.current) {
          lastEmittedContentRef.current = md;
          onChangeContentRef.current(md, noteIdRef.current);
        }
      }
      setSuggestionsOpen(false);
    },
  });

  const flushPendingMarkdown = useCallback(() => {
    if (serializeTimerRef.current) {
      clearTimeout(serializeTimerRef.current);
      serializeTimerRef.current = null;
    }
    if (editor && isDirtyRef.current && !readOnlyRef.current) {
      isDirtyRef.current = false;
      const md = serializeEditorMarkdown(editor);
      if (md !== lastEmittedContentRef.current) {
        lastEmittedContentRef.current = md;
        onChangeContentRef.current(md, noteIdRef.current);
      }
    }
  }, [editor]);
  flushPendingMarkdownRef.current = flushPendingMarkdown;

  // Flush pending serialized markdown on visibility change, pagehide, or unmount.
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushPendingMarkdown();
    };
    const onPageHide = () => flushPendingMarkdown();

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
      flushPendingMarkdown();
    };
  }, [flushPendingMarkdown]);

  // Keep editable flag synced when readOnly toggles (e.g., offline in shared vault).
  useEffect(() => {
    if (editor && editor.isEditable !== !readOnly) {
      editor.setEditable(!readOnly);
    }
  }, [editor, readOnly]);

  // Sync external title changes (e.g., AI update, WebSocket update, or note switch).
  useEffect(() => {
    if (title !== lastEmittedTitleRef.current) {
      lastEmittedTitleRef.current = title;
      setLocalTitle(title);
    }
  }, [title]);

  // Sync external content changes (e.g., AI update, WebSocket update, or note switch).
  useEffect(() => {
    if (content !== lastEmittedContentRef.current) {
      if (serializeTimerRef.current) {
        clearTimeout(serializeTimerRef.current);
        serializeTimerRef.current = null;
      }
      isDirtyRef.current = false;
      lastEmittedContentRef.current = content;
      setLocalRawContent(content);
      if (editor && viewMode === 'live') {
        editor.commands.setContent(content || '', {
          contentType: 'markdown',
          emitUpdate: false,
        });
      }
    }
  }, [content, editor, viewMode]);

  const handleSelectNote = useCallback(
    (noteTitle: string) => {
      if (readOnlyRef.current) return;

      if (viewMode === 'live' && editor) {
        const { selection } = editor.state;
        const { $from } = selection;
        const textBefore = $from.parent.textBetween(0, $from.parentOffset, '\n', '\ufffc');
        const lastBreak = textBefore.lastIndexOf('\n');
        const lineBeforeCursor = textBefore.slice(lastBreak + 1);
        const lastOpen = lineBeforeCursor.lastIndexOf('[[');
        if (lastOpen === -1) return;

        const replaceFrom = selection.from - (lineBeforeCursor.length - lastOpen);
        const textAfter = $from.parent.textBetween($from.parentOffset, $from.parent.content.size, '\n', '\ufffc');
        const extraClose = textAfter.startsWith(']]') ? 2 : 0;

        editor
          .chain()
          .focus()
          .insertContentAt({ from: replaceFrom, to: selection.from + extraClose }, `[[${noteTitle}]]`)
          .run();

        setSuggestionsOpen(false);
        return;
      }

      const textarea = rawTextareaRef.current;
      if (!textarea) return;

      const text = textarea.value;
      const cursorPos = textarea.selectionStart;
      const textBeforeCursor = text.slice(0, cursorPos);
      const lastIndex = textBeforeCursor.lastIndexOf('[[');
      if (lastIndex === -1) return;

      const textAfterCursor = text.slice(cursorPos);
      const newTextBefore = textBeforeCursor.slice(0, lastIndex) + `[[${noteTitle}]]`;
      const newTextAfter = textAfterCursor.startsWith(']]') ? textAfterCursor.slice(2) : textAfterCursor;

      const nextRaw = newTextBefore + newTextAfter;
      const nextCursorPos = newTextBefore.length;

      setLocalRawContent(nextRaw);
      lastEmittedContentRef.current = nextRaw;
      onChangeContentRef.current(nextRaw, noteIdRef.current);
      setSuggestionsOpen(false);

      requestAnimationFrame(() => {
        textarea.focus();
        textarea.setSelectionRange(nextCursorPos, nextCursorPos);
      });
    },
    [editor, viewMode]
  );

  handleSelectNoteRef.current = handleSelectNote;

  const handleToggleViewMode = useCallback(() => {
    setSuggestionsOpen(false);
    if (viewMode === 'live') {
      flushPendingMarkdown();
      const currentMd = editor ? serializeEditorMarkdown(editor) : lastEmittedContentRef.current;
      lastEmittedContentRef.current = currentMd;
      setLocalRawContent(currentMd);
      setViewMode('raw');
    } else {
      if (editor) {
        editor.commands.setContent(localRawContent || '', {
          contentType: 'markdown',
          emitUpdate: false,
        });
      }
      isDirtyRef.current = false;
      lastEmittedContentRef.current = localRawContent;
      setViewMode('live');
    }
  }, [editor, flushPendingMarkdown, localRawContent, viewMode]);

  const handleRawKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!suggestionsOpen || filteredSuggestions.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedSuggestionIndex((prev) => (prev + 1) % filteredSuggestions.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedSuggestionIndex((prev) => (prev - 1 + filteredSuggestions.length) % filteredSuggestions.length);
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      handleSelectNote(filteredSuggestions[selectedSuggestionIndex] ?? filteredSuggestions[0]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setSuggestionsOpen(false);
    }
  };

  const handleContainerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (readOnly || viewMode !== 'live' || !editor) return;
    if (e.target === e.currentTarget) {
      editor.commands.focus('end');
    }
  };

  return (
    <div
      className={`flex flex-col h-full w-full bg-obsidian-bg text-obsidian-text transition-colors duration-150 ${
        isFocused ? 'ring-1 ring-inset ring-obsidian-accent/50 bg-obsidian-sidebar/20' : ''
      }`}
    >
      {/* Header: Title + Subtle Save Status + View Toggles */}
      <div className="flex items-center gap-3 p-4 md:px-8 md:py-5 border-b border-obsidian-border/50 bg-black/10">
        <input
          type="text"
          value={localTitle}
          onChange={(e) => {
            const val = e.target.value;
            setLocalTitle(val);
            lastEmittedTitleRef.current = val;
            onChangeTitleRef.current(val, noteIdRef.current);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (viewMode === 'live') {
                editor?.commands.focus('start');
              } else {
                rawTextareaRef.current?.focus();
              }
            }
          }}
          placeholder="Untitled Note"
          className="flex-1 bg-transparent text-2xl md:text-4xl font-bold focus:outline-none placeholder-gray-700 min-w-0"
          readOnly={readOnly}
        />

        {saveStatus !== 'saved' && (
          <span
            className={`text-[11px] font-medium px-2 py-0.5 rounded-full whitespace-nowrap ${
              saveStatus === 'offline'
                ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                : 'text-gray-400'
            }`}
          >
            {saveStatus === 'offline' ? 'Saved offline' : 'Saving…'}
          </span>
        )}

        <div className="flex items-center gap-1 flex-shrink-0">
          {/* Raw Markdown Toggle */}
          <button
            onClick={handleToggleViewMode}
            className={`p-2 rounded transition-colors ${
              viewMode === 'raw'
                ? 'text-obsidian-accent bg-obsidian-accent/15 hover:bg-obsidian-accent/25'
                : 'text-gray-400 hover:text-white hover:bg-white/10'
            }`}
            title={viewMode === 'raw' ? 'Switch to Live Editor' : 'Switch to Raw Markdown'}
          >
            <Code className="w-5 h-5" />
          </button>

          {/* Split Pane */}
          {onSplit && (
            <button
              onClick={onSplit}
              className="p-2 ml-1 rounded transition-colors text-gray-400 hover:text-white hover:bg-white/10"
              title="Split Note View"
            >
              <SplitSquareHorizontal className="w-5 h-5" />
            </button>
          )}

          {/* Close Pane */}
          {showCloseButton && onClosePane && (
            <button
              onClick={onClosePane}
              className="p-2 ml-1 rounded transition-colors text-gray-400 hover:text-red-400 hover:bg-red-500/10"
              title="Close Pane"
            >
              <X className="w-5 h-5" />
            </button>
          )}

          {/* AI Toggle */}
          {onToggleAIPane && (
            <button
              onClick={onToggleAIPane}
              className={`p-2 ml-1 rounded transition-colors ${
                aiPaneOpen
                  ? 'text-obsidian-accent bg-obsidian-accent/15 hover:bg-obsidian-accent/25'
                  : 'text-gray-400 hover:text-white hover:bg-white/10'
              } ${disableAIToggle ? 'opacity-30 cursor-not-allowed' : ''}`}
              title={disableAIToggle ? 'AI is disabled in split view' : 'AI Assistant'}
              disabled={disableAIToggle}
            >
              <Bot className="w-5 h-5" />
            </button>
          )}
        </div>
      </div>

      {/* Content Area */}
      <div
        ref={scrollContainerRef}
        onClick={handleContainerClick}
        className="flex-1 overflow-y-auto relative editor-scroll-area"
      >
        {viewMode === 'raw' ? (
          <textarea
            ref={rawTextareaRef}
            value={localRawContent}
            onChange={(e) => {
              const val = e.target.value;
              setLocalRawContent(val);
              lastEmittedContentRef.current = val;
              onChangeContentRef.current(val, noteIdRef.current);
              checkRawWikilinkQuery(e.currentTarget);
            }}
            onClick={(e) => checkRawWikilinkQuery(e.currentTarget)}
            onKeyUp={(e) => checkRawWikilinkQuery(e.currentTarget)}
            onKeyDown={handleRawKeyDown}
            onBlur={() => setSuggestionsOpen(false)}
            placeholder="Raw markdown source..."
            className="w-full h-full p-4 md:p-8 bg-transparent resize-none focus:outline-none text-base md:text-lg leading-relaxed font-mono text-gray-300"
            spellCheck={false}
            readOnly={readOnly}
          />
        ) : (
          <div className="netherite-editor w-full min-h-full p-4 md:p-8 pb-32" onClick={handleContainerClick}>
            <EditorContent editor={editor} />
          </div>
        )}

        {/* Wiki-link Autocomplete Dropdown */}
        {suggestionsOpen && filteredSuggestions.length > 0 && (
          <div
            onMouseDown={(e) => e.preventDefault()}
            className="absolute z-50 bg-[#1e1833] border border-white/15 rounded-lg shadow-2xl flex flex-col p-1 min-w-[200px] max-w-[280px] max-h-[200px] overflow-y-auto"
            style={{
              top: suggestionsCoords.top,
              left: suggestionsCoords.left,
              transform: suggestionsCoords.openUpwards ? 'translateY(-100%)' : undefined,
            }}
          >
            {filteredSuggestions.map((suggestion, idx) => (
              <div
                key={suggestion}
                onMouseDown={(e) => {
                  e.preventDefault();
                  handleSelectNote(suggestion);
                }}
                className={`px-3 py-2 text-sm rounded cursor-pointer transition-colors break-words ${
                  idx === selectedSuggestionIndex
                    ? 'bg-obsidian-accent text-white font-medium'
                    : 'text-gray-300 hover:bg-white/10'
                }`}
              >
                {suggestion}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default React.memo(MarkdownEditor);
