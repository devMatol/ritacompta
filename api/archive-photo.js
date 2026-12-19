import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.VITE_SUPABASE_URL || 'https://sxyygtonjhywltoieegd.supabase.co';
const SUPABASE_KEY = process.env.VITE_SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InN4eXlndG9uamh5d2x0b2llZWdkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTI5NTA5ODIsImV4cCI6MjEwODUyNjk4Mn0.UW4Q-5s_ejiAUiPDvFP-a14P5-Jv-BYudOK8mdNH754';
const BUCKET_NAME = 'photos';
const PUBLIC_STORAGE_PREFIX = `${SUPABASE_URL}/storage/v1/object/public/${BUCKET_NAME}/`;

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

export function isPermanentPhotoUrl(url) {
  return typeof url === 'string' && url.includes(`/storage/v1/object/public/${BUCKET_NAME}/`);
}

function sanitizeVintedId(vintedId) {
  return String(vintedId || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

export function getPermanentPhotoUrl(vintedId) {
  const safeId = sanitizeVintedId(vintedId);
  if (!safeId) return '';
  return `${PUBLIC_STORAGE_PREFIX}${safeId}.jpg`;
}

let bucketChecked = false;
async function ensureBucket(client) {
  if (bucketChecked) return;
  bucketChecked = true;
  try {
    await client.storage.createBucket(BUCKET_NAME, {
      public: true,
      fileSizeLimit: 5242880,
      allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp']
    });
  } catch {
    // Bucket already exists or anon key cannot create buckets (bucket created via SQL migration)
  }
}

export async function archiveSinglePhoto({ vintedId, photoUrl, itemId }, client = getClient()) {
  const safeId = sanitizeVintedId(vintedId);
  if (!safeId) {
    return { ok: false, vintedId, itemId, error: 'Missing or invalid vintedId' };
  }

  const publicUrl = getPermanentPhotoUrl(safeId);
  const filePath = `${safeId}.jpg`;

  // Already using permanent Storage URL
  if (isPermanentPhotoUrl(photoUrl)) {
    return { ok: true, vintedId: safeId, itemId, publicUrl: photoUrl, skipped: true };
  }

  await ensureBucket(client);

  // Fast check: if file already exists in Storage, reuse it without re-downloading from Vinted
  let alreadyExists = false;
  try {
    const headRes = await fetch(publicUrl, { method: 'HEAD' });
    if (headRes.ok) {
      alreadyExists = true;
    }
  } catch {
    // Ignore HEAD error and proceed to download/upload
  }

  if (!alreadyExists) {
    if (!photoUrl || typeof photoUrl !== 'string' || !photoUrl.startsWith('http')) {
      return { ok: false, vintedId: safeId, itemId, error: 'Missing or invalid photoUrl' };
    }

    let imgRes;
    try {
      imgRes = await fetch(photoUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          'Referer': 'https://www.vinted.fr/'
        }
      });
    } catch (fetchErr) {
      return { ok: false, vintedId: safeId, itemId, error: `Download network error: ${fetchErr.message || fetchErr}` };
    }

    if (!imgRes.ok) {
      return { ok: false, vintedId: safeId, itemId, status: imgRes.status, error: `Download HTTP ${imgRes.status}` };
    }

    const rawContentType = (imgRes.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
    const contentType = ['image/jpeg', 'image/png', 'image/webp'].includes(rawContentType)
      ? rawContentType
      : 'image/jpeg';

    const arrayBuffer = await imgRes.arrayBuffer();
    if (!arrayBuffer || arrayBuffer.byteLength === 0) {
      return { ok: false, vintedId: safeId, itemId, error: 'Downloaded image is empty' };
    }

    const buffer = Buffer.from(arrayBuffer);
    const { error: uploadError } = await client.storage
      .from(BUCKET_NAME)
      .upload(filePath, buffer, {
        contentType,
        upsert: true,
        cacheControl: '31536000'
      });

    if (uploadError) {
      console.error(`Supabase Storage upload error for ${filePath}:`, uploadError);
      return { ok: false, vintedId: safeId, itemId, error: uploadError.message || String(uploadError) };
    }
  }

  // Persist permanent URL in Supabase items table if itemId is provided
  if (itemId) {
    const { error: updateError } = await client
      .from('items')
      .update({ photo: publicUrl })
      .eq('id', itemId);

    if (updateError) {
      console.error(`Supabase items photo update error for ${itemId}:`, updateError);
    }
  }

  return { ok: true, vintedId: safeId, itemId, publicUrl, existed: alreadyExists };
}

export async function archivePhotoBatch(entries, concurrency = 5, client = getClient()) {
  const results = [];
  for (let i = 0; i < entries.length; i += concurrency) {
    const slice = entries.slice(i, i + concurrency);
    const sliceResults = await Promise.all(
      slice.map(entry => archiveSinglePhoto(entry, client))
    );
    results.push(...sliceResults);
  }
  return results;
}

async function parseJsonBody(req) {
  if (req.body && typeof req.body === 'object') {
    return req.body;
  }
  if (typeof req.body === 'string' && req.body.trim()) {
    return JSON.parse(req.body);
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  try {
    const body = await parseJsonBody(req);
    const client = getClient();

    // Batch mode: { items: [{ vintedId, photoUrl, itemId? }, ...] }
    if (Array.isArray(body.items)) {
      const limited = body.items.slice(0, 25);
      const results = await archivePhotoBatch(limited, 5, client);
      const archived = results.filter(r => r.ok).length;
      const failed = results.length - archived;
      return res.status(200).json({
        success: true,
        archived,
        failed,
        results
      });
    }

    // Backfill mode: { mode: 'backfill', limit?: number }
    if (body.mode === 'backfill') {
      const limit = Math.min(Math.max(Number(body.limit) || 20, 1), 30);
      const [{ data: stockItems, error: itemsErr }, { data: catalogItems, error: catErr }] = await Promise.all([
        client.from('items').select('id, vinted_id, photo'),
        client.from('vinted_catalog').select('id, photo')
      ]);

      if (itemsErr || catErr) {
        return res.status(500).json({
          success: false,
          error: (itemsErr || catErr)?.message || 'Supabase query failed'
        });
      }

      const catalogMap = new Map((catalogItems || []).map(c => [String(c.id), c.photo]));
      const candidates = (stockItems || [])
        .filter(item => item.vinted_id && !isPermanentPhotoUrl(item.photo) && catalogMap.has(String(item.vinted_id)))
        .slice(0, limit)
        .map(item => ({
          itemId: item.id,
          vintedId: String(item.vinted_id),
          photoUrl: catalogMap.get(String(item.vinted_id)) || item.photo
        }));

      const results = await archivePhotoBatch(candidates, 5, client);
      const archived = results.filter(r => r.ok).length;
      return res.status(200).json({
        success: true,
        processed: results.length,
        archived,
        failed: results.length - archived,
        results
      });
    }

    // Single photo mode: { vintedId, photoUrl, itemId? }
    const result = await archiveSinglePhoto(
      { vintedId: body.vintedId, photoUrl: body.photoUrl, itemId: body.itemId },
      client
    );
    return res.status(result.ok ? 200 : 422).json({
      success: result.ok,
      ...result
    });
  } catch (error) {
    console.error('Error in archive-photo handler:', error);
    return res.status(500).json({
      success: false,
      error: String(error)
    });
  }
}
