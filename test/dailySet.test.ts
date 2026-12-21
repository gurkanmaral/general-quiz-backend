import { describe, expect, it } from 'vitest';
import type { DailyPlay } from '../src/contracts';
import { completeDates, pickDailySet, type SetCandidate } from '../src/modules/daily/service';

const q = (slug: string, category: string): SetCandidate => ({ slug, category });

const POOL = [
  q('sci-1', 'Science'),
  q('sci-2', 'Science'),
  q('mov-1', 'Movies'),
  q('mus-1', 'Music'),
  q('his-1', 'History'),
  q('boo-1', 'Books'),
  q('wor-1', 'World'),
];

describe('pickDailySet', () => {
  it('starts with the scheduled question and takes one question per island', () => {
    const set = pickDailySet(q('tec-1', 'Technology'), POOL, new Map(), new Set(), '2026-12-23');
    expect(set).toHaveLength(5);
    expect(set[0]).toBe('tec-1');
    const islands = set.map((slug) => [...POOL, q('tec-1', 'Technology')].find((c) => c.slug === slug)!.category);
    expect(new Set(islands).size).toBe(5);
  });

  it('is the same for the same date and pool', () => {
    const a = pickDailySet(q('tec-1', 'Technology'), POOL, new Map(), new Set(), '2026-12-23');
    const b = pickDailySet(q('tec-1', 'Technology'), [...POOL].reverse(), new Map(), new Set(), '2026-12-23');
    expect(a).toEqual(b);
  });

  it('prefers questions used less often and keeps questions pinned to other dates for last', () => {
    const uses = new Map([['mov-1', 3]]);
    const set = pickDailySet(q('tec-1', 'Technology'), POOL, uses, new Set(['wor-1']), '2026-12-23');
    // Five islands exist without Movies or World, so neither is needed.
    expect(set).not.toContain('wor-1');
    expect(set).not.toContain('mov-1');
  });

  it('repeats an island when the pool has too few islands, and returns fewer when the pool is small', () => {
    const small = [q('sci-1', 'Science'), q('sci-2', 'Science')];
    expect(pickDailySet(q('tec-1', 'Technology'), small, new Map(), new Set(), '2026-12-23')).toEqual(expect.arrayContaining(['tec-1', 'sci-1', 'sci-2']));
    expect(pickDailySet(q('tec-1', 'Technology'), small, new Map(), new Set(), '2026-12-23')).toHaveLength(3);
  });
});

describe('completeDates', () => {
  const play = (dailyDate: string, position: number): DailyPlay => ({
    dailyDate,
    position,
    questionSlug: `q${position}`,
    selectedIndex: 0,
    correct: true,
    answeredAt: `${dailyDate}T08:00:00.000Z`,
    playedOn: dailyDate,
  });

  it('counts a date only when every question of its set is answered', () => {
    const plays = [0, 1, 2, 3].map((p) => play('2026-12-23', p));
    expect(completeDates(plays, new Map([['2026-12-23', 5]]))).toEqual([]);
    expect(completeDates([...plays, play('2026-12-23', 4)], new Map([['2026-12-23', 5]]))).toEqual(['2026-12-23']);
  });

  it('treats a date without a stored set as a single-question Daily', () => {
    expect(completeDates([play('2026-12-01', 0)], new Map())).toEqual(['2026-12-01']);
  });
});
