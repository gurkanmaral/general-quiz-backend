import { Hono, type Context } from 'hono';
import { PUSH_PROBLEM_CODES, PushSubscriptionBodySchema, PushUnsubscribeBodySchema, type PushConfigResponse } from '../../contracts';
import { problem } from '../../http/problem';
import type { Push } from './service';

/** `/api/v1/push`: the daily reminder of one browser. `publicKey` is undefined when Web Push is not set up. */
export function pushRoutes({ push, publicKey, requireUser }: { push: Push; publicKey?: string; requireUser: (c: Context) => Promise<{ id: string }> }) {
  const invalid = (c: Context) => problem(c, { status: 400, code: PUSH_PROBLEM_CODES.invalid, title: 'Invalid subscription' });
  return new Hono()
    .get('/config', (c) => c.json({ publicKey: publicKey ?? null } satisfies PushConfigResponse))
    .put('/subscription', async (c) => {
      const user = await requireUser(c);
      if (!publicKey) return problem(c, { status: 503, code: PUSH_PROBLEM_CODES.unavailable, title: 'Reminders are not set up' });
      const body = PushSubscriptionBodySchema.safeParse(await c.req.json().catch(() => undefined));
      return body.success && (await push.subscribe(user.id, body.data)) ? c.body(null, 204) : invalid(c);
    })
    .delete('/subscription', async (c) => {
      const user = await requireUser(c);
      const body = PushUnsubscribeBodySchema.safeParse(await c.req.json().catch(() => undefined));
      if (!body.success) return invalid(c);
      await push.unsubscribe(user.id, body.data.endpoint);
      return c.body(null, 204);
    });
}
