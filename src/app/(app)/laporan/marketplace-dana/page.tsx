import { requirePerm } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { daftarPenarikan, kandidatKas, laporanMarketplace, namaChannel } from "@/lib/marketplaceSederhana";
import { idr } from "@/lib/money";
import { fmtDay, todayStr } from "@/lib/time";
import { Badge, Card, Empty, Field, PageHeader, Stat } from "@/components/ui";
import { Modal } from "@/components/Modal";
import { ModalForm } from "@/components/ModalForm";
import { ActionForm, Submit } from "@/components/ActionForm";
import { cocokOtomatisAction, lepasAction, tautkanAction } from "./actions";

export const metadata = { title: "Dana Marketplace" };
type SP = { bulan?: string };

export default async function DanaMarketplacePage({ searchParams }: { searchParams: Promise<SP> }) {
  const user = await requirePerm("kas.view");
  const manage = user.can("kas.manage");
  const sp = await searchParams;
  const bulan = /^\d{4}-\d{2}$/.test(sp.bulan ?? "") ? sp.bulan! : todayStr().slice(0, 7);
  const [y, m] = bulan.split("-").map(Number);
  const dari = `${bulan}-01`;
  const sampai = `${bulan}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
  const [lap, wd, kandidat] = await Promise.all([laporanMarketplace(prisma, { dari, sampai }), daftarPenarikan(prisma, { dari, sampai }), kandidatKas(prisma, { dari, sampai })]);
  const toko = new Map((await prisma.store.findMany({ select: { id: true, name: true } })).map((s) => [s.id, s.name]));
  const t = lap.total;

  return (
    <div className="space-y-5">
      <PageHeader title="Dana Marketplace" subtitle="Dari file Excel yang sudah diimpor (baca saja): pesanan, biaya, dana cair, saldo tertahan, penarikan ke rekening." actions={
        <div className="flex items-center gap-2">
          <form className="flex items-center gap-2"><input type="month" name="bulan" defaultValue={bulan} className="input w-auto" /><button className="btn-secondary btn-sm">Tampilkan</button></form>
          {manage && <ActionForm action={cocokOtomatisAction}><input type="hidden" name="dari" value={dari} /><input type="hidden" name="sampai" value={sampai} /><Submit>Cocokkan dengan Kas</Submit></ActionForm>}
        </div>} />
      <div className="grid gap-3 sm:grid-cols-4">
        <Stat label="Omzet kotor (pesanan)" value={idr(t.omzetKotor)} hint={`${t.pesanan} pesanan`} />
        <Stat label="Dana cair" value={idr(t.danaCair)} tone="green" hint={`biaya platform ${idr(t.biaya)}`} />
        <Stat label="Ditarik ke rekening" value={idr(t.penarikan)} hint={`${t.penarikanJumlah} penarikan`} />
        <Stat label="Saldo tertahan" value={idr(t.saldoTertahan)} tone="amber" hint="cair − ditarik, sampai akhir bulan" />
      </div>
      {t.belumCocok > 0 && <Card><p className="text-sm text-amber-700">⚠ {t.belumCocok} penarikan ({idr(t.belumCocokNominal)}) belum cocok dengan catatan masuk di Kas & Bank.</p></Card>}
      <Card title="Per toko & channel">
        {lap.baris.length === 0 ? <Empty title="Belum ada data marketplace pada bulan ini" /> : (
          <div className="table-wrap"><table className="tbl">
            <thead><tr><th>Toko</th><th>Channel</th><th className="num">Pesanan</th><th className="num">Batal/retur</th><th className="num">Omzet kotor</th><th className="num">Biaya platform</th><th className="num">Dana cair</th><th className="num">Ditarik</th><th className="num">Saldo tertahan</th><th>Cek saldo terakhir</th></tr></thead>
            <tbody>{lap.baris.map((r) => <tr key={`${r.storeId}${r.channel}`}><td>{r.storeName}</td><td>{namaChannel(r.channel)}</td><td className="num">{r.pesanan}</td><td className="num">{r.batalRetur}</td><td className="num">{idr(r.omzetKotor)}</td><td className="num">{idr(r.biaya)}</td><td className="num">{idr(r.danaCair)}</td><td className="num">{idr(r.penarikan)}{r.belumCocok > 0 && <Badge tone="amber">{r.belumCocok} belum cocok</Badge>}</td><td className="num font-semibold">{idr(r.saldoTertahan)}</td><td className="text-xs">{r.cekTerakhir ? `${idr(r.cekTerakhir.amount)} (${fmtDay(new Date(`${r.cekTerakhir.tanggal}T00:00:00Z`))})` : "—"}</td></tr>)}</tbody>
          </table></div>
        )}
      </Card>
      <Card title="Penarikan ↔ Kas & Bank">
        {wd.length === 0 ? <Empty title="Tidak ada penarikan pada bulan ini" /> : (
          <div className="table-wrap"><table className="tbl">
            <thead><tr><th>Tanggal</th><th>Toko</th><th>Channel</th><th>Ref</th><th className="num">Jumlah</th><th>Kas & Bank</th>{manage && <th />}</tr></thead>
            <tbody>{wd.map((w) => <tr key={w.id}><td>{w.date ? fmtDay(new Date(`${w.date}T00:00:00Z`)) : "—"}</td><td>{toko.get(w.storeId) ?? "-"}</td><td>{namaChannel(w.channel)}</td><td className="text-xs">{w.refId}</td><td className="num">{idr(w.amount)}</td>
              <td>{w.kasNumber ? <>{w.kasNumber} <span className="text-xs text-slate-500">({w.via === "AUTO" ? "otomatis" : "manual"})</span></> : w.sebelumBuku ? <span className="text-xs text-slate-500">sebelum tanggal mulai buku</span> : <Badge tone="amber">belum cocok</Badge>}</td>
              {manage && <td className="text-right">{w.kasId ? <ActionForm action={lepasAction}><input type="hidden" name="withdrawalId" value={w.id} /><button className="btn-secondary btn-sm">Lepas</button></ActionForm> : !w.sebelumBuku && (
                <Modal trigger="Tautkan" triggerClass="btn-secondary btn-sm" title={`Tautkan penarikan ${idr(w.amount)}`}><ModalForm action={tautkanAction} className="space-y-3"><input type="hidden" name="withdrawalId" value={w.id} />
                  <Field label="Catatan masuk di Kas & Bank"><select name="kasId" className="input" required>{kandidat.map((k) => <option key={k.id} value={k.id}>{k.date} · {k.number} · {idr(k.amount)}{k.note ? ` · ${k.note}` : ""}</option>)}</select></Field><Submit>Tautkan</Submit></ModalForm></Modal>)}</td>}</tr>)}</tbody>
          </table></div>
        )}
      </Card>
    </div>
  );
}
