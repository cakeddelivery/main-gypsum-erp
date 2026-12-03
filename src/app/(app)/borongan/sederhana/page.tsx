import { requirePerm } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { rekapBorongan } from "@/lib/boronganSederhana";
import { kasMulai } from "@/lib/kas";
import { idr } from "@/lib/money";
import { fmtDay, todayStr } from "@/lib/time";
import { Card, Empty, Field, PageHeader, Stat, Tabs } from "@/components/ui";
import { Modal } from "@/components/Modal";
import { ModalForm } from "@/components/ModalForm";
import { Submit } from "@/components/ActionForm";
import { catatBayarAction, catatUpahAction, hapusBayarAction, hapusUpahAction } from "./actions";

export const metadata = { title: "Upah Borongan" };
type SP = { tab?: string; bulan?: string };
const ROLE: Record<string, string> = { PEKERJA: "Pekerja", KOORDINATOR: "Koordinator", DRIVER: "Driver" };

export default async function UpahBoronganPage({ searchParams }: { searchParams: Promise<SP> }) {
  const user = await requirePerm("kas.view");
  const sp = await searchParams;
  const canWork = user.can("borongan.manage");
  const canPay = user.can("kas.manage");
  const tab = ["rekap", "hasil", "bayar"].includes(sp.tab ?? "") ? sp.tab! : "rekap";
  const today = todayStr();
  const bulan = /^\d{4}-\d{2}$/.test(sp.bulan ?? "") ? sp.bulan! : today.slice(0, 7);
  const [y, m] = bulan.split("-").map(Number);
  const dari = `${bulan}-01`;
  const sampai = `${bulan}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
  const [mulai, rekap, rekening, pekerja, drivers, tugas] = await Promise.all([
    kasMulai(), rekapBorongan(prisma), // rekap kumulatif sejak mulai buku (sisa = hak − dibayar, tidak per bulan)
    prisma.kasRekening.findMany({ where: { active: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
    prisma.boronganPerson.findMany({ where: { active: true, role: "PEKERJA" }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    prisma.boronganPerson.findMany({ where: { active: true, role: "DRIVER" }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    prisma.pieceTask.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true, workerRate: true, coordinatorRate: true, driverRate: true } }),
  ]);
  const range = { gte: new Date(`${dari}T00:00:00Z`), lte: new Date(`${sampai}T00:00:00Z`) };
  const hasil = tab === "hasil" ? await prisma.boronganUpah.findMany({ where: { deletedAt: null, date: range }, orderBy: [{ date: "desc" }, { number: "desc" }] }) : [];
  const bayar = tab === "bayar" ? await prisma.boronganBayar.findMany({ where: { deletedAt: null, date: range }, orderBy: [{ date: "desc" }, { number: "desc" }] }) : [];
  const nama = new Map((await prisma.boronganPerson.findMany({ select: { id: true, name: true } })).map((p) => [p.id, p.name]));
  const tabs = [{ key: "rekap", label: "Rekap" }, { key: "hasil", label: "Hasil kerja" }, { key: "bayar", label: "Pembayaran" }].map((t) => ({ ...t, href: `/borongan/sederhana?tab=${t.key}` }));
  const penerima = rekap.penerima;

  const upahForm = (
    <ModalForm action={catatUpahAction} className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <Field label="Tanggal" hint={`Mulai ${mulai}`}><input type="date" name="date" defaultValue={today < mulai ? mulai : today} min={mulai} className="input" required /></Field>
        <Field label="Pekerja"><select name="workerId" className="input" required>{pekerja.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>
      </div>
      <Field label="Tugas (tarif ikut master)"><select name="taskId" className="input"><option value="">— tulis sendiri —</option>{tugas.map((t) => <option key={t.id} value={t.id}>{t.name} ({idr(Number(t.workerRate))}/pcs)</option>)}</select></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Nama barang (bila tanpa tugas)"><input name="itemName" className="input" maxLength={120} /></Field>
        <Field label="Jumlah (pcs)"><input name="qty" inputMode="numeric" className="input" required /></Field>
      </div>
      <div className="grid grid-cols-3 gap-3">
        <Field label="Tarif pekerja" hint="kosong = master"><input name="workerRate" inputMode="numeric" className="input" /></Field>
        <Field label="Tarif koordinator"><input name="coordinatorRate" inputMode="numeric" className="input" /></Field>
        <Field label="Tarif driver"><input name="driverRate" inputMode="numeric" className="input" /></Field>
      </div>
      <Field label="Driver (opsional)"><select name="driverId" className="input"><option value="">— tanpa driver —</option>{drivers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>
      <Field label="Keterangan"><input name="note" className="input" maxLength={300} /></Field>
      <Submit>Simpan</Submit>
    </ModalForm>
  );
  const bayarForm = (payeeId?: string, amount?: number) => (
    <ModalForm action={catatBayarAction} className="space-y-3">
      <Field label="Penerima"><select name="payeeId" defaultValue={payeeId} className="input" required>{penerima.map((p) => <option key={p.id} value={p.id}>{p.name} — {ROLE[p.role] ?? p.role}</option>)}</select></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Tanggal"><input type="date" name="date" defaultValue={today < mulai ? mulai : today} min={mulai} className="input" required /></Field>
        <Field label="Jumlah (Rp)"><input name="amount" inputMode="numeric" defaultValue={amount && amount > 0 ? amount : undefined} className="input" required /></Field>
      </div>
      <Field label="Dibayar dari rekening" hint="Otomatis tercatat keluar di Kas & Bank"><select name="rekeningId" className="input" required>{rekening.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select></Field>
      <Field label="Keterangan"><input name="note" className="input" maxLength={300} /></Field>
      <Submit>Bayar</Submit>
    </ModalForm>
  );
  const bulanNav = <form className="flex items-center gap-2"><input type="hidden" name="tab" value={tab} /><input type="month" name="bulan" defaultValue={bulan} className="input w-auto" /><button className="btn-secondary btn-sm">Tampilkan</button></form>;

  return (
    <div className="space-y-5">
      <PageHeader title="Upah Borongan" subtitle="Sederhana: hasil kerja → hak upah, tanpa stok & jurnal. Pembayaran otomatis keluar di Kas & Bank." actions={<div className="flex gap-2">{canWork && <Modal trigger="+ Hasil kerja" triggerClass="btn-secondary" title="Catat hasil kerja">{upahForm}</Modal>}{canPay && penerima.length > 0 && <Modal trigger="+ Bayar" triggerClass="btn-primary" title="Bayar upah / fee">{bayarForm()}</Modal>}</div>} />
      <Tabs tabs={tabs} current={tab} />
      {tab === "rekap" && (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <Stat label="Total hak" value={idr(rekap.hak)} /><Stat label="Sudah dibayar" value={idr(rekap.dibayar)} tone="green" /><Stat label="Sisa" value={idr(rekap.sisa)} tone="red" />
          </div>
          <Card title="Per penerima pembayaran (koordinator membawa upah pekerjanya)">
            {penerima.length === 0 ? <Empty title="Belum ada hasil kerja" /> : (
              <div className="table-wrap"><table className="tbl">
                <thead><tr><th>Nama</th><th>Peran</th><th className="num">Upah sendiri</th><th className="num">Titipan pekerja</th><th className="num">Fee koordinator</th><th className="num">Driver</th><th className="num">Hak</th><th className="num">Dibayar</th><th className="num">Sisa</th>{canPay && <th />}</tr></thead>
                <tbody>{penerima.map((p) => <tr key={p.id}><td>{p.name}</td><td className="text-xs">{ROLE[p.role] ?? p.role}</td><td className="num">{idr(p.upahSendiri)}</td><td className="num">{idr(p.titipan)}</td><td className="num">{idr(p.fee)}</td><td className="num">{idr(p.driver)}</td><td className="num">{idr(p.hak)}</td><td className="num">{idr(p.dibayar)}</td><td className="num font-semibold">{idr(p.sisa)}</td>{canPay && <td className="text-right"><Modal trigger="Bayar" triggerClass="btn-secondary btn-sm" title={`Bayar ${p.name}`}>{bayarForm(p.id, p.sisa)}</Modal></td>}</tr>)}</tbody>
              </table></div>
            )}
          </Card>
          <Card title="Per pekerja (hak upah)">
            {rekap.pekerja.length === 0 ? <Empty title="Belum ada pekerja" /> : (
              <div className="table-wrap"><table className="tbl"><thead><tr><th>Pekerja</th><th className="num">Pcs</th><th className="num">Upah</th><th>Dibayar lewat</th></tr></thead>
                <tbody>{rekap.pekerja.map((p) => <tr key={p.id}><td>{p.name}</td><td className="num">{p.qty}</td><td className="num">{idr(p.upah)}</td><td>{p.lewat ?? "langsung"}</td></tr>)}</tbody></table></div>
            )}
          </Card>
        </>
      )}
      {tab === "hasil" && (
        <Card title="Hasil kerja" actions={bulanNav}>
          {hasil.length === 0 ? <Empty title="Belum ada hasil kerja bulan ini" /> : (
            <div className="table-wrap"><table className="tbl"><thead><tr><th>Tanggal</th><th>No</th><th>Pekerja</th><th>Barang</th><th className="num">Pcs</th><th className="num">Upah</th><th>Koordinator</th>{canWork && <th />}</tr></thead>
              <tbody>{hasil.map((h) => <tr key={h.id}><td>{fmtDay(h.date)}</td><td className="text-xs">{h.number}</td><td>{nama.get(h.workerId) ?? "-"}</td><td>{h.itemName}</td><td className="num">{h.qty}</td><td className="num">{idr(Number(h.workerRate) * h.qty)}</td><td>{h.coordinatorId ? nama.get(h.coordinatorId) : "—"}</td>
                {canWork && <td className="text-right"><Modal trigger="Hapus" triggerClass="btn-secondary btn-sm" title={`Hapus ${h.number}`}><ModalForm action={hapusUpahAction} className="space-y-3"><input type="hidden" name="id" value={h.id} /><Field label="Alasan"><input name="reason" className="input" required maxLength={200} /></Field><Submit>Hapus</Submit></ModalForm></Modal></td>}</tr>)}</tbody></table></div>
          )}
        </Card>
      )}
      {tab === "bayar" && (
        <Card title="Pembayaran" actions={bulanNav}>
          {bayar.length === 0 ? <Empty title="Belum ada pembayaran bulan ini" /> : (
            <div className="table-wrap"><table className="tbl"><thead><tr><th>Tanggal</th><th>No</th><th>Penerima</th><th className="num">Jumlah</th><th>Keterangan</th>{canPay && <th />}</tr></thead>
              <tbody>{bayar.map((b) => <tr key={b.id}><td>{fmtDay(b.date)}</td><td className="text-xs">{b.number}</td><td>{nama.get(b.payeeId) ?? "-"}</td><td className="num">{idr(Number(b.amount))}</td><td>{b.note ?? ""}</td>
                {canPay && <td className="text-right"><Modal trigger="Hapus" triggerClass="btn-secondary btn-sm" title={`Hapus ${b.number}`}><ModalForm action={hapusBayarAction} className="space-y-3"><input type="hidden" name="id" value={b.id} /><Field label="Alasan"><input name="reason" className="input" required maxLength={200} /></Field><Submit>Hapus</Submit></ModalForm></Modal></td>}</tr>)}</tbody></table></div>
          )}
        </Card>
      )}
    </div>
  );
}
