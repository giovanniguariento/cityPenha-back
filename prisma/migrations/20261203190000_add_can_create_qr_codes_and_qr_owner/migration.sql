-- AlterTable
ALTER TABLE `users` ADD COLUMN `canCreateQrCodes` BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE `qr_codes` ADD COLUMN `createdByUserId` VARCHAR(191) NULL;

-- CreateIndex
CREATE INDEX `qr_codes_createdByUserId_idx` ON `qr_codes`(`createdByUserId`);

-- AddForeignKey
ALTER TABLE `qr_codes` ADD CONSTRAINT `qr_codes_createdByUserId_fkey` FOREIGN KEY (`createdByUserId`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
