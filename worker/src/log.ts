/** Leveled console logger; Workers Logs / `wrangler tail` collect console output. */
import type { LogLevel } from './config.ts';

const ORDER: Record<LogLevel, number> = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40 };

export interface Logger {
  level: LogLevel;
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export function createLogger(level: LogLevel = 'INFO'): Logger {
  const logger: Logger = {
    level,
    debug: (m) => { if (ORDER[logger.level] <= ORDER.DEBUG) console.debug(m); },
    info: (m) => { if (ORDER[logger.level] <= ORDER.INFO) console.info(m); },
    warn: (m) => { if (ORDER[logger.level] <= ORDER.WARNING) console.warn(m); },
    error: (m) => console.error(m),
  };
  return logger;
}
