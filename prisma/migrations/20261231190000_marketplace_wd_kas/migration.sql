-- Tautan penarikan marketplace ↔ Kas & Bank (mode sederhana). ADD-only, idempoten.
CREATE TABLE IF NOT EXISTS "MarketplaceWdKas" (
    "id" TEXT NOT NULL,
    "withdrawalId" TEXT NOT NULL,
    "kasId" TEXT NOT NULL,
    "via" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MarketplaceWdKas_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "MarketplaceWdKas_withdrawalId_key" ON "MarketplaceWdKas"("withdrawalId");
CREATE UNIQUE INDEX IF NOT EXISTS "MarketplaceWdKas_kasId_key" ON "MarketplaceWdKas"("kasId");
