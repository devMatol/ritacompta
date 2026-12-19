import { db } from '../db';
import { getSupabaseConfig, cloudBulkAddItems } from '../db/supabase';
import { Item, VintedItem } from '../types';

export function isPermanentPhotoUrl(url?: string | null): boolean {
  return typeof url === 'string' && url.includes('/storage/v1/object/public/photos/');
}

export interface PhotoArchiveTarget {
  itemId?: string;
  vintedId: string;
  photoUrl: string;
}

export interface PhotoArchiveResponseItem {
  ok: boolean;
  vintedId: string;
  itemId?: string;
  publicUrl?: string;
  skipped?: boolean;
  existed?: boolean;
  error?: string;
}

/**
 * Ask the Vercel API (/api/archive-photo) to download a single photo server-side
 * and persist it into Supabase Storage (bucket 'photos', <vintedId>.jpg).
 * Returns the permanent public URL on success, or null on failure.
 */
export async function archiveSinglePhotoViaApi(target: PhotoArchiveTarget): Promise<string | null> {
  if (!target.vintedId || !target.photoUrl) return null;
  if (isPermanentPhotoUrl(target.photoUrl)) return target.photoUrl;

  try {
    const res = await fetch('/api/archive-photo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(target)
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (json?.success && typeof json.publicUrl === 'string' && json.publicUrl) {
      if (target.itemId) {
        await db.items.update(target.itemId, { photo: json.publicUrl });
      }
      return json.publicUrl;
    }
  } catch (err) {
    console.warn('Archive photo API warning:', err);
  }
  return null;
}

/**
 * Archive a batch of photos via /api/archive-photo in chunks of 15
 * and update local Dexie items with the permanent Supabase Storage URLs.
 */
export async function archivePhotosBatchViaApi(targets: PhotoArchiveTarget[]): Promise<number> {
  const validTargets = targets.filter(
    t => t.vintedId && t.photoUrl && !isPermanentPhotoUrl(t.photoUrl)
  );
  if (validTargets.length === 0) return 0;

  let archivedCount = 0;
  const CHUNK_SIZE = 15;

  for (let i = 0; i < validTargets.length; i += CHUNK_SIZE) {
    const chunk = validTargets.slice(i, i + CHUNK_SIZE);
    try {
      const res = await fetch('/api/archive-photo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: chunk })
      });
      if (!res.ok) continue;

      const json = await res.json();
      const results: PhotoArchiveResponseItem[] = Array.isArray(json?.results) ? json.results : [];

      for (const r of results) {
        if (r.ok && r.publicUrl && r.itemId) {
          archivedCount++;
          await db.items.update(r.itemId, { photo: r.publicUrl });
        }
      }
    } catch (err) {
      console.warn('Batch photo archive chunk failed:', err);
    }
  }

  return archivedCount;
}

/**
 * On live Vinted sync (or cloud sync):
 * 1) For every stock item with a vintedId still present in the live catalog,
 *    refresh item.photo with the fresh catalog URL if it's not yet permanently archived.
 * 2) Trigger background server-side archiving into Supabase Storage ('photos' bucket)
 *    so photos survive after listings are sold or deleted.
 */
export async function refreshAndArchiveStockPhotos(liveCatalog: VintedItem[]): Promise<void> {
  if (!liveCatalog || liveCatalog.length === 0) return;

  const liveById = new Map<string, VintedItem>();
  for (const v of liveCatalog) {
    if (v.id) liveById.set(String(v.id), v);
  }

  const localItems = await db.items.toArray();
  const refreshedItems: Item[] = [];
  const toArchive: PhotoArchiveTarget[] = [];

  for (const item of localItems) {
    if (!item.vintedId) continue;
    const liveItem = liveById.get(String(item.vintedId));
    if (!liveItem || !liveItem.photo) continue;

    // Never downgrade an already-permanent Supabase Storage URL
    if (isPermanentPhotoUrl(item.photo)) continue;

    // Step (a): refresh item.photo with the fresh live URL immediately
    if (item.photo !== liveItem.photo) {
      refreshedItems.push({ ...item, photo: liveItem.photo });
    }

    // Step (b): queue for permanent Supabase Storage archiving
    toArchive.push({
      itemId: item.id,
      vintedId: String(item.vintedId),
      photoUrl: liveItem.photo
    });
  }

  if (refreshedItems.length > 0) {
    await db.items.bulkPut(refreshedItems);
    if (getSupabaseConfig().isConfigured) {
      await cloudBulkAddItems(refreshedItems);
    }
    console.log(`Refreshed ${refreshedItems.length} stock item photos from live Vinted catalog.`);
  }

  if (toArchive.length > 0) {
    // Non-blocking background archiving so the UI stays instant
    void archivePhotosBatchViaApi(toArchive).then(count => {
      if (count > 0) {
        console.log(`Archived ${count} stock item photos to Supabase Storage.`);
      }
    });
  }
}
