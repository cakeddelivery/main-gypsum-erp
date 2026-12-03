import { describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { COA } from "@/lib/accounting";
import { postWorkshopTx } from "@/lib/produksiWorkshop";
import { flowLines, plannedFlow, summaryOf, workLines } from "@/lib/shiftReport";
import { itemQty, locationSettings, qtyAt, reverseMovementsByRef } from "@/lib/stock";

class Rollback extends Error {}
const tag = Date.now().toString(36).slice(-5).toUpperCase();
const actor = { id: "t", name: "uji" };
async function inRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>) {
  await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 60000 }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
}

describe("Assembling workshop di laporan shift", () => {
  it("rencana stok: bagian ws → Single Pack per karakter MASUK; borongan tetap tidak diposting", () => {
    const work = { ws: { cowok: 12, cewek: 8, hewan: 0 } };
    expect(plannedFlow("ASSEMBLING", work)).toEqual([{ kind: "jadi", key: "Cowok", qty: 12, dir: "in" }, { kind: "jadi", key: "Cewek", qty: 8, dir: "in" }]);
    expect(flowLines(plannedFlow("ASSEMBLING", work))).toEqual(["+ Produk jadi Cowok 12", "+ Produk jadi Cewek 8"]);
    expect(plannedFlow("ASSEMBLING", { jadi: [{ name: "Eva", v: [10, null, 5, null] }] })).toEqual([]);
    expect(summaryOf("ASSEMBLING", work)).toEqual([{ label: "Total Single Pack workshop", unit: "pcs", value: 20 }]);
    expect(workLines("ASSEMBLING", work).join("\n")).toMatch(/Single Pack Cowok|Cowok/);
  });

  it("postWorkshopTx mode laporan: bahan keluar & hasil masuk; bahan minus boleh; nilai Rp 0 tidak menggagalkan; mode biasa menolak Rp 0", async () => {
    await inRollback(async (tx) => {
      const { wip, raw } = await locationSettings(tx);
      const sp = await tx.item.create({ data: { sku: `MG-A${tag}`, name: `Single Pack A ${tag}`, type: "BARANG_DALAM_PROSES", unit: "pcs", avgCost: 100n } });
      const kering = await tx.item.create({ data: { sku: `SJ-A${tag}`, name: `Kering A ${tag}`, type: "BARANG_DALAM_PROSES", unit: "pcs", avgCost: 400n } });
      const kemas = await tx.item.create({ data: { sku: `BB-A${tag}`, name: `Kemas A ${tag}`, type: "BAHAN_BAKU", unit: "pcs", avgCost: 50n } });
      await tx.itemRecipeLine.create({ data: { itemId: sp.id, componentId: kering.id, qty: 1, useUnit: "pcs" } });
      await tx.itemRecipeLine.create({ data: { itemId: sp.id, componentId: kemas.id, qty: 2, useUnit: "pcs" } });
      await tx.stockMovement.create({ data: { type: "PENERIMAAN", itemId: kering.id, toLocationId: wip!, qty: 5, unitCost: 400, createdBy: "t", ref: `AWAL:${tag}`, date: new Date() } });
      // stok kemas 0 (akan minus), kering 5 < 8 → minus 3; mode laporan tetap jalan
      const r = await postWorkshopTx(tx, { outputItemId: sp.id, qty: 8, date: new Date("2027-11-01T08:00:00Z"), ref: `LPH:uji${tag}:1`, note: "uji", lenient: true, journal: { source: "LAPORAN_SHIFT", sourceId: `uji${tag}:1:ws`, description: "uji ws" } }, actor);
      expect(r.bahan).toBe(8 * 400 + 16 * 50); // 3.200 + 800
      expect(await qtyAt(tx, sp.id, wip!)).toBe(8);
      expect(await qtyAt(tx, kering.id, wip!)).toBe(-3);
      expect(await qtyAt(tx, kemas.id, raw!)).toBe(-16);
      const j = await tx.journal.findFirstOrThrow({ where: { source: "LAPORAN_SHIFT", sourceId: `uji${tag}:1:ws` }, include: { lines: { include: { account: true } } } });
      expect(j.lines.find((l) => l.account.code === COA.PERSEDIAAN_BDP && l.debit > 0n)?.debit).toBe(BigInt(r.value));
      expect(j.lines.find((l) => l.account.code === COA.PERSEDIAAN_BAHAN)?.credit).toBe(800n);
      // semua bahan berharga 0: mode laporan lolos tanpa jurnal; mode biasa ditolak
      const sp2 = await tx.item.create({ data: { sku: `MG-B${tag}`, name: `Single Pack B ${tag}`, type: "BARANG_DALAM_PROSES", unit: "pcs", avgCost: 100n } });
      const gratis = await tx.item.create({ data: { sku: `BB-B${tag}`, name: `Gratis B ${tag}`, type: "BAHAN_BAKU", unit: "pcs", avgCost: 0n } });
      await tx.itemRecipeLine.create({ data: { itemId: sp2.id, componentId: gratis.id, qty: 1, useUnit: "pcs" } });
      await tx.stockMovement.create({ data: { type: "PENERIMAAN", itemId: gratis.id, toLocationId: raw!, qty: 10, unitCost: 0, createdBy: "t", ref: `AWAL:${tag}b`, date: new Date() } });
      const z = await postWorkshopTx(tx, { outputItemId: sp2.id, qty: 3, date: new Date("2027-11-01T08:00:00Z"), ref: `LPH:uji${tag}:2`, note: "uji", lenient: true, journal: { source: "LAPORAN_SHIFT", sourceId: `uji${tag}:2:ws`, description: "uji" } }, actor);
      expect(z.journalId).toBeNull();
      expect(await qtyAt(tx, sp2.id, wip!)).toBe(3);
      await expect(postWorkshopTx(tx, { outputItemId: sp2.id, qty: 1, date: new Date(), ref: `WSP:x${tag}`, note: "uji", journal: { source: "WORKSHOP", sourceId: `x${tag}`, description: "uji" } }, actor)).rejects.toThrow(/bernilai Rp 0/);
    });
  });
  it("nilai 0: Single Pack masuk Rp 0 (bukan harga rata-rata) sehingga nilai stok tetap = GL, juga setelah revisi; ada peringatan + audit", async () => {
    await inRollback(async (tx) => {
      const { wip, raw } = await locationSettings(tx);
      const sp = await tx.item.create({ data: { sku: `MG-C${tag}`, name: `Single Pack C ${tag}`, type: "BARANG_DALAM_PROSES", unit: "pcs", avgCost: 500n } });
      const gratis = await tx.item.create({ data: { sku: `BB-C${tag}`, name: `Gratis C ${tag}`, type: "BAHAN_BAKU", unit: "pcs", avgCost: 0n } });
      await tx.itemRecipeLine.create({ data: { itemId: sp.id, componentId: gratis.id, qty: 1, useUnit: "pcs" } });
      await tx.stockMovement.create({ data: { type: "PENERIMAAN", itemId: gratis.id, toLocationId: raw!, qty: 100, unitCost: 0, createdBy: "t", ref: `AWAL:${tag}g`, date: new Date() } });
      // 10 pcs @ 500 = nilai stok 5.000 (diasumsikan sudah = GL)
      await tx.stockMovement.create({ data: { type: "PENERIMAAN", itemId: sp.id, toLocationId: wip!, qty: 10, unitCost: 500, createdBy: "t", ref: `AWAL:${tag}s`, date: new Date() } });
      const nilai = async () => Math.round((await itemQty(tx, sp.id)) * Number((await tx.item.findUniqueOrThrow({ where: { id: sp.id } })).avgCost));
      expect(await nilai()).toBe(5000);
      const ref = `LPH:uji${tag}:1`;
      const post = () => postWorkshopTx(tx, { outputItemId: sp.id, qty: 8, date: new Date("2027-11-01T08:00:00Z"), ref, note: "uji", lenient: true, journal: { source: "LAPORAN_SHIFT", sourceId: `uji${tag}:1:ws`, description: "uji" } }, actor);
      const r1 = await post();
      expect(r1).toMatchObject({ nolNilai: true, journalId: null, value: 0 });
      const mv = await tx.stockMovement.findFirstOrThrow({ where: { ref, itemId: sp.id, type: "HASIL_PRODUKSI" } });
      expect(Number(mv.unitCost)).toBe(0);
      expect(Math.abs((await nilai()) - 5000)).toBeLessThanOrEqual(9); // nilai stok tidak bertambah (selisih pembulatan harga rata-rata)
      expect(await tx.auditLog.count({ where: { action: "WORKSHOP_NILAI_NOL", entityId: sp.id } })).toBe(1);
      expect(await tx.journal.count({ where: { source: "LAPORAN_SHIFT", sourceId: `uji${tag}:1:ws` } })).toBe(0);
      // revisi: balik versi lama lalu posting ulang → nilai stok tetap ≈ GL
      await reverseMovementsByRef(tx, ref, `BATAL-${ref}`, "uji revisi", actor, { keepDate: true });
      expect(Math.abs((await nilai()) - 5000)).toBeLessThanOrEqual(9);
      await post();
      expect(Math.abs((await nilai()) - 5000)).toBeLessThanOrEqual(9);
    });
  });
});
