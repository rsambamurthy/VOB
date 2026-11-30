import type { StepStatus, VendorStatus } from '../lib/types';
import { statusLabel, stepLabel } from '../lib/format';
import { getLang, t } from '../i18n';

export const statusText = (status: VendorStatus) => (getLang() === 'en' ? statusLabel[status] : t(`status.${status}`));
export function StatusBadge({ status }: { status: VendorStatus }) {
  return <span className={`badge badge-${status.toLowerCase()}`}>{statusText(status)}</span>;
}
export function StepBadge({ status }: { status: StepStatus }) {
  return <span className={`badge step-${status.toLowerCase()}`}>{getLang() === 'en' ? stepLabel[status] : t(`step.${status}`)}</span>;
}

// Modal, Alert and Empty come from the Integrata UI kit (one copy for every product).
export { Modal, Alert, Empty } from '@integrata/ui';
