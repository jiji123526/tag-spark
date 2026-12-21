import { createElement, Fragment, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import { cacheSnsdViewerWork, createSnsdManualChapter, deleteSnsdManualChapter, fetchSnsdManualChapters, fetchSnsdViewerContent, getCachedSnsdViewerWork, getSnsdReadProgress, getSnsdUserId, markSnsdWorkRead, readApiError, saveSnsdReadProgress, SNSD_VIEWER_WORK_CACHE_PREFIX, snsdApiUrl, SnsdManualChapter, SnsdWork, updateSnsdManualChapter } from "@/lib/snsd-api";
import { detectSnsdChapters, SnsdChapter } from "@/lib/snsd-chapters";
import { hasHangulBatchim, nameOccurrences, replaceReaderNames, splitKoreanName, type NameReplacementRule } from "@/lib/snsd-name-rewriter";
import styles from "./SnsdViewer.module.css";

const MenuIcon = () => <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 6.75A.75.75 0 0 1 4.75 6h14.5a.75.75 0 0 1 0 1.5H4.75A.75.75 0 0 1 4 6.75Zm0 5.25a.75.75 0 0 1 .75-.75h14.5a.75.75 0 0 1 0 1.5H4.75a.75.75 0 0 1-.75-.75Zm.75 4.5a.75.75 0 0 0 0 1.5h14.5a.75.75 0 0 0 0-1.5H4.75Z" fill="currentColor" /></svg>;
const SearchIcon = () => <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m20.7 19.3-4.2-4.2a7.5 7.5 0 1 0-1.4 1.4l4.2 4.2a1 1 0 0 0 1.4-1.4ZM5 10.5a5.5 5.5 0 1 1 11 0 5.5 5.5 0 0 1-11 0Z" fill="currentColor" /></svg>;
const TextSizeIcon = () => <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 5.25A1.25 1.25 0 0 1 5.25 4h7.5A1.25 1.25 0 0 1 14 5.25v1a.75.75 0 0 1-1.5 0v-.75H10.5v12h1.25a.75.75 0 0 1 0 1.5h-4.5a.75.75 0 0 1 0-1.5H8.5v-12H6.25v.75a.75.75 0 0 1-1.5 0v-1ZM15.5 11.25A1.25 1.25 0 0 1 16.75 10h3A1.25 1.25 0 0 1 21 11.25v.75a.75.75 0 0 1-1.5 0v-.5h-.5v5.25h.5a.75.75 0 0 1 0 1.5h-2a.75.75 0 0 1 0-1.5h.5V11.5h-.5v.5a.75.75 0 0 1-1.5 0v-.75Z" fill="currentColor" /></svg>;

type SearchRange = {
  start: number;
  end: number;
  globalIndex: number;
  paragraphIndex: number;
};

type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: { hName?: string; hProperties?: Record<string, unknown>; [key: string]: unknown };
};

const UNSAFE_POSTYPE_TAGS = new Set(["script", "style", "iframe", "object", "embed", "svg", "math", "template", "noscript", "form", "button"]);
const SAFE_POSTYPE_TAGS = new Set(["p", "div", "strong", "em", "u", "s", "del", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "ul", "ol", "li", "pre", "code", "sub", "sup"]);
const POSTYPE_TAG_MAP: Record<string, string> = { b: "strong", i: "em" };

function findPlainUrlMatches(value: string) {
  const matches: Array<{ start: number; end: number; url: string }> = [];
  for (const match of value.matchAll(/https?:\/\/[^\s<>"'`]+/giu)) {
    const start = match.index ?? 0;
    const rawUrl = match[0];
    const url = rawUrl.replace(/[.,!?;:)\]}，。！？、」』】》〉]+$/u, "");
    if (!url) continue;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        matches.push({ start, end: start + url.length, url: parsed.href });
      }
    } catch { /* Leave malformed URLs as text. */ }
  }
  return matches;
}

function linkifyPlainHtmlText(root: HTMLElement) {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (node.parentElement?.closest("a, code, pre, script, style")) continue;
    textNodes.push(node as Text);
  }
  textNodes.forEach(textNode => {
    const value = textNode.nodeValue ?? "";
    const matches = findPlainUrlMatches(value);
    if (!matches.length) return;
    const fragment = root.ownerDocument.createDocumentFragment();
    let cursor = 0;
    matches.forEach(match => {
      if (match.start > cursor) fragment.append(value.slice(cursor, match.start));
      const anchor = root.ownerDocument.createElement("a");
      anchor.href = match.url;
      anchor.target = "_blank";
      anchor.rel = "noreferrer noopener";
      anchor.textContent = value.slice(match.start, match.end);
      fragment.append(anchor);
      cursor = match.end;
    });
    if (cursor < value.length) fragment.append(value.slice(cursor));
    textNode.replaceWith(fragment);
  });
}

function createPlainUrlLinkPlugin() {
  return () => (tree: MarkdownNode) => {
    const visit = (parent: MarkdownNode) => {
      if (!parent.children || ["link", "linkReference", "inlineCode", "code"].includes(parent.type)) return;
      const children: MarkdownNode[] = [];
      parent.children.forEach(child => {
        if (child.type !== "text" || typeof child.value !== "string") {
          visit(child);
          children.push(child);
          return;
        }
        const matches = findPlainUrlMatches(child.value);
        const baseOffset = child.position?.start.offset;
        if (!matches.length || baseOffset === undefined) {
          children.push(child);
          return;
        }
        let cursor = 0;
        const appendText = (start: number, end: number) => {
          if (end <= start) return;
          children.push({
            ...child,
            value: child.value!.slice(start, end),
            position: { start: { offset: baseOffset + start }, end: { offset: baseOffset + end } },
          });
        };
        matches.forEach(match => {
          appendText(cursor, match.start);
          children.push({
            type: "link",
            url: match.url,
            title: null,
            position: { start: { offset: baseOffset + match.start }, end: { offset: baseOffset + match.end } },
            children: [{
              type: "text",
              value: child.value!.slice(match.start, match.end),
              position: { start: { offset: baseOffset + match.start }, end: { offset: baseOffset + match.end } },
            }],
          });
          cursor = match.end;
        });
        appendText(cursor, child.value.length);
      });
      parent.children = children;
    };
    visit(tree);
  };
}

function postypeHtmlText(html: string) {
  return new DOMParser().parseFromString(html, "text/html").body.textContent ?? "";
}

function contentLooksLikeHtml(value: string) {
  return /<(?:\/?(?:p|div|span|strong|b|em|i|u|s|del|h[1-6]|blockquote|ul|ol|li|pre|code|sub|sup)\b|br\b|hr\b)[^>]*>/i.test(value);
}

function replacePostypeHtmlText(html: string, rules: NameReplacementRule[]) {
  if (!rules.length) return html;
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const walker = parsed.createTreeWalker(parsed.body, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const parentTag = node.parentElement?.tagName.toLowerCase();
    if (parentTag === "script" || parentTag === "style") continue;
    node.nodeValue = replaceReaderNames(node.nodeValue ?? "", rules);
  }
  return parsed.body.innerHTML;
}

function renderPostypeHtml(html: string, ranges: SearchRange[], activeSearchMatch: number) {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  linkifyPlainHtmlText(parsed.body);
  let textOffset = 0;

  const renderNode = (node: Node, key: string): ReactNode => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.textContent ?? "";
      const start = textOffset;
      const end = start + value.length;
      textOffset = end;
      const matches = ranges.filter(range => range.start >= start && range.end <= end);
      if (!matches.length) return value;
      const parts: ReactNode[] = [];
      let cursor = start;
      matches.forEach((range, index) => {
        if (range.start > cursor) parts.push(value.slice(cursor - start, range.start - start));
        parts.push(createElement("mark", {
          key: `${key}-match-${index}`,
          className: range.globalIndex === activeSearchMatch ? `${styles.searchMatch} ${styles.searchMatchActive}` : styles.searchMatch,
        }, value.slice(range.start - start, range.end - start)));
        cursor = range.end;
      });
      if (cursor < end) parts.push(value.slice(cursor - start));
      return createElement(Fragment, { key }, ...parts);
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;

    const element = node as HTMLElement;
    const tag = element.tagName.toLowerCase();
    if (UNSAFE_POSTYPE_TAGS.has(tag)) return null;
    const children = Array.from(element.childNodes).map((child, index) => renderNode(child, `${key}-${index}`));
    if (tag === "img") return createElement("span", { key, className: styles.markdownImagePlaceholder }, `[이미지: ${element.getAttribute("alt") || "포함된 이미지"}]`);
    if (tag === "br" || tag === "hr") return createElement(tag, { key });
    if (tag === "a") {
      const rawHref = element.getAttribute("href") ?? "";
      try {
        const href = new URL(rawHref, "https://www.postype.com");
        if (href.protocol === "https:" || href.protocol === "http:") {
          return createElement("a", { key, href: href.href, rel: "noreferrer", target: "_blank" }, ...children);
        }
      } catch { /* Render unsafe or invalid links as plain text. */ }
      return createElement(Fragment, { key }, ...children);
    }

    const mappedTag = POSTYPE_TAG_MAP[tag] ?? tag;
    let rendered: ReactNode = SAFE_POSTYPE_TAGS.has(mappedTag)
      ? createElement(mappedTag, { key }, ...children)
      : createElement(Fragment, { key }, ...children);

    if (tag === "span") {
      const style = element.getAttribute("style") ?? "";
      const bold = /font-weight\s*:\s*(?:bold|[6-9]00)\b/i.test(style);
      const italic = /font-style\s*:\s*(?:italic|oblique)\b/i.test(style);
      if (bold) rendered = createElement("strong", { key: `${key}-strong` }, rendered);
      if (italic) rendered = createElement("em", { key: `${key}-em` }, rendered);
    }
    return rendered;
  };

  return Array.from(parsed.body.childNodes).map((node, index) => renderNode(node, `root-${index}`));
}

function createSearchHighlightPlugin(source: string, ranges: SearchRange[], activeSearchMatch: number) {
  return () => (tree: MarkdownNode) => {
    const visit = (parent: MarkdownNode) => {
      if (!parent.children) return;
      const children: MarkdownNode[] = [];
      parent.children.forEach(child => {
        const start = child.position?.start.offset;
        const end = child.position?.end.offset;
        if (child.type !== "text" || typeof child.value !== "string" || start === undefined || end === undefined) {
          visit(child);
          children.push(child);
          return;
        }

        const matches = ranges.filter(range => range.start >= start && range.end <= end);
        if (!matches.length) {
          children.push(child);
          return;
        }
        let cursor = start;
        matches.forEach(range => {
          if (range.start > cursor) children.push({ ...child, value: source.slice(cursor, range.start) });
          children.push({
            ...child,
            value: source.slice(range.start, range.end),
            data: {
              ...child.data,
              hName: "mark",
              hProperties: { className: range.globalIndex === activeSearchMatch ? `${styles.searchMatch} ${styles.searchMatchActive}` : styles.searchMatch },
            },
          });
          cursor = range.end;
        });
        if (cursor < end) children.push({ ...child, value: source.slice(cursor, end) });
      });
      parent.children = children;
    };
    visit(tree);
  };
}

const NAME_REPLACEMENT_KEY_PREFIX = "snsd-name-replacements-";

function readNameReplacementRules(workId?: string) {
  if (!workId) return [] as NameReplacementRule[];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(`${NAME_REPLACEMENT_KEY_PREFIX}${workId}`) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((rule): rule is NameReplacementRule =>
      Boolean(rule && typeof rule.sourceFull === "string" && typeof rule.targetFull === "string"
        && typeof rule.sourceGiven === "string" && typeof rule.targetGiven === "string" && typeof rule.replaceGiven === "boolean"),
    ) : [];
  } catch {
    return [];
  }
}

function mergeNameReplacementRules(...ruleSets: NameReplacementRule[][]) {
  const merged = new Map<string, NameReplacementRule>();
  ruleSets.forEach(rules => rules.forEach(rule => {
    if (!merged.has(rule.sourceFull)) merged.set(rule.sourceFull, rule);
  }));
  return [...merged.values()];
}

export default function SnsdViewer() {
  const navigate = useNavigate();
  const { id } = useParams();
  const isArchiveRoute = window.location.pathname.startsWith("/archive/");
  const requestedFromArchive = new URLSearchParams(window.location.search).get("from") === "archive";
  const paragraphRefs = useRef<Array<HTMLElement | null>>([]);
  const lastScrollY = useRef(window.scrollY);
  const [work, setWork] = useState<SnsdWork | null>(() => id ? getCachedSnsdViewerWork(id) : null);
  const isArchiveRecord = work?.collection === "archive";
  const isArchiveViewer = isArchiveRoute || requestedFromArchive || isArchiveRecord;
  const usesMarkdown = isArchiveRecord;
  const [seriesWorks, setSeriesWorks] = useState<SnsdWork[]>([]);
  const [seriesWorksLoaded, setSeriesWorksLoaded] = useState(false);
  const [content, setContent] = useState("");
  const [contentFormat, setContentFormat] = useState<"markdown" | "html">("markdown");
  const [fontSize, setFontSize] = useState(() => Number(window.localStorage.getItem("snsd-reader-font-size")) || 17);
  const [error, setError] = useState("");
  const [offlineRead, setOfflineRead] = useState(() => !navigator.onLine);
  const [headerHidden, setHeaderHidden] = useState(() => window.scrollY > 40);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [submittedSearchQuery, setSubmittedSearchQuery] = useState("");
  const [activeSearchMatch, setActiveSearchMatch] = useState(0);
  const [fontSizeOpen, setFontSizeOpen] = useState(false);
  const [nameRules, setNameRules] = useState<NameReplacementRule[]>(() => readNameReplacementRules(id));
  const [nameRenameOpen, setNameRenameOpen] = useState(false);
  const [nameRenameEditing, setNameRenameEditing] = useState(false);
  const [nameRenameDraft, setNameRenameDraft] = useState<NameReplacementRule>({ sourceFull: "", targetFull: "", sourceGiven: "", targetGiven: "", replaceGiven: true });
  const [editingNameRule, setEditingNameRule] = useState("");
  const [nameRenameError, setNameRenameError] = useState("");
  const [chaptersOpen, setChaptersOpen] = useState(false);
  const [chapterSheetDragY, setChapterSheetDragY] = useState(0);
  const [chapterSheetDragging, setChapterSheetDragging] = useState(false);
  const [chapters, setChapters] = useState<SnsdChapter[] | null>(null);
  const [manualChapters, setManualChapters] = useState<SnsdManualChapter[]>([]);
  const [manualChaptersLoaded, setManualChaptersLoaded] = useState(false);
  const [chapterEditMode, setChapterEditMode] = useState(false);
  const [chapterBeingEdited, setChapterBeingEdited] = useState<SnsdChapter | null>(null);
  const [chapterManagementMode, setChapterManagementMode] = useState(false);
  const [chapterSelection, setChapterSelection] = useState<{ paragraph: number; charOffset: number; anchorText: string; title: string } | null>(null);
  const [chapterSaving, setChapterSaving] = useState(false);
  const [chaptersAddedInSession, setChaptersAddedInSession] = useState(0);
  const [chapterMessage, setChapterMessage] = useState("");
  const [currentParagraph, setCurrentParagraph] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const renamePressRef = useRef<{ timer: number; x: number; y: number; pointerId: number } | null>(null);
  const renameDidTriggerRef = useRef(false);
  const readerArticleRef = useRef<HTMLElement>(null);
  const searchMatchRefs = useRef<Array<HTMLElement | null>>([]);
  const nameRewriteWorkerRef = useRef<Worker | null>(null);
  const nameRewriteRequestRef = useRef(0);
  const chapterSheetDragRef = useRef<{ pointerId: number; startY: number } | null>(null);
  const chapterSheetRef = useRef<HTMLElement | null>(null);
  const paragraphs = useMemo(() => content ? content.split(/\r?\n\s*\r?\n/) : [], [content]);
  const fallbackDisplayParagraphs = useMemo(() => paragraphs.map(paragraph => contentFormat === "html"
    ? replacePostypeHtmlText(paragraph, nameRules)
    : replaceReaderNames(paragraph, nameRules)), [contentFormat, nameRules, paragraphs]);
  const [analyzedParagraphs, setAnalyzedParagraphs] = useState<string[] | null>(null);
  const displayParagraphs = chapterEditMode
    ? paragraphs
    : analyzedParagraphs ?? fallbackDisplayParagraphs;
  const normalizedParagraphs = useMemo(() => displayParagraphs.map(paragraph => (contentFormat === "html" ? postypeHtmlText(paragraph) : paragraph).toLocaleLowerCase("ko")), [contentFormat, displayParagraphs]);
  const searchRanges = useMemo(() => {
    const query = submittedSearchQuery.trim().toLocaleLowerCase("ko");
    let globalIndex = 0;

    return normalizedParagraphs.map((normalizedParagraph, paragraphIndex) => {
      if (!query) return [] as SearchRange[];
      const ranges: SearchRange[] = [];
      let start = normalizedParagraph.indexOf(query);
      while (start !== -1) {
        ranges.push({ start, end: start + query.length, globalIndex, paragraphIndex });
        globalIndex += 1;
        start = normalizedParagraph.indexOf(query, start + query.length);
      }
      return ranges;
    });
  }, [normalizedParagraphs, submittedSearchQuery]);

  const nameRuleStorageKey = work?.collection === "archive" && work.series_id
    ? `${NAME_REPLACEMENT_KEY_PREFIX}series-${work.series_id}`
    : `${NAME_REPLACEMENT_KEY_PREFIX}${id ?? ""}`;

  useEffect(() => {
    if (!id) return;
    const isArchiveSeries = work?.collection === "archive" && Boolean(work.series_id);
    if (!isArchiveSeries) {
      setNameRules(readNameReplacementRules(id));
      return;
    }
    if (!seriesWorksLoaded) return;

    const sharedRules = readNameReplacementRules(`series-${work.series_id}`);
    const chapterIds = [...new Set([id, ...seriesWorks.map(seriesWork => String(seriesWork.id))])];
    const chapterRules = chapterIds.map(chapterId => readNameReplacementRules(chapterId));
    const nextRules = mergeNameReplacementRules(sharedRules, ...chapterRules);
    setNameRules(nextRules);
    try {
      window.localStorage.setItem(`${NAME_REPLACEMENT_KEY_PREFIX}series-${work.series_id}`, JSON.stringify(nextRules));
      chapterIds.forEach(chapterId => window.localStorage.removeItem(`${NAME_REPLACEMENT_KEY_PREFIX}${chapterId}`));
    } catch {
      // Keep the current chapter usable if browser storage is unavailable.
    }
  }, [id, work?.collection, work?.series_id, seriesWorks, seriesWorksLoaded]);

  useEffect(() => {
    nameRewriteWorkerRef.current?.terminate();
    nameRewriteWorkerRef.current = null;
    setAnalyzedParagraphs(null);
    if (contentFormat === "html" || chapterEditMode || !paragraphs.length || !nameRules.length) return;

    const requestId = nameRewriteRequestRef.current + 1;
    nameRewriteRequestRef.current = requestId;
    const worker = new Worker(new URL("../lib/snsd-name-rewriter.worker.ts", import.meta.url), { type: "module" });
    nameRewriteWorkerRef.current = worker;
    worker.onmessage = (event: MessageEvent<{ requestId: number; paragraphs: string[] | null }>) => {
      if (event.data.requestId !== nameRewriteRequestRef.current || event.data.paragraphs === null) return;
      setAnalyzedParagraphs(event.data.paragraphs);
    };
    worker.postMessage({ requestId, paragraphs, rules: nameRules });

    return () => {
      worker.terminate();
      if (nameRewriteWorkerRef.current === worker) nameRewriteWorkerRef.current = null;
    };
  }, [chapterEditMode, contentFormat, nameRules, paragraphs]);

  useEffect(() => () => {
    nameRewriteWorkerRef.current?.terminate();
  }, []);

  useEffect(() => {
    if (!nameRenameOpen) return;
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setNameRenameOpen(false);
    };
    window.addEventListener("keydown", dismissOnEscape);
    return () => window.removeEventListener("keydown", dismissOnEscape);
  }, [nameRenameOpen]);

  useEffect(() => () => {
    if (renamePressRef.current) window.clearTimeout(renamePressRef.current.timer);
  }, []);
  const searchMatchCount = searchRanges.reduce((count, ranges) => count + ranges.length, 0);
  const searchPending = searchQuery.trim().toLocaleLowerCase("ko") !== submittedSearchQuery.trim().toLocaleLowerCase("ko");

  useEffect(() => {
    setChapters(null);
  }, [content]);

  useEffect(() => {
    if (!id) return;
    const syncUpdatedWork = (event: StorageEvent) => {
      if (event.key !== `${SNSD_VIEWER_WORK_CACHE_PREFIX}${id}`) return;
      const updatedWork = getCachedSnsdViewerWork(id);
      if (updatedWork) setWork(updatedWork);
    };
    window.addEventListener("storage", syncUpdatedWork);
    return () => window.removeEventListener("storage", syncUpdatedWork);
  }, [id]);

  useEffect(() => {
    const syncSeriesNameRules = (event: StorageEvent) => {
      if (event.key === nameRuleStorageKey) setNameRules(readNameReplacementRules(nameRuleStorageKey.slice(NAME_REPLACEMENT_KEY_PREFIX.length)));
    };
    window.addEventListener("storage", syncSeriesNameRules);
    return () => window.removeEventListener("storage", syncSeriesNameRules);
  }, [nameRuleStorageKey]);

  useEffect(() => {
    if (!id || isArchiveRecord || (isArchiveViewer && !work?.collection)) {
      setManualChapters([]);
      setManualChaptersLoaded(true);
      return;
    }
    const controller = new AbortController();
    setManualChapters([]);
    setManualChaptersLoaded(false);
    fetchSnsdManualChapters(id, controller.signal)
      .then(remoteChapters => {
        setManualChapters(current => [...remoteChapters, ...current.filter(chapter => !remoteChapters.some(remote => remote.id === chapter.id))]);
        setManualChaptersLoaded(true);
      })
      .catch(error => {
        if (error?.name !== "AbortError") {
          setManualChapters([]);
          setManualChaptersLoaded(true);
        }
      });
    return () => controller.abort();
  }, [id, isArchiveRecord, isArchiveViewer, work?.collection]);

  useEffect(() => {
    if (!chapterEditMode) return;
    const captureSelection = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !selection.rangeCount || !readerArticleRef.current) return;
      const range = selection.getRangeAt(0);
      if (!readerArticleRef.current.contains(range.commonAncestorContainer)) return;
      const getParagraph = (node: Node) => (node.nodeType === Node.ELEMENT_NODE ? node as HTMLElement : node.parentElement)?.closest("p");
      const startParagraph = getParagraph(range.startContainer);
      const endParagraph = getParagraph(range.endContainer);
      if (!startParagraph || startParagraph !== endParagraph) return;
      const paragraphIndex = Array.from(readerArticleRef.current.children).indexOf(startParagraph);
      if (paragraphIndex < 0) return;
      const rawText = range.toString();
      const anchorText = rawText.replace(/\s+/g, " ").trim().slice(0, 120);
      if (!anchorText) return;
      const prefixRange = document.createRange();
      prefixRange.selectNodeContents(startParagraph);
      prefixRange.setEnd(range.startContainer, range.startOffset);
      const leadingWhitespace = rawText.length - rawText.trimStart().length;
      setChapterSelection({
        paragraph: paragraphIndex,
        charOffset: prefixRange.toString().length + leadingWhitespace,
        anchorText,
        title: anchorText,
      });
      setChapterMessage("");
    };
    let timer = 0;
    const scheduleCapture = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(captureSelection, 80);
    };
    document.addEventListener("selectionchange", scheduleCapture);
    window.addEventListener("pointerup", scheduleCapture);
    window.addEventListener("touchend", scheduleCapture);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("selectionchange", scheduleCapture);
      window.removeEventListener("pointerup", scheduleCapture);
      window.removeEventListener("touchend", scheduleCapture);
    };
  }, [chapterEditMode]);

  useEffect(() => {
    if (!id || !window.location.pathname.endsWith(`/read/${id}`)) return;
    const params = new URLSearchParams(window.location.search);
    params.set("v", "2");
    if (isArchiveViewer) params.delete("from");
    const viewerPath = isArchiveViewer ? "/archive/view" : "/snsd/view";
    window.history.replaceState(window.history.state, "", `${viewerPath}/${id}?${params.toString()}`);
  }, [id, isArchiveViewer]);

  useEffect(() => {
    document.title = isArchiveViewer ? "작품 읽기 · Archive" : "작품 읽기 · SNSDFF";
  }, [isArchiveViewer]);

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    const loadViewer = async () => {
      setSeriesWorks([]);
      setSeriesWorksLoaded(false);
      const cachedWork = getCachedSnsdViewerWork(id);
      const [workResponse, contentResponse] = await Promise.all([
        cachedWork ? Promise.resolve(null) : fetch(snsdApiUrl(`/api/works/${id}`), { signal: controller.signal }),
        fetchSnsdViewerContent(id, controller.signal),
      ]);

      let loadedWork: SnsdWork | undefined = cachedWork ?? undefined;
      if (workResponse?.ok) {
        loadedWork = await workResponse.json();
      } else if (workResponse?.status === 404) {
        // Older Worker deployments may have the list/content routes without the
        // single-work metadata route. The list is a safe compatibility fallback.
        const listResponse = await fetch(snsdApiUrl("/api/works?sort=new"), { signal: controller.signal });
        if (!listResponse.ok) throw new Error(await readApiError(listResponse));
        const works = await listResponse.json() as SnsdWork[];
        loadedWork = works.find(candidate => String(candidate.id) === id);
      } else if (workResponse) {
        throw new Error(await readApiError(workResponse));
      }

      if (!loadedWork) throw new Error("작품을 찾을 수 없습니다.");
      if (!contentResponse.ok) throw new Error(await readApiError(contentResponse));
      const loadedContent = await contentResponse.text();
      setContentFormat(contentResponse.headers.get("X-Content-Format") === "html" || contentLooksLikeHtml(loadedContent) ? "html" : "markdown");
      setWork(loadedWork);
      const fromArchive = loadedWork.collection === "archive" || requestedFromArchive;
      if (fromArchive && loadedWork.series_id) {
        const seriesResponse = await fetch(snsdApiUrl(`/api/works?collection=archive&seriesId=${loadedWork.series_id}&sort=new&viewer=${encodeURIComponent(getSnsdUserId())}`), { signal: controller.signal });
        if (seriesResponse.ok) {
          const archiveWorks = await seriesResponse.json() as SnsdWork[];
          setSeriesWorks(archiveWorks
            .filter(candidate => candidate.series_id === loadedWork?.series_id)
            .sort((a, b) => (a.series_order ?? 0) - (b.series_order ?? 0)));
        }
        setSeriesWorksLoaded(true);
      } else {
        setSeriesWorks([]);
        setSeriesWorksLoaded(true);
      }
      cacheSnsdViewerWork(loadedWork);
      setContent(loadedContent);
      setOfflineRead(!navigator.onLine);
      markSnsdWorkRead(id);
    };

    loadViewer().catch(requestError => {
      if (requestError?.name !== "AbortError") setError(requestError instanceof Error ? requestError.message : "작품을 불러오지 못했습니다.");
    });
    return () => controller.abort();
  }, [id]);

  const moveSeriesEntry = (offset: number) => {
    if (!work?.series_id || seriesWorks.length < 2) return;
    const currentIndex = seriesWorks.findIndex(candidate => candidate.id === work.id);
    const nextWork = seriesWorks[currentIndex + offset];
    if (!nextWork) return;
    window.location.href = `/archive/read/${nextWork.id}?from=archive`;
  };

  useEffect(() => {
    const handleOffline = () => setOfflineRead(true);
    const handleOnline = () => setOfflineRead(false);
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, []);

  useEffect(() => {
    if (!content || !id) return;
    const key = `snsd-reader-position-${id}`;
    const params = new URLSearchParams(window.location.search);
    const restart = params.get("restart") === "1";
    const savedProgress = restart ? null : getSnsdReadProgress(id);
    const saved = restart ? 0 : savedProgress?.scrollY ?? Number(window.localStorage.getItem(key));
    if (restart) {
      window.localStorage.setItem(key, "0");
      saveSnsdReadProgress(id, { scrollY: 0, progress: 0 });
      params.delete("restart");
      const query = params.toString();
      window.history.replaceState(window.history.state, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
      requestAnimationFrame(() => requestAnimationFrame(() => window.scrollTo(0, 0)));
    } else if (saved > 0) {
      requestAnimationFrame(() => requestAnimationFrame(() => window.scrollTo(0, saved)));
    }
    let saveTimer = 0;
    let idleSaveId: number | null = null;
    const idleWindow = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    const save = () => {
      const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      window.localStorage.setItem(key, String(window.scrollY));
      saveSnsdReadProgress(id, {
        scrollY: window.scrollY,
        progress: window.scrollY / maxScroll,
      });
    };
    const scheduleSave = () => {
      window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => {
        if (idleWindow.requestIdleCallback) {
          idleSaveId = idleWindow.requestIdleCallback(save, { timeout: 1000 });
        } else {
          save();
        }
      }, 500);
    };
    window.addEventListener("scroll", scheduleSave, { passive: true });
    window.addEventListener("pagehide", save);
    return () => {
      window.clearTimeout(saveTimer);
      if (idleSaveId !== null) idleWindow.cancelIdleCallback?.(idleSaveId);
      save();
      window.removeEventListener("scroll", scheduleSave);
      window.removeEventListener("pagehide", save);
    };
  }, [content, id]);

  useEffect(() => {
    if (!chaptersOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setChaptersOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [chaptersOpen]);

  useEffect(() => {
    if (!searchOpen) return;
    requestAnimationFrame(() => searchInputRef.current?.focus());
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSearchOpen(false);
        setSearchQuery("");
        setSubmittedSearchQuery("");
      }
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [searchOpen]);

  useEffect(() => {
    if (!searchOpen && !fontSizeOpen) return;
    const dismissPopovers = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-viewer-popover]")) return;
      if (!(searchOpen && submittedSearchQuery.trim())) setSearchOpen(false);
      setFontSizeOpen(false);
    };
    document.addEventListener("pointerdown", dismissPopovers);
    return () => document.removeEventListener("pointerdown", dismissPopovers);
  }, [fontSizeOpen, searchOpen, submittedSearchQuery]);

  useEffect(() => {
    setActiveSearchMatch(current => Math.min(current, Math.max(0, searchMatchCount - 1)));
  }, [searchMatchCount]);

  useEffect(() => {
    if (!searchOpen || !searchMatchCount) return;
    const activeRange = searchRanges.flat().find(range => range.globalIndex === activeSearchMatch);
    requestAnimationFrame(() => {
      const match = searchMatchRefs.current[activeSearchMatch]
        ?? (usesMarkdown && activeRange ? paragraphRefs.current[activeRange.paragraphIndex] : null);
      match?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  }, [activeSearchMatch, searchMatchCount, searchOpen, searchRanges, usesMarkdown]);

  useEffect(() => {
    let frame = 0;
    const updateHeader = () => {
      frame = 0;
      const current = window.scrollY;
      if (searchOpen) setHeaderHidden(false);
      else if (current <= 16) setHeaderHidden(false);
      else if (current > lastScrollY.current + 3) setHeaderHidden(true);
      else if (current < lastScrollY.current - 3) setHeaderHidden(false);
      lastScrollY.current = current;
    };
    const handleScroll = () => {
      if (!frame) frame = window.requestAnimationFrame(updateHeader);
    };
    updateHeader();
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", handleScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [searchOpen]);

  const changeFontSize = (next: number) => {
    const clamped = Math.min(24, Math.max(14, next));
    setFontSize(clamped);
    window.localStorage.setItem("snsd-reader-font-size", String(clamped));
  };

  const openNameRename = () => {
    if (chapterEditMode) return;
    setNameRenameEditing(false);
    setEditingNameRule("");
    setNameRenameDraft({ sourceFull: "", targetFull: "", sourceGiven: "", targetGiven: "", replaceGiven: true });
    setNameRenameError("");
    setSearchOpen(false);
    setFontSizeOpen(false);
    setNameRenameOpen(true);
  };

  const startNewNameRename = () => {
    setEditingNameRule("");
    setNameRenameDraft({ sourceFull: "", targetFull: "", sourceGiven: "", targetGiven: "", replaceGiven: true });
    setNameRenameError("");
    setNameRenameEditing(true);
  };

  const cancelNameRenamePress = (event?: ReactPointerEvent<HTMLElement>) => {
    event?.stopPropagation();
    if (renamePressRef.current) window.clearTimeout(renamePressRef.current.timer);
    renamePressRef.current = null;
  };

  const handleNameRenamePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    event.stopPropagation();
    if (chapterEditMode || chaptersOpen || nameRenameOpen || (event.pointerType === "mouse" && event.button !== 0)) return;
    cancelNameRenamePress();
    renameDidTriggerRef.current = false;
    const { clientX: x, clientY: y, pointerId } = event;
    const timer = window.setTimeout(() => {
      renameDidTriggerRef.current = true;
      openNameRename();
    }, 520);
    renamePressRef.current = { timer, x, y, pointerId };
  };

  const handleNameRenamePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    event.stopPropagation();
    const press = renamePressRef.current;
    if (press && press.pointerId === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 12) cancelNameRenamePress();
  };

  const handleNameRenameContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    event.stopPropagation();
    if (chapterEditMode || chaptersOpen || nameRenameOpen) return;
    event.preventDefault();
    if (!renameDidTriggerRef.current) openNameRename();
    renameDidTriggerRef.current = false;
  };

  const saveNameRename = () => {
    if (!id) return;
    const rule: NameReplacementRule = {
      sourceFull: nameRenameDraft.sourceFull.trim(),
      targetFull: nameRenameDraft.targetFull.trim(),
      sourceGiven: nameRenameDraft.sourceGiven.trim(),
      targetGiven: nameRenameDraft.targetGiven.trim(),
      replaceGiven: nameRenameDraft.replaceGiven && Boolean(nameRenameDraft.sourceGiven.trim() && nameRenameDraft.targetGiven.trim()),
    };
    if (!rule.sourceFull || !rule.targetFull) {
      setNameRenameError("바꿀 이름을 모두 입력해주세요.");
      return;
    }
    const hasGivenNameConflict = rule.replaceGiven && nameRules.some(existing => existing.sourceGiven === rule.sourceGiven
      && existing.sourceFull !== editingNameRule && existing.sourceFull !== rule.sourceFull && existing.targetGiven !== rule.targetGiven && existing.replaceGiven);
    if (hasGivenNameConflict) {
      setNameRenameError("이 이름만 표기는 다른 인물의 치환과 겹쳐요. 이름만 치환을 끄거나 기존 규칙을 먼저 수정해주세요.");
      return;
    }
    const next = [...nameRules.filter(existing => existing.sourceFull !== editingNameRule && existing.sourceFull !== rule.sourceFull), rule];
    try {
      window.localStorage.setItem(nameRuleStorageKey, JSON.stringify(next));
      setNameRules(next);
      setNameRenameOpen(false);
      setNameRenameEditing(false);
      setEditingNameRule("");
      setNameRenameError("");
    } catch {
      setNameRenameError("이 기기에 설정을 저장하지 못했어요.");
    }
  };

  const editNameRule = (rule: NameReplacementRule) => {
    setEditingNameRule(rule.sourceFull);
    setNameRenameDraft(rule);
    setNameRenameError("");
    setNameRenameEditing(true);
  };

  const removeNameRule = (sourceFull: string) => {
    if (!id) return;
    const next = nameRules.filter(rule => rule.sourceFull !== sourceFull);
    try {
      window.localStorage.setItem(nameRuleStorageKey, JSON.stringify(next));
      setNameRules(next);
      if (editingNameRule === sourceFull) {
        setNameRenameEditing(false);
        setEditingNameRule("");
      }
      setNameRenameError("");
    } catch {
      setNameRenameError("되돌리지 못했어요. 잠시 후 다시 시도해주세요.");
    }
  };

  const deleteNameRename = () => {
    if (!id || !editingNameRule) return;
    const next = nameRules.filter(rule => rule.sourceFull !== editingNameRule);
    try {
      window.localStorage.setItem(nameRuleStorageKey, JSON.stringify(next));
      setNameRules(next);
      setNameRenameEditing(false);
      setEditingNameRule("");
      setNameRenameError("");
    } catch {
      setNameRenameError("이 기기에서 치환을 해제하지 못했어요.");
    }
  };

  const closeNameRename = () => {
    setNameRenameOpen(false);
    setNameRenameEditing(false);
    setEditingNameRule("");
    setNameRenameError("");
  };

  const sourceFullExamples = nameRenameEditing ? nameOccurrences(content, nameRenameDraft.sourceFull) : [];
  const sourceGivenExamples = nameRenameEditing && nameRenameDraft.replaceGiven && nameRenameDraft.sourceGiven !== nameRenameDraft.sourceFull
    ? nameOccurrences(content, nameRenameDraft.sourceGiven)
    : [];
  const hasGivenNameConflict = nameRenameDraft.replaceGiven && nameRules.some(rule => rule.sourceGiven === nameRenameDraft.sourceGiven
    && rule.sourceFull !== editingNameRule && rule.sourceFull !== nameRenameDraft.sourceFull && rule.targetGiven !== nameRenameDraft.targetGiven && rule.replaceGiven);

  const moveSearchMatch = (direction: 1 | -1) => {
    if (!searchMatchCount) return;
    setActiveSearchMatch(current => (current + direction + searchMatchCount) % searchMatchCount);
  };

  const submitSearch = (direction: 1 | -1 = 1) => {
    const nextQuery = searchQuery.trim();
    if (nextQuery.toLocaleLowerCase("ko") !== submittedSearchQuery.trim().toLocaleLowerCase("ko")) {
      setActiveSearchMatch(0);
      setSubmittedSearchQuery(nextQuery);
      return;
    }
    moveSearchMatch(direction);
  };

  const scrollToTop = () => {
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const renderParagraph = (paragraph: string, paragraphIndex: number): ReactNode => {
    const ranges = searchRanges[paragraphIndex];
    if (!ranges?.length) return paragraph;

    const nodes: ReactNode[] = [];
    let cursor = 0;
    ranges.forEach(range => {
      if (range.start > cursor) nodes.push(paragraph.slice(cursor, range.start));
      nodes.push(
        <mark
          className={`${styles.searchMatch} ${range.globalIndex === activeSearchMatch ? styles.searchMatchActive : ""}`}
          key={`${paragraphIndex}-${range.start}`}
          ref={element => { searchMatchRefs.current[range.globalIndex] = element; }}
        >
          {paragraph.slice(range.start, range.end)}
        </mark>,
      );
      cursor = range.end;
    });
    if (cursor < paragraph.length) nodes.push(paragraph.slice(cursor));
    return nodes;
  };

  const goToChapter = (chapter: SnsdChapter) => {
    setCurrentParagraph(chapter.paragraph);
    setChaptersOpen(false);
    requestAnimationFrame(() => {
      const paragraph = paragraphRefs.current[chapter.paragraph];
      if (!paragraph || chapter.charOffset === undefined) {
        paragraph?.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
      const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
      let remaining = chapter.charOffset;
      let textNode = walker.nextNode();
      while (textNode && remaining > (textNode.textContent?.length ?? 0)) {
        remaining -= textNode.textContent?.length ?? 0;
        textNode = walker.nextNode();
      }
      if (!textNode) {
        paragraph.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
      const range = document.createRange();
      range.setStart(textNode, Math.min(remaining, textNode.textContent?.length ?? 0));
      range.collapse(true);
      window.scrollTo({ top: window.scrollY + range.getBoundingClientRect().top - 12, behavior: "smooth" });
    });
  };

  const openChapterList = () => {
    if (isArchiveRecord) {
      chapterSheetDragRef.current = null;
      setChapterSheetDragY(0);
      setChapterSheetDragging(false);
      setChaptersOpen(true);
      setSearchOpen(false);
      setFontSizeOpen(false);
      return;
    }
    if (chapters === null) setChapters(detectSnsdChapters(paragraphs));
    const readingLine = window.innerHeight * 0.28;
    let visibleParagraph = 0;
    paragraphRefs.current.forEach((element, index) => {
      if (element && element.getBoundingClientRect().top <= readingLine) visibleParagraph = index;
    });
    setCurrentParagraph(visibleParagraph);
    setChaptersOpen(true);
    setSearchOpen(false);
    setFontSizeOpen(false);
  };

  const startChapterSheetDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    chapterSheetDragRef.current = { pointerId: event.pointerId, startY: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
    setChapterSheetDragY(0);
    setChapterSheetDragging(true);
  };

  const moveChapterSheetDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = chapterSheetDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setChapterSheetDragY(Math.max(0, event.clientY - drag.startY));
  };

  const finishChapterSheetDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = chapterSheetDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    chapterSheetDragRef.current = null;
    const distance = Math.max(0, event.clientY - drag.startY);
    setChapterSheetDragging(false);
    if (distance >= 100) {
      setChaptersOpen(false);
      setChapterSheetDragY(0);
    } else {
      setChapterSheetDragY(0);
    }
  };

  const cancelChapterSheetDrag = () => {
    chapterSheetDragRef.current = null;
    setChapterSheetDragging(false);
    setChapterSheetDragY(0);
  };

  useEffect(() => {
    if (!isArchiveViewer || !chaptersOpen) return;
    const sheet = chapterSheetRef.current;
    if (!sheet) return;

    let startY: number | null = null;
    let canDragSheet = false;
    let dragging = false;

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        startY = null;
        return;
      }
      const target = event.target;
      const list = target instanceof Element
        ? target.closest(`.${styles.chapterList}`) as HTMLElement | null
        : null;
      canDragSheet = !list || list.scrollTop <= 0;
      startY = event.touches[0].clientY;
      dragging = false;
    };

    const onTouchMove = (event: TouchEvent) => {
      if (startY === null || !canDragSheet || event.touches.length !== 1) return;
      const distance = event.touches[0].clientY - startY;
      if (distance < 0) return;
      if (!dragging && distance < 8) return;
      dragging = true;
      event.preventDefault();
      setChapterSheetDragging(true);
      setChapterSheetDragY(distance);
    };

    const finishTouchDrag = (event: TouchEvent) => {
      if (startY === null) return;
      const endY = event.changedTouches[0]?.clientY ?? startY;
      const distance = Math.max(0, endY - startY);
      startY = null;
      if (!dragging) return;
      dragging = false;
      setChapterSheetDragging(false);
      setChapterSheetDragY(0);
      if (distance >= 100) setChaptersOpen(false);
    };

    const cancelTouchDrag = () => {
      startY = null;
      dragging = false;
      setChapterSheetDragging(false);
      setChapterSheetDragY(0);
    };

    sheet.addEventListener("touchstart", onTouchStart, { passive: true });
    sheet.addEventListener("touchmove", onTouchMove, { passive: false });
    sheet.addEventListener("touchend", finishTouchDrag, { passive: true });
    sheet.addEventListener("touchcancel", cancelTouchDrag, { passive: true });
    return () => {
      sheet.removeEventListener("touchstart", onTouchStart);
      sheet.removeEventListener("touchmove", onTouchMove);
      sheet.removeEventListener("touchend", finishTouchDrag);
      sheet.removeEventListener("touchcancel", cancelTouchDrag);
    };
  }, [chaptersOpen, isArchiveViewer]);

  const archiveSeriesEntries = isArchiveRecord && work
    ? (seriesWorks.length ? seriesWorks : [work])
    : [];
  const currentArchiveEpisode = work?.series_order
    ?? Math.max(1, archiveSeriesEntries.findIndex(entry => entry.id === work?.id) + 1);

  const openArchiveSeriesEntry = (entry: SnsdWork) => {
    setChaptersOpen(false);
    if (entry.id === work?.id) return;
    window.location.href = `/archive/read/${entry.id}?from=archive`;
  };

  const displayedChapters = useMemo(() => {
    const automatic = chapters ?? [];
    const manualParagraphIndexes = new Set(manualChapters.map(chapter => chapter.paragraph_index));
    const replacedAutomaticLocations = new Set(manualChapters
      .filter(chapter => chapter.replaces_paragraph_index !== null && chapter.replaces_paragraph_index !== undefined)
      .map(chapter => `${chapter.replaces_paragraph_index}:${chapter.replaces_char_offset ?? 0}`));
    const combined = [
      ...automatic.filter(chapter => !manualParagraphIndexes.has(chapter.paragraph)
        && !replacedAutomaticLocations.has(`${chapter.paragraph}:${chapter.charOffset ?? 0}`)),
      ...manualChapters.map(chapter => ({
        id: `manual-${chapter.id}`,
        label: chapter.title,
        paragraph: chapter.paragraph_index,
        charOffset: chapter.char_offset,
        manualChapterId: chapter.id,
        canManage: Boolean(chapter.can_manage),
        replacesParagraphIndex: chapter.replaces_paragraph_index,
        replacesCharOffset: chapter.replaces_char_offset,
      })),
    ];
    return combined.sort((first, second) => first.paragraph - second.paragraph
      || (first.charOffset ?? 0) - (second.charOffset ?? 0));
  }, [chapters, manualChapters]);
  const chapterPartCount = new Set(displayedChapters.map(chapter => chapter.part).filter((part): part is number => part !== undefined)).size;

  const startChapterEditMode = () => {
    setChapterBeingEdited(null);
    setChaptersAddedInSession(0);
    setChaptersOpen(false);
    setChapterEditMode(true);
    setChapterMessage("");
  };

  const startChapterRelocation = (chapter: SnsdChapter) => {
    setChapterBeingEdited(chapter);
    setChapterSelection(null);
    setChapterMessage("");
    setChapterManagementMode(false);
    setChaptersOpen(false);
    setChapterEditMode(true);
  };

  const addSelectedChapter = async () => {
    if (!id || !chapterSelection?.title.trim() || chapterSaving) return;
    setChapterSaving(true);
    try {
      const chapter = await createSnsdManualChapter(id, {
        title: chapterSelection.title.trim(),
        paragraph_index: chapterSelection.paragraph,
        char_offset: chapterSelection.charOffset,
        anchor_text: chapterSelection.anchorText,
      });
      setManualChapters(current => [...current, chapter]);
      setChaptersAddedInSession(count => count + 1);
      setChapterSelection(null);
      window.getSelection()?.removeAllRanges();
      setChapterMessage("");
    } catch (requestError) {
      setChapterMessage(requestError instanceof Error ? requestError.message : "목차를 추가하지 못했습니다.");
    } finally {
      setChapterSaving(false);
    }
  };

  const saveChapterTitle = async (chapter: SnsdChapter) => {
    if (!id || !chapterBeingEdited || !chapterSelection || !chapterSelection.title.trim() || chapterSaving) return;
    setChapterSaving(true);
    const title = chapterSelection.title.trim();
    const location = {
      title,
      paragraph_index: chapterSelection.paragraph,
      char_offset: chapterSelection.charOffset,
      anchor_text: chapterSelection.anchorText,
    };
    try {
      if (chapter.manualChapterId) {
        const replacesParagraphIndex = chapter.replacesParagraphIndex ?? chapter.paragraph;
        const replacesCharOffset = chapter.replacesCharOffset ?? chapter.charOffset ?? 0;
        await updateSnsdManualChapter(id, chapter.manualChapterId, {
          ...location,
          replaces_paragraph_index: replacesParagraphIndex,
          replaces_char_offset: replacesCharOffset,
        });
        setManualChapters(current => current.map(item => item.id === chapter.manualChapterId ? {
          ...item,
          title,
          paragraph_index: location.paragraph_index,
          char_offset: location.char_offset,
          anchor_text: location.anchor_text,
          replaces_paragraph_index: replacesParagraphIndex,
          replaces_char_offset: replacesCharOffset,
        } : item));
      } else {
        const created = await createSnsdManualChapter(id, {
          ...location,
          replaces_paragraph_index: chapter.paragraph,
          replaces_char_offset: chapter.charOffset ?? 0,
        });
        setManualChapters(current => [...current, created]);
      }
      setChapterSelection(null);
      setChapterBeingEdited(null);
      setChapterEditMode(false);
      setChaptersOpen(true);
      setChapterMessage("목차 제목과 위치를 수정했어요.");
    } catch (requestError) {
      setChapterMessage(requestError instanceof Error ? requestError.message : "목차를 수정하지 못했습니다.");
    } finally {
      setChapterSaving(false);
    }
  };

  const removeChapter = async (chapterId: number) => {
    if (!id || !window.confirm("이 공용 목차 항목을 삭제할까요?")) return;
    try {
      await deleteSnsdManualChapter(id, chapterId);
      setManualChapters(current => current.filter(chapter => chapter.id !== chapterId));
      setChapterMessage("목차를 삭제했어요.");
    } catch (requestError) {
      setChapterMessage(requestError instanceof Error ? requestError.message : "목차를 삭제하지 못했습니다.");
    }
  };

  const returnToList = () => {
    const from = new URLSearchParams(window.location.search).get("from");
    const listPath = isArchiveViewer || from === "archive" ? "/archive" : "/snsd";
    if (isArchiveViewer || from === "archive") {
      navigate(listPath);
      return;
    }
    if (from === "list" || from === "archive" || isArchiveRoute) {
      window.close();
      window.setTimeout(() => {
        if (!window.closed) window.location.replace(listPath);
      }, 150);
      return;
    }
    window.location.assign(listPath);
  };

  return (
    <div className={styles.page} data-page="snsd-viewer">
      <header
        className={`${styles.header} ${headerHidden ? styles.headerHidden : ""}`}
        onClick={event => {
          const target = event.target as HTMLElement;
          if (!target.closest("button, a, input, textarea, [role='button']")) scrollToTop();
        }}
      >
        <button className={styles.backLink} type="button" onClick={returnToList}>← 목록</button>
        <div className={styles.workMeta}>
          <div className={styles.workTitleRow}>
            <strong>{work?.title}</strong>
          </div>
          {work && <span>{work.author} · <span
            className={styles.renameTrigger}
            onClick={event => event.stopPropagation()}
            onPointerDown={handleNameRenamePointerDown}
            onPointerMove={handleNameRenamePointerMove}
            onPointerUp={cancelNameRenamePress}
            onPointerCancel={cancelNameRenamePress}
            onContextMenu={handleNameRenameContextMenu}
          >{work.pairing}</span></span>}
        </div>
        <div className={styles.headerActions}>
          <div className={styles.controlWrapper} data-viewer-popover>
            <button className={styles.iconButton} type="button" onClick={() => { setSearchOpen(current => !current); setFontSizeOpen(false); }} aria-label="본문 검색" aria-expanded={searchOpen}><SearchIcon /></button>
            {searchOpen && (
              <div className={`${styles.popover} ${styles.searchPopover}`} role="search">
                <div className={styles.searchField}>
                  <input
                    ref={searchInputRef}
                    value={searchQuery}
                    onChange={event => setSearchQuery(event.target.value)}
                    onBlur={() => { if (searchPending) submitSearch(); }}
                    onKeyDown={event => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        submitSearch(event.shiftKey ? -1 : 1);
                      }
                    }}
                    placeholder="본문 검색"
                    aria-label="본문 검색"
                  />
                  <button type="button" onClick={() => { setSearchOpen(false); setSearchQuery(""); setSubmittedSearchQuery(""); }} aria-label="검색 닫기">×</button>
                </div>
                <div className={styles.searchFooter}>
                  <span>{searchQuery.trim() ? (searchPending ? "Enter로 검색" : searchMatchCount ? `${activeSearchMatch + 1} / ${searchMatchCount}` : "검색 결과 없음") : "검색어를 입력하세요"}</span>
                  <div className={styles.searchNavigation}>
                    <button type="button" onClick={() => moveSearchMatch(-1)} disabled={!searchMatchCount} aria-label="이전 검색 결과">↑</button>
                    <button type="button" onClick={() => moveSearchMatch(1)} disabled={!searchMatchCount} aria-label="다음 검색 결과">↓</button>
                  </div>
                </div>
              </div>
            )}
          </div>
          <div className={styles.controlWrapper} data-viewer-popover>
            <button className={styles.iconButton} type="button" onClick={() => { setFontSizeOpen(current => !current); setSearchOpen(false); }} aria-label="글자 크기 조절" aria-expanded={fontSizeOpen}><TextSizeIcon /></button>
            {fontSizeOpen && (
              <div className={`${styles.popover} ${styles.fontPopover}`} role="dialog" aria-label="글자 크기 조절">
                <span>글자 크기</span>
                <div className={styles.fontAdjuster}>
                  <button type="button" onClick={() => changeFontSize(fontSize - 1)} disabled={fontSize <= 14} aria-label="글자 작게">−</button>
                  <output>{fontSize}px</output>
                  <button type="button" onClick={() => changeFontSize(fontSize + 1)} disabled={fontSize >= 24} aria-label="글자 크게">＋</button>
                </div>
              </div>
            )}
          </div>
          {!isArchiveViewer && <div className={styles.controlWrapper}>
            <button className={styles.iconButton} type="button" onClick={openChapterList} aria-label="목차 열기" aria-expanded={chaptersOpen}><MenuIcon /></button>
          </div>}
        </div>
      </header>
      {offlineRead && <div className={styles.offlineBanner} role="status">오프라인 저장본으로 읽는 중</div>}
      <main className={styles.reader}>
        {error && <p className={styles.error} role="alert">{error}</p>}
        {!error && <article
          ref={readerArticleRef}
          style={{ fontSize }}
        >
          {isArchiveRecord && (
            <nav className={`${styles.seriesNavigation} ${headerHidden ? styles.seriesNavigationHidden : ""}`} aria-label="회차 이동" aria-hidden={headerHidden}>
              <button className={styles.seriesNavigationSide} type="button" onClick={() => moveSeriesEntry(-1)} disabled={seriesWorks.length < 2 || seriesWorks[0]?.id === work?.id}>‹ 이전</button>
              <button className={styles.seriesNavigationCenter} type="button" onClick={openChapterList} aria-label={`목차 열기, ${currentArchiveEpisode} / ${archiveSeriesEntries.length}화`} aria-expanded={chaptersOpen}>
                <MenuIcon /><span>{currentArchiveEpisode} / {archiveSeriesEntries.length}화</span>
              </button>
              <button className={styles.seriesNavigationSide} type="button" onClick={() => moveSeriesEntry(1)} disabled={seriesWorks.length < 2 || seriesWorks[seriesWorks.length - 1]?.id === work?.id}>다음 ›</button>
            </nav>
          )}
          {content && displayParagraphs.map((paragraph, index) => contentFormat === "html"
            ? (
              <div className={`${styles.markdownParagraph} ${styles.htmlParagraph}`} ref={element => { paragraphRefs.current[index] = element; }} key={index}>
                {renderPostypeHtml(paragraph, searchRanges[index] ?? [], activeSearchMatch)}
              </div>
            )
            : usesMarkdown
            ? (
              <div className={styles.markdownParagraph} ref={element => { paragraphRefs.current[index] = element; }} key={index}>
                <ReactMarkdown
                  skipHtml
                  remarkPlugins={[createPlainUrlLinkPlugin(), createSearchHighlightPlugin(paragraph, searchRanges[index] ?? [], activeSearchMatch)]}
                  components={{
                    a: ({ children, href, title }) => <a href={href} title={title} rel="noreferrer" target="_blank">{children}</a>,
                    img: ({ alt }) => <span className={styles.markdownImagePlaceholder}>[이미지: {alt || "포함된 이미지"}]</span>,
                  }}
                >
                  {paragraph}
                </ReactMarkdown>
              </div>
            )
            : <p className={styles.paragraph} ref={element => { paragraphRefs.current[index] = element; }} key={index}>{renderParagraph(paragraph, index)}</p>)}
        </article>}
      </main>
      {chaptersOpen && (
        <div className={`${styles.chapterOverlay} ${isArchiveViewer ? styles.archiveChapterOverlay : ""}`} role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setChaptersOpen(false); }}>
          <section
            ref={isArchiveViewer ? chapterSheetRef : undefined}
            className={`${styles.chapterSheet} ${isArchiveViewer ? styles.archiveChapterSheet : ""}`}
            style={isArchiveViewer ? { transform: `translateY(${chapterSheetDragY}px)`, transition: chapterSheetDragging ? "none" : "transform .18s ease-out" } : undefined}
            role="dialog"
            aria-modal="true"
            aria-labelledby="chapter-title"
          >
            {isArchiveViewer && <div className={styles.archiveSheetHandle} aria-hidden="true" onPointerDown={startChapterSheetDrag} onPointerMove={moveChapterSheetDrag} onPointerUp={finishChapterSheetDrag} onPointerCancel={cancelChapterSheetDrag} />}
            <div className={styles.chapterSheetHeader}>
              {isArchiveRecord
                ? <h2 className={styles.visuallyHidden} id="chapter-title">회차 목록</h2>
                : <h2 id="chapter-title">{work?.title || "작품"}{chapters === null ? "" : ` · ${displayedChapters.length}${chapterPartCount > 1 ? ` · ${chapterPartCount}파트` : ""}`}</h2>}
              <div className={styles.chapterHeaderActions}>
                <button type="button" onClick={() => setChaptersOpen(false)} aria-label="닫기">×</button>
              </div>
            </div>
            <div className={styles.chapterList}>
              {isArchiveRecord ? (
                archiveSeriesEntries.map((entry, index) => {
                  const isRead = (getSnsdReadProgress(entry.id)?.progress ?? 0) >= 0.98;
                  return (
                    <div className={`${styles.chapterItem} ${entry.id === work?.id ? styles.archiveChapterItemCurrent : ""}`} key={entry.id}>
                      <button
                        className={`${styles.chapterLocation} ${styles.archiveChapterLocation} ${isRead ? styles.chapterRead : ""}`}
                        type="button"
                        onClick={() => openArchiveSeriesEntry(entry)}
                        aria-current={entry.id === work?.id ? "page" : undefined}
                        aria-label={`${entry.series_order ?? index + 1}. ${entry.title}${isRead ? ", 읽음" : ""}`}
                      ><strong className={styles.archiveChapterOrder}>{entry.series_order ?? index + 1}</strong><span className={styles.archiveChapterInfo}><span className={styles.archiveChapterTitle}>{entry.title}</span><span className={styles.archiveChapterAuthor}>{entry.author}</span></span></button>
                    </div>
                  );
                })
              ) : (
                <>
                  {(chapters === null || (chapters.length === 0 && !manualChaptersLoaded)) && <p className={styles.emptyChapters}>목차를 준비 중입니다…</p>}
                  {chapters?.length === 0 && manualChaptersLoaded && manualChapters.length === 0 && (
                    <div className={styles.emptyChapters}>
                      <p>감지된 목차가 없습니다.</p>
                      <span>본문에서 제목을 선택해 공용 목차에 추가할 수 있어요.</span>
                      <button type="button" onClick={startChapterEditMode}>목차 추가하기</button>
                    </div>
                  )}
                  {displayedChapters.map((chapter, index) => (
                    <div key={chapter.id}>
                      {chapterPartCount > 1 && chapter.part && (index === 0 || chapter.part !== displayedChapters[index - 1]?.part) && (
                        <h3 className={styles.chapterPartTitle}>파트 {chapter.part}</h3>
                      )}
                      <div className={styles.chapterItem}>
                        <button
                          className={`${styles.chapterLocation} ${chapter.paragraph < currentParagraph ? styles.chapterRead : ""}`}
                          type="button"
                          onClick={() => goToChapter(chapter)}
                          aria-label={`${chapter.label}${chapter.paragraph < currentParagraph ? ", 읽음" : ""}`}
                        ><strong>{index + 1}</strong><span>{chapter.label}</span></button>
                        {chapterManagementMode && (!chapter.manualChapterId || chapter.canManage) && (
                          <div className={styles.chapterManageButtons}>
                            <button type="button" onClick={() => startChapterRelocation(chapter)}>수정</button>
                            {chapter.manualChapterId && chapter.canManage && <button type="button" onClick={() => removeChapter(chapter.manualChapterId!)}>삭제</button>}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                  {chapterManagementMode && (
                    <button className={styles.chapterAddAtEnd} type="button" onClick={startChapterEditMode}>＋ 장 추가</button>
                  )}
                </>
              )}
            </div>
            {!isArchiveRecord && <div className={styles.chapterFooter}>
              <button type="button" onClick={() => { setChapterManagementMode(mode => !mode); setChapterMessage(""); }}>{chapterManagementMode ? "수정 완료" : "목차 수정하기"}</button>
            </div>}
          </section>
        </div>
      )}
      {chapterEditMode && (
        <div className={styles.chapterEditBar}>
          {chapterSelection ? (
            <>
              <input value={chapterSelection.title} maxLength={120} onChange={event => setChapterSelection(current => current ? { ...current, title: event.target.value } : current)} aria-label={chapterBeingEdited ? "수정할 목차 제목" : "추가할 목차 제목"} />
              <button className={styles.chapterAddButton} type="button" onClick={() => chapterBeingEdited ? void saveChapterTitle(chapterBeingEdited) : void addSelectedChapter()} disabled={chapterSaving || !chapterSelection.title.trim()}>{chapterSaving ? "저장 중…" : chapterBeingEdited ? "수정 완료" : "목차에 추가"}</button>
              <button className={styles.chapterCancelButton} type="button" onClick={() => { setChapterSelection(null); setChapterMessage(""); window.getSelection()?.removeAllRanges(); }}>다시 선택</button>
            </>
          ) : <span className={styles.chapterEditHint}>{chapterBeingEdited ? "본문에서 새 위치와 제목을 드래그해 선택하세요." : chaptersAddedInSession > 0 ? `${chaptersAddedInSession}개 추가됨 · 다음 제목을 선택하거나 완료를 누르세요.` : "본문에서 목차로 만들 제목을 선택하세요. 여러 장을 차례로 추가할 수 있어요."}</span>}
          {chapterMessage && <span className={styles.chapterEditMessage} role="status">{chapterMessage}</span>}
          <button className={styles.chapterDoneButton} type="button" onClick={() => { setChapterEditMode(false); setChapterSelection(null); setChapterBeingEdited(null); setChapterMessage(""); window.getSelection()?.removeAllRanges(); setChaptersOpen(true); }}>{chapterBeingEdited ? "취소" : "완료"}</button>
        </div>
      )}
      {nameRenameOpen && (
        <div className={styles.nameRenameOverlay} role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) closeNameRename(); }}>
          <section className={styles.nameRenameDialog} role="dialog" aria-modal="true" aria-labelledby="name-rename-title">
            <header className={styles.nameRenameHeader}>
              <div>
                <h2 id="name-rename-title">이름 바꿔 읽기</h2>
                <p>{work?.collection === "archive" && work.series_id ? "이 시리즈 모든 회차에 적용돼요." : "이 작품의 본문에만 적용돼요."}</p>
              </div>
              <button type="button" onClick={closeNameRename} aria-label="닫기">×</button>
            </header>
            {!nameRenameEditing ? (
              <>
                <div className={styles.nameRenameRules}>
                  <strong>현재 리네이밍</strong>
                  {nameRules.length ? nameRules.map(rule => (
                    <div key={rule.sourceFull}>
                      <span>{rule.sourceFull} → {rule.targetFull}</span>
                      <div className={styles.nameRenameRuleActions}>
                        <button type="button" onClick={() => editNameRule(rule)}>수정</button>
                        <button className={styles.nameRenameUndo} type="button" onClick={() => removeNameRule(rule.sourceFull)}>되돌리기</button>
                      </div>
                    </div>
                  )) : <span className={styles.nameRenameEmpty}>설정된 이름 바꾸기가 없어요.</span>}
                </div>
                <button className={styles.nameRenameNew} type="button" onClick={startNewNameRename}>새 이름 리네이밍</button>
              </>
            ) : <>
            <label className={styles.nameRenameField}>
              <span>원래 이름</span>
              <input autoFocus value={nameRenameDraft.sourceFull} maxLength={40} onChange={event => {
                const sourceFull = event.target.value;
                setNameRenameDraft(current => ({ ...current, sourceFull, sourceGiven: splitKoreanName(sourceFull).given }));
              }} />
            </label>
            <label className={styles.nameRenameField}>
              <span>바꿀 이름</span>
              <input value={nameRenameDraft.targetFull} maxLength={40} onChange={event => {
                const targetFull = event.target.value;
                setNameRenameDraft(current => ({ ...current, targetFull, targetGiven: splitKoreanName(targetFull).given }));
              }} />
            </label>
            <label className={styles.nameRenameToggle}>
              <input type="checkbox" checked={nameRenameDraft.replaceGiven} disabled={!nameRenameDraft.sourceGiven || !nameRenameDraft.targetGiven} onChange={event => setNameRenameDraft(current => ({ ...current, replaceGiven: event.target.checked }))} />
              <span>성 없이 이름만 쓰인 경우도 바꾸기</span>
            </label>
            {nameRenameDraft.sourceGiven && nameRenameDraft.targetGiven && (
              <div className={styles.nameRenameAliases}>
                <label><span>이름만</span><input value={nameRenameDraft.sourceGiven} maxLength={30} onChange={event => setNameRenameDraft(current => ({ ...current, sourceGiven: event.target.value }))} /></label>
                <span aria-hidden="true">→</span>
                <label><span className={styles.visuallyHidden}>바꿀 이름만</span><input value={nameRenameDraft.targetGiven} maxLength={30} onChange={event => setNameRenameDraft(current => ({ ...current, targetGiven: event.target.value }))} /></label>
              </div>
            )}
            <div className={styles.nameRenamePreview}>
              <strong>조사 미리보기</strong>
              {nameRenameDraft.targetFull ? (
                <span>{nameRenameDraft.sourceFull}{hasHangulBatchim(nameRenameDraft.sourceFull)?.hasBatchim ? "은" : "는"} → {replaceReaderNames(`${nameRenameDraft.sourceFull}${hasHangulBatchim(nameRenameDraft.sourceFull)?.hasBatchim ? "은" : "는"}`, [nameRenameDraft])}</span>
              ) : <span>바꿀 이름을 입력하면 확인할 수 있어요.</span>}
              {nameRenameDraft.replaceGiven && nameRenameDraft.sourceGiven && nameRenameDraft.targetGiven && (
                <span>{nameRenameDraft.sourceGiven}{hasHangulBatchim(nameRenameDraft.sourceGiven)?.hasBatchim ? "은" : "는"} → {replaceReaderNames(`${nameRenameDraft.sourceGiven}${hasHangulBatchim(nameRenameDraft.sourceGiven)?.hasBatchim ? "은" : "는"}`, [nameRenameDraft])}</span>
              )}
            </div>
            {nameRenameDraft.sourceFull && (
              <div className={styles.nameRenameMatches}>
                {sourceFullExamples.length
                  ? <><strong>본문에서 찾았어요</strong><span>{sourceFullExamples.length}곳 미리보기: {sourceFullExamples.slice(0, 2).map((snippet, index) => <span key={`${snippet}-${index}`}>…{snippet}…{index < Math.min(sourceFullExamples.length, 2) - 1 ? " · " : ""}</span>)}</span></>
                  : <><strong>본문에서 아직 찾지 못했어요</strong><span>그대로 저장할 수 있어요. 본문에 나오면 자동으로 바뀝니다.</span></>}
              </div>
            )}
            {nameRenameDraft.replaceGiven && nameRenameDraft.sourceGiven && (
              <div className={styles.nameRenameMatches}>
                <strong>이름만 나오는 문맥 미리보기</strong>
                {sourceGivenExamples.length
                  ? <ul>{sourceGivenExamples.map((snippet, index) => <li key={`${snippet}-${index}`}>…{snippet}…</li>)}</ul>
                  : <span>이름만 단독으로 쓰인 부분은 찾지 못했어요.</span>}
              </div>
            )}
            {hasGivenNameConflict && <p className={styles.nameRenameError} role="alert">이 이름만 표기는 다른 인물의 치환과 겹쳐요. 이름만 치환을 끄거나 기존 규칙을 먼저 수정해주세요.</p>}
            {nameRenameError && <p className={styles.nameRenameError} role="alert">{nameRenameError}</p>}
            <footer className={styles.nameRenameFooter}>
              {editingNameRule && <button className={styles.nameRenameDelete} type="button" onClick={deleteNameRename}>치환 해제</button>}
              <button type="button" onClick={() => { setNameRenameEditing(false); setEditingNameRule(""); setNameRenameError(""); }}>취소</button>
              <button className={styles.nameRenameSave} type="button" onClick={saveNameRename} disabled={!nameRenameDraft.sourceFull.trim() || !nameRenameDraft.targetFull.trim() || hasGivenNameConflict}>적용</button>
            </footer>
            </>}
          </section>
        </div>
      )}
    </div>
  );
}
