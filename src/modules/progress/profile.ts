import { and, asc, eq, inArray } from 'drizzle-orm';
import type { EquippedTitle, ProfileAward, ProfileQuiz, QuestionDifficulty } from '../../contracts';
import type { DbExecutor } from '../../db/client';
import { awardDefinitions, publishedQuestionIndex, quizAwards, quizCategories, quizTitles, type AwardDefinition } from '../quizzes';
import { rarityOf } from './rarity';
import { correctQuestion, equippedTitle, userAward } from './schema';
import { answersLeft, describeUnlockRule } from './unlocks';

function toEquipped(definition: AwardDefinition): EquippedTitle {
  return { slug: definition.slug, name: definition.name, icon: definition.icon };
}

/** The Title a player shows next to their name, or null (FR-18). */
export async function getEquippedTitle(db: DbExecutor, userId: string): Promise<EquippedTitle | null> {
  const [row] = await db.select().from(equippedTitle).where(eq(equippedTitle.userId, userId)).limit(1);
  if (!row) return null;
  const definition = (await awardDefinitions(db, [row.awardSlug])).get(row.awardSlug);
  return definition ? toEquipped(definition) : null;
}

/** The equipped Titles of several players (players without one are left out). */
export async function getEquippedTitles(db: DbExecutor, userIds: readonly string[]): Promise<Map<string, EquippedTitle>> {
  const result = new Map<string, EquippedTitle>();
  if (userIds.length === 0) return result;
  const rows = await db.select().from(equippedTitle).where(inArray(equippedTitle.userId, [...new Set(userIds)]));
  const definitions = await awardDefinitions(db, [...new Set(rows.map((row) => row.awardSlug))]);
  for (const row of rows) {
    const definition = definitions.get(row.awardSlug);
    if (definition) result.set(row.userId, toEquipped(definition));
  }
  return result;
}

export type EquipResult = { ok: true; title: EquippedTitle | null } | { ok: false };

/** Equips one earned Title, or none with `null` (FR-18). Badges and unearned Titles are refused. */
export async function equipTitle(db: DbExecutor, userId: string, slug: string | null): Promise<EquipResult> {
  if (slug === null) {
    await db.delete(equippedTitle).where(eq(equippedTitle.userId, userId));
    return { ok: true, title: null };
  }
  const [earned] = await db
    .select()
    .from(userAward)
    .where(and(eq(userAward.userId, userId), eq(userAward.awardSlug, slug)))
    .limit(1);
  const definition = earned ? (await awardDefinitions(db, [slug])).get(slug) : undefined;
  if (definition?.kind !== 'title') return { ok: false };
  await db
    .insert(equippedTitle)
    .values({ userId, awardSlug: slug })
    .onConflictDoUpdate({ target: equippedTitle.userId, set: { awardSlug: slug, updatedAt: new Date() } });
  return { ok: true, title: toEquipped(definition) };
}

/**
 * A player's Badges and Titles grouped by Quiz, with Rarity (FR-20). On one's own Profile every
 * published item is listed, unearned ones with how to earn them; for others, only earned items.
 * Earned items stay even after they are withdrawn from content.
 */
export async function profileAwards(db: DbExecutor, userId: string, own: boolean): Promise<ProfileQuiz[]> {
  const earnedRows = await db.select().from(userAward).where(eq(userAward.userId, userId)).orderBy(asc(userAward.earnedAt));
  const earnedAt = new Map(earnedRows.map((row) => [row.awardSlug, row.earnedAt]));
  const earnedDefinitions = await awardDefinitions(db, [...earnedAt.keys()]);
  const definitions = own ? await quizAwards(db) : [];
  const bySlug = new Map<string, AwardDefinition>(definitions.map((entry) => [entry.slug, entry]));
  for (const [slug, entry] of earnedDefinitions) if (!bySlug.has(slug)) bySlug.set(slug, entry);

  const items = [...bySlug.values()].sort((a, b) => a.quizSlug.localeCompare(b.quizSlug) || (a.kind === b.kind ? 0 : a.kind === 'badge' ? -1 : 1));
  const slugs = [...new Set(items.map((entry) => entry.quizSlug))];
  const [rarities, titles, categories, published, correctRows] = await Promise.all([
    rarityOf(db, items.map((entry) => entry.slug)),
    quizTitles(db, slugs),
    quizCategories(db, slugs),
    own ? publishedQuestionIndex(db, slugs) : new Map<string, Map<string, QuestionDifficulty>>(),
    own ? db.select({ quizSlug: correctQuestion.quizSlug, slug: correctQuestion.questionSlug }).from(correctQuestion).where(eq(correctQuestion.userId, userId)) : [],
  ]);
  const correct = new Map<string, Set<string>>();
  for (const row of correctRows) correct.set(row.quizSlug, (correct.get(row.quizSlug) ?? new Set()).add(row.slug));

  const groups = new Map<string, ProfileQuiz>();
  for (const entry of items) {
    const at = earnedAt.get(entry.slug);
    const left = !at && own ? answersLeft(entry.unlock, { correct: correct.get(entry.quizSlug) ?? new Set(), published: published.get(entry.quizSlug) ?? new Map(), gamesWon: 0 }) : undefined;
    const award: ProfileAward = {
      slug: entry.slug,
      kind: entry.kind,
      quizSlug: entry.quizSlug,
      name: entry.name,
      description: entry.description,
      icon: entry.icon,
      rarity: rarities.get(entry.slug)!,
      earned: Boolean(at),
      earnedAt: at ? at.toISOString() : null,
      howToEarn: !at && own ? describeUnlockRule(entry.unlock) : null,
      ...(left ? { remaining: left } : {}),
    };
    const group = groups.get(entry.quizSlug) ?? { slug: entry.quizSlug, title: titles.get(entry.quizSlug) ?? { en: entry.quizSlug }, category: categories.get(entry.quizSlug), awards: [] };
    group.awards.push(award);
    groups.set(entry.quizSlug, group);
  }
  return [...groups.values()].sort((a, b) => a.title.en.localeCompare(b.title.en));
}
