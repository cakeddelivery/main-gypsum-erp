import Link from "next/link";
import { requirePerm } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { KasError, cashflowBulanan, hitungAwalMundur, kasMulai, saldoRekening } from "@/lib/kas";
import { idr } from "@/lib/money";
import { dateOnly, dateStr, fmtDay, todayStr } from "@/lib/time";
import { Badge, Card, Empty, Field, PageHeader, Stat, Tabs } from "@/components/ui";
import { Modal } from "@/components/Modal";
import { ModalForm } from "@/components/ModalForm";
import { ActionForm, Submit } from "@/components/ActionForm";
import { Paged } from "@/components/Paged";
import { catatAction, cocokAction, editAction, hapusAction, setMulaiAction, simpanKategoriAction, simpanRekeningAction, tetapkanAwalAction, transferAction } from "./actions";

export const metadata = { title: "Kas & Bank" };
type SP = { tab?: string; rek?: string; bulan?: string; hitung?: string; saldo?: string; tgl?: string };

export default async function KasPage({ searchParams }: { searchParams: Promise<SP> }) {
  const user = await requirePerm("kas.view");
  const sp = await searchParams;
  const manage = user.can("kas.manage");
  const owner = user.role === "OWNER";
  const tab = ["catatan", "saldo", "cashflow", "pengaturan"].includes(sp.tab ?? "") && (sp.tab !== "pengaturan" || owner) ? sp.tab! : "catatan";
  const today = todayStr();
  const bulan = /^\d{4}-\d{2}$/.test(sp.bulan ?? "") ? sp.bulan! : today.slice(0, 7);
  const [mulai, rekening, kategori] = await Promise.all([
    kasMulai(),
    prisma.kasRekening.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
    prisma.kasKategori.findMany({ orderBy: [{ direction: "asc" }, { sortOrder: "asc" }, { name: "asc" }] }),
  ]);
  const aktif = rekening.filter((r) => r.active);
  const tabs = [{ key: "catatan", label: "Catatan" }, { key: "saldo", label: "Saldo & Cocokkan" }, { key: "cashflow", label: "Cashflow" }, ...(owner ? [{ key: "pengaturan", label: "Pengaturan" }] : [])].map((t) => ({ ...t, href: `/kas?tab=${t.key}` }));
  const kategoriOpts = (
    <>
      <option value="">— pilih kategori —</option>
      <optgroup label="Masuk">{kategori.filter((k) => k.active && k.direction === "MASUK").map((k) => <option key={k.id} value={k.id}>{k.name}</option>)}</optgroup>
      <optgroup label="Keluar">{kategori.filter((k) => k.active && k.direction === "KELUAR").map((k) => <option key={k.id} value={k.id}>{k.name}</option>)}</optgroup>
    </>
  );
  const rekOpts = aktif.map((r) => <option key={r.id} value={r.id}>{r.name}</option>);

  const catatForm = (
    <ModalForm action={catatAction} className="space-y-3">
      <Field label="Rekening"><select name="rekeningId" className="input" required>{rekOpts}</select></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Tanggal" hint={`Mulai ${mulai}`}><input type="date" name="date" defaultValue={today < mulai ? mulai : today} min={mulai} className="input" required /></Field>
        <Field label="Masuk / keluar"><select name="direction" className="input"><option value="MASUK">Masuk</option><option value="KELUAR">Keluar</option></select></Field>
      </div>
      <Field label="Kategori"><select name="kategoriId" className="input" required>{kategoriOpts}</select></Field>
      <Field label="Jumlah (Rp)"><input name="amount" inputMode="numeric" className="input" required /></Field>
      <Field label="Keterangan"><input name="note" className="input" maxLength={300} /></Field>
      <Field label="Foto bukti (opsional)"><input type="file" name="photo" accept="image/*,application/pdf" className="input" /></Field>
      <Submit>Simpan</Submit>
    </ModalForm>
  );
  const transferForm = (
    <ModalForm action={transferAction} className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <Field label="Dari rekening"><select name="dariId" className="input" required>{rekOpts}</select></Field>
        <Field label="Ke rekening"><select name="keId" className="input" required>{rekOpts}</select></Field>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Tanggal"><input type="date" name="date" defaultValue={today < mulai ? mulai : today} min={mulai} className="input" required /></Field>
        <Field label="Jumlah (Rp)"><input name="amount" inputMode="numeric" className="input" required /></Field>
      </div>
      <Field label="Keterangan"><input name="note" className="input" maxLength={300} /></Field>
      <Submit>Transfer</Submit>
    </ModalForm>
  );

  // ---------- Tab catatan ----------
  let catatan: Awaited<ReturnType<typeof loadCatatan>> = [];
  if (tab === "catatan") catatan = await loadCatatan(bulan, sp.rek);
  // ---------- Tab saldo ----------
  const saldo = tab === "saldo" ? await saldoRekening(prisma) : [];
  const cocok = tab === "saldo" ? await prisma.kasCocok.findMany({ orderBy: { createdAt: "desc" }, take: 30 }) : [];
  let awal: Awaited<ReturnType<typeof hitungAwalMundur>> | null = null;
  let awalError: string | null = null;
  if (tab === "saldo" && owner && sp.hitung && sp.saldo) {
    try {
      awal = await hitungAwalMundur(prisma, { rekeningId: sp.hitung, saldoSekarang: Math.round(Number(sp.saldo.replace(/\./g, "").replace(/,/g, "."))), tanggal: /^\d{4}-\d{2}-\d{2}$/.test(sp.tgl ?? "") ? sp.tgl! : today });
    } catch (e) {
      awalError = e instanceof KasError ? e.message : "Perhitungan gagal: periksa isian";
    }
  }
  // ---------- Tab cashflow ----------
  const cf = tab === "cashflow" ? await cashflowBulanan(prisma, bulan) : null;

  const periodForm = (extra?: React.ReactNode) => (
    <form className="mb-3 flex flex-wrap items-end gap-2">
      <input type="hidden" name="tab" value={tab} />
      <label><span className="label">Bulan</span><input type="month" name="bulan" defaultValue={bulan} className="input" /></label>
      {extra}
      <button className="btn-secondary">Tampilkan</button>
    </form>
  );

  return (
    <div className="space-y-5">
      <PageHeader
        title="Kas & Bank"
        subtitle={`Buku sederhana (bukan jurnal akuntansi) · mulai ${fmtDay(dateOnly(mulai))}`}
        actions={manage && aktif.length > 0 && (
          <>
            <Modal trigger="+ Catat" triggerClass="btn-primary" title="Catat kas masuk / keluar">{catatForm}</Modal>
            {aktif.length > 1 && <Modal trigger="Transfer" triggerClass="btn-secondary" title="Transfer antar rekening">{transferForm}</Modal>}
          </>
        )}
      />
      {aktif.length === 0 && <Card><Empty title="Belum ada rekening" hint={owner ? "Buka tab Pengaturan, lalu tambah rekening (bank / e-wallet)." : "Owner perlu menambahkan rekening dulu."} action={owner ? <Link href="/kas?tab=pengaturan" className="btn-primary">Atur rekening</Link> : undefined} /></Card>}
      <Tabs tabs={tabs} current={tab} />

      {tab === "catatan" && (
        <Card title={`Catatan ${bulan}`}>
          {periodForm(<label><span className="label">Rekening</span><select name="rek" defaultValue={sp.rek ?? ""} className="input"><option value="">Semua</option>{rekening.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select></label>)}
          {catatan.length === 0 ? <Empty title="Belum ada catatan" /> : (
            <div className="table-wrap">
              <Paged size={25}>
                <table className="tbl">
                  <thead><tr><th>Nomor</th><th>Tanggal</th><th>Rekening</th><th>Kategori</th><th className="num">Masuk</th><th className="num">Keluar</th><th>Keterangan</th>{manage && <th />}</tr></thead>
                  <tbody>
                    {catatan.map((c) => (
                      <tr key={c.id}>
                        <td className="font-mono text-xs">{c.number}{c.photoPath && <a href={`/api/files/kas-proof/${c.id}`} target="_blank" className="ml-1" title="Foto bukti">📎</a>}</td>
                        <td>{fmtDay(c.date)}</td>
                        <td>{c.rekening.name}</td>
                        <td>{c.transferId ? <Badge tone="blue">Transfer</Badge> : c.kategori?.name ?? <span className="text-xs text-slate-400">{c.refType ?? "—"}</span>}</td>
                        <td className="num">{c.direction === "MASUK" ? idr(c.amount) : ""}</td>
                        <td className="num">{c.direction === "KELUAR" ? idr(c.amount) : ""}</td>
                        <td className="!whitespace-normal text-xs text-slate-600">{c.note}</td>
                        {manage && (
                          <td className="whitespace-nowrap text-right">
                            <Modal trigger="Edit" triggerClass="btn-secondary btn-sm" title={`Edit ${c.number}`}>
                              <ModalForm action={editAction} className="space-y-3">
                                <input type="hidden" name="id" value={c.id} />
                                <div className="grid grid-cols-2 gap-3">
                                  <Field label="Tanggal"><input type="date" name="date" defaultValue={dateStr(c.date)} min={mulai} className="input" required /></Field>
                                  <Field label="Jumlah (Rp)"><input name="amount" inputMode="numeric" defaultValue={Number(c.amount)} className="input" required /></Field>
                                </div>
                                {!c.transferId && <Field label="Rekening"><select name="rekeningId" defaultValue={c.rekeningId} className="input">{rekOpts}</select></Field>}
                                {!c.transferId && <Field label="Kategori"><select name="kategoriId" defaultValue={c.kategoriId ?? ""} className="input">{kategoriOpts}</select></Field>}
                                <Field label="Keterangan"><input name="note" defaultValue={c.note ?? ""} className="input" maxLength={300} /></Field>
                                <Submit>Simpan perubahan</Submit>
                              </ModalForm>
                            </Modal>{" "}
                            <Modal trigger="Hapus" triggerClass="btn-secondary btn-sm" title={`Hapus ${c.number}`}>
                              <ModalForm action={hapusAction} className="space-y-3">
                                <input type="hidden" name="id" value={c.id} />
                                <p className="text-sm text-slate-600">{c.transferId ? "Transfer: kedua baris (keluar & masuk) dihapus." : "Catatan disembunyikan dari saldo; tetap tersimpan di audit."}</p>
                                <Field label="Alasan (wajib)"><input name="reason" className="input" required maxLength={200} /></Field>
                                <Submit>Hapus</Submit>
                              </ModalForm>
                            </Modal>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Paged>
            </div>
          )}
        </Card>
      )}

      {tab === "saldo" && (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {saldo.filter((s) => s.active).map((s) => (
              <Card key={s.id} title={s.name} actions={<Badge tone="gray">{s.kind === "EWALLET" ? "E-wallet" : "Bank"}</Badge>}>
                <p className="text-2xl font-bold tabular-nums">{idr(s.saldo)}</p>
                <p className="text-xs text-slate-500">saldo awal {idr(s.opening)} + masuk {idr(s.masuk)} − keluar {idr(s.keluar)}</p>
                {manage && (
                  <ActionForm action={cocokAction} className="mt-3 space-y-2">
                    <input type="hidden" name="rekeningId" value={s.id} />
                    <p className="text-xs font-semibold text-slate-600">Cocokkan saldo dengan aplikasi bank</p>
                    <div className="grid grid-cols-2 gap-2">
                      <input name="saldoReal" inputMode="numeric" placeholder="Saldo di aplikasi bank (Rp)" className="input" required />
                      <input type="date" name="date" defaultValue={today} className="input" required />
                    </div>
                    <Submit className="btn-secondary btn-sm">Cocokkan</Submit>
                  </ActionForm>
                )}
                {owner && (
                  <form method="get" className="mt-3 space-y-2 border-t border-slate-100 pt-3">
                    <input type="hidden" name="tab" value="saldo" /><input type="hidden" name="hitung" value={s.id} />
                    <p className="text-xs font-semibold text-slate-600">Hitung saldo awal mundur</p>
                    <div className="grid grid-cols-2 gap-2">
                      <input name="saldo" inputMode="numeric" placeholder="Saldo SEKARANG dari bank (Rp)" defaultValue={sp.hitung === s.id ? sp.saldo : ""} className="input" required />
                      <input type="date" name="tgl" defaultValue={sp.hitung === s.id && sp.tgl ? sp.tgl : today} min={mulai} className="input" required />
                    </div>
                    <button className="btn-secondary btn-sm">Hitung</button>
                    {sp.hitung === s.id && awalError && <p className="text-xs text-rose-600">{awalError}</p>}
                    {awal && awal.rekeningId === s.id && (
                      <div className="rounded-lg bg-slate-50 p-3 text-xs text-slate-700">
                        <p>{awal.rumus}</p>
                        <p className="mt-1 text-slate-500">Pastikan semua catatan sejak {awal.mulai} sudah diinput; bila ada yang terlewat, input dulu lalu hitung ulang.</p>
                      </div>
                    )}
                  </form>
                )}
                {owner && awal && awal.rekeningId === s.id && (
                  <ActionForm action={tetapkanAwalAction} className="mt-2" confirm={`Tetapkan saldo awal ${s.name} = ${idr(awal.awal)}?`}>
                    <input type="hidden" name="rekeningId" value={s.id} /><input type="hidden" name="awal" value={awal.awal} />
                    <Submit className="btn-primary btn-sm">Tetapkan sebagai saldo awal ({idr(awal.awal)})</Submit>
                  </ActionForm>
                )}
              </Card>
            ))}
          </div>
          <Card title="Riwayat cocokkan saldo">
            {cocok.length === 0 ? <Empty title="Belum ada" /> : (
              <div className="table-wrap"><table className="tbl"><thead><tr><th>Waktu</th><th>Rekening</th><th>Tanggal saldo</th><th className="num">Sistem</th><th className="num">Bank</th><th className="num">Selisih</th></tr></thead>
                <tbody>{cocok.map((x) => <tr key={x.id}><td>{x.createdAt.toISOString().slice(0, 16).replace("T", " ")}</td><td>{rekening.find((r) => r.id === x.rekeningId)?.name}</td><td>{fmtDay(x.tanggal)}</td><td className="num">{idr(x.saldoSistem)}</td><td className="num">{idr(x.saldoReal)}</td><td className="num">{Number(x.selisih) === 0 ? <Badge tone="green">✓ cocok</Badge> : <Badge tone="amber">{idr(x.selisih)}</Badge>}</td></tr>)}</tbody></table></div>
            )}
          </Card>
        </div>
      )}

      {tab === "cashflow" && cf && (
        <Card title={`Cashflow ${bulan}`}>
          {periodForm()}
          <div className="mb-4 grid gap-3 sm:grid-cols-3">
            <Stat label="Masuk" value={idr(cf.masuk)} tone="green" />
            <Stat label="Keluar" value={idr(cf.keluar)} tone="red" />
            <Stat label="Bersih" value={idr(cf.bersih)} tone={cf.bersih >= 0 ? "blue" : "amber"} hint="Transfer antar rekening tidak dihitung" />
          </div>
          {cf.kategori.length === 0 ? <Empty title="Belum ada catatan bulan ini" /> : (
            <div className="table-wrap"><table className="tbl"><thead><tr><th>Kategori</th><th className="num">Masuk</th><th className="num">Keluar</th></tr></thead>
              <tbody>{cf.kategori.map((k) => <tr key={k.kategoriId ?? "-"}><td>{k.nama}</td><td className="num">{k.masuk ? idr(k.masuk) : ""}</td><td className="num">{k.keluar ? idr(k.keluar) : ""}</td></tr>)}</tbody></table></div>
          )}
        </Card>
      )}

      {tab === "pengaturan" && owner && (
        <div className="space-y-4">
          <Card title="Tanggal mulai buku">
            <p className="mb-2 text-sm text-slate-600">Saldo awal rekening dicatat per tanggal ini. Catatan bertanggal sebelumnya ditolak (sudah tercakup saldo awal).</p>
            <ActionForm action={setMulaiAction} className="flex items-end gap-2"><Field label="Mulai"><input type="date" name="mulai" defaultValue={mulai} className="input" required /></Field><Submit className="btn-secondary">Simpan</Submit></ActionForm>
          </Card>
          <Card title="Rekening" actions={<Modal trigger="+ Rekening" triggerClass="btn-primary btn-sm" title="Tambah rekening"><RekeningForm /></Modal>}>
            <div className="table-wrap"><table className="tbl"><thead><tr><th>Nama</th><th>Jenis</th><th>Keterangan</th><th className="num">Saldo awal</th><th>Status</th><th /></tr></thead>
              <tbody>{rekening.map((r) => <tr key={r.id}><td>{r.name}</td><td>{r.kind === "EWALLET" ? "E-wallet" : "Bank"}</td><td className="text-xs text-slate-500">{r.note}</td><td className="num">{idr(r.openingBalance)}</td><td>{r.active ? <Badge tone="green">Aktif</Badge> : <Badge tone="gray">Nonaktif</Badge>}</td><td className="text-right"><Modal trigger="Edit" triggerClass="btn-secondary btn-sm" title={`Edit ${r.name}`}><RekeningForm x={r} /></Modal></td></tr>)}</tbody></table></div>
            {rekening.length === 0 && <Empty title="Belum ada rekening" />}
          </Card>
          <Card title="Kategori" actions={<Modal trigger="+ Kategori" triggerClass="btn-primary btn-sm" title="Tambah kategori"><KategoriForm /></Modal>}>
            <div className="table-wrap"><table className="tbl"><thead><tr><th>Nama</th><th>Arah</th><th>Status</th><th /></tr></thead>
              <tbody>{kategori.map((k) => <tr key={k.id}><td>{k.name}</td><td>{k.direction === "MASUK" ? "Masuk" : "Keluar"}</td><td>{k.active ? <Badge tone="green">Aktif</Badge> : <Badge tone="gray">Nonaktif</Badge>}</td><td className="text-right"><Modal trigger="Edit" triggerClass="btn-secondary btn-sm" title={`Edit ${k.name}`}><KategoriForm x={k} /></Modal></td></tr>)}</tbody></table></div>
            {kategori.length === 0 && <Empty title="Belum ada kategori" hint="Contoh: Penjualan, Dana marketplace, Bahan, Gaji, Listrik (isi sesuai kebutuhan)." />}
          </Card>
        </div>
      )}
    </div>
  );
}

async function loadCatatan(bulan: string, rek?: string) {
  const [y, m] = bulan.split("-").map(Number);
  return prisma.kasCatatan.findMany({
    where: { deletedAt: null, date: { gte: new Date(Date.UTC(y, m - 1, 1)), lt: new Date(Date.UTC(y, m, 1)) }, ...(rek ? { rekeningId: rek } : {}) },
    include: { rekening: { select: { name: true } }, kategori: { select: { name: true } } },
    orderBy: [{ date: "desc" }, { number: "desc" }],
  });
}

function RekeningForm({ x }: { x?: { id: string; name: string; kind: string; note: string | null; active: boolean } }) {
  return (
    <ModalForm action={simpanRekeningAction} className="space-y-3">
      {x && <input type="hidden" name="id" value={x.id} />}
      <Field label="Nama rekening"><input name="name" defaultValue={x?.name} className="input" required maxLength={60} /></Field>
      <Field label="Jenis"><select name="kind" defaultValue={x?.kind ?? "BANK"} className="input"><option value="BANK">Bank</option><option value="EWALLET">E-wallet</option></select></Field>
      <Field label="Keterangan (opsional)"><input name="note" defaultValue={x?.note ?? ""} className="input" maxLength={100} /></Field>
      {x && <label className="flex gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={x.active} /> Aktif</label>}
      <Submit>Simpan</Submit>
    </ModalForm>
  );
}

function KategoriForm({ x }: { x?: { id: string; name: string; direction: string; active: boolean } }) {
  return (
    <ModalForm action={simpanKategoriAction} className="space-y-3">
      {x && <input type="hidden" name="id" value={x.id} />}
      <Field label="Nama kategori"><input name="name" defaultValue={x?.name} className="input" required maxLength={60} /></Field>
      <Field label="Arah"><select name="direction" defaultValue={x?.direction ?? "MASUK"} className="input"><option value="MASUK">Masuk</option><option value="KELUAR">Keluar</option></select></Field>
      {x && <label className="flex gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={x.active} /> Aktif</label>}
      <Submit>Simpan</Submit>
    </ModalForm>
  );
}
