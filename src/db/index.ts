import Dexie, { type Table } from 'dexie';
import { Item, Sale, VintedItem } from '../types';
import { guessCategory } from '../services/matching';
import { getSupabaseConfig } from './supabase';
import { refreshAndArchiveStockPhotos } from '../services/photoArchive';

export interface VintedSyncResult {
  items: VintedItem[];
  source: 'live';
  isComplete: boolean;
  totalEntries: number;
  reason?: string | null;
}

export class KozhaDatabase extends Dexie {
  items!: Table<Item, string>;
  sales!: Table<Sale, string>;
  vintedCatalog!: Table<VintedItem, string>;

  constructor() {
    super('KozhaDB');
    this.version(1).stores({
      items: 'id, brand, title, category, purchaseDate',
      sales: 'id, brand, channel, saleDate',
      vintedCatalog: 'id, brand, title'
    });
  }
}

export const db = new KozhaDatabase();

// Load verified live items from Rita's Vinted wardrobe into vintedCatalog
export async function loadRealVintedDressing(force = false): Promise<VintedSyncResult> {
  const url = force ? `/api/vinted-sync?force=true&t=${Date.now()}` : `/api/vinted-sync?t=${Date.now()}`;

  let liveRes: Response;
  try {
    liveRes = await fetch(url);
  } catch (networkErr: any) {
    throw new Error(`Impossible de joindre l'API Vinted (${networkErr?.message || 'erreur réseau'})`);
  }

  let json: any = null;
  try {
    json = await liveRes.json();
  } catch {
    throw new Error(`Réponse invalide de l'API Vinted (HTTP ${liveRes.status})`);
  }

  if (!liveRes.ok || json?.source !== 'live' || !json?.success || !Array.isArray(json?.items) || json.items.length === 0) {
    const reason = json?.reason || json?.error || `HTTP ${liveRes.status}`;
    throw new Error(`Synchro Vinted impossible : ${reason}`);
  }

  const liveItems: VintedItem[] = json.items;
  const isComplete = Boolean(json.isComplete);
  const totalEntries = typeof json.totalEntries === 'number' ? json.totalEntries : liveItems.length;

  if (isComplete) {
    await db.transaction('rw', db.vintedCatalog, async () => {
      await db.vintedCatalog.clear();
      await db.vintedCatalog.bulkPut(liveItems);
    });
    console.log(`Live Vinted sync complete: ${liveItems.length} items loaded directly from Vinted.`);
  } else {
    await db.transaction('rw', db.vintedCatalog, async () => {
      await db.vintedCatalog.bulkPut(liveItems);
    });
    console.warn(`Live Vinted sync partial (${liveItems.length}/${totalEntries}): merged without clearing local catalog.`);
  }

  const updatedCatalog = await db.vintedCatalog.toArray();

  // Refresh stock item photos from fresh live catalog & trigger background permanent Storage archiving
  void refreshAndArchiveStockPhotos(liveItems);

  return {
    items: updatedCatalog,
    source: 'live',
    isComplete,
    totalEntries,
    reason: json.reason ?? null
  };
}

// Automatically populate the active inventory with Rita's 120 items if empty
export async function seedInitialInventoryIfEmpty(): Promise<number> {
  try {
    const count = await db.items.count();
    if (count > 0) return count;

    const res = await fetch('/rita_vinted_dressing.json');
    if (!res.ok) return 0;
    const vntItems: VintedItem[] = await res.json();

    const initialItems: Item[] = vntItems.map((vnt, idx) => ({
      id: `RITA-${String(idx + 1).padStart(3, '0')}`,
      brand: vnt.brand,
      title: vnt.title,
      category: guessCategory(vnt.title),
      size: vnt.size || 'M',
      source: 'Vinted Dressing',
      purchasePrice: null,
      targetPrice: vnt.price,
      photo: vnt.photo,
      purchaseDate: vnt.publishedDate || new Date().toISOString().split('T')[0],
      publishedDate: vnt.publishedDate,
      costExplicitlySet: false
    }));

    await db.transaction('rw', db.items, async () => {
      await db.items.bulkPut(initialItems);
    });

    console.log(`Initial active inventory seeded with ${initialItems.length} items.`);
    return initialItems.length;
  } catch (err) {
    console.error('Error seeding initial inventory:', err);
    return 0;
  }
}

export async function initDatabase() {
  try {
    await db.open();

    const countVinted = await db.vintedCatalog.count();
    if (countVinted === 0) {
      try {
        await loadRealVintedDressing();
      } catch (e) {
        console.warn('Initial live Vinted sync failed (relying on cloud sync if configured):', e);
      }
    }

    // Only seed fallback local stock if Supabase is NOT configured and local stock is empty
    const { isConfigured } = getSupabaseConfig();
    const countItems = await db.items.count();
    if (!isConfigured && countItems === 0) {
      await seedInitialInventoryIfEmpty();
    }
  } catch (e) {
    console.error('Database initialization error:', e);
  }
}

export async function clearAllDatabase() {
  await db.transaction('rw', [db.items, db.sales, db.vintedCatalog], async () => {
    await db.items.clear();
    await db.sales.clear();
    await db.vintedCatalog.clear();
  });
}
