import type { Prisma, PrismaClient } from "@prisma/client";
import { StockError, boronganLocationIds, locationOfType, locationSettings, recordMovement } from "./stock";

/**
 * Rekonsiliasi LOKASI stok (pratinjau dulu): tiap barang punya SATU lokasi menurut jenisnya (locationOfType: bahan → gudang bahan,
 * setengah jadi → gudang setengah jadi, barang jadi → gudang barang jadi). Saldo di gudang LAIN (raw/wip/finished) dipindahkan ke lokasi itu dengan TRANSFER
 * (nilai tidak berubah, tanpa jurnal, ref REKON:LOKASI:<sku>). Saldo NEGATIF di gudang lain ditutup dari lokasi yang benar (net total tetap).
 * Lokasi titik borongan / driver / stok divisi (Assembling, Giftbox) sengaja tidak disentuh (stok dalam proses atau hasil "Ambil stok").
 */
type Db = PrismaClient | Prisma.TransactionClient;
const EPS = 0.0005;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

export type LokasiSaldo = { id: string; lokasi: string; qty: number; gudang: boolean };
export type LokasiUsulan = { fromId: string; toId: string; from: string; to: string; qty: number };
export type PlanOpsi = { /** Hanya barang ini (mis. barang yang baru diposting laporan shift) */ itemIds?: string[]; /** Tutup saldo minus di gudang dari saldo PLUS titik borongan / driver (barang yang sama): TRANSFER titik → gudang sebesar minusnya */ titik?: boolean };
export type LokasiRow = { itemId: string; sku: string; name: string; type: string; avgCost: number; canonical: string | null; saldo: LokasiSaldo[]; total: number; usulan: LokasiUsulan[]; negatif: boolean };

export async function planLokasiStok(db: Db, opsi: PlanOpsi = {}): Promise<LokasiRow[]> {
  const locs = await locationSettings(db);
  const borongan = opsi.titik ? await boronganLocationIds(db) : new Set<string>();
  const wh = new Set([locs.raw, locs.wip, locs.finished].filter((x): x is string => !!x));
  const names = new Map((await db.location.findMany({ select: { id: true, name: true } })).map((l) => [l.id, l.name]));
  const mvs = await db.stockMovement.findMany({ ...(opsi.itemIds ? { where: { itemId: { in: opsi.itemIds } } } : {}), select: { itemId: true, qty: true, fromLocationId: true, toLocationId: true } });
  const bal = new Map<string, Map<string, number>>();
  const add = (i: string, l: string, q: number) => { const m = bal.get(i) ?? new Map<string, number>(); m.set(l, (m.get(l) ?? 0) + q); bal.set(i, m); };
  for (const m of mvs) { const q = Number(m.qty); if (m.toLocationId) add(m.itemId, m.toLocationId, q); if (m.fromLocationId) add(m.itemId, m.fromLocationId, -q); }
  const items = await db.item.findMany({ where: { id: { in: [...bal.keys()] } }, select: { id: true, sku: true, name: true, type: true, avgCost: true } });
  const rows: LokasiRow[] = [];
  for (const it of items) {
    const per = bal.get(it.id)!;
    const canon = locationOfType(it.type, locs);
    const saldo = [...per].map(([id, qty]) => ({ id, lokasi: names.get(id) ?? id, qty: r3(qty), gudang: wh.has(id) })).filter((x) => Math.abs(x.qty) > EPS);
    const usulan: LokasiUsulan[] = [];
    if (canon) for (const s of saldo.filter((x) => x.gudang && x.id !== canon)) {
      usulan.push(s.qty > 0 ? { fromId: s.id, toId: canon, from: s.lokasi, to: names.get(canon) ?? canon, qty: s.qty } : { fromId: canon, toId: s.id, from: names.get(canon) ?? canon, to: s.lokasi, qty: -s.qty });
    }
    if (opsi.titik) {
      // Saldo setelah usulan di atas; gudang yang masih minus ditutup dari titik borongan / driver yang plus (terbesar dulu), net total tetap
      const after = new Map(saldo.map((s) => [s.id, s.qty]));
      for (const u of usulan) { after.set(u.fromId, r3((after.get(u.fromId) ?? 0) - u.qty)); after.set(u.toId, r3((after.get(u.toId) ?? 0) + u.qty)); }
      for (const g of saldo.filter((x) => x.gudang)) {
        let need = -(after.get(g.id) ?? 0);
        if (need <= EPS) continue;
        for (const t of saldo.filter((x) => borongan.has(x.id) && (after.get(x.id) ?? 0) > EPS).sort((a, b) => (after.get(b.id) ?? 0) - (after.get(a.id) ?? 0))) {
          if (need <= EPS) break;
          const q = r3(Math.min(need, after.get(t.id) ?? 0));
          usulan.push({ fromId: t.id, toId: g.id, from: t.lokasi, to: g.lokasi, qty: q });
          after.set(t.id, r3((after.get(t.id) ?? 0) - q));
          need = r3(need - q);
        }
      }
    }
    const total = r3(saldo.reduce((a, x) => a + x.qty, 0));
    const negatif = saldo.some((x) => x.qty < 0);
    if (usulan.length || negatif) rows.push({ itemId: it.id, sku: it.sku, name: it.name, type: it.type, avgCost: Number(it.avgCost), canonical: canon ? names.get(canon) ?? canon : null, saldo, total, usulan, negatif });
  }
  return rows.sort((a, b) => a.type.localeCompare(b.type) || a.sku.localeCompare(b.sku));
}

/**
 * Satukan lokasi barang tertentu di dalam transaksi yang sedang berjalan (TRANSFER antar gudang, total & nilai tetap, tanpa jurnal).
 * Dipakai setelah REVISI laporan shift: pembalikan posting lama memakai lokasi LAMA, posting baru memakai lokasi menurut jenis barang SEKARANG;
 * bila jenis barang berubah di antaranya, saldo terbelah antar gudang (mis. +577 di gudang barang jadi, −577 di gudang setengah jadi).
 */
export async function satukanLokasiBarang(tx: Prisma.TransactionClient, itemIds: string[], actor: { id: string; name: string }, ref = "REKON:LOKASI-REVISI") {
  if (!itemIds.length) return 0;
  const rows = await planLokasiStok(tx, { itemIds });
  let n = 0;
  for (const r of rows) for (const u of r.usulan) {
    if (!(u.qty > EPS)) continue;
    await recordMovement(tx, { type: "TRANSFER", itemId: r.itemId, qty: u.qty, fromLocationId: u.fromId, toLocationId: u.toId, allowNegative: true, ref: `${ref}:${r.sku}`, note: `Satukan lokasi setelah revisi laporan: ${u.from} → ${u.to}`, date: new Date() }, actor);
    n++;
  }
  return n;
}

export async function koreksiLokasiStok(db: PrismaClient, apply: boolean, opt: { onlySku?: (sku: string) => boolean } & PlanOpsi = {}) {
  const rows = (await planLokasiStok(db, { titik: opt.titik })).filter((r) => !opt.onlySku || opt.onlySku(r.sku));
  if (!apply) return { rows, transfers: 0 };
  let transfers = 0;
  const actor = { id: "system", name: "skrip koreksi:lokasi-stok" };
  for (const r of rows) {
    if (!r.usulan.length) continue;
    await db.$transaction(async (tx) => {
      for (const u of r.usulan) {
        if (!(u.qty > EPS)) throw new StockError("Jumlah transfer tidak valid");
        await recordMovement(tx, { type: "TRANSFER", itemId: r.itemId, qty: u.qty, fromLocationId: u.fromId, toLocationId: u.toId, allowNegative: true, ref: `REKON:LOKASI:${r.sku}`, note: `Rekonsiliasi lokasi: ${u.from} → ${u.to}`, date: new Date() }, actor);
        transfers++;
      }
    }, { timeout: 30000 });
  }
  return { rows, transfers };
}
