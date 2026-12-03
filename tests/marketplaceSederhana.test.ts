import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { catatKas, simpanRekening } from "@/lib/kas";
import { cocokkanOtomatis, daftarPenarikan, kandidatKas, laporanMarketplace, lepasTautan, tautkanManual } from "@/lib/marketplaceSederhana";

const tag = Date.now().toString(36).slice(-5).toUpperCase();
const actor = { id: "t", name: "uji" };
const Y = 2100 + (Date.now() % 800); // tahun unik per jalan (DB uji bersama)
const d = (day: number) => `${Y}-06-${String(day).padStart(2, "0")}`;
const at = (day: number, h = 10) => new Date(`${d(day)}T${String(h).padStart(2, "0")}:00:00+07:00`);

describe("Laporan Marketplace sederhana", () => {
  const c = {} as { store: string; rek: string };
  beforeAll(async () => {
    c.store = (await prisma.store.create({ data: { code: `MS${tag}`.slice(0, 7), name: `Toko Uji ${tag}`, organizationId: (await prisma.organization.findFirstOrThrow()).id } })).id;
    c.rek = (await simpanRekening({ name: `Rek MP ${tag}` }, actor)).id;
    const imp = await prisma.marketplaceImport.create({ data: { createdBy: "uji", storeId: c.store, channel: "SHP", kind: "ORDER", fileName: "uji.xlsx" } });
    const mkOrder = (no: string, day: number, status: string, subtotal: number, discount = 0) =>
      prisma.marketplaceOrder.create({ data: { storeId: c.store, channel: "SHP", orderNo: `${tag}-${no}`, orderedAt: at(day), status, subtotal: BigInt(subtotal), discount: BigInt(discount), importId: imp.id, lastImportId: imp.id } });
    await mkOrder("A", 2, "PIUTANG", 300_000, 20_000);
    await mkOrder("B", 3, "PIUTANG", 200_000);
    await mkOrder("C", 4, "BATAL", 100_000);
    const inc = await prisma.marketplaceIncome.create({ data: { storeId: c.store, channel: "SHP", refNo: `${tag}-A`, importId: imp.id, lastImportId: imp.id, released: 250_000n, productAmt: 280_000n, fees: 30_000n } });
    await prisma.marketplaceIncomeEvent.create({ data: { incomeId: inc.id, eventKey: "e1", releasedAt: at(5), released: 250_000n, productAmt: 280_000n, fees: 30_000n, importId: imp.id } });
    const wd = (ref: string, day: number, amount: number) => prisma.marketplaceWithdrawal.create({ data: { storeId: c.store, channel: "SHP", txType: "Withdrawal", refId: `${tag}-${ref}`, requestedAt: at(day), doneAt: at(day), amount: BigInt(amount), importId: imp.id } });
    await wd("W1", 6, 100_000);
    await wd("W2", 8, 50_000);
  });

  it("ringkasan per toko/channel: pesanan, omzet kotor, biaya, dana cair, penarikan, saldo tertahan", async () => {
    const l = await laporanMarketplace(prisma, { dari: d(1), sampai: d(30) });
    const r = l.baris.find((x) => x.storeId === c.store && x.channel === "SHP")!;
    expect(r).toMatchObject({ pesanan: 2, batalRetur: 1, omzetKotor: 480_000, biaya: 30_000, danaCair: 250_000, penarikan: 150_000, penarikanJumlah: 2, saldoTertahan: 100_000, belumCocok: 2, belumCocokNominal: 150_000 });
  });

  it("penarikan ditautkan ke kas masuk otomatis (nominal sama, tanggal berdekatan); sisanya ditandai; manual & lepas tautan", async () => {
    await catatKas({ date: d(7), rekeningId: c.rek, direction: "MASUK", amount: 100_000, note: "dana shopee", refType: "UJI" }, actor);
    const k2 = await catatKas({ date: d(20), rekeningId: c.rek, direction: "MASUK", amount: 49_000, note: "dana shopee (selisih)", refType: "UJI" }, actor);
    const h = await cocokkanOtomatis({ dari: d(1), sampai: d(30), storeId: c.store }, actor);
    expect(h).toMatchObject({ dicek: 2, cocok: 1, sisa: 1 });
    let wd = await daftarPenarikan(prisma, { dari: d(1), sampai: d(30), storeId: c.store });
    expect(wd.find((w) => w.refId.endsWith("W1"))!.kasNumber).toMatch(/^KAS-/);
    expect(wd.find((w) => w.refId.endsWith("W2"))!.kasId).toBeNull();
    expect((await laporanMarketplace(prisma, { dari: d(1), sampai: d(30) })).baris.find((x) => x.storeId === c.store)!.belumCocok).toBe(1);
    // kas yang sudah dipakai tidak jadi kandidat; tautan manual boleh beda nominal
    expect((await kandidatKas(prisma, { dari: d(1), sampai: d(30) })).some((k) => k.id === k2.id)).toBe(true);
    const w2 = wd.find((w) => w.refId.endsWith("W2"))!;
    await tautkanManual(w2.id, k2.id, actor);
    await expect(tautkanManual(w2.id, k2.id, actor)).rejects.toThrow(/sudah bertaut/);
    expect((await laporanMarketplace(prisma, { dari: d(1), sampai: d(30) })).baris.find((x) => x.storeId === c.store)!.belumCocok).toBe(0);
    await lepasTautan(w2.id, actor);
    wd = await daftarPenarikan(prisma, { dari: d(1), sampai: d(30), storeId: c.store });
    expect(wd.find((w) => w.refId.endsWith("W2"))!.kasId).toBeNull();
  });
});
