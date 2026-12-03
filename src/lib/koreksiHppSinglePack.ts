import type { Prisma, PrismaClient } from "@prisma/client";
import { COA, postJournal } from "./accounting";
import { audit } from "./audit";
import { diagnosaPersediaanItem } from "./persediaanItem";

type Db = PrismaClient | Prisma.TransactionClient;
export const KOREKSI_HPP_SP_SOURCE = "KOREKSI_HPP_SINGLE_PACK";
export const TOLERANSI_HPP_SP = 1000;

export type HppSpRow = {
  itemId: string; sku: string; name: string; akunJenis: string; qty: number; nilaiStok: number; glTotal: number; awalEstimasi: number; glDenganAwal: number; selisih: number;
  /** + = Dr persediaan / Cr HPP (HPP kelebihan); − = Dr HPP / Cr persediaan */ usulan: number; dibatasi: string | null; hppKeluar: number;
};

/**
 * Koreksi HPP Single Pack: setelah jenis barang direklas, saldo GL yang menempel + perkiraan stok awal harus = nilai stok (qty × harga rata-rata).
 * Selisih = nilai stok − (GL menempel + stok awal). Positif → persediaan kurang karena HPP keluaran Packing terlalu besar (keluaran dihargai harga rata-rata, pemasukan borongan
 * dikapitalisasi lebih murah / harga rata-rata reset): Dr persediaan jenis sekarang / Cr HPP, DIBATASI sebesar HPP yang dibukukan lewat keluaran barang itu. Negatif → Dr HPP / Cr persediaan.
 * Jurnal baru (tidak ada yang dihapus); idempoten karena jurnal koreksi ikut dihitung di saldo GL menempel (selisih berikutnya ≈ 0). Hanya selisih > Rp 1.000.
 * `awal`: "estimasi" memakai perkiraan stok awal; "nol" mengabaikannya (bila perkiraan tidak dipercaya).
 */
export async function planHppSinglePack(db: Db, skus: string[], opt: { awal?: "estimasi" | "nol"; maks?: number } = {}): Promise<HppSpRow[]> {
  const rows: HppSpRow[] = [];
  for (const d of await diagnosaPersediaanItem(db, skus)) {
    const awal = opt.awal === "nol" ? 0 : d.awalEstimasi;
    const selisih = d.nilaiStok - (d.glTotal + awal);
    let usulan = Math.abs(selisih) > TOLERANSI_HPP_SP ? selisih : 0;
    let dibatasi: string | null = null;
    if (usulan > 0 && usulan > d.hppKeluar) { usulan = d.hppKeluar; dibatasi = `dibatasi HPP keluaran barang (Rp ${d.hppKeluar.toLocaleString("id-ID")})`; }
    if (opt.maks != null && Math.abs(usulan) > opt.maks) { usulan = Math.sign(usulan) * opt.maks; dibatasi = `dibatasi --maks=${opt.maks.toLocaleString("id-ID")}`; }
    const item = await db.item.findUniqueOrThrow({ where: { sku: d.sku }, select: { id: true } });
    rows.push({ itemId: item.id, sku: d.sku, name: d.name, akunJenis: d.akunJenis, qty: d.qty, nilaiStok: d.nilaiStok, glTotal: d.glTotal, awalEstimasi: awal, glDenganAwal: d.glTotal + awal, selisih, usulan, dibatasi, hppKeluar: d.hppKeluar });
  }
  return rows;
}

export async function terapkanHppSinglePack(tx: Prisma.TransactionClient, rows: HppSpRow[], actor: { id: string; name: string }, now: Date = new Date()) {
  let n = 0, total = 0;
  for (const r of rows) {
    if (!r.usulan) continue;
    const v = Math.abs(Math.round(r.usulan));
    await postJournal(tx, {
      date: now, description: `Koreksi HPP Single Pack ${r.sku} ${r.name}: ${r.usulan > 0 ? "HPP keluaran kelebihan → persediaan" : "HPP kurang → beban"} (nilai stok vs saldo GL)`, source: KOREKSI_HPP_SP_SOURCE, sourceId: `${r.itemId}:${now.getTime()}`, actor,
      lines: r.usulan > 0 ? [{ accountCode: r.akunJenis, debit: v }, { accountCode: COA.HPP, credit: v }] : [{ accountCode: COA.HPP, debit: v }, { accountCode: r.akunJenis, credit: v }],
    });
    await audit(actor, "KOREKSI_HPP_SINGLE_PACK", "Item", r.itemId, { sku: r.sku, usulan: r.usulan, selisih: r.selisih, nilaiStok: r.nilaiStok, glTotal: r.glTotal, awalEstimasi: r.awalEstimasi }, tx);
    n++;
    total += r.usulan;
  }
  return { n, total };
}
