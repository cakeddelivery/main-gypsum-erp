import type { Prisma, PrismaClient } from "@prisma/client";
import { assertPeriodOpen, reverseJournal } from "./accounting";
import { audit } from "./audit";
import { recordMovement } from "./stock";

type Db = PrismaClient | Prisma.TransactionClient;
type Actor = { id: string; name: string };
export const KOREKSI_PAKET_REF = "KOREKSI:HPP-PAKET";

export type PaketDobelRow = {
  movementId: string; sale: string; saleId: string; tanggal: string; itemId: string; sku: string; item: string; qty: number; unitCost: number; nilai: number; journalId: string | null; journal: string | null; sudah: boolean; alasan: string | null; lokasiId: string | null;
};

/**
 * Penjualan (createSale) produk PAKET yang sudah terlanjur mengurangi stok Paket dan membukukan HPP (Dr HPP / Cr persediaan), padahal komponen Single Pack
 * juga keluar ke HPP di laporan shift Packing → biaya dobel. Rencana koreksi: jurnal HPP-nya DIBALIK (bukan dihapus) dan stok Paket dikembalikan (PENERIMAAN tanpa jurnal).
 * Penjualan dibatalkan dilewati (sudah dibalik oleh pembatalan). Idempoten per penjualan & barang (ref KOREKSI:HPP-PAKET:<nomor>).
 */
export async function planHppPaket(db: Db, opt: { dari?: string; sampai?: string; sale?: string[]; kecuali?: string[] } = {}): Promise<PaketDobelRow[]> {
  const sales = await db.sale.findMany({
    where: { cancelledAt: null, ...(opt.dari || opt.sampai ? { date: { ...(opt.dari ? { gte: new Date(`${opt.dari}T00:00:00Z`) } : {}), ...(opt.sampai ? { lt: new Date(new Date(`${opt.sampai}T00:00:00Z`).getTime() + 86_400_000) } : {}) } } : {}), ...(opt.sale?.length ? { number: { in: opt.sale } } : {}) },
    select: { id: true, number: true, date: true },
  });
  const byNo = new Map(sales.filter((s) => !opt.kecuali?.includes(s.number)).map((s) => [s.number, s]));
  if (!byNo.size) return [];
  const mvs = await db.stockMovement.findMany({
    where: { type: "PENGELUARAN", ref: { in: [...byNo.keys()] }, item: { product: { is: { type: { startsWith: "PAKET_" } } } } },
    orderBy: { date: "asc" }, include: { item: { select: { sku: true, name: true } } },
  });
  const rows: PaketDobelRow[] = [];
  for (const m of mvs) {
    const s = byNo.get(m.ref!)!;
    const nilai = Math.round(Number(m.qty) * Number(m.unitCost));
    const done = await db.stockMovement.count({ where: { itemId: m.itemId, ref: `${KOREKSI_PAKET_REF}:${s.number}` } });
    const j = m.journalId ? await db.journal.findUnique({ where: { id: m.journalId }, select: { number: true } }) : null;
    const sudahBalik = !!m.journalId && (await db.journal.count({ where: { reversalOfId: m.journalId } })) > 0;
    rows.push({ movementId: m.id, sale: s.number, saleId: s.id, tanggal: s.date.toISOString().slice(0, 10), itemId: m.itemId, sku: m.item.sku, item: m.item.name, qty: Number(m.qty), unitCost: Number(m.unitCost), nilai, journalId: m.journalId, journal: j?.number ?? null, sudah: done > 0 || sudahBalik, alasan: done > 0 ? "sudah dikoreksi" : sudahBalik ? "jurnal sudah dibalik" : !m.journalId ? "tanpa jurnal HPP (stok saja)" : null, lokasiId: m.fromLocationId });
  }
  return rows;
}

export async function terapkanHppPaket(tx: Prisma.TransactionClient, rows: PaketDobelRow[], actor: Actor, now: Date = new Date()) {
  let n = 0;
  let total = 0;
  for (const r of rows) {
    if (r.sudah) continue;
    const sale = await tx.sale.findUniqueOrThrow({ where: { id: r.saleId }, select: { date: true, hpp: true, cancelledAt: true } });
    if (sale.cancelledAt) continue;
    // Tanggal pembalik = tanggal penjualan bila periodenya masih terbuka (laba bulan itu benar), selain itu hari ini
    const date = await assertPeriodOpen(tx, sale.date).then(() => sale.date, () => now);
    const why = `koreksi HPP dobel Paket ${r.sale} (HPP sudah dari laporan Packing)`;
    if (r.journalId) await reverseJournal(tx, r.journalId, date, actor, why);
    if (r.lokasiId) await recordMovement(tx, { type: "PENERIMAAN", itemId: r.itemId, qty: r.qty, toLocationId: r.lokasiId, unitCost: r.unitCost, noJournal: true, ref: `${KOREKSI_PAKET_REF}:${r.sale}`, note: `Koreksi: stok Paket tidak dikurangi penjualan (${why})`, date }, actor);
    await tx.sale.update({ where: { id: r.saleId }, data: { hpp: BigInt(Math.max(0, Number(sale.hpp) - r.nilai)) } });
    await audit(actor, "KOREKSI_HPP_PAKET", "Sale", r.saleId, { sale: r.sale, item: r.sku, qty: r.qty, nilai: r.nilai }, tx);
    n++;
    total += r.nilai;
  }
  return { n, total };
}
