// Counts room creations per hashed IP in a fixed window. One object per hash.
// Its storage deletes itself when the window ends, so nothing accumulates.

import { DurableObject } from "cloudflare:workers";

interface Window {
  start: number;
  count: number;
}

export class LimiterObject extends DurableObject {
  /** Records one hit and says whether it was within the limit. */
  async hit(limit: number, windowMs: number): Promise<boolean> {
    const now = Date.now();
    let w = await this.ctx.storage.get<Window>("w");
    if (!w || now - w.start >= windowMs) w = { start: now, count: 0 };
    if (w.count >= limit) return false;
    w.count++;
    await this.ctx.storage.put("w", w);
    await this.ctx.storage.setAlarm(w.start + windowMs);
    return true;
  }

  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}

/** Hashes the IP so no object, key or log holds a raw address. */
export async function ipKey(ip: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`duplex:${ip}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
