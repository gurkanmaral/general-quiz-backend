import { and, asc, count, eq, inArray, notExists, sql } from 'drizzle-orm';
import { GROUP_MAX_MEMBERS, GROUPS_PER_PLAYER, type Group, type GroupPreview, type GroupsResponse, type PlayerCard } from '../../contracts';
import type { Db, DbExecutor } from '../../db/client';
import { uuidv7 } from '../../db/ids';
import { shiftDateKey } from '../../shared';
import { dailyWeekOf, weekStartOf } from '../daily';
import { boardRows, newLinkToken, type PlayerDirectory } from './friends';
import { group, groupMember } from './schema';

type Cards = (ids: readonly string[]) => Promise<Map<string, PlayerCard>>;
type Member = typeof groupMember.$inferSelect;
export type JoinGroupResult = { ok: true; id: string } | { ok: false; reason: 'notFound' | 'full' | 'tooMany' | 'profileIncomplete' };
export type RemoveMemberResult = { ok: true } | { ok: false; reason: 'notFound' | 'notOwner' };

export function createGroups(db: Db, directory: PlayerDirectory, cards: Cards, now: () => Date) {
  /** Members of the given Groups, longest-standing first; the first one runs the Group. */
  const membersOf = (tx: DbExecutor, groupIds: readonly string[]) =>
    tx
      .select()
      .from(groupMember)
      .where(inArray(groupMember.groupId, [...groupIds]))
      .orderBy(asc(groupMember.joinedAt), asc(groupMember.userId));

  const byToken = async (token: string) => (await db.select().from(group).where(eq(group.linkToken, token)).limit(1))[0];

  /** Serializes one player's joins, so the limit per player holds. */
  async function atGroupLimit(tx: DbExecutor, userId: string): Promise<boolean> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`kno:groups:${userId}`}))`);
    const [row] = await tx.select({ n: count() }).from(groupMember).where(eq(groupMember.userId, userId));
    return (row?.n ?? 0) >= GROUPS_PER_PLAYER;
  }

  return {
    async create(userId: string, name: string): Promise<JoinGroupResult> {
      if (!(await directory.findPlayer({ id: userId }))) return { ok: false, reason: 'profileIncomplete' };
      return db.transaction(async (tx) => {
        if (await atGroupLimit(tx, userId)) return { ok: false, reason: 'tooMany' } as const;
        const at = now();
        const id = uuidv7(at.getTime());
        await tx.insert(group).values({ id, name, linkToken: newLinkToken(), createdAt: at });
        await tx.insert(groupMember).values({ groupId: id, userId, joinedAt: at });
        return { ok: true, id } as const;
      });
    },

    /** The player's Groups with this week's race and last week's champion. */
    async list(userId: string, today: string): Promise<GroupsResponse> {
      const weekStart = weekStartOf(today);
      const groups = await db
        .select({ id: group.id, name: group.name, linkToken: group.linkToken })
        .from(group)
        .innerJoin(groupMember, and(eq(groupMember.groupId, group.id), eq(groupMember.userId, userId)))
        .orderBy(asc(group.id));
      if (groups.length === 0) return { weekStart, groups: [] };
      const members = await membersOf(db, groups.map((item) => item.id));
      const ids = [...new Set(members.map((member) => member.userId))];
      const [players, weeks, lastWeeks] = await Promise.all([cards(ids), dailyWeekOf(db, ids, today), dailyWeekOf(db, ids, shiftDateKey(weekStart, -1))]);

      const championOf = (own: readonly Member[]): Group['champion'] => {
        // Whoever joined this week did not race last week.
        const raced = own.filter((member) => member.joinedAt.toISOString().slice(0, 10) < weekStart && players.has(member.userId));
        const best = Math.max(0, ...raced.map((member) => lastWeeks.get(member.userId)!.week.correct));
        if (best === 0) return null;
        return { correct: best, players: raced.filter((member) => lastWeeks.get(member.userId)!.week.correct === best).map((member) => players.get(member.userId)!) };
      };
      return {
        weekStart,
        groups: groups.map((item) => {
          const own = members.filter((member) => member.groupId === item.id);
          return {
            ...item,
            owner: own[0]?.userId === userId,
            rows: boardRows(own.map((member) => member.userId), userId, players, weeks),
            champion: championOf(own),
          };
        }),
      };
    },

    async preview(token: string, viewerId?: string): Promise<GroupPreview | undefined> {
      const found = await byToken(token);
      const members = found ? await membersOf(db, [found.id]) : [];
      const owner = members[0] && (await directory.findPlayer({ id: members[0].userId }));
      if (!found || !owner) return undefined;
      return {
        name: found.name,
        owner: { username: owner.username, avatar: owner.avatar },
        members: members.length,
        joined: members.some((member) => member.userId === viewerId),
      };
    },

    /** Joins by link; joining twice is harmless. */
    async join(userId: string, token: string): Promise<JoinGroupResult> {
      if (!(await directory.findPlayer({ id: userId }))) return { ok: false, reason: 'profileIncomplete' };
      return db.transaction(async (tx) => {
        const [found] = await tx.select().from(group).where(eq(group.linkToken, token)).for('update').limit(1);
        if (!found) return { ok: false, reason: 'notFound' } as const;
        const members = await membersOf(tx, [found.id]);
        if (members.some((member) => member.userId === userId)) return { ok: true, id: found.id } as const;
        if (members.length >= GROUP_MAX_MEMBERS) return { ok: false, reason: 'full' } as const;
        if (await atGroupLimit(tx, userId)) return { ok: false, reason: 'tooMany' } as const;
        await tx.insert(groupMember).values({ groupId: found.id, userId, joinedAt: now() });
        return { ok: true, id: found.id } as const;
      });
    },

    /** Leaves a Group, or removes someone else from it (its owner only). The last one out closes it. */
    async removeMember(userId: string, groupId: string, memberId: string): Promise<RemoveMemberResult> {
      return db.transaction(async (tx) => {
        await tx.select({ id: group.id }).from(group).where(eq(group.id, groupId)).for('update');
        const members = await membersOf(tx, [groupId]);
        const isMember = (id: string) => members.some((member) => member.userId === id);
        if (!isMember(userId) || !isMember(memberId)) return { ok: false, reason: 'notFound' } as const;
        if (memberId !== userId && members[0]!.userId !== userId) return { ok: false, reason: 'notOwner' } as const;
        await tx.delete(groupMember).where(and(eq(groupMember.groupId, groupId), eq(groupMember.userId, memberId)));
        if (members.length === 1) await tx.delete(group).where(eq(group.id, groupId));
        return { ok: true } as const;
      });
    },
  };
}
export type Groups = ReturnType<typeof createGroups>;

/** Account deletion (FR-4): the player's memberships, and Groups nobody is left in. */
export async function deleteGroupsUserData(db: DbExecutor, userId: string): Promise<void> {
  const left = await db.delete(groupMember).where(eq(groupMember.userId, userId)).returning({ id: groupMember.groupId });
  if (left.length === 0) return;
  await db.delete(group).where(
    and(
      inArray(group.id, left.map((row) => row.id)),
      notExists(db.select({ one: sql`1` }).from(groupMember).where(eq(groupMember.groupId, group.id))),
    ),
  );
}
