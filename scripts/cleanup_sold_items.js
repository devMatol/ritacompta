import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.VITE_SUPABASE_URL || 'https://sxyygtonjhywltoieegd.supabase.co';
const SUPABASE_KEY = process.env.VITE_SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InN4eXlndG9uamh5d2x0b2llZWdkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTI5NTA5ODIsImV4cCI6MjEwODUyNjk4Mn0.UW4Q-5s_ejiAUiPDvFP-a14P5-Jv-BYudOK8mdNH754';

const clientOptions = typeof globalThis.WebSocket === 'undefined'
  ? { realtime: { transport: class NoopWebSocket {} } }
  : {};
const client = createClient(SUPABASE_URL, SUPABASE_KEY, clientOptions);

const applyMode = process.argv.includes('--apply');
const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main() {
  const [{ data: items, error: itemsError }, { data: sales, error: salesError }] = await Promise.all([
    client.from('items').select('*').order('id', { ascending: true }),
    client.from('sales').select('*').order('sale_date', { ascending: false })
  ]);

  if (itemsError) {
    console.error('Erreur lecture table items:', itemsError);
    process.exit(1);
  }
  if (salesError) {
    console.error('Erreur lecture table sales:', salesError);
    process.exit(1);
  }

  const salesByItemId = new Map();
  for (const sale of sales || []) {
    if (!sale.item_id) continue;
    if (!salesByItemId.has(sale.item_id)) {
      salesByItemId.set(sale.item_id, []);
    }
    salesByItemId.get(sale.item_id).push(sale);
  }

  const duplicates = (items || []).filter(item => salesByItemId.has(item.id));

  console.log(`Total items dans Supabase : ${(items || []).length}`);
  console.log(`Total sales dans Supabase : ${(sales || []).length}`);
  console.log(`Items présents dans sales.item_id : ${duplicates.length}\n`);

  if (duplicates.length === 0) {
    console.log('Aucun item vendu à nettoyer.');
    return;
  }

  // Export JSON backup
  const backupDir = path.join(__dirname, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `sold_items_backup_${stamp}.json`);
  const backupPayload = {
    exportedAt: new Date().toISOString(),
    applyMode,
    count: duplicates.length,
    items: duplicates.map(item => ({
      item,
      matchingSales: salesByItemId.get(item.id)
    }))
  };
  fs.writeFileSync(backupPath, JSON.stringify(backupPayload, null, 2), 'utf8');
  console.log(`Sauvegarde JSON exportée : ${backupPath}\n`);

  // Print exact list
  for (const item of duplicates) {
    const matching = salesByItemId.get(item.id) || [];
    const saleSummary = matching
      .map(s => `${s.id} (${s.sale_date || '?'}, ${s.sale_price}€)`)
      .join(', ');
    console.log(`- ${item.id} | ${item.brand} — ${item.title} | Vente(s): ${saleSummary}`);
  }

  if (!applyMode) {
    console.log('\n[DRY RUN] Aucune suppression effectuée dans Supabase.');
    console.log('Pour supprimer ces lignes de public.items, relancer avec : node scripts/cleanup_sold_items.js --apply');
    return;
  }

  const idsToDelete = duplicates.map(d => d.id);
  const { error: deleteError } = await client
    .from('items')
    .delete()
    .in('id', idsToDelete);

  if (deleteError) {
    console.error('\nErreur lors de la suppression dans Supabase:', deleteError);
    process.exit(1);
  }

  console.log(`\n[APPLY] ${idsToDelete.length} item(s) supprimé(s) de public.items avec succès.`);
}

main().catch(err => {
  console.error('Erreur inattendue:', err);
  process.exit(1);
});
