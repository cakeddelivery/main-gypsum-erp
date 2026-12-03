import { describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { stokGudangSederhana } from "@/lib/stokSederhana";

class Rollback extends Error {}
const tag = Date.now().toString(36).slice(-5).toUpperCase();
async function inRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>) {
  await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 60000 }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
}
const Y = 2010; // masa lalu (jam akhir shift tidak dipotong "sekarang"); semua dalam transaksi yang di-rollback

describe("Stok Gudang sederhana", () => {
  it("hitungan terakhir + masuk − keluar sesudahnya; nilai = qty × harga beli terakhir; belum dihitung memakai stok sistem", async () => {
    await inRollback(async (tx) => {
      const gudang = await tx.location.create({ data: { code: `GU${tag}`, name: `Gudang uji ${tag}` } });
      const lain = await tx.location.create({ data: { code: `LN${tag}`, name: `Lain uji ${tag}` } });
      await tx.setting.upsert({ where: { key: "loc_raw" }, create: { key: "loc_raw", value: gudang.id }, update: { value: gudang.id } });
      const div = await tx.division.create({ data: { code: `SG${tag}`, name: `Divisi Stok ${tag}`, shiftCount: 1 } });
      const shift = await tx.shift.create({ data: { code: `SS${tag}`, name: `Shift uji ${tag}`, startTime: "07:00", endTime: "15:00" } });
      const mk = (sku: string, lastCost: number) => tx.item.create({ data: { sku: `${sku}${tag}`, name: `Bahan ${sku} ${tag}`, type: "BAHAN_BAKU", unit: "kg", lastCost: BigInt(lastCost), minStock: 10 } });
      const a = await mk("A", 2_000), b = await mk("B", 500);
      const mv = (itemId: string, qty: number, day: number, dir: "in" | "out") => tx.stockMovement.create({ data: { date: new Date(`${Y}-03-${String(day).padStart(2, "0")}T12:00:00+07:00`), type: dir === "in" ? "PENERIMAAN" : "PENGELUARAN", itemId, qty, createdBy: "uji", ...(dir === "in" ? { toLocationId: gudang.id } : { fromLocationId: gudang.id }) } });
      // B: belum pernah dihitung → stok sistem 30
      await mv(b.id, 30, 1, "in");
      // A: mutasi sebelum hitungan (diabaikan), hitungan 50 pada hari 10, lalu masuk 20 & keluar 5, dan 8 lewat lokasi lain (diabaikan)
      await mv(a.id, 999, 2, "in");
      await tx.shiftReport.create({ data: { date: new Date(`${Y}-03-10T00:00:00Z`), shiftId: shift.id, divisionId: div.id, status: "TERKIRIM", picName: "Penghitung Uji", createdBy: "uji", stockCount: [{ itemId: a.id, name: a.name, unit: "kg", limit: 10, qty: 50 }] } });
      await mv(a.id, 20, 12, "in");
      await mv(a.id, 5, 13, "out");
      await tx.stockMovement.create({ data: { date: new Date(`${Y}-03-14T12:00:00+07:00`), type: "PENERIMAAN", itemId: a.id, qty: 8, toLocationId: lain.id, createdBy: "uji" } });
      // laporan lama (hari 5) tidak boleh mengalahkan yang lebih baru
      await tx.shiftReport.create({ data: { date: new Date(`${Y}-03-05T00:00:00Z`), shiftId: shift.id, divisionId: div.id, status: "TERKIRIM", createdBy: "uji", stockCount: [{ itemId: a.id, name: a.name, unit: "kg", limit: 10, qty: 7 }] } }).catch(() => undefined);
      const r = await stokGudangSederhana(tx);
      const A = r.baris.find((x) => x.itemId === a.id)!, B = r.baris.find((x) => x.itemId === b.id)!;
      expect(A).toMatchObject({ hitungan: 50, masuk: 20, keluar: 5, qty: 65, nilai: 130_000, status: "DIHITUNG", penghitung: "Penghitung Uji", tglHitung: `${Y}-03-10`, rendah: false });
      expect(B).toMatchObject({ hitungan: null, qty: 30, nilai: 15_000, status: "BELUM_DIHITUNG" });
    });
  });
});
