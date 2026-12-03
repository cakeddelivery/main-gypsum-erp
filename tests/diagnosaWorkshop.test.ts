import { describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { diagnosaWorkshopResep } from "@/lib/diagnosaWorkshop";
import { locationSettings } from "@/lib/stock";

class Rollback extends Error {}
const tag = Date.now().toString(36).slice(-5).toUpperCase();
async function inRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>) {
  await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 60000 }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
}

describe("diagnosa:workshop-resep", () => {
  it("barang tanpa resep tidak muncul; dengan resep: komponen, stok, biaya per unit, maksimum dibuat, bahan berharga 0 ditandai", async () => {
    await inRollback(async (tx) => {
      const { wip, raw } = await locationSettings(tx);
      const sp = await tx.item.create({ data: { sku: `MG-W${tag}`, name: `Single Pack W ${tag}`, type: "BARANG_DALAM_PROSES", unit: "pcs" } });
      const kering = await tx.item.create({ data: { sku: `SJ-W${tag}`, name: `Patung kering W ${tag}`, type: "BARANG_DALAM_PROSES", unit: "pcs", avgCost: 400n } });
      const cat = await tx.item.create({ data: { sku: `BB-W${tag}`, name: `Cat W ${tag}`, type: "BAHAN_BAKU", unit: "kg", hppUnit: "gram", hppFactor: 1000, avgCost: 0n } });
      await tx.stockMovement.create({ data: { type: "PENERIMAAN", itemId: kering.id, toLocationId: wip!, qty: 10, unitCost: 400, createdBy: "t", ref: `AWAL:${tag}`, date: new Date() } });
      await tx.stockMovement.create({ data: { type: "PENERIMAAN", itemId: cat.id, toLocationId: raw!, qty: 2, unitCost: 0, createdBy: "t", ref: `AWAL:${tag}c`, date: new Date() } });

      let d = (await diagnosaWorkshopResep(tx, { skus: [sp.sku] }))[0];
      expect(d).toMatchObject({ sumber: "(tidak ada)", muncul: false });
      expect(d.vonis.join("\n")).toMatch(/TIDAK punya resep/);

      await tx.itemRecipeLine.create({ data: { itemId: sp.id, componentId: kering.id, qty: 1, useUnit: "pcs" } });
      await tx.itemRecipeLine.create({ data: { itemId: sp.id, componentId: cat.id, qty: 5, useUnit: "gram" } }); // 5 gram = 0,005 kg per unit
      d = (await diagnosaWorkshopResep(tx, { skus: [sp.sku] }))[0];
      expect(d).toMatchObject({ sumber: "ItemRecipeLine", muncul: true, biayaBahan: 400, maksProduksi: 10 });
      const k = d.komponen.find((x) => x.sku === cat.sku)!;
      expect(k).toMatchObject({ perUnitStok: 0.005, stok: 2, avgCost: 0 });
      expect(k.catatan.join(" ")).toMatch(/harga rata-rata 0/);
    });
  });
});
