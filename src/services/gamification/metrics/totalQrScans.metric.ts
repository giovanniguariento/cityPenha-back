import type { MetricDescriptor } from './registry';

export const totalQrScansMetric: MetricDescriptor = {
  key: 'total_qr_scans',
  description: 'Quantidade total de check-ins via QR Code (leituras premiadas registradas).',
  acceptedParams: [],
  handler: async ({ userId, tx }) => {
    return tx.qrCodeScan.count({ where: { userId } });
  },
};
