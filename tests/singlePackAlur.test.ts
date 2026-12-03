import { describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { isSinglePackCandidate } from "@/lib/singlePackDiag";
import { isSinglePackItemName } from "@/lib/singlePackMerge";
import { diagnosaSinglePackAlur, fisikDariLaporan, planOpnameSinglePack, planSinglePackSaldo } from "@/lib/singlePackAlur";
import { locationSettings, recordMovement } from "@/lib/stock";
import { satukanLokasiBarang } from "@/lib/lokasiStok";
import { resultItems } from "@/lib/shiftResultCount";
import { diagnosaLaporanStok } from "@/lib/diagnosaLaporanStok";

class Rollback extends Error {}
const tag = Date.now().toString(36).slice(-5).toUpperCase();

async function setup(tx: Prisma.TransactionClient) {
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
  return { T, H, loc, task };
}

async function inRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>) {
  await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 60000 }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
}

describe("Diagnosis alur Single Pack + koreksi saldo", () => {
  it("hasil masuk ke barang lain (setoran borongan) sedangkan Packing memakai flowItem: diagnosis menunjuk ketidakcocokan, usulan memindahkan saldo plus ke barang yang minus; tugas dialihkan", async () => {
    await inRollback(async (tx) => {
      const { T, H, loc, task } = await setup(tx);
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
    });
  });

  it("stok awal bertanggal setelah pemakaian (dobel) + pasangan SETUP + opname ke hitungan fisik (idempoten, pratinjau tidak mengubah)", async () => {
    await inRollback(async (tx) => {
      const { T, H } = await setup(tx);
      const loc = { id: (await locationSettings(tx)).finished! }; // lokasi benar barang jadi
      const now = Date.now();
      await tx.stockMovement.create({ data: { type: "PENGELUARAN", itemId: T.id, fromLocationId: loc.id, qty: 40, createdBy: "t", ref: `LPH:uji${tag}:1`, date: new Date(now - 86_400_000) } });
      await tx.stockMovement.create({ data: { type: "PENERIMAAN", itemId: T.id, toLocationId: loc.id, qty: 50, unitCost: 1000, createdBy: "t", ref: `AWAL:${tag}`, date: new Date(now) } });
      const at = new Date(now - 2 * 86_400_000);
      await tx.stockMovement.create({ data: { type: "PENYESUAIAN", itemId: T.id, fromLocationId: loc.id, qty: 10, createdBy: "t", ref: "SETUP:SATUKAN-SP", note: "Satukan", date: at } });
      await tx.stockMovement.create({ data: { type: "PENYESUAIAN", itemId: H.id, toLocationId: loc.id, qty: 10, unitCost: 1000, createdBy: "t", ref: "SETUP:SATUKAN-SP", note: "Satukan", date: at } });

      const v = (await diagnosaSinglePackAlur(tx)).find((x) => x.variant === "COWOK")!;
      const t = v.items.find((i) => i.sku === T.sku)!;
      expect(t.awal).toMatchObject({ qty: 50 });
      expect(t.keluarSebelumAwal).toBe(40);
      expect(t.saldoSejakAwal).toBe(50);
      expect(t.pasangan[0]).toMatchObject({ sku: H.sku, arah: "masuk", qty: 10 });
      expect(v.vonis.join("\n")).toMatch(/terhitung dobel/);
      expect(v.vonis.join("\n")).toMatch(/memindahkan 10 pcs KE/);

      // saldo sistem T = −10 − 40 + 50 = 0; hitungan fisik 25 → +25
      const plan = await planOpnameSinglePack(tx, { COWOK: 25 });
      expect(plan).toHaveLength(1);
      expect(plan[0]).toMatchObject({ variant: "COWOK", sekarang: 0, fisik: 25, delta: 25, nilai: 25_000 });
      expect(await tx.stockMovement.count({ where: { ref: "OPN:SP:COWOK" } })).toBe(0); // pratinjau
      await recordMovement(tx, { type: "PENYESUAIAN", itemId: T.id, fromLocationId: loc.id, qty: 25, increase: true, allowNegative: true, ref: "OPN:SP:COWOK", date: new Date() }, { id: "t", name: "t" });
      expect(await planOpnameSinglePack(tx, { COWOK: 25 })).toHaveLength(0); // idempoten
    });
  });

  it("hitungan fisik dari stok akhir laporan shift Packing terakhir (sumber ikut tampil; batas tanggal; draf diabaikan)", async () => {
    await inRollback(async (tx) => {
      const { T } = await setup(tx);
      const pck = await tx.division.findFirstOrThrow({ where: { reportTemplate: "PACKING" } });
      const sh = await tx.shift.findFirstOrThrow();
      const mk = (date: string, qty: number, status: "TERKIRIM" | "DRAFT") => tx.shiftReport.create({ data: { date: new Date(`${date}T00:00:00Z`), shiftId: sh.id, divisionId: pck.id, status, createdBy: "uji", work: { _hasil: { [T.id]: qty } } } });
      await mk("3900-05-01", 111, "TERKIRIM");
      await mk("3900-05-03", 222, "TERKIRIM");
      await mk("3900-05-05", 999, "DRAFT");
      const baru = (await fisikDariLaporan(tx)).find((f) => f.variant === "COWOK")!;
      expect(baru).toMatchObject({ itemSku: T.sku, qty: 222 });
      expect(baru.waktu).toBeInstanceOf(Date); // selesai shift laporan (dibatasi "sekarang" untuk laporan bertanggal masa depan)
      expect(baru.sumber).toMatch(/3900-05-03/);
      expect((await fisikDariLaporan(tx, "3900-05-02")).find((f) => f.variant === "COWOK")).toMatchObject({ qty: 111 });
    });
  });

  it("Single Pack per karakter wajib diminta form Packing walau Item.divisionId kosong; divisi lain tidak; diagnosa laporan menampilkan hitungan (_hasil / stockCount)", async () => {
    await inRollback(async (tx) => {
      const { T } = await setup(tx); // T: barang jadi produk SATUAN Cowok, tanpa divisi
      expect(T.divisionId).toBeNull();
      const pck = await tx.division.findFirstOrThrow({ where: { reportTemplate: "PACKING" } });
      const lain = await tx.division.findFirstOrThrow({ where: { reportTemplate: { not: "PACKING" } } });
      expect((await resultItems(pck.id, tx)).map((i) => i.id)).toContain(T.id);
      expect((await resultItems(lain.id, tx)).map((i) => i.id)).not.toContain(T.id);
      // Jenis setengah jadi (keputusan owner): form Packing tetap memintanya, dan ia bukan barang divisi lain
      await tx.item.update({ where: { id: T.id }, data: { type: "BARANG_DALAM_PROSES" } });
      expect((await resultItems(pck.id, tx)).find((i) => i.id === T.id)?.type).toBe("BARANG_DALAM_PROSES");

      const sh = await tx.shift.findFirstOrThrow();
      await tx.shiftReport.create({ data: { date: new Date("3950-05-01T00:00:00Z"), shiftId: sh.id, divisionId: pck.id, status: "TERKIRIM", createdBy: "uji", work: { _hasil: { [T.id]: 321 } }, stockCount: [{ itemId: T.id, name: "x", unit: "pcs", limit: 0, qty: 321 }] } });
      const d = await diagnosaLaporanStok(tx, { divisi: "Packing", terakhir: 1 });
      expect(d.masalah.filter((m) => m.includes(T.sku))).toHaveLength(0); // diminta form
      const r = d.laporan[0];
      expect(r.tanggal).toBe("3950-05-01");
      expect(r.hasil.find((h) => h.sku === T.sku)?.qty).toBe(321);
      expect(r.singlePack.find((x) => x.sku === T.sku)).toMatchObject({ diminta: true, qtyHasil: 321, qtyStockCount: 321 });
    });
  });
  it("opname membandingkan TOTAL gudang: stok terbelah (GBJ + WIP minus) yang totalnya sudah = fisik tidak disentuh; selisih ditolak bila terbelah; satukan lokasi menyatukan", async () => {
    await inRollback(async (tx) => {
      const { T } = await setup(tx);
      const locs = await locationSettings(tx);
      const fin = locs.finished!, wip = locs.wip!;
      await tx.item.update({ where: { id: T.id }, data: { type: "BARANG_DALAM_PROSES" } }); // jenis berubah: lokasi benar = gudang setengah jadi
      const mv = (qty: number, to: string | null, from: string | null, ref: string) => tx.stockMovement.create({ data: { type: "PENYESUAIAN", itemId: T.id, toLocationId: to, fromLocationId: from, qty, unitCost: 1000, createdBy: "t", ref, date: new Date() } });
      await mv(654, fin, null, `AWAL:${tag}`); // GBJ +654
      await mv(577, null, wip, `LPH:uji${tag}:2`); // WIP −577 → total 77
      // total 77 = fisik 77: tidak ada penyesuaian walau terbelah
      const cek: Parameters<typeof planOpnameSinglePack>[2] = [];
      expect(await planOpnameSinglePack(tx, { COWOK: 77 }, cek)).toHaveLength(0);
      expect(cek![0]).toMatchObject({ sekarang: 77, terbelah: true });
      // fisik 60 → selisih −17 dihitung dari TOTAL (bukan saldo GBJ 654), dibukukan di lokasi benar (WIP), ditandai terbelah
      const p = await planOpnameSinglePack(tx, { COWOK: 60 });
      expect(p).toHaveLength(1);
      expect(p[0]).toMatchObject({ sekarang: 77, delta: -17, lokasiId: wip, terbelah: true });
      // satukan: GBJ 654 → WIP, total tetap 77, tidak terbelah lagi
      await satukanLokasiBarang(tx, [T.id], { id: "t", name: "t" });
      const after = await planOpnameSinglePack(tx, { COWOK: 60 });
      expect(after[0]).toMatchObject({ sekarang: 77, delta: -17, terbelah: false });
      expect(after[0].gudang).toEqual([expect.objectContaining({ lokasiId: wip, qty: 77 })]);
    });
  });
  it("opname dengan WAKTU HITUNG: mutasi gudang sesudah waktu hitung bukan selisih; opname sebelumnya tidak dihitung (idempoten)", async () => {
    await inRollback(async (tx) => {
      const { T } = await setup(tx);
      const fin = (await locationSettings(tx)).finished!;
      const T0 = new Date(Date.UTC(3901, 4, 1, 10, 0)); // waktu hitung
      const mv = (qty: number, dir: "in" | "out", at: Date, ref: string) => tx.stockMovement.create({ data: { type: "PENYESUAIAN", itemId: T.id, ...(dir === "in" ? { toLocationId: fin } : { fromLocationId: fin }), qty, unitCost: 1000, createdBy: "t", ref, date: at } });
      await mv(90, "in", new Date(T0.getTime() - 3600_000), `AWAL:${tag}`); // saldo 90 saat dihitung
      await mv(50, "in", new Date(T0.getTime() + 3600_000), `SETORAN:${tag}`); // setoran SESUDAH hitung → sekarang 140
      await mv(5, "out", new Date(T0.getTime() + 7200_000), `JUAL:${tag}`); // sekarang 135
      // fisik 100 pada T0: diharapkan sekarang = 100 + 50 − 5 = 145 → selisih +10 (bukan −35)
      const cek: Parameters<typeof planOpnameSinglePack>[2] = [];
      const p = await planOpnameSinglePack(tx, { COWOK: 100 }, cek, { COWOK: T0 });
      expect(p[0]).toMatchObject({ sekarang: 135, fisik: 100, netSesudah: 45, diharapkan: 145, delta: 10, nilai: 10_000 });
      expect(p[0].mutasiSesudah.map((m) => m.qty)).toEqual([50, -5]);
      // tanpa waktu: dianggap dihitung sekarang → −35 (perilaku lama)
      expect((await planOpnameSinglePack(tx, { COWOK: 100 }))[0]).toMatchObject({ delta: -35, netSesudah: 0 });
      // simpan opname (dibukukan sekarang, ref OPN:SP): ulang pratinjau = tidak ada selisih, dan opname itu tidak muncul sebagai mutasi sesudah
      await recordMovement(tx, { type: "PENYESUAIAN", itemId: T.id, fromLocationId: fin, qty: 10, increase: true, allowNegative: true, ref: "OPN:SP:COWOK", date: new Date() }, { id: "t", name: "t" });
      const c2: Parameters<typeof planOpnameSinglePack>[2] = [];
      expect(await planOpnameSinglePack(tx, { COWOK: 100 }, c2, { COWOK: T0 })).toHaveLength(0);
      expect(c2![0].mutasiSesudah).toHaveLength(2);
    });
  });
});
