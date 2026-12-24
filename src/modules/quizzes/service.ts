import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { MIXED_QUIZ_SLUG, QUESTION_CATEGORIES, type AwardKind, type AwardSummary, type UnlockRule, type DailyQuestion, type LocalizedText, type QuestionCategory, type QuestionDifficulty, type QuestionTheme, type QuizSummary } from '../../contracts';
import type { DbExecutor } from '../../db/client';
import { anyChanged, excluded } from '../../db/upsert';
import { award, question, quiz } from './schema';

/** A published Question as imported: the Daily shape plus its Difficulty. */
export type PublishedQuestion = DailyQuestion & { difficulty: QuestionDifficulty };

/** A published Badge or Title as imported. */
export type PublishedAward = {
  slug: string;
  kind: AwardKind;
  name: LocalizedText;
  description: LocalizedText;
  icon: string;
  unlock: UnlockRule;
};

/** An award definition as `progress` reads it. */
export type AwardDefinition = PublishedAward & { quizSlug: string; status: 'published' | 'unpublished' };

export type PublishedQuiz = {
  slug: string;
  kind: 'quiz' | 'dailyPool';
  title: LocalizedText;
  description?: LocalizedText;
  category?: QuestionCategory;
  theme?: QuestionTheme;
  expertShare: number;
  questions: readonly PublishedQuestion[];
  awards: readonly PublishedAward[];
};

export type SyncCounts = { written: number; unpublished: number };
export type QuizzesSyncReport = { quizzes: SyncCounts; questions: SyncCounts; awards: SyncCounts };

type QuestionRow = typeof question.$inferSelect;

function toDailyQuestion(row: QuestionRow): DailyQuestion {
  return {
    slug: row.slug,
    category: row.category as DailyQuestion['category'],
    theme: row.theme as DailyQuestion['theme'],
    correctIndex: row.correctIndex,
    ...row.content,
  };
}

/** A published Question with its correct option, for the Daily (AD-4 exception). */
export async function getPublishedQuestion(db: DbExecutor, slug: string): Promise<DailyQuestion | undefined> {
  const [row] = await db
    .select()
    .from(question)
    .where(and(eq(question.slug, slug), eq(question.status, 'published')))
    .limit(1);
  return row ? toDailyQuestion(row) : undefined;
}

/** Published Daily-only Questions (`dailyPool` quizzes), by slug: the Daily fallback pool (FR-37). */
export async function publishedDailyPoolSlugs(db: DbExecutor): Promise<string[]> {
  const rows = await db
    .select({ slug: question.slug })
    .from(question)
    .innerJoin(quiz, eq(question.quizSlug, quiz.slug))
    .where(and(eq(question.status, 'published'), eq(quiz.status, 'published'), eq(quiz.kind, 'dailyPool')))
    .orderBy(question.slug);
  return rows.map((row) => row.slug);
}

export async function publishedQuestionSlugs(db: DbExecutor): Promise<Set<string>> {
  const rows = await db.select({ slug: question.slug }).from(question).where(eq(question.status, 'published'));
  return new Set(rows.map((row) => row.slug));
}

/**
 * Upserts published quizzes and questions by slug; anything published in the database but absent
 * from `published` becomes `unpublished` (rows are never deleted: players may have answered them).
 */
export async function syncPublishedQuizzes(db: DbExecutor, published: readonly PublishedQuiz[]): Promise<QuizzesSyncReport> {
  const report: QuizzesSyncReport = {
    quizzes: { written: 0, unpublished: 0 },
    questions: { written: 0, unpublished: 0 },
    awards: { written: 0, unpublished: 0 },
  };
  const now = sql`now()`;

  for (const item of published) {
    const columns = [quiz.status, quiz.kind, quiz.title, quiz.description, quiz.category, quiz.theme, quiz.expertShare];
    const written = await db
      .insert(quiz)
      .values({
        slug: item.slug,
        status: 'published',
        kind: item.kind,
        title: item.title,
        description: item.description ?? null,
        category: item.category ?? null,
        theme: item.theme ?? null,
        expertShare: item.expertShare,
      })
      .onConflictDoUpdate({
        target: quiz.slug,
        set: {
          status: excluded(quiz.status),
          kind: excluded(quiz.kind),
          title: excluded(quiz.title),
          description: excluded(quiz.description),
          category: excluded(quiz.category),
          theme: excluded(quiz.theme),
          expertShare: excluded(quiz.expertShare),
          updatedAt: now,
        },
        setWhere: anyChanged(columns),
      })
      .returning({ slug: quiz.slug });
    report.quizzes.written += written.length;

    for (const [position, entry] of item.questions.entries()) {
      const { slug, category, theme, correctIndex, difficulty, ...content } = entry;
      const rows = await db
        .insert(question)
        .values({ slug, quizSlug: item.slug, position, status: 'published', difficulty, category, theme, correctIndex, content })
        .onConflictDoUpdate({
          target: question.slug,
          set: {
            quizSlug: excluded(question.quizSlug),
            position: excluded(question.position),
            status: excluded(question.status),
            difficulty: excluded(question.difficulty),
            category: excluded(question.category),
            theme: excluded(question.theme),
            correctIndex: excluded(question.correctIndex),
            content: excluded(question.content),
            updatedAt: now,
          },
          setWhere: anyChanged([
            question.quizSlug,
            question.position,
            question.status,
            question.difficulty,
            question.category,
            question.theme,
            question.correctIndex,
            question.content,
          ]),
        })
        .returning({ slug: question.slug });
      report.questions.written += rows.length;
    }
    for (const [position, entry] of item.awards.entries()) {
      const rows = await db
        .insert(award)
        .values({ ...entry, quizSlug: item.slug, status: 'published', position })
        .onConflictDoUpdate({
          target: award.slug,
          set: {
            quizSlug: excluded(award.quizSlug),
            kind: excluded(award.kind),
            status: excluded(award.status),
            position: excluded(award.position),
            name: excluded(award.name),
            description: excluded(award.description),
            icon: excluded(award.icon),
            unlock: excluded(award.unlock),
            updatedAt: now,
          },
          setWhere: anyChanged([award.quizSlug, award.kind, award.status, award.position, award.name, award.description, award.icon, award.unlock]),
        })
        .returning({ slug: award.slug });
      report.awards.written += rows.length;
    }
  }

  const quizSlugs = published.map((item) => item.slug);
  const questionSlugs = published.flatMap((item) => item.questions.map((entry) => entry.slug));
  const withdrawnQuestions = await db
    .update(question)
    .set({ status: 'unpublished', updatedAt: now })
    .where(
      and(
        eq(question.status, 'published'),
        questionSlugs.length ? notInArray(question.slug, questionSlugs) : undefined,
      ),
    )
    .returning({ slug: question.slug });
  report.questions.unpublished = withdrawnQuestions.length;
  const withdrawnQuizzes = await db
    .update(quiz)
    .set({ status: 'unpublished', updatedAt: now })
    .where(and(eq(quiz.status, 'published'), quizSlugs.length ? notInArray(quiz.slug, quizSlugs) : undefined))
    .returning({ slug: quiz.slug });
  report.quizzes.unpublished = withdrawnQuizzes.length;
  const awardSlugs = published.flatMap((item) => item.awards.map((entry) => entry.slug));
  const withdrawnAwards = await db
    .update(award)
    .set({ status: 'unpublished', updatedAt: now })
    .where(and(eq(award.status, 'published'), awardSlugs.length ? notInArray(award.slug, awardSlugs) : undefined))
    .returning({ slug: award.slug });
  report.awards.unpublished = withdrawnAwards.length;
  return report;
}


export type ListedQuiz = Omit<QuizSummary, 'best' | 'record' | 'friends'>;


/** Published, listed Quizzes with their published Question counts (FR-13). Quizzes without Questions are hidden. */
export async function listPublishedQuizzes(db: DbExecutor): Promise<ListedQuiz[]> {
  const rows = await db
    .select({
      slug: quiz.slug,
      title: quiz.title,
      description: quiz.description,
      category: quiz.category,
      theme: quiz.theme,
      standardCount: sql<number>`count(*) filter (where ${question.difficulty} = 'standard')`.mapWith(Number),
      expertCount: sql<number>`count(*) filter (where ${question.difficulty} = 'expert')`.mapWith(Number),
    })
    .from(quiz)
    .innerJoin(question, and(eq(question.quizSlug, quiz.slug), eq(question.status, 'published')))
    .where(and(eq(quiz.status, 'published'), eq(quiz.kind, 'quiz')))
    .groupBy(quiz.slug);
  const awards = await quizAwards(db, rows.map((row) => row.slug));
  const order = new Map<string, number>(QUESTION_CATEGORIES.map((category, index) => [category, index]));
  return rows
    .filter((row) => row.category && row.theme && row.description)
    .map((row) => ({
      slug: row.slug,
      title: row.title,
      description: row.description!,
      category: row.category as QuestionCategory,
      theme: row.theme as QuestionTheme,
      questionCount: row.standardCount + row.expertCount,
      standardCount: row.standardCount,
      expertCount: row.expertCount,
      awards: awards
        .filter((entry) => entry.quizSlug === row.slug)
        .map(({ slug, kind, name, icon }): AwardSummary => ({ slug, kind, name, icon })),
    }))
    .sort((a, b) => (order.get(a.category) ?? 99) - (order.get(b.category) ?? 99) || a.title.en.localeCompare(b.title.en));
}

/** Published Questions per Quiz with their Difficulty: what Quiz Records and Unlock Rules count against. */
export async function publishedQuestionIndex(db: DbExecutor, quizSlugs?: readonly string[]): Promise<Map<string, Map<string, QuestionDifficulty>>> {
  const rows = await db
    .select({ quizSlug: question.quizSlug, slug: question.slug, difficulty: question.difficulty })
    .from(question)
    .where(and(eq(question.status, 'published'), quizSlugs ? inArray(question.quizSlug, [...quizSlugs]) : undefined));
  const index = new Map<string, Map<string, QuestionDifficulty>>();
  for (const row of rows) {
    const questions = index.get(row.quizSlug) ?? new Map<string, QuestionDifficulty>();
    questions.set(row.slug, row.difficulty);
    index.set(row.quizSlug, questions);
  }
  return index;
}

/**
 * Badge and Title definitions, Badges first, in file order. Published only unless `withUnpublished`
 * (a player keeps an award even after it is withdrawn).
 */
export async function quizAwards(db: DbExecutor, quizSlugs?: readonly string[], withUnpublished = false): Promise<AwardDefinition[]> {
  if (quizSlugs && quizSlugs.length === 0) return [];
  const rows = await db
    .select()
    .from(award)
    .where(and(withUnpublished ? undefined : eq(award.status, 'published'), quizSlugs ? inArray(award.quizSlug, [...quizSlugs]) : undefined))
    .orderBy(award.quizSlug, award.kind, award.position);
  return rows.map((row) => ({
    slug: row.slug,
    quizSlug: row.quizSlug,
    kind: row.kind,
    status: row.status,
    name: row.name,
    description: row.description,
    icon: row.icon,
    unlock: row.unlock,
  }));
}

/** Badge/Title definitions by slug, published or not (players keep withdrawn items). */
export async function awardDefinitions(db: DbExecutor, slugs: readonly string[]): Promise<Map<string, AwardDefinition>> {
  if (slugs.length === 0) return new Map();
  const rows = await db.select().from(award).where(inArray(award.slug, [...slugs]));
  return new Map(
    rows.map((row) => [
      row.slug,
      { slug: row.slug, quizSlug: row.quizSlug, kind: row.kind, status: row.status, name: row.name, description: row.description, icon: row.icon, unlock: row.unlock },
    ]),
  );
}

/** Quiz titles by slug (any status), for grouping a player's Badges and Titles. */
export async function quizTitles(db: DbExecutor, slugs: readonly string[]): Promise<Map<string, LocalizedText>> {
  if (slugs.length === 0) return new Map();
  const rows = await db.select({ slug: quiz.slug, title: quiz.title }).from(quiz).where(inArray(quiz.slug, [...slugs]));
  return new Map(rows.map((row) => [row.slug, row.title]));
}

export async function quizCategories(db: DbExecutor, slugs: readonly string[]): Promise<Map<string, QuestionCategory>> {
  if (slugs.length === 0) return new Map();
  const rows = await db.select({ slug: quiz.slug, category: quiz.category }).from(quiz).where(inArray(quiz.slug, [...slugs]));
  return new Map(rows.flatMap((row) => (row.category ? [[row.slug, row.category as QuestionCategory] as const] : [])));
}

export const MIXED_QUIZ_TITLE: LocalizedText = { en: 'Mixed topics', tr: 'Karışık konular' };

/** Questions by slug, published or not: a game already drawn stays playable. */
export async function questionsBySlug(db: DbExecutor, slugs: readonly string[]): Promise<Map<string, PublishedQuestion>> {
  if (slugs.length === 0) return new Map();
  const rows = await db.select().from(question).where(inArray(question.slug, [...slugs]));
  return new Map(rows.map((row) => [row.slug, { ...toDailyQuestion(row), difficulty: row.difficulty }]));
}

/** A published, listed Quiz with at least one published Question (or the mixed one), playable in a Lobby or Duel. */
export async function playableQuiz(db: DbExecutor, slug: string): Promise<{ slug: string; title: LocalizedText } | undefined> {
  if (slug === MIXED_QUIZ_SLUG) return { slug, title: MIXED_QUIZ_TITLE };
  const [found] = await db
    .select({ slug: quiz.slug, title: quiz.title })
    .from(quiz)
    .where(and(eq(quiz.slug, slug), eq(quiz.status, 'published'), eq(quiz.kind, 'quiz')))
    .limit(1);
  if (!found) return undefined;
  const [one] = await db
    .select({ slug: question.slug })
    .from(question)
    .where(and(eq(question.quizSlug, slug), eq(question.status, 'published')))
    .limit(1);
  return one ? found : undefined;
}
