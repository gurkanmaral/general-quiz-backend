import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DailyResponseSchema,
  DuelPreviewSchema,
  DuelResponseSchema,
  DuelsResponseSchema,
  FriendsResponseSchema,
  GroupPreviewSchema,
  GroupsResponseSchema,
  GROUPS_PER_PLAYER,
  LOBBY_COMMANDS,
  MeResponseSchema,
  NOTIFICATIONS_NAMESPACE,
  ProblemSchema,
} from '../src/contracts';
import { answer, dailySet, group, lobbyGame, lobbyGamePlayer, question } from '../src/db/schema';
import { importContent } from '../src/modules/content';
import { completeProfile, cookiesFrom, createSignedInUser, createTestApp, jsonRequest } from './auth';
import { ManualClock } from './clock';
import { openTestDatabase, truncateAll } from './db';
import { LobbyClient, until } from './lobbyClients';
import { connected, listen, socketFor } from './realtime';

const database = openTestDatabase();
const db = database.db;
// Wednesday.
const START = new Date('2026-11-18T12:00:00Z');
let clock = START;
const lobbyClock = new ManualClock();
const { app, mailer } = createTestApp(db, { now: () => clock, lobbyClock });
const cookies: Record<string, string> = {};
const ids: Record<string, string> = {};
let server: Awaited<ReturnType<typeof listen>>;

const call = (name: string, method: string, path: string, body?: unknown) => app.request(`/api/v1${path}`, jsonRequest(method, body, cookies[name] ?? ''));
async function expectProblem(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(ProblemSchema.parse(await res.json()).code).toBe(code);
}
const idOf = async (res: Response) => ((await res.json()) as { id: string }).id;
const play = (name: string, dailyDate: string, results: boolean[], playedOn = dailyDate) =>
  db.insert(answer).values(results.map((correct, position) => ({ userId: ids[name]!, dailyDate, position, questionSlug: `q${position}`, selectedIndex: 0, correct, answeredAt: clock, playedOn })));

beforeAll(async () => {
  await truncateAll(db);
  await importContent(db, new URL('../content', import.meta.url).pathname);
  for (const name of ['Ada', 'Bob', 'Cyd']) {
    cookies[name] = await createSignedInUser(app, mailer, `${name.toLowerCase()}@example.com`);
    expect((await completeProfile(app, cookies[name]!, name)).status).toBe(200);
    ids[name] = MeResponseSchema.parse(await (await call(name, 'GET', '/me')).json()).id;
  }
  cookies.New = await createSignedInUser(app, mailer, 'new@example.com');
  await call('Ada', 'POST', '/friends/requests', { username: 'bob' });
  await call('Bob', 'POST', '/friends/requests', { username: 'ada' });
  server = await listen(app);
});
afterAll(async () => {
  await server.close();
  await database.close();
});

describe('Groups', () => {
  const list = async (name: string, today = '2026-11-18') => GroupsResponseSchema.parse(await (await call(name, 'GET', `/groups?today=${today}`)).json()).groups;

  it('races each week and names last week’s champion', async () => {
    clock = new Date('2026-11-10T12:00:00Z');
    const res = await call('Ada', 'POST', '/groups', { name: '  Quiz night ' });
    expect(res.status).toBe(201);
    const [created] = await list('Ada', '2026-11-10');
    expect(created).toMatchObject({ name: 'Quiz night', owner: true, champion: null });
    const link = `/groups/links/${created!.linkToken}`;
    expect(GroupPreviewSchema.parse(await (await call('nobody', 'GET', link)).json())).toEqual({ name: 'Quiz night', owner: { username: 'Ada', avatar: 'owl' }, members: 1, joined: false });
    clock = new Date('2026-11-10T12:05:00Z');
    expect((await call('Bob', 'POST', `${link}/join`)).status).toBe(200);
    expect((await call('Bob', 'POST', `${link}/join`)).status).toBe(200);
    expect(GroupPreviewSchema.parse(await (await call('Bob', 'GET', link)).json())).toMatchObject({ members: 2, joined: true });

    await play('Ada', '2026-11-11', [true]);
    await play('Bob', '2026-11-11', [true, true]);
    clock = START;
    // Cyd did better last week, but joined only this week.
    await play('Cyd', '2026-11-12', [true, true, true]);
    await call('Cyd', 'POST', `${link}/join`);
    await play('Ada', '2026-11-17', [true, true]);
    const [now] = await list('Cyd');
    expect(now!.owner).toBe(false);
    expect(now!.rows.map((row) => [row.rank, row.player.username, row.me, row.week.correct])).toEqual([
      [1, 'Ada', false, 2],
      [2, 'Bob', false, 0],
      [2, 'Cyd', true, 0],
    ]);
    expect(now!.champion).toMatchObject({ correct: 2, players: [{ username: 'Bob' }] });
  });

  it('lets only the owner remove others, hands over when the owner leaves, and closes when empty', async () => {
    const [mine] = await list('Ada');
    const member = (name: string) => `/groups/${mine!.id}/members/${ids[name]}`;
    await expectProblem(await call('Bob', 'DELETE', member('Cyd')), 403, 'groups.notOwner');
    expect((await call('Ada', 'DELETE', member('Cyd'))).status).toBe(204);
    await expectProblem(await call('Cyd', 'DELETE', member('Ada')), 404, 'groups.notFound');
    expect((await call('Ada', 'DELETE', member('Ada'))).status).toBe(204);
    expect((await list('Bob'))[0]!.owner).toBe(true);
    expect((await call('Bob', 'DELETE', member('Bob'))).status).toBe(204);
    expect(await db.select().from(group)).toEqual([]);
    await expectProblem(await call('Ada', 'GET', `/groups/links/${mine!.linkToken}`), 404, 'groups.notFound');
  });

  it('checks the name, the session, the profile and the number of Groups', async () => {
    await expectProblem(await call('Ada', 'POST', '/groups', { name: ' x ' }), 400, 'groups.invalid');
    await expectProblem(await call('nobody', 'POST', '/groups', { name: 'Friends' }), 401, 'accounts.unauthorized');
    await expectProblem(await call('New', 'POST', '/groups', { name: 'Friends' }), 409, 'groups.profileIncomplete');
    await db.insert(group).values(Array.from({ length: GROUPS_PER_PLAYER }, (_, i) => ({ id: `g${i}`, name: 'Many', linkToken: `token0000${i}`, createdAt: clock })));
    for (let i = 0; i < GROUPS_PER_PLAYER; i += 1) expect((await call('Cyd', 'POST', `/groups/links/token0000${i}/join`)).status).toBe(200);
    await expectProblem(await call('Cyd', 'POST', '/groups', { name: 'One more' }), 409, 'groups.tooMany');
    await db.delete(group);
  });
});

describe('Shared streak', () => {
  it('counts the days in a row both finished, and yesterday still counts today', async () => {
    await db.delete(answer);
    await db.insert(dailySet).values(['a', 'b'].map((questionSlug, position) => ({ dailyDate: '2026-11-17', position, questionSlug })));
    for (const date of ['2026-11-14', '2026-11-15', '2026-11-16']) await play('Ada', date, [true]);
    for (const date of ['2026-11-15', '2026-11-16']) await play('Bob', date, [false]);
    await play('Ada', '2026-11-17', [true, true]);
    await play('Bob', '2026-11-17', [true]);
    const shared = async (today: string) => FriendsResponseSchema.parse(await (await call('Ada', 'GET', `/friends?today=${today}`)).json()).friends[0]!.sharedStreak;
    expect(await shared('2026-11-17')).toBe(2);
    // Bob did not finish the 17th.
    expect(await shared('2026-11-18')).toBe(0);
    await db.insert(answer).values({ userId: ids.Bob!, dailyDate: '2026-11-17', position: 1, questionSlug: 'q1', selectedIndex: 0, correct: true, answeredAt: clock, playedOn: '2026-11-18' });
    expect(await shared('2026-11-18')).toBe(3);
  });
});

describe('Duel by link', () => {
  const duels = async (name: string, query = '?open=1') => DuelsResponseSchema.parse(await (await call(name, 'GET', `/duels${query}`)).json()).duels;
  const preview = async (name: string, token: string) => DuelPreviewSchema.parse(await (await call(name, 'GET', `/duels/links/${token}`)).json());
  async function playAll(name: string, id: string) {
    const { questions } = DuelResponseSchema.parse(await (await call(name, 'GET', `/duels/${id}`)).json());
    for (const item of questions) {
      const [row] = await db.select({ at: question.correctIndex }).from(question).where(eq(question.slug, item.slug));
      expect((await call(name, 'POST', `/duels/${id}/answers`, { position: item.position, selectedIndex: row!.at })).status).toBe(200);
    }
  }

  it('waits for the first taker, shows the score to beat, and tells the challenger the result', async () => {
    const res = await call('Ada', 'POST', '/duels', { link: true, quizSlug: 'solar-system' });
    expect(res.status).toBe(201);
    const id = await idOf(res);
    const [open] = await duels('Ada');
    expect(open).toMatchObject({ id, opponent: null, sent: true, outcome: null });
    // Apps that can't show it don't get it.
    expect(await duels('Ada', '')).toEqual([]);
    const token = open!.linkToken!;
    expect(await preview('nobody', token)).toMatchObject({ challenger: { username: 'Ada' }, total: 10, score: null, taken: false, duelId: null });

    await playAll('Ada', id);
    expect(await preview('Cyd', token)).toMatchObject({ score: 10, duelId: null });
    await expectProblem(await call('nobody', 'POST', `/duels/links/${token}/accept`), 401, 'accounts.unauthorized');
    await expectProblem(await call('New', 'POST', `/duels/links/${token}/accept`), 409, 'duels.profileIncomplete');
    await expectProblem(await call('Cyd', 'GET', `/duels/${id}`), 404, 'duels.notFound');
    // Your own link opens your Duel.
    expect(await idOf(await call('Ada', 'POST', `/duels/links/${token}/accept`))).toBe(id);
    expect((await duels('Ada'))[0]!.opponent).toBeNull();

    // Cyd is no Friend of Ada; two taps are fine, a second player is not.
    expect(await idOf(await call('Cyd', 'POST', `/duels/links/${token}/accept`))).toBe(id);
    expect(await idOf(await call('Cyd', 'POST', `/duels/links/${token}/accept`))).toBe(id);
    await expectProblem(await call('Bob', 'POST', `/duels/links/${token}/accept`), 409, 'duels.taken');
    expect(await preview('Cyd', token)).toMatchObject({ taken: true, duelId: id });
    await playAll('Cyd', id);
    expect((await duels('Ada', ''))[0]).toMatchObject({ opponent: { username: 'Cyd' }, linkToken: null, outcome: 'draw' });
    const news = await (await call('Ada', 'GET', '/notifications?duels=1')).text();
    expect(news).toContain('"event":"finished"');
  });

  it('gives a contested link to one player only', async () => {
    await call('Ada', 'POST', '/duels', { link: true, quizSlug: 'solar-system' });
    // The clock stands still, so the list's order says nothing here.
    const token = (await duels('Ada')).find((item) => !item.opponent)!.linkToken!;
    const statuses = (await Promise.all(['Bob', 'Cyd'].map((name) => call(name, 'POST', `/duels/links/${token}/accept`)))).map((res) => res.status);
    expect(statuses.sort()).toEqual([200, 409]);
  });
});

describe('Guests in a Lobby', () => {
  const openLobby = async () => ((await (await call('Ada', 'POST', '/lobbies', { quizSlug: 'solar-system' })).json()) as { code: string }).code;
  const guestCookie = async (code: string, name: string) => {
    const res = await app.request(`/api/v1/lobbies/${code}/guests`, jsonRequest('POST', { name }));
    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie')).toMatch(/HttpOnly/i);
    return cookiesFrom(res);
  };

  it('plays a whole game by name only; just the account gets a record', async () => {
    const code = await openLobby();
    const ada = await new LobbyClient('Ada', server.url, cookies.Ada!).connect();
    const guest = await new LobbyClient('Dede', server.url, await guestCookie(code, '  Dede   Korkut ')).connect();
    await ada.ok(LOBBY_COMMANDS.join, { code });
    await guest.ok(LOBBY_COMMANDS.join, { code });
    await until(() => ada.state.players.length === 2);
    expect(ada.state.players[1]).toMatchObject({ username: 'Dede Korkut', guest: true });
    await ada.ok(LOBBY_COMMANDS.settings, { questionCount: 5 });
    await ada.ok(LOBBY_COMMANDS.start);
    for (let index = 0; index < 5; index += 1) {
      await until(() => ada.state.phase === 'question' && ada.state.question?.index === index && guest.state.question?.index === index);
      await ada.ok(LOBBY_COMMANDS.answer, { index, selectedIndex: 0 });
      await guest.ok(LOBBY_COMMANDS.answer, { index, selectedIndex: 1 });
      await until(() => ada.state.phase === 'reveal');
      lobbyClock.advance(6_000);
    }
    await until(() => guest.state.phase === 'podium');
    expect(guest.state.podium!.ranking).toHaveLength(2);
    const [game] = await db.select().from(lobbyGame).where(eq(lobbyGame.code, code));
    expect((await db.select().from(lobbyGamePlayer).where(eq(lobbyGamePlayer.gameId, game!.id))).map((row) => row.userId)).toEqual([ids.Ada]);
    ada.close();
    guest.close();
  });

  it('is good for that Lobby and nothing else', async () => {
    const [code, other] = [await openLobby(), await openLobby()];
    const cookie = await guestCookie(code, 'Deniz');
    const guest = await new LobbyClient('Deniz', server.url, cookie).connect();
    expect(await guest.send(LOBBY_COMMANDS.join, { code: other })).toEqual({ ok: false, code: 'lobby.profileIncomplete' });
    guest.close();
    await expect(connected(socketFor(server.url, NOTIFICATIONS_NAMESPACE, cookie))).rejects.toThrow('accounts.unauthorized');
    expect((await app.request('/api/v1/me', jsonRequest('GET', undefined, cookie))).status).toBe(401);
    expect((await app.request('/api/v1/lobbies', jsonRequest('POST', { quizSlug: 'solar-system' }, cookie))).status).toBe(401);
    await expect(new LobbyClient('x', server.url, 'kno_guest=made-up').connect()).rejects.toThrow('accounts.unauthorized');
  });

  it('checks the code, the name, the phase and the pace', async () => {
    const code = await openLobby();
    const join = (at: string, name: unknown) => app.request(`/api/v1/lobbies/${at}/guests`, jsonRequest('POST', { name }));
    await expectProblem(await join('AAAAAA', 'Deniz'), 404, 'lobby.notFound');
    await expectProblem(await join(code, ' \u200b '), 400, 'lobby.invalid');
    const ada = await new LobbyClient('Ada', server.url, cookies.Ada!).connect();
    await ada.ok(LOBBY_COMMANDS.join, { code });
    await ada.ok(LOBBY_COMMANDS.start);
    await expectProblem(await join(code, 'Deniz'), 409, 'lobby.inProgress');
    ada.close();
    let last = 0;
    for (let i = 0; i < 61 && last !== 429; i += 1) last = (await join(code, 'Deniz')).status;
    expect(last).toBe(429);
  });
});

describe('Two weeks of Dailies', () => {
  it('never asks the same question twice', async () => {
    const all: string[] = [];
    for (let day = 0; day < 14; day += 1) {
      const date = new Date(Date.UTC(2027, 1, 1 + day)).toISOString().slice(0, 10);
      const later = createTestApp(db, { now: () => new Date(`${date}T12:00:00Z`) }).app;
      const body = DailyResponseSchema.parse(await (await later.request(`/api/v1/daily/${date}`)).json());
      expect(body.questions).toHaveLength(5);
      expect(DailyResponseSchema.parse(await (await later.request(`/api/v1/daily/${date}`)).json())).toEqual(body);
      all.push(...body.questions!.map((item) => item.slug));
    }
    expect(new Set(all).size).toBe(14 * 5);
  });
});
