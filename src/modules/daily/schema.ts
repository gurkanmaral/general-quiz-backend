import { boolean, date, integer, pgSchema, primaryKey, smallint, text, timestamp } from 'drizzle-orm/pg-core';
import { accountsUserTable } from '../accounts';

export const knoDaily = pgSchema('kno_daily');

/** Repeating rotation; Question slugs reference `kno_quizzes.question` by id only (AD-2). */
export const rotation = knoDaily.table('rotation', {
  position: integer('position').primaryKey(),
  questionSlug: text('question_slug').notNull(),
  anchor: date('anchor', { mode: 'string' }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Explicit Question for one Daily Date; overrides the rotation. */
export const scheduleEntry = knoDaily.table('schedule_entry', {
  dailyDate: date('daily_date', { mode: 'string' }).primaryKey(),
  questionSlug: text('question_slug').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A signed-in player's answer to one question of a Daily Date (FR-8: one row per player, date and
 * position, first answer final). The only cross-module reference is the user id (AD-2); rows go with the account.
 */
export const answer = knoDaily.table(
  'answer',
  {
    userId: text('user_id')
      .notNull()
      .references(() => accountsUserTable.id, { onDelete: 'cascade' }),
    dailyDate: date('daily_date', { mode: 'string' }).notNull(),
    /** Which of the day's questions (0 = the scheduled one; single-question days only have 0). */
    position: smallint('position').notNull().default(0),
    questionSlug: text('question_slug').notNull(),
    selectedIndex: smallint('selected_index').notNull(),
    correct: boolean('correct').notNull(),
    answeredAt: timestamp('answered_at', { withTimezone: true }).notNull(),
    /** The player's local date when answering (AD-5); drives the 3-day repair rule. */
    playedOn: date('played_on', { mode: 'string' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.dailyDate, table.position] })],
);

/**
 * A Question picked automatically for a Daily Date that had nothing scheduled (FR-37). Kept apart
 * from `schedule_entry`, which the import rewrites, so a fallback Daily never changes once played.
 */
export const fallbackAssignment = knoDaily.table('fallback_assignment', {
  dailyDate: date('daily_date', { mode: 'string' }).primaryKey(),
  questionSlug: text('question_slug').notNull(),
  assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The questions of one Daily Date in play order, stored the first time the date is served so the
 * set never changes once played. Position 0 is the scheduled question; the rest come from the
 * Daily pool, one per island where it allows. Dates before DAILY_FIVE_SINCE have no rows.
 */
export const dailySet = knoDaily.table(
  'daily_set',
  {
    dailyDate: date('daily_date', { mode: 'string' }).notNull(),
    position: smallint('position').notNull(),
    questionSlug: text('question_slug').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.dailyDate, table.position] })],
);
