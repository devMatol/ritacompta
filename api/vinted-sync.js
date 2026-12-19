import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.VITE_SUPABASE_URL || 'https://sxyygtonjhywltoieegd.supabase.co';
const SUPABASE_KEY = process.env.VITE_SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InN4eXlndG9uamh5d2x0b2llZWdkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTI5NTA5ODIsImV4cCI6MjEwODUyNjk4Mn0.UW4Q-5s_ejiAUiPDvFP-a14P5-Jv-BYudOK8mdNH754';

let _client = null;
function getClient() {
  if (!_client) {
    const options = typeof globalThis.WebSocket === 'undefined'
      ? { realtime: { transport: class NoopWebSocket {} } }
      : {};
    _client = createClient(SUPABASE_URL, SUPABASE_KEY, options);
  }
  return _client;
}

// In-memory cache to prevent hammering Vinted within seconds (only complete live scrapes)
let cache = {
  timestamp: 0,
  data: null,
  totalEntries: 0,
  isComplete: false
};

const MAX_SEQUENCE_ATTEMPTS = 3;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function collectSetCookies(res, cookieMap) {
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  cookies.forEach(c => {
    const [part] = c.split(';');
    const [k, ...v] = part.split('=');
    if (k && v.length > 0) cookieMap.set(k.trim(), v.join('='));
  });
}

function formatRawItems(rawItems) {
  return rawItems.map(i => {
    let priceNum = 20;
    if (i.price && typeof i.price === 'object') {
      priceNum = parseFloat(i.price.amount) || 20;
    } else if (i.price) {
      priceNum = parseFloat(i.price) || 20;
    }

    const photoUrl = (i.photos && i.photos.length > 0)
      ? (i.photos[0].url || i.photos[0].full_size_url || '')
      : '';

    const ts = i.photos?.[0]?.high_resolution?.timestamp;
    const pubDate = ts ? new Date(ts * 1000).toISOString().split('T')[0] : '2026-09-01';

    return {
      id: String(i.id),
      title: i.title || '',
      brand: (typeof i.brand === 'string' ? i.brand : i.brand?.title) || i.brand_title || 'Vintage',
      condition: (typeof i.status === 'string' ? i.status : i.status?.title) || 'Très bon état',
      size: (typeof i.size === 'string' ? i.size : i.size?.title) || i.size_title || 'M',
      price: priceNum,
      photo: photoUrl,
      url: `https://www.vinted.fr/items/${i.id}`,
      publishedDate: pubDate
    };
  });
}

const VINTED_DOMAINS = [
  'https://www.vinted.fr',
  'https://www.vinted.be',
  'https://www.vinted.es'
];

function buildFetchUrl(targetUrl, scraperApiKey, sessionNumber) {
  if (!scraperApiKey) return targetUrl;
  return `https://api.scraperapi.com?api_key=${encodeURIComponent(scraperApiKey)}&url=${encodeURIComponent(targetUrl)}&keep_headers=true&session_number=${sessionNumber}&country_code=fr`;
}

async function runSingleSequence({ userId, baseUrl, scraperApiKey, attemptIndex }) {
  const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const domainLabel = baseUrl.replace('https://www.', '') + (scraperApiKey ? '+scraperapi' : '');
  const memberUrl = `${baseUrl}/member/${userId}-nuzhdinari`;
  const sessionNumber = Math.floor(Math.random() * 900000) + 100000;
  const attemptErrors = [];
  const cookieMap = new Map();

  // 1. Visit homepage to initialize session cookies (and often access_token_web directly)
  try {
    const homeRes = await fetch(buildFetchUrl(baseUrl, scraperApiKey, sessionNumber), {
      headers: {
        'User-Agent': userAgent,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none'
      }
    });
    if (!homeRes.ok) {
      attemptErrors.push(`home:HTTP ${homeRes.status}`);
      console.warn(`[attempt ${attemptIndex} ${domainLabel}] Vinted home HTTP ${homeRes.status}`);
    }
    collectSetCookies(homeRes, cookieMap);
  } catch (e) {
    attemptErrors.push(`home:network(${e.message || e})`);
    console.warn(`[attempt ${attemptIndex} ${domainLabel}] Vinted home fetch warning:`, e);
  }

  // 2. Visit member page ONLY if access_token_web was not already returned by homepage (saves latency & credits)
  if (!cookieMap.has('access_token_web')) {
    try {
      const memberRes = await fetch(buildFetchUrl(memberUrl, scraperApiKey, sessionNumber), {
        headers: {
          'User-Agent': userAgent,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7',
          'Referer': `${baseUrl}/`,
          'Upgrade-Insecure-Requests': '1',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'same-origin',
          'Cookie': Array.from(cookieMap.entries()).map(([k, v]) => `${k}=${v}`).join('; ')
        }
      });
      if (!memberRes.ok) {
        attemptErrors.push(`member:HTTP ${memberRes.status}`);
        console.warn(`[attempt ${attemptIndex} ${domainLabel}] Vinted member HTTP ${memberRes.status}`);
      }
      collectSetCookies(memberRes, cookieMap);
    } catch (e) {
      attemptErrors.push(`member:network(${e.message || e})`);
      console.warn(`[attempt ${attemptIndex} ${domainLabel}] Vinted member fetch warning:`, e);
    }
  }

  const cookieHeader = Array.from(cookieMap.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  const accessToken = cookieMap.get('access_token_web');
  if (!accessToken) {
    attemptErrors.push('member:no_access_token_web');
    console.warn(`[attempt ${attemptIndex} ${domainLabel}] Vinted access_token_web missing from cookies`);
  }

  const fetchWardrobePage = async (page) => {
    let lastPageReason = 'unknown';
    const maxRetries = scraperApiKey ? 2 : 3;

    for (let pageAttempt = 1; pageAttempt <= maxRetries; pageAttempt++) {
      try {
        const target = `${baseUrl}/api/v2/wardrobe/${userId}/items?page=${page}&per_page=96`;
        const apiRes = await fetch(buildFetchUrl(target, scraperApiKey, sessionNumber), {
          headers: {
            'User-Agent': userAgent,
            'Accept': 'application/json, text/plain, */*',
            'Accept-Language': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7',
            'Referer': memberUrl,
            'Origin': baseUrl,
            'Sec-Fetch-Dest': 'empty',
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Site': 'same-origin',
            'Cookie': cookieHeader,
            ...(accessToken ? { 'Authorization': `Bearer ${accessToken}` } : {})
          }
        });

        if (!apiRes.ok) {
          lastPageReason = `HTTP ${apiRes.status}`;
          console.warn(`[attempt ${attemptIndex} ${domainLabel}] Vinted page ${page} retry ${pageAttempt} HTTP status: ${apiRes.status}`);
          if (apiRes.status === 401 || apiRes.status === 403) {
            break;
          }
          await sleep(500 * pageAttempt);
          continue;
        }

        const contentType = apiRes.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) {
          lastPageReason = `non-JSON(${contentType || 'empty'})`;
          console.warn(`[attempt ${attemptIndex} ${domainLabel}] Vinted page ${page} retry ${pageAttempt} returned non-JSON (${contentType})`);
          await sleep(500 * pageAttempt);
          continue;
        }

        const data = await apiRes.json();
        return { ok: true, items: data.items || [], pagination: data.pagination || null };
      } catch (e) {
        lastPageReason = `network(${e.message || e})`;
        console.warn(`[attempt ${attemptIndex} ${domainLabel}] Error on wardrobe page ${page} (retry ${pageAttempt}):`, e);
        await sleep(500 * pageAttempt);
      }
    }

    return { ok: false, reason: lastPageReason, items: [], pagination: null };
  };

  // 3. Fetch page 1 first to discover total_pages and total_entries
  const p1 = await fetchWardrobePage(1);
  if (!p1.ok) {
    attemptErrors.push(`page1:${p1.reason}`);
    return {
      rawItems: [],
      totalEntries: 0,
      isComplete: false,
      summary: `attempt${attemptIndex}(${domainLabel})[${attemptErrors.join(', ')}]`
    };
  }

  const allRawItems = [...p1.items];
  const totalPages = Math.min(p1.pagination?.total_pages || 1, 12);
  const totalEntries = p1.pagination?.total_entries || allRawItems.length;
  let scrapeComplete = true;

  // 4. Fetch remaining pages (in parallel when using ScraperAPI to stay fast within serverless timeout)
  if (totalPages > 1) {
    const remainingPages = [];
    for (let p = 2; p <= totalPages; p++) remainingPages.push(p);

    if (scraperApiKey) {
      const results = await Promise.all(remainingPages.map(p => fetchWardrobePage(p)));
      results.forEach((res, idx) => {
        if (res.ok) {
          allRawItems.push(...res.items);
        } else {
          scrapeComplete = false;
          attemptErrors.push(`page${remainingPages[idx]}:${res.reason}`);
        }
      });
    } else {
      for (const p of remainingPages) {
        await sleep(200);
        const res = await fetchWardrobePage(p);
        if (res.ok) {
          allRawItems.push(...res.items);
        } else {
          scrapeComplete = false;
          attemptErrors.push(`page${p}:${res.reason}`);
          break;
        }
      }
    }
  }

  const isComplete = allRawItems.length > 0 && scrapeComplete && (totalEntries === 0 || allRawItems.length >= totalEntries);
  return {
    rawItems: allRawItems,
    totalEntries,
    isComplete,
    summary: isComplete
      ? null
      : `attempt${attemptIndex}(${domainLabel})[${attemptErrors.join(', ') || `incomplete:${allRawItems.length}/${totalEntries}`}]`
  };
}

export async function scrapeLiveVinted(userId = '68815764') {
  const scraperApiKey = (process.env.SCRAPER_API_KEY || '').trim();

  // Execution plan:
  // - If SCRAPER_API_KEY is set: 1 fast direct try on vinted.fr (0 credits), then up to 2 attempts via ScraperAPI.
  // - Otherwise: 3 direct attempts rotating EU domains (vinted.fr, vinted.be, vinted.es).
  const plan = scraperApiKey
    ? [
        { baseUrl: 'https://www.vinted.fr', scraperApiKey: '' },
        { baseUrl: 'https://www.vinted.fr', scraperApiKey },
        { baseUrl: 'https://www.vinted.fr', scraperApiKey }
      ]
    : VINTED_DOMAINS.slice(0, MAX_SEQUENCE_ATTEMPTS).map(baseUrl => ({ baseUrl, scraperApiKey: '' }));

  const allAttemptReasons = [];
  let bestPartial = {
    rawItems: [],
    totalEntries: 0,
    reason: null
  };

  for (let i = 0; i < plan.length; i++) {
    const seqAttempt = i + 1;
    const { baseUrl, scraperApiKey: stepKey } = plan[i];
    const result = await runSingleSequence({
      userId,
      baseUrl,
      scraperApiKey: stepKey,
      attemptIndex: seqAttempt
    });

    if (result.isComplete) {
      const formatted = formatRawItems(result.rawItems);
      return {
        items: formatted,
        source: 'live',
        isComplete: true,
        totalEntries: result.totalEntries || formatted.length,
        reason: null
      };
    }

    if (result.summary) {
      allAttemptReasons.push(result.summary);
    }

    if (result.rawItems.length > bestPartial.rawItems.length) {
      bestPartial = {
        rawItems: result.rawItems,
        totalEntries: result.totalEntries,
        reason: result.summary
      };
    }

    if (seqAttempt < plan.length) {
      const backoffMs = stepKey ? 1000 : 400;
      console.warn(`Vinted sequence attempt ${seqAttempt} failed (${result.summary}). Retrying in ${backoffMs}ms...`);
      await sleep(backoffMs);
    }
  }

  // If at least one attempt returned partial live items, return them marked incomplete (never clear local DB on partial)
  if (bestPartial.rawItems.length > 0) {
    const formatted = formatRawItems(bestPartial.rawItems);
    return {
      items: formatted,
      source: 'live',
      isComplete: false,
      totalEntries: bestPartial.totalEntries || formatted.length,
      reason: allAttemptReasons.join(' | ')
    };
  }

  // Fallback to Supabase if all 3 live sequence attempts returned nothing
  const { data: dbItems, error: dbError } = await getClient().from('vinted_catalog').select('*');
  if (dbError) {
    console.error('Supabase vinted_catalog fallback select error:', dbError);
  }
  const fallbackItems = (dbItems || []).map(d => ({
    ...d,
    publishedDate: d.published_date || d.publishedDate || '2026-09-01'
  }));

  return {
    items: fallbackItems,
    source: 'db_fallback',
    isComplete: false,
    totalEntries: fallbackItems.length,
    reason: allAttemptReasons.join(' | ') || 'No items returned from Vinted API'
  };
}

export default async function handler(req, res) {
  // CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const userId = req.query?.user_id || '68815764';
  const force = req.query?.force === 'true' || req.query?.force === '1';

  // Return cached result only if it was a complete live scrape fetched less than 30s ago (unless force=true)
  const now = Date.now();
  if (!force && cache.data && cache.isComplete && (now - cache.timestamp < 30000)) {
    return res.status(200).json({
      success: true,
      stale: false,
      source: 'live',
      isComplete: true,
      totalEntries: cache.totalEntries,
      count: cache.data.length,
      cached: true,
      reason: null,
      items: cache.data
    });
  }

  try {
    const { items: formatted, source, isComplete, totalEntries, reason } = await scrapeLiveVinted(userId);

    // Only cache complete live scrapes
    if (source === 'live' && isComplete) {
      cache = {
        timestamp: now,
        data: formatted,
        totalEntries,
        isComplete: true
      };
    }

    // Only synchronize Supabase vinted_catalog when we actually got live items from Vinted
    if (source === 'live' && formatted.length > 0) {
      try {
        const liveIds = new Set(formatted.map(f => f.id));

        // CRITICAL SAFETY CHECK:
        // Only delete items from Supabase if the live scrape was 100% complete.
        // If the scrape was partial (e.g. network hiccup on page 2), NEVER delete items!
        if (isComplete) {
          const { data: currentRows, error: selectError } = await getClient().from('vinted_catalog').select('id');
          if (selectError) {
            console.error('Supabase vinted_catalog select error:', selectError);
          } else if (currentRows && currentRows.length > 0) {
            const removedIds = currentRows.filter(r => !liveIds.has(String(r.id))).map(r => r.id);
            if (removedIds.length > 0) {
              const { error: deleteError } = await getClient().from('vinted_catalog').delete().in('id', removedIds);
              if (deleteError) {
                console.error('Supabase vinted_catalog delete error:', deleteError);
              }
            }
          }
        }

        // Upsert fresh items
        const rowsToUpsert = formatted.map(f => ({
          id: f.id,
          title: f.title,
          brand: f.brand,
          condition: f.condition,
          size: f.size,
          price: f.price,
          photo: f.photo,
          url: f.url
        }));

        // Upsert in batches of 50 to avoid payload size issues
        for (let i = 0; i < rowsToUpsert.length; i += 50) {
          const batch = rowsToUpsert.slice(i, i + 50);
          const { error: upsertError } = await getClient().from('vinted_catalog').upsert(batch);
          if (upsertError) {
            console.error(`Supabase vinted_catalog upsert error (batch ${Math.floor(i / 50) + 1}):`, upsertError);
          }
        }

        // Refresh photo URLs on stock items whose vinted_id is still live (unless already permanently archived in Storage)
        const livePhotoById = new Map(formatted.map(f => [String(f.id), f.photo]));
        const { data: stockRows, error: stockSelectError } = await getClient()
          .from('items')
          .select('id, vinted_id, photo');
        if (stockSelectError) {
          console.error('Supabase items select error during photo refresh:', stockSelectError);
        } else if (stockRows && stockRows.length > 0) {
          const updates = stockRows.filter(row => {
            if (!row.vinted_id) return false;
            if (typeof row.photo === 'string' && row.photo.includes('/storage/v1/object/public/photos/')) return false;
            const freshPhoto = livePhotoById.get(String(row.vinted_id));
            return Boolean(freshPhoto && freshPhoto !== row.photo);
          });
          for (const row of updates) {
            const freshPhoto = livePhotoById.get(String(row.vinted_id));
            const { error: photoUpdateError } = await getClient()
              .from('items')
              .update({ photo: freshPhoto })
              .eq('id', row.id);
            if (photoUpdateError) {
              console.error(`Supabase items photo refresh error for ${row.id}:`, photoUpdateError);
            }
          }
        }
      } catch (dbErr) {
        console.error('Supabase sync exception in vinted-sync:', dbErr);
      }
    }

    if (source === 'db_fallback') {
      return res.status(200).json({
        success: false,
        stale: true,
        source: 'db_fallback',
        isComplete: false,
        totalEntries,
        count: formatted.length,
        cached: false,
        reason,
        items: formatted
      });
    }

    return res.status(200).json({
      success: true,
      stale: false,
      source: 'live',
      isComplete,
      totalEntries,
      count: formatted.length,
      cached: false,
      reason: reason || null,
      items: formatted
    });
  } catch (error) {
    console.error('Error in vinted-sync handler:', error);
    return res.status(500).json({
      success: false,
      stale: true,
      source: 'db_fallback',
      isComplete: false,
      totalEntries: 0,
      count: 0,
      cached: false,
      reason: String(error),
      error: String(error),
      items: []
    });
  }
}
