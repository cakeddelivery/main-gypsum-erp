import { requirePerm } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { ringkasanBulanan } from "@/lib/ringkasanBulanan";
import { idr } from "@/lib/money";
import { fmtDay, todayStr } from "@/lib/time";
import { Card, Empty, PageHeader, Stat } from "@/components/ui";
import { ActionForm, Submit } from "@/components/ActionForm";
import { simpanNilaiStokAction } from "./actions";

export const metadata = { title: "Ringkasan Bulanan" };
type SP = { bulan?: string };
const day = (s: string | null) => (s ? fmtDay(new Date(`${s}T00:00:00Z`)) : "—");

export default async function RingkasanPage({ searchParams }: { searchParams: Promise<SP> }) {
  await requirePerm("ringkasan.view");
  const sp = await searchParams;
  const now = todayStr().slice(0, 7);
  const bulan = /^\d{4}-\d{2}$/.test(sp.bulan ?? "") ? sp.bulan! : now;
  const r = await ringkasanBulanan(prisma, bulan);
  const dapatSimpan = bulan <= now;
  return (
    <div className="space-y-5">
      <PageHeader title="Ringkasan Bulanan" subtitle="Kas, saldo, stok, hutang & piutang, dan laba sederhana (masuk − keluar ± perubahan nilai stok)." actions={
        <form className="flex items-center gap-2"><input type="month" name="bulan" defaultValue={bulan} className="input w-auto" /><button className="btn-secondary btn-sm">Tampilkan</button></form>} />
      <div className="grid gap-3 sm:grid-cols-4">
        <Stat label="Kas masuk" value={idr(r.kas.masuk)} tone="green" />
        <Stat label="Kas keluar" value={idr(r.kas.keluar)} tone="red" />
        <Stat label="Bersih" value={idr(r.kas.bersih)} />
        <Stat label="Laba sederhana" value={r.laba == null ? "—" : idr(r.laba)} tone={r.laba != null && r.laba < 0 ? "red" : "green"} hint={r.laba == null ? "simpan nilai stok bulan ini & bulan lalu" : r.labaTanpaHutang != null ? `tanpa pinjaman/bayar hutang: ${idr(r.labaTanpaHutang)}` : undefined} />
      </div>
      <div className="grid gap-3 sm:grid-cols-4">
        <Stat label="Saldo semua rekening" value={idr(r.totalRekening)} hint={`per ${day(r.sampai)}`} />
        <Stat label="Saldo tertahan marketplace" value={idr(r.marketplaceTertahan)} tone="amber" />
        <Stat label="Nilai stok (sekarang)" value={idr(r.stok.nilaiSekarang)} hint={r.stok.belumDihitung ? `${r.stok.belumDihitung} barang belum dihitung` : undefined} />
        <Stat label="Hutang − piutang" value={idr(r.totalHutang - r.totalPiutang)} tone="red" hint={`hutang ${idr(r.totalHutang)} · piutang ${idr(r.totalPiutang)}`} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Saldo rekening">
          {r.rekening.length === 0 ? <Empty title="Belum ada rekening" /> : <div className="table-wrap"><table className="tbl"><thead><tr><th>Rekening</th><th className="num">Saldo</th></tr></thead><tbody>{r.rekening.map((x) => <tr key={x.id}><td>{x.name}</td><td className="num">{idr(x.saldo)}</td></tr>)}</tbody></table></div>}
        </Card>
        <Card title="Kas per kategori">
          {r.kas.kategori.length === 0 ? <Empty title="Belum ada catatan kas bulan ini" /> : <div className="table-wrap"><table className="tbl"><thead><tr><th>Kategori</th><th className="num">Masuk</th><th className="num">Keluar</th></tr></thead><tbody>{r.kas.kategori.map((k) => <tr key={k.kategoriId ?? "-"}><td>{k.nama}</td><td className="num">{idr(k.masuk)}</td><td className="num">{idr(k.keluar)}</td></tr>)}</tbody></table></div>}
        </Card>
        <Card title="Hutang">
          {r.hutang.length === 0 ? <Empty title="Tidak ada hutang" /> : <div className="table-wrap"><table className="tbl"><thead><tr><th>Pihak</th><th className="num">Sisa</th><th>Jatuh tempo</th></tr></thead><tbody>{r.hutang.map((h) => <tr key={h.nama}><td>{h.nama}</td><td className="num">{idr(h.sisa)}</td><td>{day(h.jatuhTempo)}</td></tr>)}</tbody></table></div>}
        </Card>
        <Card title="Piutang">
          {r.piutang.length === 0 ? <Empty title="Tidak ada piutang" /> : <div className="table-wrap"><table className="tbl"><thead><tr><th>Pelanggan</th><th className="num">Sisa</th><th>Jatuh tempo</th></tr></thead><tbody>{r.piutang.map((h) => <tr key={h.nomor}><td>{h.nama}</td><td className="num">{idr(h.sisa)}</td><td>{day(h.jatuhTempo)}</td></tr>)}</tbody></table></div>}
        </Card>
      </div>
      <Card title="Nilai stok untuk laba sederhana">
        <p className="mb-3 text-sm text-slate-600">Akhir {r.bulan}: {r.stok.akhirBulan == null ? "belum disimpan" : idr(r.stok.akhirBulan)} · akhir bulan lalu: {r.stok.akhirBulanLalu == null ? "belum disimpan" : idr(r.stok.akhirBulanLalu)}. Simpan di akhir bulan (setelah hitungan stok terakhir); menyimpan lagi menimpa dan tercatat di audit.</p>
        {dapatSimpan && <ActionForm action={simpanNilaiStokAction}><input type="hidden" name="bulan" value={bulan} /><Submit>Simpan nilai stok sekarang sebagai akhir {r.bulan}</Submit></ActionForm>}
      </Card>
    </div>
  );
}
