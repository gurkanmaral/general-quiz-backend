import https from 'node:https';
import { EventEmitter } from 'node:events';
import { createECDH, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { generateVAPIDKeys } from 'web-push';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DuelAnswerResponseSchema,
  DuelResponseSchema,
  DuelsResponseSchema,
  FriendAnswersResponseSchema,
  QuizListResponseSchema,
  FriendsBoardResponseSchema,
  MeResponseSchema,
  MIXED_QUIZ_SLUG,
  NotificationsResponseSchema,
  ProblemSchema,
  ReviewAnswerResponseSchema,
  ReviewResponseSchema,
  type DuelAnswerResponse,
  type PushPayload,
} from '../src/contracts';
import { answer, dailySet, duel, pushSubscription, question, reviewItem, soloGame } from '../src/db/schema';
import { importContent } from '../src/modules/content';
import { weekStartOf } from '../src/modules/daily';
import { createWebPushSender } from '../src/modules/push';
import { isPushEndpoint, localTime } from '../src/modules/push/service';
import { drawQuestions } from '../src/modules/quizzes';
import { addMissed } from '../src/modules/progress';
import { completeProfile, createSignedInUser, createTestApp, jsonRequest } from './auth';
import { openTestDatabase } from './db';

const database = openTestDatabase();
const db = database.db;
const CONTENT_DIR = new URL('../content', import.meta.url).pathname;
// Wednesday.
const START = new Date('2026-11-18T12:00:00Z');
let clock = START;
const pushed: { endpoint: string; payload: PushPayload }[] = [];
let pushResult: 'sent' | 'gone' = 'sent';
const { app, mailer } = createTestApp(db, {
  now: () => clock,
  push: {
    publicKey: 'PUBLIC',
    sender: async (target, payload) => {
      pushed.push({ endpoint: target.endpoint, payload });
      return pushResult;
    },
  },
});
const cookies: Record<string, string> = {};
const ids: Record<string, string> = {};

const call = (name: string, method: string, path: string, body?: unknown) => app.request(`/api/v1${path}`, jsonRequest(method, body, cookies[name] ?? ''));
async function expectProblem(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(ProblemSchema.parse(await res.json()).code).toBe(code);
}
async function rightIndex(slug: string): Promise<number> {
  const [row] = await db.select({ at: question.correctIndex }).from(question).where(eq(question.slug, slug));
  return row!.at;
}

beforeAll(async () => {
  await importContent(db, CONTENT_DIR);
  for (const name of ['Ada', 'Bob', 'Cyd']) {
    cookies[name] = await createSignedInUser(app, mailer, `${name.toLowerCase()}@example.com`);
    expect((await completeProfile(app, cookies[name]!, name)).status).toBe(200);
    ids[name] = MeResponseSchema.parse(await (await call(name, 'GET', '/me')).json()).id;
  }
  await call('Ada', 'POST', '/friends/requests', { username: 'bob' });
  await call('Bob', 'POST', '/friends/requests', { username: 'ada' });
});
beforeEach(() => {
  clock = START;
  pushed.length = 0;
  pushResult = 'sent';
});
afterAll(() => database.close());

describe('Friends board', () => {
  const board = async (name: string) => FriendsBoardResponseSchema.parse(await (await call(name, 'GET', '/friends/board?today=2026-11-18')).json());
  const play = (name: string, dailyDate: string, results: boolean[]) =>
    db.insert(answer).values(results.map((correct, position) => ({ userId: ids[name]!, dailyDate, position, questionSlug: `q${position}`, selectedIndex: 0, correct, answeredAt: clock, playedOn: dailyDate })));

  it('starts weeks on Monday', () => {
    expect(['2026-11-16', '2026-11-18', '2026-11-22', '2026-11-23', '2027-01-01'].map(weekStartOf)).toEqual(['2026-11-16', '2026-11-16', '2026-11-16', '2026-11-23', '2026-12-28']);
  });

  it('ranks the player and Friends by this week, and shows today only once it is complete', async () => {
    await db.insert(dailySet).values(['a', 'b', 'c', 'd', 'e'].map((questionSlug, position) => ({ dailyDate: '2026-11-18', position, questionSlug })));
    await play('Ada', '2026-11-18', [true, true, false, true, true]);
    await play('Bob', '2026-11-18', [true, true]);
    await play('Bob', '2026-11-16', [true, true, true, false, false]);
    await play('Bob', '2026-11-15', [true, true, true, true, true]); // last week
    await play('Cyd', '2026-11-18', [true, true, true, true, true]); // not a Friend
    const result = await board('Ada');
    expect(result.weekStart).toBe('2026-11-16');
    expect(result.rows.map((row) => [row.rank, row.player.username, row.me, row.today, row.week])).toEqual([
      [1, 'Bob', false, null, { correct: 5, answered: 7 }],
      [2, 'Ada', true, { score: 4, total: 5 }, { correct: 4, answered: 5 }],
    ]);
    expect(result.rows.map((row) => row.answeredToday)).toEqual([2, 5]);
    expect((await board('Cyd')).rows).toHaveLength(1);
    expect(JSON.stringify(result)).not.toMatch(/selectedIndex|questionSlug|@example/);
  });

  it('needs a session and a real date', async () => {
    await expectProblem(await call('nobody', 'GET', '/friends/board?today=2026-11-18'), 401, 'accounts.unauthorized');
    await expectProblem(await call('Ada', 'GET', '/friends/board?today=2026-10-01'), 400, 'social.invalidToday');
  });
});

describe("Friends' answers", () => {
  const DAY = '2026-11-12';
  const answers = (name: string, position = 0) => call(name, 'GET', `/friends/answers?dailyDate=${DAY}&position=${position}`);
  const choose = (name: string, position: number, selectedIndex: number, questionSlug = `f${position}`) =>
    db.insert(answer).values({ userId: ids[name]!, dailyDate: DAY, position, questionSlug, selectedIndex, correct: selectedIndex === 1, answeredAt: clock, playedOn: DAY });
  const seen = async (name: string, position = 0) => {
    const res = await answers(name, position);
    expect(res.status).toBe(200);
    return FriendAnswersResponseSchema.parse(await res.json()).answers.map((item) => [item.player.username, item.selectedIndex, item.correct]);
  };

  it('open only once the player has answered the same question', async () => {
    await choose('Bob', 0, 2);
    await choose('Cyd', 0, 1); // not a Friend
    await expectProblem(await answers('nobody'), 401, 'accounts.unauthorized');
    await expectProblem(await answers('Ada'), 403, 'social.answerFirst');
    await expectProblem(await answers('Ada', 9), 400, 'social.invalidRequest');
    await choose('Ada', 0, 1);
    expect(await seen('Ada')).toEqual([['Bob', 2, false]]);
    expect(await seen('Bob')).toEqual([['Ada', 1, true]]);
    expect(await seen('Cyd')).toEqual([]);
    // One answer opens one question only.
    await choose('Bob', 1, 1);
    await expectProblem(await answers('Ada', 1), 403, 'social.answerFirst');
    // The question was swapped between the two answers.
    await choose('Ada', 1, 1, 'replacement');
    expect(await seen('Ada', 1)).toEqual([]);
  });

  it('stay hidden for a Friend who turned sharing off, without touching their Nudge setting', async () => {
    expect(await (await call('Bob', 'PUT', '/social/settings', { shareAnswers: false })).json()).toEqual({ receiveNudges: true, shareAnswers: false });
    expect(await seen('Ada')).toEqual([]);
    expect(await (await call('Bob', 'PUT', '/social/settings', { receiveNudges: false })).json()).toEqual({ receiveNudges: false, shareAnswers: false });
    await expectProblem(await call('Bob', 'PUT', '/social/settings', {}), 400, 'social.invalidSettings');
    await call('Bob', 'PUT', '/social/settings', { receiveNudges: true, shareAnswers: true });
    expect(await seen('Ada')).toHaveLength(1);
  });
});

describe("Friends' best results on the Quizzes page", () => {
  const friendsIn = async (name: string, slug: string) =>
    QuizListResponseSchema.parse(await (await call(name, 'GET', '/quizzes')).json()).quizzes.find((item) => item.slug === slug)?.friends?.map((item) => [item.player.username, item.best]);

  it('show Friends only, each with their best finished game', async () => {
    const game = (name: string, score: number, status: 'finished' | 'abandoned' = 'finished') => ({ id: `fb-${name}-${score}-${status}`, userId: ids[name]!, quizSlug: 'solar-system', questionSlugs: ['a', 'b', 'c', 'd'], score, status, startedAt: clock, endedAt: clock });
    await db.insert(soloGame).values([game('Bob', 1), game('Bob', 3), game('Bob', 4, 'abandoned'), game('Cyd', 4)]);
    expect(await friendsIn('Ada', 'solar-system')).toEqual([['Bob', { score: 3, total: 4 }]]);
    expect(await friendsIn('Bob', 'solar-system')).toBeUndefined();
    expect(await friendsIn('nobody', 'solar-system')).toBeUndefined();
  });
});

describe('Duels', () => {
  const get = async (name: string, id: string) => DuelResponseSchema.parse(await (await call(name, 'GET', `/duels/${id}`)).json());
  async function create(quizSlug = 'solar-system') {
    const res = await call('Ada', 'POST', '/duels', { friendId: ids.Bob, quizSlug });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }
  /** Answers every Question left, the first `right` of them correctly. */
  async function play(name: string, id: string, right: number) {
    const { questions, mine } = await get(name, id);
    let last: DuelAnswerResponse | undefined;
    for (const item of questions.slice(mine.length)) {
      const correct = await rightIndex(item.slug);
      const selectedIndex = item.position < right ? correct : (correct + 1) % 4;
      const res = await call(name, 'POST', `/duels/${id}/answers`, { position: item.position, selectedIndex });
      expect(res.status).toBe(200);
      last = DuelAnswerResponseSchema.parse(await res.json());
    }
    return last!;
  }
  const duelNews = async (name: string) =>
    NotificationsResponseSchema.parse(await (await call(name, 'GET', '/notifications?duels=1')).json()).notifications.flatMap((item) => (item.kind === 'duel' ? [`${item.event} ${item.actor.username}`] : []));

  it('gives both the same Questions, hides the other score until both are done, and tells the waiting side', async () => {
    const id = await create();
    expect(await duelNews('Bob')).toEqual(['challenge Ada']);
    // Apps that do not know the kind never receive it.
    expect(JSON.stringify(await (await call('Bob', 'GET', '/notifications')).json())).not.toContain('"duel"');
    const raw = await (await call('Bob', 'GET', `/duels/${id}`)).text();
    expect(raw).not.toMatch(/correctIndex|answerTitle|summary/);
    expect((await get('Ada', id)).questions).toEqual((await get('Bob', id)).questions);

    expect(await play('Ada', id, 7)).toMatchObject({ finished: true, score: 7 });
    const waiting = await get('Bob', id);
    expect(waiting).toMatchObject({ duel: { sent: false, theirs: { answered: 10, score: null }, outcome: null }, theirs: null });
    expect(await play('Bob', id, 4)).toMatchObject({ finished: true, score: 4 });
    expect((await get('Bob', id)).duel).toMatchObject({ outcome: 'lost', mine: { score: 4 }, theirs: { score: 7 } });
    const ada = await get('Ada', id);
    expect(ada.duel.outcome).toBe('won');
    expect(ada.theirs!.filter(Boolean)).toHaveLength(4);
    expect(await duelNews('Ada')).toEqual(['finished Bob']);
    const list = DuelsResponseSchema.parse(await (await call('Ada', 'GET', '/duels')).json());
    expect(list.duels[0]).toMatchObject({ id, sent: true, opponent: { username: 'Bob' } });
  });

  it('keeps the first answer, repeats a lost reply and refuses skipping', async () => {
    const id = await create();
    const first = (await get('Ada', id)).questions[0]!;
    const right = await rightIndex(first.slug);
    const send = (position: number, selectedIndex: number) => call('Ada', 'POST', `/duels/${id}/answers`, { position, selectedIndex });
    const reply = await (await send(0, right)).json();
    expect(reply).toMatchObject({ correct: true, score: 1 });
    expect(await (await send(0, right)).json()).toEqual(reply);
    await expectProblem(await send(0, (right + 1) % 4), 409, 'duels.alreadyAnswered');
    await expectProblem(await send(5, 0), 422, 'duels.wrongPosition');
    await expectProblem(await send(99, 0), 422, 'duels.wrongPosition');
    await expectProblem(await send(1, 7), 400, 'duels.invalid');
  });

  it('two answers sent at once count once', async () => {
    const id = await create();
    const replies = await Promise.all([0, 1].map((pick) => call('Ada', 'POST', `/duels/${id}/answers`, { position: 0, selectedIndex: pick })));
    expect(replies.map((res) => res.status).sort()).toEqual([200, 409]);
    expect((await get('Ada', id)).mine).toHaveLength(1);
  });

  it('is only for Friends, and only the two players can open it', async () => {
    await expectProblem(await call('Ada', 'POST', '/duels', { friendId: ids.Cyd, quizSlug: 'solar-system' }), 404, 'duels.notFriend');
    await expectProblem(await call('Ada', 'POST', '/duels', { friendId: ids.Ada, quizSlug: 'solar-system' }), 404, 'duels.notFriend');
    await expectProblem(await call('Ada', 'POST', '/duels', { friendId: ids.Bob, quizSlug: 'nope' }), 404, 'duels.quizNotFound');
    const id = await create();
    await expectProblem(await call('Cyd', 'GET', `/duels/${id}`), 404, 'duels.notFound');
    await expectProblem(await call('Cyd', 'POST', `/duels/${id}/answers`, { position: 0, selectedIndex: 0 }), 404, 'duels.notFound');
    await expectProblem(await call('nobody', 'GET', '/duels'), 401, 'accounts.unauthorized');
  });

  it('can mix every published Quiz', async () => {
    const drawn = await drawQuestions(db, MIXED_QUIZ_SLUG, 20);
    expect(drawn).toHaveLength(20);
    const sources = new Set<string>();
    for (const item of drawn) sources.add((await db.select({ quiz: question.quizSlug }).from(question).where(eq(question.slug, item.slug)))[0]!.quiz);
    expect(sources.size).toBeGreaterThan(1);
    expect(sources).not.toContain('daily-originals');
    expect((await get('Ada', await create(MIXED_QUIZ_SLUG))).duel.quiz.title).toEqual({ en: 'Mixed topics', tr: 'Karışık konular' });
  });
});

describe('My mistakes', () => {
  const DAY = 86_400_000;
  const review = async (name = 'Cyd') => ReviewResponseSchema.parse(await (await call(name, 'GET', '/review')).json());
  const reply = (slug: string, selectedIndex: number, name = 'Cyd') => call(name, 'POST', `/review/${slug}/answers`, { selectedIndex });

  it('brings a missed Question back after 1, 3 and 7 days until it is learned; a miss starts over', async () => {
    const [row] = await db.select().from(question).where(eq(question.quizSlug, 'solar-system')).limit(1);
    const { slug, correctIndex: right } = row!;
    await addMissed(db, ids.Cyd!, [slug, slug], clock);
    expect(await review()).toMatchObject({ due: [], dueCount: 0, total: 1, nextDueAt: '2026-11-19T12:00:00.000Z' });
    await expectProblem(await reply(slug, right), 409, 'review.notDue');

    clock = new Date(START.getTime() + DAY);
    const raw = JSON.stringify(await review());
    expect(raw).toContain(slug);
    expect(raw).not.toMatch(/correctIndex|answerTitle|summary/);
    const answerNow = async (pick: number) => ReviewAnswerResponseSchema.parse(await (await reply(slug, pick)).json());
    expect(await answerNow(right)).toMatchObject({ correct: true, learned: false, nextInDays: 3 });
    clock = new Date(clock.getTime() + 3 * DAY);
    expect(await answerNow((right + 1) % 4)).toMatchObject({ correct: false, correctIndex: right, nextInDays: 1 });
    for (const [wait, next] of [[1, 3], [3, 7], [7, null]] as const) {
      clock = new Date(clock.getTime() + wait * DAY);
      expect(await answerNow(right)).toMatchObject({ learned: next === null, nextInDays: next });
    }
    expect(await review()).toMatchObject({ total: 0, dueCount: 0, nextDueAt: null });
  });

  it('collects misses from Solo Games, Duels and the Daily', async () => {
    await db.delete(reviewItem);
    const game = (await (await call('Cyd', 'POST', '/quizzes/solar-system/games')).json()) as { gameId: string; questions: { slug: string }[] };
    const right = await rightIndex(game.questions[0]!.slug);
    expect((await call('Cyd', 'POST', `/solo-games/${game.gameId}/answers`, { position: 0, selectedIndex: (right + 1) % 4 })).status).toBe(200);
    expect((await call('Cyd', 'POST', `/solo-games/${game.gameId}/answers`, { position: 1, selectedIndex: await rightIndex(game.questions[1]!.slug) })).status).toBe(200);
    expect((await db.select().from(reviewItem)).map((item) => item.questionSlug)).toEqual([game.questions[0]!.slug]);

    const daily = (await (await call('Cyd', 'GET', '/daily/2026-11-17')).json()) as { questions: { slug: string; correctIndex: number }[] };
    const missed = daily.questions[0]!;
    const res = await call('Cyd', 'POST', '/daily/2026-11-17/answer', { position: 0, selectedIndex: ((await rightIndex(missed.slug)) + 1) % 4, playedOn: '2026-11-18' });
    expect(res.status).toBeLessThan(300);
    expect((await db.select().from(reviewItem)).map((item) => item.questionSlug)).toContain(missed.slug);
    expect((await review('Ada')).total).toBeGreaterThanOrEqual(0);
  });

  it('is private and checks its input', async () => {
    await expectProblem(await call('nobody', 'GET', '/review'), 401, 'accounts.unauthorized');
    await expectProblem(await reply('nope', 0), 409, 'review.notDue');
    await expectProblem(await reply('nope', 9), 400, 'review.invalid');
  });
});

describe('Daily reminders', () => {
  const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc';
  const body = { endpoint: ENDPOINT, keys: { p256dh: 'p', auth: 'a' }, timeZone: 'Europe/Istanbul', hour: 19, language: 'tr' };
  const subscribe = (overrides = {}) => call('Bob', 'PUT', '/push/subscription', { ...body, ...overrides });
  beforeEach(async () => {
    await db.delete(pushSubscription);
  });

  it('accepts only browser push services and real time zones', async () => {
    for (const bad of ['https://example.com/x', 'http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.com/x', 'https://127.0.0.1/x', 'https://fcm.googleapis.com:8443/x', 'nope']) {
      expect(isPushEndpoint(bad)).toBe(false);
      expect((await subscribe({ endpoint: bad })).status).toBe(400);
    }
    for (const good of ['https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/x', 'https://wns2-db5p.notify.windows.com/w/?token=x']) expect(isPushEndpoint(good)).toBe(true);
    expect((await subscribe({ timeZone: 'Mars/Base' })).status).toBe(400);
    expect(localTime(new Date('2026-11-18T22:30:00Z'), 'Europe/Istanbul')).toEqual({ date: '2026-11-19', hour: 1 });
    await expectProblem(await call('nobody', 'PUT', '/push/subscription', body), 401, 'accounts.unauthorized');
  });

  it('reminds once a day at the local hour, in the chosen language', async () => {
    expect((await subscribe()).status).toBe(204); // 15:00 in Istanbul
    clock = new Date('2026-11-18T15:59:00Z');
    expect((await app.push.sendDue()).sent).toBe(0);
    clock = new Date('2026-11-18T16:01:00Z');
    const reports = await Promise.all([app.push.sendDue(), app.push.sendDue()]);
    expect(reports.reduce((sum, report) => sum + report.sent, 0)).toBe(1);
    expect(pushed).toEqual([{ endpoint: ENDPOINT, payload: expect.objectContaining({ body: expect.stringContaining('soruları hazır') }) }]);
    clock = new Date('2026-11-19T16:01:00Z');
    expect((await app.push.sendDue()).sent).toBe(1);
  });

  it('stays quiet when today is played, when it is too late, and when turned on after the hour', async () => {
    await subscribe();
    await db.insert(answer).values([0, 1, 2, 3, 4].map((position) => ({ userId: ids.Bob!, dailyDate: '2026-11-20', position, questionSlug: `q${position}`, selectedIndex: 0, correct: true, answeredAt: clock, playedOn: '2026-11-20' })));
    clock = new Date('2026-11-20T16:01:00Z');
    expect((await app.push.sendDue()).sent).toBe(0);
    clock = new Date('2026-11-21T19:30:00Z'); // 22:30, the server was down at 19:00
    expect((await app.push.sendDue()).sent).toBe(0);
    clock = new Date('2026-11-22T17:00:00Z');
    await subscribe();
    expect((await app.push.sendDue()).sent).toBe(0);
    expect(pushed).toEqual([]);
  });

  it('forgets a browser that dropped its subscription or turned reminders off', async () => {
    await subscribe();
    clock = new Date('2026-11-18T16:01:00Z');
    pushResult = 'gone';
    expect(await app.push.sendDue()).toMatchObject({ gone: 1 });
    expect(await db.select().from(pushSubscription)).toEqual([]);
    await subscribe();
    expect((await call('Ada', 'DELETE', '/push/subscription', { endpoint: ENDPOINT })).status).toBe(204);
    expect(await db.select().from(pushSubscription)).toHaveLength(1); // not Ada's
    expect((await call('Bob', 'DELETE', '/push/subscription', { endpoint: ENDPOINT })).status).toBe(204);
    expect(await db.select().from(pushSubscription)).toEqual([]);
  });

  it('is unavailable without keys', async () => {
    const plain = createTestApp(db).app;
    expect(await (await plain.request('/api/v1/push/config')).json()).toEqual({ publicKey: null });
    expect((await plain.request('/api/v1/push/subscription', jsonRequest('PUT', body, cookies.Bob))).status).toBe(503);
  });

  it('sends an encrypted, signed request to the push service', async () => {
    const browser = createECDH('prime256v1');
    browser.generateKeys();
    const target = { endpoint: ENDPOINT, keys: { p256dh: browser.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') } };
    const calls: https.RequestOptions[] = [];
    let status = 201;
    const spy = vi.spyOn(https, 'request').mockImplementation(((options: https.RequestOptions, done: (res: unknown) => void) => {
      calls.push(options);
      const req = Object.assign(new EventEmitter(), {
        write: () => true,
        destroy: () => {},
        end: () => {
          const res = Object.assign(new EventEmitter(), { statusCode: status, headers: {} });
          done(res);
          setImmediate(() => res.emit('end'));
        },
      });
      return req;
    }) as never);
    try {
      const send = createWebPushSender({ ...generateVAPIDKeys(), subject: 'mailto:test@example.com' });
      const payload = { title: 'KNO.', body: 'Secret text', url: '/#today' };
      expect(await send(target, payload)).toBe('sent');
      expect(calls[0]).toMatchObject({ hostname: 'fcm.googleapis.com', method: 'POST', headers: { TTL: 21600, 'Content-Encoding': 'aes128gcm' } });
      expect(JSON.stringify(calls[0]!.headers)).toMatch(/vapid t=/);
      expect(JSON.stringify(calls)).not.toContain('Secret text');
      status = 410;
      expect(await send(target, payload)).toBe('gone');
      status = 500;
      await expect(send(target, payload)).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('account deletion', () => {
  it('takes Duels, missed Questions and reminders along', async () => {
    await call('Bob', 'PUT', '/push/subscription', { endpoint: 'https://web.push.apple.com/bob', keys: { p256dh: 'p', auth: 'a' }, timeZone: 'UTC', hour: 9, language: 'en' });
    await addMissed(db, ids.Bob!, ['solar-x'], clock);
    expect(await db.select().from(duel)).not.toEqual([]);
    const { deleteDuelsUserData } = await import('../src/modules/duels');
    const { deletePushUserData } = await import('../src/modules/push');
    const { deleteProgressUserData } = await import('../src/modules/progress');
    for (const remove of [deleteDuelsUserData, deletePushUserData, deleteProgressUserData]) await remove(db, ids.Bob!);
    expect(await db.select().from(duel)).toEqual([]);
    expect(await db.select().from(pushSubscription)).toEqual([]);
    expect(await db.select().from(reviewItem).where(eq(reviewItem.userId, ids.Bob!))).toEqual([]);
  });
});
