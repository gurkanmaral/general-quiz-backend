import { and, asc, desc, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { DUEL_SIZE, type DuelAnswerBody, type DuelAnswerResponse, type DuelPreview, type DuelResponse, type DuelSummary, type LocalizedText, type PlayerCard } from '../../contracts';
import type { Db, DbExecutor } from '../../db/client';
import { uuidv7 } from '../../db/ids';
import type { PublishedQuestion } from '../quizzes';
import { duel, duelAnswer } from './schema';

/** How many Duels the list shows. */
export const DUEL_LIST_SIZE = 20;

/** What Duels need from other modules, plugged in by the app (AD-2). */
export type DuelDeps = {
  now: () => Date;
  areFriends: (userId: string, otherId: string) => Promise<boolean>;
  cards: (ids: readonly string[]) => Promise<Map<string, PlayerCard>>;
  quiz: (slug: string) => Promise<{ slug: string; title: LocalizedText } | undefined>;
  titles: (slugs: readonly string[]) => Promise<Map<string, LocalizedText>>;
  draw: (quizSlug: string, count: number) => Promise<{ slug: string }[]>;
  questions: (db: DbExecutor, slugs: readonly string[]) => Promise<Map<string, PublishedQuestion>>;
  newToken: () => string;
  notify: (toId: string, fromId: string, data: { duelId: string; event: 'challenge' | 'finished'; quizTitle: LocalizedText }) => Promise<void>;
  onMissed: (db: DbExecutor, userId: string, questionSlug: string, at: Date) => Promise<void>;
};

type Row = typeof duel.$inferSelect;
type AnswerRow = typeof duelAnswer.$inferSelect;
export type CreateDuelResult = { ok: true; id: string } | { ok: false; reason: 'notFriend' | 'quizNotFound' };
export type AcceptDuelResult = { ok: true; id: string } | { ok: false; reason: 'notFound' | 'taken' | 'profileIncomplete' };
export type DuelAnswerResult = { ok: true; response: DuelAnswerResponse } | { ok: false; reason: 'notFound' | 'wrongPosition' | 'alreadyAnswered' };

const otherOf = (row: Row, userId: string) => (row.challengerId === userId ? row.opponentId : row.challengerId);

export function createDuels(db: Db, deps: DuelDeps) {
  async function titlesOf(rows: readonly Row[]): Promise<Map<string, LocalizedText>> {
    return deps.titles([...new Set(rows.map((row) => row.quizSlug))]);
  }

  async function summaries(userId: string, rows: readonly Row[], answers: readonly AnswerRow[]): Promise<DuelSummary[]> {
    const [players, titles] = await Promise.all([deps.cards(rows.flatMap((row) => otherOf(row, userId) ?? [])), titlesOf(rows)]);
    return rows.flatMap((row): DuelSummary[] => {
      const otherId = otherOf(row, userId);
      const opponent = otherId ? players.get(otherId) : null;
      if (opponent === undefined) return [];
      const total = row.questionSlugs.length;
      const side = (id: string | null) => {
        const own = answers.filter((item) => item.duelId === row.id && item.userId === id);
        return { answered: own.length, score: own.filter((item) => item.correct).length };
      };
      const mine = side(userId);
      const theirs = side(otherId);
      const done = mine.answered >= total && theirs.answered >= total;
      return [
        {
          id: row.id,
          quiz: { slug: row.quizSlug, title: titles.get(row.quizSlug) ?? { en: row.quizSlug } },
          opponent,
          linkToken: opponent ? null : row.linkToken,
          sent: row.challengerId === userId,
          total,
          mine,
          theirs: { answered: theirs.answered, score: done ? theirs.score : null },
          outcome: !done ? null : mine.score > theirs.score ? 'won' : mine.score < theirs.score ? 'lost' : 'draw',
          createdAt: row.createdAt.toISOString(),
        },
      ];
    });
  }

  const ownDuel = (userId: string, id: string) => and(eq(duel.id, id), or(eq(duel.challengerId, userId), eq(duel.opponentId, userId)));

  return {
    /** Challenges a Friend; without one, the Duel waits for whoever opens its link first. */
    async create(userId: string, friendId: string | null, quizSlug: string): Promise<CreateDuelResult> {
      if (friendId && !(await deps.areFriends(userId, friendId))) return { ok: false, reason: 'notFriend' };
      const quiz = await deps.quiz(quizSlug);
      const drawn = quiz ? await deps.draw(quizSlug, DUEL_SIZE) : [];
      if (!quiz || drawn.length === 0) return { ok: false, reason: 'quizNotFound' };
      const at = deps.now();
      const id = uuidv7(at.getTime());
      await db.insert(duel).values({ id, quizSlug, questionSlugs: drawn.map((item) => item.slug), challengerId: userId, opponentId: friendId, linkToken: friendId ? null : deps.newToken(), createdAt: at });
      if (friendId) await deps.notify(friendId, userId, { duelId: id, event: 'challenge', quizTitle: quiz.title });
      return { ok: true, id };
    },

    /** What a Duel link shows, also signed out. The challenger's score is the one to beat. */
    async preview(token: string, viewerId?: string): Promise<DuelPreview | undefined> {
      const [row] = await db.select().from(duel).where(eq(duel.linkToken, token)).limit(1);
      if (!row) return undefined;
      const [players, titles, answers] = await Promise.all([
        deps.cards([row.challengerId]),
        titlesOf([row]),
        db.select().from(duelAnswer).where(and(eq(duelAnswer.duelId, row.id), eq(duelAnswer.userId, row.challengerId))),
      ]);
      const challenger = players.get(row.challengerId);
      if (!challenger) return undefined;
      const total = row.questionSlugs.length;
      return {
        challenger: { username: challenger.username, avatar: challenger.avatar },
        quiz: { slug: row.quizSlug, title: titles.get(row.quizSlug) ?? { en: row.quizSlug } },
        total,
        score: answers.length >= total ? answers.filter((item) => item.correct).length : null,
        taken: row.opponentId !== null,
        duelId: viewerId && (viewerId === row.challengerId || viewerId === row.opponentId) ? row.id : null,
      };
    },

    /** Takes a Duel by its link: the first other player gets it. For its two players it just opens. */
    async accept(userId: string, token: string): Promise<AcceptDuelResult> {
      const [row] = await db.select().from(duel).where(eq(duel.linkToken, token)).limit(1);
      if (!row) return { ok: false, reason: 'notFound' };
      if (row.challengerId === userId || row.opponentId === userId) return { ok: true, id: row.id };
      if (!(await deps.cards([userId])).has(userId)) return { ok: false, reason: 'profileIncomplete' };
      const taken = await db.update(duel).set({ opponentId: userId }).where(and(eq(duel.id, row.id), isNull(duel.opponentId))).returning({ id: duel.id });
      if (taken.length > 0) return { ok: true, id: row.id };
      const [now] = await db.select({ opponentId: duel.opponentId }).from(duel).where(eq(duel.id, row.id)).limit(1);
      return now?.opponentId === userId ? { ok: true, id: row.id } : { ok: false, reason: 'taken' };
    },

    /** `open`: include Duels nobody has taken yet (clients that can show them ask for them). */
    async list(userId: string, open = false): Promise<DuelSummary[]> {
      const rows = await db
        .select()
        .from(duel)
        .where(and(or(eq(duel.challengerId, userId), eq(duel.opponentId, userId)), open ? undefined : isNotNull(duel.opponentId)))
        .orderBy(desc(duel.id))
        .limit(DUEL_LIST_SIZE);
      if (rows.length === 0) return [];
      const answers = await db.select().from(duelAnswer).where(inArray(duelAnswer.duelId, rows.map((row) => row.id)));
      return summaries(userId, rows, answers);
    },

    async get(userId: string, id: string): Promise<DuelResponse | undefined> {
      const [row] = await db.select().from(duel).where(ownDuel(userId, id)).limit(1);
      if (!row) return undefined;
      const [answers, questions] = await Promise.all([
        db.select().from(duelAnswer).where(eq(duelAnswer.duelId, id)).orderBy(asc(duelAnswer.position)),
        deps.questions(db, row.questionSlugs),
      ]);
      const [summary] = await summaries(userId, [row], answers);
      if (!summary) return undefined;
      const resultsOf = (playerId: string) => answers.filter((item) => item.userId === playerId).map((item) => item.correct);
      return {
        duel: summary,
        questions: row.questionSlugs.map((slug, position) => {
          const { difficulty, eyebrow, text, options } = questions.get(slug)!;
          return { position, slug, difficulty, eyebrow, text, options };
        }),
        mine: resultsOf(userId),
        theirs: summary.outcome ? resultsOf(otherOf(row, userId)!) : null,
      };
    },

    /** Answers the player's next Question. The same pick again repeats the reply (it may have been lost). */
    async answer(userId: string, id: string, body: DuelAnswerBody): Promise<DuelAnswerResult> {
      const outcome = await db.transaction(async (tx) => {
        const [row] = await tx.select().from(duel).where(ownDuel(userId, id)).for('update').limit(1);
        if (!row) return { ok: false, reason: 'notFound' } as const;
        const answers = await tx.select().from(duelAnswer).where(eq(duelAnswer.duelId, id));
        const own = answers.filter((item) => item.userId === userId);
        const stored = own.find((item) => item.position === body.position);
        if (stored && stored.selectedIndex !== body.selectedIndex) return { ok: false, reason: 'alreadyAnswered' } as const;
        const slug = row.questionSlugs[body.position];
        if (!slug || (!stored && body.position !== own.length)) return { ok: false, reason: 'wrongPosition' } as const;
        const question = (await deps.questions(tx, [slug])).get(slug)!;
        const correct = body.selectedIndex === question.correctIndex;
        if (!stored) {
          const at = deps.now();
          await tx.insert(duelAnswer).values({ duelId: id, userId, position: body.position, selectedIndex: body.selectedIndex, correct, answeredAt: at });
          if (!correct) await deps.onMissed(tx, userId, slug, at);
        }
        const total = row.questionSlugs.length;
        const answered = own.length + (stored ? 0 : 1);
        const finished = answered >= total;
        return {
          ok: true,
          row,
          // The other side waits for this result only if they were done first.
          tellOther: !stored && finished && answers.length - own.length >= total,
          response: {
            position: body.position,
            correct,
            correctIndex: question.correctIndex,
            answerTitle: question.answerTitle,
            summary: question.summary,
            score: own.filter((item) => item.correct).length + (!stored && correct ? 1 : 0),
            finished,
          },
        } as const;
      });
      if (!outcome.ok) return outcome;
      const otherId = otherOf(outcome.row, userId);
      if (outcome.tellOther && otherId) {
        const quizTitle = (await titlesOf([outcome.row])).get(outcome.row.quizSlug) ?? { en: outcome.row.quizSlug };
        await deps.notify(otherId, userId, { duelId: id, event: 'finished', quizTitle });
      }
      return { ok: true, response: outcome.response };
    },
  };
}
export type Duels = ReturnType<typeof createDuels>;

/** Account deletion (FR-4): a Duel goes with either player. */
export async function deleteDuelsUserData(db: DbExecutor, userId: string): Promise<void> {
  await db.delete(duel).where(or(eq(duel.challengerId, userId), eq(duel.opponentId, userId)));
}
