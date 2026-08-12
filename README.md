# Hacker News item deep fetch

This Actor fetches full detail plus a bounded, one-level comment sample for up to 10 Hacker News item IDs, using only the official, MIT-licensed [Firebase Hacker News API](https://github.com/HackerNews/API) (`https://hacker-news.firebaseio.com/v0/`). It does not use the Algolia HN Search API (`hn.algolia.com`) — a source-permission check could not confirm that API's terms of use, so it was deliberately left out of this Actor's design.

It is the narrow, expensive half of a two-Actor pair. Its companion, `hn-topic-search`, does cheap, broad keyword discovery across a bounded window of stories; an AI agent is expected to call this Actor only for the specific item IDs it actually wants enriched, not for every search hit.

## What it does

For each requested ID:

1. Fetches `item/{id}.json`.
2. If the response is `null` (deleted or never existed), or the item is flagged `dead: true` or `deleted: true`, emits a row with `status: "unavailable"` and no comment data. **The batch always continues** — one bad ID never aborts or fails the whole run. This row-level recovery is the entire reason this Actor exists as a separate contract from `hn-topic-search`: an item that existed when it was discovered can legitimately be gone, dead, or flagged by the time a later enrichment step reaches it.
3. Otherwise, resolves a title (the item's `title`, or — for a Show HN/Ask HN item that has no `title` field, only `text` — a whitespace-collapsed, HTML-tag-stripped excerpt of `text`, truncated to 200 characters with a trailing `…`), fetches up to `maxTopComments` of the item's direct `kids` (one level deep only, never recursively), skips any comment that is itself `null`/`dead`/`deleted` without backfilling from later kids, and emits `status: "ok"` with the resulting `topComments` array.

Each output row includes `id`, `title`, `score` (`null` when unavailable), `descendantsCount` (`null` when unavailable), `topComments` (`[]` when unavailable or when the item has no live comments), `status` (`"ok"` or `"unavailable"`), `sourceUrl`, and `fetchedAt`.

## Run locally

```sh
npm install
npm test
node --check main.ts
node main.ts
```

A minimal input, deliberately mixing a real item with a genuinely nonexistent one:

```json
{ "itemIds": ["1", "0"], "maxTopComments": 3 }
```

## Bounded retries and permanent-failure handling

Transient HTTP failures (408, 425, 429, or 5xx) are retried up to 3 total attempts with 250 ms and 500 ms backoff, both for the item itself and for each comment fetch. If a fetch for one requested item ultimately fails (after retries are exhausted, or on a non-transient error), that item is caught at the per-item level and emitted as `status: "unavailable"` rather than throwing and failing the whole run — the same row-level recovery that applies to a `null`/`dead`/`deleted` item. A failure fetching one comment is similarly caught and that comment is skipped; it does not fail the parent item or the batch.

## Explicit non-goals

- Does not recurse into a comment's own `kids` — only the requested item's direct children are fetched, one level deep.
- Does not backfill a skipped dead/deleted/unfetchable comment with a later kid to always return exactly `maxTopComments` comments; `topComments` can legitimately be shorter than requested.
- Accepts at most 10 item IDs per run; it does not paginate or accept more.
- Does not use the Algolia HN Search API, and does not do keyword search itself — that is `hn-topic-search`'s job.
- Does not distinguish *why* an item is unavailable (nonexistent vs. dead vs. deleted) in the output row; the run log records that distinction for a `dead`/`deleted` item, but the dataset row itself only reports `"unavailable"`.
