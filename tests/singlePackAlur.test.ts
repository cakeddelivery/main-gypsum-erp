import { describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { isSinglePackCandidate } from "@/lib/singlePackDiag";
import { isSinglePackItemName } from "@/lib/singlePackMerge";
import { diagnosaSinglePackAlur, planSinglePackSaldo } from "@/lib/singlePackAlur";

class Rollback extends Error {}
const tag = Date.now().toString(36).slice(-5).toUpperCase();

describe("Diagnosis alur Single Pack + koreksi saldo", () => {
  it("hasil masuk ke barang lain (setoran borongan) sedangkan Packing memakai flowItem: diagnosis menunjuk ketidakcocokan, usulan memindahkan saldo plus ke barang yang minus; tugas dialihkan", async () => {
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const store = await tx.store.findFirstOrThrow();
      const loc = await tx.location.findFirstOrThrow();
      await tx.item.updateMany({ where: { sku: "BJ-SAT-COWOK" }, data: { sku: `OLD-${tag}`, active: false } });
      const others = (await tx.item.findMany({ where: { active: true } })).filter((i) => isSinglePackItemName("COWOK", i.name) || isSinglePackCandidate("COWOK", i));
      await tx.item.updateMany({ where: { id: { in: others.map((o) => o.id) } }, data: { active: false } });
      await tx.product.updateMany({ where: { type: "SATUAN", variant: "COWOK" }, data: { familyId: null, active: false } });
      let fam = await tx.productFamily.findFirst({ where: { name: "Satuan Single Pack" } });
      fam ??= await tx.productFamily.create({ data: { code: `IND-S${tag}`, name: "Satuan Single Pack", type: "SATUAN" } });
      const axis = (await tx.variantAxis.findFirst({ where: { familyId: fam.id } })) ?? (await tx.variantAxis.create({ data: { familyId: fam.id, name: "Series" } }));
      const opt = (await tx.variantOption.findFirst({ where: { axisId: axis.id, name: "Cowok" } })) ?? (await tx.variantOption.create({ data: { axisId: axis.id, name: "Cowok", variant: "COWOK" } }));
      // T = barang yang dipakai Packing (flowItem, hanya keluar); H = barang keluaran tugas borongan (hasil masuk di sini)
      const T = await tx.item.create({ data: { sku: `MG-T${tag}`, name: "Single Pack Cowok", type: "BARANG_JADI", unit: "pcs", avgCost: 1000n } });
      const H = await tx.item.create({ data: { sku: `MG-H${tag}`, name: "Patung satuan Cowok", type: "BARANG_JADI", unit: "pcs", avgCost: 1000n } });
      await tx.product.create({ data: { sku: `MG-P${tag}`, name: "Satuan Single Pack · Cowok", type: "SATUAN", variant: "COWOK", packQty: 1, storeId: store.id, finishedItemId: T.id, familyId: fam.id, variantValues: { create: [{ optionId: opt.id, axisId: axis.id } as never] } } as never }).catch(async () => {
        await tx.product.create({ data: { sku: `MG-P${tag}`, name: "Satuan Single Pack · Cowok", type: "SATUAN", variant: "COWOK", packQty: 1, storeId: store.id, finishedItemId: T.id, familyId: fam!.id } });
      });
      const task = await tx.pieceTask.create({ data: { code: `TG-${tag}`, name: `Assembling Cowok ${tag}`, ratePerPcs: 100n, outputItemId: H.id } });
      await tx.stockMovement.create({ data: { type: "PENGELUARAN", itemId: T.id, fromLocationId: loc.id, qty: 40, createdBy: "t", ref: `LPH:uji${tag}:1` } });
      await tx.stockMovement.create({ data: { type: "PENERIMAAN", itemId: H.id, toLocationId: loc.id, qty: 30, unitCost: 1000, createdBy: "t", ref: `PND:${tag}` } });

      const v = (await diagnosaSinglePackAlur(tx)).find((x) => x.variant === "COWOK")!;
      expect(v.items.find((i) => i.sku === T.sku)).toMatchObject({ flowItem: true, saldo: [expect.objectContaining({ qty: -40 })] });
      expect(v.items.find((i) => i.sku === H.sku)!.flows[0]).toMatchObject({ ref: "PND", masuk: 30 });
      expect(v.vonis.join("\n")).toMatch(new RegExp(`${T.sku} dipakai Packing`));

      const plan = await planSinglePackSaldo(tx);
      const p = plan.pindah.find((x) => x.variant === "COWOK")!;
      expect(p).toMatchObject({ qty: 30, sameValue: true });
      expect([p.dari.sku, p.ke.sku]).toEqual([H.sku, T.sku]);
      expect(plan.peta.find((x) => x.code === task.code)).toMatchObject({ dari: H.sku, ke: T.sku });
      throw new Rollback();
    }, { timeout: 60000 }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
  });
});
