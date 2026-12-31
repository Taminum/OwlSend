// In-memory fixed-window limiter shared by all signaling actions. In-memory is
// fine for a single-process MVP; move to Redis if signaling is ever scaled.
interface Window {
  count: number;
  resetAt: number;
}

const windows = new Map<string, Window>();

export function allow(key: string, limit: number, windowMs: number, now: number = Date.now()): boolean {
  const entry = windows.get(key);
  if (!entry || now >= entry.resetAt) {
    windows.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count += 1;
  return true;
}

const WINDOW_MS = 60_000;
const MAX_CREATES_PER_WINDOW = 10;

export function allowRoomCreate(ip: string): boolean {
  return allow(`create:ip:${ip}`, MAX_CREATES_PER_WINDOW, WINDOW_MS);
}

export function resetRateLimits(): void {
  windows.clear();
}

// Periodically drop stale entries so the map doesn't grow unbounded.
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of windows) {
    if (now >= entry.resetAt) windows.delete(key);
  }
}, WINDOW_MS).unref();
