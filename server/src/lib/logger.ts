/** Structured logs: the Integrata server kit's pino logger at VendorGate's LOG_LEVEL (silent in tests). */
import { createLogger } from '@integrata/server-kit';
import { env } from './env.js';

export const logger = createLogger({ level: env.logLevel });
