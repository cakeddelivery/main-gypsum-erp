import { describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { COA, defaultStoreId, postJournal } from "@/lib/accounting";
import { diagnosaPersediaanItem } from "@/lib/persediaanItem";
import { planHppSinglePack, terapkanHppSinglePack } from "@/lib/koreksiHppSinglePack";
import { locationSettings, recordMovement } from "@/lib/stock";

class Rollback extends Error {}
const tag = Date.now().toString(36).slice(-5).toUpperCase();
const actor = { id: "t", name: "uji" };
async function inRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>) {
  await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 60000 }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
}

async function skenario(tx: Prisma.TransactionClient, sku: string, keluar: number) {
  const { wip } = await locationSettings(tx);
  const storeId = await defaultStoreId(tx);
  const it = await tx.item.create({ data: { sku, name: `Single Pack ${sku}`, type: "BARANG_DALAM_PROSES", unit: "pcs", avgCost: 600n } });
  const at = new Date("2027-10-01T05:00:00Z");
  // stok awal massal: 100 × 600 (mutasi tanpa jurnal per barang)
  await tx.stockMovement.create({ data: { type: "PENYESUAIAN", itemId: it.id, toLocationId: wip!, qty: 100, unitCost: 600, createdBy: "t", ref: `AWAL-2027-10-01`, date: at } });
  // setoran borongan 100 × 250, jurnal BORONGAN Dr persediaan 25.000
  await tx.stockMovement.create({ data: { type: "HASIL_PRODUKSI", itemId: it.id, toLocationId: wip!, qty: 100, unitCost: 250, createdBy: "t", ref: `HSB:H${sku}`, date: at } });
  await postJournal(tx, { date: at, storeId, description: "Borongan uji", source: "BORONGAN", sourceId: `H${sku}`, actor, lines: [{ accountCode: COA.PERSEDIAAN_BDP, debit: 25000 }, { accountCode: COA.BEBAN_GAJI_PRODUKSI, credit: 25000 }] });
  // keluaran Packing (LPH) @ 600 → Dr HPP / Cr persediaan
  await recordMovement(tx, { type: "PENGELUARAN", itemId: it.id, qty: keluar, fromLocationId: wip!, hpp: true, allowNegative: true, ref: `LPH:uji${sku}:1`, date: new Date("2027-10-02T08:00:00Z") }, actor);
  return it;
}

describe("koreksi:hpp-single-pack", () => {
  it("selisih = nilai stok − (GL menempel + stok awal estimasi): Dr persediaan / Cr HPP; idempoten; dibatasi HPP keluaran; stok awal 'nol'", async () => {
    await inRollback(async (tx) => {
      // qty akhir = 100 + 100 − 190 = 10 → nilai stok 6.000 (harga rata-rata 600); GL menempel = 25.000 − 114.000 = −89.000; stok awal ≈ 60.000
      const it = await skenario(tx, `MG-K${tag}`, 190);
      const d = (await diagnosaPersediaanItem(tx, [it.sku]))[0];
      expect(d).toMatchObject({ qty: 10, nilaiStok: 6000, glTotal: -89000, awalEstimasi: 60000, glDenganAwal: -29000, selisihNilai: 35000, hppKeluar: 114000 });
      const plan = await planHppSinglePack(tx, [it.sku]);
      expect(plan[0]).toMatchObject({ selisih: 35000, usulan: 35000, dibatasi: null, akunJenis: COA.PERSEDIAAN_BDP });
      expect(await terapkanHppSinglePack(tx, plan, actor)).toEqual({ n: 1, total: 35000 });
      const j = await tx.journal.findFirstOrThrow({ where: { source: "KOREKSI_HPP_SINGLE_PACK", sourceId: { startsWith: `${it.id}:` } }, include: { lines: { include: { account: true } } } });
      expect(j.lines.map((l) => `${l.account.code}:${l.debit}:${l.credit}`).sort()).toEqual([`${COA.HPP}:0:35000`, `${COA.PERSEDIAAN_BDP}:35000:0`].sort());
      // idempoten: jurnal koreksi ikut saldo GL menempel → selisih berikutnya 0
      expect((await planHppSinglePack(tx, [it.sku]))[0]).toMatchObject({ selisih: 0, usulan: 0 });
      // --awal=nol: tanpa perkiraan stok awal selisih berubah (GL −54.000 → nilai stok 6.000 → +60.000)
      const nol = await planHppSinglePack(tx, [it.sku], { awal: "nol" });
      expect(nol[0].awalEstimasi).toBe(0);
    });
  });

  it("usulan positif dibatasi HPP keluaran barang; selisih negatif → Dr HPP / Cr persediaan", async () => {
    await inRollback(async (tx) => {
      const it = await skenario(tx, `MG-L${tag}`, 190);
      const cap = await planHppSinglePack(tx, [it.sku], { maks: 10000 });
      expect(cap[0]).toMatchObject({ usulan: 10000 });
      expect(cap[0].dibatasi).toMatch(/--maks/);
      // harga rata-rata turun (mis. reset ke biaya pemasukan murah) tanpa jurnal → nilai stok < saldo GL → selisih negatif
      const it2 = await skenario(tx, `MG-M${tag}`, 10);
      await tx.item.update({ where: { id: it2.id }, data: { avgCost: 300n } });
      const neg = await planHppSinglePack(tx, [it2.sku]);
      expect(neg[0].selisih).toBeLessThan(0);
      expect(neg[0].usulan).toBe(neg[0].selisih);
      expect(await terapkanHppSinglePack(tx, neg, actor)).toMatchObject({ n: 1 });
      const j = await tx.journal.findFirstOrThrow({ where: { source: "KOREKSI_HPP_SINGLE_PACK", sourceId: { startsWith: `${it2.id}:` } }, include: { lines: { include: { account: true } } } });
      expect(j.lines.find((l) => l.account.code === COA.HPP)!.debit).toBeGreaterThan(0n);
    });
  });
});
