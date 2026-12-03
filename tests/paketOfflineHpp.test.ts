import { beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

import { COA } from "@/lib/accounting";
import { cancelSale, createSale } from "@/lib/sales";
import { planHppPaket, terapkanHppPaket } from "@/lib/koreksiHppPaket";
import { locationSettings, qtyAt, recordMovement } from "@/lib/stock";
import { jakartaDateTime } from "@/lib/time";

const tag = Date.now().toString(36).slice(-5);
let actor: { id: string; name: string; can: () => boolean };
let storeId: string;
let seabank: string;
beforeAll(async () => {
  const u = await prisma.user.findUniqueOrThrow({ where: { username: "owner" } });
  actor = { id: u.id, name: u.name, can: () => true };
  storeId = (await prisma.setting.findUniqueOrThrow({ where: { key: "default_store_id" } })).value;
  seabank = (await prisma.bankAccount.findUniqueOrThrow({ where: { code: "SEABANK" } })).id;
});

async function paketItem(sku: string, type = "PAKET_12") {
  const it = await prisma.item.create({ data: { sku, name: `Paket uji ${sku}`, type: "BARANG_JADI", unit: "pcs", avgCost: 7000n } });
  const store = await prisma.store.findFirstOrThrow();
  await prisma.product.create({ data: { sku: `P-${sku}`, name: `Paket uji ${sku}`, type, variant: "COWOK", packQty: 12, storeId: store.id, finishedItemId: it.id } });
  return it;
}

describe("Penjualan Paket: komponen Single Pack sudah ke HPP di laporan Packing", () => {
  it("createSale produk Paket hanya mencatat pendapatan: tanpa stok & HPP; produk satuan tetap normal; peringatan tampil", async () => {
    const { finished } = await locationSettings(prisma);
    const paket = await paketItem(`PK-${tag}-1`);
    const biasa = await prisma.item.create({ data: { sku: `BJ-${tag}-1`, name: `Barang biasa ${tag}`, type: "BARANG_JADI", unit: "pcs", avgCost: 2000n } });
    await prisma.stockMovement.create({ data: { type: "PENERIMAAN", itemId: biasa.id, toLocationId: finished!, qty: 10, unitCost: 2000, createdBy: "t", ref: `AWAL:${tag}`, date: jakartaDateTime("2027-09-01", "08:00") } });
    const { sale, warnings } = await createSale({ date: jakartaDateTime("2027-09-02", "10:00"), storeId, lines: [{ itemId: paket.id, qty: 2, price: 100000 }, { itemId: biasa.id, qty: 3, price: 5000 }], paidNow: 215000, bankAccountId: seabank }, actor);
    expect(warnings.join(" ")).toMatch(/laporan shift Packing/);
    expect(await prisma.stockMovement.count({ where: { ref: sale.number, itemId: paket.id } })).toBe(0);
    expect(await qtyAt(prisma, paket.id, finished!)).toBe(0);
    expect(await qtyAt(prisma, biasa.id, finished!)).toBe(7);
    expect(Number(sale.hpp)).toBe(6000); // hanya barang biasa: 3 × 2.000
    const lines = await prisma.saleLine.findMany({ where: { saleId: sale.id } });
    expect(Number(lines.find((l) => l.itemId === paket.id)!.unitCost)).toBe(7000); // info margin, tidak dijurnal
    // pendapatan tetap penuh
    expect(Number(sale.total)).toBe(215000);
    await cancelSale(sale.id, "uji batal", actor, jakartaDateTime("2027-09-03", "10:00"));
    expect(await qtyAt(prisma, biasa.id, finished!)).toBe(10);
  });

  it("koreksi: penjualan Paket yang sudah dobel → jurnal HPP dibalik (bukan dihapus), stok Paket kembali, idempoten; nota dibatalkan & non-Paket dilewati", async () => {
    const { finished } = await locationSettings(prisma);
    const paket = await paketItem(`PK-${tag}-2`, "PAKET_24");
    // Meniru penjualan lama: PENGELUARAN Paket dengan jurnal HPP (perilaku sebelum perbaikan)
    const { sale } = await createSale({ date: jakartaDateTime("2027-09-05", "10:00"), storeId, lines: [{ itemId: paket.id, qty: 1, price: 150000 }], paidNow: 150000, bankAccountId: seabank }, actor);
    const old = await prisma.$transaction((tx) => recordMovement(tx, { type: "PENGELUARAN", itemId: paket.id, qty: 4, fromLocationId: finished!, allowNegative: true, hpp: true, ref: sale.number, note: "Penjualan lama", date: jakartaDateTime("2027-09-05", "10:00") }, actor));
    expect(old.journalId).toBeTruthy();
    expect(await qtyAt(prisma, paket.id, finished!)).toBe(-4);

    const plan = await planHppPaket(prisma, { sale: [sale.number] });
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ sale: sale.number, qty: 4, unitCost: 7000, nilai: 28000, sudah: false });
    // pratinjau tidak mengubah apa pun
    expect(await qtyAt(prisma, paket.id, finished!)).toBe(-4);

    const r = await prisma.$transaction((tx) => terapkanHppPaket(tx, plan, { id: "t", name: "t" }, jakartaDateTime("2027-09-10", "10:00")));
    expect(r).toEqual({ n: 1, total: 28000 });
    expect(await qtyAt(prisma, paket.id, finished!)).toBe(0);
    // jurnal asli tetap ada + ada pembaliknya; HPP bersih 0
    expect(await prisma.journal.count({ where: { id: old.journalId! } })).toBe(1);
    const rev = await prisma.journal.findFirstOrThrow({ where: { reversalOfId: old.journalId! }, include: { lines: { include: { account: true } } } });
    expect(rev.lines.find((l) => l.account.code === COA.HPP)?.credit).toBe(28000n);
    expect(rev.lines.find((l) => l.account.code === COA.PERSEDIAAN_JADI)?.debit).toBe(28000n);
    // idempoten
    const again = await planHppPaket(prisma, { sale: [sale.number] });
    expect(again[0].sudah).toBe(true);
    expect(await prisma.$transaction((tx) => terapkanHppPaket(tx, again, { id: "t", name: "t" }))).toEqual({ n: 0, total: 0 });
    // --kecuali melewati nota
    expect(await planHppPaket(prisma, { sale: [sale.number], kecuali: [sale.number] })).toHaveLength(0);
  });
});
