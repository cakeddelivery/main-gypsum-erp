import type { Prisma, PrismaClient } from "@prisma/client";
import { RESULT_KEY, resultItems, singlePackItemIds, storedCounts } from "./shiftResultCount";
import { VARIANTS } from "./shiftReport";

/**
 * Diagnosis READ-ONLY isi stok akhir laporan shift terakhir sebuah divisi: kunci data yang dipakai (work._hasil, ShiftReport.stockCount, hasil diterapkan),
 * barang apa yang dihitung, dan khusus Single Pack per karakter: apakah barangnya diminta form divisi itu (resultItems), milik divisi mana,
 * dan berapa hitungannya di tiap laporan.
 */
type Db = PrismaClient | Prisma.TransactionClient;
export type LaporanStokDiag = {
  id: string; tanggal: string; shift: string; status: string; divisi: string; template: string | null; kunciWork: string[];
  hasil: { kunci: string; sku: string | null; nama: string | null; qty: number }[];
  stockCount: { itemId: string; sku: string | null; nama: string | null; qty: number | null }[];
  resultApplied: { itemId: string; sku: string | null; qty: number }[];
  singlePack: { sku: string; nama: string; divisiItem: string | null; diminta: boolean; qtyHasil: number | null; qtyStockCount: number | null }[];
};

export async function diagnosaLaporanStok(db: Db, opsi: { divisi: string; terakhir: number }): Promise<{ divisi: { id: string; name: string; template: string | null }[]; laporan: LaporanStokDiag[]; masalah: string[] }> {
  const q = opsi.divisi.trim();
  const divs = (await db.division.findMany({ select: { id: true, name: true, reportTemplate: true } })).filter((d) => d.name.toLowerCase().includes(q.toLowerCase()) || (d.reportTemplate ?? "").toLowerCase() === q.toLowerCase());
  const out: LaporanStokDiag[] = [];
  const masalah: string[] = [];
  const spIds = await singlePackItemIds(db);
  const spItems = spIds.length ? await db.item.findMany({ where: { id: { in: spIds } }, select: { id: true, sku: true, name: true, division: { select: { name: true } } } }) : [];
  for (const d of divs) {
    const reports = await db.shiftReport.findMany({ where: { divisionId: d.id }, orderBy: [{ date: "desc" }, { createdAt: "desc" }], take: Math.max(1, opsi.terakhir), include: { shift: { select: { name: true } } } });
    const diminta = new Set((await resultItems(d.id, db as never)).map((i) => i.id));
    for (const sp of spItems) if (d.reportTemplate === "PACKING" && !diminta.has(sp.id)) masalah.push(`${sp.sku} "${sp.name}" (divisi barang: ${sp.division?.name ?? "kosong"}) TIDAK diminta form laporan ${d.name}`);
    const ids = new Set<string>();
    const raw = new Map<string, Record<string, unknown>>();
    for (const r of reports) {
      const w = (r.work ?? {}) as Record<string, unknown>;
      raw.set(r.id, w);
      const h = w[RESULT_KEY];
      if (h && typeof h === "object") for (const k of Object.keys(h)) ids.add(k);
      if (Array.isArray(r.stockCount)) for (const x of r.stockCount as { itemId?: string }[]) if (x?.itemId) ids.add(x.itemId);
      if (Array.isArray(r.resultApplied)) for (const x of r.resultApplied as { itemId?: string }[]) if (x?.itemId) ids.add(x.itemId);
    }
    const items = await db.item.findMany({ where: { id: { in: [...ids] } }, select: { id: true, sku: true, name: true } });
    const byId = new Map(items.map((i) => [i.id, i]));
    for (const r of reports) {
      const w = raw.get(r.id)!;
      const h = (w[RESULT_KEY] && typeof w[RESULT_KEY] === "object" ? w[RESULT_KEY] : {}) as Record<string, number | null>;
      const stored = await storedCounts(w as never, d.reportTemplate, db as never);
      const sc = (Array.isArray(r.stockCount) ? r.stockCount : []) as { itemId?: string; qty?: number | null }[];
      out.push({
        id: r.id, tanggal: r.date.toISOString().slice(0, 10), shift: r.shift.name, status: r.status, divisi: d.name, template: d.reportTemplate, kunciWork: Object.keys(w),
        hasil: Object.entries(h).filter(([, v]) => typeof v === "number").map(([k, v]) => ({ kunci: k, sku: byId.get(k)?.sku ?? (VARIANTS.includes(k) ? `(karakter ${k})` : null), nama: byId.get(k)?.name ?? null, qty: v as number })),
        stockCount: sc.filter((x) => x?.itemId).map((x) => ({ itemId: x.itemId!, sku: byId.get(x.itemId!)?.sku ?? null, nama: byId.get(x.itemId!)?.name ?? null, qty: typeof x.qty === "number" ? x.qty : null })),
        resultApplied: ((Array.isArray(r.resultApplied) ? r.resultApplied : []) as { itemId?: string; qty?: number }[]).filter((x) => x?.itemId).map((x) => ({ itemId: x.itemId!, sku: byId.get(x.itemId!)?.sku ?? null, qty: Number(x.qty ?? 0) })),
        singlePack: spItems.map((sp) => ({ sku: sp.sku, nama: sp.name, divisiItem: sp.division?.name ?? null, diminta: diminta.has(sp.id), qtyHasil: stored.get(sp.id) ?? null, qtyStockCount: sc.find((x) => x?.itemId === sp.id)?.qty ?? null })),
      });
    }
  }
  if (!divs.length) masalah.push(`Tidak ada divisi yang cocok dengan "${opsi.divisi}"`);
  return { divisi: divs.map((d) => ({ id: d.id, name: d.name, template: d.reportTemplate })), laporan: out, masalah };
}
