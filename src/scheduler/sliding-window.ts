import type { Account, Quota } from "../config";
import type { AccountState } from "./weight";

/**
 * KV-backed sliding-window token bucket with a per-isolate in-memory cache
 * for read coalescing. For multi-isolate consistency, swap `get`/`put` for
 * Redis (e.g. Upstash) calls — the key schema is identical.
 */

export interface Bucket {
  minuteStart: number;
  rpmUsed: number;
  tpmUsed: number;
  rpdUsed: number;
  rpdWindowStart: number;
}

export interface HealthState {
  H: number;
  S: number;
  failures: number;
  quarantinedUntil: number;
  cooldownUntil: number;
  lastFailureAt: number;
}

const bucketKey = (acc: Account) => `quota:${acc.accountId}`;
const healthKey = (acc: Account) => `state:${acc.accountId}`;

const memCaches = new WeakMap<KVNamespace, Map<string, Bucket>>();

function cacheFor(kv: KVNamespace): Map<string, Bucket> {
  let cache = memCaches.get(kv);
  if (!cache) {
    cache = new Map<string, Bucket>();
    memCaches.set(kv, cache);
  }
  return cache;
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Midnight (00:00) of `now`'s calendar day inside `timeZone`, expressed as an
 * absolute epoch. The zoned wall-clock time is read with Intl (never parsed
 * back through `new Date`, which would depend on the host machine's TZ).
 */
function zonedMidnight(timeZone: string, now: number): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value])) as Record<
    string,
    string
  >;
  const wallAsUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  const offsetMs = wallAsUtc - now;
  const dateAsUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  return dateAsUtc - offsetMs;
}

/** Wall-clock epoch (ms) at which a provider's daily window resets. */
export function dailyWindowStart(quota: Quota, now = Date.now()): number {
  switch (quota.reset) {
    case "rolling":
      return now - 24 * 60 * 60 * 1000;
    case "utc-midnight": {
      const d = new Date(now);
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    }
    case "pacific-midnight":
      return zonedMidnight("America/Los_Angeles", now);
    case "cst-midnight":
      return zonedMidnight("Asia/Shanghai", now);
  }
}

async function readRawBucket(kv: KVNamespace, acc: Account): Promise<Bucket> {
  const cached = cacheFor(kv).get(bucketKey(acc));
  if (cached) return cached;
  try {
    const raw = await kv.get(bucketKey(acc));
    if (raw) return JSON.parse(raw) as Bucket;
  } catch {
    /* corrupt entry -> fresh bucket */
  }
  return freshBucket(acc);
}

function freshBucket(acc: Account, now = Date.now()): Bucket {
  return {
    minuteStart: Math.floor(now / MINUTE_MS) * MINUTE_MS,
    rpmUsed: 0,
    tpmUsed: 0,
    rpdUsed: 0,
    rpdWindowStart: acc.quota.reset === "rolling" ? now : dailyWindowStart(acc.quota, now),
  };
}

function rollForward(bucket: Bucket, quota: Quota, now = Date.now()): Bucket {
  const minute = Math.floor(now / MINUTE_MS) * MINUTE_MS;
  let out: Bucket = bucket;
  if (minute !== bucket.minuteStart) {
    out = { ...out, minuteStart: minute, rpmUsed: 0, tpmUsed: 0 };
  }
  if (quota.reset === "rolling") {
    if (now - bucket.rpdWindowStart >= DAY_MS) {
      out = out === bucket ? { ...out } : out;
      out.rpdWindowStart = now;
      out.rpdUsed = 0;
    }
  } else {
    const dayStart = dailyWindowStart(quota, now);
    if (dayStart > bucket.rpdWindowStart) {
      out = out === bucket ? { ...out } : out;
      out.rpdWindowStart = dayStart;
      out.rpdUsed = 0;
    }
  }
  return out;
}

async function readHealth(kv: KVNamespace, acc: Account): Promise<HealthState> {
  try {
    const raw = await kv.get(healthKey(acc));
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<HealthState>;
      const S = parsed.S ?? 1;
      const quarantinedUntil = parsed.quarantinedUntil ?? 0;
      return {
        H: parsed.H ?? 1,
        S,
        failures: parsed.failures ?? 0,
        quarantinedUntil,
        // Legacy records written before cooldownUntil reused quarantinedUntil for S=0 backoff.
        cooldownUntil: parsed.cooldownUntil ?? (S === 0 ? quarantinedUntil : 0),
        lastFailureAt: parsed.lastFailureAt ?? 0,
      };
    }
  } catch {
    /* fresh state */
  }
  return { H: 1, S: 1, failures: 0, quarantinedUntil: 0, cooldownUntil: 0, lastFailureAt: 0 };
}

/**
 * Evaluate an account for the pending request: merges quota usage with
 * health/circuit-breaker state into the AccountState the weight engine consumes.
 */
export async function evaluateAccount(
  kv: KVNamespace,
  acc: Account,
  tokenEstimate: number,
): Promise<AccountState> {
  const now = Date.now();
  const [bucket, health] = await Promise.all([
    readRawBucket(kv, acc),
    readHealth(kv, acc),
  ]);

  const fresh = rollForward(bucket, acc.quota, now);
  if (fresh !== bucket) cacheFor(kv).set(bucketKey(acc), fresh);

  const inWindow = fresh.minuteStart === Math.floor(now / MINUTE_MS) * MINUTE_MS;
  const rpmRemaining = inWindow ? Math.max(0, acc.quota.rpm - fresh.rpmUsed) : acc.quota.rpm;
  const tpmRemaining = inWindow ? Math.max(0, acc.quota.tpm - fresh.tpmUsed) : acc.quota.tpm;
  const rpdRemaining = Math.max(0, acc.quota.rpd - fresh.rpdUsed);

  // The pending request must fit, or it's a zero-weight candidate.
  const fitsTpm = tpmRemaining >= tokenEstimate;
  const cooldownElapsed =
    health.S === 0 &&
    ((health.cooldownUntil > 0 && now >= health.cooldownUntil) ||
      (health.cooldownUntil === 0 && health.failures > 3 && now - health.lastFailureAt >= MINUTE_MS));
  const H = now < health.quarantinedUntil ? 0 : health.H;
  const S = cooldownElapsed ? 1 : health.failures > 3 ? 0 : health.S;

  return {
    H,
    S,
    C: inFlight.get(acc.accountId) ?? 0,
    rpmRemaining,
    tpmRemaining: fitsTpm ? tpmRemaining : 0,
    rpdRemaining,
  };
}

/**
 * Persist consumed quota after a successful dispatch. Completion tokens are
 * reconciled from the upstream usage block when available.
 */
export async function commitUsage(
  kv: KVNamespace,
  acc: Account,
  promptTokens: number,
  completionTokens = 0,
): Promise<void> {
  const now = Date.now();
  const fresh = rollForward(await readRawBucket(kv, acc), acc.quota, now);
  fresh.rpmUsed += 1;
  fresh.tpmUsed += promptTokens + completionTokens;
  if (acc.quota.tpd) {
    // tpd is tracked on rpdUsed slot's window; keep separate bucket-free.
  }
  fresh.rpdUsed += 1;
  cacheFor(kv).set(bucketKey(acc), fresh);
  await kv.put(bucketKey(acc), JSON.stringify(fresh));
}

/** 429 handling: quarantine until the upstream Retry-After (or default). */
export async function quarantine(
  kv: KVNamespace,
  acc: Account,
  retryAfterSeconds = 60,
): Promise<void> {
  const health = await readHealth(kv, acc);
  const until = Date.now() + Math.min(retryAfterSeconds, 3600) * 1000;
  health.quarantinedUntil = Math.max(health.quarantinedUntil, until);
  health.lastFailureAt = Date.now();
  await kv.put(healthKey(acc), JSON.stringify(health));
}

/** 401/403 handling: permanent lockout, H(Ai) = 0. */
export async function lockout(kv: KVNamespace, acc: Account): Promise<void> {
  const health = await readHealth(kv, acc);
  health.H = 0;
  health.lastFailureAt = Date.now();
  await kv.put(healthKey(acc), JSON.stringify(health));
}

/** 5xx handling: increment circuit-breaker failures; trip S=0 with jittered backoff after >3. */
export async function recordFailure(kv: KVNamespace, acc: Account): Promise<void> {
  const health = await readHealth(kv, acc);
  const now = Date.now();
  health.failures += 1;
  health.lastFailureAt = now;
  if (health.failures > 3) {
    health.S = 0;
    const backoff = 30_000 + Math.floor(Math.random() * 30_000);
    health.cooldownUntil = Math.max(health.cooldownUntil, now + backoff);
  }
  await kv.put(healthKey(acc), JSON.stringify(health));
}

/** Clear circuit-breaker failures, cooldownUntil, and re-arm S=1 without touching 429 quarantines. */
export async function resetCircuit(kv: KVNamespace, acc: Account): Promise<void> {
  const health = await readHealth(kv, acc);
  if (health.failures === 0 && health.S === 1 && health.cooldownUntil === 0) return;
  health.failures = 0;
  health.S = 1;
  health.cooldownUntil = 0;
  await kv.put(healthKey(acc), JSON.stringify(health));
}

/** Per-isolate concurrency counter C(Ai). */
const inFlight = new Map<string, number>();
export function acquireInFlight(acc: Account): void {
  inFlight.set(acc.accountId, (inFlight.get(acc.accountId) ?? 0) + 1);
}
export function releaseInFlight(acc: Account): void {
  inFlight.set(acc.accountId, Math.max(0, (inFlight.get(acc.accountId) ?? 0) - 1));
}
