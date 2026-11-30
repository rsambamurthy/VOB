/**
 * Excel import in two goes (check, then import) — the dialog lives in the Integrata UI kit; this wrapper keeps
 * VendorGate's props (`endpoint`, `templateUrl` under /api) and sends the file through VendorGate's api().
 */
import type { ComponentProps, ReactNode } from 'react';
import { ExcelImportModal as KitExcelImportModal, type ImportResult } from '@integrata/ui';
import { api } from '../lib/api';

export type { ImportResult };

export function ExcelImportModal<R extends { row: number }>({ templateUrl, endpoint, ...rest }: {
  title: string; intro: ReactNode; templateUrl: string; endpoint: string;
  options?: { key: string; label: string; help?: string }[];
  columns: { label: string; cell: (r: R) => ReactNode }[];
  onClose: () => void; onDone: (created: number) => void;
}) {
  const send = (file: File, query: string) => { const fd = new FormData(); fd.append('file', file); return api<ImportResult<R>>(`${endpoint}?${query}`, { body: fd }); };
  return <KitExcelImportModal<R> {...(rest as Omit<ComponentProps<typeof KitExcelImportModal<R>>, 'send' | 'templateHref'>)} templateHref={`/api${templateUrl}`} send={send} />;
}
