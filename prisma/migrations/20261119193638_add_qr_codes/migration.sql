-- add_qr_codes
-- QR codes de check-in em eventos da Agenda + leituras diárias por usuário.

CREATE TABLE IF NOT EXISTS `qr_codes` (
    `id` VARCHAR(191) NOT NULL,
    `code` VARCHAR(64) NOT NULL,
    `label` VARCHAR(191) NOT NULL,
    `experienceId` VARCHAR(191) NULL,
    `xpReward` INTEGER NOT NULL DEFAULT 0,
    `coinReward` INTEGER NOT NULL DEFAULT 0,
    `expiresAt` DATETIME(3) NOT NULL,
    `revokedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    UNIQUE INDEX `qr_codes_code_key`(`code`),
    INDEX `qr_codes_experienceId_idx`(`experienceId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `qr_code_scans` (
    `id` VARCHAR(191) NOT NULL,
    `qrCodeId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `scanDay` CHAR(10) NOT NULL,
    `xpGranted` INTEGER NOT NULL,
    `coinsGranted` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    INDEX `qr_code_scans_userId_idx`(`userId`),
    UNIQUE INDEX `qr_code_scans_qrCodeId_userId_scanDay_key`(`qrCodeId`, `userId`, `scanDay`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `qr_codes`
  ADD CONSTRAINT `qr_codes_experienceId_fkey`
  FOREIGN KEY (`experienceId`) REFERENCES `experiences`(`id`)
  ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE `qr_code_scans`
  ADD CONSTRAINT `qr_code_scans_qrCodeId_fkey`
  FOREIGN KEY (`qrCodeId`) REFERENCES `qr_codes`(`id`)
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE `qr_code_scans`
  ADD CONSTRAINT `qr_code_scans_userId_fkey`
  FOREIGN KEY (`userId`) REFERENCES `users`(`id`)
  ON DELETE CASCADE ON UPDATE CASCADE;
