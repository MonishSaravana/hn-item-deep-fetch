import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDiscussionUrl, deepFetchItems, resolveTitle, validateInput } from './hn-deep-fetch.ts';
import type { HnItem } from './hn-deep-fetch.ts';

function jsonResponse(body: unknown, init: { status?: number; statusText?: string } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    statusText: init.statusText,
    headers: { 'content-type': 'application/json' },
  });
}

function makeFetcher(items: Record<number, HnItem | null>, failFirstFor: Set<number> = new Set()) {
  const failed = new Set(failFirstFor);
  const calls: number[] = [];
  const fetcher = async (input: string | URL) => {
    const url = String(input);
    const match = url.match(/item\/(\d+)\.json/);
    if (!match) throw new Error(`Unexpected fixture URL: ${url}`);
    const id = Number(match[1]);
    calls.push(id);
    if (failed.has(id)) {
      failed.delete(id);
      return jsonResponse('upstream unavailable', { status: 503, statusText: 'Service Unavailable' });
    }
    return jsonResponse(items[id] ?? null);
  };
  return { fetcher: fetcher as unknown as typeof fetch, calls };
}

const noopSleep = async () => {};

function story(id: number, overrides: Partial<HnItem> = {}): HnItem {
  return { id, type: 'story', by: 'tester', title: `Story ${id}`, score: 10, descendants: 2, time: 1_700_000_000, ...overrides };
}

function comment(id: number, overrides: Partial<HnItem> = {}): HnItem {
  return { id, type: 'comment', by: 'commenter', text: `Comment ${id}`, time: 1_700_000_100, ...overrides };
}

test('validateInput accepts defaults and rejects malformed fields', () => {
  assert.deepEqual(validateInput({ itemIds: ['1', '2'] }), { itemIds: [1, 2], maxTopComments: 5 });
  assert.deepEqual(validateInput({ itemIds: ['0'], maxTopComments: 0 }), { itemIds: [0], maxTopComments: 0 });
  assert.throws(() => validateInput({ itemIds: [] }), /itemIds must contain 1-10 entries/);
  assert.throws(() => validateInput({ itemIds: Array.from({ length: 11 }, (_, i) => String(i)) }), /itemIds must contain 1-10 entries/);
  assert.throws(() => validateInput({ itemIds: ['abc'] }), /itemIds\[0\] must be a non-negative integer/);
  assert.throws(() => validateInput({ itemIds: ['1'], maxTopComments: 11 }), /maxTopComments must be an integer between 0 and 10/);
  assert.throws(() => validateInput({ itemIds: ['1'], maxTopComments: -1 }), /maxTopComments must be an integer between 0 and 10/);
  assert.throws(() => validateInput(null), /Input must be an object/);
});

test('buildDiscussionUrl and resolveTitle', () => {
  assert.equal(buildDiscussionUrl(42), 'https://news.ycombinator.com/item?id=42');
  assert.equal(resolveTitle(story(1, { title: 'Real title' })), 'Real title');
  assert.equal(resolveTitle({ id: 2, text: 'Ask HN body with <b>markup</b>' }), 'Ask HN body with markup');
  assert.equal(resolveTitle({ id: 3 }), '(no title or text available)');
  const longText = 'a'.repeat(250);
  assert.equal(resolveTitle({ id: 4, text: longText }).length, 201); // 200 chars + ellipsis
});

test('a normal item parses into a full ok row with comments', async () => {
  const { fetcher } = makeFetcher({
    1: story(1, { title: 'Building an Apify Actor', kids: [2, 3] }),
    2: comment(2, { text: 'Great writeup!' }),
    3: comment(3, { text: 'Second comment' }),
  });
  const result = await deepFetchItems({ itemIds: ['1'], maxTopComments: 5 }, fetcher, noopSleep);
  assert.equal(result.okCount, 1);
  assert.equal(result.unavailableCount, 0);
  const row = result.rows[0];
  assert.equal(row.status, 'ok');
  assert.equal(row.title, 'Building an Apify Actor');
  assert.equal(row.score, 10);
  assert.equal(row.descendantsCount, 2);
  assert.equal(row.sourceUrl, 'https://news.ycombinator.com/item?id=1');
  assert.equal(row.topComments.length, 2);
  assert.deepEqual(row.topComments[0], { id: 2, author: 'commenter', text: 'Great writeup!', createdAt: new Date(1_700_000_100 * 1000).toISOString() });
});

test('a Show HN / Ask HN item with no title field falls back to a text excerpt', async () => {
  const { fetcher } = makeFetcher({
    5: { id: 5, type: 'story', by: 'asker', text: 'Ask HN: How do you structure Actor inputs for AI agents?', score: 3, descendants: 0, time: 1_700_000_200 },
  });
  const result = await deepFetchItems({ itemIds: ['5'], maxTopComments: 5 }, fetcher, noopSleep);
  assert.equal(result.rows[0].status, 'ok');
  assert.equal(result.rows[0].title, 'Ask HN: How do you structure Actor inputs for AI agents?');
});

test('a missing (null) item is reported unavailable and the batch continues', async () => {
  const { fetcher } = makeFetcher({
    1: story(1),
    // id 2 intentionally absent -> fetchItem resolves null
  });
  const result = await deepFetchItems({ itemIds: ['1', '2'], maxTopComments: 5 }, fetcher, noopSleep);
  assert.equal(result.rows.length, 2);
  assert.equal(result.rows[0].status, 'ok');
  assert.equal(result.rows[1].status, 'unavailable');
  assert.equal(result.rows[1].id, 2);
  assert.equal(result.okCount, 1);
  assert.equal(result.unavailableCount, 1);
});

test('a dead item and a deleted item are both reported unavailable without throwing', async () => {
  const { fetcher } = makeFetcher({
    1: story(1, { dead: true, title: undefined }),
    2: { id: 2, type: 'comment', deleted: true },
    3: story(3, { title: 'Still alive' }),
  });
  const result = await deepFetchItems({ itemIds: ['1', '2', '3'], maxTopComments: 5 }, fetcher, noopSleep);
  assert.deepEqual(result.rows.map((row) => row.status), ['unavailable', 'unavailable', 'ok']);
  assert.equal(result.okCount, 1);
  assert.equal(result.unavailableCount, 2);
});

test('a mixed batch (real item + genuinely nonexistent item 0) produces both statuses', async () => {
  const { fetcher } = makeFetcher({
    1: story(1, { title: 'Y Combinator', kids: [2] }),
    2: comment(2),
    // 0 intentionally absent, matching the real Firebase API's response for item 0
  });
  const result = await deepFetchItems({ itemIds: ['1', '0'], maxTopComments: 5 }, fetcher, noopSleep);
  assert.equal(result.rows[0].status, 'ok');
  assert.equal(result.rows[1].status, 'unavailable');
  assert.equal(result.rows[1].id, 0);
});

test('comment fetching is bounded by maxTopComments and does not recurse', async () => {
  const { fetcher, calls } = makeFetcher({
    1: story(1, { kids: [2, 3, 4, 5, 6] }),
    2: comment(2, { kids: [99] }), // nested kid must never be fetched (one level deep only)
    3: comment(3),
  });
  const result = await deepFetchItems({ itemIds: ['1'], maxTopComments: 2 }, fetcher, noopSleep);
  assert.equal(result.rows[0].topComments.length, 2);
  assert.deepEqual(calls, [1, 2, 3]); // item 1, then only its first 2 kids; never 4, 5, 6, or 99
});

test('a dead or deleted comment is skipped without reducing to fewer than the available live comments', async () => {
  const { fetcher } = makeFetcher({
    1: story(1, { kids: [2, 3, 4] }),
    2: comment(2),
    3: { id: 3, type: 'comment', deleted: true },
    4: comment(4),
  });
  const result = await deepFetchItems({ itemIds: ['1'], maxTopComments: 3 }, fetcher, noopSleep);
  assert.equal(result.rows[0].topComments.length, 2);
  assert.deepEqual(result.rows[0].topComments.map((c) => c.id), [2, 4]);
});

test('a permanent fetch failure for one item is caught and marked unavailable, not thrown', async () => {
  const fetcher = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes('/item/1.json')) return jsonResponse(story(1, { title: 'Fine' }));
    return jsonResponse('gone', { status: 410, statusText: 'Gone' });
  }) as unknown as typeof fetch;
  const result = await deepFetchItems({ itemIds: ['1', '2'], maxTopComments: 0 }, fetcher, noopSleep);
  assert.equal(result.rows[0].status, 'ok');
  assert.equal(result.rows[1].status, 'unavailable');
  assert.equal(result.unavailableCount, 1);
});

test('retries a transient item fetch with bounded injectable backoff', async () => {
  const delays: number[] = [];
  const { fetcher } = makeFetcher({ 1: story(1) }, new Set([1]));
  const result = await deepFetchItems({ itemIds: ['1'], maxTopComments: 0 }, fetcher, async (ms) => {
    delays.push(ms);
  });
  assert.equal(result.rows[0].status, 'ok');
  assert.deepEqual(delays, [250]);
});
