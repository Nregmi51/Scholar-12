import React, { useEffect, useMemo, useRef, useState } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import {
  Bookmark,
  BookmarkCheck,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  List,
  Moon,
  Search,
  StickyNote,
  Sun,
  Type,
  X,
} from 'lucide-react';
import type { SyncProgressInfo } from '../services/githubSync';
import type {
  FontFamily,
  FontSize,
  ModuleProgress,
  RepoConfig,
  StudyDocument,
  ThemeMode,
} from '../types/study';

interface DocumentReaderProps {
  doc: StudyDocument | null;
  repo?: RepoConfig;
  progress?: ModuleProgress;
  prevDoc: StudyDocument | null;
  nextDoc: StudyDocument | null;
  theme: ThemeMode;
  fontFamily: FontFamily;
  fontSize: FontSize;
  isOnline: boolean;
  isSyncing: boolean;
  syncProgress: SyncProgressInfo | null;
  onToggleTheme: () => void;
  onToggleFontFamily: () => void;
  onCycleFontSize: () => void;
  onToggleComplete: (doc: StudyDocument) => void;
  onToggleBookmark: (doc: StudyDocument) => void;
  onSaveNotes: (doc: StudyDocument, notes: string) => void;
  onSelectDoc: (doc: StudyDocument) => void;
}

interface TocItem {
  id: string;
  text: string;
  level: number;
  kind: 'lesson' | 'topic' | 'question';
}

class ReaderErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: string | null }
> {
  state = { error: null as string | null };

  static getDerivedStateFromError(err: unknown) {
    return { error: err instanceof Error ? err.message : String(err) };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="p-6">
          <div className="rounded-2xl border-2 border-red-300 bg-red-50 p-4 text-red-900 text-sm">
            <p className="font-bold mb-1">Could not display this document:</p>
            <p className="font-mono text-xs break-all">{this.state.error}</p>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function safeSanitizeHtml(rawHtml: string): string {
  try {
    const candidate = DOMPurify as unknown as {
      sanitize?: (html: string, cfg?: Record<string, unknown>) => string;
      default?: {
        sanitize?: (html: string, cfg?: Record<string, unknown>) => string;
      };
    };
    const sanitizeFn =
      typeof candidate?.sanitize === 'function'
        ? candidate.sanitize.bind(candidate)
        : typeof candidate?.default?.sanitize === 'function'
        ? candidate.default.sanitize.bind(candidate.default)
        : null;

    if (sanitizeFn) {
      return sanitizeFn(rawHtml, { ADD_ATTR: ['id', 'class'] });
    }
  } catch {
    // Fallback below
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml, 'text/html');
  doc.querySelectorAll('script, style, iframe, object, embed').forEach((el) => el.remove());
  doc.querySelectorAll('*').forEach((el) => {
    Array.from(el.attributes).forEach((attr) => {
      if (attr.name.toLowerCase().startsWith('on')) {
        el.removeAttribute(attr.name);
      }
    });
  });
  return doc.body.innerHTML;
}

const QUESTION_RE =
  /^(★|◆|Q\.?\s*\d+|Question\s*\d+|प्रश्न\s*(नं\.?)?\s*[०-९\d]+|\([क-हa-z]\)\s)/i;
const NUMBERED_QUESTION_RE = /^([०-९\d]+)\.\s+.+[?।]$/;
const LESSON_BOLD_RE = /^(पाठ\s*[०-९\d]+|Unit[-\s]*\d+|एकाइ\s*[०-९\d]+|Lesson\s*\d+)/i;

function isAllBoldParagraph(el: Element): boolean {
  if (el.tagName.toLowerCase() !== 'p') return false;
  const full = (el.textContent || '').trim();
  if (!full || full.length > 140) return false;
  const strong = el.firstElementChild;
  return (
    el.children.length === 1 &&
    strong !== null &&
    strong.tagName.toLowerCase() === 'strong' &&
    (strong.textContent || '').trim() === full
  );
}

function enhanceDocumentHtml(cleanHtml: string): { html: string; toc: TocItem[] } {
  const parser = new DOMParser();
  const parsed = parser.parseFromString(`<div id="scholar-root">${cleanHtml}</div>`, 'text/html');
  const root = parsed.getElementById('scholar-root');
  if (!root) return { html: cleanHtml, toc: [] };

  const toc: TocItem[] = [];
  let counter = 0;
  const nextId = (prefix: string) => `${prefix}-${++counter}`;

  root.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((el) => {
    const text = (el.textContent || '').trim();
    if (!text) return;
    const id = el.id || nextId('sec');
    el.id = id;
    const tagNum = Number(el.tagName.charAt(1));
    const isLesson = tagNum <= 2 || LESSON_BOLD_RE.test(text);

    if (tagNum <= 2) el.classList.add('doc-h2');
    else if (tagNum === 3) el.classList.add('doc-h3');
    else el.classList.add('doc-h4');

    toc.push({ id, text, level: tagNum, kind: isLesson ? 'lesson' : 'topic' });
  });

  const children = Array.from(root.children);
  for (const el of children) {
    if (el.tagName.toLowerCase() !== 'p') continue;
    const text = (el.textContent || '').trim();
    if (!text) continue;

    if (text.startsWith('🔑')) {
      el.classList.add('doc-callout', 'key');
      continue;
    }
    if (text.startsWith('💡')) {
      el.classList.add('doc-callout', 'tip');
      continue;
    }
    if (text.startsWith('⚠')) {
      el.classList.add('doc-callout', 'warn');
      continue;
    }

    const isBold = isAllBoldParagraph(el);
    const isQuestion =
      QUESTION_RE.test(text) ||
      (isBold && text.endsWith('?')) ||
      NUMBERED_QUESTION_RE.test(text);

    if (isQuestion) {
      const qId = nextId('q');
      const card = parsed.createElement('article');
      card.className = 'doc-qcard';
      card.id = qId;

      const head = parsed.createElement('div');
      head.className = 'doc-qhead';
      head.textContent = text;

      const body = parsed.createElement('div');
      body.className = 'doc-qbody';

      let next = el.nextElementSibling;
      while (next) {
        const nextTag = next.tagName.toLowerCase();
        const nextText = (next.textContent || '').trim();
        if (
          ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'article'].includes(nextTag) ||
          QUESTION_RE.test(nextText) ||
          NUMBERED_QUESTION_RE.test(nextText) ||
          isAllBoldParagraph(next) ||
          /^[🔑💡⚠]/.test(nextText)
        ) {
          break;
        }
        const toMove = next;
        next = next.nextElementSibling;
        body.appendChild(toMove);
      }

      card.appendChild(head);
      if (body.childNodes.length > 0) card.appendChild(body);
      el.replaceWith(card);

      toc.push({
        id: qId,
        text: text.length > 80 ? `${text.slice(0, 77)}...` : text,
        level: 4,
        kind: 'question',
      });
    } else if (isBold) {
      const id = nextId('sec');
      el.id = id;
      const isLesson = LESSON_BOLD_RE.test(text);
      el.classList.add(isLesson ? 'doc-h2' : 'doc-h3');
      toc.push({
        id,
        text,
        level: isLesson ? 2 : 3,
        kind: isLesson ? 'lesson' : 'topic',
      });
    }
  }

  root.querySelectorAll('table').forEach((table) => {
    const firstRow = table.querySelector('tr');
    if (firstRow && !firstRow.querySelector('th')) {
      firstRow.querySelectorAll('td').forEach((td) => {
        const th = parsed.createElement('th');
        th.innerHTML = td.innerHTML;
        td.replaceWith(th);
      });
    }

    const headerText = (firstRow?.textContent || '').trim();
    table.classList.add('doc-tbl');
    if (/भिन्नता|तुलना|समानता|आधार/i.test(headerText)) table.classList.add('diff');
    else if (/प्रश्न|उत्तर|स्रोत|अङ्क/i.test(headerText)) table.classList.add('qtable');

    const wrap = parsed.createElement('div');
    wrap.className = 'doc-tablewrap';
    table.replaceWith(wrap);
    wrap.appendChild(table);
  });

  return { html: root.innerHTML, toc };
}

const DocumentReaderInner: React.FC<DocumentReaderProps> = ({
  doc,
  progress,
  prevDoc,
  nextDoc,
  theme,
  fontFamily,
  fontSize,
  isSyncing,
  syncProgress,
  onToggleTheme,
  onToggleFontFamily,
  onCycleFontSize,
  onToggleComplete,
  onToggleBookmark,
  onSaveNotes,
  onSelectDoc,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [showSearch, setShowSearch] = useState(false);
  const [showJumpSheet, setShowJumpSheet] = useState(false);
  const [jumpFilter, setJumpFilter] = useState<'all' | 'topic' | 'question'>('all');
  const [qCursor, setQCursor] = useState(0);
  const [showNotes, setShowNotes] = useState(false);
  const [notesDraft, setNotesDraft] = useState(progress?.notes || '');
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setNotesDraft(progress?.notes || '');
  }, [doc?.key, progress?.notes]);

  useEffect(() => {
    if (doc?.type === 'pdf' && doc.blobData) {
      const url = URL.createObjectURL(doc.blobData);
      setPdfUrl(url);
      return () => URL.revokeObjectURL(url);
    }
    setPdfUrl(null);
  }, [doc]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    setQCursor(0);
  }, [doc?.key]);

  const { html: renderedHtml, toc } = useMemo(() => {
    if (!doc) return { html: '', toc: [] };
    if (doc.type === 'pdf') return { html: '', toc: [] };

    const content = doc.contentText || '';
    if (!content.trim()) {
      return {
        html: '<p>No content found inside this note. Open the GitHub tab and tap Force Full Sync.</p>',
        toc: [],
      };
    }

    let rawHtml = '';
    if (doc.type === 'html' || doc.type === 'docx') {
      rawHtml = content;
    } else if (doc.type === 'markdown') {
      rawHtml = marked.parse(content, { async: false }) as string;
    } else {
      rawHtml = content
        .split('\n\n')
        .map((p) => `<p>${p.replace(/\n/g, '<br/>')}</p>`)
        .join('');
    }

    const sanitized = safeSanitizeHtml(rawHtml);
    try {
      return enhanceDocumentHtml(sanitized);
    } catch {
      return { html: sanitized, toc: [] };
    }
  }, [doc]);

  const questionItems = useMemo(() => toc.filter((t) => t.kind === 'question'), [toc]);

  const filteredToc = useMemo(() => {
    return toc.filter((item) => {
      if (jumpFilter === 'topic' && item.kind === 'question') return false;
      if (jumpFilter === 'question' && item.kind !== 'question') return false;
      if (searchQuery.trim() && !item.text.toLowerCase().includes(searchQuery.toLowerCase())) {
        return false;
      }
      return true;
    });
  }, [toc, jumpFilter, searchQuery]);

  const highlightedHtml = useMemo(() => {
    if (!searchQuery.trim() || showJumpSheet) return renderedHtml;
    const q = searchQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`(?![^<]*>)(${q})`, 'gi');
    return renderedHtml.replace(
      regex,
      '<mark class="bg-yellow-300 text-slate-900 rounded px-0.5">$1</mark>'
    );
  }, [renderedHtml, searchQuery, showJumpSheet]);

  const scrollToId = (id: string) => {
    setShowJumpSheet(false);
    const el = document.getElementById(id);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    const foundQ = questionItems.findIndex((q) => q.id === id);
    if (foundQ >= 0) setQCursor(foundQ);
  };

  const stepQuestion = (delta: number) => {
    if (questionItems.length === 0) return;
    const nextIdx = Math.max(0, Math.min(questionItems.length - 1, qCursor + delta));
    setQCursor(nextIdx);
    scrollToId(questionItems[nextIdx].id);
  };

  if (!doc) {
    return (
      <div className="flex-1 flex items-center justify-center p-8 text-center text-sm text-slate-500 dark:text-slate-400">
        Select a unit from the list or tap GitHub Sync to load your notes.
      </div>
    );
  }

  const sizeClasses = {
    sm: 'text-[14px] md:text-[15px]',
    base: 'text-[16px] md:text-[17px]',
    lg: 'text-[18px] md:text-[19px]',
  }[fontSize];

  const fontClass = fontFamily === 'serif' ? 'font-serif-study' : 'font-sans';

  return (
    <div className="flex flex-col flex-1 min-h-0 bg-white dark:bg-slate-950">
      {/* Reader Control Bar */}
      <div className="sticky top-0 z-10 bg-white/95 dark:bg-slate-950/95 backdrop-blur-md border-b border-slate-200 dark:border-slate-800 px-3 sm:px-6 py-2">
        <div className="max-w-5xl mx-auto flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5">
            {toc.length > 0 && (
              <button
                type="button"
                onClick={() => setShowJumpSheet(true)}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-purple-600 text-white text-xs font-bold shadow-sm hover:bg-purple-700 active:scale-95"
              >
                <List className="w-4 h-4" />
                <span>Topics ({toc.length})</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowSearch((v) => !v)}
              className={`p-2 rounded-xl transition-colors ${
                showSearch
                  ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
              title="Search"
            >
              <Search className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onCycleFontSize}
              className="px-2 py-1.5 rounded-xl text-xs font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              title="Font size"
            >
              A{fontSize === 'lg' ? '+' : fontSize === 'sm' ? '-' : ''}
            </button>
            <button
              type="button"
              onClick={onToggleFontFamily}
              className="p-2 rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              title="Toggle Serif/Sans"
            >
              <Type className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onToggleTheme}
              className="p-2 rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              title="Toggle Theme"
            >
              {theme === 'light' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setShowNotes((v) => !v)}
              className={`p-2 rounded-xl transition-colors ${
                showNotes
                  ? 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
              title="Personal Notes"
            >
              <StickyNote className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => onToggleBookmark(doc)}
              className="p-2 rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              title="Bookmark"
            >
              {progress?.bookmarked ? (
                <BookmarkCheck className="w-4 h-4 text-amber-500 fill-amber-500" />
              ) : (
                <Bookmark className="w-4 h-4" />
              )}
            </button>
            <button
              type="button"
              onClick={() => onToggleComplete(doc)}
              className={`flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-bold transition-colors ${
                progress?.completed
                  ? 'bg-emerald-600 text-white'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
              }`}
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>{progress?.completed ? 'Done' : 'Mark Done'}</span>
            </button>
          </div>
        </div>

        {isSyncing && syncProgress && (
          <div className="mt-1.5 text-[11px] font-medium text-indigo-600 dark:text-indigo-400 text-center">
            Syncing {syncProgress.currentFile || '...'} ({syncProgress.completed}/{syncProgress.total})
          </div>
        )}

        {showSearch && (
          <div className="max-w-5xl mx-auto mt-2 flex items-center gap-2">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search inside this unit..."
              autoFocus
              className="flex-1 px-3 py-1.5 text-sm rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="text-xs font-semibold text-slate-500 px-2"
              >
                Clear
              </button>
            )}
          </div>
        )}

        {showNotes && (
          <div className="max-w-5xl mx-auto mt-2 p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900">
            <textarea
              rows={3}
              value={notesDraft}
              onChange={(e) => setNotesDraft(e.target.value)}
              placeholder="Write your study notes for this unit..."
              className="w-full text-xs bg-white dark:bg-slate-900 rounded-lg p-2 border border-amber-200 dark:border-slate-700"
            />
            <div className="flex justify-end mt-1.5">
              <button
                type="button"
                onClick={() => {
                  onSaveNotes(doc, notesDraft);
                  setShowNotes(false);
                }}
                className="px-3 py-1 rounded-lg bg-amber-600 text-white text-xs font-bold"
              >
                Save Note
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Main Content + Desktop Sidebar */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 sm:px-8 py-5 pb-28">
          <article className={`max-w-3xl mx-auto ${fontClass}`}>
            <div className="mb-5 pb-3 border-b border-slate-100 dark:border-slate-800">
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 mb-1.5">
                <span className="font-semibold text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950/60 px-2.5 py-0.5 rounded-full">
                  {doc.subject}
                </span>
                <span className="inline-flex items-center gap-1">
                  <Clock className="w-3.5 h-3.5" />
                  {doc.readTimeMinutes} min read
                </span>
              </div>
              <h1 className="text-xl sm:text-2xl font-extrabold text-slate-900 dark:text-white">
                {doc.title}
              </h1>
            </div>

            {doc.type === 'pdf' && pdfUrl ? (
              <iframe src={pdfUrl} title={doc.title} className="w-full h-[75vh] rounded-xl border" />
            ) : (
              <div
                className={`prose-custom ${sizeClasses}`}
                dangerouslySetInnerHTML={{ __html: highlightedHtml }}
              />
            )}

            {/* Prev / Next Module Footer */}
            <div className="mt-10 pt-5 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              {prevDoc ? (
                <button
                  type="button"
                  onClick={() => onSelectDoc(prevDoc)}
                  className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-bold max-w-[48%] truncate"
                >
                  <ChevronLeft className="w-4 h-4 shrink-0" />
                  <span className="truncate">{prevDoc.title}</span>
                </button>
              ) : (
                <div />
              )}
              {nextDoc && (
                <button
                  type="button"
                  onClick={() => onSelectDoc(nextDoc)}
                  className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-indigo-600 text-white text-xs font-bold max-w-[48%] truncate"
                >
                  <span className="truncate">{nextDoc.title}</span>
                  <ChevronRight className="w-4 h-4 shrink-0" />
                </button>
              )}
            </div>
          </article>
        </div>

        {/* Desktop Outline Sidebar */}
        {toc.length > 0 && (
          <aside className="hidden lg:block w-72 shrink-0 border-l border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40 p-4 overflow-y-auto">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-3">
              <List className="w-3.5 h-3.5" />
              Topics & Questions ({toc.length})
            </div>
            <nav className="space-y-1">
              {toc.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => scrollToId(item.id)}
                  className={`w-full text-left text-xs py-1.5 px-2 rounded-lg transition-colors flex items-start gap-1.5 ${
                    item.kind === 'question'
                      ? 'pl-4 text-orange-700 dark:text-orange-300 hover:bg-orange-50 dark:hover:bg-orange-950/40'
                      : item.kind === 'lesson'
                      ? 'font-bold text-indigo-800 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/40'
                      : 'pl-3 text-slate-700 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-slate-800'
                  }`}
                >
                  <ChevronRight className="w-3 h-3 mt-0.5 shrink-0 opacity-60" />
                  <span className="line-clamp-2">{item.text}</span>
                </button>
              ))}
            </nav>
          </aside>
        )}
      </div>

      {/* Floating Prev/Next Question + Top Buttons */}
      {toc.length > 0 && (
        <div className="fixed bottom-20 right-3 z-30 flex items-center gap-1.5 rounded-2xl bg-slate-900/90 dark:bg-slate-800/95 p-1.5 text-white shadow-xl backdrop-blur">
          {questionItems.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => stepQuestion(-1)}
                className="flex items-center gap-0.5 rounded-xl bg-teal-600 px-2.5 py-1.5 text-xs font-bold active:scale-95"
              >
                <ChevronUp className="w-3.5 h-3.5" /> Q
              </button>
              <button
                type="button"
                onClick={() => stepQuestion(1)}
                className="flex items-center gap-0.5 rounded-xl bg-amber-600 px-2.5 py-1.5 text-xs font-bold active:scale-95"
              >
                <ChevronDown className="w-3.5 h-3.5" /> Q
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}
            className="rounded-xl bg-pink-600 px-2.5 py-1.5 text-xs font-bold active:scale-95"
          >
            Top
          </button>
        </div>
      )}

      {/* Mobile Topics & Questions Jump Drawer */}
      {showJumpSheet && (
        <div className="fixed inset-0 z-50 flex flex-col justify-end bg-black/50 backdrop-blur-sm">
          <div className="max-h-[82vh] w-full max-w-xl mx-auto rounded-t-3xl bg-white dark:bg-slate-900 p-4 shadow-2xl flex flex-col">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800">
              <h3 className="text-base font-extrabold text-purple-900 dark:text-purple-200">
                Jump to Topic or Question
              </h3>
              <button
                type="button"
                onClick={() => setShowJumpSheet(false)}
                className="p-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search topic or question (विषय / प्रश्न खोज्नुहोस्)..."
              className="mt-3 w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
            />

            <div className="mt-2.5 flex gap-2">
              {(['all', 'topic', 'question'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setJumpFilter(tab)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-bold uppercase ${
                    jumpFilter === tab
                      ? 'bg-purple-600 text-white'
                      : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                  }`}
                >
                  {tab === 'all' ? 'All' : tab === 'topic' ? 'Topics' : 'Questions'}
                </button>
              ))}
            </div>

            <div className="mt-3 flex-1 overflow-y-auto space-y-2 pb-4">
              {filteredToc.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => scrollToId(item.id)}
                  className={`w-full text-left rounded-xl px-3 py-2.5 text-sm font-semibold border-l-4 transition-colors ${
                    item.kind === 'lesson'
                      ? 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-950 dark:text-indigo-200 border-indigo-600'
                      : item.kind === 'question'
                      ? 'bg-orange-50 dark:bg-orange-950/40 text-orange-950 dark:text-orange-200 border-orange-500 ml-2'
                      : 'bg-teal-50 dark:bg-teal-950/40 text-teal-950 dark:text-teal-200 border-teal-600 ml-2'
                  }`}
                >
                  <span className="mr-2 inline-block rounded px-1.5 py-0.5 text-[10px] font-bold uppercase bg-white/80 dark:bg-slate-800 text-slate-700 dark:text-slate-200">
                    {item.kind}
                  </span>
                  {item.text}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export const DocumentReader: React.FC<DocumentReaderProps> = (props) => (
  <ReaderErrorBoundary key={props.doc?.key || 'empty'}>
    <DocumentReaderInner {...props} />
  </ReaderErrorBoundary>
);
