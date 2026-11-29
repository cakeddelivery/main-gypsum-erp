import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { diagnosaMinus } from "@/lib/diagnosaMinus";
import { koreksiLokasiStok, planLokasiStok } from "@/lib/lokasiStok";
import { locationSettings, qtyAt, recordMovement } from "@/lib/stock";

const tag = `LT${Date.now().toString(36).toUpperCase()}`;
const actor = { id: "system", name: "Tes" };

afterAll(async () => { await prisma.boronganPoint.deleteMany({ where: { code: `T${tag}` } }); });

describe("Minus di gudang ditutup dari titik borongan (--titik) + diagnosis", () => {
  it("setengah jadi dikirim ke titik tanpa penerimaan di WIP: WIP minus, titik plus → usulan TRANSFER titik → WIP; tanpa --titik tidak diusulkan; diagnosis menyebut TITIK_PLUS", async () => {
    const locs = await locationSettings(prisma);
    const loc = await prisma.location.create({ data: { code: `T${tag}`, name: `Titik Uji ${tag}` } });
    await prisma.boronganPoint.create({ data: { code: `T${tag}`, name: `Titik ${tag}`, locationId: loc.id, viaDriver: false } as never });
    const sj = await prisma.item.create({ data: { sku: `${tag}-SJ`, name: `Patung uji ${tag}`, type: "BARANG_DALAM_PROSES", unit: "pcs", avgCost: 100n } as never });
    const lone = await prisma.item.create({ data: { sku: `${tag}-LN`, name: `Single uji ${tag}`, type: "BARANG_JADI", unit: "pcs", avgCost: 100n } as never });
    await prisma.$transaction(async (tx) => {
      // 165 dikirim WIP → titik padahal hasilnya tidak pernah masuk WIP; titik memegang 165, WIP −165
      await recordMovement(tx, { type: "TRANSFER", itemId: sj.id, qty: 165, fromLocationId: locs.wip!, toLocationId: loc.id, allowNegative: true, ref: `KRM:${tag}` }, actor);
      // barang jadi minus tanpa saldo di mana pun
      await recordMovement(tx, { type: "PENGELUARAN", itemId: lone.id, qty: 40, fromLocationId: locs.finished!, allowNegative: true, noJournal: true, ref: `JUAL:${tag}` }, actor);
    });
    const only = (r: { sku: string }) => r.sku.startsWith(`${tag}-`);
    expect((await planLokasiStok(prisma)).filter(only).find((r) => r.sku === `${tag}-SJ`)!.usulan).toHaveLength(0);
    const plan = (await planLokasiStok(prisma, { titik: true })).filter(only);
    const u = plan.find((r) => r.sku === `${tag}-SJ`)!.usulan;
    expect(u).toEqual([expect.objectContaining({ fromId: loc.id, toId: locs.wip, qty: 165 })]);
    expect(plan.find((r) => r.sku === `${tag}-LN`)!.usulan).toHaveLength(0); // tidak ada titik plus: bukan masalah lokasi

    const dg = await diagnosaMinus(prisma, (s) => s.startsWith(`${tag}-`));
    expect(dg.find((d) => d.sku === `${tag}-SJ`)).toMatchObject({ penyebab: "TITIK_PLUS", qty: -165 });
    expect(dg.find((d) => d.sku === `${tag}-SJ`)!.plusDiLain[0]).toMatchObject({ qty: 165, borongan: true });
    expect(dg.find((d) => d.sku === `${tag}-LN`)).toMatchObject({ penyebab: "HASIL_BELUM_TERCATAT", qty: -40 });
    expect(dg.find((d) => d.sku === `${tag}-LN`)!.flows[0]).toMatchObject({ group: "JUAL", keluar: 40 });

    const pre = await koreksiLokasiStok(prisma, false, { titik: true, onlySku: (s) => s.startsWith(`${tag}-`) });
    expect(pre.transfers).toBe(0);
    expect(await qtyAt(prisma, sj.id, locs.wip!)).toBe(-165);
    const done = await koreksiLokasiStok(prisma, true, { titik: true, onlySku: (s) => s.startsWith(`${tag}-`) });
    expect(done.transfers).toBe(1);
    expect(await qtyAt(prisma, sj.id, locs.wip!)).toBe(0);
    expect(await qtyAt(prisma, sj.id, loc.id)).toBe(0);
    expect(await prisma.stockMovement.count({ where: { ref: `REKON:LOKASI:${tag}-SJ` } })).toBe(1);
    expect((await planLokasiStok(prisma, { titik: true })).filter((r) => r.sku === `${tag}-SJ`)).toHaveLength(0);
  });
});
