"use server";
import { z } from "zod";
import { action, int, optStr, str } from "@/lib/action";
import { catatBayar, catatUpah, editBayar, editUpah, hapusBayar, hapusUpah } from "@/lib/boronganSederhana";
import { zField } from "@/lib/fieldError";

const PATHS = ["/borongan/sederhana", "/kas"];
const date = (fd: FormData, k = "date") => zField(fd, k, z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Tanggal wajib diisi"));
const optInt = (fd: FormData, k: string) => (fd.has(k) && str(fd, k) !== "" ? int(fd, k) : null);

export const catatUpahAction = action("borongan.manage", async (fd, user) => {
  const u = await catatUpah({ date: date(fd), workerId: str(fd, "workerId"), taskId: optStr(fd, "taskId"), itemName: optStr(fd, "itemName"), qty: int(fd, "qty"), workerRate: optInt(fd, "workerRate"), coordinatorRate: optInt(fd, "coordinatorRate"), driverRate: optInt(fd, "driverRate"), driverId: optStr(fd, "driverId"), note: optStr(fd, "note") }, user);
  return `Hasil tercatat ${u.number}`;
}, PATHS);

export const editUpahAction = action("borongan.manage", async (fd, user) => {
  await editUpah(str(fd, "id"), { date: date(fd), qty: int(fd, "qty"), workerRate: int(fd, "workerRate"), coordinatorRate: int(fd, "coordinatorRate"), driverRate: int(fd, "driverRate"), note: optStr(fd, "note") }, user);
  return "Hasil diperbarui (tercatat di audit)";
}, PATHS);

export const hapusUpahAction = action("borongan.manage", async (fd, user) => {
  await hapusUpah(str(fd, "id"), str(fd, "reason"), user);
  return "Hasil dihapus (tercatat di audit)";
}, PATHS);

export const catatBayarAction = action("kas.manage", async (fd, user) => {
  const b = await catatBayar({ date: date(fd), payeeId: str(fd, "payeeId"), amount: int(fd, "amount"), rekeningId: str(fd, "rekeningId"), note: optStr(fd, "note") }, user);
  return `Pembayaran ${b.number} · Kas ${b.kasNumber}`;
}, PATHS);

export const editBayarAction = action("kas.manage", async (fd, user) => {
  await editBayar(str(fd, "id"), { date: date(fd), amount: int(fd, "amount"), note: optStr(fd, "note") }, user);
  return "Pembayaran diperbarui (catatan Kas ikut berubah, tercatat di audit)";
}, PATHS);

export const hapusBayarAction = action("kas.manage", async (fd, user) => {
  await hapusBayar(str(fd, "id"), str(fd, "reason"), user);
  return "Pembayaran dihapus (catatan Kas tertaut ikut dihapus, tercatat di audit)";
}, PATHS);
