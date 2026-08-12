// Client for the official, MIT-licensed Hacker News Firebase API.
// https://github.com/HackerNews/API — no key, no auth, documented as having no rate limit.
// Deliberately does NOT use the Algolia HN Search API (hn.algolia.com): a source-permission
// review could not confirm its terms of use, so it is out of scope for this Actor.

export const FIREBASE_BASE = 'https://hacker-news.firebaseio.com/v0';
export const MAX_HTTP_ATTEMPTS = 3;
export const RETRY_BACKOFF_MS = [250, 500] as const;
export const TITLE_EXCERPT_LENGTH = 200;

type Fetcher = typeof fetch;
type Sleep = (milliseconds: number) => Promise<void>;

const sleep: Sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export interface HnItem {
  id: number;
  type?: string;
  by?: string;
  title?: string;
  text?: string;
  url?: string;
  score?: number;
  descendants?: number;
  time?: number;
  dead?: boolean;
  deleted?: boolean;
  kids?: number[];
}

export interface DeepFetchInput {
  itemIds: number[];
  maxTopComments: number;
}

export interface TopComment {
  id: number;
  author: string;
  text: string;
  createdAt: string;
}

export type FetchStatus = 'ok' | 'unavailable';

export interface DeepFetchRow {
  id: number;
  title: string;
  score: number | null;
  descendantsCount: number | null;
  topComments: TopComment[];
  status: FetchStatus;
  sourceUrl: string;
  fetchedAt: string;
}

export interface DeepFetchRunResult {
  rows: DeepFetchRow[];
  okCount: number;
  unavailableCount: number;
}

export function validateInput(raw: unknown): DeepFetchInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Input must be an object.');
  }
  const input = raw as Record<string, unknown>;
  const itemIdsRaw = input.itemIds;
  const maxTopComments = input.maxTopComments ?? 5;

  if (!Array.isArray(itemIdsRaw) || itemIdsRaw.length < 1 || itemIdsRaw.length > 10) {
    throw new Error('itemIds must contain 1-10 entries.');
  }
  const itemIds = itemIdsRaw.map((raw_, index) => {
    const value = typeof raw_ === 'number' ? String(raw_) : raw_;
    if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) {
      throw new Error(`itemIds[${index}] must be a non-negative integer HN item ID.`);
    }
    return Number(value.trim());
  });
  if (typeof maxTopComments !== 'number' || !Number.isInteger(maxTopComments) || maxTopComments < 0 || maxTopComments > 10) {
    throw new Error('maxTopComments must be an integer between 0 and 10.');
  }

  return { itemIds, maxTopComments };
}

async function fetchJsonWithRetry<T>(url: string, fetcher: Fetcher, sleeper: Sleep): Promise<T> {
  for (let attempt = 1; attempt <= MAX_HTTP_ATTEMPTS; attempt += 1) {
    let response: Response;
    try {
      response = await fetcher(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      if (attempt < MAX_HTTP_ATTEMPTS) {
        await sleeper(RETRY_BACKOFF_MS[attempt - 1]);
        continue;
      }
      throw new Error(`Hacker News request failed after ${attempt} attempts: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      if (isTransientHttpStatus(response.status) && attempt < MAX_HTTP_ATTEMPTS) {
        await sleeper(RETRY_BACKOFF_MS[attempt - 1]);
        continue;
      }
      const attemptsMessage = isTransientHttpStatus(response.status) ? ` after ${attempt} attempts` : '';
      throw new Error(`Hacker News request failed${attemptsMessage} with HTTP ${response.status} ${response.statusText}`);
    }
    try {
      return (await response.json()) as T;
    } catch (error) {
      throw new Error(`Hacker News returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error('Hacker News request failed before a response was received.');
}

export async function fetchItem(id: number, fetcher: Fetcher = fetch, sleeper: Sleep = sleep): Promise<HnItem | null> {
  return fetchJsonWithRetry<HnItem | null>(`${FIREBASE_BASE}/item/${id}.json`, fetcher, sleeper);
}

export function buildDiscussionUrl(id: number): string {
  return `https://news.ycombinator.com/item?id=${id}`;
}

function isUnavailable(item: HnItem | null): item is null {
  return !item || item.dead === true || item.deleted === true;
}

export function resolveTitle(item: HnItem): string {
  if (typeof item.title === 'string' && item.title.length > 0) return item.title;
  if (typeof item.text === 'string' && item.text.length > 0) {
    const stripped = item.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (stripped.length === 0) return '(no title or text available)';
    return stripped.length > TITLE_EXCERPT_LENGTH ? `${stripped.slice(0, TITLE_EXCERPT_LENGTH)}…` : stripped;
  }
  return '(no title or text available)';
}

function unavailableRow(id: number, fetchedAt: string): DeepFetchRow {
  return {
    id,
    title: '(unavailable)',
    score: null,
    descendantsCount: null,
    topComments: [],
    status: 'unavailable',
    sourceUrl: buildDiscussionUrl(id),
    fetchedAt,
  };
}

export async function deepFetchItems(raw: unknown, fetcher: Fetcher = fetch, sleeper: Sleep = sleep): Promise<DeepFetchRunResult> {
  const input = validateInput(raw);
  const rows: DeepFetchRow[] = [];

  for (const id of input.itemIds) {
    const fetchedAt = new Date().toISOString();

    let item: HnItem | null;
    try {
      item = await fetchItem(id, fetcher, sleeper);
    } catch (error) {
      // A permanent failure for one item must not abort the batch: emit an
      // unavailable row and continue to the next requested ID.
      console.warn(`Item ${id}: fetch failed, marking unavailable — ${error instanceof Error ? error.message : String(error)}`);
      rows.push(unavailableRow(id, fetchedAt));
      continue;
    }

    if (isUnavailable(item)) {
      rows.push(unavailableRow(id, fetchedAt));
      continue;
    }

    const kidsToFetch = (item.kids ?? []).slice(0, input.maxTopComments);
    const topComments: TopComment[] = [];
    for (const kidId of kidsToFetch) {
      let kid: HnItem | null;
      try {
        kid = await fetchItem(kidId, fetcher, sleeper);
      } catch (error) {
        console.warn(`Item ${id}: comment ${kidId} fetch failed, skipping — ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (isUnavailable(kid)) continue;
      topComments.push({
        id: kid.id,
        author: kid.by ?? 'unknown',
        text: kid.text ?? '',
        createdAt: kid.time ? new Date(kid.time * 1000).toISOString() : new Date(0).toISOString(),
      });
    }

    rows.push({
      id: item.id,
      title: resolveTitle(item),
      score: item.score ?? null,
      descendantsCount: item.descendants ?? null,
      topComments,
      status: 'ok',
      sourceUrl: buildDiscussionUrl(item.id),
      fetchedAt,
    });
  }

  return {
    rows,
    okCount: rows.filter((row) => row.status === 'ok').length,
    unavailableCount: rows.filter((row) => row.status === 'unavailable').length,
  };
}
