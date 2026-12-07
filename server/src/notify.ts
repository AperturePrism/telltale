/**
 * Outbound notifications.
 *
 * Targets are Bark (iOS push), Telegram bot, or a generic webhook. All three
 * are plain HTTPS POSTs, so they work from a Worker without any SDK.
 *
 * Delivery is best-effort: a failing target is logged and skipped, never
 * retried inline, because a blocked notify path must not delay an ingest.
 */

import type { Env } from './types';
import * as dbv2 from './db-v2';

export type RuleKey = 'device_online' | 'device_offline' | 'low_battery' | 'page_visit';

interface BarkConfig { url?: string; deviceKey?: string }
interface TelegramConfig { token?: string; chatId?: string }
interface WebhookConfig { url?: string; secret?: string }

interface Target {
  id: string;
  kind: string;
  config: Record<string, unknown>;
}

function parseTargets(rows: dbv2.NotifyTargetRow[]): Target[] {
  const out: Target[] = [];
  for (const r of rows) {
    try {
      out.push({ id: r.id, kind: r.kind, config: JSON.parse(r.config) as Record<string, unknown> });
    } catch {
      // A malformed config should not take down every other target.
    }
  }
  return out;
}

async function postJSON(url: string, body: unknown, headers: Record<string, string> = {}): Promise<boolean> {
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return r.ok;
  } catch {
    return false;
  }
}

async function postForm(url: string, fields: Record<string, string>): Promise<boolean> {
  try {
    const body = new URLSearchParams(fields).toString();
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    return r.ok;
  } catch {
    return false;
  }
}

async function deliver(t: Target, title: string, body: string, url?: string): Promise<boolean> {
  switch (t.kind) {
    case 'bark': {
      const c = t.config as BarkConfig;
      const base = c.url ?? 'https://api.day.app';
      const key = c.deviceKey ?? '';
      if (!key) return false;
      // Bark accepts path-style push; the title/body go in the URL segment.
      const endpoint = `${base.replace(/\/$/, '')}/${encodeURIComponent(key)}/${encodeURIComponent(title)}/${encodeURIComponent(body)}`;
      const qs = url ? `?url=${encodeURIComponent(url)}&group=devmon` : '?group=devmon';
      try {
        const r = await fetch(endpoint + qs, { method: 'GET' });
        return r.ok;
      } catch {
        return false;
      }
    }
    case 'telegram': {
      const c = t.config as TelegramConfig;
      if (!c.token || !c.chatId) return false;
      const text = url ? `${title}\n${body}\n${url}` : `${title}\n${body}`;
      return postJSON(`https://api.telegram.org/bot${c.token}/sendMessage`, {
        chat_id: c.chatId,
        text,
        disable_web_page_preview: true,
      });
    }
    case 'webhook': {
      const c = t.config as WebhookConfig;
      if (!c.url) return false;
      const headers: Record<string, string> = {};
      if (c.secret) headers['x-devmon-secret'] = c.secret;
      return postJSON(c.url, { title, body, url, ts: Date.now() }, headers);
    }
    default:
      return false;
  }
}

/**
 * Fire a rule if it is enabled. Returns how many targets accepted the push.
 *
 * `dedupeKey` lets callers suppress repeats (e.g. one low-battery alert per
 * hour). The Worker has no durable memory between requests, so dedupe is the
 * caller's job via D1 or KV; here we just deliver.
 */
export async function notify(
  env: Env,
  rule: RuleKey,
  title: string,
  body: string,
  url?: string,
): Promise<number> {
  const r = await dbv2.getRule(env, rule);
  if (!r?.enabled) return 0;

  const targets = parseTargets(await dbv2.listTargets(env, true));
  if (!targets.length) return 0;

  const results = await Promise.allSettled(targets.map((t) => deliver(t, title, body, url)));
  return results.filter((x) => x.status === 'fulfilled' && x.value === true).length;
}

/** Deliver to every enabled target, ignoring rule switches. Used by "test". */
export async function sendTest(env: Env, title: string, body: string, url?: string): Promise<number> {
  const targets = parseTargets(await dbv2.listTargets(env, true));
  if (!targets.length) return 0;
  const results = await Promise.allSettled(targets.map((t) => deliver(t, title, body, url)));
  return results.filter((x) => x.status === 'fulfilled' && x.value === true).length;
}

/**
 * Low-battery needs a threshold and a cooldown. We approximate the cooldown
 * with a synthetic rule key that records the last send time, so a laptop
 * hovering at 19% does not push every minute.
 */
export async function notifyLowBatteryOnce(
  env: Env,
  deviceName: string,
  level: number,
  cooldownMs = 3 * 60 * 60 * 1000,
): Promise<boolean> {
  const r = await dbv2.getRule(env, 'low_battery');
  if (!r?.enabled) return false;
  const threshold = r.threshold ?? 20;
  if (level > threshold) return false;

  // Cooldown is stored in the rule's threshold row's updated_at to avoid a
  // new table; simple and good enough for a single-owner dashboard.
  const now = Date.now();
  if (r.updated_at && now - r.updated_at < cooldownMs) return false;

  const sent = await notify(env, 'low_battery', `${deviceName} 电量低`, `剩余 ${level}%，请尽快充电`);
  if (sent > 0) await dbv2.setRule(env, 'low_battery', true, threshold, now);
  return sent > 0;
}

/** Simple validation so the admin UI cannot store an unusable target. */
export function validateTarget(kind: string, config: Record<string, unknown>): string | null {
  if (kind === 'bark') {
    const key = config.deviceKey;
    if (typeof key !== 'string' || !key.trim()) return 'Bark 需要 deviceKey';
    return null;
  }
  if (kind === 'telegram') {
    if (typeof config.token !== 'string' || !config.token.includes(':')) return 'Telegram token 格式不对';
    if (typeof config.chatId !== 'string' || !config.chatId.trim()) return 'Telegram 需要 chatId';
    return null;
  }
  if (kind === 'webhook') {
    const u = config.url;
    if (typeof u !== 'string' || !/^https:\/\//.test(u)) return 'Webhook 必须是 https 地址';
    return null;
  }
  return '未知的通知类型';
}
