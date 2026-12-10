/**
 * VendorGate's file storage — the kit's (`createStorage` in @integrata/server-kit), configured from VendorGate's settings.
 * Change behaviour in the kit, not here.
 */
import { createStorage, storageConfigFromEnv, DOCX } from '@integrata/server-kit';
import { env } from '../../lib/env.js';
import { logger } from '../../lib/logger.js';
export { DOCX };

const storage = await createStorage(storageConfigFromEnv(env.int, { localDir: env.uploadDir, logger }));

/** Documents remember which driver stored them, so switching drivers doesn't break old files. */
export const driverFor = storage.driverFor;
export const storageStatus = storage.status;
export const storageCheck = storage.check;
export const primaryStorage = () => storage.primary;

/** Validates, scans and stores an upload under <tenant>/<folder>/ (the vendor id, or contracts/<id>). Returns what to save on the row. */
export const storeUpload = storage.storeUpload;
export const readForDownload = storage.readForDownload;
/** Full bytes (for AI extraction). */
export const readBytes = storage.readBytes;
export const removeStored = storage.removeStored;
/** Send a stored file to the browser: signed URL for cloud storage, otherwise streamed inline in a locked-down sandbox. */
export const sendStoredFile = storage.sendStoredFile;
