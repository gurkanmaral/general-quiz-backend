import { boolean, date, index, jsonb, pgSchema, primaryKey, text, timestamp, unique } from 'drizzle-orm/pg-core';
import { accountsUserTable } from '../accounts';

export const knoSocial = pgSchema('kno_social');

const userRef = (name: string) =>
  text(name)
    .notNull()
    .references(() => accountsUserTable.id, { onDelete: 'cascade' });

/**
 * A player's personal link token: the friend link `/f/<token>` and the Nudge Link `/n/<token>`
 * both name the player by it (FR-21, FR-25), so the Username never has to appear in a URL.
 */
export const playerLink = knoSocial.table('player_link', {
  userId: userRef('user_id').primaryKey(),
  token: text('token').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** A pending Friend Request (FR-21). Accepting or declining deletes it. */
export const friendRequest = knoSocial.table(
  'friend_request',
  {
    id: text('id').primaryKey(),
    fromUserId: userRef('from_user_id'),
    toUserId: userRef('to_user_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique('friend_request_pair_uq').on(table.fromUserId, table.toUserId), index('friend_request_to_idx').on(table.toUserId)],
);

/** A mutual friendship, stored once per direction so each side reads its own rows (FR-21, FR-22). */
export const friendship = knoSocial.table(
  'friendship',
  {
    userId: userRef('user_id'),
    friendId: userRef('friend_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.friendId] })],
);

/**
 * An in-app notification (FR-26): a Friend Request, a Nudge or a Lobby Invite. `data` holds the
 * kind's extra fields (e.g. the Lobby code); it is validated against the contract when read.
 */
export const notification = knoSocial.table(
  'notification',
  {
    id: text('id').primaryKey(),
    userId: userRef('user_id'),
    kind: text('kind', { enum: ['friendRequest', 'nudge', 'lobbyInvite', 'duel'] }).notNull(),
    actorId: userRef('actor_id'),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp('read_at', { withTimezone: true }),
  },
  (table) => [index('notification_user_idx').on(table.userId, table.createdAt)],
);

/** One Nudge per sender, Friend and Daily Date (FR-24); the primary key enforces the limit. */
export const nudge = knoSocial.table(
  'nudge',
  {
    senderId: userRef('sender_id'),
    recipientId: userRef('recipient_id'),
    dailyDate: date('daily_date', { mode: 'string' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.senderId, table.recipientId, table.dailyDate] })],
);

/** Social preferences; no row means the defaults (all on). */
export const socialSettings = knoSocial.table('settings', {
  userId: userRef('user_id').primaryKey(),
  receiveNudges: boolean('receive_nudges').notNull().default(true),
  /** Whether Friends who answered the same Daily question see which option this player chose. */
  shareAnswers: boolean('share_answers').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** A Group: a named circle with a weekly Daily race. Its longest-standing member runs it. */
export const group = knoSocial.table('group', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  /** The invite link `/g/<token>`. */
  linkToken: text('link_token').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

export const groupMember = knoSocial.table(
  'group_member',
  {
    groupId: text('group_id')
      .notNull()
      .references(() => group.id, { onDelete: 'cascade' }),
    userId: userRef('user_id'),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.groupId, table.userId] }), index('group_member_user_idx').on(table.userId)],
);
