import { Request, Response, NextFunction } from "express";

/**
 * Quotas on the routes that call the LLM, so that a bot cannot spend the API credits.
 *
 * Counters live in memory: each serverless instance keeps its own, and a cold start
 * resets them. This stops a bot hammering the API; the hard ceiling on spending is the
 * monthly limit set on the Anthropic workspace that owns the key.
 */

// A person waits for each reply (3 to 4 s) and then types: a burst is the sign of a bot.
const PER_IP_MINUTE = Number(process.env.QUOTA_PER_IP_MINUTE || 15);
const PER_IP_HOURLY = Number(process.env.QUOTA_PER_IP_HOURLY || 200);
const PER_IP_DAILY = Number(process.env.QUOTA_PER_IP_DAILY || 600);
const GLOBAL_HOURLY = Number(process.env.QUOTA_GLOBAL_HOURLY || 1500);

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

interface Visitor {
  recent: number[]; // times of the messages of the last hour (sliding windows)
  dayStart: number;
  dayCount: number;
}

const visitors = new Map<string, Visitor>();
let globalRecent: number[] = [];

function forgetIdle(now: number) {
  for (const [ip, visitor] of visitors) {
    if (now - visitor.dayStart >= DAY) visitors.delete(ip);
  }
}

function clientIp(req: Request): string {
  const realIp = req.headers["x-real-ip"];
  if (typeof realIp === "string" && realIp) return realIp;
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded) return forwarded.split(",")[0].trim();
  return req.ip || "unknown";
}

function refuse(res: Response, retryAfterSeconds: number, error: string) {
  res.setHeader("Retry-After", String(Math.max(1, Math.ceil(retryAfterSeconds))));
  res.status(429).json({ error });
}

export function llmQuota(req: Request, res: Response, next: NextFunction) {
  const now = Date.now();
  if (visitors.size > 10000) forgetIdle(now);

  globalRecent = globalRecent.filter((time) => now - time < HOUR);
  if (globalRecent.length >= GLOBAL_HOURLY) {
    refuse(res, (globalRecent[0] + HOUR - now) / 1000, "The characters are resting for a while. Please come back later.");
    return;
  }

  const ip = clientIp(req);
  let visitor = visitors.get(ip);
  if (!visitor) {
    visitor = { recent: [], dayStart: now, dayCount: 0 };
    visitors.set(ip, visitor);
  }
  if (now - visitor.dayStart >= DAY) {
    visitor.dayStart = now;
    visitor.dayCount = 0;
  }
  visitor.recent = visitor.recent.filter((time) => now - time < HOUR);
  const lastMinute = visitor.recent.filter((time) => now - time < MINUTE);

  // Refused messages are not counted, so a person who waits gets through again
  if (lastMinute.length >= PER_IP_MINUTE) {
    refuse(res, (lastMinute[0] + MINUTE - now) / 1000, "Easy there, give the character a moment to breathe and try again.");
    return;
  }
  if (visitor.recent.length >= PER_IP_HOURLY || visitor.dayCount >= PER_IP_DAILY) {
    refuse(res, visitor.recent.length >= PER_IP_HOURLY ? (visitor.recent[0] + HOUR - now) / 1000 : (visitor.dayStart + DAY - now) / 1000,
      "You have talked a lot! Please take a break and come back later.");
    return;
  }

  visitor.recent.push(now);
  visitor.dayCount++;
  globalRecent.push(now);
  next();
}

/** Longest texts accepted from the client, in characters (longer ones are cut). */
export const INPUT_LIMITS = {
  message: Number(process.env.MAX_MESSAGE_CHARS || 300),
  previousMessage: 1000,
  chatSummary: 3000,
};

export function clip(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}
