import iconv from "iconv-lite";
import { acquire, connect, type BrowserContext, type BrowserContextOptions, type BrowserWorker } from "@cloudflare/playwright";
import { countSnsdChapters } from "../../../src/lib/snsd-chapters";

interface Env {
  tagspark_snsd: D1Database;
  POSTYPE_AUTH_STATE: KVNamespace;
  FILES: R2Bucket;
  ALLOWED_ORIGIN: string;
  SNSD_MAINTENANCE_TOKEN?: string;
  BROWSER: BrowserWorker;
}

const MAX_FILE_SIZE = 5 * 1024 * 1024;
const POSTYPE_AUTH_STATE_KEY = "postype-state";
const POSTYPE_BROWSER_SESSION_KEY = "postype-browser-session";
const POSTYPE_BROWSER_SESSION_TTL_SECONDS = 90;
const POSTYPE_BROWSER_KEEP_ALIVE_MS = 120_000;
const POSTYPE_PREVIEW_CACHE_TTL_SECONDS = 300;

let postypeBrowserSessionId = "";
let postypeBrowserSessionPromise: Promise<string> | null = null;

type PostypeStorageState = Exclude<NonNullable<BrowserContextOptions["storageState"]>, string>;

function isPostypeHost(host: string) {
  const normalized = host.replace(/^\./, "").toLowerCase();
  return normalized === "postype.com" || normalized.endsWith(".postype.com");
}

function filterPostypeStorageState(state: PostypeStorageState): PostypeStorageState {
  return {
    cookies: state.cookies.filter(cookie => isPostypeHost(cookie.domain)),
    origins: state.origins.filter(origin => {
      try { return isPostypeHost(new URL(origin.origin).hostname); }
      catch { return false; }
    }),
  };
}

async function loadPostypeStorageState(env: Env): Promise<PostypeStorageState> {
  const savedState = await env.POSTYPE_AUTH_STATE.get(POSTYPE_AUTH_STATE_KEY);
  if (!savedState) throw new Error("포스타입 로그인 상태가 연결되지 않았어요. 로그인 상태를 KV에 저장해주세요.");
  try {
    return filterPostypeStorageState(JSON.parse(savedState) as PostypeStorageState);
  } catch {
    throw new Error("포스타입 로그인 상태를 읽지 못했어요. KV의 로그인 상태를 다시 저장해주세요.");
  }
}

function bytesEqual(left: Uint8Array, right: Uint8Array) {
  if (left.byteLength !== right.byteLength) return false;
  return left.every((value, index) => value === right[index]);
}

function decodeUploadedText(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);

  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: iconv.decode(bytes, "utf16-le"), encoding: "utf-16le" };
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: iconv.decode(bytes, "utf16-be"), encoding: "utf-16be" };
  }

  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "utf-8" };
  } catch {
    const text = iconv.decode(bytes, "cp949");
    const roundTrip = new Uint8Array(iconv.encode(text, "cp949"));
    if (bytesEqual(bytes, roundTrip)) return { text, encoding: "cp949" };
    throw new Error("unsupported-encoding");
  }
}

function corsHeaders(request: Request, env: Env) {
  const origin = request.headers.get("Origin") ?? "";
  const allowed = env.ALLOWED_ORIGIN.split(",").map(value => value.trim()).filter(Boolean);
  return {
    "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : allowed[0] ?? "",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Expose-Headers": "X-Content-Format",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function json(request: Request, env: Env, body: unknown, status = 200) {
  return Response.json(body, { status, headers: corsHeaders(request, env) });
}

function cleanText(value: FormDataEntryValue | null, maxLength: number) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function parseId(value: string) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function decodeHtml(value: string) {
  return value.replace(/&(#x[\da-f]+|#\d+|nbsp|amp|lt|gt|quot|apos);/gi, (entity, code: string) => {
    const named: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    if (code[0] !== "#") return named[code.toLowerCase()] ?? entity;
    const point = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
  });
}

function extractBalancedElement(html: string, tag: string, openingIndex: number) {
  const openingEnd = html.indexOf(">", openingIndex);
  if (openingEnd < 0) return "";
  let depth = 1;
  const token = new RegExp(`<\\/?${tag}\\b[^>]*>`, "gi");
  token.lastIndex = openingEnd + 1;
  let match: RegExpExecArray | null;
  while ((match = token.exec(html))) {
    if (match[0].startsWith("</")) depth -= 1;
    else if (!/\/>$/.test(match[0])) depth += 1;
    if (depth === 0) return html.slice(openingEnd + 1, match.index);
  }
  return "";
}

function extractPostypeBodyHtml(html: string) {
  const safeHtml = html
    .replace(/<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<section\b(?=[^>]*\bclass=["'][^"']*\bpay-support\b[^"']*["'])[^>]*>[\s\S]*?<\/section>/gi, "")
    .replace(/<div\b(?=[^>]*\bid=["']paid_product_list["'])[^>]*>[\s\S]*?<\/div>/gi, "");
  const contentClasses = /(?:post[-_]?content|post__content|post-body|article-body|content-body|fr-view|ql-editor)/i;
  const openingTags = /<(div|section)\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = openingTags.exec(safeHtml))) {
    if (contentClasses.test(match[0])) {
      const content = extractBalancedElement(safeHtml, match[1], match.index);
      if (content.trim()) return content;
    }
  }
  const article = safeHtml.match(/<article\b[^>]*>/i);
  if (article?.index !== undefined) {
    const content = extractBalancedElement(safeHtml, "article", article.index);
    if (content.trim()) return content;
  }

  for (const key of ["postContent", "contentBody", "body", "content"]) {
    const serializedContent = new RegExp(`"${key}"\\s*:\\s*("(?:\\\\.|[^"\\\\])*")`, "gi");
    while ((match = serializedContent.exec(html))) {
      try {
        const value = JSON.parse(match[1]) as string;
        if (/<\/?(?:p|br|strong|b|em|i|div)\b/i.test(value)) return value;
      } catch { /* Try the next occurrence of this field. */ }
    }
  }
  return "";
}

function postypeHtmlToViewerHtml(html: string) {
  const article = extractPostypeBodyHtml(html);
  if (!article) return "";
  return article
    .replace(/<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<section\b(?=[^>]*\bclass=["'][^"']*\bpay-support\b[^"']*["'])[^>]*>[\s\S]*?<\/section>/gi, "")
    .replace(/<div\b(?=[^>]*\bid=["']paid_product_list["'])[^>]*>[\s\S]*?<\/div>/gi, "")
    .replace(/<\/p\s*>\s*<p\b/gi, "</p>\n\n<p")
    .trim();
}

function postypeHtmlToPlainText(html: string) {
  return decodeHtml(html
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<\/(?:p|div|section|article|h[1-6]|li|blockquote)\s*>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\n[\t ]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim());
}

function getPostypeMeta(html: string, key: string) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = html.match(new RegExp(`<meta\\b(?=[^>]*(?:property|name)=["']${escaped}["'])[^>]*content=["']([^"']*)["'][^>]*>`, "i"))
    ?? html.match(new RegExp(`<meta\\b[^>]*content=["']([^"']*)["'][^>]*(?:property|name)=["']${escaped}["'][^>]*>`, "i"));
  return match ? decodeHtml(match[1]) : "";
}

function getPostypeJsonLd(html: string) {
  for (const match of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(match[1]) as Record<string, unknown> | Array<Record<string, unknown>>;
      const entries = Array.isArray(parsed) ? parsed : Array.isArray(parsed["@graph"]) ? parsed["@graph"] as Array<Record<string, unknown>> : [parsed];
      const article = entries.find(entry => {
        const type = entry["@type"];
        return type === "BlogPosting" || (Array.isArray(type) && type.includes("BlogPosting"));
      });
      if (article) return article;
    } catch { /* Ignore malformed structured metadata. */ }
  }
  return null;
}

function getPostypeTitleHeader(html: string) {
  const opening = html.match(/<([a-z][\w:-]*)\b[^>]*data-sentry-component=["']TitleHeaderContainer["'][^>]*>/i);
  return opening?.index === undefined ? "" : extractBalancedElement(html, opening[1], opening.index);
}

function getPostypeHeading(html: string, tag: "h1") {
  const header = getPostypeTitleHeader(html);
  const match = header.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return match ? decodeHtml(match[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : "";
}

function getPostypeAuthor(html: string) {
  const article = getPostypeJsonLd(html);
  const author = article?.author;
  const structuredAuthor = Array.isArray(author) ? author[0] : author;
  if (typeof structuredAuthor === "string" && structuredAuthor.trim()) return structuredAuthor.trim();
  if (structuredAuthor && typeof structuredAuthor === "object" && "name" in structuredAuthor) {
    const name = String((structuredAuthor as { name?: unknown }).name ?? "").trim();
    if (name) return name;
  }
  const relAuthor = html.match(/<a\b[^>]*rel=["'][^"']*\bauthor\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i);
  return decodeHtml(relAuthor?.[1].replace(/<[^>]+>/g, " ") ?? "").replace(/\s+/g, " ").trim();
}

function getPostypeTitle(html: string) {
  const structuredTitle = getPostypeJsonLd(html)?.headline;
  return getPostypeHeading(html, "h1")
    || (typeof structuredTitle === "string" ? structuredTitle.trim() : "")
    || getPostypeMeta(html, "og:title").replace(/\s*[|·-]\s*포스타입.*$/i, "");
}

function getPostypeSeriesTitle(html: string) {
  const mainOpening = html.match(/<main\b(?=[^>]*\bid=["']main["'])[^>]*>/i);
  const mainHtml = mainOpening?.index === undefined
    ? html
    : extractBalancedElement(html, "main", mainOpening.index);
  const heading = mainHtml.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  const headingText = heading
    ? decodeHtml(heading.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim()
    : "";
  if (headingText) return headingText;

  const metaTitle = getPostypeMeta(html, "og:title")
    || decodeHtml(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  const siteName = getPostypeMeta(html, "og:site_name");
  if (siteName) {
    const escapedSiteName = siteName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return metaTitle.replace(new RegExp(`\\s*[:|·-]\\s*${escapedSiteName}$`, "i"), "").trim();
  }
  return metaTitle.replace(/\s*[|·-]\s*포스타입.*$/i, "").trim();
}

function getPostypeSeriesAuthor(html: string) {
  const mainOpening = html.match(/<main\b(?=[^>]*\bid=["']main["'])[^>]*>/i);
  const mainHtml = mainOpening?.index === undefined
    ? html
    : extractBalancedElement(html, "main", mainOpening.index);
  const heading = mainHtml.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/i);
  if (!heading || heading.index === undefined) return "";
  const afterHeading = mainHtml.slice(heading.index + heading[0].length);
  const authorRow = afterHeading.match(/\s*(<div\b[^>]*>)/i)?.[1];
  if (!authorRow) return "";
  const rowOpeningIndex = afterHeading.indexOf(authorRow);
  const rowHtml = extractBalancedElement(afterHeading, "div", rowOpeningIndex);
  const name = rowHtml.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1];
  return name ? decodeHtml(name.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : "";
}

function extractPostypeChannelTags(html: string, username: string) {
  const escapedUsername = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const queryKey = new RegExp(`queryKey.{0,16}CHANNEL.{0,16}NAME.{0,16}${escapedUsername}.{0,16}INFO`, "i").exec(html);
  if (!queryKey || queryKey.index === undefined) return [] as string[];
  const tagsIndex = html.lastIndexOf("tags", queryKey.index);
  const arrayStart = html.indexOf("[", tagsIndex);
  if (tagsIndex < 0 || arrayStart < 0 || arrayStart - tagsIndex > 16) return [] as string[];
  const arrayEnd = html.indexOf("]", arrayStart);
  if (arrayEnd < 0) return [] as string[];
  try {
    const tags = JSON.parse(html.slice(arrayStart, arrayEnd + 1).replace(/\\+"/g, '"')) as unknown;
    return Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string") : [];
  } catch {
    return [];
  }
}

function isPostypeJavaScriptShell(html: string) {
  const title = getPostypeMeta(html, "og:title")
    || html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]
    || "";
  return /^\s*JavaScript is disabled\s*$/i.test(decodeHtml(title).trim());
}

const POSTYPE_UNREADABLE_MESSAGE = "포스타입 페이지에서 작품 정보를 읽지 못했어요. 공개 링크인지 확인하거나 TXT 파일을 직접 업로드해주세요.";
const POSTYPE_LOGIN_EXPIRED_MESSAGE = "포스타입 로그인 세션이 만료됐어요. 로그인 상태를 다시 저장한 뒤 가져와주세요. 이번 작품은 저장되지 않았습니다.";
const POSTYPE_BODY_UNAVAILABLE_MESSAGE = "포스타입 본문을 불러오지 못했어요. 페이지가 늦게 로드되거나 자동 접근을 제한했을 수 있습니다. 잠시 후 다시 시도해주세요. 본문이 확인되지 않아 저장하지 않았습니다.";

function isPostypeLoginPage(html: string, finalUrl: string) {
  const pathname = new URL(finalUrl).pathname;
  const loginPath = /^\/(?:login|signin|sign-in|auth)(?:\/|$)/i.test(pathname);
  const passwordInput = /<input\b[^>]*\btype\s*=\s*(?:"password"|'password'|password\b)[^>]*>/i.test(html);
  return loginPath || passwordInput;
}

function extractPostypeTags(html: string) {
  const tags = new Set<string>();
  for (const value of [getPostypeMeta(html, "keywords"), getPostypeMeta(html, "article:tag")]) {
    value.split(/[,，|]/).map(tag => decodeHtml(tag).trim().replace(/^#/, "")).filter(Boolean).forEach(tag => tags.add(tag));
  }
  const structuredKeywords = getPostypeJsonLd(html)?.keywords;
  if (typeof structuredKeywords === "string") {
    structuredKeywords.split(/[,，|]/).map(tag => decodeHtml(tag).trim().replace(/^#/, "")).filter(Boolean).forEach(tag => tags.add(tag));
  }
  const tagSection = html.match(/<(?:h[1-6]|strong|b)[^>]*>\s*(?:태그|tags?)\s*<\/(?:h[1-6]|strong|b)>[\s\S]{0,5000}/i)?.[0] ?? "";
  for (const match of tagSection.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) {
    const label = decodeHtml(match[1].replace(/<[^>]+>/g, "")).trim().replace(/^#/, "");
    if (label && label.length <= 60) tags.add(label);
  }
  return [...tags].slice(0, 30);
}

function inferArchiveFields(tags: string[]) {
  const groupAliases = new Map([
    ["소녀시대", "소녀시대"], ["girls' generation", "소녀시대"], ["girls generation", "소녀시대"], ["snsd", "소녀시대"],
  ]);
  const groupName = tags.map(tag => groupAliases.get(tag.toLocaleLowerCase())).find(Boolean) ?? "";
  const pairing = tags.find(tag => !groupAliases.has(tag.toLocaleLowerCase())) ?? "";
  return { groupName, pairing };
}

function canonicalPostypeUrl(value: string) {
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" || !/(^|\.)postype\.com$/i.test(parsed.hostname)) throw new Error("포스타입 링크만 가져올 수 있습니다.");
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/$/, "");
  return parsed.toString();
}

async function insertArchiveWorkAtOrder(
  env: Env,
  seriesId: number | null,
  requestedOrder: number | null,
  insertStatement: D1PreparedStatement,
  shiftExisting = false,
) {
  const statements: D1PreparedStatement[] = [];
  if (shiftExisting && seriesId && requestedOrder) {
    const row = await env.tagspark_snsd.prepare("SELECT MAX(series_order) AS max_order FROM works WHERE series_id = ?")
      .bind(seriesId).first<{ max_order: number | null }>();
    const maxOrder = Number(row?.max_order ?? 0);
    if (maxOrder >= requestedOrder) {
      const offset = maxOrder + 1;
      statements.push(env.tagspark_snsd.prepare("UPDATE works SET series_order = series_order + ? WHERE series_id = ? AND series_order >= ?")
        .bind(offset, seriesId, requestedOrder));
      statements.push(env.tagspark_snsd.prepare("UPDATE works SET series_order = series_order - ? + 1 WHERE series_id = ? AND series_order >= ?")
        .bind(offset, seriesId, requestedOrder + offset));
    }
  }
  statements.push(insertStatement);
  const results = await env.tagspark_snsd.batch(statements);
  return results[results.length - 1];
}

async function fetchPostype(url: string | URL, init: RequestInit = {}) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetch(url, { ...init, signal: controller.signal, redirect: "follow" });
      if (![408, 429, 500, 502, 503, 504].includes(response.status) || attempt === 2) return response;
      const retryAfter = Number(response.headers.get("Retry-After"));
      const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 3000) : 250 * (2 ** attempt);
      await new Promise(resolve => setTimeout(resolve, delay));
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 250 * (2 ** attempt)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("포스타입 응답이 지연되고 있습니다.");
}

async function acquirePostypeBrowserSession(env: Env) {
  if (!postypeBrowserSessionPromise) {
    postypeBrowserSessionPromise = (async () => {
      const { sessionId } = await acquire(env.BROWSER, { keep_alive: POSTYPE_BROWSER_KEEP_ALIVE_MS });
      postypeBrowserSessionId = sessionId;
      await env.POSTYPE_AUTH_STATE.put(POSTYPE_BROWSER_SESSION_KEY, sessionId, { expirationTtl: POSTYPE_BROWSER_SESSION_TTL_SECONDS });
      return sessionId;
    })().finally(() => {
      postypeBrowserSessionPromise = null;
    });
  }
  return postypeBrowserSessionPromise;
}

async function connectPostypeBrowser(env: Env) {
  const cachedSessionId = postypeBrowserSessionId || await env.POSTYPE_AUTH_STATE.get(POSTYPE_BROWSER_SESSION_KEY);
  if (cachedSessionId) {
    try {
      const browser = await connect(env.BROWSER, cachedSessionId);
      postypeBrowserSessionId = cachedSessionId;
      await env.POSTYPE_AUTH_STATE.put(POSTYPE_BROWSER_SESSION_KEY, cachedSessionId, { expirationTtl: POSTYPE_BROWSER_SESSION_TTL_SECONDS });
      return browser;
    } catch {
      if (postypeBrowserSessionId === cachedSessionId) postypeBrowserSessionId = "";
      await env.POSTYPE_AUTH_STATE.delete(POSTYPE_BROWSER_SESSION_KEY);
    }
  }

  const sessionId = await acquirePostypeBrowserSession(env);
  try {
    return await connect(env.BROWSER, sessionId);
  } catch (error) {
    if (postypeBrowserSessionId === sessionId) postypeBrowserSessionId = "";
    await env.POSTYPE_AUTH_STATE.delete(POSTYPE_BROWSER_SESSION_KEY);
    throw error;
  }
}

async function fetchRenderedPostypePage(url: string | URL, env: Env) {
  const storageState = await loadPostypeStorageState(env);
  const browser = await connectPostypeBrowser(env);
  let context: BrowserContext | null = null;
  try {
    context = await browser.newContext({ storageState });
    const page = await context.newPage();
    await page.route("**/*", route => {
      const resourceType = route.request().resourceType();
      return ["image", "font", "media"].includes(resourceType) ? route.abort() : route.continue();
    });
    const response = await page.goto(String(url), { waitUntil: "domcontentloaded", timeout: 45_000 });
    if (response && response.status() >= 400) {
      throw new Error(`브라우저로 원문 페이지를 불러오지 못했습니다. (${response.status()}) 잠시 후 다시 시도해주세요.`);
    }
    const targetSelector = new URL(url).pathname.includes("/series/")
      ? "[data-sentry-component='SeriesPostList']"
      : "#post-content";
    if (targetSelector === "#post-content") {
      await page.waitForFunction(() => {
        const content = document.querySelector("#post-content");
        return Boolean(content?.textContent?.trim());
      }, undefined, { timeout: 12_000 }).catch(() => {});
    } else {
      await page.locator(targetSelector).first().waitFor({ state: "attached", timeout: 8_000 }).catch(() => {});
    }

    const html = await page.content();
    const finalUrl = page.url();
    if (!/<html\b/i.test(html)) throw new Error("원문 페이지를 불러오지 못했어요. 잠시 후 다시 시도해주세요.");
    if (isPostypeLoginPage(html, finalUrl)) throw new Error(POSTYPE_LOGIN_EXPIRED_MESSAGE);

    const updatedState = filterPostypeStorageState(await context.storageState({ indexedDB: true }));
    if (JSON.stringify(updatedState) !== JSON.stringify(storageState)) {
      await env.POSTYPE_AUTH_STATE.put(POSTYPE_AUTH_STATE_KEY, JSON.stringify(updatedState));
    }
    return { html, finalUrl };
  } finally {
    if (context) await context.close().catch(() => {});
    await browser.close();
  }
}

async function readPostypeText(response: Response, maxBytes = 12 * 1024 * 1024, timeoutMs = 12_000) {
  const contentLength = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) throw new Error("포스타입 응답이 너무 큽니다.");
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let totalBytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    while (true) {
      const result = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void reader.cancel();
            reject(new Error("포스타입 응답 본문을 읽는 시간이 초과됐습니다."));
          }, timeoutMs);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (result.done) break;
      totalBytes += result.value.byteLength;
      if (totalBytes > maxBytes) throw new Error("포스타입 응답이 너무 큽니다.");
      chunks.push(decoder.decode(result.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    reader.releaseLock();
  }
}

async function listPostypeSeriesPosts(seriesId: string, username: string) {
  const size = 100;
  const posts = new Map<string, string>();
  for (let page = 0; page < 50; page += 1) {
    const apiUrl = new URL(`/api/v1/series/${seriesId}/posts`, "https://api.postype.com");
    apiUrl.searchParams.append("sort", "publishedAt,asc");
    apiUrl.searchParams.append("sort", "createdAt,asc");
    apiUrl.searchParams.set("page", String(page));
    apiUrl.searchParams.set("size", String(size));
    const response = await fetchPostype(apiUrl, { headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json", "postype-lang": "ko" } });
    if (!response.ok) throw new Error(`시리즈 회차 목록을 불러오지 못했습니다. (${response.status})`);
    const data = JSON.parse(await readPostypeText(response, 2 * 1024 * 1024)) as { content?: Array<Record<string, unknown>>; totalPages?: number; last?: boolean; page?: { totalPages?: number; last?: boolean } };
    const items = data.content ?? [];
    for (const entry of items) {
      const feed = (entry.feedItem && typeof entry.feedItem === "object" ? entry.feedItem : entry) as Record<string, unknown>;
      const post = (feed.post && typeof feed.post === "object" ? feed.post : {}) as Record<string, unknown>;
      const candidateUrl = String(feed.url ?? feed.postUrl ?? post.url ?? "");
      const postId = String(feed.postId ?? post.id ?? entry.postId ?? "");
      const url = candidateUrl.startsWith("https://") ? canonicalPostypeUrl(candidateUrl) : postId ? canonicalPostypeUrl(`https://www.postype.com/@${username}/post/${postId}`) : "";
      if (url && /^\/@[^/]+\/post\/\d+$/.test(new URL(url).pathname)) posts.set(url, String(post.title ?? feed.title ?? entry.title ?? ""));
    }
    const totalPages = data.totalPages ?? data.page?.totalPages;
    const isLast = data.last ?? data.page?.last;
    if (isLast === true || (Number.isInteger(totalPages) && page + 1 >= Number(totalPages)) || items.length < size) return [...posts].map(([url, title]) => ({ url, title }));
  }
  throw new Error("시리즈가 너무 커서 회차 목록을 한 번에 확인하지 못했습니다. 나눠서 가져와주세요.");
}

function extractPostypeSeriesPosts(html: string, username: string) {
  const component = html.match(/<([a-z][\w:-]*)\b[^>]*data-sentry-component=["']SeriesPostList["'][^>]*>/i);
  if (component?.index === undefined) return [];
  const section = extractBalancedElement(html, component[1], component.index);
  const posts = new Map<string, string>();
  for (const match of section.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    try {
      const url = canonicalPostypeUrl(new URL(decodeHtml(match[1]), "https://www.postype.com").toString());
      const path = new URL(url).pathname;
      if (!new RegExp(`^/@${username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/post/\\d+$`).test(path)) continue;
      const title = decodeHtml(match[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
      if (title && !/^(첫 화 보기|이어 보기)$/.test(title)) posts.set(url, title);
    } catch { /* Ignore non-Postype links. */ }
  }
  return [...posts].map(([url, title]) => ({ url, title }));
}

async function previewPostype(request: Request, env: Env) {
  const body = await request.json<{ url?: string }>();
  let source: URL;
  try {
    source = new URL(body.url ?? "");
    if (source.protocol !== "https:" || !/(^|\.)postype\.com$/i.test(source.hostname) || !/^\/@[^/]+\/(?:post|series)\/\d+/.test(source.pathname)) throw new Error("invalid");
  } catch {
    return json(request, env, { error: "포스타입 작품 또는 시리즈 링크를 입력해주세요." }, 400);
  }
  const canonicalUrl = canonicalPostypeUrl(source.toString());
  const cacheKey = `postype-preview:${source.pathname}`;
  const cachedPreview = await env.POSTYPE_AUTH_STATE.get(cacheKey);
  if (cachedPreview) {
    try {
      return json(request, env, JSON.parse(cachedPreview));
    } catch {
      await env.POSTYPE_AUTH_STATE.delete(cacheKey);
    }
  }

  let html: string;
  let finalUrl: string;
  try {
    ({ html, finalUrl } = await fetchRenderedPostypePage(canonicalUrl, env));
  } catch (error) {
    return json(request, env, { error: error instanceof Error ? error.message : "브라우저로 원문 페이지를 불러오지 못했습니다." }, 502);
  }
  if (!/(^|\.)postype\.com$/i.test(new URL(finalUrl).hostname)) return json(request, env, { error: "포스타입이 아닌 주소로 이동해 가져오기를 중단했습니다." }, 400);
  const isSeries = source.pathname.includes("/series/");
  if (!isSeries && isPostypeJavaScriptShell(html)) return json(request, env, { error: POSTYPE_UNREADABLE_MESSAGE }, 422);
  if (!isSeries) {
    const content = postypeHtmlToViewerHtml(html);
    if (!postypeHtmlToPlainText(content).trim()) return json(request, env, { error: POSTYPE_BODY_UNAVAILABLE_MESSAGE }, 422);
  }
  if (isSeries) {
    const username = source.pathname.split("/")[1].slice(1);
    const seriesId = source.pathname.match(/\/series\/(\d+)/)?.[1] ?? "";
    const pagePosts = extractPostypeSeriesPosts(html, username);
    let posts: Array<{ url: string; title: string }>;
    try {
      const apiPosts = await listPostypeSeriesPosts(seriesId, username);
      posts = apiPosts.length ? apiPosts : pagePosts.reverse();
    } catch {
      posts = pagePosts.reverse();
    }
    if (!posts.length) return json(request, env, { error: "시리즈의 첫 회차를 찾지 못했어요. 공개된 시리즈인지 확인해주세요." }, 422);
    const seriesTitle = getPostypeSeriesTitle(html);
    if (!seriesTitle) return json(request, env, { error: "시리즈 이름을 읽지 못했어요. 시리즈 페이지를 확인해주세요." }, 422);

    const tags = [...new Set([...extractPostypeTags(html), ...extractPostypeChannelTags(html, username)])];
    const inferred = inferArchiveFields(tags);
    const preview = {
      kind: "series",
      title: seriesTitle,
      author: getPostypeSeriesAuthor(html) || getPostypeAuthor(html) || username,
      tags,
      ...inferred,
      posts,
    };
    await env.POSTYPE_AUTH_STATE.put(cacheKey, JSON.stringify(preview), { expirationTtl: POSTYPE_PREVIEW_CACHE_TTL_SECONDS });
    return json(request, env, preview);
  }

  const title = getPostypeTitle(html);
  const tags = extractPostypeTags(html);
  const inferred = inferArchiveFields(tags);
  const preview = { kind: "post", title, author: getPostypeAuthor(html) || getPostypeMeta(html, "article:author") || source.pathname.match(/^\/@([^/]+)/)?.[1] || "", tags, ...inferred, sourceUrl: canonicalPostypeUrl(finalUrl) };
  await env.POSTYPE_AUTH_STATE.put(cacheKey, JSON.stringify(preview), { expirationTtl: POSTYPE_PREVIEW_CACHE_TTL_SECONDS });
  return json(request, env, preview);
}

async function importPostypeSeries(request: Request, env: Env) {
  const body = await request.json<{ url?: string; title?: string; author?: string; groupName?: string; pairing?: string; createdBy?: string; seriesId?: number }>();
  const title = body.title?.trim().slice(0, 120) ?? "";
  const author = body.author?.trim().slice(0, 80) ?? "";
  const groupName = body.groupName?.trim().slice(0, 80) ?? "";
  const pairing = body.pairing?.trim().slice(0, 80) ?? "";
  const createdBy = body.createdBy?.trim().slice(0, 100) ?? "";
  let sourceUrl: string;
  try {
    sourceUrl = canonicalPostypeUrl(body.url ?? "");
    if (!/^\/@[^/]+\/series\/\d+$/.test(new URL(sourceUrl).pathname)) throw new Error("invalid");
  } catch {
    return json(request, env, { error: "포스타입 시리즈 링크를 입력해주세요." }, 400);
  }
  if (!title || !createdBy) return json(request, env, { error: "시리즈명과 사용자 정보가 필요합니다." }, 400);

  const existing = await env.tagspark_snsd.prepare("SELECT id, title, created_by FROM archive_series WHERE source_url = ? LIMIT 1").bind(sourceUrl).first<{ id: number; title: string; created_by: string }>();
  if (existing) {
    if (existing.created_by !== createdBy) return json(request, env, { error: "이 원본 시리즈는 이미 다른 사용자 보관함에 연결되어 있습니다." }, 409);
    return json(request, env, { seriesId: existing.id, title: existing.title, alreadyExists: true });
  }
  try {
    await fetchRenderedPostypePage(sourceUrl, env);
  } catch (error) {
    return json(request, env, { error: error instanceof Error ? error.message : POSTYPE_LOGIN_EXPIRED_MESSAGE }, 422);
  }
  const requestedSeriesId = Number.isInteger(body.seriesId) && Number(body.seriesId) > 0 ? Number(body.seriesId) : null;
  if (requestedSeriesId) {
    const selected = await env.tagspark_snsd.prepare("SELECT id, title, created_by, source_url FROM archive_series WHERE id = ? LIMIT 1")
      .bind(requestedSeriesId).first<{ id: number; title: string; created_by: string; source_url: string | null }>();
    if (!selected) return json(request, env, { error: "선택한 시리즈를 찾을 수 없습니다." }, 404);
    if (selected.created_by !== createdBy) return json(request, env, { error: "시리즈 작성자만 원본을 연결할 수 있습니다." }, 403);
    if (selected.source_url && selected.source_url !== sourceUrl) return json(request, env, { error: "이 시리즈에는 이미 다른 원본 시리즈가 연결되어 있습니다." }, 409);
    await env.tagspark_snsd.prepare("UPDATE archive_series SET source_url = ? WHERE id = ? AND (source_url IS NULL OR source_url = ?)")
      .bind(sourceUrl, selected.id, sourceUrl).run();
    await fillArchiveSeriesIdentity(env, selected.id, { author, groupName, pairing });
    return json(request, env, { seriesId: selected.id, title: selected.title, alreadyExists: true });
  }
  try {
    const result = await env.tagspark_snsd.prepare(`
      INSERT INTO archive_series (title, description, created_by, source_url, author, group_name, pairing)
      VALUES (?, '', ?, ?, ?, ?, ?)
    `).bind(title, createdBy, sourceUrl, author, groupName, pairing).run();
    return json(request, env, { seriesId: result.meta.last_row_id, title, alreadyExists: false }, 201);
  } catch (error) {
    const raced = await env.tagspark_snsd.prepare("SELECT id, title, created_by FROM archive_series WHERE source_url = ? LIMIT 1").bind(sourceUrl).first<{ id: number; title: string; created_by: string }>();
    if (raced?.created_by === createdBy) return json(request, env, { seriesId: raced.id, title: raced.title, alreadyExists: true });
    throw error;
  }
}

async function importPostypePost(request: Request, env: Env) {
  const body = await request.json<{ url?: string; title?: string; seriesTitle?: string; author?: string; groupName?: string; pairing?: string; reason?: string; createdBy?: string; seriesId?: number; seriesOrder?: number; shiftExistingOrder?: boolean }>();
  const createdBy = body.createdBy?.trim().slice(0, 100) ?? "";
  let requestedUrl: string;
  try {
    requestedUrl = canonicalPostypeUrl(body.url ?? "");
    if (!/^\/@[^/]+\/post\/\d+$/.test(new URL(requestedUrl).pathname)) throw new Error("invalid");
  } catch {
    return json(request, env, { error: "포스타입 단편 또는 회차 링크를 입력해주세요." }, 400);
  }
  if (!createdBy) return json(request, env, { error: "사용자 정보가 필요합니다." }, 400);

  const alreadyStored = await env.tagspark_snsd.prepare("SELECT id, title FROM works WHERE source_url = ? LIMIT 1").bind(requestedUrl).first<{ id: number; title: string }>();
  if (alreadyStored) return json(request, env, { status: "exists", workId: alreadyStored.id, title: alreadyStored.title });

  let html: string;
  let finalUrl: string;
  try {
    ({ html, finalUrl } = await fetchRenderedPostypePage(requestedUrl, env));
  } catch (error) {
    return json(request, env, { error: error instanceof Error ? error.message : "브라우저로 원문 회차를 불러오지 못했습니다." }, 502);
  }
  let canonicalFinalUrl: string;
  try { canonicalFinalUrl = canonicalPostypeUrl(finalUrl); } catch { return json(request, env, { error: "포스타입이 아닌 주소로 이동해 가져오기를 중단했습니다." }, 400); }
  const existingFinal = await env.tagspark_snsd.prepare("SELECT id, title FROM works WHERE source_url = ? LIMIT 1").bind(canonicalFinalUrl).first<{ id: number; title: string }>();
  if (existingFinal) return json(request, env, { status: "exists", workId: existingFinal.id, title: existingFinal.title });

  if (isPostypeJavaScriptShell(html)) return json(request, env, { error: POSTYPE_UNREADABLE_MESSAGE }, 422);
  const content = postypeHtmlToViewerHtml(html);
  if (!postypeHtmlToPlainText(content).trim()) return json(request, env, { error: POSTYPE_BODY_UNAVAILABLE_MESSAGE }, 422);
  const bytes = new TextEncoder().encode(content);
  if (bytes.byteLength > MAX_FILE_SIZE) return json(request, env, { error: "본문이 5MB를 초과합니다." }, 413);
  const tags = extractPostypeTags(html);
  const inferred = inferArchiveFields(tags);
  const title = (body.title?.trim() || getPostypeTitle(html) || new URL(canonicalFinalUrl).pathname.split("/").slice(-1)[0] || "제목 없음").slice(0, 120);
  const seriesTitle = (body.seriesTitle?.trim() || title).slice(0, 120);
  const author = (body.author?.trim() || getPostypeAuthor(html) || getPostypeMeta(html, "article:author") || new URL(canonicalFinalUrl).pathname.split("/")[1]?.slice(1) || "익명").slice(0, 80);
  const groupName = (body.groupName?.trim() || inferred.groupName).slice(0, 80);
  const pairing = (body.pairing?.trim() || inferred.pairing).slice(0, 80);
  const reason = body.reason?.trim().slice(0, 1000) ?? "";
  if (!groupName || !pairing) return json(request, env, { error: "그룹명과 씨피를 입력하거나 원문 태그를 확인해주세요." }, 400);

  const requestedSeriesId = body.seriesId == null ? null : Number(body.seriesId);
  if (requestedSeriesId !== null && (!Number.isSafeInteger(requestedSeriesId) || requestedSeriesId < 1)) {
    return json(request, env, { error: "잘못된 시리즈입니다. 시리즈를 다시 선택해주세요." }, 400);
  }
  let seriesId = requestedSeriesId;
  const seriesOrder = body.seriesOrder === undefined ? null : Number(body.seriesOrder);
  if (seriesOrder !== null && (!Number.isInteger(seriesOrder) || seriesOrder < 1)) {
    return json(request, env, { error: "회차는 1 이상의 숫자여야 합니다." }, 400);
  }
  if (seriesId) {
    const series = await env.tagspark_snsd.prepare("SELECT id, created_by FROM archive_series WHERE id = ?").bind(seriesId).first<{ id: number; created_by: string }>();
    if (!series) return json(request, env, { error: "시리즈를 찾을 수 없습니다." }, 404);
    if (series.created_by !== createdBy) return json(request, env, { error: "시리즈 작성자만 회차를 추가할 수 있습니다." }, 403);
    await fillArchiveSeriesIdentity(env, seriesId, { author, groupName, pairing });
  }

  const objectKey = `works/${crypto.randomUUID()}.txt`;
  await env.FILES.put(objectKey, bytes, { httpMetadata: { contentType: "text/plain; charset=utf-8" }, customMetadata: { originalFilename: `${title}.txt`, sourceEncoding: "utf-8", contentFormat: "html" } });
  try {
    if (!seriesId) {
      seriesId = await findOrCreateArchiveSeries(env, { title: seriesTitle, author, groupName, pairing, createdBy });
    }
    const insertStatement = env.tagspark_snsd.prepare(`
      INSERT INTO works (title, author, pairing, reason, object_key, original_filename, file_size, chapter_count, created_by, collection, group_name, series_id, series_order, source_url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'archive', ?, ?, COALESCE(?, (SELECT COALESCE(MAX(series_order), 0) + 1 FROM works WHERE series_id = ?)), ?)
    `).bind(title, author, pairing, reason, objectKey, `${title}.txt`.slice(0, 255), bytes.byteLength, countSnsdChapters(postypeHtmlToPlainText(content)) || null, createdBy, groupName, seriesId, seriesOrder, seriesId, canonicalFinalUrl);
    const result = await insertArchiveWorkAtOrder(env, seriesId, seriesOrder, insertStatement, body.shiftExistingOrder === true);
    return json(request, env, { status: "imported", workId: result.meta.last_row_id, title });
  } catch (error) {
    await env.FILES.delete(objectKey);
    const duplicate = await env.tagspark_snsd.prepare("SELECT id, title FROM works WHERE source_url = ? LIMIT 1").bind(canonicalFinalUrl).first<{ id: number; title: string }>();
    if (duplicate) return json(request, env, { status: "exists", workId: duplicate.id, title: duplicate.title });
    throw error;
  }
}

function downloadFilename(work: { title: string; author: string; pairing: string }) {
  const safePart = (value: string, maxLength: number) => value
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
  const pairing = safePart(work.pairing, 60) || "커플링 미상";
  const title = safePart(work.title.replace(/\.txt$/i, ""), 120) || "제목 없음";
  const author = safePart(work.author, 80) || "작가 미상";
  return `[${pairing}] ${title} w.${author}.txt`;
}

type ArchiveSeriesIdentity = { title: string; author: string; groupName: string; pairing: string; createdBy: string };

async function findOrCreateArchiveSeries(env: Env, identity: ArchiveSeriesIdentity) {
  await env.tagspark_snsd.prepare(`
    INSERT INTO archive_series (title, description, created_by, author, group_name, pairing)
    SELECT ?, '', ?, ?, ?, ?
    WHERE NOT EXISTS (
      SELECT 1 FROM archive_series
      WHERE title = ? AND author = ? AND group_name = ? AND pairing = ? AND created_by = ?
    )
  `).bind(
    identity.title, identity.createdBy, identity.author, identity.groupName, identity.pairing,
    identity.title, identity.author, identity.groupName, identity.pairing, identity.createdBy,
  ).run();

  const series = await env.tagspark_snsd.prepare(`
    SELECT id FROM archive_series
    WHERE title = ? AND author = ? AND group_name = ? AND pairing = ? AND created_by = ?
    ORDER BY id ASC LIMIT 1
  `).bind(identity.title, identity.author, identity.groupName, identity.pairing, identity.createdBy).first<{ id: number }>();
  if (!series) throw new Error("시리즈를 만들거나 찾지 못했습니다.");
  return series.id;
}

async function fillArchiveSeriesIdentity(env: Env, seriesId: number, identity: Pick<ArchiveSeriesIdentity, "author" | "groupName" | "pairing">) {
  await env.tagspark_snsd.prepare(`
    UPDATE archive_series
    SET author = CASE WHEN author = '' THEN ? ELSE author END,
        group_name = CASE WHEN group_name = '' THEN ? ELSE group_name END,
        pairing = CASE WHEN pairing = '' THEN ? ELSE pairing END
    WHERE id = ?
  `).bind(identity.author, identity.groupName, identity.pairing, seriesId).run();
}

async function listWorks(request: Request, env: Env, url: URL) {
  const viewer = url.searchParams.get("viewer")?.trim().slice(0, 100) ?? "";
  const collection = url.searchParams.get("collection") === "archive" ? "archive" : "snsd";
  const includeSnsd = collection === "archive" && url.searchParams.get("includeSnsd") === "1";
  const seriesIdValue = url.searchParams.get("seriesId") ?? "";
  const seriesId = seriesIdValue ? parseId(seriesIdValue) : null;
  const groupName = includeSnsd ? "CASE WHEN w.collection = 'snsd' THEN '소녀시대' ELSE w.group_name END" : "w.group_name";
  const collectionFilter = includeSnsd ? "w.collection IN ('archive', 'snsd')" : "w.collection = ?";
  const order = url.searchParams.get("sort") === "new"
    ? "w.created_at DESC"
    : "score DESC, w.created_at DESC";
  const result = await env.tagspark_snsd.prepare(`
    WITH like_counts AS (
      SELECT work_id, COUNT(*) AS score
      FROM likes
      GROUP BY work_id
    ),
    comment_counts AS (
      SELECT work_id, COUNT(*) AS comment_count
      FROM comments
      GROUP BY work_id
    )
    SELECT w.id, w.title, w.author, w.pairing, w.reason, w.original_filename, w.source_url,
      w.file_size, w.chapter_count, w.created_at, w.collection, ${groupName} AS group_name,
      w.series_id, w.series_order, s.title AS series_title,
      COALESCE(lc.score, 0) AS score,
      COALESCE(cc.comment_count, 0) AS comment_count,
      (SELECT preview.content FROM comments preview WHERE preview.work_id = w.id ORDER BY preview.created_at ASC, preview.id ASC LIMIT 1) AS preview_comment,
      CASE WHEN w.created_by = ? THEN 1 ELSE 0 END AS is_owner
    FROM works w
    LEFT JOIN archive_series s ON s.id = w.series_id
    LEFT JOIN like_counts lc ON lc.work_id = w.id
    LEFT JOIN comment_counts cc ON cc.work_id = w.id
    WHERE ${collectionFilter} ${collection === "archive" && seriesId ? "AND w.series_id = ?" : ""}
    ORDER BY ${order}
  `).bind(viewer, ...(includeSnsd ? [] : [collection]), ...(collection === "archive" && seriesId ? [seriesId] : [])).all();
  return json(request, env, result.results);
}

async function createWork(request: Request, env: Env) {
  const form = await request.formData();
  const title = cleanText(form.get("title"), 120);
  const collection = cleanText(form.get("collection"), 20) || "snsd";
  const author = cleanText(form.get("author"), 80) || (collection === "archive" ? "익명" : "");
  const groupName = cleanText(form.get("groupName"), 80);
  const pairing = cleanText(form.get("pairing"), 80);
  const reason = cleanText(form.get("reason"), 1000);
  const createdBy = cleanText(form.get("createdBy"), 100);
  const contentFormat = cleanText(form.get("contentFormat"), 20);
  const seriesIdValue = cleanText(form.get("seriesId"), 20);
  const seriesTitle = cleanText(form.get("seriesTitle"), 120) || title;
  const seriesOrderValue = cleanText(form.get("seriesOrder"), 20);
  const sourceUrlValue = cleanText(form.get("sourceUrl"), 2000);
  let sourceUrl: string | null = null;
  if (sourceUrlValue) {
    try {
      const parsedSourceUrl = new URL(sourceUrlValue);
      if (parsedSourceUrl.protocol !== "https:" || !/(^|\.)postype\.com$/i.test(parsedSourceUrl.hostname)) throw new Error("invalid");
      sourceUrl = parsedSourceUrl.toString();
    } catch {
      return json(request, env, { error: "포스타입 원본 링크를 확인해주세요." }, 400);
    }
  }
  const file = form.get("file");
  const seriesId = seriesIdValue ? parseId(seriesIdValue) : null;
  const requestedSeriesOrder = seriesOrderValue ? Number(seriesOrderValue) : null;

  if (!["snsd", "archive"].includes(collection) || !title || !author || !pairing || !createdBy || !(file instanceof File)) {
    return json(request, env, { error: "모든 필수 항목을 입력해주세요." }, 400);
  }
  if (collection === "archive" && !groupName) {
    return json(request, env, { error: "그룹명을 입력해주세요." }, 400);
  }
  if (contentFormat && !["markdown", "html"].includes(contentFormat)) {
    return json(request, env, { error: "지원하지 않는 본문 형식입니다." }, 400);
  }
  if (contentFormat === "html" && collection !== "archive") {
    return json(request, env, { error: "HTML 본문은 Archive 작품만 저장할 수 있습니다." }, 400);
  }
  if (seriesIdValue && !seriesId) {
    return json(request, env, { error: "잘못된 시리즈입니다." }, 400);
  }
  if (seriesOrderValue && (!Number.isInteger(requestedSeriesOrder) || requestedSeriesOrder! < 1)) {
    return json(request, env, { error: "회차는 1 이상의 숫자여야 합니다." }, 400);
  }
  const seriesOrder = requestedSeriesOrder;
  if (collection === "archive" && seriesId) {
    const series = await env.tagspark_snsd.prepare("SELECT id FROM archive_series WHERE id = ?").bind(seriesId).first();
    if (!series) return json(request, env, { error: "시리즈를 찾을 수 없습니다." }, 404);
    await fillArchiveSeriesIdentity(env, seriesId, { author, groupName, pairing });
  }
  if (!file.name.toLowerCase().endsWith(".txt") || (file.type && !file.type.startsWith("text/plain"))) {
    return json(request, env, { error: "TXT 파일만 업로드할 수 있습니다." }, 400);
  }
  if (file.size === 0 || file.size > MAX_FILE_SIZE) {
    return json(request, env, { error: "파일 크기는 1바이트 이상 5MB 이하여야 합니다." }, 400);
  }

  const bytes = await file.arrayBuffer();
  let decoded: ReturnType<typeof decodeUploadedText>;
  try {
    decoded = decodeUploadedText(bytes);
  } catch {
    return json(request, env, { error: "지원하지 않는 문자 인코딩입니다. UTF-8, UTF-16, CP949/EUC-KR TXT 파일을 사용해주세요." }, 400);
  }

  const utf8Bytes = new TextEncoder().encode(decoded.text);
  const chapterCount = countSnsdChapters(decoded.text);

  const objectKey = `works/${crypto.randomUUID()}.txt`;
  await env.FILES.put(objectKey, utf8Bytes, {
    httpMetadata: { contentType: "text/plain; charset=utf-8" },
    customMetadata: {
      originalFilename: file.name,
      sourceEncoding: decoded.encoding,
      ...(contentFormat === "html" ? { contentFormat: "html" } : {}),
    },
  });

  try {
    let archiveSeriesId = collection === "archive" ? seriesId : null;
    let archiveSeriesOrder = collection === "archive" ? seriesOrder : null;
    if (collection === "archive" && !archiveSeriesId) {
      archiveSeriesId = await findOrCreateArchiveSeries(env, { title: seriesTitle, author, groupName, pairing, createdBy });
    }
    const seriesOrderSql = archiveSeriesId
      ? "COALESCE(?, (SELECT COALESCE(MAX(series_order), 0) + 1 FROM works WHERE series_id = ?))"
      : "?";
    const seriesOrderBindings = archiveSeriesId ? [archiveSeriesOrder, archiveSeriesId] : [archiveSeriesOrder];
    const insertStatement = env.tagspark_snsd.prepare(`
      INSERT INTO works (title, author, pairing, reason, object_key, original_filename, file_size, chapter_count, created_by, collection, group_name, series_id, series_order, source_url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${seriesOrderSql}, ?)
    `).bind(title, author, pairing, reason, objectKey, file.name.slice(0, 255), utf8Bytes.byteLength, chapterCount || null, createdBy, collection, collection === "archive" ? groupName : null, archiveSeriesId, ...seriesOrderBindings, collection === "archive" ? sourceUrl : null);
    const result = await insertArchiveWorkAtOrder(env, archiveSeriesId, archiveSeriesOrder, insertStatement, collection === "archive");
    return json(request, env, { id: result.meta.last_row_id }, 201);
  } catch (error) {
    await env.FILES.delete(objectKey);
    throw error;
  }
}

async function listArchiveSeries(request: Request, env: Env) {
  const url = new URL(request.url);
  const query = url.searchParams.get("q")?.trim().slice(0, 120) ?? "";
  const limitValue = Number(url.searchParams.get("limit"));
  const limit = Number.isInteger(limitValue) && limitValue > 0 ? Math.min(limitValue, 1000) : 20;
  const result = await env.tagspark_snsd.prepare(`
    SELECT s.id, s.title, s.author, s.group_name, s.pairing, COUNT(w.id) AS work_count
    FROM archive_series s
    LEFT JOIN works w ON w.series_id = s.id
    ${query ? "WHERE s.title LIKE ?" : ""}
    GROUP BY s.id, s.title, s.author, s.group_name, s.pairing
    ORDER BY s.created_at DESC, s.id DESC
    LIMIT ?
  `).bind(...(query ? [`%${query}%`, limit] : [limit])).all();
  return json(request, env, result.results);
}

async function createArchiveSeries(request: Request, env: Env) {
  const body = await request.json<{ title?: string; description?: string; author?: string; groupName?: string; pairing?: string; createdBy?: string }>();
  const title = body.title?.trim().slice(0, 120) ?? "";
  const description = body.description?.trim().slice(0, 1000) ?? "";
  const author = body.author?.trim().slice(0, 80) ?? "";
  const groupName = body.groupName?.trim().slice(0, 80) ?? "";
  const pairing = body.pairing?.trim().slice(0, 80) ?? "";
  const createdBy = body.createdBy?.trim().slice(0, 100) ?? "";
  if (!title || !createdBy) return json(request, env, { error: "시리즈 이름을 입력해주세요." }, 400);
  const result = await env.tagspark_snsd.prepare(`
    INSERT INTO archive_series (title, description, created_by, author, group_name, pairing)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(title, description, createdBy, author, groupName, pairing).run();
  return json(request, env, { id: result.meta.last_row_id, title, description }, 201);
}

async function assignWorkToSeries(request: Request, env: Env, workId: number, seriesId: number) {
  const body = await request.json<{ seriesOrder?: number; createdBy?: string }>();
  const createdBy = body.createdBy?.trim().slice(0, 100) ?? "";
  const seriesOrder = body.seriesOrder;
  if (!createdBy || !Number.isInteger(seriesOrder) || seriesOrder < 1) {
    return json(request, env, { error: "작성자와 올바른 회차가 필요합니다." }, 400);
  }
  const work = await env.tagspark_snsd.prepare("SELECT created_by, collection, author, group_name, pairing FROM works WHERE id = ?")
    .bind(workId).first<{ created_by: string; collection: string; author: string; group_name: string | null; pairing: string }>();
  if (!work) return json(request, env, { error: "작품을 찾을 수 없습니다." }, 404);
  if (work.collection !== "archive") return json(request, env, { error: "Archive 작품만 시리즈에 넣을 수 있습니다." }, 400);
  if (work.created_by !== createdBy) return json(request, env, { error: "작성자만 시리즈를 변경할 수 있습니다." }, 403);
  const series = await env.tagspark_snsd.prepare("SELECT id FROM archive_series WHERE id = ?").bind(seriesId).first();
  if (!series) return json(request, env, { error: "시리즈를 찾을 수 없습니다." }, 404);
  await fillArchiveSeriesIdentity(env, seriesId, { author: work.author, groupName: work.group_name ?? "", pairing: work.pairing });
  await env.tagspark_snsd.prepare("UPDATE works SET series_id = ?, series_order = ? WHERE id = ?")
    .bind(seriesId, seriesOrder, workId).run();
  return json(request, env, { success: true });
}

async function recalculateChapterCounts(request: Request, env: Env, url: URL) {
  const expectedToken = env.SNSD_MAINTENANCE_TOKEN?.trim();
  const authorization = request.headers.get("Authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!expectedToken) return json(request, env, { error: "유지보수 토큰이 설정되지 않았습니다." }, 503);
  if (!token || token !== expectedToken) return json(request, env, { error: "인증이 필요합니다." }, 401);

  const requestedId = url.searchParams.get("workId");
  const workId = requestedId ? parseId(requestedId) : null;
  if (requestedId && !workId) return json(request, env, { error: "잘못된 작품 ID입니다." }, 400);

  const query = workId
    ? env.tagspark_snsd.prepare("SELECT id, object_key FROM works WHERE id = ?").bind(workId)
    : env.tagspark_snsd.prepare("SELECT id, object_key FROM works ORDER BY id");
  const result = await query.all<{ id: number; object_key: string }>();
  const updated: Array<{ id: number; chapterCount: number | null }> = [];
  const failed: Array<{ id: number; reason: string }> = [];

  for (const work of result.results) {
    try {
      const object = await env.FILES.get(work.object_key);
      if (!object) throw new Error("파일을 찾을 수 없습니다.");
      const decoded = decodeUploadedText(await object.arrayBuffer());
      const count = countSnsdChapters(decoded.text);
      await env.tagspark_snsd.prepare("UPDATE works SET chapter_count = ? WHERE id = ?")
        .bind(count || null, work.id)
        .run();
      updated.push({ id: work.id, chapterCount: count || null });
    } catch (error) {
      failed.push({
        id: work.id,
        reason: error instanceof Error ? error.message : "알 수 없는 오류",
      });
    }
  }

  return json(request, env, {
    processed: result.results.length,
    updated,
    failed,
  });
}

async function getWork(request: Request, env: Env, workId: number) {
  const work = await env.tagspark_snsd.prepare(`
    WITH like_counts AS (
      SELECT work_id, COUNT(*) AS score
      FROM likes
      WHERE work_id = ?
      GROUP BY work_id
    ),
    comment_counts AS (
      SELECT work_id, COUNT(*) AS comment_count
      FROM comments
      WHERE work_id = ?
      GROUP BY work_id
    )
    SELECT w.id, w.title, w.author, w.pairing, w.reason, w.original_filename, w.source_url,
      w.file_size, w.chapter_count, w.created_at, w.collection, w.group_name,
      w.series_id, w.series_order, s.title AS series_title,
      COALESCE(lc.score, 0) AS score,
      COALESCE(cc.comment_count, 0) AS comment_count,
      (SELECT preview.content FROM comments preview WHERE preview.work_id = w.id ORDER BY preview.created_at ASC, preview.id ASC LIMIT 1) AS preview_comment
    FROM works w
    LEFT JOIN archive_series s ON s.id = w.series_id
    LEFT JOIN like_counts lc ON lc.work_id = w.id
    LEFT JOIN comment_counts cc ON cc.work_id = w.id
    WHERE w.id = ?
  `).bind(workId, workId, workId).first();
  return work ? json(request, env, work) : json(request, env, { error: "작품을 찾을 수 없습니다." }, 404);
}

async function getContent(request: Request, env: Env, workId: number) {
  const work = await env.tagspark_snsd.prepare("SELECT object_key, title, author, pairing FROM works WHERE id = ?").bind(workId).first<{ object_key: string; title: string; author: string; pairing: string }>();
  if (!work) return json(request, env, { error: "작품을 찾을 수 없습니다." }, 404);
  const object = await env.FILES.get(work.object_key);
  if (!object) return json(request, env, { error: "파일을 찾을 수 없습니다." }, 404);
  const headers = new Headers(corsHeaders(request, env));
  object.writeHttpMetadata(headers);
  headers.set("Content-Type", "text/plain; charset=utf-8");
  const download = new URL(request.url).searchParams.get("download") === "1";
  const contentFormat = object.customMetadata?.contentFormat === "html" ? "html" : "markdown";
  headers.set("X-Content-Format", contentFormat);
  const filename = downloadFilename(work);
  headers.set("Content-Disposition", download
    ? `attachment; filename="work-${workId}.txt"; filename*=UTF-8''${encodeURIComponent(filename)}`
    : "inline");
  headers.set("Cache-Control", "private, max-age=300");
  headers.set("ETag", object.httpEtag);
  if (download && contentFormat === "html") {
    headers.delete("Content-Length");
    return new Response(postypeHtmlToPlainText(await object.text()), { headers });
  }
  return new Response(object.body, { headers });
}

async function listWorkChapters(request: Request, env: Env, workId: number) {
  const viewer = new URL(request.url).searchParams.get("viewer")?.trim().slice(0, 100) ?? "";
  const work = await env.tagspark_snsd.prepare("SELECT created_by FROM works WHERE id = ?").bind(workId).first<{ created_by: string }>();
  if (!work) return json(request, env, { error: "작품을 찾을 수 없습니다." }, 404);
  const result = await env.tagspark_snsd.prepare(`
    SELECT id, work_id, title, paragraph_index, char_offset, anchor_text, created_at,
      replaces_paragraph_index, replaces_char_offset,
      CASE WHEN created_by = ? THEN 1 ELSE 0 END AS is_owner,
      CASE WHEN created_by = ? OR ? = ? THEN 1 ELSE 0 END AS can_manage
    FROM work_chapters
    WHERE work_id = ?
    ORDER BY paragraph_index, char_offset, id
  `).bind(viewer, viewer, work.created_by, viewer, workId).all();
  return json(request, env, result.results);
}

async function createWorkChapter(request: Request, env: Env, workId: number) {
  const body = await request.json<{ title?: string; paragraphIndex?: number; charOffset?: number; anchorText?: string; replacesParagraphIndex?: number; replacesCharOffset?: number; createdBy?: string }>();
  const title = body.title?.trim().slice(0, 120) ?? "";
  const paragraphIndex = body.paragraphIndex;
  const charOffset = body.charOffset;
  const anchorText = body.anchorText?.trim().slice(0, 160) ?? "";
  const replacesParagraphIndex = body.replacesParagraphIndex;
  const replacesCharOffset = body.replacesCharOffset;
  const createdBy = body.createdBy?.trim().slice(0, 100) ?? "";
  if (!title || !createdBy || !Number.isInteger(paragraphIndex) || paragraphIndex! < 0 || !Number.isInteger(charOffset) || charOffset! < 0) {
    return json(request, env, { error: "목차 제목과 위치 정보가 필요합니다." }, 400);
  }
  if ((replacesParagraphIndex === undefined) !== (replacesCharOffset === undefined)
    || (replacesParagraphIndex !== undefined && (!Number.isInteger(replacesParagraphIndex) || replacesParagraphIndex < 0 || !Number.isInteger(replacesCharOffset) || replacesCharOffset! < 0))) {
    return json(request, env, { error: "수정할 기존 목차 위치가 올바르지 않습니다." }, 400);
  }
  const work = await env.tagspark_snsd.prepare("SELECT id FROM works WHERE id = ?").bind(workId).first();
  if (!work) return json(request, env, { error: "작품을 찾을 수 없습니다." }, 404);
  const duplicate = await env.tagspark_snsd.prepare("SELECT id FROM work_chapters WHERE work_id = ? AND paragraph_index = ? AND char_offset = ?")
    .bind(workId, paragraphIndex, charOffset).first();
  if (duplicate) return json(request, env, { error: "이미 이 위치에 목차가 있습니다." }, 409);
  let result;
  try {
    result = await env.tagspark_snsd.prepare(`
      INSERT INTO work_chapters (work_id, title, paragraph_index, char_offset, anchor_text, created_by, replaces_paragraph_index, replaces_char_offset)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(workId, title, paragraphIndex, charOffset, anchorText, createdBy, replacesParagraphIndex ?? null, replacesCharOffset ?? null).run();
  } catch {
    return json(request, env, { error: "이미 이 위치에 목차가 있습니다." }, 409);
  }
  const chapter = await env.tagspark_snsd.prepare(`
    SELECT id, work_id, title, paragraph_index, char_offset, anchor_text, created_at,
      replaces_paragraph_index, replaces_char_offset,
      1 AS is_owner, 1 AS can_manage
    FROM work_chapters WHERE id = ?
  `).bind(result.meta.last_row_id).first();
  return json(request, env, chapter, 201);
}

async function updateWorkChapter(request: Request, env: Env, workId: number, chapterId: number) {
  const body = await request.json<{ title?: string; paragraphIndex?: number; charOffset?: number; anchorText?: string; replacesParagraphIndex?: number | null; replacesCharOffset?: number | null; createdBy?: string }>();
  const title = body.title?.trim().slice(0, 120) ?? "";
  const createdBy = body.createdBy?.trim().slice(0, 100) ?? "";
  if (!title || !createdBy) return json(request, env, { error: "목차 제목을 입력해주세요." }, 400);
  const chapter = await env.tagspark_snsd.prepare(`
    SELECT c.id, w.created_by AS work_creator FROM work_chapters c
    JOIN works w ON w.id = c.work_id
    WHERE c.id = ? AND c.work_id = ?
  `).bind(chapterId, workId).first<{ id: number; work_creator: string }>();
  if (!chapter) return json(request, env, { error: "목차를 찾을 수 없습니다." }, 404);
  if (chapter.work_creator !== createdBy) {
    const ownChapter = await env.tagspark_snsd.prepare("SELECT id FROM work_chapters WHERE id = ? AND created_by = ?").bind(chapterId, createdBy).first();
    if (!ownChapter) return json(request, env, { error: "목차 작성자 또는 작품 작성자만 수정할 수 있습니다." }, 403);
  }
  const paragraphIndex = body.paragraphIndex;
  const charOffset = body.charOffset;
  const anchorText = body.anchorText?.trim().slice(0, 160) ?? "";
  const replacesParagraphIndex = body.replacesParagraphIndex ?? null;
  const replacesCharOffset = body.replacesCharOffset ?? null;
  if (!Number.isInteger(paragraphIndex) || paragraphIndex! < 0 || !Number.isInteger(charOffset) || charOffset! < 0) {
    return json(request, env, { error: "새 목차 위치가 올바르지 않습니다." }, 400);
  }
  if ((replacesParagraphIndex === null) !== (replacesCharOffset === null)
    || (replacesParagraphIndex !== null && (!Number.isInteger(replacesParagraphIndex) || replacesParagraphIndex < 0 || !Number.isInteger(replacesCharOffset) || replacesCharOffset! < 0))) {
    return json(request, env, { error: "기존 목차 위치가 올바르지 않습니다." }, 400);
  }
  const duplicate = await env.tagspark_snsd.prepare("SELECT id FROM work_chapters WHERE work_id = ? AND paragraph_index = ? AND char_offset = ? AND id <> ?")
    .bind(workId, paragraphIndex, charOffset, chapterId).first();
  if (duplicate) return json(request, env, { error: "이미 이 위치에 목차가 있습니다." }, 409);
  try {
    await env.tagspark_snsd.prepare("UPDATE work_chapters SET title = ?, paragraph_index = ?, char_offset = ?, anchor_text = ?, replaces_paragraph_index = ?, replaces_char_offset = ? WHERE id = ? AND work_id = ?")
      .bind(title, paragraphIndex, charOffset, anchorText, replacesParagraphIndex, replacesCharOffset, chapterId, workId).run();
  } catch {
    return json(request, env, { error: "이미 이 위치에 목차가 있습니다." }, 409);
  }
  return json(request, env, { success: true });
}

async function deleteWorkChapter(request: Request, env: Env, workId: number, chapterId: number) {
  const body = await request.json<{ createdBy?: string }>();
  const createdBy = body.createdBy?.trim().slice(0, 100) ?? "";
  if (!createdBy) return json(request, env, { error: "사용자 식별자가 필요합니다." }, 400);
  const chapter = await env.tagspark_snsd.prepare(`
    SELECT c.id, c.created_by AS chapter_creator, w.created_by AS work_creator
    FROM work_chapters c JOIN works w ON w.id = c.work_id
    WHERE c.id = ? AND c.work_id = ?
  `).bind(chapterId, workId).first<{ id: number; chapter_creator: string; work_creator: string }>();
  if (!chapter) return json(request, env, { error: "목차를 찾을 수 없습니다." }, 404);
  if (chapter.chapter_creator !== createdBy && chapter.work_creator !== createdBy) {
    return json(request, env, { error: "목차 작성자 또는 작품 작성자만 삭제할 수 있습니다." }, 403);
  }
  await env.tagspark_snsd.prepare("DELETE FROM work_chapters WHERE id = ? AND work_id = ?").bind(chapterId, workId).run();
  return json(request, env, { success: true });
}

async function toggleVote(request: Request, env: Env, workId: number) {
  const body = await request.json<{ voter?: string; liked?: boolean }>();
  const voter = body.voter?.trim().slice(0, 100);
  if (!voter) return json(request, env, { error: "사용자 식별자가 필요합니다." }, 400);
  if (typeof body.liked !== "boolean") return json(request, env, { error: "좋아요 상태가 필요합니다." }, 400);
  const work = await env.tagspark_snsd.prepare("SELECT id FROM works WHERE id = ?").bind(workId).first();
  if (!work) return json(request, env, { error: "작품을 찾을 수 없습니다." }, 404);
  const mutation = body.liked
    ? await env.tagspark_snsd.prepare("INSERT OR IGNORE INTO likes (work_id, voter) VALUES (?, ?)").bind(workId, voter).run()
    : await env.tagspark_snsd.prepare("DELETE FROM likes WHERE work_id = ? AND voter = ?").bind(workId, voter).run();
  return json(request, env, { voted: body.liked, changed: mutation.meta.changes > 0 });
}

async function listComments(request: Request, env: Env, workId: number) {
  const viewer = new URL(request.url).searchParams.get("viewer")?.trim().slice(0, 100) ?? "";
  const result = await env.tagspark_snsd.prepare(`
    SELECT id, work_id, author, content, created_at,
      CASE WHEN created_by = ? THEN 1 ELSE 0 END AS is_owner
    FROM comments
    WHERE work_id = ?
    ORDER BY created_at ASC
  `).bind(viewer, workId).all();
  return new Response(JSON.stringify(result.results), {
    headers: {
      ...corsHeaders(request, env),
      "Content-Type": "application/json; charset=UTF-8",
      "Cache-Control": "private, max-age=5, stale-while-revalidate=30",
    },
  });
}

async function createComment(request: Request, env: Env, workId: number) {
  const body = await request.json<{ author?: string; content?: string; createdBy?: string }>();
  const author = body.author?.trim().slice(0, 40) || "익명";
  const content = body.content?.trim().slice(0, 1000);
  const createdBy = body.createdBy?.trim().slice(0, 100) || "";
  if (!content) return json(request, env, { error: "댓글을 입력해주세요." }, 400);
  if (!createdBy) return json(request, env, { error: "사용자 식별자가 필요합니다." }, 400);
  const work = await env.tagspark_snsd.prepare("SELECT id FROM works WHERE id = ?").bind(workId).first();
  if (!work) return json(request, env, { error: "작품을 찾을 수 없습니다." }, 404);
  const result = await env.tagspark_snsd.prepare("INSERT INTO comments (work_id, author, content, created_by) VALUES (?, ?, ?, ?)").bind(workId, author, content, createdBy).run();
  const comment = await env.tagspark_snsd.prepare("SELECT id, work_id, author, content, created_at, 1 AS is_owner FROM comments WHERE id = ?").bind(result.meta.last_row_id).first();
  return json(request, env, comment, 201);
}

async function updateComment(request: Request, env: Env, workId: number, commentId: number) {
  const body = await request.json<{ content?: string; createdBy?: string }>();
  const content = body.content?.trim().slice(0, 1000) ?? "";
  const createdBy = body.createdBy?.trim().slice(0, 100) ?? "";
  if (!content) return json(request, env, { error: "댓글을 입력해주세요." }, 400);
  if (!createdBy) return json(request, env, { error: "사용자 식별자가 필요합니다." }, 400);
  const existing = await env.tagspark_snsd.prepare("SELECT id FROM comments WHERE id = ? AND work_id = ? AND created_by = ?").bind(commentId, workId, createdBy).first();
  if (!existing) return json(request, env, { error: "댓글 작성자만 수정할 수 있습니다." }, 403);
  await env.tagspark_snsd.prepare("UPDATE comments SET content = ? WHERE id = ? AND work_id = ?").bind(content, commentId, workId).run();
  const comment = await env.tagspark_snsd.prepare("SELECT id, work_id, author, content, created_at, 1 AS is_owner FROM comments WHERE id = ?").bind(commentId).first();
  return json(request, env, comment);
}

async function deleteComment(request: Request, env: Env, workId: number, commentId: number) {
  const body = await request.json<{ createdBy?: string }>();
  const createdBy = body.createdBy?.trim().slice(0, 100) ?? "";
  if (!createdBy) return json(request, env, { error: "사용자 식별자가 필요합니다." }, 400);
  const existing = await env.tagspark_snsd.prepare("SELECT id FROM comments WHERE id = ? AND work_id = ? AND created_by = ?").bind(commentId, workId, createdBy).first();
  if (!existing) return json(request, env, { error: "댓글 작성자만 삭제할 수 있습니다." }, 403);
  await env.tagspark_snsd.prepare("DELETE FROM comments WHERE id = ? AND work_id = ?").bind(commentId, workId).run();
  return json(request, env, { success: true });
}

async function updateWork(request: Request, env: Env, workId: number) {
  const body = await request.json<{ title?: string; author?: string; groupName?: string; pairing?: string; reason?: string; sourceUrl?: string; createdBy?: string }>();
  const title = body.title?.trim().slice(0, 120) ?? "";
  const author = body.author?.trim().slice(0, 80) ?? "";
  const groupName = body.groupName?.trim().slice(0, 80) ?? "";
  const pairing = body.pairing?.trim().slice(0, 80) ?? "";
  const reason = body.reason?.trim().slice(0, 1000) ?? "";
  const sourceUrlValue = body.sourceUrl?.trim().slice(0, 2000) ?? "";
  const createdBy = body.createdBy?.trim().slice(0, 100) ?? "";
  if (!title || !author || !pairing || !createdBy) {
    return json(request, env, { error: "모든 필수 항목을 입력해주세요." }, 400);
  }
  let sourceUrl: string | null = null;
  if (sourceUrlValue) {
    try {
      const parsed = new URL(sourceUrlValue);
      if (parsed.protocol !== "https:" || !/(^|\.)postype\.com$/i.test(parsed.hostname)) throw new Error("invalid");
      sourceUrl = parsed.toString();
    } catch {
      return json(request, env, { error: "포스타입 원본 링크를 확인해주세요." }, 400);
    }
  }
  const existing = await env.tagspark_snsd.prepare("SELECT created_by, collection FROM works WHERE id = ?").bind(workId).first<{ created_by: string; collection: string }>();
  if (!existing) return json(request, env, { error: "작품을 찾을 수 없습니다." }, 404);
  if (existing.created_by !== createdBy) return json(request, env, { error: "작성자만 수정할 수 있습니다." }, 403);
  if (existing.collection === "archive" && !groupName) return json(request, env, { error: "그룹명을 입력해주세요." }, 400);
  await env.tagspark_snsd.prepare("UPDATE works SET title = ?, author = ?, group_name = CASE WHEN collection = 'archive' THEN ? ELSE group_name END, pairing = ?, reason = ?, source_url = CASE WHEN collection = 'archive' THEN ? ELSE source_url END WHERE id = ?")
    .bind(title, author, groupName, pairing, reason, sourceUrl, workId).run();
  return json(request, env, { success: true });
}

async function deleteWork(request: Request, env: Env, workId: number) {
  const body = await request.json<{ createdBy?: string }>();
  const createdBy = body.createdBy?.trim().slice(0, 100) ?? "";
  if (!createdBy) return json(request, env, { error: "사용자 식별자가 필요합니다." }, 400);
  const existing = await env.tagspark_snsd.prepare("SELECT created_by, object_key FROM works WHERE id = ?").bind(workId).first<{ created_by: string; object_key: string }>();
  if (!existing) return json(request, env, { error: "작품을 찾을 수 없습니다." }, 404);
  if (existing.created_by !== createdBy) return json(request, env, { error: "작성자만 삭제할 수 있습니다." }, 403);
  await env.tagspark_snsd.prepare("DELETE FROM works WHERE id = ?").bind(workId).run();
  await env.FILES.delete(existing.object_key);
  return json(request, env, { success: true });
}

async function deleteArchiveSeries(request: Request, env: Env, seriesId: number) {
  const body = await request.json<{ createdBy?: string }>();
  const createdBy = body.createdBy?.trim().slice(0, 100) ?? "";
  if (!createdBy) return json(request, env, { error: "사용자 식별자가 필요합니다." }, 400);

  const series = await env.tagspark_snsd.prepare("SELECT id FROM archive_series WHERE id = ?")
    .bind(seriesId).first<{ id: number }>();
  if (!series) return json(request, env, { error: "시리즈를 찾을 수 없습니다." }, 404);

  const result = await env.tagspark_snsd.prepare("SELECT id, object_key, created_by FROM works WHERE collection = 'archive' AND series_id = ?")
    .bind(seriesId).all<{ id: number; object_key: string; created_by: string }>();
  const works = result.results;
  if (works.some(work => work.created_by !== createdBy)) {
    return json(request, env, { error: "다른 작성자의 회차가 포함되어 있어 시리즈 전체를 삭제할 수 없습니다." }, 403);
  }

  await env.tagspark_snsd.batch([
    env.tagspark_snsd.prepare("DELETE FROM works WHERE collection = 'archive' AND series_id = ?").bind(seriesId),
    env.tagspark_snsd.prepare("DELETE FROM archive_series WHERE id = ?").bind(seriesId),
  ]);
  await Promise.allSettled(works.map(work => env.FILES.delete(work.object_key)));
  return json(request, env, { success: true, deletedCount: works.length });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);

    try {
      if (parts[0] !== "api") return json(request, env, { error: "Not found" }, 404);
      if (parts[1] === "postype" && parts[2] === "preview" && request.method === "POST") return previewPostype(request, env);
      if (parts[1] === "postype" && parts[2] === "import-series" && request.method === "POST") return importPostypeSeries(request, env);
      if (parts[1] === "postype" && parts[2] === "import-post" && request.method === "POST") return importPostypePost(request, env);
      if (parts[1] === "series") {
        if (request.method === "GET") return listArchiveSeries(request, env);
        if (request.method === "POST") return createArchiveSeries(request, env);
        const seriesId = parseId(parts[2] ?? "");
        if (parts.length === 3 && seriesId && request.method === "DELETE") return deleteArchiveSeries(request, env, seriesId);
        return json(request, env, { error: "Method not allowed" }, 405);
      }
      if (parts[1] !== "works") return json(request, env, { error: "Not found" }, 404);
      if (parts.length === 2 && request.method === "GET") return listWorks(request, env, url);
      if (parts.length === 2 && request.method === "POST") return createWork(request, env);
      if (parts.length === 3 && parts[2] === "recalculate-chapters" && request.method === "POST") {
        return recalculateChapterCounts(request, env, url);
      }

      const workId = parseId(parts[2]);
      if (!workId) return json(request, env, { error: "잘못된 작품 ID입니다." }, 400);
      if (parts.length === 3 && request.method === "GET") return getWork(request, env, workId);
      if (parts.length === 5 && parts[3] === "series" && request.method === "POST") {
        const seriesId = parseId(parts[4] ?? "");
        if (!seriesId) return json(request, env, { error: "잘못된 시리즈 ID입니다." }, 400);
        return assignWorkToSeries(request, env, workId, seriesId);
      }
      if (parts.length === 3 && request.method === "PUT") return updateWork(request, env, workId);
      if (parts.length === 3 && request.method === "DELETE") return deleteWork(request, env, workId);
      if (parts[3] === "content" && request.method === "GET") return getContent(request, env, workId);
      if (parts[3] === "chapters" && parts.length === 4 && request.method === "GET") return listWorkChapters(request, env, workId);
      if (parts[3] === "chapters" && parts.length === 4 && request.method === "POST") return createWorkChapter(request, env, workId);
      const chapterId = parseId(parts[4] ?? "");
      if (parts[3] === "chapters" && chapterId && request.method === "PUT") return updateWorkChapter(request, env, workId, chapterId);
      if (parts[3] === "chapters" && chapterId && request.method === "DELETE") return deleteWorkChapter(request, env, workId, chapterId);
      if (parts[3] === "vote" && request.method === "POST") return toggleVote(request, env, workId);
      if (parts[3] === "comments" && request.method === "GET") return listComments(request, env, workId);
      if (parts[3] === "comments" && request.method === "POST") return createComment(request, env, workId);
      const commentId = parseId(parts[4] ?? "");
      if (parts[3] === "comments" && commentId && request.method === "PUT") return updateComment(request, env, workId, commentId);
      if (parts[3] === "comments" && commentId && request.method === "DELETE") return deleteComment(request, env, workId, commentId);
      return json(request, env, { error: "Not found" }, 404);
    } catch (error) {
      console.error(error);
      return json(request, env, { error: "서버 요청을 처리하지 못했습니다." }, 500);
    }
  },
};
