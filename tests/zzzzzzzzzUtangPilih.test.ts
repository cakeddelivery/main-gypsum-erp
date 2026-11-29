import { describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { postJournal } from "@/lib/accounting";
import { locationSettings, recordMovement } from "@/lib/stock";
import { rekonPersediaan } from "@/lib/rekonPersediaan";
import { koreksiUtangAwal, planUtangAwal } from "@/lib/utangAwal";

const tag = `UP${Date.now().toString(36).toUpperCase()}`;
const actor = { id: "system", name: "Tes" };
const year = 3600 + Math.floor(Math.random() * 50);
const date = new Date(`${year}-06-10T05:00:00Z`);

describe("Koreksi utang awal: pilih baris, dampak ke rekon, tanpa dobel dengan rekon", () => {
  it("--utg / --kecuali, stok terkait, tanpa catatan dipilih, dampak sebelum/sesudah, selisih rekon transaksi tidak dihitung dua kali", async () => {
    const store = await prisma.store.findFirstOrThrow();
    const jurnal = (src: string, id: string, dr: string, cr: string, amt: number, desc: string) =>
      prisma.$transaction((tx) => postJournal(tx, { date, storeId: store.id, description: desc, source: src, sourceId: id, actor, lines: [{ accountCode: dr, debit: amt }, { accountCode: cr, credit: amt }] }));
    const mkUtg = async (n: string, vendor: string, amt: number) => {
      const j = await jurnal("UTANG", `UTG-${tag}${n}`, "1-1401", "2-1100", amt, `Hutang UTG-${tag}${n} ${vendor}`);
      return prisma.payable.create({ data: { number: `UTG-${tag}${n}`, kind: "USAHA", vendor, storeId: store.id, date, amount: BigInt(amt), journalId: j.id } });
    };
    const vA = `Pemasok Alfa${tag}`, vB = `Pemasok Beta${tag}`, vC = `Pemasok Gamma${tag}`;
    const A = await mkUtg("A", vA, 3_000_000);
    const B = await mkUtg("B", vB, 1_000_000);
    // Stok masuk terkait UTG B (ref = nomor UTG) bernilai penuh → persediaannya sudah ada di stok
    const locs = await locationSettings(prisma);
    const it = await prisma.item.create({ data: { sku: `${tag}-X`, name: `Bahan ${tag}`, type: "BAHAN_BAKU", unit: "pcs" } as never });
    await prisma.$transaction((tx) => recordMovement(tx, { type: "PENERIMAAN", itemId: it.id, qty: 10, toLocationId: locs.raw!, unitCost: 100_000, ref: B.number, noJournal: true }, actor));
    const mkTx = async (n: string, text: string, amt: number) => {
      const t = await prisma.financeTransaction.create({ data: { number: `TRX-${tag}-${n}`, direction: "KELUAR", amount: BigInt(amt), date, status: "DIBUKUKAN", source: "MANUAL", fingerprint: `fp-${tag}-${n}`, createdBy: "uji", note: text } });
      const j = await jurnal("FINANCE", t.id, "1-1401", "1-1100", amt, `Uji ${tag}`);
      await prisma.financeTransaction.update({ where: { id: t.id }, data: { journalId: j.id } });
      return t.number;
    };
    const orphan = await mkTx("C", `Cicilan utang ${vC}`, 700_000);
    const orphan2 = await mkTx("D", `Cicilan utang ${vC}`, 300_000);

    const plan = await planUtangAwal(prisma);
    expect(plan.utang.find((u) => u.number === A.number)!.stokTerkait).toBe(0);
    expect(plan.utang.find((u) => u.number === B.number)!.stokTerkait).toBe(1_000_000);

    // --utg memilih satu UTG; --kecuali mengeluarkan baris
    const onlyA = await koreksiUtangAwal(prisma, false, { utangAwal: "ekuitas", utg: [A.number] });
    expect(onlyA.lines.map((l) => l.sourceId)).toEqual([`UTANG-AWAL:${A.number}`]);
    const exB = await koreksiUtangAwal(prisma, false, { utangAwal: "ekuitas", utg: [A.number, B.number], kecuali: [B.number] });
    expect(exB.lines.map((l) => l.sourceId)).toEqual([`UTANG-AWAL:${A.number}`]);
    // tanpa catatan: hanya yang dipilih
    const pilih = await koreksiUtangAwal(prisma, false, { tanpaCatatan: [orphan] });
    expect(pilih.lines.map((l) => l.sourceId)).toEqual([`UTANG-LAMA-BAYAR:${orphan}`]);
    expect(pilih.lines[0].gapRekon).toBe(700_000); // terjelaskan di rekon (FINANCE_TANPA_STOK)

    // dampak: selisih 1-1401 turun sebesar kredit; sisa tak terjelaskan UTG A turun sebesar nominal; pembayaran tanpa catatan tidak menggeser sisa (sudah terjelaskan)
    const both = await koreksiUtangAwal(prisma, false, { utangAwal: "ekuitas", utg: [A.number], tanpaCatatan: [orphan] });
    const d = both.dampak!.find((x) => x.code === "1-1401")!;
    expect(d.diffSebelum - d.diffSesudah).toBe(3_700_000);
    expect(d.sisaSebelum - d.sisaSesudah).toBe(3_000_000);
    expect(await prisma.journal.count({ where: { source: "REKON_PERSEDIAAN", sourceId: { in: [`UTANG-AWAL:${A.number}`, `UTANG-LAMA-BAYAR:${orphan}`] } } })).toBe(0); // simulasi dibatalkan

    // simpan, idempoten; rekon tidak lagi menampilkan transaksi itu sebagai selisih (tidak dobel dengan koreksi rekon)
    await koreksiUtangAwal(prisma, true, { tanpaCatatan: [orphan] });
    await koreksiUtangAwal(prisma, true, { tanpaCatatan: [orphan] });
    const js = await prisma.journal.findMany({ where: { source: "REKON_PERSEDIAAN", sourceId: `UTANG-LAMA-BAYAR:${orphan}` }, include: { lines: { include: { account: true } } } });
    expect(js).toHaveLength(1);
    expect(js[0].lines.find((l) => l.account.code === "3-9000")?.debit).toBe(700_000n);
    const rekon = await rekonPersediaan(prisma);
    expect(rekon.rows.some((r) => r.ref === orphan)).toBe(false);
    expect(rekon.rows.some((r) => r.ref === orphan2)).toBe(true); // yang tidak dipilih tetap tampil
    expect((await planUtangAwal(prisma)).tanpaCatatan.find((t) => t.txNumber === orphan)!.sudahDikoreksi).toBe(true);
  });
});
