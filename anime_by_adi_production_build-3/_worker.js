// Cloudflare Pages / Workers Edge Backend (_worker.js)
// Runs live right inside Cloudflare when uploaded via Direct Upload ZIP or Wrangler.
// Provides live streaming resolvers (AnimeVilla + AnimeSalt), AniList, MangaDex, Cinemeta, and image proxy.

const ANILIST_URL = 'https://graphql.anilist.co';
const MANGADEX_URL = 'https://api.mangadex.org';
const CINEMETA_URL = 'https://v3-cinemeta.strem.io';
const ARM_URL = 'https://arm.haglund.dev/api/v2/ids';
const KITSU_URL = 'https://kitsu.io/api/edge';

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

const MD_HEADERS = {
  'User-Agent': 'Aadhi/1.0 (https://aadhi.app)',
  Accept: 'application/json',
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function jsonRes(data, status = 200, maxAge = 300) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': maxAge > 0 ? `public, max-age=${maxAge}` : 'no-store',
      ...CORS_HEADERS,
    },
  });
}

function isSafeHttpUrl(raw) {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function decodeBase64Utf8(b64) {
  try {
    const clean = b64.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(clean);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return '';
  }
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&#0?38;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function normalizeTitleStr(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\b(season|part|cour|arc)\s*\d+\b/gi, '')
    .replace(/\b\d+(st|nd|rd|th)\s+season\b/gi, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractSeasonNum(title) {
  const m1 = String(title || '').match(/\bseason\s+(\d+)\b/i);
  if (m1) return Math.max(1, Number(m1[1]));
  const m2 = String(title || '').match(/\b(\d+)(?:st|nd|rd|th)\s+season\b/i);
  if (m2) return Math.max(1, Number(m2[1]));
  return 1;
}

function extractIframes(html) {
  const urls = [];
  const re = /<iframe[^>]+(?:src|data-src)=["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const src = decodeHtmlEntities(m[1]).trim();
    if (src) urls.push(src);
  }
  return urls;
}

function proxyImg(rawUrl, referer) {
  if (!rawUrl) return '';
  if (rawUrl.startsWith('/api/proxy/image')) return rawUrl;
  const params = new URLSearchParams({ url: rawUrl });
  if (referer) params.set('referer', referer);
  return `/api/proxy/image?${params.toString()}`;
}

async function fetchWithTimeout(url, opts = {}, ms = 6000) {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(id);
  }
}

// ---------------------------------------------------------------------------
// Live AnimeVilla Resolver (playdrive.vip + animevilla.org -> avstream.org / sweetberries)
// ---------------------------------------------------------------------------
async function resolveAnimeVilla(title, romaji, ep, isMovie, malId) {
  const streams = [];
  const seen = new Set();
  const push = (entry) => {
    if (!isSafeHttpUrl(entry.url) || seen.has(entry.url)) return;
    seen.add(entry.url);
    streams.push(entry);
  };

  // 1. Direct PlayDrive check (multi-audio Hindi/Eng/JP/TA/TE used by AnimeVilla)
  if (!isMovie && Number.isFinite(malId) && malId > 0) {
    const paddedEp = String(Math.max(1, ep)).padStart(2, '0');
    const playdriveUrl = `https://playdrive.vip/anime/embed/${malId}/${paddedEp}`;
    try {
      const r = await fetchWithTimeout(playdriveUrl, { headers: BROWSER_HEADERS }, 5000);
      if (r.ok) {
        const html = await r.text();
        if (html.length > 5000 && !/404 Not Found|Embed domain only/i.test(html)) {
          push({
            id: 'animevilla-playdrive',
            name: 'AnimeVilla HD (Multi-Audio)',
            language: 'hindi',
            note: 'Hindi · English · Japanese · Tamil · Telugu',
            url: playdriveUrl,
          });
        }
      }
    } catch {
      // Fallback to search
    }
  }

  // 2. Live search on animevilla.org
  if (streams.length === 0) {
    const searchTerms = Array.from(
      new Set([
        normalizeTitleStr(title),
        normalizeTitleStr(title).split(':')[0].trim(),
        normalizeTitleStr(romaji),
      ].filter((t) => t.length >= 2))
    );
    const season = extractSeasonNum(title || romaji);
    let matchedAnimeUrl = '';

    for (const term of searchTerms) {
      try {
        const sRes = await fetchWithTimeout(
          `https://animevilla.org/search?s_keyword=${encodeURIComponent(term)}`,
          { headers: BROWSER_HEADERS },
          5500
        );
        if (!sRes.ok) continue;
        const sHtml = await sRes.text();
        const linkRe = /href=["'](https:\/\/animevilla\.org\/anime\/[^"'#]+)["']/gi;
        const candidates = [];
        let m;
        while ((m = linkRe.exec(sHtml)) !== null) {
          const href = decodeHtmlEntities(m[1]);
          const slug = href.split('/').filter(Boolean).pop() || '';
          const label = normalizeTitleStr(slug.replace(/-/g, ' '));
          const isMovSlug = slug.includes('movie');
          if (isMovie !== isMovSlug) continue;

          let score = 0;
          if (label === term || slug.includes(term.replace(/\s+/g, '-'))) score += 80;
          else if (label.includes(term) || term.includes(label)) score += 50;
          else {
            const words = term.split(' ').filter((w) => w.length > 2);
            score += words.filter((w) => slug.includes(w)).length * 15;
          }
          if (season > 1 && slug.includes(`season-${season}`)) score += 25;
          if (season === 1 && /season-[2-9]/.test(slug)) score -= 35;
          if (score > 0 && !candidates.some((c) => c.href === href)) {
            candidates.push({ href, score });
          }
        }
        candidates.sort((a, b) => b.score - a.score);
        if (candidates[0]?.score >= 30) {
          matchedAnimeUrl = candidates[0].href;
          break;
        }
      } catch {
        // Next term
      }
    }

    if (matchedAnimeUrl) {
      try {
        const pageRes = await fetchWithTimeout(matchedAnimeUrl, { headers: BROWSER_HEADERS }, 5500);
        const pageHtml = pageRes.ok ? await pageRes.text() : '';
        if (pageHtml) {
          const avMatch = pageHtml.match(/href=["'](https:\/\/avstream\.org\/[^"'#\s]+)["']/i);
          const watchMatch = pageHtml.match(/href=["'](https:\/\/animevilla\.org\/watch\/[^"'#\s]+)["']/i);

          if (avMatch?.[1]) {
            const avBase = decodeHtmlEntities(avMatch[1]);
            const epUrl = isMovie
              ? avBase
              : `${avBase}${avBase.includes('?') ? '&' : '?'}ep=${encodeURIComponent(String(ep))}`;
            const avRes = await fetchWithTimeout(epUrl, { headers: BROWSER_HEADERS }, 5500);
            if (avRes.ok) {
              const avHtml = await avRes.text();
              extractIframes(avHtml).forEach((src, idx) => {
                push({
                  id: `animevilla-av-${idx}`,
                  name: 'AnimeVilla Stream HD',
                  language: 'hindi',
                  note: 'Live from AnimeVilla · Hindi / Multi-Audio',
                  url: src,
                });
              });
            }
          }

          if (streams.length === 0 && watchMatch?.[1]) {
            const wRes = await fetchWithTimeout(decodeHtmlEntities(watchMatch[1]), { headers: BROWSER_HEADERS }, 5500);
            if (wRes.ok) {
              const wHtml = await wRes.text();
              const embRe = /data-embed-id=["']([^"']+)["']/gi;
              let em;
              let idx = 0;
              while ((em = embRe.exec(wHtml)) !== null) {
                const parts = em[1].split(':');
                if (parts[1]) {
                  const decodedUrl = decodeBase64Utf8(parts[1]).trim();
                  if (isSafeHttpUrl(decodedUrl)) {
                    push({
                      id: `animevilla-direct-${idx}`,
                      name: idx === 0 ? 'AnimeVilla Direct HD' : `AnimeVilla Mirror ${idx + 1}`,
                      language: 'hindi',
                      note: 'Direct HLS Player · Hindi Dubbed',
                      url: decodedUrl,
                    });
                    idx++;
                  }
                }
              }
            }
          }
        }
      } catch {
        // Ignore
      }
    }
  }

  return streams;
}

// ---------------------------------------------------------------------------
// Live AnimeSalt Resolver (animesalt.cx -> ravok.buzz / abyssplayer.com)
// ---------------------------------------------------------------------------
async function resolveAnimeSalt(title, romaji, ep, isMovie) {
  const streams = [];
  const rawQuery = normalizeTitleStr(title || romaji);
  if (!rawQuery) return streams;

  const season = extractSeasonNum(title || romaji);
  const searchTerms = Array.from(
    new Set([rawQuery, rawQuery.split(':')[0].trim(), normalizeTitleStr(romaji)].filter((t) => t.length >= 2))
  );

  let matchedHref = '';
  let saltOrigin = 'https://animesalt.pw';
  for (const term of searchTerms) {
    try {
      let r = await fetchWithTimeout(
        `https://animesalt.pw/?s=${encodeURIComponent(term)}`,
        { headers: BROWSER_HEADERS },
        5500
      ).catch(() => null);
      if (!r || !r.ok) {
        r = await fetchWithTimeout(
          `https://animesalt.cx/?s=${encodeURIComponent(term)}`,
          { headers: BROWSER_HEADERS },
          5500
        );
      }
      if (!r.ok) continue;
      if (r.url) {
        try {
          saltOrigin = new URL(r.url).origin;
        } catch {
          // Keep default
        }
      }
      const html = await r.text();
      const re = /href=["'](https?:\/\/animesalt\.[a-z0-9.-]+\/(?:series|movies)\/[^"'#]+)["']/gi;
      const candidates = [];
      let m;
      while ((m = re.exec(html)) !== null) {
        const href = decodeHtmlEntities(m[1]);
        const isMovLink = href.includes('/movies/');
        if (isMovie !== isMovLink) continue;
        const slugPart = href.split('/').filter(Boolean).pop() || '';
        const label = normalizeTitleStr(slugPart.replace(/-/g, ' '));
        let score = 0;
        if (label === term) score += 100;
        else if (label.includes(term) || term.includes(label)) score += 60;
        else {
          const words = term.split(' ').filter((w) => w.length > 2);
          score += words.filter((w) => label.includes(w)).length * 15;
        }
        if (slugPart.includes('lego') || slugPart.includes('live-action')) score -= 40;
        if (score > 0 && !candidates.some((c) => c.href === href)) {
          candidates.push({ href, score });
        }
      }
      candidates.sort((a, b) => b.score - a.score);
      if (candidates[0]?.score >= 30) {
        matchedHref = candidates[0].href;
        try {
          saltOrigin = new URL(matchedHref).origin;
        } catch {
          // Keep origin
        }
        break;
      }
    } catch {
      // Next term
    }
  }

  if (!matchedHref) return streams;

  const slug = matchedHref.split('/').filter(Boolean).pop() || '';
  const epUrls = isMovie
    ? [matchedHref]
    : [
        `${saltOrigin}/episode/${slug}-${season}x${ep}/`,
        ...(season !== 1 ? [`${saltOrigin}/episode/${slug}-1x${ep}/`] : []),
      ];

  for (const epUrl of epUrls) {
    try {
      const r = await fetchWithTimeout(epUrl, { headers: BROWSER_HEADERS }, 5500);
      if (!r.ok) continue;
      const epHtml = await r.text();
      const iframes = extractIframes(epHtml);

      for (const src of iframes) {
        if (src.includes('player.php?data=')) {
          try {
            const urlObj = new URL(src.startsWith('http') ? src : `${saltOrigin}${src}`);
            const b64 = urlObj.searchParams.get('data');
            if (b64) {
              const decoded = JSON.parse(decodeBase64Utf8(b64));
              if (Array.isArray(decoded)) {
                for (const item of decoded) {
                  const lang = String(item?.language || '').toLowerCase();
                  const link = String(item?.link || '');
                  if (!isSafeHttpUrl(link)) continue;
                  if (lang === 'hindi') {
                    streams.push({
                      id: 'salt-hindi',
                      name: 'Hindi Server HD',
                      language: 'hindi',
                      note: 'Hindi Audio · Mobile & PC',
                      url: link,
                    });
                  } else if (lang === 'english') {
                    streams.push({
                      id: 'salt-english',
                      name: 'English Server HD',
                      language: 'english',
                      note: 'English Audio · Mobile & PC',
                      url: link,
                    });
                  }
                }
              }
            }
          } catch {
            // Skip invalid JSON
          }
        } else if (src.includes('ravok.buzz') && isSafeHttpUrl(src)) {
          streams.push({
            id: 'salt-multi',
            name: 'Multi-Audio (Hindi / Eng)',
            language: 'hindi',
            note: 'Switch Hindi / English inside player',
            url: src,
          });
        }
      }
      if (streams.length > 0) break;
    } catch {
      // Next URL
    }
  }

  return streams;
}

// ---------------------------------------------------------------------------
// MangaDex & Cinemeta Mappers
// ---------------------------------------------------------------------------
function mapMangaDexItem(item) {
  const attrs = item?.attributes || {};
  const titles = attrs.title || {};
  const altTitles = Array.isArray(attrs.altTitles) ? attrs.altTitles : [];
  const enAlt = altTitles.find((t) => t.en)?.en;
  const title = titles.en || enAlt || titles['ja-ro'] || titles.ja || titles.ko || Object.values(titles)[0] || 'Untitled';
  const coverRel = (item.relationships || []).find((r) => r.type === 'cover_art');
  const fileName = coverRel?.attributes?.fileName;
  const rawCover = fileName ? `https://uploads.mangadex.org/covers/${item.id}/${fileName}.512.jpg` : '';
  const lang = attrs.originalLanguage || 'ja';
  const kind = lang === 'ko' ? 'Manhwa' : lang === 'zh' || lang === 'zh-hk' ? 'Manhua' : 'Manga';
  const genres = (attrs.tags || [])
    .filter((t) => t?.attributes?.group === 'genre')
    .map((t) => t.attributes?.name?.en)
    .filter(Boolean);

  return {
    id: item.id,
    title,
    description: attrs.description?.en || Object.values(attrs.description || {})[0] || '',
    cover: rawCover ? proxyImg(rawCover, 'https://mangadex.org/') : '',
    rawCover,
    kind,
    originalLanguage: lang,
    status: attrs.status || 'ongoing',
    year: attrs.year || null,
    lastChapter: attrs.lastChapter || null,
    genres: genres.slice(0, 6),
    rating: attrs.contentRating || 'safe',
  };
}

function mapCinemetaItem(m) {
  const id = m.imdb_id || m.id;
  return {
    id,
    type: m.type === 'series' ? 'tv' : 'movie',
    title: m.name || 'Untitled',
    description: m.description || '',
    poster: m.poster || (id ? `https://images.metahub.space/poster/medium/${id}/img` : ''),
    backdrop: m.background || (id ? `https://images.metahub.space/background/medium/${id}/img` : ''),
    logo: m.logo || (id ? `https://images.metahub.space/logo/medium/${id}/img` : ''),
    year: m.year || (m.releaseInfo ? String(m.releaseInfo).slice(0, 4) : null),
    rating: m.imdbRating ? Number(m.imdbRating) : null,
    genres: Array.isArray(m.genres) ? m.genres : [],
    cast: Array.isArray(m.cast) ? m.cast : [],
    runtime: m.runtime || null,
  };
}

// ---------------------------------------------------------------------------
// Main Cloudflare Pages / Worker Fetch Handler
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === 'OPTIONS' && pathname.startsWith('/api/')) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // 1. Live Anime Streams (AnimeVilla + AnimeSalt)
    if (pathname === '/api/anime/streams') {
      const title = (url.searchParams.get('title') || '').slice(0, 200);
      const romaji = (url.searchParams.get('romaji') || '').slice(0, 200);
      const ep = Math.max(1, Number(url.searchParams.get('ep')) || 1);
      const isMovie = url.searchParams.get('isMovie') === 'true';
      const malId = Number(url.searchParams.get('malId')) || 0;

      try {
        const [villaRes, saltRes] = await Promise.allSettled([
          resolveAnimeVilla(title, romaji, ep, isMovie, malId),
          resolveAnimeSalt(title, romaji, ep, isMovie),
        ]);
        const streams = [];
        const seen = new Set();
        const add = (list) => {
          for (const s of list) {
            if (!isSafeHttpUrl(s.url) || seen.has(s.url)) continue;
            seen.add(s.url);
            streams.push(s);
          }
        };
        if (villaRes.status === 'fulfilled') add(villaRes.value);
        if (saltRes.status === 'fulfilled') add(saltRes.value);
        return jsonRes({ streams }, 200, streams.length > 0 ? 600 : 60);
      } catch {
        return jsonRes({ streams: [] }, 200, 30);
      }
    }

    // 2. AniList GraphQL Proxy
    if (pathname === '/api/anilist' && request.method === 'POST') {
      try {
        const body = await request.json();
        const up = await fetchWithTimeout(
          ANILIST_URL,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'User-Agent': 'Aadhi/1.0',
            },
            body: JSON.stringify({ query: body?.query, variables: body?.variables }),
          },
          10000
        );
        const data = await up.json();
        return jsonRes(data, up.status, 300);
      } catch (err) {
        return jsonRes({ error: err?.message || 'AniList error' }, 502, 0);
      }
    }

    // 3. ARM ID Mapping
    const armMatch = pathname.match(/^\/api\/ids\/anilist\/(\d+)$/);
    if (armMatch) {
      const id = Number(armMatch[1]);
      try {
        const r = await fetchWithTimeout(`${ARM_URL}?source=anilist&id=${id}`, { headers: { 'User-Agent': 'Aadhi/1.0' } }, 6000);
        if (!r.ok) return jsonRes({ anilist: id }, 200, 3600);
        return jsonRes(await r.json(), 200, 86400);
      } catch {
        return jsonRes({ anilist: id }, 200, 300);
      }
    }

    // 4. Anime Episodes + IDs
    const epMatch = pathname.match(/^\/api\/anime\/(\d+)\/episodes$/);
    if (epMatch) {
      const id = Number(epMatch[1]);
      try {
        const query = `query ($id: Int) { Media(id: $id, type: ANIME) { id idMal episodes status nextAiringEpisode { episode } bannerImage coverImage { extraLarge large } streamingEpisodes { title thumbnail url site } } }`;
        const [alRes, armRes] = await Promise.allSettled([
          fetchWithTimeout(
            ANILIST_URL,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify({ query, variables: { id } }),
            },
            9000
          ).then((r) => r.json()),
          fetchWithTimeout(`${ARM_URL}?source=anilist&id=${id}`, { headers: { 'User-Agent': 'Aadhi/1.0' } }, 6000).then((r) =>
            r.ok ? r.json() : null
          ),
        ]);
        const media = alRes.status === 'fulfilled' ? alRes.value?.data?.Media : null;
        const arm = armRes.status === 'fulfilled' ? armRes.value : null;
        let totalEpisodes = media?.episodes || 0;
        if (!totalEpisodes && media?.nextAiringEpisode?.episode) {
          totalEpisodes = Math.max(1, media.nextAiringEpisode.episode - 1);
        }
        const episodeMap = new Map();
        for (const ep of Array.isArray(media?.streamingEpisodes) ? media.streamingEpisodes : []) {
          const mm = String(ep.title || '').match(/Episode\s+(\d+(?:\.\d+)?)\s*(?:-|:)?\s*(.*)/i);
          const num = mm ? Math.floor(Number(mm[1])) : episodeMap.size + 1;
          const cleanTitle = mm && mm[2] ? mm[2].trim() : ep.title || `Episode ${num}`;
          if (num > 0 && !episodeMap.has(num)) {
            episodeMap.set(num, { number: num, title: cleanTitle, thumbnail: ep.thumbnail || null });
          }
        }
        if (arm?.kitsu && episodeMap.size < Math.min(totalEpisodes || 24, 24)) {
          try {
            const kRes = await fetchWithTimeout(
              `${KITSU_URL}/anime/${arm.kitsu}/episodes?page[limit]=20&page[offset]=0`,
              { headers: { Accept: 'application/vnd.api+json' } },
              5000
            );
            if (kRes.ok) {
              const kJson = await kRes.json();
              for (const item of kJson?.data || []) {
                const num = Number(item?.attributes?.number);
                if (!num) continue;
                if (!episodeMap.has(num)) {
                  episodeMap.set(num, {
                    number: num,
                    title: item?.attributes?.canonicalTitle || `Episode ${num}`,
                    thumbnail: item?.attributes?.thumbnail?.original || null,
                  });
                }
              }
              if (!totalEpisodes && kJson?.meta?.count) totalEpisodes = Number(kJson.meta.count);
            }
          } catch {
            // Skip kitsu error
          }
        }
        const count = Math.min(Math.max(totalEpisodes || 0, episodeMap.size, 1), 2000);
        const episodes = [];
        for (let i = 1; i <= count; i++) {
          const found = episodeMap.get(i);
          episodes.push({
            number: i,
            title: found?.title || `Episode ${i}`,
            thumbnail: found?.thumbnail || media?.bannerImage || media?.coverImage?.extraLarge || null,
          });
        }
        const ids = {
          ...(arm || {}),
          anilist: id,
          myanimelist: arm?.myanimelist || media?.idMal || undefined,
        };
        return jsonRes({ episodes, total: count, ids }, 200, 900);
      } catch (err) {
        return jsonRes({ error: err?.message || 'Episodes error' }, 502, 0);
      }
    }

    // 5. Image Proxy (MangaDex / NovelFire)
    if (pathname === '/api/proxy/image') {
      const rawUrl = url.searchParams.get('url') || '';
      const referer = url.searchParams.get('referer') || '';
      if (!isSafeHttpUrl(rawUrl)) return new Response('Invalid image URL', { status: 400 });
      try {
        const parsed = new URL(rawUrl);
        const headers = {
          'User-Agent': parsed.hostname.includes('mangadex') ? 'Aadhi/1.0' : BROWSER_HEADERS['User-Agent'],
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        };
        if (referer) headers.Referer = referer;
        else if (parsed.hostname.includes('mangadex')) headers.Referer = 'https://mangadex.org/';
        else if (parsed.hostname.includes('novelfire')) headers.Referer = 'https://novelfire.net/';
        const up = await fetchWithTimeout(rawUrl, { headers }, 10000);
        if (!up.ok) return new Response('Image error', { status: up.status });
        return new Response(up.body, {
          status: 200,
          headers: {
            'Content-Type': up.headers.get('content-type') || 'image/jpeg',
            'Cache-Control': 'public, max-age=86400',
            ...CORS_HEADERS,
          },
        });
      } catch {
        return new Response('Proxy failed', { status: 502 });
      }
    }

    // 6. MangaDex Proxy Routes
    if (pathname === '/api/manga/home') {
      const kind = (url.searchParams.get('kind') || 'manga').toLowerCase();
      try {
        const langParam = kind === 'manhwa' ? '&originalLanguage[]=ko' : '&originalLanguage[]=ja&originalLanguage[]=ko';
        const base = `includes[]=cover_art&contentRating[]=safe&contentRating[]=suggestive&hasAvailableChapters=true${langParam}`;
        const [tr, la, top] = await Promise.all([
          fetchWithTimeout(`${MANGADEX_URL}/manga?limit=18&order[followedCount]=desc&${base}`, { headers: MD_HEADERS }, 9000).then((r) => r.json()),
          fetchWithTimeout(`${MANGADEX_URL}/manga?limit=18&order[latestUploadedChapter]=desc&${base}`, { headers: MD_HEADERS }, 9000).then((r) => r.json()),
          fetchWithTimeout(`${MANGADEX_URL}/manga?limit=18&order[rating]=desc&${base}`, { headers: MD_HEADERS }, 9000).then((r) => r.json()),
        ]);
        return jsonRes({
          trending: (tr?.data || []).map(mapMangaDexItem),
          latest: (la?.data || []).map(mapMangaDexItem),
          topRated: (top?.data || []).map(mapMangaDexItem),
        }, 200, 600);
      } catch (err) {
        return jsonRes({ error: err?.message || 'MangaDex error' }, 502, 0);
      }
    }

    if (pathname === '/api/manga/search') {
      const q = (url.searchParams.get('q') || '').trim();
      const kind = (url.searchParams.get('kind') || '').toLowerCase();
      const limit = Math.min(Number(url.searchParams.get('limit')) || 24, 48);
      const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);
      try {
        const p = new URLSearchParams();
        p.append('limit', String(limit));
        p.append('offset', String(offset));
        p.append('includes[]', 'cover_art');
        p.append('contentRating[]', 'safe');
        p.append('contentRating[]', 'suggestive');
        if (q) {
          p.append('title', q);
          p.append('order[relevance]', 'desc');
        } else {
          p.append('order[followedCount]', 'desc');
          p.append('hasAvailableChapters', 'true');
        }
        if (kind === 'manhwa') p.append('originalLanguage[]', 'ko');
        else if (kind === 'manga') p.append('originalLanguage[]', 'ja');
        const r = await fetchWithTimeout(`${MANGADEX_URL}/manga?${p.toString()}`, { headers: MD_HEADERS }, 9000);
        const j = await r.json();
        return jsonRes({ results: (j?.data || []).map(mapMangaDexItem), total: j?.total || 0 }, 200, 300);
      } catch (err) {
        return jsonRes({ error: err?.message || 'Manga search error' }, 502, 0);
      }
    }

    const mdDetail = pathname.match(/^\/api\/manga\/detail\/([^/]+)$/);
    if (mdDetail) {
      const id = decodeURIComponent(mdDetail[1]);
      try {
        const r = await fetchWithTimeout(`${MANGADEX_URL}/manga/${encodeURIComponent(id)}?includes[]=cover_art&includes[]=author&includes[]=artist`, { headers: MD_HEADERS }, 9000);
        if (!r.ok) return jsonRes({ error: 'Not found' }, r.status, 0);
        const j = await r.json();
        const base = mapMangaDexItem(j.data);
        const authorRel = (j.data?.relationships || []).find((x) => x.type === 'author');
        const artistRel = (j.data?.relationships || []).find((x) => x.type === 'artist');
        return jsonRes({ ...base, author: authorRel?.attributes?.name || null, artist: artistRel?.attributes?.name || null }, 200, 900);
      } catch (err) {
        return jsonRes({ error: err?.message || 'Manga detail error' }, 502, 0);
      }
    }

    const mdCh = pathname.match(/^\/api\/manga\/chapters\/([^/]+)$/);
    if (mdCh) {
      const id = decodeURIComponent(mdCh[1]);
      const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);
      try {
        const r = await fetchWithTimeout(`${MANGADEX_URL}/manga/${encodeURIComponent(id)}/feed?translatedLanguage[]=en&order[chapter]=desc&limit=100&offset=${offset}&includes[]=scanlation_group`, { headers: MD_HEADERS }, 10000);
        const j = await r.json();
        const chapters = (j?.data || [])
          .filter((ch) => !ch?.attributes?.externalUrl && Number(ch?.attributes?.pages || 0) > 0)
          .map((ch) => {
            const g = (ch.relationships || []).find((x) => x.type === 'scanlation_group');
            return {
              id: ch.id,
              chapter: ch.attributes?.chapter || '0',
              volume: ch.attributes?.volume || null,
              title: ch.attributes?.title || '',
              pages: ch.attributes?.pages || 0,
              publishedAt: ch.attributes?.publishAt || null,
              group: g?.attributes?.name || 'Community',
            };
          });
        return jsonRes({ chapters, total: j?.total || chapters.length }, 200, 300);
      } catch (err) {
        return jsonRes({ error: err?.message || 'Chapters error' }, 502, 0);
      }
    }

    const mdPages = pathname.match(/^\/api\/manga\/pages\/([^/]+)$/);
    if (mdPages) {
      const chapterId = decodeURIComponent(mdPages[1]);
      try {
        const r = await fetchWithTimeout(`${MANGADEX_URL}/at-home/server/${encodeURIComponent(chapterId)}`, { headers: MD_HEADERS }, 10000);
        if (!r.ok) return jsonRes({ error: 'Pages unavailable' }, r.status, 0);
        const j = await r.json();
        const files = j?.chapter?.dataSaver?.length ? j.chapter.dataSaver : j?.chapter?.data || [];
        const folder = j?.chapter?.dataSaver?.length ? 'data-saver' : 'data';
        const pages = files.map((file, idx) => ({
          index: idx + 1,
          url: proxyImg(`${j.baseUrl}/${folder}/${j.chapter.hash}/${file}`, 'https://mangadex.org/'),
        }));
        return jsonRes({ pages }, 200, 600);
      } catch (err) {
        return jsonRes({ error: err?.message || 'Pages error' }, 502, 0);
      }
    }

    // 7. Movies & Web Series (Cinemeta)
    if (pathname === '/api/movies/home') {
      try {
        const [tm, ts, im, is] = await Promise.all([
          fetchWithTimeout(`${CINEMETA_URL}/catalog/movie/top.json`, {}, 8000).then((r) => r.json()),
          fetchWithTimeout(`${CINEMETA_URL}/catalog/series/top.json`, {}, 8000).then((r) => r.json()),
          fetchWithTimeout(`${CINEMETA_URL}/catalog/movie/imdbRating.json`, {}, 8000).then((r) => r.json()),
          fetchWithTimeout(`${CINEMETA_URL}/catalog/series/imdbRating.json`, {}, 8000).then((r) => r.json()),
        ]);
        return jsonRes({
          popularMovies: (tm?.metas || []).slice(0, 20).map(mapCinemetaItem),
          popularSeries: (ts?.metas || []).slice(0, 20).map(mapCinemetaItem),
          topRatedMovies: (im?.metas || []).slice(0, 20).map(mapCinemetaItem),
          topRatedSeries: (is?.metas || []).slice(0, 20).map(mapCinemetaItem),
        }, 200, 900);
      } catch (err) {
        return jsonRes({ error: err?.message || 'Movies error' }, 502, 0);
      }
    }

    if (pathname === '/api/movies/browse') {
      const type = url.searchParams.get('type') === 'tv' ? 'series' : 'movie';
      const catalog = url.searchParams.get('sort') === 'rating' ? 'imdbRating' : 'top';
      const genre = (url.searchParams.get('genre') || '').trim();
      const skip = Math.max(Number(url.searchParams.get('skip')) || 0, 0);
      const extra = [];
      if (genre) extra.push(`genre=${encodeURIComponent(genre)}`);
      if (skip > 0) extra.push(`skip=${skip}`);
      const suffix = extra.length ? `/${extra.join('&')}.json` : '.json';
      try {
        const j = await fetchWithTimeout(`${CINEMETA_URL}/catalog/${type}/${catalog}${suffix}`, {}, 8000).then((r) => r.json());
        return jsonRes({ results: (j?.metas || []).map(mapCinemetaItem) }, 200, 600);
      } catch (err) {
        return jsonRes({ error: err?.message || 'Browse error' }, 502, 0);
      }
    }

    if (pathname === '/api/movies/search') {
      const q = (url.searchParams.get('q') || '').trim();
      if (!q) return jsonRes({ results: [] }, 200, 60);
      try {
        const [mv, tv] = await Promise.all([
          fetchWithTimeout(`${CINEMETA_URL}/catalog/movie/top/search=${encodeURIComponent(q)}.json`, {}, 8000).then((r) => r.json()).catch(() => ({ metas: [] })),
          fetchWithTimeout(`${CINEMETA_URL}/catalog/series/top/search=${encodeURIComponent(q)}.json`, {}, 8000).then((r) => r.json()).catch(() => ({ metas: [] })),
        ]);
        const merged = [...(mv?.metas || []), ...(tv?.metas || [])].map(mapCinemetaItem);
        return jsonRes({ results: merged }, 200, 300);
      } catch (err) {
        return jsonRes({ error: err?.message || 'Search error' }, 502, 0);
      }
    }

    const metaMatch = pathname.match(/^\/api\/movies\/meta\/(movie|tv|series)\/([^/]+)$/);
    if (metaMatch) {
      const type = metaMatch[1] === 'tv' || metaMatch[1] === 'series' ? 'series' : 'movie';
      const id = decodeURIComponent(metaMatch[2]);
      try {
        const j = await fetchWithTimeout(`${CINEMETA_URL}/meta/${type}/${encodeURIComponent(id)}.json`, {}, 8000).then((r) => r.json());
        const m = j?.meta;
        if (!m) return jsonRes({ error: 'Not found' }, 404, 0);
        return jsonRes({
          ...mapCinemetaItem(m),
          videos: Array.isArray(m.videos)
            ? m.videos.map((v) => ({
                id: v.id,
                season: Number(v.season) || 1,
                episode: Number(v.episode || v.number) || 1,
                title: v.name || v.title || `Episode ${v.episode || v.number || 1}`,
                overview: v.overview || '',
                thumbnail: v.thumbnail || '',
                released: v.released || '',
              }))
            : [],
        }, 200, 900);
      } catch (err) {
        return jsonRes({ error: err?.message || 'Meta error' }, 502, 0);
      }
    }

    // 8. Static Assets + SPA Fallback
    if (env && env.ASSETS) {
      try {
        if (pathname === '/' || pathname === '') {
          const homeRes = await env.ASSETS.fetch(new Request(new URL('/index.html', request.url), { method: 'GET' }));
          if (homeRes.ok) return homeRes;
        }
        const assetRes = await env.ASSETS.fetch(request);
        if (assetRes.status === 404 && !pathname.includes('.')) {
          return await env.ASSETS.fetch(new Request(new URL('/index.html', request.url), { method: 'GET' }));
        }
        return assetRes;
      } catch {
        return await env.ASSETS.fetch(new Request(new URL('/index.html', request.url), { method: 'GET' }));
      }
    }

    return new Response('Static assets binding (ASSETS) not configured.', { status: 404 });
  },
};
