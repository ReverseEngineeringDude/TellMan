/**
 * Lightweight in-memory per-user cooldown / anti-spam rate limiter.
 */
export class UserRateLimiter {
  constructor() {
    this.timestamps = new Map();
  }

  /**
   * Check whether a user can perform `action` given `cooldownMs`.
   * Admins should bypass this at call sites.
   */
  check(userId, action = 'default', cooldownMs = 3000) {
    if (!userId || cooldownMs <= 0) {
      return { allowed: true, retryAfterSeconds: 0 };
    }

    const key = `${userId}:${action}`;
    const now = Date.now();
    const last = this.timestamps.get(key) || 0;
    const elapsed = now - last;

    if (elapsed < cooldownMs) {
      const remainingMs = cooldownMs - elapsed;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000))
      };
    }

    this.timestamps.set(key, now);

    // Periodic cleanup if map grows large
    if (this.timestamps.size > 5000) {
      for (const [k, ts] of this.timestamps.entries()) {
        if (now - ts > 60 * 60 * 1000) {
          this.timestamps.delete(k);
        }
      }
    }

    return { allowed: true, retryAfterSeconds: 0 };
  }

  reset(userId, action = null) {
    if (!userId) return;
    if (action) {
      this.timestamps.delete(`${userId}:${action}`);
      return;
    }
    const prefix = `${userId}:`;
    for (const k of this.timestamps.keys()) {
      if (k.startsWith(prefix)) {
        this.timestamps.delete(k);
      }
    }
  }
}
