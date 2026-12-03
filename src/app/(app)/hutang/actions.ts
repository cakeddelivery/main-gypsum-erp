"use server";
import { z } from "zod";
import { action, bool, int, optStr, str } from "@/lib/action";
import { prisma } from "@/lib/db";
import { catatHutang, editHutang, hapusHutang, setHutangMulai, simpanPihak, terapkanImpor, usulanDariErp } from "@/lib/hutang";
import { zField } from "@/lib/fieldError";

const PATHS = ["/hutang", "/kas"];
const owner = (role: string) => {
  if (role !== "OWNER") throw new Error("Hanya Owner yang bisa mengubah pengaturan Hutang");
};
const date = (fd: FormData, k = "date") => zField(fd, k, z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Tanggal wajib diisi"));

export const catatHutangAction = action("kas.manage", async (fd, user) => {
  const type = zField(fd, "type", z.enum(["TAMBAH", "BAYAR"])) as "TAMBAH" | "BAYAR";
  const c = await catatHutang({ date: date(fd), pihakId: str(fd, "pihakId"), type, amount: int(fd, "amount"), note: optStr(fd, "note"), dueDate: optStr(fd, "dueDate"), installment: optStr(fd, "installment"), rekeningId: optStr(fd, "rekeningId") }, user);
  return `Tercatat ${c.number}${c.kasNumber ? ` · Kas ${c.kasNumber}` : ""}`;
}, PATHS);

export const editHutangAction = action("kas.manage", async (fd, user) => {
  await editHutang(str(fd, "id"), { date: date(fd), amount: int(fd, "amount"), note: optStr(fd, "note"), dueDate: optStr(fd, "dueDate") }, user);
  return "Catatan diperbarui (tercatat di audit)";
}, PATHS);

export const hapusHutangAction = action("kas.manage", async (fd, user) => {
  await hapusHutang(str(fd, "id"), str(fd, "reason"), user);
  return "Catatan dihapus (catatan Kas tertaut ikut dihapus, tercatat di audit)";
}, PATHS);

export const simpanPihakAction = action("kas.manage", async (fd, user) => {
  owner(user.role);
  const id = optStr(fd, "id");
  await simpanPihak({ id, name: str(fd, "name"), kind: str(fd, "kind"), note: optStr(fd, "note"), active: id ? bool(fd, "active") : true, opening: fd.has("opening") && str(fd, "opening") !== "" ? int(fd, "opening") : null }, user);
  return id ? "Pihak diperbarui" : "Pihak ditambahkan";
}, PATHS);

export const setHutangMulaiAction = action("kas.manage", async (fd, user) => {
  owner(user.role);
  return `Tanggal mulai buku hutang: ${await setHutangMulai(date(fd, "mulai"), user)}`;
}, PATHS);

/** Buat pihak + saldo awal dari usulan ERP (tidak menimpa pihak yang sudah ada); Owner mengoreksi per pihak sesudahnya */
export const imporErpAction = action("kas.manage", async (_fd, user) => {
  owner(user.role);
  const rows = await usulanDariErp(prisma);
  const h = await terapkanImpor(rows, user);
  return `Impor usulan ERP: ${h.baru} pihak baru, ${h.dilewati} sudah ada (dilewati). Koreksi saldo per pihak bila perlu.`;
}, PATHS);
