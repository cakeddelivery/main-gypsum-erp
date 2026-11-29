import { describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { postJournal } from "@/lib/accounting";
import { analisaSaldoUtang, koreksiSaldoUtang, parseUtangCsv, sinkronSaldoUtang } from "@/lib/saldoUtang";

const tag = `SK${Date.now().toString(36).toUpperCase()}`;
const actor = { id: "system", name: "Tes" };
const Y = 3700 + Math.floor(Math.random() * 40);
const at = (md: string) => new Date(`${Y}-${md}T05:00:00Z`);

describe("Sinkron saldo utang per tanggal target (data sintetis)", () => {
  it("transaksi diinput setelah koreksi: ditandai, sinkron menambah/mengurangi lewat jurnal delta, tanggal setelah target tidak dihitung, idempoten, koreksi lama tidak dihapus", async () => {
    const nama = `Pihak Sinkron ${tag}`;
    const st = await prisma.store.findFirstOrThrow();
    const jurnal = (src: string, id: string, lines: { code: string; debit?: number; credit?: number }[], date: Date, desc: string) =>
      prisma.$transaction((tx) => postJournal(tx, { date, storeId: st.id, description: desc, source: src, sourceId: id, actor, lines: lines.map((l) => ({ accountCode: l.code, debit: l.debit, credit: l.credit })) }));
    const ju = await jurnal("UTANG", `UTG-${tag}`, [{ code: "6-1250", debit: 5_000_000 }, { code: "2-1100", credit: 5_000_000 }], at("11-01"), `Hutang ${tag}`);
    const p = await prisma.payable.create({ data: { number: `UTG-${tag}`, kind: "USAHA", vendor: nama, storeId: st.id, date: at("11-01"), amount: 5_000_000n, journalId: ju.id } });
    const rows = parseUtangCsv(`${nama},supplier,3000000,${Y}-11-28`);

    // Koreksi LAMA (sebelum transaksi susulan): sistem 5jt > target 3jt → Dr 2-1100 / Cr 3-9000 2jt
    const lama = await koreksiSaldoUtang(prisma, rows, true, { pihak: nama, utangLama: true });
    expect(lama.done).toContain(`SALDO-UTANG-KURANG:${nama}`);
    expect((await analisaSaldoUtang(prisma, rows))[0].saldoSistem).toBe(3_000_000);
    expect((await analisaSaldoUtang(prisma, rows))[0].susulan).toHaveLength(0);

    // Transaksi susulan (diinput SETELAH koreksi): bayar 1jt bertanggal 25 Nov (≤ target, bertaut UTG) dan 500rb bertanggal 2 Des (> target)
    const bayar = async (n: string, amt: number, date: Date) => {
      const t = await prisma.financeTransaction.create({ data: { number: `TRX-${tag}-${n}`, direction: "KELUAR", amount: BigInt(amt), date, status: "DIBUKUKAN", source: "MANUAL", fingerprint: `fp-${tag}-${n}`, createdBy: "uji", note: `Cicilan ${nama}`, payableId: p.id } });
      const j = await jurnal("FINANCE", t.id, [{ code: "2-1100", debit: amt }, { code: "1-1100", credit: amt }], date, `Uji ${tag}`);
      await prisma.financeTransaction.update({ where: { id: t.id }, data: { journalId: j.id } });
      await prisma.payable.update({ where: { id: p.id }, data: { paid: { increment: BigInt(amt) } } });
      return t.number;
    };
    await new Promise((r) => setTimeout(r, 15)); // createdAt strictly setelah koreksi
    const susulan = await bayar("A", 1_000_000, at("11-25"));
    const lewat = await bayar("B", 500_000, at("12-02"));

    const a = (await analisaSaldoUtang(prisma, rows))[0];
    expect(a.saldoSistem).toBe(2_000_000); // 5jt − 2jt koreksi − 1jt susulan; pembayaran 2 Des tidak dihitung
    expect(a.setelahTarget.map((t) => t.txNumber)).toEqual([lewat]);
    expect(a.pembayaran.map((x) => x.txNumber)).not.toContain(lewat);
    expect(a.susulan.map((t) => t.txNumber)).toEqual([susulan]);
    expect(a.koreksiAt).not.toBeNull();

    // Pratinjau tidak mengubah
    const j0 = await prisma.journal.count({ where: { sourceId: { startsWith: `SALDO-UTANG-SINKRON:${nama}` } } });
    const pre = (await sinkronSaldoUtang(prisma, rows, false, { pihak: nama }))[0];
    expect(pre).toMatchObject({ saldoKini: 2_000_000, delta: 1_000_000, aksi: "tambah", dibuat: false, saldoSesudah: 3_000_000 });
    expect(pre.susulan).toHaveLength(1);
    expect(await prisma.journal.count({ where: { sourceId: { startsWith: `SALDO-UTANG-SINKRON:${nama}` } } })).toBe(j0);

    // Jalankan: delta +1jt → Dr 3-9000 / Cr 2-1100 + UTG penyesuaian; saldo = target; koreksi lama tetap ada
    const run = (await sinkronSaldoUtang(prisma, rows, true, { pihak: nama }))[0];
    expect(run).toMatchObject({ dibuat: true, kode: `SALDO-UTANG-SINKRON:${nama}:1`, saldoSesudah: 3_000_000 });
    const jr = await prisma.journal.findFirstOrThrow({ where: { sourceId: `SALDO-UTANG-SINKRON:${nama}:1` }, include: { lines: { include: { account: true } } } });
    expect(jr.lines.find((l) => l.account.code === "3-9000")?.debit).toBe(1_000_000n);
    expect(jr.lines.find((l) => l.account.code === "2-1100")?.credit).toBe(1_000_000n);
    expect(await prisma.journal.count({ where: { sourceId: `SALDO-UTANG-KURANG:${nama}`, reversalOfId: null } })).toBe(1);
    expect((await analisaSaldoUtang(prisma, rows))[0].saldoSistem).toBe(3_000_000);
    // idempoten
    expect((await sinkronSaldoUtang(prisma, rows, true, { pihak: nama }))[0]).toMatchObject({ aksi: "sudah-sesuai", dibuat: false });
    expect(await prisma.journal.count({ where: { sourceId: { startsWith: `SALDO-UTANG-SINKRON:${nama}` } } })).toBe(1);

    // Arah sebaliknya: target diturunkan jadi 2,5jt → Dr 2-1100 / Cr 3-9000 0,5jt, menambah terbayar; kode berikutnya :2
    const turun = parseUtangCsv(`${nama},supplier,2500000,${Y}-11-28`);
    const r2 = (await sinkronSaldoUtang(prisma, turun, true, { pihak: nama }))[0];
    expect(r2).toMatchObject({ aksi: "kurangi", dibuat: true, kode: `SALDO-UTANG-SINKRON:${nama}:2`, saldoSesudah: 2_500_000 });
    const j2 = await prisma.journal.findFirstOrThrow({ where: { sourceId: `SALDO-UTANG-SINKRON:${nama}:2` }, include: { lines: { include: { account: true } } } });
    expect(j2.lines.find((l) => l.account.code === "2-1100")?.debit).toBe(500_000n);
    expect(j2.lines.find((l) => l.account.code === "3-9000")?.credit).toBe(500_000n);
  });

  it("modal (pinjaman): sinkron menambah lewat fungsi Pinjaman; pihak tak dikenal ditolak", async () => {
    const nama = `Pemberi Sinkron ${tag}`;
    const rows = parseUtangCsv(`${nama},modal,800000,${Y}-11-28`);
    const pre = (await sinkronSaldoUtang(prisma, rows, false, { pihak: nama }))[0];
    expect(pre).toMatchObject({ saldoKini: 0, delta: 800_000, aksi: "tambah" });
    const run = (await sinkronSaldoUtang(prisma, rows, true, { pihak: nama }))[0];
    expect(run).toMatchObject({ dibuat: true, saldoSesudah: 800_000 });
    const loan = await prisma.payable.findFirstOrThrow({ where: { kind: "PINJAMAN", vendor: nama } });
    expect(loan.note).toBe("Penyesuaian sinkron saldo");
    expect((await sinkronSaldoUtang(prisma, rows, true, { pihak: nama }))[0].aksi).toBe("sudah-sesuai");
    await expect(sinkronSaldoUtang(prisma, rows, false, { pihak: "Tidak Ada" })).rejects.toThrow(/tidak ada di file/);
  });
});
