import { and, asc, count, eq, gt, lte, min, sql } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import {
  REVIEW_BATCH,
  REVIEW_INTERVALS_DAYS,
  REVIEW_PROBLEM_CODES,
  ReviewAnswerBodySchema,
  type ReviewAnswerResponse,
  type ReviewResponse,
} from '../../contracts';
import type { Db, DbExecutor } from '../../db/client';
import { problem } from '../../http/problem';
import { questionsBySlug } from '../quizzes';
import { reviewItem } from './schema';

const DAY_MS = 86_400_000;
const inDays = (at: Date, days: number) => new Date(at.getTime() + days * DAY_MS);

/** A missed Question starts over: it comes back after the first interval. */
export async function addMissed(db: DbExecutor, userId: string, questionSlugs: readonly string[], at: Date): Promise<void> {
  if (questionSlugs.length === 0) return;
  const dueAt = inDays(at, REVIEW_INTERVALS_DAYS[0]);
  await db
    .insert(reviewItem)
    .values([...new Set(questionSlugs)].map((questionSlug) => ({ userId, questionSlug, step: 0, dueAt })))
    .onConflictDoUpdate({ target: [reviewItem.userId, reviewItem.questionSlug], set: { step: 0, dueAt: sql`excluded.due_at` } });
}

export async function dueReview(db: DbExecutor, userId: string, at: Date): Promise<ReviewResponse> {
  const due = and(eq(reviewItem.userId, userId), lte(reviewItem.dueAt, at));
  const [rows, [dueRow], [all], [next]] = await Promise.all([
    db.select({ slug: reviewItem.questionSlug }).from(reviewItem).where(due).orderBy(asc(reviewItem.dueAt), asc(reviewItem.questionSlug)).limit(REVIEW_BATCH),
    db.select({ n: count() }).from(reviewItem).where(due),
    db.select({ n: count() }).from(reviewItem).where(eq(reviewItem.userId, userId)),
    db.select({ at: min(reviewItem.dueAt) }).from(reviewItem).where(and(eq(reviewItem.userId, userId), gt(reviewItem.dueAt, at))),
  ]);
  const questions = await questionsBySlug(db, rows.map((row) => row.slug));
  return {
    due: rows.flatMap(({ slug }) => {
      const found = questions.get(slug);
      return found ? [{ slug, category: found.category, eyebrow: found.eyebrow, text: found.text, options: found.options }] : [];
    }),
    dueCount: dueRow?.n ?? 0,
    total: all?.n ?? 0,
    nextDueAt: dueRow?.n ? null : (next?.at?.toISOString() ?? null),
  };
}

/** Answers a due Question: right moves it to the next interval (or out), wrong starts it over. */
export async function answerReview(db: Db, userId: string, questionSlug: string, selectedIndex: number, at: Date): Promise<ReviewAnswerResponse | undefined> {
  return db.transaction(async (tx) => {
    const key = and(eq(reviewItem.userId, userId), eq(reviewItem.questionSlug, questionSlug));
    const [item] = await tx.select().from(reviewItem).where(and(key, lte(reviewItem.dueAt, at))).for('update').limit(1);
    const found = (await questionsBySlug(tx, [questionSlug])).get(questionSlug);
    if (!item || !found) return undefined;
    const correct = selectedIndex === found.correctIndex;
    const step = correct ? item.step + 1 : 0;
    const nextInDays = REVIEW_INTERVALS_DAYS[step] ?? null;
    if (nextInDays === null) await tx.delete(reviewItem).where(key);
    else await tx.update(reviewItem).set({ step, dueAt: inDays(at, nextInDays) }).where(key);
    return { correct, correctIndex: found.correctIndex, answerTitle: found.answerTitle, summary: found.summary, learned: nextInDays === null, nextInDays };
  });
}

/** `/api/v1/review`: the player's missed Questions that are due again. */
export function reviewRoutes({ db, now, requireUser }: { db: Db; now: () => Date; requireUser: (c: Context) => Promise<{ id: string }> }) {
  return new Hono()
    .get('/', async (c) => {
      const user = await requireUser(c);
      return c.json((await dueReview(db, user.id, now())) satisfies ReviewResponse);
    })
    .post('/:slug/answers', async (c) => {
      const user = await requireUser(c);
      const body = ReviewAnswerBodySchema.safeParse(await c.req.json().catch(() => undefined));
      if (!body.success) return problem(c, { status: 400, code: REVIEW_PROBLEM_CODES.invalid, title: 'Invalid answer', detail: 'Send { selectedIndex: 0-3 }.' });
      const result = await answerReview(db, user.id, c.req.param('slug'), body.data.selectedIndex, now());
      if (!result) return problem(c, { status: 409, code: REVIEW_PROBLEM_CODES.notDue, title: 'Not due', detail: 'This Question is not up for review now.' });
      return c.json(result satisfies ReviewAnswerResponse);
    });
}
