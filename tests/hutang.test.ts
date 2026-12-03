import { beforeAll, describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { editHutang, hapusHutang, catatHutang, hutangMulai, imporDariCsv, rekapHutang, simpanPihak, terapkanImpor, usulanDariErp } from "@/lib/hutang";
import { saldoRekening, simpanRekening } from "@/lib/kas";

class Rollback extends Error {}
const tag = Date.now().toString(36).slice(-5).toUpperCase();
const actor = { id: "t", name: "uji" };
async function inRollback(fn: (tx: Prisma.TransactionClient) => Promise<void>) {
  await prisma.$transaction(async (tx) => { await fn(tx); throw new Rollback(); }, { timeout: 60000 }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
}
const rekapOf = async (id: string) => (await rekapHutang(prisma)).pihak.find((p) => p.id === id)!;

describe("Buku Hutang sederhana", () => {
  const c = {} as { pihak: string; rek: string };
  beforeAll(async () => {
    c.pihak = (await simpanPihak({ name: `Pihak Uji ${tag}`, kind: "SUPPLIER", opening: 1_000_000 }, actor)).id;
    c.rek = (await simpanRekening({ name: `Rek Hutang ${tag}` }, actor)).id;
  });

  it("saldo awal + tambah − bayar = sisa; bayar membuat catatan keluar di Kas & Bank; tambah dengan rekening = uang diterima (masuk)", async () => {
    expect(await hutangMulai()).toBe("2026-11-28");
    expect((await rekapOf(c.pihak)).sisa).toBe(1_000_000);
    const t = await catatHutang({ date: "2032-03-02", pihakId: c.pihak, type: "TAMBAH", amount: 500_000, note: "barang tempo", dueDate: "2032-04-02", installment: "2 x 250.000" }, actor);
    expect(t.kasId).toBeNull();
    const b = await catatHutang({ date: "2032-03-03", pihakId: c.pihak, type: "BAYAR", amount: 300_000, rekeningId: c.rek, note: "cicilan 1" }, actor);
    expect(b.kasNumber).toMatch(/^KAS-/);
    const kas = await prisma.kasCatatan.findUniqueOrThrow({ where: { id: b.kasId! } });
    expect(kas).toMatchObject({ direction: "KELUAR", refType: "HUTANG_BAYAR", refId: b.id });
    expect(Number(kas.amount)).toBe(300_000);
    const r = await rekapOf(c.pihak);
    expect(r).toMatchObject({ opening: 1_000_000, tambah: 500_000, bayar: 300_000, sisa: 1_200_000, jatuhTempo: "2032-04-02" });
    expect((await saldoRekening(prisma, { rekeningId: c.rek }))[0].saldo).toBe(-300_000);
    // pinjaman diterima di rekening → kas masuk
    const p = await catatHutang({ date: "2032-03-04", pihakId: c.pihak, type: "TAMBAH", amount: 100_000, rekeningId: c.rek }, actor);
    expect((await prisma.kasCatatan.findUniqueOrThrow({ where: { id: p.kasId! } })).direction).toBe("MASUK");
  }, 20000);

  it("validasi: sebelum tanggal mulai ditolak; bayar tanpa rekening (tanggal masuk buku kas) ditolak; bayar antara mulai hutang & mulai kas tanpa kas", async () => {
    await expect(catatHutang({ date: "2026-11-27", pihakId: c.pihak, type: "BAYAR", amount: 1000 }, actor)).rejects.toThrow(/sebelum tanggal mulai buku hutang/);
    await expect(catatHutang({ date: "2032-03-05", pihakId: c.pihak, type: "BAYAR", amount: 1000 }, actor)).rejects.toThrow(/Pilih rekening/);
    const x = await catatHutang({ date: "2026-11-29", pihakId: c.pihak, type: "BAYAR", amount: 1000, note: "sebelum buku kas" }, actor);
    expect(x.kasId).toBeNull(); // 29 Nov < mulai kas (1 Des): sudah tercakup saldo awal rekening
  });

  it("edit mengubah catatan Kas tertaut; hapus menghapus (soft) keduanya; semuanya beraudit", async () => {
    const b = await catatHutang({ date: "2032-03-06", pihakId: c.pihak, type: "BAYAR", amount: 200_000, rekeningId: c.rek }, actor);
    const sebelum = (await rekapOf(c.pihak)).sisa;
    await editHutang(b.id, { amount: 250_000, note: "dikoreksi" }, actor);
    expect(Number((await prisma.kasCatatan.findUniqueOrThrow({ where: { id: b.kasId! } })).amount)).toBe(250_000);
    expect((await rekapOf(c.pihak)).sisa).toBe(sebelum - 50_000);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: "HUTANG_DIUBAH", entityId: b.id } });
    expect((log.data as { lama: { amount: number } }).lama.amount).toBe(200_000);
    await hapusHutang(b.id, "salah catat", actor);
    expect((await prisma.kasCatatan.findUniqueOrThrow({ where: { id: b.kasId! } })).deletedAt).not.toBeNull();
    expect((await rekapOf(c.pihak)).sisa).toBe(sebelum + 200_000);
    await expect(hapusHutang(b.id, "lagi", actor)).rejects.toThrow(/sudah dihapus/);
    await expect(hapusHutang(b.id, "", actor)).rejects.toThrow(/Alasan/);
  }, 20000);

  it("impor saldo awal: CSV (data fiktif) pratinjau lalu simpan tanpa menimpa pihak yang sudah ada; usulan dari ERP per tanggal (vendor fiktif)", async () => {
    const csv = `# contoh fiktif\npihak,jenis,sisa,tanggal\nPemasok Fiktif ${tag},supplier,2500000,2026-11-28\nPemodal Fiktif ${tag}|Alias,modal,10000000,2026-11-28\nPihak Uji ${tag},supplier,1,2026-11-28\n`;
    const rows = imporDariCsv(csv);
    expect(rows.map((r) => [r.pihak, r.kind, r.saldo])).toEqual([[`Pemasok Fiktif ${tag}`, "SUPPLIER", 2500000], [`Pemodal Fiktif ${tag}`, "MODAL", 10000000], [`Pihak Uji ${tag}`, "SUPPLIER", 1]]);
    const hasil = await terapkanImpor(rows, actor);
    expect(hasil).toEqual({ baru: 2, diperbarui: 0, dilewati: 1 });
    expect((await rekapOf(c.pihak)).opening).toBe(1_000_000); // tidak ditimpa
    const baru = (await rekapHutang(prisma)).pihak.find((p) => p.name === `Pemodal Fiktif ${tag}`)!;
    expect(baru).toMatchObject({ kind: "MODAL", opening: 10_000_000, sisa: 10_000_000 });

    await inRollback(async (tx) => {
      const store = await tx.store.findFirstOrThrow();
      await tx.payable.create({ data: { number: `UTG-UJI-${tag}`, kind: "USAHA", vendor: `Vendor ERP Fiktif ${tag}`, storeId: store.id, date: new Date("2026-11-20T00:00:00Z"), amount: 750000n } });
      const u = (await usulanDariErp(tx)).find((x) => x.pihak === `Vendor ERP Fiktif ${tag}`);
      expect(u).toMatchObject({ saldo: 750000, kind: "SUPPLIER", sudahAda: false });
    });
  }, 20000);
});
