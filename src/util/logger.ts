import pino from 'pino';

export type Logger = pino.Logger;

export function createLogger(level = process.env.LOG_LEVEL ?? 'info'): Logger {
  return pino({
    name: 'terra-kline-collector',
    level,
    base: { svc: 'terra-kline-collector' },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}
