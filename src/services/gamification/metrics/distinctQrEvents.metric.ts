import type { MetricDescriptor } from './registry';

export const distinctQrEventsMetric: MetricDescriptor = {
  key: 'distinct_qr_events',
  description: 'Quantidade de eventos distintos em que o usuário fez check-in via QR Code.',
  acceptedParams: [],
  handler: async ({ userId, tx }) => {
    const rows = await tx.qrCodeScan.findMany({
      where: { userId, qrCode: { experienceId: { not: null } } },
      select: { qrCode: { select: { experienceId: true } } },
    });
    const ids = new Set(
      rows
        .map((r) => r.qrCode.experienceId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    );
    return ids.size;
  },
};
