import { notFound } from "next/navigation";
import { pendingDeliveries } from "@/lib/purchaseReceive";
import { requirePerm } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { fmtDateTime, fmtDay } from "@/lib/time";
import { STAGE_LABEL, locationSettings, qtyAt } from "@/lib/stock";
import { divisionLocationId, isKering } from "@/lib/ambilStok";
import { flowLines, isTemplate, plannedFlow, toEntries, type StockCountRow, type WorkData } from "@/lib/shiftReport";
import { refreshDraftChecklists } from "@/lib/shiftReportChecklist";
import { boronganLines } from "@/lib/shiftReportBorongan";
import { withCurrentLimits } from "@/lib/shiftReportStock";
import { flowEnabled } from "@/lib/shiftReportFlow";
import { REJECT_STAGE_LABEL, stageOfTemplate } from "@/lib/rejectShared";
import { storedRejects } from "@/lib/productionReject";
import { computeShiftBalance } from "@/lib/shiftBalance";
import { lpgTotalAset, previousLpg, storedLpg } from "@/lib/lpg";
import { usageCheck } from "@/lib/usageStandard";
import { isSampleTemplate, storedSamples, SAMPLE_PLATFORMS } from "@/lib/affiliateSample";
import { ambilRecapLines } from "@/lib/ambilStok";
import { RESULT_TITLE, resultCountStatus, resultItems, resultValues, singlePackItemIds } from "@/lib/shiftResultCount";
import { resultPlaces } from "@/lib/resultCountGroups";
import { divisionPendingReturns } from "@/lib/borongan";
import { confirmReturnForReport } from "../actions";
import Link from "next/link";
import { Suspense } from "react";
import { canFollowUp, canSeeDivision, reportDivision } from "@/lib/reportScope";
import { ModalForm } from "@/components/ModalForm";
import { moveReport, saveFollowUp } from "../actions";
import { Badge, Card, PageHeader } from "@/components/ui";
import { ActionForm, Submit } from "@/components/ActionForm";
import { DownloadJpg } from "@/components/DownloadJpg";
import { Modal } from "@/components/Modal";
import { ClearQuery } from "@/components/ClearQuery";
import { ReportForm, ReceiptSection } from "./ReportForm";
import { reportReopenKey } from "@/lib/reopen";
import { boronganScope } from "@/lib/borongan";
import { receiptItems, receiptReportLines } from "@/lib/boronganReceipt";
import { ReportSheet } from "./ReportSheet";
import { reportCatalogs } from "@/lib/productFamily";
import { mostStockedVariant } from "@/lib/shiftReportFlow";
import { letterhead } from "@/lib/letterhead";
import { HARVEST_MANAGERS, isHarvestWork, netOfHarvest, reportHarvests } from "@/lib/shiftHarvest";
import { HarvestPanel } from "./HarvestPanel";

export const metadata = { title: "Laporan Penutup Shift" };

export default async function ReportDetail({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ isi?: string; masuk?: string; terima?: string; jpg?: string; panen?: string }> }) {
  const user = await requirePerm("report.view");
  const { id } = await params;
  const { isi, masuk, terima, jpg, panen } = await searchParams;
  // Draf mengikuti checklist divisi terbaru sebelum ditampilkan (laporan terkirim tidak diubah)
  await refreshDraftChecklists({ id });
  const r = await prisma.shiftReport.findUnique({ where: { id }, include: { shift: true, division: true, sends: { orderBy: { sentAt: "desc" } } } });
  if (!r) notFound();
  // Karyawan hanya boleh membuka laporan divisinya sendiri (ditegakkan di server)
  if (!canSeeDivision(user, r.divisionId)) notFound();
  const template = isTemplate(r.division.reportTemplate) ? r.division.reportTemplate : null;
  const [entries, people] = await Promise.all([
    template ? Promise.resolve([]) : prisma.productionEntry.groupBy({ by: ["stage"], where: { date: r.date, shiftId: r.shiftId, divisionId: r.divisionId }, _sum: { qtyGood: true, qtyReject: true } }),
    // Baris hasil per karyawan: yang absen hadir/terlambat di divisi & shift laporan ini (PIC bisa menambah nama manual)
    prisma.attendance.findMany({ where: { date: r.date, shiftId: r.shiftId, status: { in: ["HADIR", "TERLAMBAT"] }, employee: { divisionId: r.divisionId } }, orderBy: { employee: { name: "asc" } }, select: { employee: { select: { name: true } } } }).then((a) => a.map((x) => x.employee)),
  ]);
  const checklist = toEntries(r.checklist);
  const catalogs = await reportCatalogs(template);
  const saved = r.stockCount as StockCountRow[];
  // Saat diisi: daftar bahan mengikuti master bahan baku divisi terkini (hitungan yang sudah ada dipertahankan)
  const items = await prisma.item.findMany({ where: { divisionId: r.divisionId, active: true, type: "BAHAN_BAKU" }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] });
  const editStock: StockCountRow[] = items.map((i) => ({ itemId: i.id, name: i.name, unit: i.unit, limit: Number(i.minStock), qty: saved.find((x) => x.itemId === i.id)?.qty ?? null }));
  const stock = await withCurrentLimits(saved);
  const work = r.work as WorkData;
  // Anggota divisi tidak bisa mengubah laporan yang sudah terkirim (Supervisor/Admin/Owner tetap bisa)
  const locked = r.status !== "DRAFT" && reportDivision(user) !== null;
  const canEdit = user.can("report.create") && !locked;
  const day = r.date.toISOString().slice(0, 10);
  const lh = await letterhead();
  const divTasks = await prisma.pieceTask.count({ where: { divisionId: r.divisionId, active: true } });
  // "+ Setoran borongan": form setoran (#93) di popup, hanya bila divisi punya tugas borongan & user berhak
  const canSetor = (template === "ASSEMBLING" || template === "PACKING" || divTasks > 0) && (user.can("borongan.manage") || user.can("borongan.point"));
  // Anggota divisi: penerimaan total per barang; setoran per pekerja (dasar upah) khusus koordinator/pengelola
  const bScope = canSetor ? await boronganScope(prisma, user) : null;
  // Packing menerima setoran Assembling (alur kiriman); divisi lain menerima hasil tugasnya sendiri
  const canDivReceive = canSetor && (bScope?.all || bScope?.division?.id === r.divisionId) && (template === "PACKING" || (await receiptItems(r.divisionId)).length > 0);
  const [bLines, flowOn, resultStatus, receipts, pendingReturns] = await Promise.all([
    boronganLines(template, r.date, r.divisionId),
    flowEnabled(),
    resultCountStatus(r.id),
    prisma.shiftReceipt.findMany({ where: { reportId: r.id }, include: { item: true }, orderBy: { number: "asc" } }),
    divisionPendingReturns(r.divisionId),
  ]);
  // Pesanan dalam pengiriman untuk bahan divisi ini (validasi barang datang lewat barang masuk)
  // Rekomendasi barang masuk: pesanan bahan divisi yang sedang dalam perjalanan. Pesanan COD (bayar di tempat)
  // hanya untuk yang berwenang Terima barang; yang sudah dibayar boleh dipilih semua yang mengisi laporan.
  const canReceive = user.can("stock.receive");
  const [pend, bankRows] = canEdit ? await Promise.all([pendingDeliveries(prisma, items.map((i) => i.id)), prisma.bankAccount.findMany({ where: { active: true }, orderBy: { code: "asc" } })]) : [[], []];
  const orders = pend.filter((p) => canReceive || !p.cod).flatMap((p) => p.lines.filter((l) => items.some((i) => i.id === l.itemId) && Number(l.qty) - Number(l.qtyReceived) > 0.0005).map((l) => {
    const remaining = Number(l.qty) - Number(l.qtyReceived);
    return { lineId: l.id, itemId: l.itemId, remaining, cod: p.cod, vendor: p.vendor, itemName: l.item.name, unit: l.item.unit, label: `${p.number} · ${p.vendor} · sisa ${remaining.toLocaleString("id-ID")} ${l.item.unit}${p.cod ? " · COD" : ""}` };
  }));
  const banks = [...bankRows].sort((a, b) => (a.code === "KAS" ? -1 : b.code === "KAS" ? 1 : 0)).map((b) => ({ id: b.id, name: b.name }));
  const sampleNames = new Map((await prisma.item.findMany({ where: { id: { in: storedSamples(work).map((x) => x.itemId) } }, select: { id: true, name: true } })).map((i) => [i.id, i.name]));
  const sampleStores = isSampleTemplate(template) || storedSamples(work).length ? await prisma.store.findMany({ where: { active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }) : [];
  const sampleLines = storedSamples(work).length ? ["SAMPLE AFFILIATOR (tidak dihitung resi penjualan)", ...storedSamples(work).map((x) => `${sampleNames.get(x.itemId) ?? "Produk"} × ${x.qty} → ${SAMPLE_PLATFORMS[x.platform] ?? x.platform} · ${sampleStores.find((t) => t.id === x.storeId)?.name ?? "toko"}`)] : [];
  const extraLines = [...bLines, ...(await receiptReportLines(r.divisionId, r.date)), ...sampleLines, ...(await ambilRecapLines(r.id))];
  const [rItems, rv] = await Promise.all([resultItems(r.divisionId), resultValues(work, r.division.reportTemplate)]);
  // Tahap "Stok jadi": hanya barang milik divisi ini, dikelompokkan produk induk → paket → series
  const places = await resultPlaces(rItems);
  // Single Pack bertipe setengah jadi tetap DIHITUNG FISIK oleh Packing (bawaan 0 + konfirmasi "yakin habis?", bukan stok sistem)
  const spIds = template === "PACKING" ? new Set(await singlePackItemIds(prisma)) : new Set<string>();
  // Stok sistem per kolom hitung (untuk bagian "stok 0 opsional" & konfirmasi 0 yang tak tersentuh)
  const locs = await locationSettings(prisma);
  const divLoc = await divisionLocationId(prisma, r.division.reportTemplate);
  const systemQty: Record<string, number> = {};
  for (const i of rItems) {
    const loc = i.type === "BARANG_JADI" ? locs.finished : i.type === "BARANG_DALAM_PROSES" ? (divLoc && isKering(i.sku) ? divLoc : locs.wip) : null;
    if (loc) systemQty[`rc.${i.id}`] = Math.round((await qtyAt(prisma, i.id, loc)) * 1000) / 1000;
  }
  if (locs.raw) for (const row of editStock) systemQty[`s.${row.itemId}`] = Math.round((await qtyAt(prisma, row.itemId, locs.raw)) * 1000) / 1000;
  // Reject: barang setengah jadi / jadi milik divisi (hanya divisi berformat laporan)
  const rejectItems = stageOfTemplate(template) ? rItems.map((i) => ({ id: i.id, name: i.name, unit: i.unit })) : [];
  const receiptLines = receipts.map((x) => `${x.item.name}: ${Number(x.qty).toLocaleString("id-ID")} ${x.item.unit}${x.supplierName ? ` · ${x.supplierName}` : ""}${x.purchaseId ? "" : " (belum dicatat di Pembelian)"}`);
  // Panen Oven realtime: entri + Hasil Panen (sudah masuk stok); pratinjau stok hanya selisih yang belum diposting
  const harvests = template === "PRODUKSI" ? await reportHarvests(r.id) : [];
  const flow = flowOn && template ? flowLines(isHarvestWork(work) ? netOfHarvest(plannedFlow(template, work), harvests) : plannedFlow(template, work)) : [];
  const fname = `laporan-${r.division.code}-${r.shift.code}-${day}`;
  // Pratinjau JPG & Unduh JPG hanya setelah laporan dikirim (saat mengisi tidak ditampilkan)
  const sent = r.status !== "DRAFT";
  // Ringkas setoran hari ini, mis. "3 catatan · 1.200 pcs" (dari boronganLines: baris judul, per titik·tugas, total)
  const setoranRows = bLines.slice(1, -1);
  const setoranSum = setoranRows.length ? `${setoranRows.length} catatan · ${bLines[bLines.length - 1].replace(/^TOTAL SETORAN: /, "")}` : null;
  const receiptViews = receipts.map((x) => ({ id: x.id, number: x.number, itemName: x.item.name, unit: x.item.unit, qty: Number(x.qty), supplierName: x.supplierName, hasPhoto: !!x.photoPath, linked: !!x.purchaseId }));
  const materials = items.map((i) => ({ id: i.id, name: i.name, unit: i.unit }));
  // Giftbox Mix: bawaan patung ke-5 = karakter patung kering dengan stok terbanyak
  const moveShifts = reportDivision(user) === null && r.division.shiftCount > 1 ? (await prisma.shift.findMany({ where: { active: true }, orderBy: { code: "asc" }, take: r.division.shiftCount })) : [];
  const balanceRows = r.status === "DRAFT" ? [] : await computeShiftBalance(r.id).catch(() => []);
  const f3 = (n: number) => Number(n.toFixed(3)).toLocaleString("id-ID");
  const lpgProps = template === "PRODUKSI"
    ? await (async () => { const pv = await previousLpg(r.id, r.date); return { cur: storedLpg(work), prev: pv ? { penuh: pv.penuh, aktif: pv.aktif, kosong: pv.kosong } : null, total: await lpgTotalAset() }; })()
    : null;
  const usageRows = r.status === "DRAFT" ? [] : await usageCheck(r.id).catch(() => []);
  // Sample affiliator (Packing/Giftbox): semua produk jadi aktif yang bisa dikirim sebagai sample
  const sampleItems = isSampleTemplate(template) ? (await prisma.item.findMany({ where: { active: true, type: "BARANG_JADI" }, select: { id: true, name: true }, orderBy: { name: "asc" } })) : [];
  const mixDefault = template === "GIFTBOX" ? await mostStockedVariant() : null;

  return (
    <div className="space-y-5">
      <PageHeader
        title={`Laporan ${r.division.name}`}
        subtitle={`${r.shift.name} · ${fmtDay(r.date)}`}
        actions={
          <>
            {reportDivision(user) === null && user.can("report.create") && r.division.shiftCount > 1 && (
              <Modal trigger="Pindahkan ke shift lain" triggerClass="btn-secondary" title="Pindahkan laporan ke shift lain" subtitle={`${r.division.name} · ${r.shift.name} · ${fmtDay(r.date)}`}>
                <ModalForm action={moveReport} className="space-y-3">
                  <input type="hidden" name="id" value={r.id} />
                  <p className="text-sm text-slate-600">Untuk laporan yang salah shift (mis. dikirim karyawan shift lain). Stok yang sudah diposting dari laporan ini tetap bertanggal shift lama.</p>
                  <label className="block"><span className="text-xs font-medium text-slate-600">Pindah ke</span>
                    <select name="toShiftId" className="input" required defaultValue="">
                      <option value="" disabled>— pilih shift —</option>
                      {moveShifts.filter((s) => s.id !== r.shiftId).map((s) => <option key={s.id} value={s.id}>{s.name} ({s.startTime}–{s.endTime})</option>)}
                    </select>
                  </label>
                  <label className="block"><span className="text-xs font-medium text-slate-600">Bila shift tujuan sudah punya laporan</span>
                    <select name="mode" className="input" defaultValue="pindah">
                      <option value="pindah">Tolak (jangan ubah apa pun)</option>
                      <option value="tukar">Tukar: kedua laporan saling bertukar shift</option>
                    </select>
                  </label>
                  <label className="block"><span className="text-xs font-medium text-slate-600">Alasan</span><input name="reason" className="input" required minLength={3} placeholder="mis. dikirim karyawan Shift 1" /></label>
                  <Submit>Pindahkan</Submit>
                </ModalForm>
              </Modal>
            )}
            {canEdit && (
              <Modal
                full
                defaultOpen={isi === "1"}
                reopenKey={reportReopenKey(r.id)}
                trigger={r.status === "DRAFT" ? "✏️ Lanjutkan isi laporan" : "✏️ Ubah laporan"}
                title={`Laporan ${r.division.name}`}
                subtitle={`${r.shift.name} · ${fmtDay(r.date)}`}
              >
                <ReportForm
                  id={r.id}
                  template={template}
                  picName={user.username}
                  work={work}
                  checklist={checklist}
                  stock={editStock}
                  people={people.map((p) => p.name)}
                  complaints={r.complaints ?? ""}
                  followUp={r.followUp ?? ""}
                  followUpStatus={r.followUpStatus}
                  receipts={receiptViews}
                  materials={materials}
                  orders={orders}
                  banks={banks}
                  applied={r.stockApplied}
                  resultTitle={rItems.length ? RESULT_TITLE : null}
                  catalogs={catalogs}
                  mixDefault={mixDefault}
                  systemQty={systemQty}
                  jadiKeys={rItems.filter((i) => i.type === "BARANG_JADI" || spIds.has(i.id)).map((i) => i.id)}
                  resultCount={[...rItems].sort((a, b) => (places.get(a.id)?.order ?? 0) - (places.get(b.id)?.order ?? 0)).map((i) => { const pl = places.get(i.id); return { key: i.id, label: i.name, unit: i.unit, qty: rv[i.id] ?? null, limit: Number(i.minStock), group: pl?.group, sub: pl?.sub, col: pl?.col }; })}
                  flow={flowOn && template ? flow : null}
                  sent={r.workPostedVersion > 0 || r.status !== "DRAFT"}
                  rejectItems={rejectItems}
                  rejects={storedRejects(r.work)}
                  rejectStageLabel={stageOfTemplate(template) ? REJECT_STAGE_LABEL[stageOfTemplate(template)!] : null}
                  lpg={lpgProps}
                  sampleItems={sampleItems}
                  sampleStores={sampleStores}
                  samples={storedSamples(work)}
                  autoGrids={isHarvestWork(work) ? ["panen", "reject"] : []}
                />
              </Modal>
            )}
            {canEdit && canDivReceive && (
              // Alur kiriman: setoran diterima per pengambilan (AMB) di Borongan › Kiriman; setoran per pekerja tidak lagi dicatat di sini
              <Link href="/borongan?tab=kiriman" className="btn-secondary">Terima setoran borongan</Link>
            )}
            {canEdit && (
              <Modal trigger={`+ Barang masuk${receipts.length ? ` (${receipts.length})` : ""}`} triggerClass="btn-secondary" title="Barang masuk hari ini" subtitle={`${r.division.name} · ${r.shift.name} · ${fmtDay(r.date)}`} defaultOpen={masuk === "1"} wide>
                {materials.length > 0 ? (
                  <ReceiptSection id={r.id} receipts={receiptViews} materials={materials} applied={r.stockApplied} orders={orders} banks={banks} />
                ) : (
                  <p className="text-sm text-slate-600">{r.division.name} belum punya daftar bahan baku. Minta Admin mengisi bahan divisi di Laporan Shift › Bahan & checklist divisi.</p>
                )}
              </Modal>
            )}

          </>
        }
      />
      {canEdit && (
        <div className="space-y-4">
          <Suspense fallback={null}><ClearQuery param="isi" /><ClearQuery param="masuk" /><ClearQuery param="terima" /><ClearQuery param="panen" /></Suspense>

          {pendingReturns.length > 0 && (
            <div className="card p-4 text-sm">
              <h3 className="mb-1 font-semibold text-slate-800">Kiriman hasil borongan menunggu diterima</h3>
              <p className="mb-2 text-xs text-slate-500">Hitung barangnya, lalu tekan Terima SEBELUM menghitung stok akhir agar tidak dobel.</p>
              <ul className="divide-y divide-slate-100">
                {pendingReturns.map((h) => (
                  <li key={h.id} className="flex flex-wrap items-start justify-between gap-2 py-2">
                    <div><b>{h.point.name}</b> · {fmtDay(h.date)}{h.driver && ` · driver ${h.driver.name}`}<ul className="text-xs text-slate-600">{h.lines.map((l) => <li key={l.id}>{l.item.name}: {Number(l.qty).toLocaleString("id-ID")} {l.item.unit}</li>)}</ul></div>
                    <ActionForm action={confirmReturnForReport} confirm="Barang sudah diterima lengkap?"><input type="hidden" name="id" value={h.id} /><input type="hidden" name="reportId" value={r.id} /><Submit className="btn-success btn-sm" pendingText="…">Terima</Submit></ActionForm>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {template === "PRODUKSI" && (
        <HarvestPanel reportId={r.id} entries={harvests} canAdd={user.can("report.harvest") && !locked && r.status === "DRAFT"} sent={r.status !== "DRAFT"} userId={user.id} manager={user.can("report.harvest") && HARVEST_MANAGERS.includes(user.role)} defaultOpen={panen === "1" && r.status === "DRAFT"} />
      )}
      {locked && isi === "1" && (
        <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">✓ Laporan shift ini sudah terkirim, jadi tidak bisa diubah lagi. Bila ada yang salah, minta Supervisor/Admin mengubahnya.</p>
      )}
      {!sent ? (
        <div className="card p-5 text-sm">
          <div className="flex flex-wrap items-center gap-2"><Badge tone="amber">Draf</Badge><span className="text-slate-500">Dibuat oleh {r.createdBy} · PIC diisi otomatis dari akun yang mengirim</span></div>
          <p className="mt-3 text-slate-600">Laporan belum dikirim. Lanjutkan mengisi lewat tombol <b>Lanjutkan isi laporan</b>, lalu tekan <b>Kirim laporan</b> di langkah terakhir. Pratinjau & JPG laporan muncul setelah terkirim.</p>
          <ul className="mt-3 grid gap-1 text-slate-600 sm:grid-cols-3">
            <li>Checklist: <b>{checklist.filter((c) => (c.photo ? !!c.photoPath : c.done)).length}/{checklist.length}</b></li>
            <li>Barang masuk: <b>{receipts.length}</b></li>
            {setoranSum && <li>Setoran borongan: <b>{setoranSum}</b></li>}
            <li>Stok akhir terisi: <b>{saved.filter((x) => x.qty != null).length}/{editStock.length}</b></li>
          </ul>
        </div>
      ) : (
        <div className="space-y-4">
          <Suspense fallback={null}><ClearQuery param="jpg" /></Suspense>
          <div className="card mx-auto max-w-3xl p-5 text-sm">
            <div className="flex flex-wrap items-center gap-2"><Badge tone={r.status === "TERKIRIM" ? "green" : "purple"}>{r.status === "TERKIRIM" ? "Terkirim" : "Direvisi"}</Badge><span className="text-slate-500">PIC {r.picName ?? r.createdBy}</span></div>
            <ul className="mt-3 grid gap-1 text-slate-600 sm:grid-cols-3">
              <li>Nilai checklist: <b>{checklist.length ? Math.round((checklist.filter((c) => (c.photo ? !!c.photoPath : c.done)).length / checklist.length) * 100) : 100}</b></li>
              <li>Barang masuk: <b>{receipts.length}</b></li>
              <li>Stok akhir: <b>{saved.filter((x) => x.qty != null).length}/{saved.length}</b></li>
            </ul>
            {r.complaints && (
              <div className={`mt-3 rounded-lg p-3 ${r.followUpStatus === "SELESAI" ? "bg-slate-50" : "bg-rose-50"}`}>
                <p className="font-medium text-slate-800">Kendala: <span className="font-normal">{r.complaints}</span></p>
                <p className="mt-1 text-xs text-slate-600">Tindak lanjut: {r.followUp || "—"} · <b>{r.followUpStatus === "SELESAI" ? "Selesai" : r.followUpStatus === "PROSES" ? "Proses" : "Belum"}</b></p>
                {canFollowUp(user) && (
                  <Modal trigger="Tindak lanjuti" triggerClass="btn-secondary btn-sm mt-2" title="Tindak lanjut kendala" subtitle={`${r.division.name} · ${r.shift.name} · ${fmtDay(r.date)}`}>
                    <ModalForm action={saveFollowUp} className="space-y-3">
                      <input type="hidden" name="id" value={r.id} />
                      <p className="rounded-lg bg-slate-50 p-2 text-sm">Kendala: {r.complaints}</p>
                      <label className="block"><span className="label">Tindak lanjut</span><textarea name="followUp" defaultValue={r.followUp ?? ""} className="input" rows={3} required /></label>
                      <label className="block"><span className="label">Status</span>
                        <select name="followUpStatus" defaultValue={r.followUpStatus} className="input"><option value="BELUM">Belum</option><option value="PROSES">Proses</option><option value="SELESAI">Selesai</option></select>
                      </label>
                      <Submit>Simpan tindak lanjut</Submit>
                    </ModalForm>
                  </Modal>
                )}
              </div>
            )}
            <div className="mt-4"><DownloadJpg targetId="report-preview" filename={fname} autoOpen={jpg === "1"} label="🖼️ Lihat & unduh JPG" className="btn-primary" /></div>
          </div>
          <div className="hidden" aria-hidden>{/* Sumber gambar JPG; ditampilkan lewat popup pratinjau */}
            <ReportSheet
              lh={lh}
              id={r.id}
              date={day}
              division={r.division.name}
              shift={r.shift.name}
              pic={r.picName ?? r.createdBy}
              template={template}
              work={work}
              checklist={checklist}
              stock={stock}
              complaints={r.complaints}
              followUp={r.followUp}
              followUpStatus={r.followUpStatus}
              extraLines={extraLines}
              resultRows={resultStatus?.rows ?? []}
              receiptLines={receiptLines}
              target={r.division.targetPerShift}
              legacyLines={entries.map((e) => `${STAGE_LABEL[e.stage]}: ${e._sum.qtyGood ?? 0} pcs (reject ${e._sum.qtyReject ?? 0})`)}
            />
          </div>
          {r.sends.length > 0 && (
            <details className="card mx-auto max-w-3xl p-4 text-sm">
              <summary className="cursor-pointer font-medium text-slate-700">Riwayat pengiriman ({r.sends.length}) · terakhir {fmtDateTime(r.sends[0].sentAt)}</summary>
              <ul className="mt-3 space-y-2">
                {r.sends.map((s) => (
                  <li key={s.id} className="flex justify-between gap-2">
                    <span>{fmtDateTime(s.sentAt)} · {s.sentBy} <span className="text-xs text-slate-400">({s.channel})</span>{s.error && <span className="block text-xs text-rose-500">{s.error}</span>}</span>
                    <Badge tone={s.status === "TERKIRIM" ? "green" : s.status === "GAGAL" ? "red" : "amber"}>{s.status}</Badge>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      {balanceRows.length > 0 && (
        <Card title="Neraca stok shift">
          <p className="mb-2 text-xs text-slate-500">Awal + masuk − keluar = sistem; dibandingkan hitung fisik di laporan. Selisih negatif = kemungkinan hilang/bocor. Borongan (KRM/AMB) tampil otomatis.</p>
          <div className="table-wrap">
            <table className="tbl">
              <thead><tr><th>Barang</th><th className="num">Awal</th><th className="num">Masuk</th><th className="num">Borongan masuk</th><th className="num">Pakai/jual</th><th className="num">Borongan keluar</th><th className="num">Reject</th><th className="num">Sistem</th><th className="num">Fisik</th><th className="num">Selisih</th></tr></thead>
              <tbody>
                {balanceRows.map((x) => (
                  <tr key={x.itemId}>
                    <td className="!whitespace-normal">{x.name}</td>
                    <td className="num">{f3(x.opening)}</td><td className="num">{f3(x.produksi + x.masuk + x.inLain)}</td><td className="num">{f3(x.inBorongan)}</td>
                    <td className="num">{f3(x.pakai + x.jual + x.outLain)}</td><td className="num">{f3(x.outBorongan)}</td><td className="num">{f3(x.reject)}</td>
                    <td className="num font-semibold">{f3(x.systemClosing)}</td><td className="num">{x.counted == null ? "-" : f3(x.counted)}</td>
                    <td className={`num font-semibold ${x.diff == null || x.diff === 0 ? "text-slate-400" : x.diff < 0 ? "text-rose-700" : "text-emerald-700"}`}>{x.diff == null ? "-" : `${x.diff > 0 ? "+" : ""}${f3(x.diff)}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      {usageRows.length > 0 && (
        <Card title="Pemakaian vs standar">
          <p className="mb-2 text-xs text-slate-500">Standar = resep × hasil shift; aktual = awal + masuk − sisa hitung di stock opname laporan. Merah = lebih dari 15% di atas standar.</p>
          <div className="table-wrap">
            <table className="tbl">
              <thead><tr><th>Bahan</th><th className="num">Standar</th><th className="num">Aktual</th><th className="num">Selisih</th></tr></thead>
              <tbody>
                {usageRows.map((x) => (
                  <tr key={x.itemId}>
                    <td className="!whitespace-normal">{x.name}{x.over && <> <Badge tone="red">lebih</Badge></>}</td>
                    <td className="num">{Number(x.standard.toFixed(2)).toLocaleString("id-ID")} {x.unit}</td>
                    <td className="num">{Number(x.actual.toFixed(2)).toLocaleString("id-ID")}</td>
                    <td className={`num font-semibold ${x.over ? "text-rose-700" : "text-slate-500"}`}>{x.overPct == null ? "-" : `${x.overPct > 0 ? "+" : ""}${x.overPct}%`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
