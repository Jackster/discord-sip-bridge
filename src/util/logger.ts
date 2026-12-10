/** Minimal leveled logger with secret redaction. Output format matches spec §15 style. */

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

const LEVEL_ORDER: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

export interface Logger {
  error(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  debug(message: string, ...args: unknown[]): void;
}

export function parseLogLevel(value: string | undefined): LogLevel {
  const v = (value ?? 'info').toLowerCase();
  if (v === 'error' || v === 'warn' || v === 'debug') return v;
  return 'info';
}

/** Replace any occurrence of a secret value in `text` with `***`. */
export function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('***');
    }
  }
  // Defence in depth: strip anything that looks like a SIP Authorization value.
  out = out.replace(/(authorization|proxy-authorization)[:=][^\r\n]*/gi, '$1: ***');
  return out;
}

export function createLogger(level: LogLevel, secrets: string[] = []): Logger {
  const threshold = LEVEL_ORDER[level];
  const emit = (lvl: LogLevel, message: string, args: unknown[]): void => {
    if (LEVEL_ORDER[lvl] > threshold) return;
    const extra =
      args.length > 0
        ? ' ' +
          args
            .map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a)))
            .join(' ')
        : '';
    const line = redactSecrets(`[${lvl.toUpperCase()}] ${message}${extra}`, secrets);
    if (lvl === 'error') console.error(line);
    else if (lvl === 'warn') console.warn(line);
    else console.log(line);
  };
  return {
    error: (m, ...a) => emit('error', m, a),
    warn: (m, ...a) => emit('warn', m, a),
    info: (m, ...a) => emit('info', m, a),
    debug: (m, ...a) => emit('debug', m, a),
  };
}
