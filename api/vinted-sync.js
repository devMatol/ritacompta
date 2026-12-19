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

export async function scrapeLiveVinted(userId = '68815764') {
  const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

  const allAttemptReasons = [];
  let bestPartial = {
    rawItems: [],
    totalEntries: 0,
    reason: null
  };

  for (let seqAttempt = 1; seqAttempt <= MAX_SEQUENCE_ATTEMPTS; seqAttempt++) {
    const baseUrl = VINTED_DOMAINS[(seqAttempt - 1) % VINTED_DOMAINS.length];
    const domainLabel = baseUrl.replace('https://www.', '');
    const memberUrl = `${baseUrl}/member/${userId}-nuzhdinari`;
    const attemptErrors = [];
    const cookieMap = new Map();

    // 1. Visit homepage to initialize basic session cookies
    try {
      const homeRes = await fetch(baseUrl, {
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
        console.warn(`[attempt ${seqAttempt} ${domainLabel}] Vinted home HTTP ${homeRes.status}`);
      }
      collectSetCookies(homeRes, cookieMap);
    } catch (e) {
      attemptErrors.push(`home:network(${e.message || e})`);
      console.warn(`[attempt ${seqAttempt} ${domainLabel}] Vinted home fetch warning:`, e);
    }

    // 2. Visit member page to get fresh OAuth access_token_web
    try {
      const memberRes = await fetch(memberUrl, {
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
        console.warn(`[attempt ${seqAttempt} ${domainLabel}] Vinted member HTTP ${memberRes.status}`);
      }
      collectSetCookies(memberRes, cookieMap);
    } catch (e) {
      attemptErrors.push(`member:network(${e.message || e})`);
      console.warn(`[attempt ${seqAttempt} ${domainLabel}] Vinted member fetch warning:`, e);
    }

    const cookieHeader = Array.from(cookieMap.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
    const accessToken = cookieMap.get('access_token_web');
    if (!accessToken) {
      attemptErrors.push('member:no_access_token_web');
      console.warn(`[attempt ${seqAttempt} ${domainLabel}] Vinted access_token_web missing from cookies`);
    }

    // 3. Paginated wardrobe fetch with per_page=96 (max supported by Vinted)
    let allRawItems = [];
    let page = 1;
    let totalPages = 1;
    let totalEntries = 0;
    let scrapeComplete = true;

    while (page <= totalPages && page <= 12) {
      let pageSuccess = false;
      let pageAttempt = 0;
      let lastPageReason = 'unknown';

      while (!pageSuccess && pageAttempt < 3) {
        pageAttempt++;
        try {
          const apiRes = await fetch(`${baseUrl}/api/v2/wardrobe/${userId}/items?page=${page}&per_page=96`, {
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
            console.warn(`[attempt ${seqAttempt} ${domainLabel}] Vinted page ${page} retry ${pageAttempt} HTTP status: ${apiRes.status}`);
            // On 401/403, retrying with the same stale cookies/token rarely helps; break to restart full sequence on next domain
            if (apiRes.status === 401 || apiRes.status === 403) {
              break;
            }
            await sleep(500 * pageAttempt);
            continue;
          }

          const contentType = apiRes.headers.get('content-type') || '';
          if (!contentType.includes('application/json')) {
            lastPageReason = `non-JSON(${contentType || 'empty'})`;
            console.warn(`[attempt ${seqAttempt} ${domainLabel}] Vinted page ${page} retry ${pageAttempt} returned non-JSON (${contentType})`);
            await sleep(500 * pageAttempt);
            continue;
          }

          const data = await apiRes.json();
          const items = data.items || [];
          if (data.pagination) {
            totalPages = data.pagination.total_pages || totalPages;
            totalEntries = data.pagination.total_entries || totalEntries;
          }

          allRawItems.push(...items);
          pageSuccess = true;
        } catch (e) {
          lastPageReason = `network(${e.message || e})`;
          console.warn(`[attempt ${seqAttempt} ${domainLabel}] Error on wardrobe page ${page} (retry ${pageAttempt}):`, e);
          await sleep(500 * pageAttempt);
        }
      }

      if (!pageSuccess) {
        scrapeComplete = false;
        attemptErrors.push(`page${page}:${lastPageReason}`);
        console.error(`[attempt ${seqAttempt} ${domainLabel}] Page ${page} failed: ${lastPageReason}`);
        break;
      }

      page++;
      await sleep(200);
    }

    const isComplete = allRawItems.length > 0 && scrapeComplete && (totalEntries === 0 || allRawItems.length >= totalEntries);
    if (isComplete) {
      const formatted = formatRawItems(allRawItems);
      return {
        items: formatted,
        source: 'live',
        isComplete: true,
        totalEntries: totalEntries || formatted.length,
        reason: null
      };
    }

    const attemptSummary = `attempt${seqAttempt}(${domainLabel})[${attemptErrors.join(', ') || `incomplete:${allRawItems.length}/${totalEntries}`}]`;
    allAttemptReasons.push(attemptSummary);

    if (allRawItems.length > bestPartial.rawItems.length) {
      bestPartial = {
        rawItems: allRawItems,
        totalEntries,
        reason: attemptSummary
      };
    }

    if (seqAttempt < MAX_SEQUENCE_ATTEMPTS) {
      const backoffMs = 800 * seqAttempt;
      console.warn(`Vinted full sequence attempt ${seqAttempt} failed (${attemptSummary}). Retrying in ${backoffMs}ms...`);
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
