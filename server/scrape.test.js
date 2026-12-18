import assert from "node:assert/strict";
import test from "node:test";
import { runScrapeAll, scrapeWork } from "./scrape.js";

function createSqlMock({ works = [] } = {}) {
  const calls = [];
  const sql = async (strings, ...values) => {
    const query = strings.join("?");
    calls.push({ query, values });
    if (query.includes("SELECT w.id, w.source_url, w.posted_at")) return works;
    return [];
  };
  return { calls, sql };
}

test("daily scrape retries works marked with the deleted tag", async () => {
  const { calls, sql } = createSqlMock({
    works: [{ id: 7, source_url: "https://example.com/work", posted_at: null }],
  });

  const summary = await runScrapeAll({
    sql,
    fetchImpl: async () => ({ ok: false, status: 404 }),
    logger: { log() {} },
  });

  assert.equal(summary.total, 1);
  assert.equal(summary.deleted, 1);
  assert.match(calls[0].query, /SELECT w\.id, w\.source_url, w\.posted_at/);
  assert.doesNotMatch(calls[0].query, /tag_id = 900/);
});

test("a recovered work clears tag 900 and keeps monotonic metrics", async () => {
  const { calls, sql } = createSqlMock();
  const sourceUrl = "https://example.com/work";

  const result = await scrapeWork({
    work: { id: 7, source_url: sourceUrl, posted_at: "2025-01-01T00:00:00Z" },
    sql,
    fetchImpl: async () => ({
      ok: true,
      url: sourceUrl,
      text: async () => String.raw`{\"viewCount\":50,\"likeCount\":5,\"commentCount\":1}`,
    }),
  });

  assert.equal(result.status, "updated");
  assert.match(calls[0].query, /DELETE FROM work_tags/);
  assert.match(calls[0].query, /tag_id = 900/);
  assert.match(calls[1].query, /views = CASE/);
  assert.match(calls[1].query, /likes = CASE/);
  assert.match(calls[1].query, /comments = CASE/);
  assert.match(calls[1].query, /views IS NULL OR \?::integer > views/);
  assert.match(calls[1].query, /likes IS NULL OR \?::integer > likes/);
  assert.match(calls[1].query, /comments IS NULL OR \?::integer > comments/);
});
