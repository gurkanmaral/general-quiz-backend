import { z } from 'zod';
import { AvatarIdSchema } from './accounts';
import { FriendsBoardRowSchema, LinkTokenSchema, PlayerCardSchema } from './social';

// ---------------------------------------------------------------------------------------------
// Groups: a named circle of players with its own weekly Daily race. Every Monday starts a new one.

export const GROUP_NAME_MAX_LENGTH = 30;
export const GROUP_MAX_MEMBERS = 20;
/** How many Groups one player can be in. */
export const GROUPS_PER_PLAYER = 10;

export const GroupNameSchema = z.string().trim().min(2).max(GROUP_NAME_MAX_LENGTH);

export const GroupSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** Opens `/g/<linkToken>`; whoever opens it can join. */
  linkToken: LinkTokenSchema,
  /** The receiving player runs the Group: the longest-standing member, who may remove others. */
  owner: z.boolean(),
  /** This week's race, best first. */
  rows: z.array(FriendsBoardRowSchema),
  /** Last week's winners (several when level); null when nobody scored. */
  champion: z.object({ players: z.array(PlayerCardSchema).min(1), correct: z.number().int().min(1) }).nullable(),
});
export type Group = z.infer<typeof GroupSchema>;

/** `GET /api/v1/groups?today=YYYY-MM-DD`: the player's Groups, oldest first. */
export const GroupsResponseSchema = z.object({ weekStart: z.string(), groups: z.array(GroupSchema) });
export type GroupsResponse = z.infer<typeof GroupsResponseSchema>;

export const CreateGroupBodySchema = z.object({ name: GroupNameSchema });
/** `POST /api/v1/groups` and `POST /api/v1/groups/links/{token}/join`. */
export const GroupIdResponseSchema = z.object({ id: z.string().min(1) });
export type GroupIdResponse = z.infer<typeof GroupIdResponseSchema>;

/** `GET /api/v1/groups/links/{token}` (public): what a Group link opens. */
export const GroupPreviewSchema = z.object({
  name: z.string().min(1),
  owner: z.object({ username: z.string().min(1), avatar: AvatarIdSchema.nullable() }),
  members: z.number().int().min(1),
  /** The signed-in opener is already a member. */
  joined: z.boolean(),
});
export type GroupPreview = z.infer<typeof GroupPreviewSchema>;

export const GROUP_PROBLEM_CODES = {
  invalid: 'groups.invalid',
  notFound: 'groups.notFound',
  full: 'groups.full',
  tooMany: 'groups.tooMany',
  notOwner: 'groups.notOwner',
  profileIncomplete: 'groups.profileIncomplete',
} as const;
