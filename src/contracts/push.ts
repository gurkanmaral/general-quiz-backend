import { z } from 'zod';

// ---------------------------------------------------------------------------------------------
// Web Push: one optional reminder a day, on the devices where the player turned it on.

/** `GET /api/v1/push/config`: the server's public key, or null when reminders are not set up. */
export const PushConfigResponseSchema = z.object({ publicKey: z.string().min(1).nullable() });
export type PushConfigResponse = z.infer<typeof PushConfigResponseSchema>;

/** `PUT /api/v1/push/subscription`: this browser's subscription and when to remind. */
export const PushSubscriptionBodySchema = z.object({
  endpoint: z.url({ protocol: /^https$/ }).max(2000),
  keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
  /** IANA time zone of the device, e.g. Europe/Istanbul. */
  timeZone: z.string().min(1).max(64),
  /** Local hour of the reminder. */
  hour: z.number().int().min(0).max(23),
  language: z.enum(['en', 'tr']),
});
export type PushSubscriptionBody = z.infer<typeof PushSubscriptionBodySchema>;

/** `DELETE /api/v1/push/subscription`. */
export const PushUnsubscribeBodySchema = z.object({ endpoint: z.string().min(1).max(2000) });

/** What the service worker receives. */
export const PushPayloadSchema = z.object({ title: z.string(), body: z.string(), url: z.string() });
export type PushPayload = z.infer<typeof PushPayloadSchema>;

export const PUSH_PROBLEM_CODES = { invalid: 'push.invalid', unavailable: 'push.unavailable' } as const;
