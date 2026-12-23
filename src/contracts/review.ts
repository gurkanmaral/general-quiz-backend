import { z } from 'zod';
import { LocalizedTextSchema } from './common';
import { OPTIONS_PER_DAILY_QUESTION } from './daily';

// ---------------------------------------------------------------------------------------------
// Review ("My mistakes"): missed Questions come back after a few days until they stick.

/** Days until a Question comes back: after a miss, then after each correct review. */
export const REVIEW_INTERVALS_DAYS = [1, 3, 7] as const;
export const REVIEW_BATCH = 10;

const optionIndex = z.number().int().min(0).max(OPTIONS_PER_DAILY_QUESTION - 1);

/** `GET /api/v1/review`: the Questions due now, without their answers. */
export const ReviewResponseSchema = z.object({
  due: z.array(
    z.object({
      slug: z.string().min(1),
      category: z.string().min(1),
      eyebrow: LocalizedTextSchema,
      text: LocalizedTextSchema,
      options: z.array(LocalizedTextSchema).length(OPTIONS_PER_DAILY_QUESTION),
    }),
  ),
  /** Everything due now (may be more than `due` holds). */
  dueCount: z.number().int().min(0),
  /** Every Question still being learned. */
  total: z.number().int().min(0),
  /** When the next one comes back; null when something is due or nothing is left. */
  nextDueAt: z.iso.datetime({ offset: true }).nullable(),
});
export type ReviewResponse = z.infer<typeof ReviewResponseSchema>;

export const ReviewAnswerBodySchema = z.object({ selectedIndex: optionIndex });

export const ReviewAnswerResponseSchema = z.object({
  correct: z.boolean(),
  correctIndex: optionIndex,
  answerTitle: LocalizedTextSchema,
  summary: LocalizedTextSchema,
  /** Answered correctly often enough: it won't come back. */
  learned: z.boolean(),
  /** Days until it comes back, or null when learned. */
  nextInDays: z.number().int().min(1).nullable(),
});
export type ReviewAnswerResponse = z.infer<typeof ReviewAnswerResponseSchema>;

export const REVIEW_PROBLEM_CODES = { invalid: 'review.invalid', notDue: 'review.notDue' } as const;
