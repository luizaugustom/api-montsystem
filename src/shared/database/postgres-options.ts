import { PostgresConnectionOptions } from 'typeorm/driver/postgres/PostgresConnectionOptions';

/**
 * Monta opções Postgres para TypeORM.
 * Preferência: DATABASE_URL (ou DB_URL) — connection string do Managed Postgres DO.
 * Fallback: DATABASE_HOST / PORT / USER / PASSWORD / NAME.
 */
export function buildPostgresOptions(
  overrides: Partial<PostgresConnectionOptions> = {},
  defaults: { host?: string } = {},
): PostgresConnectionOptions {
  const url = (process.env.DATABASE_URL || process.env.DB_URL || '').trim();
  const useSsl = shouldUseSsl(url);

  const base: PostgresConnectionOptions = {
    type: 'postgres',
    ssl: useSsl ? { rejectUnauthorized: false } : false,
    extra: {
      connectionTimeoutMillis: Number(process.env.DATABASE_CONNECT_TIMEOUT_MS || 15000),
    },
    ...overrides,
  };

  if (url) {
    return { ...base, url: normalizeDatabaseUrl(url) };
  }

  return {
    ...base,
    host: process.env.DATABASE_HOST || defaults.host || 'localhost',
    port: Number(process.env.DATABASE_PORT || 5432),
    username: process.env.DATABASE_USER || process.env.POSTGRES_USER || 'postgres',
    password: process.env.DATABASE_PASSWORD || process.env.POSTGRES_PASSWORD || 'postgres',
    database: process.env.DATABASE_NAME || process.env.POSTGRES_DB || 'montsystem',
  };
}

function shouldUseSsl(url: string): boolean {
  if (process.env.DATABASE_SSL === 'true') return true;
  if (process.env.DATABASE_SSL === 'false') return false;
  if (process.env.NODE_ENV === 'production') return true;

  const host = process.env.DATABASE_HOST || '';
  if (host.includes('ondigitalocean')) return true;

  if (!url) return false;
  try {
    const parsed = new URL(url);
    const sslmode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
    if (sslmode === 'require' || sslmode === 'verify-ca' || sslmode === 'verify-full') {
      return true;
    }
    return parsed.hostname.includes('ondigitalocean');
  } catch {
    return /sslmode=(require|verify-ca|verify-full)/i.test(url) || /ondigitalocean/i.test(url);
  }
}

/** Aceita postgres:// ou postgresql://; remove sslmode da query (SSL vai via opção TypeORM). */
function normalizeDatabaseUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'postgres:') {
      parsed.protocol = 'postgresql:';
    }
    parsed.searchParams.delete('sslmode');
    return parsed.toString();
  } catch {
    return url;
  }
}
