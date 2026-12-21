// Links to property pictures, handed out again while they are still good.
// Storage signs a new address on every request, and a browser or the CDN can
// only reuse a picture whose address stays the same. A new address each time
// meant downloading every full-size picture again. The database still decides
// on every request which pictures a person may see; only the link is kept,
// in this process's memory.
const LIFETIME = 12 * 3600; // seconds a link works
const REUSE = 8 * 3600000; // hand it out for 8 hours, so 4 or more are left
const MOST = 5000;
const caches = new WeakMap();

// Like createSignedUrls: { data: [url or null, in the order asked], error }.
export async function photoLinks(db, paths, now = Date.now()) {
  if (!caches.has(db)) caches.set(db, new Map());
  const cache = caches.get(db);
  const good = (path) => cache.get(path)?.until > now;
  const missing = [...new Set(paths)].filter((path) => !good(path));
  if (missing.length) {
    const { data, error } = await db.storage
      .from("property-photos")
      .createSignedUrls(missing, LIFETIME);
    if (error) return { data: null, error };
    if (cache.size + missing.length > MOST) {
      for (const [path, link] of cache)
        if (link.until <= now) cache.delete(path);
      if (cache.size + missing.length > MOST) cache.clear();
    }
    missing.forEach((path, i) => {
      const url = data?.[i]?.signedUrl;
      if (url) cache.set(path, { url, until: now + REUSE });
      else cache.delete(path);
    });
  }
  return {
    data: paths.map((path) => cache.get(path)?.url || null),
    error: null,
  };
}

// A picture's small copy for the property cards, made by the browser that
// uploaded it (client/src/lib/shrinkPhoto.js), is kept beside it. Whatever
// removes the picture removes both.
export const smallPhoto = (path) => path + "-small";
export const withSmall = (paths) =>
  paths.flatMap((path) => [path, smallPhoto(path)]);

// Links for cards: the small copy, or the picture itself when it has none.
export async function cardLinks(db, paths) {
  const small = await photoLinks(db, paths.map(smallPhoto));
  const links = small.data || paths.map(() => null);
  const without = paths.filter((_, i) => !links[i]);
  if (!without.length) return small;
  const full = await photoLinks(db, without);
  if (full.error) return full;
  const rest = new Map(without.map((path, i) => [path, full.data[i]]));
  return {
    data: paths.map((path, i) => links[i] || rest.get(path)),
    error: null,
  };
}
