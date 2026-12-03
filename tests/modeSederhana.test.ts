import { beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";

// Mode sederhana dinyalakan HANYA di file tes ini (mock modul), supaya tidak menggeser setting global yang dipakai tes lain
vi.mock("@/lib/modeSederhana", async (orig) => ({ ...(await orig<typeof import("@/lib/modeSederhana")>()), modeSederhana: vi.fn(async () => true) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

import { cancelSale, cancelSalePayment, createSale, paySale } from "@/lib/sales";
import { flowEnabled, flowEnabledOn } from "@/lib/shiftReportFlow";
import { applyShiftStockCount } from "@/lib/shiftReportStock";
import { MODE_SEDERHANA_SETTING, modeSederhana as realMode } from "@/lib/modeSederhana";
import { jakartaDateTime } from "@/lib/time";

const tag = Date.now().toString(36).slice(-5);
let actor: { id: string; name: string; can: () => boolean };
let storeId: string;
let bank: string;
beforeAll(async () => {
  const u = await prisma.user.findUniqueOrThrow({ where: { username: "owner" } });
  actor = { id: u.id, name: u.name, can: () => true };
  storeId = (await prisma.setting.findUniqueOrThrow({ where: { key: "default_store_id" } })).value;
  bank = (await prisma.bankAccount.findUniqueOrThrow({ where: { code: "SEABANK" } })).id;
});

describe("Mode sederhana: penjualan & laporan hanya catatan", () => {
  it("penjualan tanpa stok: tidak diblokir, tanpa mutasi stok, tanpa jurnal; cicilan & batal juga tanpa jurnal", async () => {
    const journals0 = await prisma.journal.count();
    // barang tanpa stok sama sekali, bahkan bertipe bahan baku (di mode biasa ditolak "bukan produk jadi")
    const it = await prisma.item.create({ data: { sku: `MS-${tag}`, name: `Barang MS ${tag}`, type: "BAHAN_BAKU", unit: "pcs", avgCost: 700n } });
    const { sale, warnings } = await createSale({ date: jakartaDateTime("2027-12-02", "10:00"), storeId, newCustomerName: `Pelanggan MS ${tag}`, lines: [{ itemId: it.id, qty: 3, price: 5000 }], paidNow: 5000, bankAccountId: bank, dueDate: jakartaDateTime("2027-12-20", "10:00") }, actor);
    expect(warnings).toEqual([]);
    expect(sale.journalId).toBeNull();
    expect(Number(sale.hpp)).toBe(0);
    expect(await prisma.stockMovement.count({ where: { itemId: it.id } })).toBe(0);
    const line = await prisma.saleLine.findFirstOrThrow({ where: { saleId: sale.id } });
    expect(Number(line.qty)).toBe(3);
    const pay0 = await prisma.salePayment.findFirstOrThrow({ where: { saleId: sale.id, initial: true } });
    expect(pay0.journalId).toBeNull();
    const rcv = await prisma.receivable.findFirstOrThrow({ where: { saleId: sale.id } });
    expect(rcv.journalId).toBeNull();
    expect(Number(rcv.amount)).toBe(10000);
    const p = await paySale(sale.id, { date: jakartaDateTime("2027-12-03", "10:00"), amount: 4000, bankAccountId: bank }, actor);
    expect(p.payment.journalId).toBeNull();
    await cancelSalePayment(p.payment.id, "uji batal cicilan", actor, jakartaDateTime("2027-12-04", "09:00"));
    await cancelSale(sale.id, "uji mode sederhana", actor, jakartaDateTime("2027-12-04", "10:00"));
    expect(await prisma.journal.count()).toBe(journals0); // tidak ada jurnal baru sama sekali
    expect(await prisma.stockMovement.count({ where: { itemId: it.id } })).toBe(0);
  });

  it("laporan shift: sakelar stok tidak berlaku, hitungan stok akhir tidak menyesuaikan stok", async () => {
    expect(await flowEnabled()).toBe(false);
    expect(await flowEnabledOn("2099-01-01")).toBe(false);
    expect(await applyShiftStockCount("tidak-ada", actor)).toEqual({ adjusted: 0, skipped: "mode sederhana" });
  });

  it("helper membaca setting mode_sederhana (bawaan mati)", async () => {
    const reader = (v: string | null) => ({ setting: { findUnique: async () => (v == null ? null : { value: v }) } });
    const real = (await vi.importActual<typeof import("@/lib/modeSederhana")>("@/lib/modeSederhana")).modeSederhana;
    expect(await real(reader(null))).toBe(false);
    expect(await real(reader("false"))).toBe(false);
    expect(await real(reader("true"))).toBe(true);
    expect(MODE_SEDERHANA_SETTING).toBe("mode_sederhana");
    expect(typeof realMode).toBe("function");
  });
});
