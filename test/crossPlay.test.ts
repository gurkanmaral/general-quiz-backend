import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { io as connect, type Socket } from 'socket.io-client';
import { CreateLobbyResponseSchema, LOBBY_COMMANDS, LOBBY_EVENTS, LOBBY_NAMESPACE, LobbyStateSchema, SOCKET_PATH, type LobbyState } from '../src/contracts';
import { importContent } from '../src/modules/content';
import { completeProfile, createSignedInUser, createTestApp, jsonRequest, ORIGIN } from './auth';
import { openTestDatabase } from './db';
import { until } from './lobbyClients';
import { connected, listen } from './realtime';

/** A web player (cookie + web Origin) and a native player (token + React Native's Origin) share one Lobby. */
const database = openTestDatabase();
const { app, mailer } = createTestApp(database.db);
let server: Awaited<ReturnType<typeof listen>>;
const cookies: Record<string, string> = {};
const sockets: Socket[] = [];

beforeAll(async () => {
  await importContent(database.db, new URL('../content', import.meta.url).pathname);
  for (const name of ['Webby', 'Mobi']) {
    cookies[name] = await createSignedInUser(app, mailer, `${name.toLowerCase()}@example.com`);
    expect((await completeProfile(app, cookies[name]!, name)).status).toBe(200);
  }
  server = await listen(app);
});
afterAll(async () => {
  for (const socket of sockets) socket.close();
  await server.close();
  await database.close();
});

/** The bearer token native clients keep: the signed value of the session cookie. */
function tokenOf(cookie: string): string {
  const value = /session_token=([^;]+)/.exec(cookie)?.[1];
  if (!value) throw new Error('no session cookie');
  return decodeURIComponent(value);
}

async function open(options: { headers: Record<string, string>; token?: string }) {
  const socket = connect(`${server.url}${LOBBY_NAMESPACE}`, {
    path: SOCKET_PATH,
    transports: ['websocket'],
    extraHeaders: options.headers,
    auth: options.token ? { token: options.token } : undefined,
    forceNew: true,
    reconnection: false,
  });
  sockets.push(socket);
  const player = { socket, state: null as LobbyState | null };
  socket.on(LOBBY_EVENTS.state, (state: unknown) => {
    player.state = LobbyStateSchema.parse(state);
  });
  await connected(socket);
  return player;
}
const web = () => open({ headers: { Cookie: cookies.Webby!, Origin: ORIGIN } });
// React Native on Android always sends the API's own address as Origin.
const mobile = () => open({ headers: { Origin: server.url }, token: tokenOf(cookies.Mobi!) });

describe('web and mobile in one Lobby', () => {
  it.each(['Webby', 'Mobi'])('keeps both in sync when %s hosts', async (host) => {
    const res = await app.request('/api/v1/lobbies', jsonRequest('POST', { quizSlug: 'solar-system' }, cookies[host]));
    const { code } = CreateLobbyResponseSchema.parse(await res.json());
    const players = { Webby: await web(), Mobi: await mobile() };
    const first = host === 'Webby' ? players.Webby : players.Mobi;
    const second = host === 'Webby' ? players.Mobi : players.Webby;
    const send = (player: typeof first, event: string, payload?: unknown) => player.socket.timeout(2000).emitWithAck(event, payload);

    expect(await send(first, LOBBY_COMMANDS.join, { code })).toEqual({ ok: true });
    expect(await send(second, LOBBY_COMMANDS.join, { code })).toEqual({ ok: true });
    await until(() => first.state?.players.length === 2 && second.state?.players.length === 2);

    expect(await send(first, LOBBY_COMMANDS.settings, { questionCount: 5 })).toEqual({ ok: true });
    await until(() => second.state?.settings.questionCount === 5);

    expect(await send(first, LOBBY_COMMANDS.start)).toEqual({ ok: true });
    await until(() => first.state?.phase === 'question' && second.state?.phase === 'question');
    expect(second.state!.question!.text).toEqual(first.state!.question!.text);
    expect(second.state!.question!.deadline).toBe(first.state!.question!.deadline);

    expect(await send(second, LOBBY_COMMANDS.answer, { index: 0, selectedIndex: 1 })).toEqual({ ok: true });
    await until(() => first.state?.players.find((player) => player.id === second.state!.me)?.answered === true);
    expect(await send(first, LOBBY_COMMANDS.answer, { index: 0, selectedIndex: 2 })).toEqual({ ok: true });
    await until(() => first.state?.phase === 'reveal' && second.state?.phase === 'reveal');
    expect(second.state!.reveal!.results).toEqual(first.state!.reveal!.results);
    expect(second.state!.leaderboard).toEqual(first.state!.leaderboard);

    await send(second, LOBBY_COMMANDS.leave);
    await until(() => first.state?.players.length === 1);
    first.socket.close();
    second.socket.close();
  });

  it('still refuses another site, even with a valid token', async () => {
    await expect(open({ headers: { Origin: 'https://evil.example' }, token: tokenOf(cookies.Mobi!) })).rejects.toThrow();
    // The same host on another port is another site too.
    await expect(open({ headers: { Origin: 'http://127.0.0.1:1' }, token: tokenOf(cookies.Mobi!) })).rejects.toThrow();
  });
});
