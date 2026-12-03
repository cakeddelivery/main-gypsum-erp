import Link from "next/link";
import { redirect } from "next/navigation";
import { requirePerm } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { AutoCode, Badge, Card, Field, PageHeader, Tabs } from "@/components/ui";
import { Modal } from "@/components/Modal";
import { ModalForm } from "@/components/ModalForm";
import { Submit } from "@/components/ActionForm";
import { saveBank, saveCategory, saveItemCategory, saveProductType, saveDivision, saveOrg, saveParams, saveShift, saveStore } from "./actions";
import { Paged } from "@/components/Paged";
import { LETTERHEAD_DEFAULT } from "@/lib/letterhead";

export const metadata = { title: "Pengaturan" };

export default async function PengaturanPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const user = await requirePerm("settings.manage", "users.manage", "telegram.manage", "audit.view");
  if (!user.can("settings.manage")) redirect(user.can("users.manage") ? "/pengaturan/pengguna" : user.can("telegram.manage") ? "/pengaturan/telegram" : "/pengaturan/audit");
  const { tab = "organisasi" } = await searchParams;
  const [org, stores, divisions, shifts, banks, cats, cashAcc, catAcc, settings, locations, itemCats, catUse] = await Promise.all([
    prisma.organization.findFirst(),
    prisma.store.findMany({ orderBy: { code: "asc" } }),
    prisma.division.findMany({ orderBy: { code: "asc" } }),
    prisma.shift.findMany({ orderBy: { code: "asc" } }),
    prisma.bankAccount.findMany({ include: { coaAccount: true }, orderBy: { code: "asc" } }),
    prisma.txCategory.findMany({ include: { coaAccount: true }, orderBy: [{ direction: "asc" }, { name: "asc" }] }),
    prisma.coaAccount.findMany({ where: { isCash: true }, orderBy: { code: "asc" } }),
    prisma.coaAccount.findMany({ where: { isCash: false, active: true }, orderBy: { code: "asc" } }),
    prisma.setting.findMany(),
    prisma.location.findMany({ orderBy: { code: "asc" } }),
    prisma.itemCategory.findMany({ orderBy: [{ type: "asc" }, { sortOrder: "asc" }, { name: "asc" }] }),
    prisma.item.groupBy({ by: ["type", "category"], _count: true }),
  ]);
  const [ptypes, ptypeUse] = tab === "tipe-produk" ? await Promise.all([prisma.productTypeOption.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }), prisma.product.groupBy({ by: ["type"], _count: true })]) : [[], []];
  const s = (k: string) => settings.find((x) => x.key === k)?.value ?? "";
  const links = (
    <>
      {user.can("users.manage") && <Link href="/pengaturan/pengguna" className="btn-secondary">Pengguna & hak akses</Link>}
      {user.can("telegram.manage") && <Link href="/pengaturan/telegram" className="btn-secondary">Telegram & Hermes</Link>}
      {user.can("audit.view") && <Link href="/pengaturan/audit" className="btn-secondary">Audit trail</Link>}
      <Link href="/pengaturan/mode" className="btn-secondary">Mode sederhana</Link>
      <Link href="/pengaturan/sistem" className="btn-secondary">Sistem</Link>
    </>
  );
  const T = [
    { key: "organisasi", label: "Organisasi & toko" },
    { key: "divisi", label: "Divisi" },
    { key: "shift", label: "Shift" },
    { key: "rekening", label: "Rekening" },
    { key: "kategori", label: "Kategori transaksi" },
    { key: "kategori-produk", label: "Kategori produk" },
    { key: "tipe-produk", label: "Tipe produk" },
    { key: "parameter", label: "Parameter operasional" },
  ].map((t) => ({ ...t, href: `?tab=${t.key}` }));

  const storeForm = (x?: (typeof stores)[number]) => (
    <ModalForm action={saveStore} className="space-y-3">{x && <input type="hidden" name="id" value={x.id} />}<AutoCode value={x?.code} example="MG" hint="Inisial nama toko" /><Field label="Nama"><input name="name" defaultValue={x?.name} className="input" required /></Field>{x && <label className="flex gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={x.active} /> Aktif</label>}<Submit>Simpan</Submit></ModalForm>
  );
  const divForm = (x?: (typeof divisions)[number]) => (
    <ModalForm action={saveDivision} className="space-y-3">{x && <input type="hidden" name="id" value={x.id} />}<AutoCode value={x?.code} example="CTK" hint="Singkatan nama divisi, dipakai sebagai awalan kode karyawan" /><Field label="Nama"><input name="name" defaultValue={x?.name} className="input" required /></Field>{x && <label className="flex gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={x.active} /> Aktif</label>}<Submit>Simpan</Submit></ModalForm>
  );
  const shiftForm = (x?: (typeof shifts)[number]) => (
    <ModalForm action={saveShift} className="grid grid-cols-2 gap-3">{x && <input type="hidden" name="id" value={x.id} />}<AutoCode value={x?.code} example="S3" hint="Nomor shift berikutnya" /><Field label="Nama"><input name="name" defaultValue={x?.name} className="input" required /></Field><Field label="Mulai"><input type="time" name="startTime" defaultValue={x?.startTime} className="input" required /></Field><Field label="Selesai"><input type="time" name="endTime" defaultValue={x?.endTime} className="input" required /></Field><Field label="Toleransi (menit)"><input name="toleranceMinutes" defaultValue={x?.toleranceMinutes ?? 10} inputMode="numeric" className="input" /></Field>{x && <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={x.active} /> Aktif</label>}<div className="col-span-2"><Submit>Simpan</Submit></div></ModalForm>
  );
  const bankForm = (x?: (typeof banks)[number]) => (
    <ModalForm action={saveBank} className="space-y-3">{x && <input type="hidden" name="id" value={x.id} />}<AutoCode value={x?.code} example="SEABANK" hint="Dari nama rekening, dipakai bot keuangan" /><Field label="Nama"><input name="name" defaultValue={x?.name} className="input" required /></Field><Field label="Akun COA (kas/bank)"><select name="coaAccountId" defaultValue={x?.coaAccountId} className="input">{cashAcc.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select></Field><Field label="Alias untuk ekstraksi (pisahkan koma)"><input name="aliases" defaultValue={x?.aliases} className="input" /></Field><label className="flex gap-2 text-sm"><input type="checkbox" name="marketplace" defaultChecked={x?.marketplace} /> <span>Saldo penjual marketplace (Shopee/TikTok)<span className="block text-xs text-slate-500">Withdraw dari rekening ini otomatis dicatat juga sebagai pemasukan penjualan</span></span></label>{x && <label className="flex gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={x.active} /> Aktif</label>}<Submit>Simpan</Submit></ModalForm>
  );
  const catForm = (x?: (typeof cats)[number]) => (
    <ModalForm action={saveCategory} className="space-y-3">{x && <input type="hidden" name="id" value={x.id} />}<Field label="Nama"><input name="name" defaultValue={x?.name} className="input" required /></Field><Field label="Jenis"><select name="direction" defaultValue={x?.direction} className="input"><option value="MASUK">Pemasukan</option><option value="KELUAR">Pengeluaran</option></select></Field><Field label="Akun COA"><select name="coaAccountId" defaultValue={x?.coaAccountId} className="input">{catAcc.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select></Field><Field label="Kata kunci rekomendasi (pisahkan koma)"><input name="keywords" defaultValue={x?.keywords} className="input" /></Field>{x && <label className="flex gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={x.active} /> Aktif</label>}<Submit>Simpan</Submit></ModalForm>
  );
  const TYPE_LABEL = { BARANG_JADI: "Produk jadi", BARANG_DALAM_PROSES: "Barang setengah jadi", BAHAN_BAKU: "Bahan baku" } as const;
  const itemCatForm = (x?: (typeof itemCats)[number]) => (
    <ModalForm action={saveItemCategory} className="grid grid-cols-2 gap-3">
      {x && <input type="hidden" name="id" value={x.id} />}
      <Field label="Jenis" className="col-span-2"><select name="type" defaultValue={x?.type ?? "BARANG_JADI"} className="input">{Object.entries(TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
      <Field label="Nama kategori" className="col-span-2"><input name="name" defaultValue={x?.name} className="input" required placeholder="cth: Mainan Edukasi" /></Field>
      <Field label="Awalan kode" hint="2–4 huruf. Kode item baru: MG-001, MG-002"><input name="prefix" defaultValue={x?.prefix} className="input uppercase" required maxLength={4} placeholder="ME" data-raw /></Field>
      <Field label="Urutan" hint="Kecil tampil lebih dulu; teratas jadi pilihan awal"><input name="sortOrder" defaultValue={x?.sortOrder ?? ""} placeholder="paling bawah" inputMode="numeric" className="input" /></Field>
      {x && <label className="col-span-2 flex gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={x.active} /> Aktif (nonaktif = tidak muncul di pilihan, item lama tetap)</label>}
      <p className="col-span-2 text-xs text-slate-500">Ganti nama ikut memperbarui item & produk yang memakai kategori ini. Mengganti awalan hanya berlaku untuk item baru.</p>
      <div className="col-span-2"><Submit>Simpan</Submit></div>
    </ModalForm>
  );
  const ptypeForm = (x?: (typeof ptypes)[number]) => (
    <ModalForm action={saveProductType} className="grid grid-cols-2 gap-3">
      {x && <input type="hidden" name="code" value={x.code} />}
      <Field label="Nama tipe" className="col-span-2"><input name="name" defaultValue={x?.name} className="input" required placeholder="cth: Paket 6" /></Field>
      <Field label="Isi per kemasan (pcs)" hint="Bawaan saat produk baru dibuat"><input name="packQty" defaultValue={x?.packQty ?? 1} inputMode="numeric" className="input" /></Field>
      <Field label="Urutan" hint="Kecil tampil lebih dulu"><input name="sortOrder" defaultValue={x?.sortOrder ?? ""} placeholder="paling bawah" inputMode="numeric" className="input" /></Field>
      {x && <label className="col-span-2 flex gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={x.active} /> Aktif (nonaktif = tidak muncul di pilihan, produk lama tetap)</label>}
      <div className="col-span-2"><Submit>Simpan</Submit></div>
    </ModalForm>
  );
  const used = (type: string, name: string) => catUse.find((u) => u.type === type && u.category === name)?._count ?? 0;
  const add: Record<string, React.ReactNode> = {
    "tipe-produk": <Modal trigger="+ Tipe produk" title="Tipe produk baru">{ptypeForm()}</Modal>,
    "kategori-produk": <Modal trigger="+ Kategori produk" title="Kategori produk baru">{itemCatForm()}</Modal>,
    organisasi: <Modal trigger="+ Toko" title="Toko baru">{storeForm()}</Modal>,
    divisi: <Modal trigger="+ Divisi" title="Divisi baru">{divForm()}</Modal>,
    shift: <Modal trigger="+ Shift" title="Shift baru">{shiftForm()}</Modal>,
    rekening: <Modal trigger="+ Rekening" title="Rekening baru">{bankForm()}</Modal>,
    kategori: <Modal trigger="+ Kategori" title="Kategori baru">{catForm()}</Modal>,
  };
  const edit = (node: React.ReactNode, title: string) => <Modal trigger="Ubah" triggerClass="btn-secondary btn-sm" title={title}>{node}</Modal>;
  const active = (a: boolean) => (a ? <Badge tone="green">Aktif</Badge> : <Badge>Nonaktif</Badge>);
  return (
    <div className="space-y-4">
      <PageHeader title="Pengaturan" subtitle="Organisasi, toko, divisi, shift, rekening, kategori, dan parameter operasional" actions={links} />
      <Tabs current={tab} tabs={T} />
      {add[tab] && <div className="flex justify-end">{add[tab]}</div>}
      {tab === "organisasi" && (
        <div className="grid gap-5 lg:grid-cols-2">
          <Card title="Organisasi" actions={<Modal trigger="Ubah" triggerClass="btn-secondary btn-sm" title="Ubah organisasi"><ModalForm action={saveOrg} className="space-y-3"><Field label="Nama organisasi"><input name="name" defaultValue={org?.name} className="input" /></Field><Submit>Simpan</Submit></ModalForm></Modal>}>
            <p className="font-medium text-slate-900">{org?.name ?? "—"}</p>
            <p className="mt-1 text-xs text-slate-500">Mata uang: IDR (tetap) · Zona waktu: Asia/Jakarta (WIB, tetap)</p>
          </Card>
          <Card title="Toko"><Paged><table className="tbl"><tbody>{stores.map((x) => <tr key={x.id}><td className="font-mono text-xs">{x.code}</td><td>{x.name}</td><td>{active(x.active)}</td><td>{edit(storeForm(x), "Ubah toko")}</td></tr>)}</tbody></table></Paged></Card>
        </div>
      )}
      {tab === "divisi" && <div className="table-wrap"><Paged><table className="tbl"><thead><tr><th>Kode</th><th>Nama</th><th>Status</th><th /></tr></thead><tbody>{divisions.map((x) => <tr key={x.id}><td className="font-mono text-xs">{x.code}</td><td>{x.name}</td><td>{active(x.active)}</td><td>{edit(divForm(x), "Ubah divisi")}</td></tr>)}</tbody></table></Paged></div>}
      {tab === "shift" && <div className="table-wrap"><Paged><table className="tbl"><thead><tr><th>Kode</th><th>Nama</th><th>Jam</th><th>Toleransi</th><th>Status</th><th /></tr></thead><tbody>{shifts.map((x) => <tr key={x.id}><td className="font-mono text-xs">{x.code}</td><td>{x.name}</td><td>{x.startTime}–{x.endTime} WIB</td><td>{x.toleranceMinutes} menit</td><td>{active(x.active)}</td><td>{edit(shiftForm(x), "Ubah shift")}</td></tr>)}</tbody></table></Paged></div>}
      {tab === "rekening" && <div className="table-wrap"><Paged><table className="tbl"><thead><tr><th>Kode</th><th>Nama</th><th>Akun COA</th><th>Alias</th><th>Status</th><th /></tr></thead><tbody>{banks.map((x) => <tr key={x.id}><td className="font-mono text-xs">{x.code}</td><td>{x.name}</td><td>{x.coaAccount.code} {x.coaAccount.name}</td><td className="text-xs">{x.aliases}</td><td>{active(x.active)}</td><td>{edit(bankForm(x), "Ubah rekening")}</td></tr>)}</tbody></table></Paged></div>}
      {tab === "kategori" && <div className="table-wrap"><Paged><table className="tbl"><thead><tr><th>Nama</th><th>Jenis</th><th>Akun COA</th><th>Kata kunci</th><th>Status</th><th /></tr></thead><tbody>{cats.map((x) => <tr key={x.id}><td>{x.name}</td><td><Badge tone={x.direction === "MASUK" ? "green" : "red"}>{x.direction}</Badge></td><td>{x.coaAccount.code} {x.coaAccount.name}</td><td className="min-w-[10rem] max-w-xs !whitespace-normal break-words text-xs">{x.keywords}</td><td>{active(x.active)}</td><td>{edit(catForm(x), "Ubah kategori")}</td></tr>)}</tbody></table></Paged></div>}
      {tab === "kategori-produk" && (
        <div className="space-y-4">
          <p className="text-sm text-slate-500">Kategori dipakai di form Produk jadi dan Master stok, dan menentukan awalan kode otomatis.</p>
          {(Object.keys(TYPE_LABEL) as (keyof typeof TYPE_LABEL)[]).map((t) => (
            <Card key={t} title={TYPE_LABEL[t]}>
              <div className="table-wrap"><table className="tbl"><thead><tr><th>Nama</th><th>Awalan kode</th><th className="num">Dipakai</th><th>Status</th><th /></tr></thead>
                <tbody>{itemCats.filter((c) => c.type === t).map((x) => <tr key={x.id}><td>{x.name}</td><td className="font-mono text-xs">{x.prefix}-001</td><td className="num">{used(t, x.name)} item</td><td>{active(x.active)}</td><td>{edit(itemCatForm(x), "Ubah kategori produk")}</td></tr>)}</tbody>
              </table></div>
            </Card>
          ))}
        </div>
      )}
      {tab === "tipe-produk" && (
        <div className="space-y-3">
          <p className="text-sm text-slate-500">Pilihan kolom Tipe di form Master Produk Jadi. Kode dibuat otomatis dari nama.</p>
          <div className="table-wrap"><Paged><table className="tbl"><thead><tr><th>Nama</th><th className="num">Isi/kemasan</th><th className="num">Dipakai</th><th>Status</th><th /></tr></thead>
            <tbody>{ptypes.map((x) => <tr key={x.code}><td>{x.name}</td><td className="num">{x.packQty} pcs</td><td className="num">{ptypeUse.find((u) => u.type === x.code)?._count ?? 0} produk</td><td>{active(x.active)}</td><td>{edit(ptypeForm(x), "Ubah tipe produk")}</td></tr>)}</tbody>
          </table></Paged></div>
        </div>
      )}
      {tab === "parameter" && (
        <Card title="Parameter operasional" actions={
          <Modal trigger="Ubah parameter" triggerClass="btn-primary btn-sm" title="Ubah parameter operasional" wide>
          <ModalForm action={saveParams} className="grid gap-3 sm:grid-cols-2">
            <Field label="Toko default transaksi"><select name="default_store_id" defaultValue={s("default_store_id")} className="input">{stores.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
            <Field label="Lokasi bahan baku (konsumsi produksi)"><select name="loc_raw" defaultValue={s("loc_raw")} className="input">{locations.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
            <Field label="Lokasi barang dalam proses"><select name="loc_wip" defaultValue={s("loc_wip")} className="input">{locations.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
            <Field label="Lokasi barang jadi (hasil produksi)"><select name="loc_finished" defaultValue={s("loc_finished")} className="input">{locations.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
            <Field label="Potongan keterlambatan per menit (IDR)"><input name="late_deduction_per_minute" defaultValue={s("late_deduction_per_minute")} inputMode="numeric" className="input" /></Field>
            <Field label="Gajian H+ berapa hari setelah siklus selesai"><input name="payday_offset_days" defaultValue={s("payday_offset_days") || "7"} inputMode="numeric" className="input" /></Field>
            <Field label="Jatah libur per minggu (hari)" hint="Dipakai Cek Konsistensi (peringatan Alpa). Potongan gaji memakai status Alpa final"><input name="weekly_off_quota" defaultValue={s("weekly_off_quota") || "1"} inputMode="numeric" className="input" /></Field>
            <Field label="Hari kerja per bulan" hint="Estimasi overhead gaji harian. Potongan Alpa gaji bulanan selalu Gaji Pokok ÷ 30"><input name="monthly_workdays" defaultValue={s("monthly_workdays") || "26"} inputMode="numeric" className="input" /></Field>
            <Field label="Tanggal bayar tunjangan bawaan" hint="Untuk tunjangan baru; tiap tunjangan bisa punya tanggal sendiri di form Karyawan"><input name="allowance_payday" defaultValue={s("allowance_payday") || "15"} inputMode="numeric" className="input" /></Field>
            <Field label="BPJS Ketenagakerjaan per karyawan / bulan (Rp)" hint="Nominal bawaan; dibayar perusahaan, tampil di slip gaji (tidak memotong gaji)"><input name="bpjs_tk_amount" defaultValue={s("bpjs_tk_amount") || "28400"} inputMode="numeric" className="input" /></Field>
            <Field label="Tanggal go-live aplikasi" hint="Absen sebelum tanggal ini tidak dihitung: gaji siklus pertama dibayar penuh"><input type="date" name="go_live_date" defaultValue={s("go_live_date")} className="input" /></Field>
            <Field label="Gaji hanya dari absensi tervalidasi"><select name="payroll_require_validated" defaultValue={s("payroll_require_validated") || "true"} className="input"><option value="true">Ya</option><option value="false">Tidak</option></select></Field>
            <Field label="Tutup buku otomatis (09.00 WIB)"><select name="auto_close_enabled" defaultValue={s("auto_close_enabled") || "true"} className="input"><option value="true">Aktif</option><option value="false">Nonaktif</option></select></Field>
            <Field label="Tanggal tutup buku bulan lalu" hint="1–28. Beri jeda agar bukti akhir bulan yang terlambat masih bisa dibukukan"><input type="number" inputMode="numeric" min={1} max={28} name="auto_close_day" defaultValue={s("auto_close_day") || "10"} className="input" /></Field>
            <Field label="Retur: durasi maks video unboxing (menit)" hint="1–15; perekaman berhenti otomatis"><input type="number" min={1} max={15} name="retur_video_maks_menit" defaultValue={s("retur_video_maks_menit") || "10"} inputMode="numeric" className="input" /></Field>
            <Field label="Retur: hapus video … hari setelah Selesai" hint="Thumbnail, potongan gambar & data retur tetap tersimpan"><input type="number" min={7} max={365} name="retur_video_hapus_hari" defaultValue={s("retur_video_hapus_hari") || "60"} inputMode="numeric" className="input" /></Field>
            <Field label="Retur: dianggap menggantung setelah (hari)" hint="Muncul di Cek konsistensi"><input type="number" min={3} max={90} name="retur_menggantung_hari" defaultValue={s("retur_menggantung_hari") || "14"} inputMode="numeric" className="input" /></Field>
            <Field label="Peringatan disk server bila sisa di bawah (%)" hint="Dikirim ke Owner lewat bot & tampil di lonceng"><input type="number" min={5} max={50} name="disk_peringatan_persen" defaultValue={s("disk_peringatan_persen") || "15"} inputMode="numeric" className="input" /></Field>
            <Field label="Kop surat: alamat perusahaan"><input name="company_address" defaultValue={s("company_address")} placeholder={LETTERHEAD_DEFAULT.address} className="input" /></Field>
            <Field label="Kop surat: slogan"><input name="company_tagline" defaultValue={s("company_tagline")} placeholder={LETTERHEAD_DEFAULT.tagline} className="input" /></Field>
            <Field label="Kop surat: no. WhatsApp"><input name="company_phone" defaultValue={s("company_phone")} placeholder={LETTERHEAD_DEFAULT.phone} inputMode="tel" className="input" /></Field>
            <Field label="Kota tanda tangan dokumen"><input name="company_city" defaultValue={s("company_city")} placeholder={LETTERHEAD_DEFAULT.city} className="input" /></Field>
            <Field label="Checklist laporan shift (satu per baris)" className="sm:col-span-2"><textarea name="report_checklist" rows={5} defaultValue={s("report_checklist") || "Area kerja bersih & rapi\nPeralatan/cetakan dicek\nBahan cukup untuk shift berikutnya\nHasil sudah dihitung ulang\nReject dipisahkan & dicatat"} className="input" /></Field>
            <div className="sm:col-span-2"><Submit>Simpan parameter</Submit></div>
          </ModalForm>
          </Modal>
        }>
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            {[
              ["Toko default transaksi", stores.find((x) => x.id === s("default_store_id"))?.name],
              ["Lokasi bahan baku", locations.find((x) => x.id === s("loc_raw"))?.name],
              ["Lokasi barang dalam proses", locations.find((x) => x.id === s("loc_wip"))?.name],
              ["Lokasi barang jadi", locations.find((x) => x.id === s("loc_finished"))?.name],
              ["Potongan terlambat per menit", s("late_deduction_per_minute") ? `Rp ${Number(s("late_deduction_per_minute")).toLocaleString("id-ID")}` : undefined],
              ["Gajian setelah siklus", `H+${s("payday_offset_days") || "7"}`],
              ["Jatah libur per minggu", `${s("weekly_off_quota") || "1"} hari`],
              ["Hari kerja per bulan", s("monthly_workdays") || "26"],
              ["Gaji hanya dari absensi tervalidasi", (s("payroll_require_validated") || "true") === "true" ? "Ya" : "Tidak"],
              ["Tutup buku otomatis", (s("auto_close_enabled") || "true") === "true" ? `Aktif, tiap tanggal ${s("auto_close_day") || "10"} untuk bulan lalu` : "Nonaktif"],
              ["Kop surat: alamat", s("company_address") || LETTERHEAD_DEFAULT.address],
              ["Kop surat: slogan", s("company_tagline") || LETTERHEAD_DEFAULT.tagline],
              ["Kop surat: WhatsApp", s("company_phone") || LETTERHEAD_DEFAULT.phone],
              ["Kota tanda tangan", s("company_city") || LETTERHEAD_DEFAULT.city],
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between gap-3 border-b border-slate-100 py-1.5"><dt className="text-slate-500">{k}</dt><dd className="text-right font-medium text-slate-800">{v || "—"}</dd></div>
            ))}
          </dl>
        </Card>
      )}
    </div>
  );
}
