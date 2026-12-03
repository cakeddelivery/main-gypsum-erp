import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { COA } from "@/lib/accounting";
import { locationSettings, qtyAt, recordMovement } from "@/lib/stock";
import { flowLines, parseWork, personRecap, plannedFlow, splitEven, summaryOf, targetLine, targetOf, workLines, type WorkData } from "@/lib/shiftReport";
import { CUTOVER_SETTING, FLOW_SETTING, flowItem, postShiftWork } from "@/lib/shiftReportFlow";
import { recordProductionEntry } from "@/lib/productionEntry";
import { dateOnly, jakartaDateTime } from "@/lib/time";

describe("Rencana stok dari hasil kerja (murni)", () => {
  it("Produksi: panen dua oven → patung kering per varian, patung cetak (basah) keluar", () => {
    const work: WorkData = { panen: [{ name: "Oven Besar", v: [300, 300, 700, 300] }, { name: "Oven Kecil", v: [null, null, null, 700] }] };
    expect(plannedFlow("PRODUKSI", work)).toEqual([
      { kind: "kering", key: "Hewan", qty: 300, dir: "in" },
      { kind: "kering", key: "Cowok", qty: 300, dir: "in" },
      { kind: "kering", key: "Transportasi", qty: 700, dir: "in" },
      { kind: "kering", key: "Cewek", qty: 1000, dir: "in" },
      { kind: "basah", key: "Hewan", qty: 300, dir: "out" },
      { kind: "basah", key: "Cowok", qty: 300, dir: "out" },
      { kind: "basah", key: "Transportasi", qty: 700, dir: "out" },
      { kind: "basah", key: "Cewek", qty: 1000, dir: "out" },
    ]);
  });
  it("Cetak: hasil per karyawan per series → patung cetak; reject oven ikut mengurangi patung cetak", () => {
    const cetak: WorkData = { cetakSeries: [{ name: "Ani", v: [100, 50, null, 20] }, { name: "Budi", v: [30, null, 10, null] }] };
    expect(flowLines(plannedFlow("CETAK", cetak))).toEqual(["+ Patung cetak Hewan 130", "+ Patung cetak Cowok 50", "+ Patung cetak Transportasi 10", "+ Patung cetak Cewek 20"]);
    expect(workLines("CETAK", cetak).join("\n")).toMatch(/Ani: Hewan 100 · Cowok 50 · Transportasi — · Cewek 20/);
    expect(summaryOf("CETAK", cetak)).toEqual([{ label: "Total hasil cetak", unit: "pcs", value: 210 }]);
    const oven = plannedFlow("PRODUKSI", { panen: [{ name: "Oven Besar", v: [90, null, null, null] }], reject: [{ name: "Oven Besar", v: [10, null, null, 5] }] });
    expect(oven.filter((x) => x.kind === "basah")).toEqual([{ kind: "basah", key: "Hewan", qty: 100, dir: "out" }, { kind: "basah", key: "Cewek", qty: 5, dir: "out" }]);
    // Rekap per karyawan dari beberapa laporan
    const rec = personRecap([
      { date: new Date(), shift: "S1", division: "Cetak", template: "CETAK", target: null, work: cetak },
      { date: new Date(), shift: "S2", division: "Cetak", template: "CETAK", target: null, work: { cetakSeries: [{ name: "ani ", v: [5, null, null, null] }] } },
    ]);
    expect(rec.find((p) => p.name === "Ani")).toMatchObject({ values: [105, 50, 0, 20], total: 175, reports: 2 });
  });
  it("Assembling dikerjakan borongan: laporan tidak mengubah stok (dari setoran Borongan)", () => {
    expect(flowLines(plannedFlow("ASSEMBLING", { jadi: [{ name: "Eva", v: [10, null, 5, null] }] }))).toEqual([]);
  });
  it("Giftbox: 5 patung kering per box (MIX dibagi rata), giftbox masuk lalu keluar", () => {
    const steps = plannedFlow("GIFTBOX", { giftbox: { MIX: 2, CEW: 1, "HWN-PLT": 1 } });
    expect(splitEven(10)).toEqual({ Hewan: 3, Cowok: 3, Transportasi: 2, Cewek: 2 });
    const out = steps.filter((s) => s.kind === "kering");
    expect(Object.fromEntries(out.map((s) => [s.key, s.qty]))).toEqual({ Hewan: 3 + 5, Cowok: 3, Transportasi: 2, Cewek: 2 + 5 });
    expect(steps.filter((s) => s.kind === "giftbox" && s.dir === "in").map((s) => [s.key, s.qty])).toEqual([["MIX", 2], ["CEW", 1], ["HWN-PLT", 1]]);
    expect(steps.filter((s) => s.kind === "giftbox" && s.dir === "out")).toHaveLength(3);
  });
  it("Packing: satuan + paket mix dibagi rata per varian keluar dari produk jadi", () => {
    const steps = plannedFlow("PACKING", { satuan: { cowok: 22, cewek: 23, transportasi: 200, hewan: 171 }, mix: { p12: 5, p24: 17, p48: 9, p96: 1 } });
    const q = Object.fromEntries(steps.map((s) => [s.key, s.qty]));
    // mix 996 pcs = 249 per varian
    expect(q).toEqual({ Hewan: 171 + 249, Cowok: 22 + 249, Transportasi: 200 + 249, Cewek: 23 + 249 });
    expect(steps.every((s) => s.kind === "jadi" && s.dir === "out")).toBe(true);
  });
  it("reject panen + alasan; target & capaian", () => {
    const fd: Record<string, string> = { "w.reject.0.1": "40", "w.rejectReason": "Pecah / retak", "w.panen.0.0": "1000", "w.panen.1.3": "1000" };
    const work = parseWork("PRODUKSI", (k) => fd[k] ?? null);
    expect(summaryOf("PRODUKSI", work).map((s) => [s.label, s.value])).toEqual([["Total panen", 2000], ["Total reject", 40], ["Total hasil cetak", 0]]);
    expect(workLines("PRODUKSI", work)).toContain("ALASAN REJECT: Pecah / retak");
    expect(() => parseWork("PRODUKSI", (k) => ({ "w.rejectReason": "ngawur" })[k] ?? null)).toThrow(/Alasan reject/);
    // Reject kosong tidak tampil
    expect(workLines("PRODUKSI", { panen: [] }).some((l) => l.startsWith("REJECT"))).toBe(false);
    const t = targetOf("PRODUKSI", work, 2400)!;
    expect(t).toMatchObject({ value: 2000, pct: 83, reached: false });
    expect(targetLine(t)).toBe("Target panen 2.400 pcs · hasil 2.000 (83%) ⚠ di bawah target");
    expect(targetOf("PRODUKSI", work, null)).toBeNull();
  });
});

describe("Posting hasil kerja laporan shift ke stok", () => {
  let actor: { id: string; name: string };
  let s1: string;
  let wip: string;
  let finished: string;
  const div = (t: string) => prisma.division.findFirstOrThrow({ where: { reportTemplate: t } });
  const report = async (template: string, date: string, work: WorkData) =>
    prisma.shiftReport.create({ data: { date: dateOnly(date), shiftId: s1, divisionId: (await div(template)).id, createdBy: "uji", work } });

  beforeAll(async () => {
    const u = await prisma.user.findUniqueOrThrow({ where: { username: "owner" } });
    actor = { id: u.id, name: u.name };
    s1 = (await prisma.shift.findUniqueOrThrow({ where: { code: "S1" } })).id;
    const l = await locationSettings(prisma);
    wip = l.wip!;
    finished = l.finished!;
  });

  it("nonaktif: tidak mengubah stok", async () => {
    const r = await report("PRODUKSI", "2027-10-01", { panen: [{ name: "Oven Besar", v: [5, 0, 0, 0] }] });
    expect(await postShiftWork(r.id, actor)).toEqual({ posted: 0, skipped: "nonaktif" });
  });

  it("aktif: panen → patung kering; packing → HPP; revisi membalik versi lama", async () => {
    await prisma.setting.upsert({ where: { key: FLOW_SETTING }, create: { key: FLOW_SETTING, value: "true" }, update: { value: "true" } });
    const kering = await prisma.$transaction((tx) => flowItem(tx, { kind: "kering", key: "Hewan" }));
    const jadi = await prisma.$transaction((tx) => flowItem(tx, { kind: "jadi", key: "Hewan" }));
    const k0 = await qtyAt(prisma, kering, wip);
    const j0 = await qtyAt(prisma, jadi, finished);

    const panen = await report("PRODUKSI", "2027-10-02", { panen: [{ name: "Oven Besar", v: [300, null, null, null] }, { name: "Oven Kecil", v: [100, null, null, null] }] });
    expect((await postShiftWork(panen.id, actor, jakartaDateTime("2027-10-03", "08:00"))).posted).toBe(2); // + kering, − patung cetak
    expect(await qtyAt(prisma, kering, wip)).toBe(k0 + 400);
    const mv = await prisma.stockMovement.findFirstOrThrow({ where: { ref: `LPH:${panen.id}:1` } });
    expect(mv.date.toISOString()).toBe(jakartaDateTime("2027-10-02", "15:00").toISOString());

    // Revisi: 400 → 350; versi lama dibalik (stok & jurnal), versi baru diposting
    await prisma.shiftReport.update({ where: { id: panen.id }, data: { work: { panen: [{ name: "Oven Besar", v: [350, null, null, null] }] } } });
    await postShiftWork(panen.id, actor, jakartaDateTime("2027-10-03", "09:00"));
    expect(await qtyAt(prisma, kering, wip)).toBe(k0 + 350);
    expect((await prisma.shiftReport.findUniqueOrThrow({ where: { id: panen.id } })).workPostedVersion).toBe(2);

    // Barang jadi masuk (mis. dari borongan) lalu Packing mengeluarkannya → HPP
    await prisma.$transaction((tx) => recordMovement(tx, { type: "HASIL_PRODUKSI", itemId: jadi, qty: 80, toLocationId: finished, unitCost: 500, date: jakartaDateTime("2027-10-02", "10:00") }, actor));
    // Packing: produk jadi keluar → HPP (Dr HPP / Cr Persediaan Barang Jadi)
    const pck = await report("PACKING", "2027-10-02", { satuan: { hewan: 30 } });
    await postShiftWork(pck.id, actor, jakartaDateTime("2027-10-03", "10:00"));
    expect(await qtyAt(prisma, jadi, finished)).toBe(j0 + 50);
    const out = await prisma.stockMovement.findFirstOrThrow({ where: { ref: `LPH:${pck.id}:1`, type: "PENGELUARAN" } });
    expect(out.journalId).toBeTruthy();
    if (out.journalId) {
      const ls = await prisma.journalLine.findMany({ where: { journalId: out.journalId }, include: { account: true } });
      expect(ls.find((l) => l.account.code === COA.HPP)?.debit).toBeGreaterThan(0n);
    }
  });

  it("input manual tahap yang sama di menu Produksi hanya untuk Owner saat aktif", async () => {
    const d = await div("ASSEMBLING");
    const emp = await prisma.employee.findFirstOrThrow({ where: { status: { not: "NONAKTIF" } } });
    const product = await prisma.product.findFirstOrThrow();
    const input = { date: "2027-10-04", shiftId: s1, divisionId: d.id, employeeId: emp.id, stage: "ASSEMBLING", productId: product.id, qtyGood: 1, qtyReject: 0, rejectReason: null };
    await expect(recordProductionEntry(input, { id: actor.id, name: "Admin", role: "ADMIN", employeeId: null, divisionId: null })).rejects.toThrow(/Laporan Shift/);
    // Tahap lain tetap boleh SEBELUM tanggal cut-over stok terpadu (setelah cut-over semua tahap dikunci untuk non-Owner). Cut-over diatur ke masa depan
    // agar tes tidak bergantung pada tanggal hari ini (tes ini gagal setelah 1 Des 2026 saat cut-over bawaan terlewati)
    const prevCut = (await prisma.setting.findUnique({ where: { key: CUTOVER_SETTING } }))?.value ?? null;
    await prisma.setting.upsert({ where: { key: CUTOVER_SETTING }, create: { key: CUTOVER_SETTING, value: "2999-01-01" }, update: { value: "2999-01-01" } });
    try {
      await expect(recordProductionEntry({ ...input, stage: "FILLING_CAT" }, { id: actor.id, name: "Admin", role: "ADMIN", employeeId: null, divisionId: null })).resolves.toBeTruthy();
    } finally {
      if (prevCut == null) await prisma.setting.deleteMany({ where: { key: CUTOVER_SETTING } });
      else await prisma.setting.update({ where: { key: CUTOVER_SETTING }, data: { value: prevCut } });
    }
    await prisma.setting.update({ where: { key: FLOW_SETTING }, data: { value: "false" } });
  });
});
