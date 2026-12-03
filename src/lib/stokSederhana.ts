import { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { locationOfType, locationSettings, itemQty } from "./stock";
import { shiftEndAt, type StockCountRow } from "./shiftReport";
import { dateStr } from "./time";

/**
 * STOK GUDANG SEDERHANA (mode sederhana), baca-saja: per barang = hitungan fisik TERAKHIR dari laporan akhir shift (divisi, tanggal, penghitung)
 * + barang masuk − barang keluar SESUDAH hitungan itu. Nilai = jumlah × harga beli terakhir.
 * Masuk/keluar sesudah hitungan diambil dari mutasi stok di lokasi gudang barang itu (pembelian, transfer, pengeluaran manual)
 * ditambah barang masuk di laporan shift yang belum ditautkan ke pembelian. Barang yang belum pernah dihitung memakai stok sistem
 * (ditandai "belum dihitung"). Tidak membuat mutasi, jurnal, atau penyesuaian apa pun.
 */
type Tx = Prisma.TransactionClient | typeof prisma;

export type BarisStok = {
  itemId: string; sku: string; name: string; unit: string; type: string; divisi: string | null;
  hitungan: number | null; tglHitung: string | null; penghitung: string | null; divisiHitung: string | null;
  masuk: number; keluar: number; qty: number; hargaTerakhir: number; nilai: number;
  status: "DIHITUNG" | "BELUM_DIHITUNG"; minStock: number; rendah: boolean;
};
export type RingkasStok = { baris: BarisStok[]; totalNilai: number; belumDihitung: number; tanpaHarga: number };

const num = (v: unknown) => Number(v ?? 0);

export async function stokGudangSederhana(db: Tx = prisma, opt: { termasukNol?: boolean } = {}): Promise<RingkasStok> {
  const [items, loc] = await Promise.all([
    db.item.findMany({ where: { active: true }, include: { division: { select: { name: true } } }, orderBy: [{ type: "asc" }, { name: "asc" }] }),
    locationSettings(db),
  ]);
  // Hitungan terakhir per barang: laporan terkirim terbaru yang memuat barang itu (qty terisi)
  const reports = await db.shiftReport.findMany({ where: { status: { in: ["TERKIRIM", "DIREVISI"] }, NOT: { stockCount: { equals: [] } } }, include: { shift: true, division: { select: { name: true } } }, orderBy: [{ date: "desc" }] });
  const last = new Map<string, { qty: number; at: Date; date: string; who: string | null; div: string }>();
  for (const r of reports) {
    const at = shiftEndAt(r.date, r.shift, r.createdAt);
    for (const row of (r.stockCount as StockCountRow[] | null) ?? []) {
      if (row.qty == null) continue;
      const cur = last.get(row.itemId);
      if (!cur || at > cur.at) last.set(row.itemId, { qty: Number(row.qty), at, date: dateStr(r.date), who: r.picName ?? r.createdBy, div: r.division.name });
    }
  }
  const baris: BarisStok[] = [];
  for (const it of items) {
    const l = locationOfType(it.type, loc);
    const c = last.get(it.id);
    let masuk = 0, keluar = 0, qty: number;
    if (c) {
      if (l) {
        const m = await db.$queryRaw<{ i: Prisma.Decimal | null; o: Prisma.Decimal | null }[]>`
          SELECT SUM(CASE WHEN "toLocationId" = ${l} THEN qty ELSE 0 END) AS i, SUM(CASE WHEN "fromLocationId" = ${l} THEN qty ELSE 0 END) AS o
          FROM "StockMovement" WHERE "itemId" = ${it.id} AND "date" > ${c.at} AND ("toLocationId" = ${l} OR "fromLocationId" = ${l})`;
        masuk += num(m[0]?.i); keluar += num(m[0]?.o);
      }
      const rc = await db.shiftReceipt.aggregate({ where: { itemId: it.id, purchaseId: null, receivedAt: { gt: c.at } }, _sum: { qty: true } });
      masuk += num(rc._sum.qty);
      qty = c.qty + masuk - keluar;
    } else qty = await itemQty(db, it.id);
    qty = Math.round(qty * 1000) / 1000;
    const harga = num(it.lastCost);
    const b: BarisStok = {
      itemId: it.id, sku: it.sku, name: it.name, unit: it.unit, type: it.type, divisi: it.division?.name ?? null,
      hitungan: c ? c.qty : null, tglHitung: c?.date ?? null, penghitung: c?.who ?? null, divisiHitung: c?.div ?? null,
      masuk, keluar, qty, hargaTerakhir: harga, nilai: Math.round(Math.max(qty, 0) * harga),
      status: c ? "DIHITUNG" : "BELUM_DIHITUNG", minStock: num(it.minStock), rendah: num(it.minStock) > 0 && qty <= num(it.minStock),
    };
    if (opt.termasukNol || b.qty !== 0 || b.hitungan != null) baris.push(b);
  }
  return { baris, totalNilai: baris.reduce((s, b) => s + b.nilai, 0), belumDihitung: baris.filter((b) => b.status === "BELUM_DIHITUNG").length, tanpaHarga: baris.filter((b) => b.qty > 0 && b.hargaTerakhir === 0).length };
}
