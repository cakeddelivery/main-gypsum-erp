import { describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ikutiPerubahanTipe } from "@/lib/itemTypeChange";
import { diagnosaTipeItem, planReklasTipe, terapkanReklasTipe } from "@/lib/diagnosaTipeItem";
import { locationSettings, qtyAt } from "@/lib/stock";

class Rollback extends Error {}
const tag = Date.now().toString(36).slice(-5).toUpperCase();
async function inRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>) {
  await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 60000 }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
}
const actor = { id: "t", name: "uji" };

describe("jenis barang berubah: stok & akun ikut", () => {
  it("saldo gudang lama dipindah ke gudang jenis baru + reklas jurnal; diagnosa menjelaskan; reklas skrip idempoten", async () => {
    await inRollback(async (tx) => {
      const { finished, wip } = await locationSettings(tx);
      const it = await tx.item.create({ data: { sku: `MG-X${tag}`, name: `Single Pack uji ${tag}`, type: "BARANG_JADI", unit: "pcs", avgCost: 2000n } });
      await tx.stockMovement.create({ data: { type: "PENERIMAAN", itemId: it.id, toLocationId: finished!, qty: 100, unitCost: 2000, createdBy: "t", ref: `AWAL:${tag}`, date: new Date() } });
      await tx.item.update({ where: { id: it.id }, data: { type: "BARANG_DALAM_PROSES" } });
      const r = await ikutiPerubahanTipe(tx, it, "BARANG_JADI", "BARANG_DALAM_PROSES", actor);
      expect(r).toMatchObject({ dipindah: 1, nilai: 200_000 });
      expect(await qtyAt(tx, it.id, wip!)).toBe(100);
      expect(await qtyAt(tx, it.id, finished!)).toBe(0);
      const j = await tx.journal.findFirstOrThrow({ where: { source: "KOREKSI_TIPE_ITEM", sourceId: { startsWith: it.id } }, include: { lines: { include: { account: true } } } });
      expect(j.lines.map((l) => `${l.account.code}:${l.debit}:${l.credit}`).sort()).toEqual(["1-1402:200000:0", "1-1403:0:200000"].sort());
      const audit = await tx.auditLog.findFirst({ where: { entity: "Item", entityId: it.id, action: "ITEM_TIPE_BERUBAH" } });
      expect(audit).not.toBeNull();
      const d = (await diagnosaTipeItem(tx, [it.sku]))[0];
      expect(d.terbelah).toBe(false);
      expect(d.jejakTipe[0]).toMatch(/BARANG_JADI → BARANG_DALAM_PROSES/);
    });
  });

  it("jenis berubah tanpa pindah stok (skrip): diagnosa menandai terbelah + tanpa jejak; reklas dihitung & idempoten", async () => {
    await inRollback(async (tx) => {
      const { finished } = await locationSettings(tx);
      const it = await tx.item.create({ data: { sku: `MG-Y${tag}`, name: `Single Pack uji2 ${tag}`, type: "BARANG_JADI", unit: "pcs", avgCost: 1000n } });
      await tx.stockMovement.create({ data: { type: "PENERIMAAN", itemId: it.id, toLocationId: finished!, qty: 50, unitCost: 1000, createdBy: "t", ref: `AWAL:${tag}`, date: new Date() } });
      await tx.item.update({ where: { id: it.id }, data: { type: "BARANG_DALAM_PROSES" } }); // diubah langsung, stok tidak ikut
      const d = (await diagnosaTipeItem(tx, [it.sku]))[0];
      expect(d.terbelah).toBe(true);
      expect(d.vonis.join("\n")).toMatch(/TERBELAH/);
      expect(d.vonis.join("\n")).toMatch(/Tidak ada jejak perubahan jenis/);
      const plan = await planReklasTipe(tx, [it.sku], "BARANG_JADI");
      expect(plan[0]).toMatchObject({ qty: 50, nilai: 50_000, sudah: false });
      expect(await terapkanReklasTipe(tx, plan, actor)).toBe(1);
      expect((await planReklasTipe(tx, [it.sku], "BARANG_JADI"))[0].sudah).toBe(true);
      expect(await terapkanReklasTipe(tx, await planReklasTipe(tx, [it.sku], "BARANG_JADI"), actor)).toBe(0); // idempoten
    });
  });
});
