import { boolean, index, pgSchema, primaryKey, smallint, text, timestamp } from 'drizzle-orm/pg-core';
import { accountsUserTable } from '../accounts';

export const knoDuels = pgSchema('kno_duels');

const userRef = (name: string) =>
  text(name)
    .notNull()
    .references(() => accountsUserTable.id, { onDelete: 'cascade' });

/** Two players, the same Questions in the same order. Quizzes and Questions by slug only (AD-2). */
export const duel = knoDuels.table(
  'duel',
  {
    id: text('id').primaryKey(),
    quizSlug: text('quiz_slug').notNull(),
    questionSlugs: text('question_slugs').array().notNull(),
    challengerId: userRef('challenger_id'),
    /** Null while a Duel sent as a link waits for someone to take it. */
    opponentId: text('opponent_id').references(() => accountsUserTable.id, { onDelete: 'cascade' }),
    /** The link `/d/<token>`; null for a Duel sent to a Friend. */
    linkToken: text('link_token').unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [index('duel_challenger_idx').on(table.challengerId), index('duel_opponent_idx').on(table.opponentId)],
);

/** One player's answer; the server decides correctness and the first answer is final. */
export const duelAnswer = knoDuels.table(
  'duel_answer',
  {
    duelId: text('duel_id')
      .notNull()
      .references(() => duel.id, { onDelete: 'cascade' }),
    userId: userRef('user_id'),
    position: smallint('position').notNull(),
    selectedIndex: smallint('selected_index').notNull(),
    correct: boolean('correct').notNull(),
    answeredAt: timestamp('answered_at', { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.duelId, table.userId, table.position] })],
);
