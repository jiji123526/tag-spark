import { ChangeEvent, DragEvent, FormEvent, memo, RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getSnsdUserId,
  getSnsdReadHistory,
  getSnsdReadProgressMap,
  cacheSnsdViewerWork,
  cancelPrefetchSnsdViewer,
  fetchSnsdViewerContent,
  getCachedSnsdViewerWorkIds,
  prefetchSnsdViewer,
  readApiError,
  removeCachedSnsdViewerContent,
  SNSD_READ_HISTORY_KEY,
  SNSD_READ_PROGRESS_PREFIX,
  SNSD_VIEWER_WORK_CACHE_PREFIX,
  snsdApiUrl,
  SnsdComment,
  SnsdWork,
} from "@/lib/snsd-api";
import styles from "./Snsd.module.css";

const MAX_FILE_SIZE = 5 * 1024 * 1024;
const AVATAR_URL = "https://d33pksfia2a94m.cloudfront.net/assets/img/avatar/avatar_blank.png";
const COMPOSE_COLLAPSED_KEY = "snsd-compose-collapsed";
const ARCHIVE_COMPOSE_COLLAPSED_KEY = "archive-compose-collapsed";
const OFFLINE_GUIDE_SEEN_KEY = "snsd-offline-guide-seen";
const WORKS_CACHE_KEY_PREFIX = "snsd-works-cache-";
const TEXT_ENCODINGS = ["utf-8", "utf-16le", "utf-16be", "euc-kr"] as const;

type SelectedTextFile = { file: File; content: string; encodingIndex: number; failed: boolean };
type SnsdCardWork = SnsdWork & { display_title?: string; series_work_count?: number };
type ArchiveSeries = { id: number; title: string; author: string; group_name: string; pairing: string; work_count: number };

function decodeText(bytes: Uint8Array, encodingIndex: number) {
  return new TextDecoder(TEXT_ENCODINGS[encodingIndex], { fatal: true }).decode(bytes).replace(/^\uFEFF/, "").trim();
}

function detectTextEncoding(bytes: Uint8Array) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 1;
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 2;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return 0;
  } catch {
    let evenNuls = 0;
    let oddNuls = 0;
    for (let i = 0; i < bytes.length; i += 1) {
      if (bytes[i] === 0) {
        if (i % 2 === 0) evenNuls += 1;
        else oddNuls += 1;
      }
    }
    if (oddNuls > bytes.length * 0.08 && oddNuls > evenNuls * 3) return 1;
    if (evenNuls > bytes.length * 0.08 && evenNuls > oddNuls * 3) return 2;
    return 3;
  }
}

function getWorksCacheKey(collection: SnsdCollection = "snsd") {
  return collection === "snsd"
    ? `${WORKS_CACHE_KEY_PREFIX}${getSnsdUserId()}`
    : `${WORKS_CACHE_KEY_PREFIX}${collection}-${getSnsdUserId()}`;
}

function readCachedWorks(collection: SnsdCollection = "snsd") {
  try {
    const stored = window.localStorage.getItem(getWorksCacheKey(collection));
    if (!stored) return [];
    const parsed = JSON.parse(stored) as { works?: SnsdWork[] };
    return Array.isArray(parsed.works) ? parsed.works : [];
  } catch {
    return [];
  }
}

function writeCachedWorks(works: SnsdWork[], collection: SnsdCollection = "snsd") {
  try {
    window.localStorage.setItem(getWorksCacheKey(collection), JSON.stringify({
      works,
      cachedAt: Date.now(),
    }));
  } catch {
    // The dashboard still works when local storage is unavailable or full.
  }
}

const HeartIcon = ({ filled = false }: { filled?: boolean }) => <svg aria-hidden="true" viewBox="0 0 24 24"><path d={filled ? "m10.82 20.116-.097-.09-6.844-6.355A5.882 5.882 0 0 1 2 9.359v-.13C2 6.48 3.953 4.12 6.656 3.606A5.71 5.71 0 0 1 12 5.417a5.562 5.562 0 0 1 .977-.871 5.73 5.73 0 0 1 4.367-.945A5.73 5.73 0 0 1 22 9.23v.129c0 1.636-.68 3.199-1.879 4.312l-6.844 6.355-.097.09c-.32.297-.742.465-1.18.465a1.72 1.72 0 0 1-1.18-.465Z" : "m10.82 20.116-.097-.09-6.844-6.355A5.882 5.882 0 0 1 2 9.359v-.13C2 6.48 3.953 4.12 6.656 3.606A5.71 5.71 0 0 1 12 5.417a5.562 5.562 0 0 1 .977-.871 5.73 5.73 0 0 1 4.367-.945A5.73 5.73 0 0 1 22 9.23v.129c0 1.636-.68 3.199-1.879 4.312l-6.844 6.355-.097.09c-.32.297-.742.465-1.18.465a1.72 1.72 0 0 1-1.18-.465Zm.52-12.625a.205.205 0 0 1-.04-.043l-.695-.78-.003-.005A3.85 3.85 0 0 0 3.875 9.23v.13c0 1.113.465 2.18 1.281 2.937L12 18.651l6.844-6.355a4.012 4.012 0 0 0 1.281-2.937v-.13a3.851 3.851 0 0 0-6.723-2.566l-.004.004-.003.004-.696.781c-.011.016-.027.028-.039.043a.935.935 0 0 1-1.32 0v-.004Z"} fill="currentColor" /></svg>;
const CommentIcon = () => <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M6.832 17.535a1.877 1.877 0 0 1 1.742-.25c1.035.375 2.194.59 3.428.59 4.87 0 8.123-3.145 8.123-6.25s-3.253-6.25-8.123-6.25c-4.87 0-8.122 3.145-8.122 6.25 0 1.25.484 2.453 1.394 3.484.336.38.5.88.46 1.387a6.92 6.92 0 0 1-.44 1.93 9.811 9.811 0 0 0 1.538-.887v-.004Zm-3.999 1.586c.07-.105.137-.21.2-.316.39-.649.76-1.5.835-2.457-1.172-1.332-1.863-2.961-1.863-4.723 0-4.488 4.475-8.125 9.997-8.125C17.526 3.5 22 7.137 22 11.625c0 4.488-4.475 8.125-9.998 8.125-1.448 0-2.823-.25-4.065-.7-.465.34-1.222.805-2.12 1.196a9.564 9.564 0 0 1-1.957.629c-.031.008-.062.012-.094.02-.171.03-.34.058-.515.074-.008 0-.02.004-.027.004-.2.02-.399.03-.598.03a.625.625 0 0 1-.445-1.066 5.606 5.606 0 0 0 .629-.797l.011-.019h.012Z" fill="currentColor" /></svg>;
const BookmarkIcon = ({ filled = false }: { filled?: boolean }) => <svg aria-hidden="true" viewBox="0 0 24 24"><path d={filled ? "M4.5 4.875C4.5 3.84 5.34 3 6.375 3h11.25c1.035 0 1.875.84 1.875 1.875v16.188a.938.938 0 0 1-1.48.762L12 17.526l-6.02 4.297a.938.938 0 0 1-1.48-.762V4.875Z" : "M4.5 4.875C4.5 3.84 5.34 3 6.375 3v16.242l5.082-3.629a.93.93 0 0 1 1.09 0l5.078 3.63V4.874H6.375V3h11.25c1.035 0 1.875.84 1.875 1.875v16.188a.938.938 0 0 1-1.48.762L12 17.526l-6.02 4.297a.938.938 0 0 1-1.48-.762z"} fill="currentColor" /></svg>;
const ShareIcon = () => <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12.664 2.275a.934.934 0 0 0-1.324 0l-5.004 5A.937.937 0 0 0 7.66 8.6l3.399-3.398v9.614c0 .519.418.937.937.937.52 0 .938-.418.938-.938V5.202L16.332 8.6a.937.937 0 0 0 1.324-1.324l-4.992-5ZM5.125 15.44a.935.935 0 0 0-.938-.938.935.935 0 0 0-.937.938v3.124a3.438 3.438 0 0 0 3.438 3.438h10.625a3.438 3.438 0 0 0 3.437-3.438V15.44a.935.935 0 0 0-.938-.938.935.935 0 0 0-.937.938v3.124c0 .864-.7 1.563-1.563 1.563H6.688c-.863 0-1.562-.7-1.562-1.563V15.44Z" fill="currentColor" /></svg>;
const MoreIcon = () => <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M20.125 12a1.875 1.875 0 1 1-3.75 0 1.875 1.875 0 0 1 3.75 0Zm-6.25 0a1.875 1.875 0 1 1-3.751 0 1.875 1.875 0 0 1 3.751 0ZM5.75 13.875a1.875 1.875 0 1 1 0-3.75 1.875 1.875 0 0 1 0 3.75Z" fill="currentColor" /></svg>;
const SearchIcon = () => <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m20.7 19.3-4.2-4.2a7.5 7.5 0 1 0-1.4 1.4l4.2 4.2a1 1 0 0 0 1.4-1.4ZM5 10.5a5.5 5.5 0 1 1 11 0 5.5 5.5 0 0 1-11 0Z" fill="currentColor" /></svg>;
const CloseIcon = () => <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" /></svg>;
const DownloadIcon = () => <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M11 3a1 1 0 1 1 2 0v10.59l3.3-3.3a1 1 0 1 1 1.4 1.42l-5 5a1 1 0 0 1-1.4 0l-5-5a1 1 0 1 1 1.4-1.42l3.3 3.3V3Zm-7 13a1 1 0 0 1 1 1v2h14v-2a1 1 0 1 1 2 0v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a1 1 0 0 1 1-1Z" fill="currentColor" /></svg>;

function parseSnsdTimestamp(value: string) {
  const trimmed = value.trim();
  const normalized = trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T");
  const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized);
  return new Date(hasTimezone ? normalized : `${normalized}Z`);
}

function relativeDate(value: string) {
  const date = parseSnsdTimestamp(value);
  const diff = Date.now() - date.getTime();
  if (!Number.isFinite(diff)) return "";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "방금 전";
  if (minutes < 60) return `${minutes}분 전`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}시간 전`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}일 전`;
  return `${date.getFullYear()}.${String(date.getMonth() + 1).padStart(2, "0")}.${String(date.getDate()).padStart(2, "0")}`;
}

function validateTextFile(file: File) {
  const isText = file.type === "text/plain" || file.name.toLowerCase().endsWith(".txt");
  if (!isText) return "TXT 파일만 업로드할 수 있습니다.";
  if (file.size > MAX_FILE_SIZE) return "파일은 최대 5MB까지 업로드할 수 있습니다.";
  if (file.size === 0) return "빈 파일은 업로드할 수 없습니다.";
  return "";
}

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function markdownToEditorHtml(markdown: string) {
  const blocks = markdown.replace(/\r\n?/g, "\n").replace(/\n[\t ]+\n/g, "\n\n").trim().split(/(\n{2,})/);
  const html: string[] = [];
  for (let index = 0; index < blocks.length; index += 2) {
    const paragraph = blocks[index];
    if (paragraph) html.push(`<p>${escapeHtml(paragraph)
    .replace(/\*\*\*([\s\S]+?)\*\*\*/g, "<strong><em>$1</em></strong>")
    .replace(/\*\*([\s\S]+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([\s\S]+?)\*/g, "<em>$1</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\n/g, "<br>")}</p>`);
    const extraBreaks = Math.max(0, (blocks[index + 1]?.length ?? 2) - 2);
    if (extraBreaks && html.length) html[html.length - 1] = html[html.length - 1].replace(/<\/p>$/, `${"<br>".repeat(extraBreaks)}</p>`);
  }
  return html.join("\n\n");
}

function hasMarkdownEmphasis(value: string) {
  return /\*\*[\s\S]+?\*\*|\*[^*\n]+?\*/.test(value);
}

function editorHtmlToMarkdown(root: HTMLElement) {
  const convert = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
    if (!(node instanceof HTMLElement)) return "";
    const children = Array.from(node.childNodes).map(convert).join("");
    switch (node.tagName.toLowerCase()) {
      case "br": return "\n";
      case "strong": case "b": return `**${children}**`;
      case "em": case "i": return `*${children}*`;
      case "span": {
        const bold = /^(bold|[6-9]00)$/i.test(node.style.fontWeight.trim());
        const italic = /^(italic|oblique)$/i.test(node.style.fontStyle.trim());
        if (bold && italic) return `***${children}***`;
        if (bold) return `**${children}**`;
        if (italic) return `*${children}*`;
        return children;
      }
      case "blockquote": return children.trim().split("\n").map(line => `> ${line}`).join("\n") + "\n\n";
      case "li": return `- ${children.trim()}\n`;
      case "p": case "div": case "section": return `${children}\n\n`;
      case "ul": case "ol": return `${children}\n`;
      case "a": return node.getAttribute("href") ? `[${children}](${node.getAttribute("href")})` : children;
      default: return children;
    }
  };
  return Array.from(root.childNodes).map(convert).join("").replace(/[\t ]+\n/g, "\n").trim();
}

function MarkdownEditor({ value, onChange, editorRef }: { value: string; onChange: (value: string) => void; editorRef: RefObject<HTMLDivElement> }) {
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || document.activeElement === editor) return;
    if (editorHtmlToMarkdown(editor) !== value) editor.innerHTML = markdownToEditorHtml(value);
  }, [editorRef, value]);
  const format = (command: string) => {
    editorRef.current?.focus();
    document.execCommand(command);
    if (editorRef.current) onChange(editorHtmlToMarkdown(editorRef.current));
  };
  return <div className={styles.markdownEditor}>
    <div className={styles.markdownToolbar} aria-label="본문 서식">
      <button type="button" aria-label="굵게" onMouseDown={event => event.preventDefault()} onClick={() => format("bold")}><strong>B</strong></button>
      <button type="button" aria-label="기울임" onMouseDown={event => event.preventDefault()} onClick={() => format("italic")}><em>I</em></button>
      <span>붙여넣은 서식을 유지해 저장해요</span>
    </div>
    <div
      ref={editorRef}
      className={styles.markdownEditorInput}
      contentEditable
      role="textbox"
      aria-multiline="true"
      aria-label="본문 입력"
      onInput={event => onChange(editorHtmlToMarkdown(event.currentTarget))}
      onPaste={event => {
        const markdown = event.clipboardData.getData("text/plain");
        if (!markdown || !hasMarkdownEmphasis(markdown)) return;
        event.preventDefault();
        document.execCommand("insertHTML", false, markdownToEditorHtml(markdown));
        onChange(editorHtmlToMarkdown(event.currentTarget));
      }}
      onBlur={event => {
        const markdown = editorHtmlToMarkdown(event.currentTarget);
        onChange(markdown);
      }}
    />
  </div>;
}

function pairingTags(value: string) {
  return value
    .split(/[,，#]+/)
    .map(tag => tag.trim())
    .filter(Boolean);
}

function downloadFilename(work: SnsdWork) {
  const safePart = (value: string) => Array.from(value.replace(/[\\/:*?"<>|]/g, " "), character => character.charCodeAt(0) < 32 ? " " : character).join("").replace(/\s+/g, " ").trim();
  const pairing = safePart(work.pairing) || "커플링 미상";
  const title = safePart(work.title.replace(/\.txt$/i, "")) || "제목 없음";
  const author = safePart(work.author) || "작가 미상";
  return `[${pairing}] ${title} w.${author}.txt`;
}

type SnsdCommentItemProps = {
  comment: SnsdComment;
  menuOpen: boolean;
  editing: boolean;
  draft: string;
  busy: boolean;
  onToggleMenu: () => void;
  onStartEdit: () => void;
  onDraftChange: (value: string) => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onDelete: () => void;
};

const SnsdCommentItem = memo(function SnsdCommentItem({
  comment,
  menuOpen,
  editing,
  draft,
  busy,
  onToggleMenu,
  onStartEdit,
  onDraftChange,
  onSaveEdit,
  onCancelEdit,
  onDelete,
}: SnsdCommentItemProps) {
  return (
    <div className={styles.comment}>
      <img src={AVATAR_URL} alt="" className={styles.commentAvatar} />
      <div className={styles.commentBody}>
        <div className={styles.commentHeader}>
          <div className={styles.commentHeaderInfo}><strong>{comment.author}</strong><span>{relativeDate(comment.created_at)}</span></div>
          {Boolean(comment.is_owner) && (
            <div className={styles.commentMenuWrapper}>
              <button className={styles.commentMenuButton} type="button" aria-label="댓글 더보기" aria-expanded={menuOpen} onClick={onToggleMenu}><MoreIcon /></button>
              {menuOpen && (
                <div className={styles.commentDropdown}>
                  <button type="button" onClick={onStartEdit}>수정</button>
                  <button className={styles.deleteMenuItem} type="button" onClick={onDelete}>삭제</button>
                </div>
              )}
            </div>
          )}
        </div>
        {editing ? (
          <div className={styles.commentEdit}>
            <textarea value={draft} onChange={event => onDraftChange(event.target.value)} maxLength={1000} rows={2} autoFocus />
            <div className={styles.commentEditActions}>
              <button type="button" onClick={onCancelEdit} disabled={busy}>취소</button>
              <button type="button" onClick={onSaveEdit} disabled={busy || !draft.trim()}>{busy ? "저장 중…" : "저장"}</button>
            </div>
          </div>
        ) : <p>{comment.content}</p>}
      </div>
    </div>
  );
});

export type SnsdCollection = "snsd" | "archive";

type SnsdProps = { collection?: SnsdCollection };

export default function Snsd({ collection = "snsd" }: SnsdProps) {
  const isArchive = collection === "archive";
  const composeCollapsedKey = isArchive ? ARCHIVE_COMPOSE_COLLAPSED_KEY : COMPOSE_COLLAPSED_KEY;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const commentRequestsRef = useRef<Map<number, Promise<SnsdComment[]>>>(new Map());
  const commentPrefetchTimersRef = useRef<Map<number, number>>(new Map());
  const viewerPrefetchTimersRef = useRef<Map<number, number>>(new Map());
  const [works, setWorks] = useState<SnsdWork[]>(() => readCachedWorks(collection));
  const hasWorksRef = useRef(works.length > 0);
  const voteRequestsRef = useRef(new Set<number>());
  const [visibleWorkLimit, setVisibleWorkLimit] = useState(40);
  const [offlineSaved, setOfflineSaved] = useState<Set<number>>(new Set());
  const [offlineBusy, setOfflineBusy] = useState<Set<number>>(new Set());
  const [offlineGuideOpen, setOfflineGuideOpen] = useState(false);
  const [sort, setSort] = useState<"top" | "new" | "library">("new");
  const [libraryView, setLibraryView] = useState<"archive" | "in-progress" | "bookmarked" | "offline">("archive");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [helpOpen, setHelpOpen] = useState(false);
  const [composeOpen, setComposeOpen] = useState(() => window.localStorage.getItem(composeCollapsedKey) !== "true");
  const [dragging, setDragging] = useState(false);
  const [title, setTitle] = useState("");
  const [author, setAuthor] = useState("");
  const [groupName, setGroupName] = useState("");
  const [pairing, setPairing] = useState("");
  const [reason, setReason] = useState("");
  const [archiveText, setArchiveText] = useState("");
  const [archiveInputMode, setArchiveInputMode] = useState<"manual" | "link">("manual");
  const [sourceUrl, setSourceUrl] = useState("");
  const [importingSource, setImportingSource] = useState(false);
  const [sourceIsSeries, setSourceIsSeries] = useState(false);
  const [sourcePreviewReady, setSourcePreviewReady] = useState(false);
  const [sourcePosts, setSourcePosts] = useState<Array<{ url: string; title: string }>>([]);
  const [selectedSourcePostUrls, setSelectedSourcePostUrls] = useState<string[]>([]);
  const [seriesImportProgress, setSeriesImportProgress] = useState("");
  const archiveEditorRef = useRef<HTMLDivElement>(null);
  const [series, setSeries] = useState<ArchiveSeries[]>([]);
  const [seriesChoice, setSeriesChoice] = useState("");
  const [seriesQuery, setSeriesQuery] = useState("");
  const [seriesSelectionLoading, setSeriesSelectionLoading] = useState(false);
  const seriesSelectionRequestRef = useRef(0);
  const [newSeriesTitle, setNewSeriesTitle] = useState("");
  const [seriesOrder, setSeriesOrder] = useState("");
  const [files, setFiles] = useState<SelectedTextFile[]>([]);
  const [draggedFileIndex, setDraggedFileIndex] = useState<number | null>(null);
  const [loading, setLoading] = useState(() => works.length === 0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [openComments, setOpenComments] = useState<number | null>(null);
  const [comments, setComments] = useState<Record<number, SnsdComment[]>>({});
  const [commentText, setCommentText] = useState<Record<number, string>>({});
  const [openCommentMenu, setOpenCommentMenu] = useState<number | null>(null);
  const [editingComment, setEditingComment] = useState<number | null>(null);
  const [commentDraft, setCommentDraft] = useState("");
  const [commentBusy, setCommentBusy] = useState<number | null>(null);
  const [toast, setToast] = useState("");
  const [openMenu, setOpenMenu] = useState<number | null>(null);
  const [editing, setEditing] = useState<SnsdWork | null>(null);
  const [editDraft, setEditDraft] = useState({ title: "", author: "", groupName: "", pairing: "", reason: "", sourceUrl: "" });
  const [savingEdit, setSavingEdit] = useState(false);
  const [readHistory, setReadHistory] = useState<Record<string, number>>(() => getSnsdReadHistory());
  const [readProgress, setReadProgress] = useState(() => getSnsdReadProgressMap());
  const [bookmarked, setBookmarked] = useState<Set<number>>(() => {
    const stored = window.localStorage.getItem("snsd-bookmarked-ids");
    try { return new Set(stored ? JSON.parse(stored) : []); } catch { return new Set(); }
  });
  const [voted, setVoted] = useState<Set<number>>(() => {
    const stored = window.localStorage.getItem("snsd-voted-ids");
    try { return new Set(stored ? JSON.parse(stored) : []); } catch { return new Set(); }
  });

  const loadWorks = useCallback(async () => {
    if (!hasWorksRef.current) setLoading(true);
    try {
      const viewer = encodeURIComponent(getSnsdUserId());
      const includeSnsd = isArchive ? "&includeSnsd=1" : "";
      const response = await fetch(snsdApiUrl(`/api/works?collection=${collection}${includeSnsd}&viewer=${viewer}`));
      if (!response.ok) throw new Error(await readApiError(response));
      const loadedWorks = await response.json() as SnsdWork[];
      setWorks(loadedWorks);
      hasWorksRef.current = true;
      writeCachedWorks(loadedWorks, collection);
      const refreshOfflineState = () => {
        void getCachedSnsdViewerWorkIds(loadedWorks.map(work => work.id))
          .then(setOfflineSaved);
      };
      const idleWindow = window as Window & {
        requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      };
      if (idleWindow.requestIdleCallback) idleWindow.requestIdleCallback(refreshOfflineState, { timeout: 1000 });
      else window.setTimeout(refreshOfflineState, 0);
      setError("");
    } catch (requestError) {
      if (!hasWorksRef.current) {
        setError(requestError instanceof Error ? requestError.message : "목록을 불러오지 못했습니다.");
      } else {
        setError("최신 목록을 불러오지 못했습니다. 저장된 목록을 표시합니다.");
      }
    } finally {
      setLoading(false);
    }
  }, [collection]);

  const fetchComments = useCallback((workId: number) => {
    const pending = commentRequestsRef.current.get(workId);
    if (pending) return pending;
    const request = (async () => {
      const viewer = encodeURIComponent(getSnsdUserId());
      const response = await fetch(snsdApiUrl(`/api/works/${workId}/comments?viewer=${viewer}`));
      if (!response.ok) throw new Error(await readApiError(response));
      const loaded = await response.json() as SnsdComment[];
      setComments(current => ({ ...current, [workId]: loaded }));
      return loaded;
    })();
    commentRequestsRef.current.set(workId, request);
    void request.finally(() => commentRequestsRef.current.delete(workId)).catch(() => undefined);
    return request;
  }, []);

  const prefetchComments = (work: SnsdWork) => {
    if (work.comment_count > 0 && !comments[work.id]) {
      void fetchComments(work.id).catch(() => undefined);
    }
  };

  const scheduleCommentPrefetch = (work: SnsdWork) => {
    if (work.comment_count <= 0 || comments[work.id] || commentPrefetchTimersRef.current.has(work.id)) return;
    const timer = window.setTimeout(() => {
      commentPrefetchTimersRef.current.delete(work.id);
      prefetchComments(work);
    }, 120);
    commentPrefetchTimersRef.current.set(work.id, timer);
  };

  useEffect(() => () => {
    commentPrefetchTimersRef.current.forEach(timer => window.clearTimeout(timer));
    commentPrefetchTimersRef.current.clear();
    viewerPrefetchTimersRef.current.forEach(timer => window.clearTimeout(timer));
    viewerPrefetchTimersRef.current.clear();
  }, []);

  useEffect(() => { void loadWorks(); }, [loadWorks]);

  useEffect(() => {
    const refreshReadHistory = () => {
      setReadHistory(getSnsdReadHistory());
      setReadProgress(getSnsdReadProgressMap());
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key === SNSD_READ_HISTORY_KEY || event.key?.startsWith(SNSD_READ_PROGRESS_PREFIX)) refreshReadHistory();
    };
    window.addEventListener("storage", handleStorage);
    window.addEventListener("focus", refreshReadHistory);
    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener("focus", refreshReadHistory);
    };
  }, []);

  useEffect(() => {
    if (searchOpen) requestAnimationFrame(() => searchInputRef.current?.focus());
  }, [searchOpen]);

  useEffect(() => {
    if (!helpOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setHelpOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [helpOpen]);

  useEffect(() => {
    setVisibleWorkLimit(40);
  }, [libraryView, searchOpen, searchQuery, sort]);

  const visibleWorks = useMemo(() => {
    let filteredWorks: SnsdWork[];
    if (sort === "library" && libraryView === "in-progress") {
      filteredWorks = works
        .filter(work => {
          const progress = readProgress[String(work.id)]?.progress ?? 0;
          return progress > 0 && progress < 0.98;
        })
        .sort((a, b) => (readProgress[String(b.id)]?.lastReadAt ?? 0)
          - (readProgress[String(a.id)]?.lastReadAt ?? 0));
    } else if (sort === "library" && libraryView === "bookmarked") {
      filteredWorks = works.filter(work => bookmarked.has(work.id));
    } else if (sort === "library" && libraryView === "offline") {
      filteredWorks = works.filter(work => offlineSaved.has(work.id));
    } else if (sort === "library" && libraryView === "archive") {
      filteredWorks = works
        .filter(work => readProgress[String(work.id)] || readHistory[String(work.id)])
        .sort((a, b) => (readProgress[String(b.id)]?.lastReadAt ?? readHistory[String(b.id)] ?? 0)
          - (readProgress[String(a.id)]?.lastReadAt ?? readHistory[String(a.id)] ?? 0));
    } else {
      filteredWorks = [...works];
      if (sort === "new") {
        filteredWorks.sort((a, b) => parseSnsdTimestamp(b.created_at).getTime() - parseSnsdTimestamp(a.created_at).getTime());
      } else {
        filteredWorks.sort((a, b) => b.score - a.score || parseSnsdTimestamp(b.created_at).getTime() - parseSnsdTimestamp(a.created_at).getTime());
      }
    }

    if (!searchOpen) return filteredWorks;
    const query = searchQuery.trim().toLocaleLowerCase("ko");
    if (!query) return filteredWorks;
    return filteredWorks.filter(work => [work.title, work.author, work.pairing, work.group_name ?? "", work.series_title ?? ""]
      .some(value => value.toLocaleLowerCase("ko").includes(query)));
  }, [bookmarked, libraryView, offlineSaved, readHistory, readProgress, searchOpen, searchQuery, sort, works]);

  const visibleCards = useMemo<SnsdCardWork[]>(() => {
    if (!isArchive) return visibleWorks;
    const grouped = new Map<string, SnsdCardWork>();
    visibleWorks.forEach(work => {
      const key = work.series_id ? `series-${work.series_id}` : `work-${work.id}`;
      const existing = grouped.get(key);
      if (!existing) {
        grouped.set(key, { ...work, display_title: work.series_title || work.title, series_work_count: 1 });
        return;
      }
      existing.series_work_count = (existing.series_work_count ?? 1) + 1;
      if ((work.series_order ?? Number.MAX_SAFE_INTEGER) < (existing.series_order ?? Number.MAX_SAFE_INTEGER)) {
        grouped.set(key, { ...work, display_title: work.series_title || work.title, series_work_count: existing.series_work_count });
      }
    });
    return Array.from(grouped.values());
  }, [isArchive, visibleWorks]);

  useEffect(() => {
    if (!isArchive || seriesChoice === "new" || !seriesQuery.trim()) {
      setSeries([]);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      fetch(snsdApiUrl(`/api/series?q=${encodeURIComponent(seriesQuery.trim())}&limit=20`), { signal: controller.signal })
        .then(async response => {
          if (!response.ok) throw new Error(await readApiError(response));
          setSeries(await response.json() as ArchiveSeries[]);
        })
        .catch(requestError => {
          if (requestError?.name !== "AbortError") setSeries([]);
        });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [isArchive, seriesChoice, seriesQuery]);

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchQuery("");
  };

  const selectArchiveSeries = async (item: ArchiveSeries) => {
    const requestId = ++seriesSelectionRequestRef.current;
    setSeriesChoice(String(item.id));
    setSeriesQuery(item.title);
    setSeriesOrder("");
    setAuthor(item.author ?? "");
    setGroupName(item.group_name ?? "");
    setPairing(item.pairing ?? "");
    setSeriesSelectionLoading(true);
    setError("");
    try {
      const response = await fetch(snsdApiUrl(`/api/works?collection=archive&seriesId=${item.id}&sort=new`));
      if (!response.ok) throw new Error(await readApiError(response));
      const existingWorks = await response.json() as SnsdWork[];
      if (requestId !== seriesSelectionRequestRef.current) return;
      const existingWork = existingWorks
        .filter(work => work.series_id === item.id)
        .sort((a, b) => (a.series_order ?? 0) - (b.series_order ?? 0))[0];
      if (existingWork) {
        setAuthor(existingWork.author);
        setGroupName(existingWork.group_name ?? "");
        setPairing(existingWork.pairing);
        setReason(existingWork.reason ?? "");
      }
    } catch (selectionError) {
      if (requestId === seriesSelectionRequestRef.current) {
        setError(selectionError instanceof Error ? selectionError.message : "시리즈 정보를 불러오지 못했습니다.");
      }
    } finally {
      if (requestId === seriesSelectionRequestRef.current) setSeriesSelectionLoading(false);
    }
  };

  const openOfflineGuide = () => {
    setOfflineGuideOpen(false);
    window.localStorage.setItem(OFFLINE_GUIDE_SEEN_KEY, "true");
    setHelpOpen(true);
  };

  const dismissOfflineGuide = () => {
    setOfflineGuideOpen(false);
    window.localStorage.setItem(OFFLINE_GUIDE_SEEN_KEY, "true");
  };

  const toggleCompose = () => {
    setComposeOpen(open => {
      if (open) window.localStorage.setItem(composeCollapsedKey, "true");
      return !open;
    });
  };

  const searchPairing = (tag: string) => {
    setSearchQuery(tag);
    setSearchOpen(true);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const searchAuthor = (author: string) => {
    const query = author.trim();
    if (!query) return;
    setSearchQuery(query);
    setSearchOpen(true);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const chooseFiles = async (selected?: FileList | File[]) => {
    if (!selected?.length) return;
    const nextFiles = Array.from(selected);
    const validationError = nextFiles.map(validateTextFile).find(Boolean);
    if (validationError) {
      setError(validationError);
      return;
    }
    if (nextFiles.reduce((total, item) => total + item.size, 0) > MAX_FILE_SIZE) {
      setError("선택한 파일의 합계는 최대 5MB까지 가능합니다.");
      return;
    }
    nextFiles.sort((a, b) => a.name.localeCompare(b.name, "ko", { numeric: true, sensitivity: "base" }));
    try {
      const decodedFiles = await Promise.all(nextFiles.map(async file => {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const encodingIndex = detectTextEncoding(bytes);
        try {
          return { file, encodingIndex, content: decodeText(bytes, encodingIndex), failed: false };
        } catch {
          return { file, encodingIndex, content: "", failed: true };
        }
      }));
      setFiles(decodedFiles);
      setError("");
    } catch {
      setError("파일을 읽지 못했어요. TXT 파일인지 확인해주세요.");
    }
  };

  const previewPostypeLink = async (link = sourceUrl) => {
    seriesSelectionRequestRef.current += 1;
    setSeriesSelectionLoading(false);
    setImportingSource(true);
    setError("");
    try {
      const response = await fetch(snsdApiUrl("/api/postype/preview"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: link.trim() }),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      const result = await response.json() as {
        kind: "post" | "series";
        title?: string;
        author?: string;
        sourceUrl?: string;
        groupName?: string;
        pairing?: string;
        tags?: string[];
        posts?: Array<{ url: string; title: string }>;
      };
      if (result.kind === "series") {
        setSourceIsSeries(true);
        setSourcePreviewReady(true);
        const posts = result.posts ?? [];
        setSourcePosts(posts);
        setSelectedSourcePostUrls(posts.map(post => post.url));
        setArchiveText("");
        if (result.title) {
          setTitle(result.title);
          setNewSeriesTitle(result.title);
          setSeriesChoice("new");
          setSeriesQuery("");
        }
        if (result.author) setAuthor(result.author);
        if (result.groupName) setGroupName(result.groupName);
        if (result.pairing) setPairing(result.pairing);
        return;
      }
      setSourceIsSeries(false);
      setSourcePreviewReady(true);
      setSourcePosts([]);
      setSelectedSourcePostUrls([]);
      setSeriesChoice(""); setSeriesQuery(""); setNewSeriesTitle(""); setSeriesOrder("");
      setTitle(result.title ?? "");
      setAuthor(result.author ?? "");
      setSourceUrl(result.sourceUrl ?? link.trim());
      if (result.groupName) setGroupName(result.groupName);
      if (result.pairing) setPairing(result.pairing);
    } catch (previewError) {
      setSourcePreviewReady(false);
      setError(previewError instanceof Error ? previewError.message : "원문을 가져오지 못했습니다.");
    } finally {
      setImportingSource(false);
    }
  };

  const retryFileEncoding = async (fileIndex: number) => {
    const selectedFile = files[fileIndex];
    if (!selectedFile) return;
    try {
      const bytes = new Uint8Array(await selectedFile.file.arrayBuffer());
      for (let step = 1; step <= TEXT_ENCODINGS.length; step += 1) {
        const encodingIndex = (selectedFile.encodingIndex + step) % TEXT_ENCODINGS.length;
        try {
          const content = decodeText(bytes, encodingIndex);
          setFiles(current => current.map((item, index) => index === fileIndex ? { ...item, content, encodingIndex, failed: false } : item));
          setError("");
          return;
        } catch {
          // Try the next supported text encoding.
        }
      }
      setFiles(current => current.map((item, index) => index === fileIndex ? { ...item, failed: true } : item));
      setError("다른 방식으로도 읽지 못했어요. 파일이 손상되지 않았는지 확인해주세요.");
    } catch {
      setError("다른 방식으로도 읽지 못했어요. 파일이 손상되지 않았는지 확인해주세요.");
    }
  };

  const moveFile = (from: number, to: number) => {
    if (to < 0 || to >= files.length || from === to) return;
    setFiles(current => {
      const reordered = [...current];
      const [moved] = reordered.splice(from, 1);
      reordered.splice(to, 0, moved);
      return reordered;
    });
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    chooseFiles(event.dataTransfer.files);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const importingLink = isArchive && archiveInputMode === "link";
    const importingWholeSeries = importingLink && sourceIsSeries;
    const directArchiveMarkdown = archiveEditorRef.current
      ? editorHtmlToMarkdown(archiveEditorRef.current)
      : archiveText.trim();
    const directArchiveContent = markdownToEditorHtml(directArchiveMarkdown);
    const selectedSourcePosts = sourcePosts
      .map((post, index) => ({ post, order: index + 1 }))
      .filter(({ post }) => selectedSourcePostUrls.includes(post.url));
    if (importingLink && (!sourcePreviewReady || (sourceIsSeries && sourcePosts.length === 0))) {
      setError("가져올 링크를 먼저 확인하고 회차 목록을 불러와주세요.");
      return;
    }
    if (importingWholeSeries && selectedSourcePosts.length === 0) {
      setError("가져올 회차를 하나 이상 선택해주세요.");
      return;
    }
    if (isArchive && (!title.trim() || !groupName.trim() || !pairing.trim() || (!importingLink && !archiveText.trim()))) {
      setError("제목, 그룹명, 씨피와 본문을 확인해주세요.");
      return;
    }
    if (!isArchive && (!title.trim() || !author.trim() || !pairing.trim() || files.length === 0)) {
      setError("모든 필수 항목을 입력해주세요.");
      return;
    }
    if (!isArchive && files.some(item => item.failed)) {
      setError("미리보기를 읽지 못한 파일이 있어요. 다른 인코딩으로 다시 시도해주세요.");
      return;
    }
    if (isArchive && !importingLink && new TextEncoder().encode(directArchiveContent).byteLength > MAX_FILE_SIZE) {
      setError("본문은 최대 5MB까지 입력할 수 있습니다.");
      return;
    }
    setSubmitting(true);
    setError("");
    const body = new FormData();
    body.set("title", title.trim());
    body.set("author", author.trim());
    body.set("collection", collection);
    if (isArchive) body.set("groupName", groupName.trim());
    body.set("pairing", pairing.trim());
    body.set("reason", reason.trim());
    body.set("createdBy", getSnsdUserId());
    try {
      if (importingLink) {
        let seriesId: number | null = null;
        let importedCount = 0;
        if (importingWholeSeries) {
          const prepareResponse = await fetch(snsdApiUrl("/api/postype/import-series"), {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: sourceUrl, title, author, groupName, pairing, createdBy: getSnsdUserId() }),
          });
          if (!prepareResponse.ok) throw new Error(await readApiError(prepareResponse));
          seriesId = (await prepareResponse.json() as { seriesId: number }).seriesId;
          setSeriesImportProgress(`0 / ${selectedSourcePosts.length}화`);
          let cursor = 0;
          let completed = 0;
          const failures: string[] = [];
          const worker = async () => {
            while (true) {
              const index = cursor++;
              const selected = selectedSourcePosts[index];
              if (!selected) return;
              const { post, order } = selected;
              try {
                const response = await fetch(snsdApiUrl("/api/postype/import-post"), {
                  method: "POST", headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ url: post.url, title: post.title, author, groupName, pairing, reason, createdBy: getSnsdUserId(), seriesId, seriesOrder: order }),
                });
                if (!response.ok) throw new Error(await readApiError(response));
                const result = await response.json() as { status: "imported" | "exists" };
                if (result.status === "imported") importedCount += 1;
              } catch (episodeError) {
                failures.push(`${post.title || `회차 ${order}`}: ${episodeError instanceof Error ? episodeError.message : "가져오기 실패"}`);
              } finally {
                completed += 1;
                setSeriesImportProgress(`${completed} / ${selectedSourcePosts.length}화`);
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(3, selectedSourcePosts.length) }, () => worker()));
          await loadWorks();
          if (failures.length) {
            setError(`${failures.length}화 가져오기에 실패했어요. 다시 저장을 누르면 이미 등록된 회차는 건너뛰고 이어서 처리합니다. ${failures.slice(0, 3).join(" · ")}`);
            return;
          }
        } else {
          if (seriesChoice === "new") {
            if (!newSeriesTitle.trim()) throw new Error("새 시리즈 이름을 입력해주세요.");
            const seriesResponse = await fetch(snsdApiUrl("/api/series"), {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ title: newSeriesTitle.trim(), author, groupName, pairing, createdBy: getSnsdUserId() }),
            });
            if (!seriesResponse.ok) throw new Error(await readApiError(seriesResponse));
            seriesId = (await seriesResponse.json() as { id: number }).id;
          } else if (seriesChoice) {
            seriesId = Number(seriesChoice);
          }
          const response = await fetch(snsdApiUrl("/api/postype/import-post"), {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: sourceUrl, title, author, groupName, pairing, reason, createdBy: getSnsdUserId(), seriesId, seriesOrder: seriesOrder ? Number(seriesOrder) : undefined, shiftExistingOrder: Boolean(seriesId && seriesChoice !== "new" && seriesOrder.trim()) }),
          });
          if (!response.ok) throw new Error(await readApiError(response));
          const result = await response.json() as { status: "imported" | "exists" };
          importedCount = result.status === "imported" ? 1 : 0;
        }
        setTitle(""); setAuthor(""); setGroupName(""); setPairing(""); setReason(""); setArchiveText(""); setSourceUrl(""); setSourceIsSeries(false); setSourcePreviewReady(false); setSourcePosts([]); setSelectedSourcePostUrls([]); setSeriesImportProgress(""); setArchiveInputMode("manual"); setSeriesChoice(""); setSeriesQuery(""); setNewSeriesTitle(""); setSeriesOrder("");
        window.localStorage.setItem(composeCollapsedKey, "true");
        setComposeOpen(false);
        setToast(importedCount ? (importingWholeSeries ? `${importedCount}개 회차를 시리즈에 저장했습니다.` : "원문과 작품 정보를 저장했습니다.") : "이미 등록된 원문입니다.");
        window.setTimeout(() => setToast(""), 3000);
        await loadWorks();
        return;
      }
      if (isArchive) {
        let selectedSeriesId = seriesChoice && seriesChoice !== "new" ? Number(seriesChoice) : null;
        if (seriesChoice === "new") {
          if (!newSeriesTitle.trim()) throw new Error("새 시리즈 이름을 입력해주세요.");
          const seriesResponse = await fetch(snsdApiUrl("/api/series"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title: newSeriesTitle.trim(), author, groupName, pairing, createdBy: getSnsdUserId() }),
          });
          if (!seriesResponse.ok) throw new Error(await readApiError(seriesResponse));
          selectedSeriesId = (await seriesResponse.json() as { id: number }).id;
        }
        if (selectedSeriesId) body.set("seriesId", String(selectedSeriesId));
        if (seriesOrder.trim()) body.set("seriesOrder", seriesOrder.trim());
        if (sourceUrl.trim()) body.set("sourceUrl", sourceUrl.trim());
        body.set("file", new File([directArchiveContent], `${title.trim()}.txt`, { type: "text/plain" }));
        body.set("contentFormat", "html");
      } else {
        const parts = files.map(item => item.content);
        const combined = parts.map((part, index) => `${part}${index < parts.length - 1 ? "\n\n" : ""}`).join("");
        if (new Blob([combined]).size > MAX_FILE_SIZE) throw new Error("인코딩 변환 후 파일이 5MB를 초과합니다.");
        body.set("file", new File([combined], "combined.txt", { type: "text/plain;charset=utf-8" }));
      }
      const response = await fetch(snsdApiUrl("/api/works"), { method: "POST", body });
      if (!response.ok) throw new Error(await readApiError(response));
      setTitle(""); setAuthor(""); setGroupName(""); setPairing(""); setReason(""); setArchiveText(""); setSourceUrl(""); setSourceIsSeries(false); setSourcePreviewReady(false); setSourcePosts([]); setSeriesImportProgress(""); setArchiveInputMode("manual"); setSeriesChoice(""); setSeriesQuery(""); setNewSeriesTitle(""); setSeriesOrder(""); setFiles([]);
      if (fileInputRef.current) fileInputRef.current.value = "";
      window.localStorage.setItem(composeCollapsedKey, "true");
      setComposeOpen(false);
      await loadWorks();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "업로드하지 못했습니다.");
    } finally {
      setSubmitting(false);
    }
  };

  const toggleVote = async (workId: number) => {
    if (voteRequestsRef.current.has(workId)) return;
    voteRequestsRef.current.add(workId);

    const wasVoted = voted.has(workId);
    const liked = !wasVoted;
    const scoreDelta = liked ? 1 : -1;
    const updateVoted = (nextLiked: boolean) => setVoted(current => {
      const next = new Set(current);
      if (nextLiked) next.add(workId);
      else next.delete(workId);
      window.localStorage.setItem("snsd-voted-ids", JSON.stringify([...next]));
      return next;
    });
    const updateScore = (delta: number) => setWorks(current => current.map(work =>
      work.id === workId ? { ...work, score: Math.max(0, work.score + delta) } : work,
    ));

    updateVoted(liked);
    updateScore(scoreDelta);
    try {
      const response = await fetch(snsdApiUrl(`/api/works/${workId}/vote`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ voter: getSnsdUserId(), liked }),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      const result = await response.json() as { voted: boolean; changed?: boolean; score?: number };
      if (result.voted !== liked) throw new Error("좋아요 상태를 확인하지 못했습니다. 다시 시도해주세요.");
      if (typeof result.score === "number") {
        setWorks(current => current.map(work => work.id === workId ? { ...work, score: result.score! } : work));
      } else if (result.changed === false) {
        updateScore(-scoreDelta);
      }
    } catch (requestError) {
      updateVoted(wasVoted);
      updateScore(-scoreDelta);
      setError(requestError instanceof Error ? requestError.message : "좋아요를 반영하지 못했습니다.");
    } finally {
      voteRequestsRef.current.delete(workId);
    }
  };

  const toggleComments = async (workId: number) => {
    if (openComments === workId) { setOpenComments(null); return; }
    if (comments[workId]) {
      setOpenComments(workId);
      return;
    }
    const work = works.find(candidate => candidate.id === workId);
    if (!work?.comment_count) {
      setComments(current => ({ ...current, [workId]: [] }));
      setOpenComments(workId);
      return;
    }
    try {
      await fetchComments(workId);
      setOpenComments(workId);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "댓글을 불러오지 못했습니다.");
    }
  };

  const submitComment = async (workId: number) => {
    const content = commentText[workId]?.trim();
    if (!content) return;
    const response = await fetch(snsdApiUrl(`/api/works/${workId}/comments`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ author: "익명", content, createdBy: getSnsdUserId() }),
    });
    if (!response.ok) { setError(await readApiError(response)); return; }
    const created = await response.json();
    setComments(current => ({ ...current, [workId]: [...(current[workId] ?? []), created] }));
    setCommentText(current => ({ ...current, [workId]: "" }));
    setWorks(current => current.map(work => work.id === workId
      ? { ...work, comment_count: work.comment_count + 1, preview_comment: work.preview_comment || created.content }
      : work));
  };

  const startCommentEdit = (comment: SnsdComment) => {
    setOpenCommentMenu(null);
    setEditingComment(comment.id);
    setCommentDraft(comment.content);
  };

  const saveCommentEdit = async (workId: number, commentId: number) => {
    const content = commentDraft.trim();
    if (!content) return;
    setCommentBusy(commentId);
    try {
      const response = await fetch(snsdApiUrl(`/api/works/${workId}/comments/${commentId}`), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, createdBy: getSnsdUserId() }),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      const updated = await response.json() as SnsdComment;
      setComments(current => ({ ...current, [workId]: (current[workId] ?? []).map(comment => comment.id === commentId ? updated : comment) }));
      setWorks(current => current.map(work => work.id === workId && work.preview_comment === (comments[workId] ?? []).find(comment => comment.id === commentId)?.content
        ? { ...work, preview_comment: updated.content }
        : work));
      setEditingComment(null);
      setCommentDraft("");
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "댓글을 수정하지 못했습니다.");
    } finally {
      setCommentBusy(null);
    }
  };

  const deleteComment = async (workId: number, commentId: number) => {
    if (!window.confirm("이 댓글을 삭제할까요?")) return;
    setOpenCommentMenu(null);
    setCommentBusy(commentId);
    try {
      const response = await fetch(snsdApiUrl(`/api/works/${workId}/comments/${commentId}`), {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ createdBy: getSnsdUserId() }),
      });
      if (!response.ok) throw new Error(await readApiError(response));
      const remaining = (comments[workId] ?? []).filter(comment => comment.id !== commentId);
      setComments(current => ({ ...current, [workId]: remaining }));
      const deleted = (comments[workId] ?? []).find(comment => comment.id === commentId);
      setWorks(current => current.map(work => {
        if (work.id !== workId) return work;
        const nextPreview = work.preview_comment === deleted?.content ? remaining[0]?.content ?? null : work.preview_comment;
        return { ...work, comment_count: Math.max(0, work.comment_count - 1), preview_comment: nextPreview };
      }));
      if (editingComment === commentId) {
        setEditingComment(null);
        setCommentDraft("");
      }
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "댓글을 삭제하지 못했습니다.");
    } finally {
      setCommentBusy(null);
    }
  };

  const toggleBookmark = (workId: number) => {
    setBookmarked(current => {
      const next = new Set(current);
      if (next.has(workId)) next.delete(workId);
      else next.add(workId);
      window.localStorage.setItem("snsd-bookmarked-ids", JSON.stringify([...next]));
      return next;
    });
  };

  const toggleOfflineSaved = async (work: SnsdWork) => {
    const seriesWorks = isArchive && work.series_id
      ? works.filter(candidate => candidate.series_id === work.series_id).sort((a, b) => (a.series_order ?? 0) - (b.series_order ?? 0))
      : [work];
    const allSaved = seriesWorks.every(candidate => offlineSaved.has(candidate.id));
    const busyIds = seriesWorks.map(candidate => candidate.id);
    setOfflineBusy(current => new Set([...current, ...busyIds]));
    try {
      if (allSaved) {
        for (const chapter of seriesWorks) {
          await removeCachedSnsdViewerContent(chapter.id);
          setOfflineSaved(current => {
            const next = new Set(current);
            next.delete(chapter.id);
            return next;
          });
        }
        setToast(isArchive && work.series_id ? "시리즈 오프라인 저장본을 삭제했습니다." : "오프라인 저장본을 삭제했습니다.");
      } else {
        for (const chapter of seriesWorks) {
          if (offlineSaved.has(chapter.id)) continue;
          const response = await fetchSnsdViewerContent(chapter.id, undefined, { cacheForOffline: true });
          if (!response.ok) throw new Error(await readApiError(response));
          cacheSnsdViewerWork(chapter);
          setOfflineSaved(current => new Set(current).add(chapter.id));
        }
        setToast(isArchive && work.series_id ? `${seriesWorks.length}개 회차를 오프라인에 저장했습니다.` : "오프라인에서 읽을 수 있도록 저장했습니다.");
        if (window.localStorage.getItem(OFFLINE_GUIDE_SEEN_KEY) !== "true") setOfflineGuideOpen(true);
      }
    } catch {
      setError("오프라인 저장을 모두 마치지 못했습니다. 네트워크를 확인하고 다시 시도해주세요.");
    } finally {
      setOfflineBusy(current => {
        const next = new Set(current);
        busyIds.forEach(workId => next.delete(workId));
        return next;
      });
      window.setTimeout(() => setToast(""), 2600);
    }
  };

  const shareWork = async (work: SnsdWork) => {
    const viewerPath = isArchive ? "/archive/view" : "/snsd/view";
    const url = `${window.location.origin}${viewerPath}/${work.id}?v=2`;
    await navigator.clipboard.writeText(url);
    setToast("링크가 복사되었습니다!");
    window.setTimeout(() => setToast(""), 2200);
  };

  const openWork = (work: SnsdWork, restart = false) => {
    const viewerPath = isArchive ? "/archive/read" : "/snsd/read";
    const url = `${viewerPath}/${work.id}?from=${isArchive ? "archive" : "list"}${restart ? "&restart=1" : ""}`;
    const viewerWindow = window.open("", "_blank");

    if (!viewerWindow) {
      window.open(url, "_blank", "noopener,noreferrer");
      return;
    }

    viewerWindow.opener = null;
    viewerWindow.location.replace(url);
  };

  const scheduleViewerPrefetch = (work: SnsdWork) => {
    if (viewerPrefetchTimersRef.current.has(work.id)) return;
    const timer = window.setTimeout(() => {
      viewerPrefetchTimersRef.current.delete(work.id);
      void prefetchSnsdViewer(work);
    }, 180);
    viewerPrefetchTimersRef.current.set(work.id, timer);
  };

  const cancelViewerPrefetch = (workId: number) => {
    const timer = viewerPrefetchTimersRef.current.get(workId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      viewerPrefetchTimersRef.current.delete(workId);
    }
    cancelPrefetchSnsdViewer(workId);
  };

  const downloadUrl = (workId: number) => snsdApiUrl(`/api/works/${workId}/content?download=1`);

  const downloadBusy = useRef(new Set<number>());
  const [downloading, setDownloading] = useState<Set<number>>(new Set());
  const downloadSeries = async (work: SnsdWork) => {
    if (!work.series_id) return;
    const chapters = works
      .filter(candidate => candidate.series_id === work.series_id)
      .sort((a, b) => (a.series_order ?? 0) - (b.series_order ?? 0));
    const busyIds = chapters.map(chapter => chapter.id);
    if (busyIds.some(workId => downloadBusy.current.has(workId))) return;
    busyIds.forEach(workId => downloadBusy.current.add(workId));
    setDownloading(current => new Set([...current, ...busyIds]));
    try {
      const contents: string[] = [];
      for (const chapter of chapters) {
        const response = await fetch(downloadUrl(chapter.id), { cache: "no-store" });
        if (!response.ok) throw new Error(await readApiError(response));
        contents.push(await response.text());
      }
      const blob = new Blob([contents.join("\n\n")], { type: "text/plain;charset=utf-8" });
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = downloadFilename({ ...work, title: work.series_title || work.title });
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      setToast(`${chapters.length}개 회차를 하나의 파일로 저장했습니다.`);
    } catch {
      setError("시리즈 파일을 만들지 못했습니다. 네트워크를 확인해주세요.");
    } finally {
      busyIds.forEach(workId => downloadBusy.current.delete(workId));
      setDownloading(current => {
        const next = new Set(current);
        busyIds.forEach(workId => next.delete(workId));
        return next;
      });
      window.setTimeout(() => setToast(""), 2600);
    }
  };

  const beginEdit = (work: SnsdWork) => {
    setOpenMenu(null);
    setEditing(work);
    setEditDraft({ title: work.title, author: work.author, groupName: work.group_name ?? "", pairing: work.pairing, reason: work.reason, sourceUrl: work.source_url ?? "" });
  };

  const saveEdit = async () => {
    if (!editing || !editDraft.title.trim() || !editDraft.author.trim() || (isArchive && !editDraft.groupName.trim()) || !editDraft.pairing.trim()) {
      setError("모든 필수 항목을 입력해주세요.");
      return;
    }
    setSavingEdit(true);
    const response = await fetch(snsdApiUrl(`/api/works/${editing.id}`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...editDraft, createdBy: getSnsdUserId(), collection }),
    });
    setSavingEdit(false);
    if (!response.ok) { setError(await readApiError(response)); return; }
    const updatedWork = { ...editing, ...editDraft, source_url: isArchive ? editDraft.sourceUrl : editing.source_url, group_name: isArchive ? editDraft.groupName : editing.group_name };
    cacheSnsdViewerWork(updatedWork);
    setWorks(current => current.map(work => work.id === editing.id ? updatedWork : work));
    setEditing(null);
    setError("");
    setToast("수정되었습니다.");
    window.setTimeout(() => setToast(""), 2200);
  };

  const deleteWork = async (work: SnsdWork) => {
    setOpenMenu(null);
    const deletingSeries = isArchive && Boolean(work.series_id);
    const seriesWorks = deletingSeries
      ? works.filter(candidate => candidate.series_id === work.series_id)
      : [work];
    const workTitle = work.series_title || work.title;
    const confirmation = deletingSeries
      ? `‘${workTitle}’ 시리즈의 ${seriesWorks.length}개 회차를 모두 삭제할까요?\n삭제한 작품과 TXT 파일은 복구할 수 없습니다.`
      : `‘${work.title}’ 작품을 삭제할까요?\n삭제한 작품과 TXT 파일은 복구할 수 없습니다.`;
    if (!window.confirm(confirmation)) return;
    const response = await fetch(snsdApiUrl(deletingSeries ? `/api/series/${work.series_id}` : `/api/works/${work.id}`), {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ createdBy: getSnsdUserId() }),
    });
    if (!response.ok) { setError(await readApiError(response)); return; }
    const deletedIds = new Set(seriesWorks.map(chapter => chapter.id));
    const remainingWorks = works.filter(candidate => !deletedIds.has(candidate.id));
    setWorks(remainingWorks);
    hasWorksRef.current = true;
    writeCachedWorks(remainingWorks, collection);

    const nextBookmarked = new Set(bookmarked);
    const nextVoted = new Set(voted);
    const nextOfflineSaved = new Set(offlineSaved);
    const nextReadHistory = getSnsdReadHistory();
    for (const chapter of seriesWorks) {
      nextBookmarked.delete(chapter.id);
      nextVoted.delete(chapter.id);
      nextOfflineSaved.delete(chapter.id);
      delete nextReadHistory[String(chapter.id)];
      window.localStorage.removeItem(`${SNSD_READ_PROGRESS_PREFIX}${chapter.id}`);
      window.localStorage.removeItem(`${SNSD_VIEWER_WORK_CACHE_PREFIX}${chapter.id}`);
      cancelPrefetchSnsdViewer(chapter.id);
    }
    window.localStorage.setItem("snsd-bookmarked-ids", JSON.stringify([...nextBookmarked]));
    window.localStorage.setItem("snsd-voted-ids", JSON.stringify([...nextVoted]));
    window.localStorage.setItem(SNSD_READ_HISTORY_KEY, JSON.stringify(nextReadHistory));
    setBookmarked(nextBookmarked);
    setVoted(nextVoted);
    setOfflineSaved(nextOfflineSaved);
    setReadHistory(nextReadHistory);
    setReadProgress(current => Object.fromEntries(Object.entries(current).filter(([id]) => !deletedIds.has(Number(id)))));
    await Promise.allSettled(seriesWorks.map(chapter => removeCachedSnsdViewerContent(chapter.id)));

    setToast(deletingSeries ? `${seriesWorks.length}개 회차를 모두 삭제했습니다.` : "삭제되었습니다.");
    window.setTimeout(() => setToast(""), 2200);
  };

  return (
    <div className={styles.page} data-page={isArchive ? "archive-dashboard" : "snsd-dashboard"}>
      <header className={styles.header}>
        <div className={styles.titleGroup}><h1>{isArchive ? "Archive" : "SNSDFF"}</h1><button className={styles.helpButton} type="button" onClick={() => setHelpOpen(true)}>사용법</button></div>
        <div className={`${styles.searchControl} ${searchOpen ? styles.searchControlOpen : ""}`} role={searchOpen ? "search" : undefined}>
          {searchOpen && <SearchIcon />}
          {searchOpen && (
            <input
              ref={searchInputRef}
              value={searchQuery}
              onChange={event => setSearchQuery(event.target.value)}
              onKeyDown={event => { if (event.key === "Escape") closeSearch(); }}
              placeholder={isArchive ? "제목, 작가, 그룹명, 씨피 검색" : "제목, 작가, 커플링 검색"}
              aria-label={isArchive ? "제목, 작가, 그룹명, 씨피 검색" : "제목, 작가, 커플링 검색"}
            />
          )}
          <button className={styles.searchButton} type="button" aria-label={searchOpen ? "검색 닫기" : "작품 검색"} aria-expanded={searchOpen} onClick={() => searchOpen ? closeSearch() : setSearchOpen(true)}>
            {searchOpen ? <CloseIcon /> : <SearchIcon />}
          </button>
        </div>
      </header>
      <main className={styles.main}>
        {offlineGuideOpen && (
          <aside className={styles.offlineGuide} role="status">
            <strong>이 작품은 이 브라우저에 저장됐어요.</strong>
            <span>홈 화면에 추가하면 브라우저를 열지 않고 바로 읽을 수 있어요.</span>
            <div className={styles.offlineGuideActions}>
              <button type="button" onClick={openOfflineGuide}>사용 방법 보기</button>
              <button type="button" onClick={dismissOfflineGuide}>나중에</button>
            </div>
          </aside>
        )}
        {!searchOpen && <section className={`${styles.compose} ${composeOpen ? styles.composeOpen : ""}`}>
          <button className={styles.composeToggle} type="button" onClick={toggleCompose} aria-expanded={composeOpen}>
            <span>{isArchive ? "새 작품 추가" : "작품 추천"}</span><span className={styles.chevron}>{composeOpen ? "−" : "+"}</span>
          </button>
          {composeOpen && (isArchive ? (
            <form className={styles.form} onSubmit={handleSubmit}>
              <div className={styles.archiveInputMode} role="group" aria-label="본문 입력 방식">
                <button type="button" className={archiveInputMode === "manual" ? styles.archiveInputModeSelected : ""} onClick={() => setArchiveInputMode("manual")}>직접 입력</button>
                <button type="button" className={archiveInputMode === "link" ? styles.archiveInputModeSelected : ""} onClick={() => setArchiveInputMode("link")}>포스타입 링크에서 가져오기</button>
              </div>
              <input value={title} onChange={event => setTitle(event.target.value)} placeholder="제목 *" maxLength={120} />
              <input value={author} onChange={event => setAuthor(event.target.value)} placeholder="작가 (선택)" maxLength={80} />
              <input value={groupName} onChange={event => setGroupName(event.target.value)} placeholder="그룹명 *" maxLength={80} />
              <input value={pairing} onChange={event => setPairing(event.target.value)} placeholder="씨피 *" maxLength={80} />
              {archiveInputMode === "link" && <div className={styles.sourceImport}>
                <div className={styles.sourceImportRow}>
                  <input value={sourceUrl} onChange={event => { setSourceUrl(event.target.value); setSourceIsSeries(false); setSourcePreviewReady(false); setSourcePosts([]); setSelectedSourcePostUrls([]); setArchiveText(""); setTitle(""); setAuthor(""); setGroupName(""); setPairing(""); setSeriesImportProgress(""); }} placeholder="포스타입 작품 또는 시리즈 링크" aria-label="포스타입 원본 링크" />
                  <button type="button" disabled={importingSource || !sourceUrl.trim()} onClick={() => void previewPostypeLink()}>{importingSource ? "가져오는 중…" : "가져오기"}</button>
                </div>
                <p>{sourceIsSeries ? `회차 ${sourcePosts.length}개를 찾았어요. 가져올 회차를 선택해주세요.` : sourcePreviewReady ? "제목과 작가 등 원문 정보를 채웠어요. 저장하면 본문은 서버에서 가져와 보관합니다." : "링크를 확인하면 작품 정보가 자동으로 입력됩니다."}</p>
                {sourceIsSeries && sourcePosts.length > 0 && <div className={styles.sourceEpisodePicker}>
                  <label className={styles.sourceEpisodeSelectAll}>
                    <input
                      type="checkbox"
                      checked={sourcePosts.every(post => selectedSourcePostUrls.includes(post.url))}
                      onChange={event => setSelectedSourcePostUrls(event.target.checked ? sourcePosts.map(post => post.url) : [])}
                    />
                    <span>전체 선택</span>
                    <span className={styles.sourceEpisodeCount}>{selectedSourcePostUrls.length} / {sourcePosts.length}화</span>
                  </label>
                  <div className={styles.sourceEpisodeList} aria-label="가져올 회차 선택">
                    {sourcePosts.map((post, index) => <label className={styles.sourceEpisodeItem} key={post.url}>
                      <input
                        type="checkbox"
                        checked={selectedSourcePostUrls.includes(post.url)}
                        onChange={event => {
                          const checked = event.target.checked;
                          setSelectedSourcePostUrls(current => checked
                            ? [...current, post.url]
                            : current.filter(url => url !== post.url));
                        }}
                      />
                      <span className={styles.sourceEpisodeOrder}>{index + 1}</span>
                      <span className={styles.sourceEpisodeTitle}>{post.title || `${index + 1}화`}</span>
                    </label>)}
                  </div>
                </div>}
                {seriesImportProgress && <p role="status">가져오는 중: {seriesImportProgress}</p>}
              </div>}
              {archiveInputMode === "manual" && <input value={sourceUrl} onChange={event => setSourceUrl(event.target.value)} placeholder="원본 링크 (선택)" aria-label="원본 링크" />}
              {!(archiveInputMode === "link" && sourceIsSeries) && <div className={styles.seriesPicker}>
                <div className={styles.seriesSearchRow}>
                  <input
                    value={seriesChoice && seriesChoice !== "new" ? series.find(item => String(item.id) === seriesChoice)?.title ?? seriesQuery : seriesQuery}
                    disabled={importingSource}
                    onChange={event => {
                      seriesSelectionRequestRef.current += 1;
                      setSeriesSelectionLoading(false);
                      setSeriesQuery(event.target.value);
                      setSeriesChoice("");
                    }}
                    placeholder="시리즈 검색 (선택)"
                    aria-label="시리즈 검색"
                    aria-autocomplete="list"
                  />
                  {seriesChoice && <button className={styles.seriesClearButton} type="button" disabled={importingSource} onClick={() => {
                    seriesSelectionRequestRef.current += 1;
                    setSeriesSelectionLoading(false);
                    setSeriesChoice("");
                    setSeriesQuery("");
                  }} aria-label="시리즈 선택 해제">×</button>}
                </div>
                {!seriesChoice && (
                  <button className={styles.newSeriesButton} type="button" disabled={importingSource} onClick={() => {
                    seriesSelectionRequestRef.current += 1;
                    setSeriesSelectionLoading(false);
                    setSeriesChoice("new");
                    setSeriesQuery("");
                    setSeriesOrder("");
                  }}>
                    + 새 시리즈 만들기
                  </button>
                )}
                {!importingSource && !seriesChoice && seriesQuery.trim() && (
                  <div className={styles.seriesResults} role="listbox" aria-label="시리즈 검색 결과">
                    {series.map(item => (
                      <button type="button" role="option" key={item.id} onClick={() => void selectArchiveSeries(item)}>
                        <span>{item.title}</span><small>{[item.author, item.group_name, item.pairing, `${item.work_count}편`].filter(Boolean).join(" · ")}</small>
                      </button>
                    ))}
                    {!series.length && <span className={styles.seriesNoResult}>일치하는 시리즈가 없습니다.</span>}
                  </div>
                )}
              </div>}
              {!(archiveInputMode === "link" && sourceIsSeries) && seriesChoice === "new" && <input value={newSeriesTitle} onChange={event => setNewSeriesTitle(event.target.value)} placeholder="새 시리즈 이름 *" maxLength={120} />}
              {!(archiveInputMode === "link" && sourceIsSeries) && seriesChoice && seriesChoice !== "new" && <>
                <input value={seriesOrder} onChange={event => setSeriesOrder(event.target.value)} placeholder="회차 (비워두면 다음 회차)" inputMode="numeric" min={1} type="number" />
                {seriesOrder.trim() && <p className={styles.editorHint}>해당 회차부터 뒤의 회차 번호가 하나씩 밀려요.</p>}
              </>}
              {archiveInputMode === "manual" && <p className={styles.editorHint}>서식이 있는 글을 붙여넣거나 아래 버튼으로 굵게·기울임을 적용할 수 있어요.</p>}
              {archiveInputMode === "manual" && <MarkdownEditor value={archiveText} onChange={setArchiveText} editorRef={archiveEditorRef} />}
              {archiveInputMode === "manual" && <div className={styles.textCounter}>{new TextEncoder().encode(archiveText).byteLength.toLocaleString()} / 5MB</div>}
              <textarea value={reason} onChange={event => setReason(event.target.value)} placeholder="설명 (선택)" rows={3} maxLength={1000} />
              {error && <p className={styles.error} role="alert">{error}</p>}
              <button className={styles.submitButton} disabled={submitting || seriesSelectionLoading || importingSource || (sourceIsSeries && selectedSourcePostUrls.length === 0)} type="submit">{importingSource ? "가져오는 중…" : seriesSelectionLoading ? "시리즈 정보 불러오는 중…" : submitting ? (sourceIsSeries ? `회차 가져오는 중${seriesImportProgress ? ` · ${seriesImportProgress}` : "…"}` : "저장 중…") : (sourceIsSeries ? "선택한 회차 저장" : "저장")}</button>
            </form>
          ) : (
            <form className={styles.form} onSubmit={handleSubmit}>
              <input value={title} onChange={event => setTitle(event.target.value)} placeholder="제목" maxLength={120} />
              <input value={author} onChange={event => setAuthor(event.target.value)} placeholder="작가" maxLength={80} />
              <div
                className={`${styles.dropzone} ${dragging ? styles.dropzoneActive : ""} ${files.length ? styles.dropzoneSelected : ""}`}
                onDragEnter={event => { event.preventDefault(); setDragging(true); }}
                onDragOver={event => event.preventDefault()}
                onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false); }}
                onDrop={handleDrop}
                onClick={() => fileInputRef.current?.click()}
                role="button"
                tabIndex={0}
                onKeyDown={event => { if (event.key === "Enter" || event.key === " ") fileInputRef.current?.click(); }}
              >
                <input ref={fileInputRef} className={styles.fileInput} type="file" accept=".txt,text/plain" multiple onChange={(event: ChangeEvent<HTMLInputElement>) => chooseFiles(event.target.files)} />
                <strong>{files.length ? `${files.length}개 파일 선택됨` : "TXT 파일을 끌어다 놓으세요"}</strong>
                <span>{files.length ? `총 ${(files.reduce((total, item) => total + item.file.size, 0) / 1024).toFixed(1)}KB · 아래에서 순서를 바꿀 수 있어요` : "TXT 여러 개 선택 가능 · 파일명순으로 자동 병합 · 합계 5MB 이하"}</span>
              </div>
              {files.map((item, index) => (
                <div className={styles.filePreview} key={`${item.file.name}-${item.file.lastModified}-preview-${index}`}>
                  <div className={styles.filePreviewHeader}>
                    <strong title={item.file.name}>{item.file.name}</strong>
                    <button type="button" onClick={() => void retryFileEncoding(index)}>다른 인코딩으로 다시 보기</button>
                  </div>
                  <pre>{item.failed ? "미리보기를 읽지 못했어요. 아래 버튼으로 다시 시도해 주세요." : <>{item.content.slice(0, 600)}{item.content.length > 600 ? "…" : ""}</>}</pre>
                </div>
              ))}
              {files.length > 1 && (
                <div className={styles.fileOrder}>
                  <span className={styles.fileOrderHint}>병합 순서 · 드래그하거나 화살표로 조정</span>
                  <ol>
                    {files.map((item, index) => (
                      <li
                        key={`${item.file.name}-${item.file.lastModified}-${index}`}
                        draggable
                        onDragStart={() => setDraggedFileIndex(index)}
                        onDragOver={event => event.preventDefault()}
                        onDrop={event => { event.preventDefault(); if (draggedFileIndex !== null) moveFile(draggedFileIndex, index); setDraggedFileIndex(null); }}
                        onDragEnd={() => setDraggedFileIndex(null)}
                        className={draggedFileIndex === index ? styles.fileOrderDragging : ""}
                      >
                        <span className={styles.fileOrderNumber}>{index + 1}</span>
                        <span className={styles.fileOrderName} title={item.file.name}>{item.file.name}</span>
                        <span className={styles.fileOrderActions}>
                          <button type="button" aria-label={`${item.file.name} 위로`} disabled={index === 0} onClick={() => moveFile(index, index - 1)}>↑</button>
                          <button type="button" aria-label={`${item.file.name} 아래로`} disabled={index === files.length - 1} onClick={() => moveFile(index, index + 1)}>↓</button>
                        </span>
                      </li>
                    ))}
                  </ol>
                </div>
              )}
              <input value={pairing} onChange={event => setPairing(event.target.value)} placeholder="커플링 (여러 개면 쉼표로 구분)" maxLength={80} />
              <textarea value={reason} onChange={event => setReason(event.target.value)} placeholder="설명 (선택)" rows={3} maxLength={1000} />
              {error && <p className={styles.error} role="alert">{error}</p>}
              <button className={styles.submitButton} disabled={submitting} type="submit">{submitting ? "업로드 중…" : "제출"}</button>
            </form>
          ))}
        </section>}

        {!searchOpen && !composeOpen && error && <p className={styles.error} role="alert">{error}</p>}
        <nav className={styles.sortBar} aria-label="작품 정렬">
          <button className={sort === "new" ? styles.active : ""} onClick={() => setSort("new")} type="button">최신순</button>
          <button className={sort === "top" ? styles.active : ""} onClick={() => setSort("top")} type="button">추천순</button>
          <button className={sort === "library" ? styles.active : ""} onClick={() => setSort("library")} type="button">보관함</button>
          <span className={styles.sortCount} aria-label={`작품 ${visibleCards.length}개`}>{visibleCards.length}</span>
        </nav>
        {sort === "library" && (
          <div className={styles.libraryBar} aria-label="보관함 종류">
            <button className={libraryView === "archive" ? styles.libraryActive : ""} onClick={() => setLibraryView("archive")} type="button">최근 읽은</button>
            <button className={libraryView === "in-progress" ? styles.libraryActive : ""} onClick={() => setLibraryView("in-progress")} type="button">읽는 중</button>
            <button className={libraryView === "bookmarked" ? styles.libraryActive : ""} onClick={() => setLibraryView("bookmarked")} type="button">북마크</button>
            <button className={libraryView === "offline" ? styles.libraryActive : ""} onClick={() => setLibraryView("offline")} type="button">오프라인 저장</button>
          </div>
        )}

        <section className={styles.list}>
          {!loading && visibleCards.length === 0 && (
            <div className={styles.empty}>
              {searchOpen && searchQuery.trim()
                ? "검색 결과가 없습니다."
                : sort === "library" && libraryView === "bookmarked"
                  ? <>저장한 작품이 없습니다.<br />작품 카드의 북마크 아이콘을 눌러보세요.</>
                  : sort === "library" && libraryView === "archive"
                    ? <>최근 읽은 작품이 없습니다.<br />작품을 열면 여기에 저장됩니다.</>
                    : sort === "library" && libraryView === "in-progress"
                      ? <>읽는 중인 작품이 없습니다.<br />작품을 읽기 시작하면 여기에 표시됩니다.</>
                    : sort === "library" && libraryView === "offline"
                      ? <>오프라인 저장한 작품이 없습니다.<br />카드의 점 메뉴에서 작품을 저장해보세요.</>
                  : isArchive ? <>아직 등록된 작품이 없습니다.<br />첫 작품을 추가해보세요.</> : <>🥺<br />추천이 없습니다... 하나 하고 가세요</>}
            </div>
          )}
          {visibleCards.slice(0, visibleWorkLimit).map(work => {
            const progress = readProgress[String(work.id)];
            const progressPercent = progress ? Math.round(progress.progress * 100) : 0;
            const cardSeriesWorks = isArchive && work.series_id
              ? works.filter(candidate => candidate.series_id === work.series_id)
              : [work];
            const isRoutedSnsdWork = isArchive && work.collection === "snsd";
            const allOfflineSaved = cardSeriesWorks.length > 0 && cardSeriesWorks.every(chapter => offlineSaved.has(chapter.id));
            const cardOfflineBusy = cardSeriesWorks.some(chapter => offlineBusy.has(chapter.id));
            const cardDownloadBusy = cardSeriesWorks.some(chapter => downloading.has(chapter.id));
            return (
            <article
              className={styles.card}
              key={work.id}
              onClick={event => {
                const target = event.target as HTMLElement;
                if (target.closest("button, a, input, textarea, label, [data-card-action]")) return;
                openWork(work);
              }}
              onPointerEnter={() => scheduleViewerPrefetch(work)}
              onPointerLeave={() => cancelViewerPrefetch(work.id)}
              onTouchStart={() => { void prefetchSnsdViewer(work); }}
            >
              <div className={styles.cardBody}>
                <div className={styles.postHeader}>
                  <button className={styles.authorButton} type="button" onClick={() => searchAuthor(work.author)} aria-label={`${work.author} 작가의 작품 검색`}>
                    <div className={styles.postHeaderLeft}>
                    <div className={styles.postAvatar}><img src={AVATAR_URL} alt="" width="32" height="32" /></div>
                    <div className={styles.postHeaderInfo}><strong>{work.author}</strong><span>{relativeDate(work.created_at)} · 독서합시다</span></div>
                    </div>
                  </button>
                  <div className={styles.moreWrapper}>
                    <button className={styles.moreButton} type="button" aria-label="더보기" aria-expanded={openMenu === work.id} onClick={() => setOpenMenu(current => current === work.id ? null : work.id)}><MoreIcon /></button>
                    {openMenu === work.id && (
                      <div className={styles.postDropdown}>
                        <button type="button" disabled={cardOfflineBusy} onClick={() => { setOpenMenu(null); void toggleOfflineSaved(work); }}>
                          {cardOfflineBusy ? "저장 중…" : allOfflineSaved ? "오프라인에서 제거" : "오프라인 저장"}
                        </button>
                        {isArchive && work.source_url && <a href={work.source_url} target="_blank" rel="noopener noreferrer" onClick={() => setOpenMenu(null)}>원본 링크 보기</a>}
                        {isArchive && work.series_id ? (
                          <button type="button" disabled={cardDownloadBusy} onClick={() => { setOpenMenu(null); void downloadSeries(work); }}>
                            <DownloadIcon />{cardDownloadBusy ? "파일 묶는 중…" : "파일 다운로드"}
                          </button>
                        ) : <a href={downloadUrl(work.id)} download={downloadFilename(work)} onClick={() => setOpenMenu(null)}><DownloadIcon />파일 다운로드</a>}
                        {Boolean(work.is_owner) && !isRoutedSnsdWork && <button type="button" onClick={() => beginEdit(work)}>수정</button>}
                        {Boolean(work.is_owner) && !isRoutedSnsdWork && <button
                          className={styles.deleteMenuItem}
                          type="button"
                          disabled={isArchive && Boolean(work.series_id) && !cardSeriesWorks.every(chapter => Boolean(chapter.is_owner))}
                          title={isArchive && work.series_id && !cardSeriesWorks.every(chapter => Boolean(chapter.is_owner)) ? "다른 작성자의 회차가 포함되어 있어 전체 삭제할 수 없습니다." : undefined}
                          onClick={() => void deleteWork(work)}
                        >{isArchive && work.series_id ? "시리즈 전체 삭제" : "삭제"}</button>}
                      </div>
                    )}
                  </div>
                </div>
                <div className={styles.postContent}>
                  <div className={styles.workTitleRow}>
                    <a className={styles.workTitle} href={`${isArchive ? "/archive/read" : "/snsd/read"}/${work.id}?from=${isArchive ? "archive" : "list"}`} target="_blank" rel="noopener noreferrer" onClick={event => { event.preventDefault(); openWork(work); }}>{work.display_title || work.title}</a>
                    {isArchive && work.series_id && work.series_work_count ? <span className={styles.seriesCount}>총 {work.series_work_count}화</span> : null}
                  </div>
                  {work.reason && (
                    <p className={styles.recommendation}>{work.reason}</p>
                  )}
                  <div className={styles.pairingTags} aria-label={`커플링: ${work.pairing}`}>
                    {isArchive && work.group_name && <button className={styles.pairingTag} type="button" onClick={() => searchPairing(work.group_name!)}>#{work.group_name}</button>}
                    {pairingTags(work.pairing).map((tag, index) => <button className={styles.pairingTag} type="button" onClick={() => searchPairing(tag)} key={`${tag}-${index}`}>#{tag}</button>)}
                  </div>
                  {!isArchive && progress && progressPercent > 0 && (
                    <div className={styles.readProgress} aria-label={`읽기 진행률 ${progressPercent}%`}>
                      <div className={styles.readProgressHeader}>
                        <span>{progressPercent >= 98 ? "완독" : `${progressPercent}% 읽음`}</span>
                        <button type="button" onClick={() => openWork(work, progressPercent >= 98)}>{progressPercent >= 98 ? "다시 읽기" : "이어 읽기"}</button>
                      </div>
                      <div className={styles.readProgressTrack}><span style={{ width: `${progressPercent}%` }} /></div>
                    </div>
                  )}
                </div>
                <div className={styles.actions}>
                  <div className={styles.actionsLeft}>
                    <button className={`${styles.voteButton} ${voted.has(work.id) ? styles.voted : ""}`} onClick={() => void toggleVote(work.id)} type="button" aria-label="좋아요"><HeartIcon filled={voted.has(work.id)} /><span>{work.score}</span></button>
                    <button className={styles.commentButton} onPointerEnter={() => scheduleCommentPrefetch(work)} onPointerDown={() => prefetchComments(work)} onFocus={() => prefetchComments(work)} onClick={() => void toggleComments(work.id)} type="button" aria-label="댓글"><CommentIcon /><span>{work.comment_count}</span></button>
                  </div>
                  <div className={styles.actionsRight}>
                    <button className={`${styles.iconButton} ${bookmarked.has(work.id) ? styles.bookmarked : ""}`} type="button" onClick={() => toggleBookmark(work.id)} aria-label="북마크"><BookmarkIcon filled={bookmarked.has(work.id)} /></button>
                    <button className={styles.iconButton} type="button" onClick={() => void shareWork(work)} aria-label="공유"><ShareIcon /></button>
                  </div>
                </div>
                {work.preview_comment && (
                  <button className={styles.reason} type="button" onPointerEnter={() => scheduleCommentPrefetch(work)} onPointerDown={() => prefetchComments(work)} onFocus={() => prefetchComments(work)} onClick={() => void toggleComments(work.id)}><img src={AVATAR_URL} alt="" width="24" height="24" /><span>{work.preview_comment}</span></button>
                )}
                {openComments === work.id && (
                  <div className={styles.comments} data-card-action>
                    {(comments[work.id] ?? []).map(comment => (
                      <SnsdCommentItem
                        comment={comment}
                        key={comment.id}
                        menuOpen={openCommentMenu === comment.id}
                        editing={editingComment === comment.id}
                        draft={editingComment === comment.id ? commentDraft : comment.content}
                        busy={commentBusy === comment.id}
                        onToggleMenu={() => setOpenCommentMenu(current => current === comment.id ? null : comment.id)}
                        onStartEdit={() => startCommentEdit(comment)}
                        onDraftChange={setCommentDraft}
                        onSaveEdit={() => void saveCommentEdit(work.id, comment.id)}
                        onCancelEdit={() => { setEditingComment(null); setCommentDraft(""); }}
                        onDelete={() => void deleteComment(work.id, comment.id)}
                      />
                    ))}
                    <div className={styles.commentForm}>
                      <div className={styles.commentInputHeader}><img src={AVATAR_URL} alt="" /><span>익명</span></div>
                      <textarea value={commentText[work.id] ?? ""} onChange={event => setCommentText(current => ({ ...current, [work.id]: event.target.value }))} placeholder="공감할래말래" rows={1} />
                      <div className={styles.commentFormRow}><button type="button" onClick={() => void submitComment(work.id)}>등록</button></div>
                    </div>
                  </div>
                )}
              </div>
            </article>
            );
          })}
          {visibleCards.length > visibleWorkLimit && (
            <button className={styles.loadMoreButton} type="button" onClick={() => setVisibleWorkLimit(current => current + 40)}>
              작품 더 보기 ({visibleCards.length - visibleWorkLimit})
            </button>
          )}
        </section>
      </main>
      {openMenu !== null && <button className={styles.menuBackdrop} type="button" aria-label="메뉴 닫기" onClick={() => setOpenMenu(null)} />}
      {helpOpen && (
        <div className={styles.modalOverlay} role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setHelpOpen(false); }}>
          <div className={`${styles.modalBox} ${styles.helpModal}`} role="dialog" aria-modal="true" aria-labelledby="snsd-help-title">
            <div className={styles.modalHeader}><h2 id="snsd-help-title">{isArchive ? "Archive 사용법" : "SNSDFF 사용법"}</h2><button type="button" onClick={() => setHelpOpen(false)} aria-label="닫기">×</button></div>
            <div className={styles.helpContent}>
              <section className={styles.helpSection}>
                <h3>대시보드</h3>
                <p><strong>작품 올리기</strong><span>{isArchive ? "본문을 직접 입력하거나 포스타입 작품·시리즈 링크에서 가져올 수 있습니다. 시리즈 링크는 ‘가져오기’를 눌러 회차 목록을 불러온 뒤 필요한 회차만 선택하세요. 유료 회차는 자동으로 가져올 수 없으니 선택 목록에서 제외하고, 원문을 직접 입력란에 붙여넣어 따로 추가하세요. 직접 입력은 굵게·기울임과 붙여넣은 원문 서식을 유지합니다." : "TXT 파일은 여러 개를 한 번에 선택하거나 끌어놓아 합칠 수 있어요. 처음에는 파일명순으로 정렬되며, 목록을 드래그하거나 화살표로 순서를 바꾼 뒤 제출하세요. 합계 5MB까지 가능하고 설명은 선택입니다."}</span></p>
                {isArchive && <p><strong>검색</strong><span>오른쪽 위 돋보기에서 제목, 작가, 그룹명, 커플링, 시리즈명으로 작품을 찾을 수 있습니다.</span></p>}
                {isArchive && <p><strong>시리즈</strong><span>시리즈 회차는 대시보드에서 한 카드로 묶여 총 회차 수가 표시됩니다. 카드를 열면 작품을 읽고 회차를 이동할 수 있습니다.</span></p>}
                {isArchive && <p><strong>원본 링크</strong><span>원본 링크가 등록된 작품은 카드의 점 메뉴에서 ‘원본 링크 보기’를 눌러 포스타입 페이지를 열 수 있습니다.</span></p>}
                <p><strong>작품 읽기</strong><span>작품 카드를 누르면 뷰어가 열립니다. 커플링 태그를 누르면 같은 태그의 작품을 볼 수 있습니다.</span></p>
                <p><strong>보관함</strong><span>최근 읽은 작품, 읽는 중인 작품, 북마크한 작품, 오프라인 저장한 작품을 보관함에서 확인하세요.</span></p>
                <p><strong>댓글</strong><span>댓글 아이콘이나 댓글 미리보기를 누르면 댓글을 확인하고 작성할 수 있습니다. 내가 쓴 댓글은 점 메뉴에서 수정하거나 삭제할 수 있습니다.</span></p>
                <p><strong>파일 다운로드</strong><span>{isArchive ? "시리즈 카드의 점 메뉴에서 모든 회차를 하나의 TXT 파일로 저장하세요. 단편 카드는 해당 작품만 저장합니다." : "작품 카드의 점 메뉴에서 TXT 파일을 기기에 저장하세요."}</span></p>
                <p><strong>오프라인 저장</strong><span>{isArchive ? "시리즈 카드에서 저장하면 모든 회차를, 단편 카드에서는 해당 작품을 내려받습니다. 보관함의 오프라인 저장에서 인터넷 없이 읽을 수 있습니다." : "작품 카드의 점 메뉴에서 ‘오프라인 저장’을 누르세요. 인터넷이 없어도 보관함의 오프라인 저장 목록에서 읽을 수 있습니다."}</span></p>
                <div className={styles.helpHowTo}>
                  <strong>홈 화면에 추가</strong>
                  <span className={styles.helpHowToIntro}>오프라인 저장한 작품을 인터넷 없이 읽고 싶다면 {isArchive ? "Archive" : "SNSDFF"}를 홈 화면에 추가하세요. 앱을 따로 설치하는 것이 아니라 바로가기를 만드는 기능입니다.</span>
                  <ol className={styles.helpSteps}>
                    <li><strong>iPhone</strong><span>Safari에서 {isArchive ? "Archive" : "SNSDFF"}를 열고 공유 버튼 → ‘홈 화면에 추가’ → ‘추가’를 누르세요.</span></li>
                    <li><strong>Android</strong><span>Chrome에서 {isArchive ? "Archive" : "SNSDFF"}를 열고 ⋮ 메뉴 → ‘홈 화면에 추가’ 또는 ‘앱 설치’ → ‘추가’를 누르세요.</span></li>
                  </ol>
                  <span className={styles.helpHowToNote}>작품을 먼저 오프라인 저장해야 인터넷 없이 읽을 수 있습니다.</span>
                </div>
              </section>
              <section className={styles.helpSection}>
                <h3>뷰어</h3>
                <p><strong>{isArchive ? "회차 이동" : "목차"}</strong><span>{isArchive ? "스크롤을 위로 올리면 나타나는 화면 아래 회차 바의 ‘이전’·‘다음’으로 이동하세요. 가운데 회차 표시를 누르면 회차 목록이 열리고, 목록을 아래로 쓸어내리면 닫힙니다." : "뷰어 오른쪽 위의 햄버거 버튼을 누르세요. 목차 항목을 눌러 해당 위치로 이동할 수 있습니다. 아래 ‘목차 수정하기’를 누른 뒤 항목의 ‘수정’을 선택하고, 본문에서 새 위치와 제목이 될 부분을 드래그한 다음 ‘수정 완료’를 누르면 함께 반영됩니다. 목차가 없으면 ‘목차 추가하기’로 본문에서 제목을 선택해 추가하세요. 수정 사항은 공용 목차에 반영됩니다."}</span></p>
                <p><strong>이어 읽기</strong><span>{isArchive ? "작품을 다시 열면 마지막으로 읽던 회차와 위치에서 이어집니다." : "읽던 작품 카드에서 ‘이어 읽기’를 누르면 마지막으로 읽던 위치에서 시작합니다."}</span></p>
                <p><strong>검색과 글자 크기</strong><span>{isArchive ? "돋보기는 현재 회차 본문을 검색합니다. 검색어를 입력한 뒤 Enter를 누르거나 키보드를 닫으면 검색되고, 화살표로 결과를 이동할 수 있습니다. 오른쪽 위 글자 크기 버튼으로 본문 크기를 조절하세요." : "뷰어 오른쪽 위에서 본문을 검색하거나 글자 크기를 바꿀 수 있습니다."}</span></p>
              </section>
            </div>
          </div>
        </div>
      )}
      {editing && (
        <div className={styles.modalOverlay} role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setEditing(null); }}>
          <div className={styles.modalBox} role="dialog" aria-modal="true" aria-labelledby="edit-work-title">
            <div className={styles.modalHeader}><h2 id="edit-work-title">게시글 수정</h2><button type="button" onClick={() => setEditing(null)} aria-label="닫기">×</button></div>
            <div className={styles.modalBody}>
              <label>제목<input value={editDraft.title} onChange={event => setEditDraft(current => ({ ...current, title: event.target.value }))} maxLength={120} /></label>
              <label>작가<input value={editDraft.author} onChange={event => setEditDraft(current => ({ ...current, author: event.target.value }))} maxLength={80} /></label>
              {isArchive && <label>그룹명<input value={editDraft.groupName} onChange={event => setEditDraft(current => ({ ...current, groupName: event.target.value }))} maxLength={80} /></label>}
              {isArchive && <label>원본 링크<input value={editDraft.sourceUrl} onChange={event => setEditDraft(current => ({ ...current, sourceUrl: event.target.value }))} maxLength={2000} placeholder="선택" /></label>}
              <label>커플링<input value={editDraft.pairing} onChange={event => setEditDraft(current => ({ ...current, pairing: event.target.value }))} maxLength={80} /></label>
              <label>설명 (선택)<textarea value={editDraft.reason} onChange={event => setEditDraft(current => ({ ...current, reason: event.target.value }))} rows={3} maxLength={1000} /></label>
            </div>
            <div className={styles.modalFooter}><button type="button" className={styles.cancelButton} onClick={() => setEditing(null)}>취소</button><button type="button" className={styles.confirmButton} disabled={savingEdit} onClick={() => void saveEdit()}>{savingEdit ? "저장 중…" : "수정하기"}</button></div>
          </div>
        </div>
      )}
      <div className={`${styles.toast} ${toast ? styles.toastVisible : ""}`}>{toast}</div>
    </div>
  );
}
