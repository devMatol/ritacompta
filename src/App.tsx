import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, initDatabase, loadRealVintedDressing, seedInitialInventoryIfEmpty } from './db';
import { Item, Sale, VintedItem } from './types';
import { Header, TabType } from './components/Header';
import { DashboardTab } from './components/DashboardTab';
import { InventoryTab } from './components/InventoryTab';
import { SalesTab } from './components/SalesTab';
import { AddPieceTab } from './components/AddPieceTab';
import { VintedReconciliationTab } from './components/VintedReconciliationTab';
import { SaleModal } from './components/SaleModal';
import { InstallPwaModal } from './components/InstallPwaModal';
import { CloudSyncModal } from './components/CloudSyncModal';
import { cleanStr, guessCategory, isVintedItemImported, isSameVintedItem } from './services/matching';
import { getNextAvailableItemId } from './services/itemUtils';
import {
  archiveSinglePhotoViaApi,
  archivePhotosBatchViaApi,
  refreshAndArchiveStockPhotos
} from './services/photoArchive';
import {
  getSupabaseConfig,
  getSupabaseClient,
  cloudFetchItems,
  cloudAddItem,
  cloudBulkAddItems,
  cloudUpdateItemPrice,
  cloudDeleteItem,
  cloudFetchSales,
  cloudAddSale,
  cloudFetchVintedCatalog,
  cloudSeedVintedCatalog
} from './db/supabase';

export const App: React.FC = () => {
  // Sales Dashboard is in first position by default
  const [activeTab, setActiveTab] = useState<TabType>('dashboard');

  // Cloud Database Sync state
  const [isCloudModalOpen, setIsCloudModalOpen] = useState(false);
  const [isCloudConnected, setIsCloudConnected] = useState(false);

  // PWA Install state
  const [deferredPrompt, setDeferredPrompt] = useState<any>(null);
  const [isInstallModalOpen, setIsInstallModalOpen] = useState(false);
  const [isIos, setIsIos] = useState(false);
  const [isStandalone, setIsStandalone] = useState(false);

  // Sale Modal state
  const [saleModalOpen, setSaleModalOpen] = useState(false);
  const [selectedItemForSale, setSelectedItemForSale] = useState<Item | null>(null);
  const [suggestedSalePrice, setSuggestedSalePrice] = useState<number | undefined>(undefined);
  const [suggestedSaleChannel, setSuggestedSaleChannel] = useState<string>('Vinted');
  const [inventoryFilterResetToken, setInventoryFilterResetToken] = useState(0);

  // IndexedDB Live Queries
  const items = useLiveQuery(() => db.items.toArray(), []) || [];
  const sales = useLiveQuery(() => db.sales.orderBy('saleDate').reverse().toArray(), []) || [];
  const vintedCatalog = useLiveQuery(() => db.vintedCatalog.toArray(), []) || [];

  // Count of items sold or missing on Vinted
  const soldOrMissingCount = useMemo(() => {
    return items.filter(item => !vintedCatalog.some(vnt => isSameVintedItem(item, vnt))).length;
  }, [items, vintedCatalog]);

  // Helper: remove from local Dexie any item whose id is already present in sales
  const purgeSoldItemsFromLocalDb = useCallback(async (extraSoldIds?: Iterable<string>) => {
    const [localItems, localSales] = await Promise.all([
      db.items.toArray(),
      db.sales.toArray()
    ]);
    const soldIds = new Set<string>(
      localSales.map(s => s.itemId).filter((id): id is string => Boolean(id))
    );
    if (extraSoldIds) {
      for (const id of extraSoldIds) {
        if (id) soldIds.add(id);
      }
    }
    const idsToDelete = localItems.filter(i => soldIds.has(i.id)).map(i => i.id);
    if (idsToDelete.length > 0) {
      await db.items.bulkDelete(idsToDelete);
      console.log(`Purged ${idsToDelete.length} already-sold item(s) from local Dexie.`);
    }
    return soldIds;
  }, []);

  // Cloud Sync Handler
  const syncWithCloud = useCallback(async () => {
    const { isConfigured } = getSupabaseConfig();
    if (!isConfigured) {
      setIsCloudConnected(false);
      await purgeSoldItemsFromLocalDb();
      return;
    }

    const client = getSupabaseClient();
    if (!client) {
      setIsCloudConnected(false);
      await purgeSoldItemsFromLocalDb();
      return;
    }

    try {
      setIsCloudConnected(true);

      // 1. Fetch remote sales FIRST so we know every sold itemId (local + cloud) before reconciling items
      const localSalesBeforeSync = await db.sales.toArray();
      const remoteSales = await cloudFetchSales();
      const soldItemIds = new Set<string>(
        localSalesBeforeSync.map(s => s.itemId).filter((id): id is string => Boolean(id))
      );

      if (remoteSales) {
        for (const s of remoteSales) {
          if (s.itemId) soldItemIds.add(s.itemId);
        }

        if (remoteSales.length > 0) {
          const remoteSaleIds = new Set(remoteSales.map(s => s.id));
          const salesToDelete = localSalesBeforeSync.filter(s => !remoteSaleIds.has(s.id)).map(s => s.id);
          if (salesToDelete.length > 0) {
            await db.sales.bulkDelete(salesToDelete);
          }
          await db.sales.bulkPut(remoteSales);
        } else if (localSalesBeforeSync.length > 0) {
          for (const s of localSalesBeforeSync) {
            await cloudAddSale(s);
          }
        }
      }

      // 2. Fetch remote items and merge into local Dexie without ever resurrecting deleted/sold items
      const remoteItems = await cloudFetchItems();
      if (remoteItems) {
        if (remoteItems.length > 0) {
          const localItems = await db.items.toArray();
          const localMap = new Map(localItems.map(i => [i.id, i]));
          const remoteIds = new Set(remoteItems.map(i => i.id));

          // Only push local items absent from cloud if they were created locally and never synced yet (pendingSync === true)
          // and NEVER push an item whose id is in sales (local or cloud).
          const pendingLocalOnly = localItems.filter(
            i => !remoteIds.has(i.id) && i.pendingSync === true && !soldItemIds.has(i.id)
          );
          const staleLocalOnlyIds = localItems
            .filter(i => !remoteIds.has(i.id) && (i.pendingSync !== true || soldItemIds.has(i.id)))
            .map(i => i.id);

          if (staleLocalOnlyIds.length > 0) {
            await db.items.bulkDelete(staleLocalOnlyIds);
          }

          if (pendingLocalOnly.length > 0) {
            const pushedOk = await cloudBulkAddItems(pendingLocalOnly);
            if (pushedOk) {
              await db.items.bulkPut(pendingLocalOnly.map(i => ({ ...i, pendingSync: false })));
            }
          }

          // Smart merge: Never overwrite an existing valid local price with null, and never keep already-sold items locally.
          const mergedItems: Item[] = [];
          const toPushToCloud: Item[] = [];

          for (const remote of remoteItems) {
            if (soldItemIds.has(remote.id)) continue;

            const local = localMap.get(remote.id);
            const localHasRealPrice = local && typeof local.purchasePrice === 'number' && !isNaN(local.purchasePrice) && local.purchasePrice > 0;

            if (remote.purchasePrice === null && localHasRealPrice) {
              const merged = { ...local, pendingSync: false };
              mergedItems.push(merged);
              toPushToCloud.push(merged);
            } else {
              mergedItems.push({ ...remote, pendingSync: false });
            }
          }

          if (mergedItems.length > 0) {
            await db.items.bulkPut(mergedItems);
          }
          if (toPushToCloud.length > 0) {
            await cloudBulkAddItems(toPushToCloud);
          }
        } else {
          // If remote is empty, ensure local is seeded if empty, then push only unsynced non-sold items
          const localCount = await db.items.count();
          if (localCount === 0) {
            await seedInitialInventoryIfEmpty();
          }
          const localItems = await db.items.toArray();
          const itemsToPush = localItems.filter(i => i.pendingSync === true && !soldItemIds.has(i.id));
          if (itemsToPush.length > 0) {
            const pushedOk = await cloudBulkAddItems(itemsToPush);
            if (pushedOk) {
              await db.items.bulkPut(itemsToPush.map(i => ({ ...i, pendingSync: false })));
            }
          }
        }
      }

      // Always purge any item from local Dexie whose id is present in sales
      await purgeSoldItemsFromLocalDb(soldItemIds);

      // 3. Fetch remote Vinted catalog (never overwrite local catalog with a smaller remote snapshot)
      const remoteCatalog = await cloudFetchVintedCatalog();
      const localCatalog = await db.vintedCatalog.toArray();
      let effectiveCatalog = localCatalog;
      if (remoteCatalog && remoteCatalog.length > 0) {
        if (remoteCatalog.length >= localCatalog.length) {
          await db.transaction('rw', db.vintedCatalog, async () => {
            await db.vintedCatalog.clear();
            await db.vintedCatalog.bulkPut(remoteCatalog);
          });
          effectiveCatalog = remoteCatalog;
        } else {
          console.warn(
            `Cloud Vinted catalog skipped (${remoteCatalog.length} items) because local catalog has more items (${localCatalog.length}).`
          );
        }
      } else if (localCatalog.length > 0) {
        await cloudSeedVintedCatalog(localCatalog);
      }

      // 4. Backfill permanent Storage photos for stock items still live in catalog
      if (effectiveCatalog.length > 0) {
        void refreshAndArchiveStockPhotos(effectiveCatalog);
      }
    } catch (e) {
      console.error('Error during cloud sync:', e);
    }
  }, []);

  // Init DB, Cloud & Realtime on Mount
  useEffect(() => {
    initDatabase().then(() => purgeSoldItemsFromLocalDb());

    // Purge legacy 0 values in local Dexie so old cache never corrupts cloud (preserve explicit 0)
    db.items.toArray().then(localItems => {
      const itemsToFix = localItems.filter(i => i.purchasePrice !== null && Number(i.purchasePrice) <= 0 && i.costExplicitlySet !== true);
      if (itemsToFix.length > 0) {
        itemsToFix.forEach(i => {
          db.items.update(i.id, { purchasePrice: null, costExplicitlySet: false });
        });
      }
    });

    // Auto-link existing stock items to their Vinted ID if missing
    Promise.all([db.items.toArray(), db.vintedCatalog.toArray()]).then(([localItems, vntList]) => {
      if (localItems.length > 0 && vntList.length > 0) {
        const toLink: Item[] = [];
        localItems.forEach(item => {
          if (!item.vintedId) {
            const matched = vntList.find(v => isSameVintedItem(item, v));
            if (matched) {
              toLink.push({ ...item, vintedId: matched.id });
            }
          }
        });
        if (toLink.length > 0) {
          db.items.bulkPut(toLink);
          if (getSupabaseConfig().isConfigured) {
            cloudBulkAddItems(toLink);
          }
        }
      }
    });

    // Check iOS & standalone
    const ua = window.navigator.userAgent.toLowerCase();
    setIsIos(/iphone|ipad|ipod/.test(ua));
    setIsStandalone(
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as any).standalone === true
    );

    // Initial cloud sync
    syncWithCloud();

    // Real-time subscription across all devices
    const client = getSupabaseClient();
    let channel: any = null;

    if (client) {
      channel = client
        .channel('kozha-realtime-changes')
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'items' },
          async (payload) => {
            if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') {
              const r = payload.new;
              const localSales = await db.sales.toArray();
              if (localSales.some(s => s.itemId === r.id)) {
                await db.items.delete(r.id);
                return;
              }
              const hasCost = r.purchase_price !== null && r.purchase_price !== undefined && r.purchase_price !== '';
              const numPrice = hasCost ? Number(r.purchase_price) : null;
              const remotePrice = (numPrice !== null && !isNaN(numPrice) && numPrice >= 0) ? numPrice : null;

              // Price protection: if remote is null, never wipe out a valid local price
              const localExisting = await db.items.get(r.id);
              const localHasPrice = localExisting && typeof localExisting.purchasePrice === 'number' && localExisting.purchasePrice >= 0 && localExisting.costExplicitlySet === true;
              const finalPrice = (remotePrice === null && localHasPrice)
                ? localExisting.purchasePrice
                : remotePrice;

              await db.items.put({
                id: r.id,
                brand: r.brand,
                title: r.title,
                category: r.category,
                size: r.size || '',
                source: r.source || 'Flea Market',
                purchasePrice: finalPrice,
                targetPrice: Number(r.target_price) || 0,
                photo: r.photo || '',
                purchaseDate: r.purchase_date || '',
                vintedId: r.vinted_id,
                costExplicitlySet: finalPrice !== null,
                pendingSync: false
              });
            } else if (payload.eventType === 'DELETE') {
              await db.items.delete(payload.old.id);
            }
          }
        )
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'sales' },
          async (payload) => {
            if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') {
              const r = payload.new;
              await db.sales.put({
                id: r.id,
                itemId: r.item_id,
                brand: r.brand,
                title: r.title,
                channel: r.channel,
                salePrice: Number(r.sale_price) || 0,
                purchasePrice: Number(r.purchase_price) || 0,
                photo: r.photo || '',
                saleDate: r.sale_date,
                purchaseDate: r.purchase_date,
                paymentMethod: r.payment_method
              });
              if (r.item_id) {
                await db.items.delete(r.item_id);
              }
            }
          }
        )
        .subscribe();
    }

    // PWA beforeinstallprompt
    const handleBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e);
    };
    window.addEventListener('beforeinstallprompt', handleBeforeInstall);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstall);
      if (client && channel) {
        client.removeChannel(channel);
      }
    };
  }, [syncWithCloud, purgeSoldItemsFromLocalDb]);

  const handleNativeInstall = async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        setDeferredPrompt(null);
        setIsStandalone(true);
      }
    }
  };

  // Handlers with Cloud Propagation
  const handleAddItem = async (newItem: Item): Promise<Item> => {
    // 1. Fetch fresh list of items and sales directly from database to avoid any stale closure
    const [freshLocalItems, freshLocalSales] = await Promise.all([
      db.items.toArray(),
      db.sales.toArray()
    ]);

    // Check remote Supabase max RITA id if configured
    const remoteKnownIds: string[] = [];
    if (getSupabaseConfig().isConfigured) {
      try {
        const client = getSupabaseClient();
        if (client) {
          const { data } = await client
            .from('items')
            .select('id')
            .like('id', 'RITA-%')
            .order('id', { ascending: false })
            .limit(30);
          if (data) {
            remoteKnownIds.push(...data.map(d => d.id));
          }
        }
      } catch (err) {
        console.warn('Could not fetch remote IDs for collision check:', err);
      }
    }

    const guaranteedId = getNextAvailableItemId(freshLocalItems, freshLocalSales, remoteKnownIds);

    const pieceToSave: Item = {
      ...newItem,
      id: guaranteedId,
      purchaseDate: newItem.purchaseDate || new Date().toISOString().split('T')[0],
      costExplicitlySet: newItem.purchasePrice !== null && newItem.purchasePrice !== undefined,
      pendingSync: true
    };

    // 2. Put into local Dexie (put safely avoids any primary key collision)
    await db.items.put(pieceToSave);

    // 3. Immediately propagate to Supabase
    if (getSupabaseConfig().isConfigured) {
      const cloudRes = await cloudAddItem(pieceToSave);
      if (cloudRes.success) {
        await db.items.update(pieceToSave.id, { pendingSync: false });
      } else {
        console.error('Supabase cloudAddItem failed:', cloudRes.error);
        alert(`Attention : la pièce #${pieceToSave.id} a été enregistrée sur votre appareil, mais la synchronisation cloud a retourné : ${cloudRes.error}`);
      }
    }

    // 4. Reset filters in inventory tab and navigate
    setInventoryFilterResetToken(prev => prev + 1);
    setActiveTab('inventory');

    return pieceToSave;
  };

  const handleOpenSaleModal = (item: Item, suggestedPrice?: number, channel?: string) => {
    setSelectedItemForSale(item);
    setSuggestedSalePrice(suggestedPrice);
    setSuggestedSaleChannel(channel || 'Vinted');
    setSaleModalOpen(true);
  };

  const handleConfirmSale = async (
    item: Item,
    salePrice: number,
    channel: string,
    paymentMethod?: string
  ) => {
    const newSale: Sale = {
      id: `SALE-0${sales.length + 1}`,
      itemId: item.id,
      brand: item.brand,
      title: item.title,
      channel,
      salePrice,
      purchasePrice: item.purchasePrice ?? 0,
      photo: item.photo,
      saleDate: new Date().toISOString().split('T')[0],
      purchaseDate: item.purchaseDate,
      publishedDate: item.publishedDate || item.purchaseDate,
      paymentMethod
    };

    await db.items.delete(item.id);
    await db.sales.put(newSale);

    if (getSupabaseConfig().isConfigured) {
      const saleRes = await cloudAddSale(newSale);
      if (!saleRes.success) {
        console.error('Supabase cloudAddSale failed:', saleRes.error);
        alert(`Erreur de synchronisation cloud lors de l'enregistrement de la vente #${newSale.id} : ${saleRes.error || 'erreur inconnue'}`);
      } else {
        const delRes = await cloudDeleteItem(item.id);
        if (!delRes.success) {
          console.error('Supabase cloudDeleteItem failed:', delRes.error);
          alert(`La vente #${newSale.id} a été enregistrée dans le cloud, mais la suppression de la pièce #${item.id} du stock cloud a échoué : ${delRes.error || 'erreur inconnue'}`);
        }
      }
    }

    setActiveTab('dashboard');
  };

  const handleDeleteItem = async (itemId: string) => {
    await db.items.delete(itemId);
    if (getSupabaseConfig().isConfigured) {
      await cloudDeleteItem(itemId);
    }
  };

  const handleBulkImportAll = async () => {
    // Only import pieces that are NOT already in stock and NOT in sales
    const missingVinted = vintedCatalog.filter(v => !isVintedItemImported(v, items, sales));
    if (missingVinted.length === 0) {
      alert("Toutes les pièces de ce dressing Vinted sont déjà importées dans votre stock ou vos ventes.");
      return;
    }

    const existingIds = new Set([
      ...items.map(i => i.id),
      ...sales.map(s => s.itemId).filter(Boolean)
    ]);
    let nextNum = items.length + sales.length + 1;

    const newItems: Item[] = [];
    for (const vnt of missingVinted) {
      while (existingIds.has(`RITA-${String(nextNum).padStart(3, '0')}`)) {
        nextNum++;
      }
      const newId = `RITA-${String(nextNum).padStart(3, '0')}`;
      existingIds.add(newId);

      newItems.push({
        id: newId,
        brand: vnt.brand,
        title: vnt.title,
        category: guessCategory(vnt.title),
        size: vnt.size || 'M',
        source: 'Vinted Dressing',
        purchasePrice: null, // Initial cost empty (needs cost)
        targetPrice: vnt.price,
        photo: vnt.photo,
        purchaseDate: vnt.publishedDate || new Date().toISOString().split('T')[0],
        publishedDate: vnt.publishedDate,
        vintedId: vnt.id,
        costExplicitlySet: false,
        pendingSync: true
      });
      nextNum++;
    }

    if (newItems.length > 0) {
      // bulkPut guarantees safe import without aborting on collision
      await db.items.bulkPut(newItems);
      if (getSupabaseConfig().isConfigured) {
        const pushedOk = await cloudBulkAddItems(newItems);
        if (pushedOk) {
          await db.items.bulkPut(newItems.map(it => ({ ...it, pendingSync: false })));
        }
      }
      // Archive imported photos to permanent Supabase Storage in background
      void archivePhotosBatchViaApi(
        newItems
          .filter((it): it is Item & { vintedId: string; photo: string } => Boolean(it.vintedId && it.photo))
          .map(it => ({ itemId: it.id, vintedId: String(it.vintedId), photoUrl: it.photo }))
      );
      alert(`Succès !\n${newItems.length} nouvelle(s) pièce(s) importée(s) dans l'inventaire actif.\nLes coûts d'achat sont à définir.`);
      setActiveTab('inventory');
    }
  };

  const handleUpdatePurchasePrice = async (itemId: string, newPrice: number | null) => {
    const validPrice = (newPrice !== null && newPrice !== undefined && (newPrice as any) !== '' && !isNaN(Number(newPrice)) && Number(newPrice) >= 0)
      ? Number(newPrice)
      : null;
    await db.items.update(itemId, {
      purchasePrice: validPrice,
      costExplicitlySet: validPrice !== null
    });
    if (getSupabaseConfig().isConfigured) {
      await cloudUpdateItemPrice(itemId, validPrice);
    }
  };

  const handleQuickAddVintedToCompta = async (vnt: VintedItem) => {
    if (isVintedItemImported(vnt, items, sales)) {
      alert(`"${vnt.brand} - ${vnt.title}" est déjà dans votre stock ou vos ventes.`);
      return;
    }

    const existingIds = new Set([
      ...items.map(i => i.id),
      ...sales.map(s => s.itemId).filter(Boolean)
    ]);
    let nextNum = items.length + sales.length + 1;
    while (existingIds.has(`RITA-${String(nextNum).padStart(3, '0')}`)) {
      nextNum++;
    }
    const newId = `RITA-${String(nextNum).padStart(3, '0')}`;

    // Archive photo server-side into permanent Supabase Storage before saving (fallback to vnt.photo if unavailable)
    const archivedPhotoUrl = vnt.photo
      ? await archiveSinglePhotoViaApi({ vintedId: vnt.id, photoUrl: vnt.photo })
      : null;

    const newItem: Item = {
      id: newId,
      brand: vnt.brand,
      title: vnt.title,
      category: guessCategory(vnt.title),
      size: vnt.size || 'M',
      source: 'Vinted Dressing',
      purchasePrice: null,
      targetPrice: vnt.price,
      photo: archivedPhotoUrl || vnt.photo,
      purchaseDate: vnt.publishedDate || new Date().toISOString().split('T')[0],
      publishedDate: vnt.publishedDate,
      vintedId: vnt.id,
      costExplicitlySet: false,
      pendingSync: true
    };

    await db.items.put(newItem);
    if (getSupabaseConfig().isConfigured) {
      const cloudRes = await cloudAddItem(newItem);
      if (cloudRes.success) {
        await db.items.update(newItem.id, { pendingSync: false });
      } else {
        console.error('Supabase cloudAddItem failed during quick import:', cloudRes.error);
      }
    }
    alert(`"${vnt.brand} - ${vnt.title}" importé dans le stock (coût d'achat à définir).`);
  };

  return (
    <div className="min-h-screen flex flex-col bg-canvas text-primary">
      
      {/* Header with Navigation Pills, Mobile Burger Menu, and Status Dot */}
      <Header
        activeTab={activeTab}
        onTabChange={setActiveTab}
        itemsCount={items.length}
        salesCount={sales.length}
        vintedActionCount={soldOrMissingCount}
        onOpenInstallModal={() => setIsInstallModalOpen(true)}
        onOpenCloudModal={() => setIsCloudModalOpen(true)}
        onSyncNow={syncWithCloud}
        isStandalone={isStandalone}
        isCloudConnected={isCloudConnected}
      />

      <main className="max-w-[1320px] w-full mx-auto px-4 sm:px-6 py-5 sm:py-7 flex-1">
        {/* Tab Views */}
        <div className="animate-fade-in">
          {activeTab === 'dashboard' && (
            <DashboardTab
              sales={sales}
              items={items}
              vintedCatalog={vintedCatalog}
              onNavigateAdd={() => setActiveTab('add')}
              onNavigateInventory={() => setActiveTab('inventory')}
              onNavigateVinted={() => setActiveTab('vinted')}
              onOpenSaleModal={handleOpenSaleModal}
            />
          )}
          {activeTab === 'inventory' && (
            <InventoryTab
              items={items}
              vintedCatalog={vintedCatalog}
              filterResetToken={inventoryFilterResetToken}
              onOpenSaleModal={handleOpenSaleModal}
              onNavigateAdd={() => setActiveTab('add')}
              onUpdatePurchasePrice={handleUpdatePurchasePrice}
              onDeleteItem={handleDeleteItem}
            />
          )}
          {activeTab === 'sales' && (
            <SalesTab
              sales={sales}
              items={items}
              vintedCatalog={vintedCatalog}
            />
          )}
          {activeTab === 'vinted' && (
            <VintedReconciliationTab
              items={items}
              sales={sales}
              vintedCatalog={vintedCatalog}
              onReloadRealDressing={loadRealVintedDressing}
              onBulkImportAll={handleBulkImportAll}
              onQuickAddVintedToCompta={handleQuickAddVintedToCompta}
              onOpenSaleModal={handleOpenSaleModal}
              onDeleteItem={handleDeleteItem}
            />
          )}
          {activeTab === 'add' && (
            <AddPieceTab
              onAddItem={handleAddItem}
              vintedCatalog={vintedCatalog}
              items={items}
              sales={sales}
            />
          )}
        </div>
      </main>

      {/* Checkout Modal */}
      <SaleModal
        isOpen={saleModalOpen}
        item={selectedItemForSale}
        initialPrice={suggestedSalePrice}
        initialChannel={suggestedSaleChannel}
        onClose={() => setSaleModalOpen(false)}
        onConfirmSale={handleConfirmSale}
      />

      {/* PWA Installation Modal */}
      <InstallPwaModal
        isOpen={isInstallModalOpen}
        onClose={() => setIsInstallModalOpen(false)}
        isIos={isIos}
        hasNativePrompt={!!deferredPrompt}
        onNativeInstall={handleNativeInstall}
      />

      {/* Cloud Sync Modal */}
      <CloudSyncModal
        isOpen={isCloudModalOpen}
        onClose={() => setIsCloudModalOpen(false)}
        onSyncSuccess={syncWithCloud}
      />
    </div>
  );
};
