import type { MetricDescriptor } from './registry';

export const qrScanDaysInEventMetric: MetricDescriptor = {
  key: 'qr_scan_days_in_event',
  description:
    'Dias distintos (calendário BR) em que o usuário fez check-in via QR Code em um evento específico.',
  acceptedParams: ['experienceId'],
  handler: async ({ userId, params, tx }) => {
    const experienceId =
      typeof params?.experienceId === 'string' ? params.experienceId.trim() : '';
    if (!experienceId) return 0;

    const rows = await tx.qrCodeScan.findMany({
      where: {
        userId,
        qrCode: { experienceId },
      },
      select: { scanDay: true },
    });
    return new Set(rows.map((r) => r.scanDay)).size;
  },
};
