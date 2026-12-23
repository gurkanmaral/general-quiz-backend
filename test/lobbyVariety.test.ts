import { describe, expect, it } from 'vitest';
import type { LobbyReaction } from '../src/contracts';
import { REACTION_GAP_MS, REVEAL_MS } from '../src/modules/lobbies';
import { testLobby } from './lobbyActor';

async function joined(extra: Parameters<typeof testLobby>[0] = {}) {
  const setup = testLobby({ questions: 1, ...extra });
  for (const id of ['p0', 'p1', 'p2']) await setup.lobby.join(id, `s-${id}`);
  return setup;
}

describe('team mode', () => {
  it('is off by default', async () => {
    const { lobby, last } = await joined();
    expect(last('p0').teams).toBeNull();
    expect(last('p0').players.map((player) => player.team)).toEqual([null, null, null]);
    expect(await lobby.pickTeam('p1', 'coral')).toEqual({ ok: false, code: 'lobby.wrongPhase' });
  });

  it('splits players evenly, lets them switch while waiting, and ranks teams by average points', async () => {
    const { lobby, last, clock } = await joined();
    expect(await lobby.updateSettings('p0', { teams: true })).toEqual({ ok: true });
    expect(last('p1').players.map((player) => player.team)).toEqual(['blue', 'coral', 'blue']);
    expect(await lobby.pickTeam('p2', 'coral')).toEqual({ ok: true });
    expect(last('p0').teams).toEqual([
      { team: 'blue', score: 0, players: 1 },
      { team: 'coral', score: 0, players: 2 },
    ]);
    await lobby.start('p0');
    expect(await lobby.pickTeam('p2', 'blue')).toEqual({ ok: false, code: 'lobby.wrongPhase' });
    // Question 1's right option is 1: one of two coral players knows it, blue doesn't.
    await lobby.answer('p0', 0, 0);
    await lobby.answer('p1', 0, 1);
    await lobby.answer('p2', 0, 0);
    expect(last('p0').teams).toEqual([
      { team: 'coral', score: 500, players: 2 },
      { team: 'blue', score: 0, players: 1 },
    ]);
    await clock.advance(REVEAL_MS);
    expect(last('p0').phase).toBe('podium');
    expect(last('p0').teams![0]).toEqual({ team: 'coral', score: 500, players: 2 });
  });
});

describe('emoji reactions', () => {
  it('reach every connected player, at most one per moment', async () => {
    const seen: [string, LobbyReaction][] = [];
    const { lobby, clock } = await joined({ extra: { reaction: (to, event) => seen.push([to, event]) } });
    await lobby.disconnect('p2', 's-p2');
    expect(await lobby.react('p1', '🔥')).toEqual({ ok: true });
    expect(seen).toEqual([
      ['p0', { userId: 'p1', emoji: '🔥' }],
      ['p1', { userId: 'p1', emoji: '🔥' }],
    ]);
    expect(await lobby.react('p1', '🔥')).toEqual({ ok: false, code: 'lobby.tooFast' });
    expect(await lobby.react('p0', '😂')).toEqual({ ok: true });
    await clock.advance(REACTION_GAP_MS);
    expect(await lobby.react('p1', '👏')).toEqual({ ok: true });
    expect(await lobby.react('p9', '👏')).toEqual({ ok: false, code: 'lobby.notInLobby' });
  });
});
