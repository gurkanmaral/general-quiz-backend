import { and, asc, eq, gte, inArray, lte, notInArray, sql } from 'drizzle-orm';
import { DAILY_FIVE_SINCE, DAILY_QUESTION_COUNT, isCalendarDate, type DailyPlay, type DailyQuestion, type DailyResponse, type Streak } from '../../contracts';
import { computeStreak, dayNumber, daysBetween, rotationSlug, type DailyRotation } from '../../shared';
import type { DbExecutor } from '../../db/client';
import { anyChanged, excluded } from '../../db/upsert';
import { answer, dailySet, fallbackAssignment, rotation, scheduleEntry } from './schema';

/** Supplied by the app factory (from the quizzes module) so `daily` does not import `quizzes`. */
export type QuestionLookup = (slug: string) => Promise<DailyQuestion | undefined>;
/** Published Daily-pool Question slugs (from `quizzes`), the fallback pool (FR-37). */
export type DailyPool = () => Promise<string[]>;

/** Largest real UTC offset (UTC+14, Line Islands); the smallest is UTC−12. */
const MAX_OFFSET_MS = 14 * 60 * 60 * 1000;
/** AD-5 accepts local dates for offsets UTC−14 … UTC+14 (a margin beyond the real UTC−12). */
const MIN_OFFSET_MS = -14 * 60 * 60 * 1000;

/** The latest date that is "today" somewhere on Earth at `now`. */
export function latestDailyDate(now: Date): string {
  return new Date(now.getTime() + MAX_OFFSET_MS).toISOString().slice(0, 10);
}

/** The earliest date that can still be "today" somewhere at `now` (AD-5). */
export function earliestDailyDate(now: Date): string {
  return new Date(now.getTime() + MIN_OFFSET_MS).toISOString().slice(0, 10);
}

/** AD-5 for a player's "today": a real date that is the local date for some UTC offset right now. */
export function isTodaySomewhere(date: string, now: Date): boolean {
  return isCalendarDate(date) && date >= earliestDailyDate(now) && date <= latestDailyDate(now);
}

/**
 * A Daily Date can be answered on `playedOn` when it is that day or any earlier day (the Library,
 * FR-7). Plays later than the repair window are stored but do not count for the Streak (FR-11).
 */
export function isAnswerable(dailyDate: string, playedOn: string): boolean {
  const late = daysBetween(dailyDate, playedOn);
  return Number.isFinite(late) && late >= 0;
}

type AnswerRow = typeof answer.$inferSelect;

function toPlay(row: AnswerRow): DailyPlay {
  return {
    dailyDate: row.dailyDate,
    position: row.position,
    questionSlug: row.questionSlug,
    selectedIndex: row.selectedIndex,
    correct: row.correct,
    answeredAt: row.answeredAt.toISOString(),
    playedOn: row.playedOn,
  };
}

/**
 * Daily Dates whose questions are all answered: as many distinct positions as the date's stored
 * set (a date without one, such as any date before DAILY_FIVE_SINCE, has a single question).
 */
export function completeDates(plays: readonly DailyPlay[], setSizes: ReadonlyMap<string, number>): string[] {
  const answered = new Map<string, Set<number>>();
  for (const play of plays) {
    const positions = answered.get(play.dailyDate) ?? new Set<number>();
    positions.add(play.position);
    answered.set(play.dailyDate, positions);
  }
  return [...answered]
    .filter(([dailyDate, positions]) => positions.size >= (setSizes.get(dailyDate) ?? 1))
    .map(([dailyDate]) => dailyDate)
    .sort();
}

/** The Streak counts complete Daily Dates only, on the day the last of their questions was answered. */
function streakOf(plays: readonly DailyPlay[], complete: readonly string[], today: string): Streak {
  return streakFrom(finishedDates(plays, complete), today);
}

/** Each complete Daily Date with the local day its last question was answered. */
function finishedDates(plays: readonly DailyPlay[], complete: readonly string[]): Map<string, string> {
  const done = new Set(complete);
  const finishedOn = new Map<string, string>();
  for (const play of plays) {
    if (!done.has(play.dailyDate)) continue;
    const seen = finishedOn.get(play.dailyDate);
    if (!seen || play.playedOn > seen) finishedOn.set(play.dailyDate, play.playedOn);
  }
  return finishedOn;
}

function streakFrom(finished: ReadonlyMap<string, string>, today: string): Streak {
  return computeStreak([...finished].map(([dailyDate, playedOn]) => ({ dailyDate, playedOn })), today);
}

/** Days in a row that both players finished, by the same rules as one player's Streak. */
export function sharedStreak(a: DailyStatus, b: DailyStatus, today: string): number {
  const both = new Map<string, string>();
  for (const [date, on] of a.finished) {
    const other = b.finished.get(date);
    if (other) both.set(date, on > other ? on : other);
  }
  return streakFrom(both, today).current;
}

/** Stored set sizes for the given Daily Dates. */
async function setSizesOf(db: DbExecutor, dates: readonly string[]): Promise<Map<string, number>> {
  if (dates.length === 0) return new Map();
  const rows = await db
    .select({ dailyDate: dailySet.dailyDate, size: sql<number>`count(*)::int` })
    .from(dailySet)
    .where(inArray(dailySet.dailyDate, [...new Set(dates)]))
    .groupBy(dailySet.dailyDate);
  return new Map(rows.map((row) => [row.dailyDate, row.size]));
}

/** Completion and Streak of one player's plays. */
async function progressOf(db: DbExecutor, plays: readonly DailyPlay[], today: string): Promise<{ complete: string[]; streak: Streak }> {
  const complete = completeDates(plays, await setSizesOf(db, plays.map((play) => play.dailyDate)));
  return { complete, streak: streakOf(plays, complete, today) };
}

/** A Daily-pool question as the set builder sees it. */
export type SetCandidate = { slug: string; category: string };

/** FNV-1a: a stable tie-break so the same date and pool always give the same set. */
function hashOf(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * The questions of a five-question Daily: `first` (the scheduled one), then pool questions from
 * islands not yet in the set, least used first; when there are not enough islands, any least-used
 * question fills the rest. Questions pinned to later dates (`reserved`) are used only as a last
 * resort. Deterministic for the same inputs.
 */
export function pickDailySet(
  first: SetCandidate,
  pool: readonly SetCandidate[],
  uses: ReadonlyMap<string, number>,
  reserved: ReadonlySet<string>,
  dailyDate: string,
  size = DAILY_QUESTION_COUNT,
): string[] {
  const rank = (a: SetCandidate, b: SetCandidate) =>
    (uses.get(a.slug) ?? 0) - (uses.get(b.slug) ?? 0) || hashOf(dailyDate + a.slug) - hashOf(dailyDate + b.slug) || a.slug.localeCompare(b.slug);
  const others = pool.filter((candidate) => candidate.slug !== first.slug);
  const free = others.filter((candidate) => !reserved.has(candidate.slug)).sort(rank);
  const pinned = others.filter((candidate) => reserved.has(candidate.slug)).sort(rank);
  const picked = [first];
  const islands = new Set([first.category]);
  for (const list of [free, pinned]) {
    for (const candidate of list) {
      if (picked.length >= size) break;
      if (islands.has(candidate.category)) continue;
      picked.push(candidate);
      islands.add(candidate.category);
    }
  }
  for (const candidate of [...free, ...pinned]) {
    if (picked.length >= size) break;
    if (!picked.includes(candidate)) picked.push(candidate);
  }
  return picked.map((candidate) => candidate.slug);
}

export type MergeResult = { plays: DailyPlay[]; complete: string[]; streak: Streak; merged: number; skipped: number };

/** A local play the server can accept: real dates in order, nothing after "today" anywhere, nothing answered in the future. */
function isPlausible(play: DailyPlay, now: Date): boolean {
  const latest = latestDailyDate(now);
  const answeredAt = Date.parse(play.answeredAt);
  return (
    isCalendarDate(play.dailyDate) &&
    isCalendarDate(play.playedOn) &&
    play.dailyDate <= play.playedOn &&
    play.playedOn <= latest &&
    Number.isFinite(answeredAt) &&
    answeredAt <= now.getTime() + 60_000
  );
}

export type AnswerResult =
  | { ok: true; play: DailyPlay; correctIndex: number; streak: Streak }
  | { ok: false; reason: 'notScheduled' | 'alreadyAnswered' | 'invalidPosition' };

/**
 * AD-5 for reads: a real `YYYY-MM-DD` that is not after the latest "today on Earth".
 * Past dates are valid (the Library reads them); only future Dailies stay hidden.
 */
export function isAcceptableDailyDate(dailyDate: string, now: Date): boolean {
  return isCalendarDate(dailyDate) && dailyDate <= latestDailyDate(now);
}

async function readRotation(db: DbExecutor): Promise<DailyRotation | undefined> {
  const rows = await db.select().from(rotation).orderBy(asc(rotation.position));
  const first = rows[0];
  return first ? { anchor: first.anchor, questions: rows.map((row) => row.questionSlug) } : undefined;
}

/**
 * Candidate slugs in priority order: the explicit schedule entry, a fallback already stored for
 * the date (so a played fallback Daily never changes), then (before DAILY_FIVE_SINCE) the rotation.
 */
export async function scheduledSlugs(db: DbExecutor, dailyDate: string): Promise<string[]> {
  const [entry] = await db.select().from(scheduleEntry).where(eq(scheduleEntry.dailyDate, dailyDate)).limit(1);
  const [fallback] = await db.select().from(fallbackAssignment).where(eq(fallbackAssignment.dailyDate, dailyDate)).limit(1);
  const current = await readRotation(db);
  // Five-question Dailies start from the whole pool instead (`firstQuestion`), so days don't repeat weekly.
  const fromRotation = current && dailyDate < DAILY_FIVE_SINCE ? rotationSlug(current, dailyDate) : undefined;
  return [entry?.questionSlug, fallback?.questionSlug, fromRotation].filter((slug): slug is string => Boolean(slug));
}

/**
 * The fallback Question for an unscheduled Daily Date (FR-37): among published Daily-pool
 * Questions not used by the schedule, the rotation or another fallback, the one at
 * `dayNumber(date) mod count` in slug order. When every pool Question is used, the whole pool is
 * cycled the same way. Deterministic for the same stored state.
 */
export function pickFallback(pool: readonly string[], used: ReadonlySet<string>, dailyDate: string): string | undefined {
  const unused = pool.filter((slug) => !used.has(slug));
  const candidates = unused.length ? unused : [...pool];
  if (candidates.length === 0) return undefined;
  candidates.sort();
  const n = candidates.length;
  return candidates[((dayNumber(dailyDate) % n) + n) % n];
}

async function usedSlugs(db: DbExecutor): Promise<Set<string>> {
  const [entries, rotated, fallbacks] = await Promise.all([
    db.select({ slug: scheduleEntry.questionSlug }).from(scheduleEntry),
    db.select({ slug: rotation.questionSlug }).from(rotation),
    db.select({ slug: fallbackAssignment.questionSlug }).from(fallbackAssignment),
  ]);
  return new Set([...entries, ...rotated, ...fallbacks].map((row) => row.slug));
}

export function createDailyService(db: DbExecutor, lookupQuestion: QuestionLookup, dailyPool: DailyPool = async () => [], onMissed?: (db: DbExecutor, userId: string, questionSlug: string, at: Date) => Promise<void>) {
  /** Stores a fallback for `dailyDate`; a concurrent request that stored one first wins. */
  async function assignFallback(dailyDate: string): Promise<DailyQuestion | undefined> {
    const slug = pickFallback(await dailyPool(), await usedSlugs(db), dailyDate);
    if (!slug) return undefined;
    await db.insert(fallbackAssignment).values({ dailyDate, questionSlug: slug }).onConflictDoNothing({ target: fallbackAssignment.dailyDate });
    const [stored] = await db.select().from(fallbackAssignment).where(eq(fallbackAssignment.dailyDate, dailyDate)).limit(1);
    return stored ? lookupQuestion(stored.questionSlug) : undefined;
  }

  /** Pool questions with their islands; unpublished slugs drop out. */
  async function candidates(): Promise<SetCandidate[]> {
    const found = await Promise.all((await dailyPool()).map(async (slug) => ({ slug, question: await lookupQuestion(slug) })));
    return found.flatMap(({ slug, question }) => (question ? [{ slug, category: question.category }] : []));
  }

  /** How often each question already appears in a stored set, and the slugs pinned to later dates (past ones may fill sets again). */
  async function usage(dailyDate: string): Promise<{ uses: Map<string, number>; reserved: Set<string> }> {
    const [counts, pinned, rotated] = await Promise.all([
      db.select({ slug: dailySet.questionSlug, uses: sql<number>`count(*)::int` }).from(dailySet).groupBy(dailySet.questionSlug),
      db.select({ slug: scheduleEntry.questionSlug, dailyDate: scheduleEntry.dailyDate }).from(scheduleEntry),
      db.select({ slug: rotation.questionSlug }).from(rotation),
    ]);
    // The rotation's questions were already asked week after week, so they start one use behind the rest.
    const uses = new Map(rotated.map((row) => [row.slug, 1]));
    for (const row of counts) uses.set(row.slug, (uses.get(row.slug) ?? 0) + row.uses);
    return {
      uses,
      reserved: new Set(pinned.filter((row) => row.dailyDate > dailyDate).map((row) => row.slug)),
    };
  }

  /**
   * The stored set of a date, built and stored on first use; a stored question that is no longer
   * published is replaced at its position (so positions, and answers to them, stay put).
   */
  async function questionsOf(dailyDate: string, first: DailyQuestion): Promise<DailyQuestion[]> {
    let rows = await db.select().from(dailySet).where(eq(dailySet.dailyDate, dailyDate)).orderBy(asc(dailySet.position));
    if (rows.length === 0) {
      const { uses, reserved } = await usage(dailyDate);
      const slugs = pickDailySet({ slug: first.slug, category: first.category }, await candidates(), uses, reserved, dailyDate);
      await db
        .insert(dailySet)
        .values(slugs.map((questionSlug, position) => ({ dailyDate, position, questionSlug })))
        .onConflictDoNothing();
      rows = await db.select().from(dailySet).where(eq(dailySet.dailyDate, dailyDate)).orderBy(asc(dailySet.position));
    }
    const questions: DailyQuestion[] = [];
    for (const row of rows) {
      const question = await lookupQuestion(row.questionSlug);
      if (question) {
        questions.push(question);
        continue;
      }
      const taken = new Set(rows.map((other) => other.questionSlug));
      const { uses, reserved } = await usage(dailyDate);
      const pool = (await candidates()).filter((candidate) => !taken.has(candidate.slug));
      const [replacement] = pickDailySet({ slug: '', category: '' }, pool, uses, reserved, dailyDate, 2).slice(1);
      const next = replacement ? await lookupQuestion(replacement) : undefined;
      if (!next) continue;
      await db.update(dailySet).set({ questionSlug: next.slug }).where(and(eq(dailySet.dailyDate, dailyDate), eq(dailySet.position, row.position)));
      questions.push(next);
    }
    return questions.length ? questions : [first];
  }

  /** The first question of a five-question Daily nobody scheduled: the stored set's, or the least-used pool question. */
  async function poolFirst(dailyDate: string): Promise<DailyQuestion | undefined> {
    const [stored] = await db.select().from(dailySet).where(eq(dailySet.dailyDate, dailyDate)).orderBy(asc(dailySet.position)).limit(1);
    const kept = stored ? await lookupQuestion(stored.questionSlug) : undefined;
    if (kept) return kept;
    const { uses, reserved } = await usage(dailyDate);
    const [slug] = pickDailySet({ slug: '', category: '' }, await candidates(), uses, reserved, dailyDate, 2).slice(1);
    return slug ? lookupQuestion(slug) : undefined;
  }

  return {
    /**
     * The Daily for a date: an entry whose Question is no longer published falls back to the
     * stored fallback, then the rotation (before DAILY_FIVE_SINCE) or the least-used pool question;
     * with none of these a fallback is picked and stored (FR-37). Callers validate the date first (AD-5), so future dates never get one.
     */
    async getDaily(dailyDate: string): Promise<DailyResponse | undefined> {
      const first = await this.firstQuestion(dailyDate);
      if (!first) return undefined;
      if (dailyDate < DAILY_FIVE_SINCE) return { dailyDate, question: first, questions: [first] };
      const questions = await questionsOf(dailyDate, first);
      return { dailyDate, question: questions[0]!, questions };
    },

    /** The scheduled (first) question of a date: entry, stored fallback, rotation or pool, or a new fallback. */
    async firstQuestion(dailyDate: string): Promise<DailyQuestion | undefined> {
      for (const slug of await scheduledSlugs(db, dailyDate)) {
        const question = await lookupQuestion(slug);
        if (question) return question;
      }
      if (dailyDate >= DAILY_FIVE_SINCE) return poolFirst(dailyDate);
      // A stored fallback whose Question was unpublished is replaced (only that stale row).
      const [stale] = await db.select().from(fallbackAssignment).where(eq(fallbackAssignment.dailyDate, dailyDate)).limit(1);
      if (stale) {
        await db
          .delete(fallbackAssignment)
          .where(and(eq(fallbackAssignment.dailyDate, dailyDate), eq(fallbackAssignment.questionSlug, stale.questionSlug)));
      }
      return assignFallback(dailyDate);
    },

    /** Every answered Daily of a player (oldest first) and the Streak as of the player's `today`. */
    async getHistory(userId: string, today: string): Promise<{ plays: DailyPlay[]; complete: string[]; streak: Streak }> {
      const rows = await db.select().from(answer).where(eq(answer.userId, userId)).orderBy(asc(answer.dailyDate), asc(answer.position));
      const plays = rows.map(toPlay);
      return { plays, ...(await progressOf(db, plays, today)) };
    },

    /**
     * Records a player's answer; the first answer per Daily Date is final (FR-8). Correctness is
     * decided here against the scheduled Question (AD-3). Callers validate dates first (AD-5).
     */
    async answer(userId: string, dailyDate: string, input: { position: number; selectedIndex: number; playedOn: string }, now: Date): Promise<AnswerResult> {
      const daily = await this.getDaily(dailyDate);
      if (!daily) return { ok: false, reason: 'notScheduled' };
      const question = daily.questions[input.position];
      if (!question) return { ok: false, reason: 'invalidPosition' };
      const inserted = await db
        .insert(answer)
        .values({
          userId,
          dailyDate,
          position: input.position,
          questionSlug: question.slug,
          selectedIndex: input.selectedIndex,
          correct: input.selectedIndex === question.correctIndex,
          answeredAt: now,
          playedOn: input.playedOn,
        })
        .onConflictDoNothing({ target: [answer.userId, answer.dailyDate, answer.position] })
        .returning();
      const row = inserted[0];
      if (!row) return { ok: false, reason: 'alreadyAnswered' };
      if (!row.correct) await onMissed?.(db, userId, question.slug, now);
      const { streak } = await this.getHistory(userId, input.playedOn);
      return { ok: true, play: toPlay(row), correctIndex: question.correctIndex, streak };
    },

    /**
     * Adds a browser's signed-out history (FR-3, AD-4): missing Daily Dates are added and on a
     * conflict the earliest `answeredAt` wins. Correctness is re-decided against the answered
     * Question when the server still has it; otherwise the local result is kept.
     */
    async merge(userId: string, today: string, plays: readonly DailyPlay[], now: Date): Promise<MergeResult> {
      const byDate = new Map<string, DailyPlay>();
      let skipped = 0;
      for (const play of plays) {
        if (!isPlausible(play, now)) {
          skipped += 1;
          continue;
        }
        const key = `${play.dailyDate}#${play.position}`;
        const seen = byDate.get(key);
        if (!seen || Date.parse(play.answeredAt) < Date.parse(seen.answeredAt)) byDate.set(key, play);
      }
      const questions = new Map<string, DailyQuestion | undefined>();
      const rows = [];
      for (const play of byDate.values()) {
        if (!questions.has(play.questionSlug)) questions.set(play.questionSlug, await lookupQuestion(play.questionSlug));
        const question = questions.get(play.questionSlug);
        rows.push({
          userId,
          dailyDate: play.dailyDate,
          position: play.position,
          questionSlug: play.questionSlug,
          selectedIndex: play.selectedIndex,
          correct: question ? play.selectedIndex === question.correctIndex : play.correct,
          answeredAt: new Date(play.answeredAt),
          playedOn: play.playedOn,
        });
      }
      let merged = 0;
      if (rows.length) {
        const written = await db
          .insert(answer)
          .values(rows)
          .onConflictDoUpdate({
            target: [answer.userId, answer.dailyDate, answer.position],
            set: {
              questionSlug: excluded(answer.questionSlug),
              selectedIndex: excluded(answer.selectedIndex),
              correct: excluded(answer.correct),
              answeredAt: excluded(answer.answeredAt),
              playedOn: excluded(answer.playedOn),
            },
            setWhere: sql`excluded.answered_at < ${answer.answeredAt}`,
          })
          .returning({ questionSlug: answer.questionSlug, correct: answer.correct });
        merged = written.length;
        for (const row of written) if (!row.correct) await onMissed?.(db, userId, row.questionSlug, now);
      }
      const history = await this.getHistory(userId, today);
      return { ...history, merged, skipped };
    },
  };
}
export type DailyService = ReturnType<typeof createDailyService>;

export type ScheduleInput = {
  rotation: DailyRotation;
  entries: readonly { dailyDate: string; questionSlug: string }[];
};
export type ScheduleSyncReport = { rotation: { written: number; removed: number }; entries: { written: number; removed: number } };

/**
 * Makes the stored schedule match `input` exactly: rotation upserted by position, entries by Daily
 * Date, and positions/entries absent from `input` deleted (schedule rows hold no answers).
 */
export async function syncSchedule(db: DbExecutor, input: ScheduleInput): Promise<ScheduleSyncReport> {
  const dates = input.entries.map((entry) => entry.dailyDate);
  const duplicate = dates.find((date, index) => dates.indexOf(date) !== index);
  if (duplicate) throw new Error(`Duplicate schedule entry for ${duplicate}`);
  const report: ScheduleSyncReport = { rotation: { written: 0, removed: 0 }, entries: { written: 0, removed: 0 } };
  const now = sql`now()`;
  for (const [position, questionSlug] of input.rotation.questions.entries()) {
    const rows = await db
      .insert(rotation)
      .values({ position, questionSlug, anchor: input.rotation.anchor })
      .onConflictDoUpdate({
        target: rotation.position,
        set: { questionSlug: excluded(rotation.questionSlug), anchor: excluded(rotation.anchor), updatedAt: now },
        setWhere: anyChanged([rotation.questionSlug, rotation.anchor]),
      })
      .returning({ position: rotation.position });
    report.rotation.written += rows.length;
  }
  const removed = await db
    .delete(rotation)
    .where(gte(rotation.position, input.rotation.questions.length))
    .returning({ position: rotation.position });
  report.rotation.removed = removed.length;

  for (const entry of input.entries) {
    const rows = await db
      .insert(scheduleEntry)
      .values(entry)
      .onConflictDoUpdate({
        target: scheduleEntry.dailyDate,
        set: { questionSlug: excluded(scheduleEntry.questionSlug), updatedAt: now },
        setWhere: anyChanged([scheduleEntry.questionSlug]),
      })
      .returning({ dailyDate: scheduleEntry.dailyDate });
    report.entries.written += rows.length;
  }
  const removedEntries = await db
    .delete(scheduleEntry)
    .where(dates.length ? notInArray(scheduleEntry.dailyDate, dates) : undefined)
    .returning({ dailyDate: scheduleEntry.dailyDate });
  report.entries.removed = removedEntries.length;
  return report;
}

/** What Friends may see of a player's Daily (FR-23): the Streak and whether `today` is played — never the answer. */
export type DailyStatus = { streak: Streak; played: boolean; finished: ReadonlyMap<string, string> };

/** Daily status of several players as of the viewer's local `today` (AD-5). */
export async function dailyStatusOf(db: DbExecutor, userIds: readonly string[], today: string): Promise<Map<string, DailyStatus>> {
  const result = new Map<string, DailyStatus>();
  if (userIds.length === 0) return result;
  const rows = await db.select().from(answer).where(inArray(answer.userId, [...new Set(userIds)])).orderBy(asc(answer.dailyDate));
  const plays = new Map<string, DailyPlay[]>(userIds.map((id) => [id, []]));
  for (const row of rows) plays.get(row.userId)?.push(toPlay(row));
  const sizes = await setSizesOf(db, rows.map((row) => row.dailyDate));
  for (const [id, list] of plays) {
    const complete = completeDates(list, sizes);
    const finished = finishedDates(list, complete);
    result.set(id, { streak: streakFrom(finished, today), played: complete.includes(today), finished });
  }
  return result;
}

/** Monday of the week `date` is in. */
export function weekStartOf(date: string): string {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() - ((at.getUTCDay() + 6) % 7));
  return at.toISOString().slice(0, 10);
}

export type DailyWeek = { today: { score: number; total: number } | null; answeredToday: number; week: { correct: number; answered: number } };

/** Daily results of several players from Monday to `today`; `today` counts once it is complete. */
export async function dailyWeekOf(db: DbExecutor, userIds: readonly string[], today: string): Promise<Map<string, DailyWeek>> {
  const result = new Map<string, DailyWeek>(userIds.map((id) => [id, { today: null, answeredToday: 0, week: { correct: 0, answered: 0 } }]));
  if (userIds.length === 0) return result;
  const [rows, sizes] = await Promise.all([
    db
      .select({
        userId: answer.userId,
        dailyDate: answer.dailyDate,
        answered: sql<number>`count(*)::int`,
        correct: sql<number>`(count(*) filter (where ${answer.correct}))::int`,
      })
      .from(answer)
      .where(and(inArray(answer.userId, [...new Set(userIds)]), gte(answer.dailyDate, weekStartOf(today)), lte(answer.dailyDate, today)))
      .groupBy(answer.userId, answer.dailyDate),
    setSizesOf(db, [today]),
  ]);
  const size = sizes.get(today) ?? 1;
  for (const row of rows) {
    const entry = result.get(row.userId)!;
    entry.week.correct += row.correct;
    entry.week.answered += row.answered;
    if (row.dailyDate === today) entry.answeredToday = row.answered;
    if (row.dailyDate === today && row.answered >= size) entry.today = { score: row.correct, total: size };
  }
  return result;
}

export type DailyChoice = { questionSlug: string; selectedIndex: number; correct: boolean };

/** What several players chose for one Daily question. Callers decide who may see it. */
export async function dailyChoicesOf(db: DbExecutor, userIds: readonly string[], dailyDate: string, position: number): Promise<Map<string, DailyChoice>> {
  const rows = await db
    .select({ userId: answer.userId, questionSlug: answer.questionSlug, selectedIndex: answer.selectedIndex, correct: answer.correct })
    .from(answer)
    .where(and(inArray(answer.userId, [...userIds]), eq(answer.dailyDate, dailyDate), eq(answer.position, position)));
  return new Map(rows.map(({ userId, ...choice }) => [userId, choice]));
}

/** Removes every Daily answer of a player; runs inside the account-deletion transaction (FR-4). */
export async function deleteDailyUserData(db: DbExecutor, userId: string): Promise<void> {
  await db.delete(answer).where(eq(answer.userId, userId));
}

/** Accounts with at least one answered Daily (a Ranked Account source for Rarity, FR-19). */
export async function dailyPlayerIds(db: DbExecutor): Promise<string[]> {
  const rows = await db.selectDistinct({ userId: answer.userId }).from(answer);
  return rows.map((row) => row.userId);
}

/** Daily Dates the import must see covered ahead of time (Story 6.2). */
export const SCHEDULE_HORIZON_DAYS = 14;

/**
 * How many of the `days` Daily Dates after `today` the schedule covers with an explicit entry or
 * the rotation; uncovered dates will get a fallback Question (FR-37).
 */
export function scheduleCoverage(input: ScheduleInput, today: string, days = SCHEDULE_HORIZON_DAYS): { covered: number; days: number; uncovered: string[] } {
  const entryDates = new Set(input.entries.map((entry) => entry.dailyDate));
  const uncovered: string[] = [];
  const start = Date.parse(`${today}T00:00:00Z`);
  for (let offset = 1; offset <= days; offset += 1) {
    const date = new Date(start + offset * 86_400_000).toISOString().slice(0, 10);
    if (!entryDates.has(date) && !rotationSlug(input.rotation, date)) uncovered.push(date);
  }
  return { covered: days - uncovered.length, days, uncovered };
}
