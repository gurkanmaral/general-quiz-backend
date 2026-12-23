import { and, eq, isNull, ne, or } from 'drizzle-orm';
import { sendNotification } from 'web-push';
import type { PushPayload, PushSubscriptionBody } from '../../contracts';
import type { Db, DbExecutor } from '../../db/client';
import type { Logger } from '../../logger';
import { pushSubscription } from './schema';

export type VapidKeys = { publicKey: string; privateKey: string; subject: string };
type Target = { endpoint: string; keys: { p256dh: string; auth: string } };
/** Delivers one message; `gone` means the browser dropped the subscription. */
export type PushSender = (target: Target, payload: PushPayload) => Promise<'sent' | 'gone'>;

/** Push services browsers use. The endpoint comes from the client, so the server posts nowhere else. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];

export function isPushEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && url.port === '' && !url.username && PUSH_HOSTS.some((host) => host.test(url.hostname));
  } catch {
    return false;
  }
}

/** Sends through the browser's push service, signed with the server's VAPID keys. */
export function createWebPushSender(vapid: VapidKeys): PushSender {
  return async (target, payload) => {
    try {
      await sendNotification(target, JSON.stringify(payload), {
        vapidDetails: { subject: vapid.subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
        TTL: 6 * 3600,
        timeout: 10_000,
      });
      return 'sent';
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) return 'gone';
      throw error;
    }
  };
}

/** The date and hour a time zone's clocks show at `now`; undefined for an unknown zone. */
export function localTime(now: Date, timeZone: string): { date: string; hour: number } | undefined {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' })
        .formatToParts(now)
        .map((part) => [part.type, part.value]),
    );
    return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
  } catch {
    return undefined;
  }
}

/** Later than this many hours after the chosen one, the day's reminder is skipped instead of sent late. */
const LATE_HOURS = 3;

export function reminderText(language: 'en' | 'tr', streak: number): PushPayload {
  if (language === 'tr') {
    return { title: 'KNO.', body: streak > 0 ? `🔥 ${streak} günlük serin seni bekliyor. Bugünün soruları hazır!` : 'Bugünün soruları hazır. Bir dakikan var mı?', url: '/#today' };
  }
  return { title: 'KNO.', body: streak > 0 ? `🔥 Keep your ${streak}-day streak going. Today's questions are ready!` : "Today's questions are ready. Got a minute?", url: '/#today' };
}

export type PushDeps = {
  now: () => Date;
  sender?: PushSender;
  /** From `daily`: Streak and whether `today` is played. */
  dailyStatus: (userId: string, today: string) => Promise<{ streak: { current: number }; played: boolean } | undefined>;
  logger: Logger;
};

export function createPush(db: Db, deps: PushDeps) {
  return {
    /** Turns the reminder on for one browser; false when the body names an unknown zone or push service. */
    async subscribe(userId: string, body: PushSubscriptionBody): Promise<boolean> {
      const local = localTime(deps.now(), body.timeZone);
      if (!local || !isPushEndpoint(body.endpoint)) return false;
      const values = {
        userId,
        p256dh: body.keys.p256dh,
        auth: body.keys.auth,
        timeZone: body.timeZone,
        hour: body.hour,
        language: body.language,
        // Today's hour has already passed: start tomorrow.
        handledOn: local.hour >= body.hour ? local.date : null,
      };
      await db.insert(pushSubscription).values({ endpoint: body.endpoint, ...values }).onConflictDoUpdate({ target: pushSubscription.endpoint, set: values });
      return true;
    },

    async unsubscribe(userId: string, endpoint: string): Promise<void> {
      await db.delete(pushSubscription).where(and(eq(pushSubscription.userId, userId), eq(pushSubscription.endpoint, endpoint)));
    },

    /** Reminds everyone whose hour has come and who has not played today. */
    async sendDue(): Promise<{ sent: number; gone: number; failed: number }> {
      const report = { sent: 0, gone: 0, failed: 0 };
      if (!deps.sender) return report;
      const now = deps.now();
      for (const row of await db.select().from(pushSubscription)) {
        const local = localTime(now, row.timeZone);
        if (!local || local.hour < row.hour || row.handledOn === local.date) continue;
        // Claim the day first: a second instance or a crash must not remind twice.
        const claimed = await db
          .update(pushSubscription)
          .set({ handledOn: local.date })
          .where(and(eq(pushSubscription.endpoint, row.endpoint), or(isNull(pushSubscription.handledOn), ne(pushSubscription.handledOn, local.date))))
          .returning({ endpoint: pushSubscription.endpoint });
        if (claimed.length === 0 || local.hour >= row.hour + LATE_HOURS) continue;
        try {
          const status = await deps.dailyStatus(row.userId, local.date);
          if (status?.played) continue;
          const result = await deps.sender({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, reminderText(row.language, status?.streak.current ?? 0));
          report[result] += 1;
          if (result === 'gone') await db.delete(pushSubscription).where(eq(pushSubscription.endpoint, row.endpoint));
        } catch (error) {
          report.failed += 1;
          deps.logger.warn({ err: error }, 'reminder not delivered');
        }
      }
      return report;
    },
  };
}
export type Push = ReturnType<typeof createPush>;

export const PUSH_INTERVAL_MS = 5 * 60_000;

/** Checks for due reminders every few minutes; one run at a time, failures are logged. */
export function startPushJob(push: Push, logger: Logger, intervalMs = PUSH_INTERVAL_MS): { stop: () => void } {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const report = await push.sendDue();
      if (report.sent || report.gone || report.failed) logger.info(report, 'daily reminders');
    } catch (error) {
      logger.error({ err: error }, 'reminder job failed');
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

export async function deletePushUserData(db: DbExecutor, userId: string): Promise<void> {
  await db.delete(pushSubscription).where(eq(pushSubscription.userId, userId));
}
