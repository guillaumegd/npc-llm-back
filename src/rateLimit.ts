import { Request, Response, NextFunction } from "express";

/**
 * Quotas on the routes that call the LLM, so that a bot cannot spend the API credits.
 *
 * Counters live in memory: each serverless instance keeps its own, and a cold start
 * resets them. This stops a bot hammering the API; the hard ceiling on spending is the
 * monthly limit set on the Anthropic workspace that owns the key.
 */

const PER_IP_HOURLY = Number(process.env.QUOTA_PER_IP_HOURLY || 40);
const PER_IP_DAILY = Number(process.env.QUOTA_PER_IP_DAILY || 150);
const GLOBAL_HOURLY = Number(process.env.QUOTA_GLOBAL_HOURLY || 600);

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

interface Window {
  start: number;
  count: number;
}

const hourlyByIp = new Map<string, Window>();
const dailyByIp = new Map<string, Window>();
let globalHour: Window = { start: Date.now(), count: 0 };

function hit(windows: Map<string, Window>, key: string, length: number, now: number): number {
  let window = windows.get(key);
  if (!window || now - window.start >= length) {
    window = { start: now, count: 0 };
    windows.set(key, window);
  }
  window.count++;
  return window.count;
}

function forgetExpired(now: number) {
  for (const [key, window] of hourlyByIp) if (now - window.start >= HOUR) hourlyByIp.delete(key);
  for (const [key, window] of dailyByIp) if (now - window.start >= DAY) dailyByIp.delete(key);
}

function clientIp(req: Request): string {
  const realIp = req.headers["x-real-ip"];
  if (typeof realIp === "string" && realIp) return realIp;
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded) return forwarded.split(",")[0].trim();
  return req.ip || "unknown";
}

export function llmQuota(req: Request, res: Response, next: NextFunction) {
  const now = Date.now();
  if (hourlyByIp.size > 10000) forgetExpired(now);

  if (now - globalHour.start >= HOUR) globalHour = { start: now, count: 0 };
  if (globalHour.count >= GLOBAL_HOURLY) {
    res.status(429).json({ error: "The characters are resting for a while. Please come back later." });
    return;
  }

  const ip = clientIp(req);
  const hourly = hit(hourlyByIp, ip, HOUR, now);
  const daily = hit(dailyByIp, ip, DAY, now);
  if (hourly > PER_IP_HOURLY || daily > PER_IP_DAILY) {
    res.setHeader("Retry-After", hourly > PER_IP_HOURLY ? "3600" : "86400");
    res.status(429).json({ error: "You have talked a lot! Please take a break and come back later." });
    return;
  }

  globalHour.count++;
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
