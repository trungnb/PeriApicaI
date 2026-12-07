import type { Express, NextFunction, Request, Response } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { serverLog } from './env';

/**
 * Daily cap on analysis runs that use the server's own Gemini key.
 *
 * A run is reserved when the request passes and released again unless the
 * route marks it as a fresh successful result (`res.locals.dailyRunSucceeded`),
 * so failed and cached runs do not count. Runs with the user's own key are not
 * limited. Users are identified by client IP (set TRUST_PROXY behind a proxy,
 * otherwise every user shares the proxy's address). Counts live in memory:
 * they reset on restart and are per instance. IPv6 clients are grouped by /56
 * network. Both analysis routes share one count. The cap counts delivered
 * results: a client that disconnects mid-run gets the run back, even if the
 * provider call was already made, and /api/validate-image is not capped.
 */
export interface DailyRunQuotaOptions {
  limit?: number;
  timeZone?: string;
  now?: () => number;
}

export function createDailyRunQuota(options: DailyRunQuotaOptions = {}) {
  const limit = options.limit ?? 5;
  const timeZone = options.timeZone ?? 'Asia/Ho_Chi_Minh';
  const now = options.now ?? Date.now;
  const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone });
  const counts = new Map<string, number>();
  let currentDay = '';

  function today(): string {
    const day = dayFormat.format(now());
    if (day !== currentDay) {
      counts.clear();
      currentDay = day;
    }
    return day;
  }

  function middleware(req: Request, res: Response, next: NextFunction): void {
    // Set by requireUsableApiKeyMode; anything else is treated as a server-key run.
    const mode = res.locals.apiKeyMode?.apiKeyOption;
    if (mode === 'custom' || limit <= 0) {
      next();
      return;
    }
    today();
    const key = ipKeyGenerator(req.ip || req.socket.remoteAddress || 'unknown');
    const used = counts.get(key) ?? 0;
    if (used >= limit) {
      const rawLang = String(req.body?.language || req.body?.outputLanguage || '');
      const isEn = rawLang.toUpperCase() === 'EN' || rawLang.toLowerCase() === 'english';
      res.status(429).json({
        success: false,
        errorType: 'DAILY_LIMIT_REACHED',
        isQuotaExhausted: true,
        userMessage: isEn
          ? `The shared key allows ${limit} runs per day per network address. Try again tomorrow or use your own Gemini API key.`
          : `Key dùng chung cho phép ${limit} lượt chạy mỗi ngày cho mỗi địa chỉ mạng. Vui lòng thử lại vào ngày mai hoặc dùng Gemini API key của bạn.`,
        resetNotice: isEn ? 'midnight (Vietnam time)' : '0 giờ (giờ Việt Nam)',
      });
      return;
    }
    counts.set(key, used + 1);
    const day = currentDay;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (res.locals.dailyRunSucceeded || day !== currentDay) return;
      const count = counts.get(key) ?? 0;
      if (count <= 1) counts.delete(key);
      else counts.set(key, count - 1);
    };
    res.on('finish', settle);
    res.on('close', settle);
    next();
  }

  return {
    middleware,
    reset(): void {
      counts.clear();
      currentDay = '';
    },
  };
}

type Warn = (message: string) => void;

const defaultWarn: Warn = (message) => serverLog('WARN', 'DailyRunQuota', message);

/** Reads DAILY_RUN_LIMIT: a whole number, 0 turns the cap off; blank or invalid means 5. */
export function resolveDailyRunLimit(raw: string | undefined, warn: Warn = defaultWarn): number {
  const value = raw?.trim() ?? '';
  if (value === '') return 5;
  if (/^\d+$/.test(value)) return Number(value);
  warn(`DAILY_RUN_LIMIT="${value}" is not a whole number; using the default of 5.`);
  return 5;
}

/**
 * Warns at startup when the cap is on in production but Express does not trust
 * the proxy, so every user would share the proxy's address and one count.
 */
export function warnIfQuotaSharesProxyAddress(
  app: Express,
  options: { limit: number; isProduction: boolean; warn?: Warn },
): boolean {
  if (!options.isProduction || options.limit <= 0 || app.get('trust proxy')) return false;
  (options.warn ?? defaultWarn)(
    'The daily run cap is on but TRUST_PROXY is not set, so all users behind the proxy share one count. '
    + 'Set TRUST_PROXY to the number of proxy hops.',
  );
  return true;
}

export const dailyRunLimit = resolveDailyRunLimit(process.env.DAILY_RUN_LIMIT);

export const dailyRunQuota = createDailyRunQuota({ limit: dailyRunLimit });
