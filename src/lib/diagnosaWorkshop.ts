import type { Prisma, PrismaClient } from "@prisma/client";
import { recipeOf, workshopItems, workshopPlan } from "./produksiWorkshop";
import { singlePackItemIds } from "./shiftResultCount";
import { locationSettings, qtyAt } from "./stock";
import { bomStockQty } from "./unitcost";

type Db = PrismaClient | Prisma.TransactionClient;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

export type WorkshopKomponen = { sku: string; name: string; type: string; unit: string; aktif: boolean; qtyResep: number; satuanResep: string; perUnitStok: number; stok: number; avgCost: number; cukup1: boolean; catatan: string[] };
export type WorkshopTarget = {
  sku: string; name: string; type: string; aktif: boolean; sumber: "ItemRecipeLine" | "BOM produk" | "(tidak ada)"; muncul: boolean;
  komponen: WorkshopKomponen[]; biayaBahan: number; avgCost: number; maksProduksi: number | null; vonis: string[];
};

/**
 * READ-ONLY. Apakah barang yang ingin dirakit/diproduksi di /stok/workshop (Single Pack per karakter, Paket, hasil tugas Assembling) PUNYA RESEP (ItemRecipeLine atau BOM produk),
 * muncul di daftar workshopItems, dan bahannya ada/berharga: tanpa resep tidak muncul; bahan bernilai Rp 0 ditolak ("Bahan terpakai bernilai Rp 0").
 */
export async function diagnosaWorkshopResep(db: Db, opt: { skus?: string[] } = {}): Promise<WorkshopTarget[]> {
  const ids = new Set<string>(await singlePackItemIds(db as never));
  const pakets = await db.product.findMany({ where: { active: true, type: { startsWith: "PAKET_" }, finishedItemId: { not: null } }, select: { finishedItemId: true } });
  for (const p of pakets) ids.add(p.finishedItemId!);
  const items = await db.item.findMany({ where: opt.skus?.length ? { sku: { in: opt.skus } } : { id: { in: [...ids] } }, orderBy: { sku: "asc" } });
  const shown = new Set((await workshopItems(db)).map((i) => i.id));
  const locs = await locationSettings(db as never);
  const locOf = (t: string) => (t === "BAHAN_BAKU" ? locs.raw : t === "BARANG_DALAM_PROSES" ? locs.wip : locs.finished);
  const out: WorkshopTarget[] = [];
  for (const it of items) {
    const own = await db.itemRecipeLine.count({ where: { itemId: it.id } });
    const recipe = await recipeOf(db, it.id);
    const komponen: WorkshopKomponen[] = [];
    let biaya = 0;
    for (const r of recipe) {
      const c = r.component;
      const perUnit = bomStockQty(r.qty, c);
      const loc = locOf(c.type);
      const stok = loc ? r3(await qtyAt(db, c.id, loc)) : 0;
      const catatan: string[] = [];
      if (!c.active) catatan.push("komponen NONAKTIF");
      if (Number(c.avgCost) <= 0) catatan.push("harga rata-rata 0 → nilai bahan Rp 0");
      if (!loc) catatan.push("lokasi gudang jenis ini belum diatur");
      if (stok < 0) catatan.push(`stok MINUS ${stok} (produksi workshop ditolak: stok tidak cukup)`);
      else if (stok < perUnit) catatan.push(`stok ${stok} < kebutuhan per unit ${r6(perUnit)}`);
      if (perUnit > 0 && perUnit < 0.001) catatan.push(`kebutuhan per unit sangat kecil (${r6(perUnit)} ${c.unit}): cek isi per satuan beli / satuan resep (pembulatan konversi)`);
      biaya += perUnit * Number(c.avgCost);
      komponen.push({ sku: c.sku, name: c.name, type: c.type, unit: c.unit, aktif: c.active, qtyResep: Number(r.qty), satuanResep: c.hppUnit ?? c.unit, perUnitStok: r6(perUnit), stok, avgCost: Number(c.avgCost), cukup1: stok >= perUnit, catatan });
    }
    // Stok negatif = tidak ada yang bisa dibuat (0), bukan angka minus; komponen berkebutuhan 0 tidak membatasi
    const batas = komponen.map((k) => (k.perUnitStok > 0 ? Math.max(0, k.stok) / k.perUnitStok : Infinity));
    const maks = komponen.length ? (Math.min(...batas) === Infinity ? null : Math.floor(Math.min(...batas) + 1e-9)) : null;
    const vonis: string[] = [];
    if (!recipe.length) vonis.push("TIDAK punya resep (ItemRecipeLine / BOM produk): tidak muncul di Produksi workshop. Isi resep di Produk & HPP (Single Pack: patung kering + cat plastik + bahan kemas).");
    else if (!shown.has(it.id)) vonis.push("Punya resep tetapi TIDAK muncul di workshopItems (periksa jenis barang aktif / BOM).");
    if (!it.active) vonis.push("Barang NONAKTIF.");
    if (recipe.length && komponen.every((k) => k.avgCost <= 0)) vonis.push("Semua bahan berharga 0: produksi workshop ditolak (nilai bahan Rp 0). Isi harga lewat pembelian / stok awal.");
    if (recipe.length && !komponen.some((k) => k.type === "BAHAN_BAKU")) vonis.push("Resep tidak memuat bahan baku (kemasan/cat): hanya setengah jadi — pastikan bahan kemas ada bila perlu dikurangi.");
    if (recipe.length && own === 0) vonis.push("Resep diambil dari BOM produk (bukan resep barang): dipakai apa adanya oleh workshop.");
    const nonaktif = komponen.filter((k) => !k.aktif);
    if (nonaktif.length) vonis.push(`Komponen NONAKTIF dalam resep: ${nonaktif.map((k) => `${k.sku} ${k.name} (stok ${k.stok})`).join(", ")} — aktifkan kembali atau ganti resep; barang nonaktif tidak bisa dibeli/dihitung sehingga stoknya tidak pernah terisi.`);
    const minus = komponen.filter((k) => k.stok < 0);
    if (minus.length) vonis.push(`Komponen berstok MINUS (maks dibuat 0 sampai diperbaiki): ${minus.map((k) => `${k.sku} ${k.name} ${k.stok}`).join(", ")}.`);
    const nolHarga = komponen.filter((k) => k.avgCost <= 0);
    if (nolHarga.length && nolHarga.length < komponen.length) vonis.push(`Bahan berharga 0 (biaya bahan/unit di bawah sebenarnya): ${nolHarga.map((k) => k.sku).join(", ")}.`);
    const short = komponen.filter((k) => !k.cukup1 && k.stok >= 0);
    if (short.length) vonis.push(`Bahan kurang untuk 1 unit: ${short.map((k) => k.name).join(", ")}.`);
    if (recipe.length) {
      try { await workshopPlan(db, it.id, 1); } catch (e) { vonis.push(`Rencana workshop gagal: ${(e as Error).message}`); }
    }
    out.push({ sku: it.sku, name: it.name, type: it.type, aktif: it.active, sumber: own ? "ItemRecipeLine" : recipe.length ? "BOM produk" : "(tidak ada)", muncul: shown.has(it.id), komponen, biayaBahan: Math.round(biaya), avgCost: Number(it.avgCost), maksProduksi: maks, vonis });
  }
  return out;
}
