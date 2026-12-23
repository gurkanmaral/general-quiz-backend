import { date, index, pgSchema, smallint, text, timestamp } from 'drizzle-orm/pg-core';
import { accountsUserTable } from '../accounts';

export const knoPush = pgSchema('kno_push');

/** One browser that asked for the daily reminder. */
export const pushSubscription = knoPush.table(
  'subscription',
  {
    endpoint: text('endpoint').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => accountsUserTable.id, { onDelete: 'cascade' }),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    timeZone: text('time_zone').notNull(),
    hour: smallint('hour').notNull(),
    language: text('language', { enum: ['en', 'tr'] }).notNull(),
    /** The local date already handled, so a day is never reminded twice. */
    handledOn: date('handled_on', { mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('push_subscription_user_idx').on(table.userId)],
);
