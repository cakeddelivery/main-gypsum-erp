-- Ringkasan Bulanan sederhana: potret nilai stok akhir bulan. ADD-only, idempoten.
CREATE TABLE IF NOT EXISTS "StokNilaiBulan" (
    "id" TEXT NOT NULL,
    "bulan" TEXT NOT NULL,
    "nilai" BIGINT NOT NULL,
    "savedBy" TEXT NOT NULL,
    "savedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StokNilaiBulan_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "StokNilaiBulan_bulan_key" ON "StokNilaiBulan"("bulan");
