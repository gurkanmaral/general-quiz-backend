import { Hono, type Context } from 'hono';
import {
  CreateGroupBodySchema,
  GROUP_PROBLEM_CODES,
  type GroupIdResponse,
  type GroupPreview,
  type GroupsResponse,
  NudgeBodySchema,
  FriendAnswersQuerySchema,
  type FriendAnswersResponse,
  SocialSettingsBodySchema,
  type SocialSettings,
  FriendsQuerySchema,
  LinkTokenSchema,
  SOCIAL_PROBLEM_CODES,
  SendFriendRequestBodySchema,
  type FriendsBoardResponse,
  type FriendsResponse,
  type LinkOwnerResponse,
  type NotificationsResponse,
  type SendFriendRequestResponse,
} from '../../contracts';
import { problem } from '../../http/problem';
import type { RateLimit } from '../../http/rateLimit';
import type { Social } from './service';

export type SocialRouteDeps = {
  social: Social;
  requireUser: (c: Context) => Promise<{ id: string }>;
  /** True when `date` is a valid local "today" somewhere (AD-5, from `daily`). */
  isToday: (date: string) => boolean;
  rateLimit: RateLimit;
};

const REASONS = {
  playerNotFound: { status: 404, code: SOCIAL_PROBLEM_CODES.playerNotFound, title: 'Player not found' },
  self: { status: 422, code: SOCIAL_PROBLEM_CODES.self, title: "That's you", detail: "You can't send a Friend Request to yourself." },
  alreadyFriends: { status: 409, code: SOCIAL_PROBLEM_CODES.alreadyFriends, title: 'Already Friends' },
  profileIncomplete: { status: 409, code: SOCIAL_PROBLEM_CODES.profileIncomplete, title: 'Finish your profile first' },
} as const;

const NUDGE_REASONS = {
  notFriend: { status: 404, code: SOCIAL_PROBLEM_CODES.notFriend, title: 'Not your Friend' },
  alreadyPlayed: { status: 409, code: SOCIAL_PROBLEM_CODES.alreadyPlayed, title: 'Already played today' },
  alreadyNudged: { status: 409, code: SOCIAL_PROBLEM_CODES.alreadyNudged, title: 'Already nudged today', detail: 'One Nudge per Friend per day.' },
  nudgesOff: { status: 409, code: SOCIAL_PROBLEM_CODES.nudgesOff, title: 'Nudges are off', detail: 'This Friend turned off Nudges.' },
} as const;

const requestNotFound = (c: Context) => problem(c, { status: 404, code: SOCIAL_PROBLEM_CODES.requestNotFound, title: 'Friend Request not found' });

/** `/api/v1/friends`: the Friends list, Friend Requests and removing a Friend (FR-21, FR-22). */
export function friendsRoutes({ social, requireUser, isToday, rateLimit }: SocialRouteDeps) {
  return new Hono()
    .get('/', async (c) => {
      const user = await requireUser(c);
      const query = FriendsQuerySchema.safeParse(c.req.query());
      if (!query.success || !isToday(query.data.today)) {
        return problem(c, { status: 400, code: SOCIAL_PROBLEM_CODES.invalidToday, title: 'Invalid local date', detail: 'today must be your local date as YYYY-MM-DD.' });
      }
      return c.json((await social.friendsList(user.id, query.data.today)) satisfies FriendsResponse);
    })
    .get('/board', async (c) => {
      const user = await requireUser(c);
      const query = FriendsQuerySchema.safeParse(c.req.query());
      if (!query.success || !isToday(query.data.today)) {
        return problem(c, { status: 400, code: SOCIAL_PROBLEM_CODES.invalidToday, title: 'Invalid local date', detail: 'today must be your local date as YYYY-MM-DD.' });
      }
      return c.json((await social.friends.board(user.id, query.data.today)) satisfies FriendsBoardResponse);
    })
    .get('/answers', async (c) => {
      const user = await requireUser(c);
      const query = FriendAnswersQuerySchema.safeParse(c.req.query());
      if (!query.success) return problem(c, { status: 400, code: SOCIAL_PROBLEM_CODES.invalidRequest, title: 'Invalid question', detail: 'Send dailyDate=YYYY-MM-DD and position=0-4.' });
      const answers = await social.friends.answers(user.id, query.data.dailyDate, query.data.position);
      if (!answers) return problem(c, { status: 403, code: SOCIAL_PROBLEM_CODES.answerFirst, title: 'Answer first', detail: 'Friends’ answers open once you have answered the same question.' });
      return c.json({ answers } satisfies FriendAnswersResponse);
    })
    .post('/requests', async (c) => {
      const user = await requireUser(c);
      rateLimit(c, user.id, 'friendRequest');
      const body = SendFriendRequestBodySchema.safeParse(await c.req.json().catch(() => undefined));
      if (!body.success) {
        return problem(c, {
          status: 400,
          code: SOCIAL_PROBLEM_CODES.invalidRequest,
          title: 'Invalid Friend Request',
          detail: 'Send { "username": "<name>" } or { "token": "<friend link token>" }.',
        });
      }
      const result = await social.sendFriendRequest(user.id, body.data);
      if (!result.ok) return problem(c, REASONS[result.reason]);
      return c.json({ status: result.status, player: result.player } satisfies SendFriendRequestResponse, result.status === 'friends' ? 200 : 201);
    })
    .post('/requests/:id/accept', async (c) => {
      const user = await requireUser(c);
      const friendId = await social.acceptFriendRequest(user.id, c.req.param('id'));
      return friendId ? c.body(null, 204) : requestNotFound(c);
    })
    .delete('/requests/:id', async (c) => {
      const user = await requireUser(c);
      return (await social.friends.dismiss(user.id, c.req.param('id'))) ? c.body(null, 204) : requestNotFound(c);
    })
    .post('/:userId/nudge', async (c) => {
      const user = await requireUser(c);
      rateLimit(c, user.id, 'nudge');
      const body = NudgeBodySchema.safeParse(await c.req.json().catch(() => undefined));
      if (!body.success || !isToday(body.data.dailyDate)) {
        return problem(c, { status: 400, code: SOCIAL_PROBLEM_CODES.invalidToday, title: 'Invalid Daily Date', detail: 'dailyDate must be your local date as YYYY-MM-DD.' });
      }
      const result = await social.nudges.send(user.id, c.req.param('userId'), body.data.dailyDate);
      if (result.ok) return c.body(null, 204);
      return problem(c, NUDGE_REASONS[result.reason]);
    })
    .delete('/:userId', async (c) => {
      const user = await requireUser(c);
      // Silent and idempotent: removing someone who is not a Friend changes nothing (FR-22).
      await social.friends.remove(user.id, c.req.param('userId'));
      return c.body(null, 204);
    });
}

/** `/api/v1/links/{token}` (public): who a friend link or Nudge Link belongs to (FR-21, FR-25). */
export function linkRoutes({ social, optionalUser }: Pick<SocialRouteDeps, 'social'> & { optionalUser: (c: Context) => Promise<{ id: string } | undefined> }) {
  return new Hono().get('/:token', async (c) => {
    const token = LinkTokenSchema.safeParse(c.req.param('token'));
    const owner = token.success ? await social.friends.linkOwner(token.data) : undefined;
    if (!owner) return problem(c, { status: 404, code: SOCIAL_PROBLEM_CODES.linkNotFound, title: 'Link not found' });
    const viewer = await optionalUser(c);
    const connected = viewer ? viewer.id === owner.id || (await social.areFriends(viewer.id, owner.id)) : false;
    return c.json({ player: { username: owner.username, avatar: owner.avatar }, connected } satisfies LinkOwnerResponse);
  });
}

const GROUP_REASONS = {
  notFound: { status: 404, code: GROUP_PROBLEM_CODES.notFound, title: 'Group not found' },
  full: { status: 409, code: GROUP_PROBLEM_CODES.full, title: 'Group is full' },
  tooMany: { status: 409, code: GROUP_PROBLEM_CODES.tooMany, title: 'Too many Groups', detail: 'Leave a Group first.' },
  notOwner: { status: 403, code: GROUP_PROBLEM_CODES.notOwner, title: 'Only the Group owner can remove others' },
  profileIncomplete: { status: 409, code: GROUP_PROBLEM_CODES.profileIncomplete, title: 'Finish your profile first' },
} as const;

/** `/api/v1/groups`: Groups with a weekly race, joined by link. */
export function groupRoutes({ social, requireUser, optionalUser, isToday, rateLimit }: SocialRouteDeps & { optionalUser: (c: Context) => Promise<{ id: string } | undefined> }) {
  return new Hono()
    .get('/', async (c) => {
      const user = await requireUser(c);
      const query = FriendsQuerySchema.safeParse(c.req.query());
      if (!query.success || !isToday(query.data.today)) {
        return problem(c, { status: 400, code: SOCIAL_PROBLEM_CODES.invalidToday, title: 'Invalid local date', detail: 'today must be your local date as YYYY-MM-DD.' });
      }
      return c.json((await social.groups.list(user.id, query.data.today)) satisfies GroupsResponse);
    })
    .post('/', async (c) => {
      const user = await requireUser(c);
      rateLimit(c, user.id, 'groupCreate');
      const body = CreateGroupBodySchema.safeParse(await c.req.json().catch(() => undefined));
      if (!body.success) return problem(c, { status: 400, code: GROUP_PROBLEM_CODES.invalid, title: 'Invalid Group', detail: 'Send { "name": "<2 to 30 characters>" }.' });
      const result = await social.groups.create(user.id, body.data.name);
      return result.ok ? c.json({ id: result.id } satisfies GroupIdResponse, 201) : problem(c, GROUP_REASONS[result.reason]);
    })
    .get('/links/:token', async (c) => {
      const viewer = await optionalUser(c);
      const preview = await social.groups.preview(c.req.param('token'), viewer?.id);
      return preview ? c.json(preview satisfies GroupPreview) : problem(c, GROUP_REASONS.notFound);
    })
    .post('/links/:token/join', async (c) => {
      const user = await requireUser(c);
      const result = await social.groups.join(user.id, c.req.param('token'));
      return result.ok ? c.json({ id: result.id } satisfies GroupIdResponse) : problem(c, GROUP_REASONS[result.reason]);
    })
    .delete('/:id/members/:userId', async (c) => {
      const user = await requireUser(c);
      const result = await social.groups.removeMember(user.id, c.req.param('id'), c.req.param('userId'));
      return result.ok ? c.body(null, 204) : problem(c, GROUP_REASONS[result.reason]);
    });
}

/** `/api/v1/social/settings`: turn receiving Nudges on or off (FR-24). */
export function socialSettingsRoutes({ social, requireUser }: Omit<SocialRouteDeps, 'isToday' | 'rateLimit'>) {
  return new Hono()
    .get('/settings', async (c) => {
      const user = await requireUser(c);
      return c.json((await social.nudges.settings(user.id)) satisfies SocialSettings);
    })
    .put('/settings', async (c) => {
      const user = await requireUser(c);
      const body = SocialSettingsBodySchema.safeParse(await c.req.json().catch(() => undefined));
      if (!body.success) return problem(c, { status: 400, code: SOCIAL_PROBLEM_CODES.invalidSettings, title: 'Invalid settings', detail: 'Send { "receiveNudges": true|false, "shareAnswers": true|false }, or one of them.' });
      return c.json((await social.nudges.updateSettings(user.id, body.data)) satisfies SocialSettings);
    });
}

/** `/api/v1/notifications`: the in-app list with its unread count; opening it marks all read (FR-26). */
export function notificationRoutes({ social, requireUser }: Omit<SocialRouteDeps, 'isToday' | 'rateLimit'>) {
  return new Hono()
    .get('/', async (c) => {
      const user = await requireUser(c);
      return c.json((await social.notifications.list(user.id, c.req.query('duels') === '1')) satisfies NotificationsResponse);
    })
    .post('/read', async (c) => {
      const user = await requireUser(c);
      await social.notifications.markAllRead(user.id);
      return c.json({ unread: 0 as const });
    });
}
