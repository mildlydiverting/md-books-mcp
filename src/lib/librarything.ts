import { readEnv } from "./env.js";
import { getJson, HttpError } from "./http.js";
import { cleanIsbn } from "./isbn.js";
import { createPacer } from "./pace.js";

/**
 * LibraryThing: book recommendations (Multi-Recommendations API) and plain-language search
 * (Talpa Search API). Not a BookProvider: these return LibraryThing work ids and ISBNs, not
 * bibliographic records, so the tools look the ISBNs up elsewhere for titles and authors.
 *
 * Docs: https://www.librarything.com/developer/documentation/multirecommendations
 *       https://www.librarything.com/developer/documentation/talpa
 * Terms: https://www.librarything.com/developer/terms (checked 2026-12-04)
 */

export const LIBRARYTHING_KEY_ENV = "LIBRARYTHING_API_KEY";
export const LIBRARYTHING_TERMS_URL = "https://www.librarything.com/developer/terms";
const BASE = "https://www.librarything.com/api";

/**
 * Shown with every LibraryThing result, and in list_sources and the README. LibraryThing's API terms
 * allow non-commercial use only, except with their permission, and the free tier is for trying the API out.
 */
export const LIBRARYTHING_NOTICE =
  `LibraryThing's API terms allow non-commercial use only, unless LibraryThing gives permission (${LIBRARYTHING_TERMS_URL}). ` +
  "The free tier is meant for trying the API out. Don't use these results in commercial work, such as paid client work, " +
  "a published website or affiliate-linked pages, without written permission from LibraryThing.";

/** Free-tier limits from the developer docs. LibraryThing may count days in its own time zone. */
export const DAILY_LIMITS = { recommendations: 25, talpa: 50 } as const;
export type LibraryThingService = keyof typeof DAILY_LIMITS;

export function libraryThingKey(env: Record<string, string | undefined> = process.env): string | undefined {
  return readEnv(LIBRARYTHING_KEY_ENV, env);
}

export const workUrl = (workId: string | number): string => `https://www.librarything.com/work/${workId}`;

/**
 * Requests made today (UTC), counted by this server. It forgets on restart and cannot see requests
 * made elsewhere with the same key, so treat it as a guide. Talpa reports its own remaining count,
 * which wins when present.
 */
export class DailyQuota {
  private day = "";
  private used = 0;
  private reported?: number;

  constructor(
    readonly limit: number,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private roll(): void {
    const today = this.now().toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.used = 0;
      this.reported = undefined;
    }
  }

  record(): void {
    this.roll();
    this.used += 1;
    this.reported = undefined;
  }

  /** The remaining count as the service reported it, after the request that returned it. */
  report(remaining: number): void {
    this.roll();
    if (Number.isFinite(remaining)) this.reported = Math.max(0, remaining);
  }

  status(): { remaining: number; limit: number; fromService: boolean } {
    this.roll();
    if (this.reported !== undefined) return { remaining: this.reported, limit: this.limit, fromService: true };
    return { remaining: Math.max(0, this.limit - this.used), limit: this.limit, fromService: false };
  }
}

/** A small in-memory cache, so repeat questions don't spend the daily quota. */
export class TtlCache<T> {
  private readonly entries = new Map<string, { value: T; expires: number }>();

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  get(key: string): T | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (hit.expires <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return hit.value;
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  set(key: string, value: T): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expires: this.now() + this.ttlMs });
    // Map keeps insertion order, so the first key is the oldest.
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value as string);
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const quotas: Record<LibraryThingService, DailyQuota> = {
  recommendations: new DailyQuota(DAILY_LIMITS.recommendations),
  talpa: new DailyQuota(DAILY_LIMITS.talpa),
};
// Promises, so a question asked twice at once makes one request. Failures are dropped from the cache.
const recCache = new TtlCache<Promise<RecommendationResult>>(100, DAY_MS);
const talpaCache = new TtlCache<Promise<TalpaResult>>(100, DAY_MS);

/** The terms allow one request a second; a little extra gap allows for clock drift. */
const pace = createPacer(() => 1100);

// ---------- Multi-Recommendations ----------

interface LtRequestItem {
  isbn?: string;
  upc?: string;
  work?: string | number;
  author_id?: string;
}
interface LtRecommendation {
  rank?: number;
  title?: string;
  work?: string | number;
  fromworks?: (string | number)[];
  author_id?: string;
  isbns?: string[] | null;
}
interface LtRecommendationResponse {
  request?: LtRequestItem[];
  recommendations?: LtRecommendation[];
}
interface LtError {
  errorCode?: string;
  shortDesc?: string;
  longDesc?: string;
}

export interface Recommendation {
  rank: number;
  workId: string;
  workUrl: string;
  /** All ISBNs for the work, most popular edition first (ISBN-10 where one exists). */
  isbns: string[];
  authorId?: string;
  /** Which of the ISBNs asked about led to this recommendation. */
  fromIsbns: string[];
}

export interface RecommendationResult {
  /** The ISBNs LibraryThing matched to a work. */
  matched: { isbn: string; workId: string; workUrl: string }[];
  /** ISBNs asked about that LibraryThing did not match. */
  unmatched: string[];
  recommendations: Recommendation[];
}

export interface RecommendationQuery {
  isbns: string[];
  maxItems?: number;
  maxPerAuthor?: number;
}

/** Exported for tests. Maps the JSON body onto RecommendationResult, or throws with a message for the model. */
export function parseRecommendations(asked: string[], body: unknown): RecommendationResult {
  const err = body as LtError;
  if (err?.errorCode) {
    if (err.errorCode === "bnf00003") return { matched: [], unmatched: [], recommendations: [] };
    throw new HttpError(libraryThingErrorMessage(err));
  }
  const data = body as LtRecommendationResponse;
  const matched = (data.request ?? [])
    .filter((r) => r.isbn && r.work !== undefined)
    .map((r) => ({ isbn: cleanIsbn(r.isbn!), workId: String(r.work), workUrl: workUrl(r.work!) }));
  const isbnByWork = new Map(matched.map((m) => [m.workId, m.isbn]));
  const matchedIsbns = new Set(matched.map((m) => m.isbn));
  const unmatched = asked.map(cleanIsbn).filter((i) => !matchedIsbns.has(i));
  const recommendations = (data.recommendations ?? [])
    .filter((r) => r.work !== undefined)
    .map((r, i) => ({
      rank: r.rank ?? i + 1,
      workId: String(r.work),
      workUrl: workUrl(r.work!),
      isbns: (r.isbns ?? []).map(cleanIsbn),
      authorId: r.author_id,
      fromIsbns: (r.fromworks ?? []).map((w) => isbnByWork.get(String(w))).filter((x): x is string => !!x),
    }))
    .sort((a, b) => a.rank - b.rank);
  return { matched, unmatched, recommendations };
}

/** Exported for tests. Error codes from the Multi-Recommendations docs. */
export function libraryThingErrorMessage(err: LtError): string {
  switch (err.errorCode) {
    case "aut00001":
      return `LibraryThing rejected the API key. Check ${LIBRARYTHING_KEY_ENV}.`;
    case "bnf00005":
      return "LibraryThing did not recognise any of those ISBNs. Try the ISBN of a different edition, from search_books.";
    default:
      return `LibraryThing returned an error: ${[err.errorCode, err.shortDesc, err.longDesc].filter(Boolean).join(" · ")}. If it mentions a limit, the free daily quota may be used up.`;
  }
}

// ---------- Talpa Search ----------

interface TalpaItem {
  rank?: number;
  title?: string;
  work_id?: string | number;
  isbns?: string[];
  upcs?: string[];
}
export interface TalpaWarning {
  reason: string;
  technical_explanation?: string;
  wording?: string;
  level?: number;
  stop?: boolean;
}
interface TalpaBody {
  request?: { developer?: { dailyquota?: string | number; remaining?: string | number } };
  response?: {
    query_id?: string;
    results?: number;
    pages?: number;
    resultlist?: TalpaItem[];
    warnings?: TalpaWarning[];
  };
  error?: { code?: number; wording?: string };
}

export interface TalpaItemResult {
  rank: number;
  workId: string;
  workUrl: string;
  /** ISBN-13s for the work. Empty for films and music with no ISBN. */
  isbns: string[];
  upcs: string[];
}

export interface TalpaResult {
  queryId?: string;
  total?: number;
  pages?: number;
  page: number;
  items: TalpaItemResult[];
  /** The most important warning, if any. LibraryThing suggests showing only one. */
  warning?: TalpaWarning;
  /** Remaining daily quota, as Talpa reported it. */
  remaining?: number;
}

export interface TalpaQuery {
  search: string;
  limit?: number;
  page?: number;
}

/** Exported for tests. */
export function parseTalpa(body: unknown, page: number): TalpaResult {
  const data = body as TalpaBody;
  if (data?.error) throw new HttpError(talpaErrorMessage(data.error.code, data.error.wording));
  const r = data.response ?? {};
  const warning = [...(r.warnings ?? [])].sort((a, b) => (b.level ?? 0) - (a.level ?? 0))[0];
  const remainingRaw = Number(data.request?.developer?.remaining);
  const items = warning?.stop
    ? []
    : (r.resultlist ?? [])
        .filter((x) => x.work_id !== undefined)
        .map((x, i) => ({
          rank: x.rank ?? i + 1,
          workId: String(x.work_id),
          workUrl: workUrl(x.work_id!),
          isbns: (x.isbns ?? []).map(cleanIsbn),
          upcs: x.upcs ?? [],
        }));
  return {
    queryId: r.query_id,
    total: r.results,
    pages: r.pages,
    page,
    items,
    warning,
    remaining: Number.isFinite(remainingRaw) ? remainingRaw : undefined,
  };
}

/** Exported for tests. Error codes from the Talpa docs. */
export function talpaErrorMessage(code: number | undefined, wording: string | undefined): string {
  switch (code) {
    case 2:
      return `LibraryThing does not recognise the API key. Check ${LIBRARYTHING_KEY_ENV}.`;
    case 101:
      return `The daily free limit for Talpa Search (${DAILY_LIMITS.talpa} searches) is used up. Try again tomorrow.`;
    case 102:
      return "Talpa Search rate limit hit (one request a second). Wait a moment and retry.";
    case 999:
      return "Talpa Search is busy at the moment. Try again later.";
    default:
      return `Talpa Search returned an error${code !== undefined ? ` (${code})` : ""}: ${wording ?? "no details"}.`;
  }
}

// ---------- Requests ----------

/** GET JSON from LibraryThing, which explains errors in the body. The key is never put in a message. */
async function fetchLibraryThing(url: string, service: LibraryThingService): Promise<unknown> {
  return pace(async () => {
    quotas[service].record();
    try {
      return await getJson<unknown>(url);
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.body) {
          try {
            return JSON.parse(err.body) as unknown;
          } catch {
            /* not JSON: fall through */
          }
        }
        if (err.status === 429) throw new HttpError("LibraryThing rate limit hit. Wait a moment and retry.", 429);
        if (err.status === 401 || err.status === 403)
          throw new HttpError(`LibraryThing refused the request (${err.status}). Check ${LIBRARYTHING_KEY_ENV}.`, err.status);
        throw new HttpError(`LibraryThing request failed. ${err.message}`, err.status);
      }
      throw err;
    }
  });
}

function requireKey(): string {
  const key = libraryThingKey();
  if (!key) throw new HttpError(`LibraryThing is not set up. Set ${LIBRARYTHING_KEY_ENV} (a free key from https://www.librarything.com/developer).`);
  return key;
}

/** Recommendations for one or more ISBNs. Cached for a day; a cached answer costs no quota. */
export async function getRecommendations(query: RecommendationQuery): Promise<RecommendationResult & { cached: boolean }> {
  const key = requireKey();
  const isbns = [...new Set(query.isbns.map(cleanIsbn))];
  const cacheKey = JSON.stringify([[...isbns].sort(), query.maxItems ?? null, query.maxPerAuthor ?? null]);
  const hit = recCache.get(cacheKey);
  if (hit) return { ...(await hit), cached: true };

  const params = new URLSearchParams({ isbns: isbns.join(",") });
  if (query.maxItems) params.set("maxItems", String(query.maxItems));
  if (query.maxPerAuthor) params.set("maxPerAuthor", String(query.maxPerAuthor));
  params.set("apiKey", key);
  const pending = fetchLibraryThing(`${BASE}/multirecommendations.php?${params}`, "recommendations").then((body) =>
    parseRecommendations(isbns, body),
  );
  recCache.set(cacheKey, pending);
  try {
    return { ...(await pending), cached: false };
  } catch (err) {
    recCache.delete(cacheKey);
    throw err;
  }
}

/** Plain-language search ("books about grief set at sea"). Cached for a day. */
export async function searchTalpa(query: TalpaQuery): Promise<TalpaResult & { cached: boolean }> {
  const key = requireKey();
  const page = query.page ?? 1;
  const search = query.search.trim();
  const cacheKey = JSON.stringify([search.toLowerCase(), query.limit ?? null, page]);
  const hit = talpaCache.get(cacheKey);
  if (hit) return { ...(await hit), cached: true };

  const params = new URLSearchParams({ search });
  if (query.limit) params.set("limit", String(query.limit));
  if (page > 1) params.set("page", String(page));
  params.set("token", key);
  const pending = fetchLibraryThing(`${BASE}/talpa.php?${params}`, "talpa").then((body) => {
    const result = parseTalpa(body, page);
    if (result.remaining !== undefined) quotas.talpa.report(result.remaining);
    return result;
  });
  talpaCache.set(cacheKey, pending);
  try {
    const result = await pending;
    // Don't keep a stopped search: a reworded one should get a fresh answer.
    if (result.warning?.stop) talpaCache.delete(cacheKey);
    return { ...result, cached: false };
  } catch (err) {
    talpaCache.delete(cacheKey);
    throw err;
  }
}

/** One line on how much of today's free quota is left, for the end of a result. */
export function quotaLine(service: LibraryThingService): string {
  const q = quotas[service].status();
  const what = service === "recommendations" ? "recommendation requests" : "Talpa searches";
  return q.fromService
    ? `${q.remaining} of ${q.limit} free ${what} left today (as LibraryThing reports it).`
    : `About ${q.remaining} of ${q.limit} free ${what} left today (counted by this server since it started; repeat questions are answered from a cache and cost nothing).`;
}
