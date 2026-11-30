import type { StepStatus, VendorStatus } from './types';
import { setLocale, localeInfo as kitLocaleInfo } from '@integrata/ui';

export const statusLabel: Record<VendorStatus, string> = {
  INVITED: 'Invited', IN_PROGRESS: 'In progress', UNDER_REVIEW: 'Under review', SENT_BACK: 'Sent back', APPROVED: 'Approved', REJECTED: 'Rejected',
};
export const stepLabel: Record<StepStatus, string> = {
  WAITING: 'Waiting', PENDING: 'Pending', APPROVED: 'Approved', REJECTED: 'Rejected', SENT_BACK: 'Sent back', CANCELLED: 'Cancelled',
};
/**
 * Locale and currency of the workspace being viewed (from its country pack): set once the signed-in staff member or
 * supplier is known. Numbers, money and dates come from the Integrata UI kit, which formats in this locale.
 */
export interface LocaleInfo { country: string; countryName?: string; currency: string; locale: string; privacyLaw?: string | null }
export const VENDOR_TYPES: { value: string; label: string }[] = [
  { value: 'DOMESTIC', label: 'Domestic' },
  { value: 'IMPORT', label: 'Import (foreign)' },
  { value: 'GOVERNMENT', label: 'Government' },
];
export function setLocaleInfo(l?: Partial<LocaleInfo> & { vendorTypes?: { value: string; label: string }[] } | null) {
  if (l?.locale) setLocale(l);
  if (l?.vendorTypes?.length) VENDOR_TYPES.splice(0, VENDOR_TYPES.length, ...l.vendorTypes);
}
export const localeInfo = () => kitLocaleInfo() as unknown as LocaleInfo;
// loc, num, money, moneyShort, fmtDate, fmtDateTime and fmtSize come from the Integrata UI kit
// (Arabic dates are plugged in through configureUi in main.tsx).
export { loc, num, money, moneyShort, fmtDate, fmtDateTime, fmtSize } from '@integrata/ui';

// monogram and humanize come from the Integrata UI kit.
export { monogram, humanize } from '@integrata/ui';
