import { beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";

let actor: { id: string; name: string; can: () => boolean };
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

import { COA } from "@/lib/accounting";
import { cancelSale, createSale } from "@/lib/sales";
import { DIJUAL_WHERE } from "@/lib/itemCatalog";
import { locationSettings, qtyAt, recordMovement } from "@/lib/stock";
import { jakartaDateTime } from "@/lib/time";

const tag = Date.now().toString(36).slice(-5);
let storeId: string;
let seabank: string;
beforeAll(async () => {
  const u = await prisma.user.findUniqueOrThrow({ where: { username: "owner" } });
  actor = { id: u.id, name: u.name, can: () => true };
  storeId = (await prisma.setting.findUniqueOrThrow({ where: { key: "default_store_id" } })).value;
  seabank = (await prisma.bankAccount.findUniqueOrThrow({ where: { code: "SEABANK" } })).id;
});

describe("Single Pack bertipe SETENGAH JADI tetap bisa dijual (Satuan) dan dihitung", () => {
  it("dijual: stok keluar dari gudang setengah jadi, persediaan 1-1402 dikredit & HPP didebit (bukan beban selisih); batal mengembalikan ke WIP", async () => {
    const { wip, finished } = await locationSettings(prisma);
    const it = await prisma.item.create({ data: { sku: `MG-S${tag}`, name: `Single Pack jual ${tag}`, type: "BARANG_DALAM_PROSES", unit: "pcs", avgCost: 1500n } });
    const store = await prisma.store.findFirstOrThrow();
    await prisma.product.create({ data: { sku: `PS-${tag}`, name: `Satuan Single Pack ${tag}`, type: "SATUAN", variant: "COWOK", packQty: 1, storeId: store.id, finishedItemId: it.id } });
    await prisma.stockMovement.create({ data: { type: "PENERIMAAN", itemId: it.id, toLocationId: wip!, qty: 10, unitCost: 1500, createdBy: "t", ref: `AWAL:${tag}`, date: jakartaDateTime("2027-08-01", "08:00") } });
    // muncul di daftar barang yang boleh dijual; item setengah jadi TANPA produk tidak
    expect(await prisma.item.count({ where: { id: it.id, ...DIJUAL_WHERE } })).toBe(1);
    const lain = await prisma.item.create({ data: { sku: `SJ-L${tag}`, name: `Setengah jadi lain ${tag}`, type: "BARANG_DALAM_PROSES", unit: "pcs" } });
    expect(await prisma.item.count({ where: { id: lain.id, ...DIJUAL_WHERE } })).toBe(0);
    await expect(createSale({ date: jakartaDateTime("2027-08-02", "10:00"), storeId, lines: [{ itemId: lain.id, qty: 1, price: 1000 }], paidNow: 1000, bankAccountId: seabank }, actor)).rejects.toThrow(/bukan produk jadi/);

    const { sale } = await createSale({ date: jakartaDateTime("2027-08-02", "10:00"), storeId, lines: [{ itemId: it.id, qty: 4, price: 5000 }], paidNow: 20000, bankAccountId: seabank }, actor);
    expect(await qtyAt(prisma, it.id, wip!)).toBe(6);
    expect(await qtyAt(prisma, it.id, finished!)).toBe(0);
    const mv = await prisma.stockMovement.findFirstOrThrow({ where: { ref: sale.number, itemId: it.id } });
    expect(mv.fromLocationId).toBe(wip);
    const ls = await prisma.journalLine.findMany({ where: { journalId: mv.journalId! }, include: { account: true } });
    const by = (code: string) => ls.find((l) => l.account.code === code);
    expect(by(COA.HPP)?.debit).toBe(6000n); // 4 × 1.500
    expect(by(COA.PERSEDIAAN_BDP)?.credit).toBe(6000n);
    expect(by(COA.BEBAN_SELISIH_PERSEDIAAN)).toBeUndefined();
    expect(by(COA.PERSEDIAAN_JADI)).toBeUndefined();

    await cancelSale(sale.id, "uji batal", actor, jakartaDateTime("2027-08-03", "10:00"));
    expect(await qtyAt(prisma, it.id, wip!)).toBe(10);
  });

  it("pengeluaran Packing (LPH) untuk Single Pack setengah jadi dibukukan ke HPP, bukan Beban Selisih", async () => {
    const { wip } = await locationSettings(prisma);
    const it = await prisma.item.create({ data: { sku: `MG-K${tag}`, name: `Single Pack kemas ${tag}`, type: "BARANG_DALAM_PROSES", unit: "pcs", avgCost: 800n } });
    await prisma.stockMovement.create({ data: { type: "PENERIMAAN", itemId: it.id, toLocationId: wip!, qty: 5, unitCost: 800, createdBy: "t", ref: `AWAL:${tag}`, date: jakartaDateTime("2027-08-01", "08:00") } });
    const mv = await prisma.$transaction((tx) => recordMovement(tx, { type: "PENGELUARAN", itemId: it.id, qty: 2, fromLocationId: wip!, hpp: true, allowNegative: true, ref: `LPH:uji${tag}:1`, date: jakartaDateTime("2027-08-02", "15:00") }, actor));
    const ls = await prisma.journalLine.findMany({ where: { journalId: mv.journalId! }, include: { account: true } });
    expect(ls.find((l) => l.account.code === COA.HPP)?.debit).toBe(1600n);
    expect(ls.find((l) => l.account.code === COA.PERSEDIAAN_BDP)?.credit).toBe(1600n);
    // tanpa hpp: perilaku lama tetap (setengah jadi keluar = beban selisih)
    const mv2 = await prisma.$transaction((tx) => recordMovement(tx, { type: "PENGELUARAN", itemId: it.id, qty: 1, fromLocationId: wip!, allowNegative: true, ref: `X:${tag}`, date: jakartaDateTime("2027-08-02", "16:00") }, actor));
    const ls2 = await prisma.journalLine.findMany({ where: { journalId: mv2.journalId! }, include: { account: true } });
    expect(ls2.find((l) => l.account.code === COA.BEBAN_SELISIH_PERSEDIAAN)?.debit).toBe(800n);
  });
});
