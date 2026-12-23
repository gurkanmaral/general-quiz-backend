import { Hono, type Context } from 'hono';
import { CreateDuelBodySchema, DUEL_PROBLEM_CODES, DuelAnswerBodySchema, type CreateDuelResponse, type DuelAnswerResponse, type DuelResponse, type DuelsResponse } from '../../contracts';
import { problem } from '../../http/problem';
import type { RateLimit } from '../../http/rateLimit';
import type { Duels } from './service';

const PROBLEMS = {
  notFriend: { status: 404, code: DUEL_PROBLEM_CODES.notFriend, title: 'Not your Friend' },
  quizNotFound: { status: 404, code: DUEL_PROBLEM_CODES.quizNotFound, title: 'Quiz not found' },
  notFound: { status: 404, code: DUEL_PROBLEM_CODES.notFound, title: 'Duel not found' },
  wrongPosition: { status: 422, code: DUEL_PROBLEM_CODES.wrongPosition, title: 'Not the next question', detail: 'Answer the Questions in order.' },
  alreadyAnswered: { status: 409, code: DUEL_PROBLEM_CODES.alreadyAnswered, title: 'Already answered', detail: 'The first answer counts.' },
} as const;

/** `/api/v1/duels`: challenge a Friend and answer whenever you like. */
export function duelRoutes({ duels, requireUser, rateLimit }: { duels: Duels; requireUser: (c: Context) => Promise<{ id: string }>; rateLimit: RateLimit }) {
  return new Hono()
    .get('/', async (c) => {
      const user = await requireUser(c);
      return c.json({ duels: await duels.list(user.id) } satisfies DuelsResponse);
    })
    .post('/', async (c) => {
      const user = await requireUser(c);
      rateLimit(c, user.id, 'duelCreate');
      const body = CreateDuelBodySchema.safeParse(await c.req.json().catch(() => undefined));
      if (!body.success) return problem(c, { status: 400, code: DUEL_PROBLEM_CODES.invalid, title: 'Invalid Duel', detail: 'Send { "friendId": "<id>", "quizSlug": "<quiz>" }.' });
      const result = await duels.create(user.id, body.data.friendId, body.data.quizSlug);
      return result.ok ? c.json({ id: result.id } satisfies CreateDuelResponse, 201) : problem(c, PROBLEMS[result.reason]);
    })
    .get('/:id', async (c) => {
      const user = await requireUser(c);
      const found = await duels.get(user.id, c.req.param('id'));
      return found ? c.json(found satisfies DuelResponse) : problem(c, PROBLEMS.notFound);
    })
    .post('/:id/answers', async (c) => {
      const user = await requireUser(c);
      const body = DuelAnswerBodySchema.safeParse(await c.req.json().catch(() => undefined));
      if (!body.success) return problem(c, { status: 400, code: DUEL_PROBLEM_CODES.invalid, title: 'Invalid answer', detail: 'Send { position, selectedIndex: 0-3 }.' });
      const result = await duels.answer(user.id, c.req.param('id'), body.data);
      return result.ok ? c.json(result.response satisfies DuelAnswerResponse) : problem(c, PROBLEMS[result.reason]);
    });
}
