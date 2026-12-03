import { requirePerm } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { HUTANG_USULAN_TANGGAL, hutangMulai, rekapHutang, usulanDariErp } from "@/lib/hutang";
import { kasMulai } from "@/lib/kas";
import { idr } from "@/lib/money";
import { dateStr, fmtDay, todayStr } from "@/lib/time";
import { Badge, Card, Empty, Field, PageHeader, Stat, Tabs } from "@/components/ui";
import { Modal } from "@/components/Modal";
import { ModalForm } from "@/components/ModalForm";
import { ActionForm, Submit } from "@/components/ActionForm";
import { Paged } from "@/components/Paged";
import { catatHutangAction, editHutangAction, hapusHutangAction, imporErpAction, setHutangMulaiAction, simpanPihakAction } from "./actions";

export const metadata = { title: "Hutang" };
type SP = { tab?: string; bulan?: string };
const KIND: Record<string, string> = { SUPPLIER: "Supplier", MODAL: "Modal / pinjaman", LAIN: "Lain" };

export default async function HutangPage({ searchParams }: { searchParams: Promise<SP> }) {
  const user = await requirePerm("kas.view");
  const sp = await searchParams;
  const manage = user.can("kas.manage");
  const owner = user.role === "OWNER";
  const tab = ["rekap", "riwayat", "pengaturan"].includes(sp.tab ?? "") && (sp.tab !== "pengaturan" || owner) ? sp.tab! : "rekap";
  const today = todayStr();
  const bulan = /^\d{4}-\d{2}$/.test(sp.bulan ?? "") ? sp.bulan! : today.slice(0, 7);
  const [mulai, kMulai, rekap, rekening] = await Promise.all([hutangMulai(), kasMulai(), rekapHutang(prisma), prisma.kasRekening.findMany({ where: { active: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] })]);
  const pihakAktif = rekap.pihak.filter((p) => p.active);
  const tabs = [{ key: "rekap", label: "Rekap per pihak" }, { key: "riwayat", label: "Riwayat" }, ...(owner ? [{ key: "pengaturan", label: "Pengaturan" }] : [])].map((t) => ({ ...t, href: `/hutang?tab=${t.key}` }));

  const catatForm = (pihakId?: string, type: "TAMBAH" | "BAYAR" = "BAYAR") => (
    <ModalForm action={catatHutangAction} className="space-y-3">
      <Field label="Pihak"><select name="pihakId" defaultValue={pihakId} className="input" required>{pihakAktif.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Jenis"><select name="type" defaultValue={type} className="input"><option value="BAYAR">Pembayaran</option><option value="TAMBAH">Tambah hutang</option></select></Field>
        <Field label="Tanggal" hint={`Mulai ${mulai}`}><input type="date" name="date" defaultValue={today < mulai ? mulai : today} min={mulai} className="input" required /></Field>
      </div>
      <Field label="Jumlah (Rp)"><input name="amount" inputMode="numeric" className="input" required /></Field>
      <Field label="Rekening" hint={`Pembayaran / pinjaman diterima tercatat otomatis di Kas & Bank (tanggal ≥ ${kMulai}); kosongkan untuk tambah hutang tanpa uang masuk`}>
        <select name="rekeningId" className="input"><option value="">— tanpa catatan kas —</option>{rekening.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Jatuh tempo (opsional)"><input type="date" name="dueDate" className="input" /></Field>
        <Field label="Cicilan (opsional)"><input name="installment" className="input" placeholder="mis. 3 x 500.000" maxLength={100} /></Field>
      </div>
      <Field label="Keterangan"><input name="note" className="input" maxLength={300} /></Field>
      <Submit>Simpan</Submit>
    </ModalForm>
  );

  const [y, m] = bulan.split("-").map(Number);
  const riwayat = tab === "riwayat" ? await prisma.hutangCatatan.findMany({ where: { deletedAt: null, date: { gte: new Date(Date.UTC(y, m - 1, 1)), lt: new Date(Date.UTC(y, m, 1)) } }, include: { pihak: { select: { name: true } } }, orderBy: [{ date: "desc" }, { number: "desc" }] }) : [];
  const usulan = tab === "pengaturan" ? await usulanDariErp(prisma).catch(() => []) : [];
  const semuaPihak = tab === "pengaturan" ? await prisma.hutangPihak.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }) : [];

  return (
    <div className="space-y-5">
      <PageHeader title="Hutang" subtitle={`Buku sederhana: saldo awal + tambah − bayar = sisa · mulai ${fmtDay(new Date(`${mulai}T00:00:00Z`))}`} actions={manage && pihakAktif.length > 0 && <Modal trigger="+ Catat" triggerClass="btn-primary" title="Catat hutang / pembayaran">{catatForm()}</Modal>} />
      {pihakAktif.length === 0 && <Card><Empty title="Belum ada pihak" hint={owner ? "Buka tab Pengaturan: tambah pihak atau impor usulan saldo dari ERP." : "Owner perlu menambahkan pihak dulu."} /></Card>}
      <Tabs tabs={tabs} current={tab} />

      {tab === "rekap" && (
        <>
          <div className="grid gap-3 sm:grid-cols-4">
            <Stat label="Saldo awal" value={idr(rekap.opening)} />
            <Stat label="Tambah hutang" value={idr(rekap.tambah)} tone="amber" />
            <Stat label="Dibayar" value={idr(rekap.bayar)} tone="green" />
            <Stat label="Sisa hutang" value={idr(rekap.sisa)} tone="red" />
          </div>
          <Card title="Per pihak">
            <div className="table-wrap">
              <table className="tbl">
                <thead><tr><th>Pihak</th><th>Jenis</th><th className="num">Saldo awal</th><th className="num">Tambah</th><th className="num">Bayar</th><th className="num">Sisa</th><th>Jatuh tempo</th>{manage && <th />}</tr></thead>
                <tbody>
                  {rekap.pihak.filter((p) => p.active || p.sisa !== 0).map((p) => (
                    <tr key={p.id}>
                      <td>{p.name}{!p.active && <Badge tone="gray">nonaktif</Badge>}</td><td className="text-xs">{KIND[p.kind] ?? p.kind}</td>
                      <td className="num">{idr(p.opening)}</td><td className="num">{idr(p.tambah)}</td><td className="num">{idr(p.bayar)}</td><td className="num font-semibold">{idr(p.sisa)}</td>
                      <td>{p.jatuhTempo ? fmtDay(new Date(`${p.jatuhTempo}T00:00:00Z`)) : "—"}</td>
                      {manage && p.active && <td className="text-right"><Modal trigger="Bayar" triggerClass="btn-secondary btn-sm" title={`Catat untuk ${p.name}`}>{catatForm(p.id, "BAYAR")}</Modal></td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}

      {tab === "riwayat" && (
        <Card title={`Catatan ${bulan}`}>
          <form className="mb-3 flex items-end gap-2"><input type="hidden" name="tab" value="riwayat" /><label><span className="label">Bulan</span><input type="month" name="bulan" defaultValue={bulan} className="input" /></label><button className="btn-secondary">Tampilkan</button></form>
          {riwayat.length === 0 ? <Empty title="Belum ada catatan" /> : (
            <div className="table-wrap"><Paged size={25}>
              <table className="tbl">
                <thead><tr><th>Nomor</th><th>Tanggal</th><th>Pihak</th><th>Jenis</th><th className="num">Jumlah</th><th>Keterangan</th>{manage && <th />}</tr></thead>
                <tbody>
                  {riwayat.map((c) => (
                    <tr key={c.id}>
                      <td className="font-mono text-xs">{c.number}{c.kasId && <span title="Tercatat di Kas & Bank" className="ml-1">💳</span>}</td><td>{fmtDay(c.date)}</td><td>{c.pihak.name}</td>
                      <td>{c.type === "BAYAR" ? <Badge tone="green">Bayar</Badge> : <Badge tone="amber">Tambah</Badge>}</td><td className="num">{idr(c.amount)}</td>
                      <td className="!whitespace-normal text-xs text-slate-600">{c.note}{c.installment ? ` · cicilan ${c.installment}` : ""}{c.dueDate ? ` · jatuh tempo ${dateStr(c.dueDate)}` : ""}</td>
                      {manage && (
                        <td className="whitespace-nowrap text-right">
                          <Modal trigger="Edit" triggerClass="btn-secondary btn-sm" title={`Edit ${c.number}`}>
                            <ModalForm action={editHutangAction} className="space-y-3"><input type="hidden" name="id" value={c.id} />
                              <div className="grid grid-cols-2 gap-3"><Field label="Tanggal"><input type="date" name="date" defaultValue={dateStr(c.date)} min={mulai} className="input" required /></Field><Field label="Jumlah (Rp)"><input name="amount" inputMode="numeric" defaultValue={Number(c.amount)} className="input" required /></Field></div>
                              <Field label="Jatuh tempo"><input type="date" name="dueDate" defaultValue={c.dueDate ? dateStr(c.dueDate) : ""} className="input" /></Field>
                              <Field label="Keterangan"><input name="note" defaultValue={c.note ?? ""} className="input" maxLength={300} /></Field>
                              <Submit>Simpan perubahan</Submit></ModalForm>
                          </Modal>{" "}
                          <Modal trigger="Hapus" triggerClass="btn-secondary btn-sm" title={`Hapus ${c.number}`}>
                            <ModalForm action={hapusHutangAction} className="space-y-3"><input type="hidden" name="id" value={c.id} /><p className="text-sm text-slate-600">{c.kasId ? "Catatan Kas & Bank tertaut ikut dihapus. " : ""}Tetap tersimpan di audit.</p><Field label="Alasan (wajib)"><input name="reason" className="input" required maxLength={200} /></Field><Submit>Hapus</Submit></ModalForm>
                          </Modal>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </Paged></div>
          )}
        </Card>
      )}

      {tab === "pengaturan" && owner && (
        <div className="space-y-4">
          <Card title="Tanggal mulai buku hutang">
            <p className="mb-2 text-sm text-slate-600">Saldo awal tiap pihak dicatat per tanggal ini; catatan bertanggal sebelumnya ditolak.</p>
            <ActionForm action={setHutangMulaiAction} className="flex items-end gap-2"><Field label="Mulai"><input type="date" name="mulai" defaultValue={mulai} className="input" required /></Field><Submit className="btn-secondary">Simpan</Submit></ActionForm>
          </Card>
          <Card title="Pihak & saldo awal" actions={<Modal trigger="+ Pihak" triggerClass="btn-primary btn-sm" title="Tambah pihak"><PihakForm /></Modal>}>
            <div className="table-wrap"><table className="tbl"><thead><tr><th>Pihak</th><th>Jenis</th><th className="num">Saldo awal</th><th>Status</th><th /></tr></thead>
              <tbody>{semuaPihak.map((p) => <tr key={p.id}><td>{p.name}</td><td className="text-xs">{KIND[p.kind] ?? p.kind}</td><td className="num">{idr(p.openingBalance)}</td><td>{p.active ? <Badge tone="green">Aktif</Badge> : <Badge tone="gray">Nonaktif</Badge>}</td><td className="text-right"><Modal trigger="Edit" triggerClass="btn-secondary btn-sm" title={`Edit ${p.name}`}><PihakForm x={{ ...p, openingBalance: Number(p.openingBalance) }} /></Modal></td></tr>)}</tbody></table></div>
            {semuaPihak.length === 0 && <Empty title="Belum ada pihak" />}
          </Card>
          <Card title={`Usulan saldo awal dari ERP per ${HUTANG_USULAN_TANGGAL}`}>
            <p className="mb-2 text-sm text-slate-600">Dihitung dari utang & pinjaman di ERP lengkap per tanggal itu (hanya usulan). Saldo awal buku berlaku per tanggal mulai buku: koreksi per pihak untuk perubahan setelah tanggal usulan sampai tanggal mulai. Pihak yang sudah ada tidak ditimpa; koreksi saldo per pihak sesudah impor. Tombol di bawah membuat pihak + saldo awal untuk yang belum ada.</p>
            {usulan.length === 0 ? <Empty title="Tidak ada usulan" /> : (
              <>
                <div className="table-wrap"><table className="tbl"><thead><tr><th>Pihak</th><th>Jenis</th><th className="num">Saldo (usulan)</th><th>Status</th></tr></thead>
                  <tbody>{usulan.map((u) => <tr key={u.pihak}><td>{u.pihak}</td><td className="text-xs">{KIND[u.kind] ?? u.kind}</td><td className="num">{idr(u.saldo)}</td><td className="text-xs text-slate-500">{u.sudahAda ? "sudah ada (dilewati)" : "akan dibuat"}{u.catatan ? ` · ${u.catatan}` : ""}</td></tr>)}</tbody></table></div>
                <ActionForm action={imporErpAction} className="mt-3" confirm="Buat pihak + saldo awal dari usulan ERP? Pihak yang sudah ada tidak ditimpa.">
                  <Submit className="btn-primary">Buat pihak & saldo awal dari usulan</Submit>
                </ActionForm>
              </>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}

function PihakForm({ x }: { x?: { id: string; name: string; kind: string; note: string | null; active: boolean; openingBalance: number } }) {
  return (
    <ModalForm action={simpanPihakAction} className="space-y-3">
      {x && <input type="hidden" name="id" value={x.id} />}
      <Field label="Nama pihak"><input name="name" defaultValue={x?.name} className="input" required maxLength={80} /></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Jenis"><select name="kind" defaultValue={x?.kind ?? "SUPPLIER"} className="input"><option value="SUPPLIER">Supplier</option><option value="MODAL">Modal / pinjaman</option><option value="LAIN">Lain</option></select></Field>
        <Field label="Saldo awal (Rp)"><input name="opening" inputMode="numeric" defaultValue={x ? x.openingBalance : ""} className="input" /></Field>
      </div>
      <Field label="Keterangan (opsional)"><input name="note" defaultValue={x?.note ?? ""} className="input" maxLength={100} /></Field>
      {x && <label className="flex gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={x.active} /> Aktif</label>}
      <Submit>Simpan</Submit>
    </ModalForm>
  );
}
