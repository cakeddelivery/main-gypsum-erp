import { describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { COA, defaultStoreId, postJournal } from "@/lib/accounting";
import { diagnosaPersediaanItem } from "@/lib/persediaanItem";
import { planReklasTipe, terapkanReklasTipe } from "@/lib/diagnosaTipeItem";
import { locationSettings, recordMovement } from "@/lib/stock";

class Rollback extends Error {}
const tag = Date.now().toString(36).slice(-5).toUpperCase();
const actor = { id: "t", name: "uji" };
async function inRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>) {
  await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 60000 }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
}

describe("diagnosa:persediaan-item + reklas berbasis saldo GL barang", () => {
  it("jurnal mutasi (STOK) + setoran borongan (BORONGAN) menempel ke barang; reklas = saldo GL di akun lama (bukan qty × harga); idempoten", async () => {
    await inRollback(async (tx) => {
      const { finished } = await locationSettings(tx);
      const storeId = await defaultStoreId(tx);
      const it = await tx.item.create({ data: { sku: `MG-G${tag}`, name: `Single Pack GL ${tag}`, type: "BARANG_JADI", unit: "pcs", avgCost: 600n } });
      const at = new Date("2027-10-01T05:00:00Z");
      // Setoran borongan: HASIL_PRODUKSI 100 pcs @ 250 (upah dikapitalisasi), jurnal source BORONGAN: Dr 1-1403 25.000 / Cr Beban Gaji Produksi
      const hsbId = `HSB${tag}`;
      await tx.stockMovement.create({ data: { type: "HASIL_PRODUKSI", itemId: it.id, toLocationId: finished!, qty: 100, unitCost: 250, createdBy: "t", ref: `HSB:${hsbId}`, date: at } });
      await postJournal(tx, { date: at, storeId, description: "Borongan uji", source: "BORONGAN", sourceId: hsbId, actor, lines: [{ accountCode: COA.PERSEDIAAN_JADI, debit: 25000 }, { accountCode: COA.BEBAN_GAJI_PRODUKSI, credit: 25000 }] });
      // Packing LPH: keluar 90 pcs @ 600 (harga rata-rata) → Dr HPP / Cr 1-1403 54.000
      await recordMovement(tx, { type: "PENGELUARAN", itemId: it.id, qty: 90, fromLocationId: finished!, hpp: true, allowNegative: true, ref: `LPH:uji${tag}:1`, date: new Date("2027-10-02T08:00:00Z") }, actor);
      // Jenis berubah ke setengah jadi tanpa reklas
      await tx.item.update({ where: { id: it.id }, data: { type: "BARANG_DALAM_PROSES" } });

      const d = (await diagnosaPersediaanItem(tx, [it.sku]))[0];
      expect(d.glPerAkun[COA.PERSEDIAAN_JADI]).toBe(25000 - 54000);
      expect(d.glTotal).toBe(-29000);
      const hsb = d.rows.find((r) => r.grup === "HSB");
      expect(hsb).toBeTruthy();
      const lph = d.rows.find((r) => r.grup === "LPH")!;
      expect(lph.mutasi).toBe(-54000); // 90 × 600
      expect(d.reklas).toEqual([{ dari: COA.PERSEDIAAN_JADI, ke: COA.PERSEDIAAN_BDP, nilai: -29000 }]);

      // Dasar stok = qty 10 × 600 = 6.000 (salah arah/jumlah untuk kasus ini); dasar GL = −29.000 (Dr 1-1403 / Cr 1-1402 29.000)
      const stok = await planReklasTipe(tx, [it.sku], "BARANG_JADI", "stok");
      expect(stok[0].nilai).toBe(6000);
      const gl = await planReklasTipe(tx, [it.sku], "BARANG_JADI", "gl");
      expect(gl[0]).toMatchObject({ nilai: -29000, dasar: "gl", sudah: false });
      expect(await terapkanReklasTipe(tx, gl, actor)).toBe(1);
      const j = await tx.journal.findFirstOrThrow({ where: { source: "KOREKSI_TIPE_ITEM", sourceId: `${it.id}:BARANG_JADI>BARANG_DALAM_PROSES` }, include: { lines: { include: { account: true } } } });
      expect(j.lines.map((l) => `${l.account.code}:${l.debit}:${l.credit}`).sort()).toEqual([`${COA.PERSEDIAAN_BDP}:0:29000`, `${COA.PERSEDIAAN_JADI}:29000:0`].sort());
      // setelah reklas: saldo GL menempel pindah ke akun jenis sekarang, tidak ada usulan reklas lagi
      const after = (await diagnosaPersediaanItem(tx, [it.sku]))[0];
      expect(after.glPerAkun[COA.PERSEDIAAN_JADI]).toBe(0);
      expect(after.glPerAkun[COA.PERSEDIAAN_BDP]).toBe(-29000);
      expect(after.reklas).toEqual([]);
      // idempoten
      expect((await planReklasTipe(tx, [it.sku], "BARANG_JADI", "gl"))[0].sudah).toBe(true);
      expect(await terapkanReklasTipe(tx, await planReklasTipe(tx, [it.sku], "BARANG_JADI", "gl"), actor)).toBe(0);
    });
  });
});
