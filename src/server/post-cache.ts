// A short per-instance cache of the data behind a post, for /preview only. Loading a region's month runs a
// dozen stat queries (2 to 6 seconds for the global region); a preview repeated within a few minutes reuses
// the result instead. The cron never uses this: a posted report is always built from fresh data.
//
// What must never be served stale is decided by a fingerprint, read with one small query on every preview:
//   - the latest successful data refresh (new data changes every stat);
//   - how many players have no visible name (an opt-out blanks a name, so it takes effect at once);
//   - for a custom region, its places (an edit on any instance is seen by all of them).
// When the fingerprint differs from the cached entry's, the data is loaded again.
import type { Sql } from "../../scripts/lib/db";
import { loadPostData, type PostData } from "../../scripts/lib/post";

type Entry = { at: number; fingerprint: string; data: PostData };
const cache = new Map<string, Entry>();

/** The post data for a region and month, from the cache when it is still valid. `hit` says which. */
export async function cachedPostData(
  sql: Sql, regionId: string, month: string, now: number, opts: { ttlSeconds: number; maxEntries: number },
): Promise<{ data: PostData; hit: boolean }> {
  if (opts.ttlSeconds <= 0) return { data: await loadPostData(sql, regionId, month), hit: false };
  const key = `${regionId}|${month}`;
  const [f] = await sql<{ refresh: string; hidden: string; places: string }[]>`
    select coalesce((select max(id) from refresh_runs where success), 0)::text as refresh,
           (select count(*) from player_names where display_name is null)::text as hidden,
           (select count(*)::text || ':' || coalesce(max(added_at)::text, '') from region_places where region_id = ${regionId}) as places`;
  const fingerprint = `${f?.refresh}|${f?.hidden}|${f?.places}`;
  const entry = cache.get(key);
  if (entry && entry.fingerprint === fingerprint && now >= entry.at && now - entry.at < opts.ttlSeconds * 1000) {
    return { data: entry.data, hit: true };
  }
  const data = await loadPostData(sql, regionId, month);
  cache.delete(key);
  cache.set(key, { at: now, fingerprint, data });
  // Oldest out first; a Map keeps insertion order.
  while (cache.size > Math.max(1, opts.maxEntries)) cache.delete(cache.keys().next().value!);
  return { data, hit: false };
}

/** For tests: forget everything. */
export const resetPostCache = () => {
  cache.clear();
};
export const postCacheSize = () => cache.size;
