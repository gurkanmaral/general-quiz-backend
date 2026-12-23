import { z } from 'zod';
import { LocalizedTextSchema } from './common';
import { OPTIONS_PER_DAILY_QUESTION, QuestionDifficultySchema } from './daily';
import { AvatarIdSchema } from './accounts';
import { LinkTokenSchema, PlayerCardSchema } from './social';

// ---------------------------------------------------------------------------------------------
// Duels: two Friends answer the same Questions, each whenever they like; the scores meet at the end.

export const DUEL_SIZE = 10;

/** One side of a Duel. The other side's score stays hidden until both have finished. */
export const DuelSideSchema = z.object({
  answered: z.number().int().min(0),
  score: z.number().int().min(0).nullable(),
});

export const DuelSummarySchema = z.object({
  id: z.string().min(1),
  quiz: z.object({ slug: z.string(), title: LocalizedTextSchema }),
  /** Null while a Duel sent as a link waits for someone to take it. */
  opponent: PlayerCardSchema.nullable(),
  /** Opens `/d/<linkToken>`; only for the challenger, while nobody has taken the Duel. */
  linkToken: LinkTokenSchema.nullish(),
  /** True when the receiving player sent the challenge. */
  sent: z.boolean(),
  total: z.number().int().min(1),
  mine: DuelSideSchema,
  theirs: DuelSideSchema,
  /** Set once both have finished. */
  outcome: z.enum(['won', 'lost', 'draw']).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type DuelSummary = z.infer<typeof DuelSummarySchema>;

/** `GET /api/v1/duels`: newest first. Duels without an opponent only with `?open=1`: older apps can't show them. */
export const DuelsResponseSchema = z.object({ duels: z.array(DuelSummarySchema) });
export type DuelsResponse = z.infer<typeof DuelsResponseSchema>;

/** Challenges a Friend, or (`link`) whoever opens the Duel's link first. */
export const CreateDuelBodySchema = z.union([
  z.object({ friendId: z.string().min(1), quizSlug: z.string().min(1) }).strict(),
  z.object({ link: z.literal(true), quizSlug: z.string().min(1) }).strict(),
]);
export type CreateDuelBody = z.infer<typeof CreateDuelBodySchema>;
export const CreateDuelResponseSchema = z.object({ id: z.string().min(1) });
export type CreateDuelResponse = z.infer<typeof CreateDuelResponseSchema>;

/** `GET /api/v1/duels/links/{token}` (public). Taking it is `POST …/accept`, which returns the Duel's id. */
export const DuelPreviewSchema = z.object({
  challenger: z.object({ username: z.string().min(1), avatar: AvatarIdSchema.nullable() }),
  quiz: z.object({ slug: z.string(), title: LocalizedTextSchema }),
  total: z.number().int().min(1),
  /** The score to beat, once the challenger has finished. */
  score: z.number().int().min(0).nullable(),
  /** Someone has taken it. */
  taken: z.boolean(),
  /** Set when the signed-in opener is one of the two players. */
  duelId: z.string().nullable(),
});
export type DuelPreview = z.infer<typeof DuelPreviewSchema>;

const optionIndex = z.number().int().min(0).max(OPTIONS_PER_DAILY_QUESTION - 1);

/** `GET /api/v1/duels/{id}`: the Questions without their answers, and how each side did so far. */
export const DuelResponseSchema = z.object({
  duel: DuelSummarySchema,
  questions: z.array(
    z.object({
      position: z.number().int().min(0),
      slug: z.string().min(1),
      difficulty: QuestionDifficultySchema,
      eyebrow: LocalizedTextSchema,
      text: LocalizedTextSchema,
      options: z.array(LocalizedTextSchema).length(OPTIONS_PER_DAILY_QUESTION),
    }),
  ),
  /** The player's own results by position. */
  mine: z.array(z.boolean()),
  /** The other side's results by position, once both have finished. */
  theirs: z.array(z.boolean()).nullable(),
});
export type DuelResponse = z.infer<typeof DuelResponseSchema>;

export const DuelAnswerBodySchema = z.object({ position: z.number().int().min(0), selectedIndex: optionIndex });
export type DuelAnswerBody = z.infer<typeof DuelAnswerBodySchema>;

export const DuelAnswerResponseSchema = z.object({
  position: z.number().int().min(0),
  correct: z.boolean(),
  correctIndex: optionIndex,
  answerTitle: LocalizedTextSchema,
  summary: LocalizedTextSchema,
  score: z.number().int().min(0),
  /** The player has answered every Question. */
  finished: z.boolean(),
});
export type DuelAnswerResponse = z.infer<typeof DuelAnswerResponseSchema>;

export const DUEL_PROBLEM_CODES = {
  invalid: 'duels.invalid',
  notFound: 'duels.notFound',
  notFriend: 'duels.notFriend',
  quizNotFound: 'duels.quizNotFound',
  wrongPosition: 'duels.wrongPosition',
  alreadyAnswered: 'duels.alreadyAnswered',
  /** Someone else took the link first. */
  taken: 'duels.taken',
  profileIncomplete: 'duels.profileIncomplete',
} as const;
