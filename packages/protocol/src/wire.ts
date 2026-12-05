import { z } from 'zod';
import { SECRET_PATTERN } from './runtime';

const peerInfo = z.object({ name: z.string(), version: z.string() });
const secret = z.string().regex(SECRET_PATTERN);

export const helloMessage = z.object({
  type: z.literal('hello'),
  protocol: z.number().int(),
  mode: z.enum(['pair', 'resume']),
  nonceC: secret,
  client: peerInfo,
  tools: z.array(z.string()),
});

/** Protocol 1 `hello`, still accepted by the server during the transition to protocol 2. */
export const helloV1Message = z.object({
  type: z.literal('hello'),
  protocol: z.literal(1),
  token: z.string(),
  client: peerInfo,
  tools: z.array(z.string()),
});

export const challengeMessage = z.object({
  type: z.literal('challenge'),
  nonceS: secret,
  proofS: secret,
  persistent: z.boolean(),
});

export const authMessage = z.object({
  type: z.literal('auth'),
  proofC: secret,
  /** The pairing key K, present only in mode `pair`. */
  key: secret.optional(),
});

export const readyMessage = z.object({
  type: z.literal('ready'),
  protocol: z.number().int(),
  server: peerInfo,
  tools: z.array(z.string()),
});

export const callMessage = z.object({
  type: z.literal('call'),
  id: z.string(),
  tool: z.string(),
  params: z.unknown(),
});

export const toolError = z.object({ code: z.number().int(), message: z.string() });

export const resultMessage = z.discriminatedUnion('ok', [
  z.object({ type: z.literal('result'), id: z.string(), ok: z.literal(true), data: z.unknown() }),
  z.object({ type: z.literal('result'), id: z.string(), ok: z.literal(false), error: toolError }),
]);

export const pingMessage = z.object({ type: z.literal('ping') });
export const pongMessage = z.object({ type: z.literal('pong') });

export const clientMessage = z.union([helloMessage, authMessage, resultMessage, pingMessage]);
export const serverMessage = z.union([challengeMessage, readyMessage, callMessage, pongMessage]);

export type HelloMessage = z.infer<typeof helloMessage>;
export type HelloV1Message = z.infer<typeof helloV1Message>;
export type ChallengeMessage = z.infer<typeof challengeMessage>;
export type AuthMessage = z.infer<typeof authMessage>;
export type ReadyMessage = z.infer<typeof readyMessage>;
export type CallMessage = z.infer<typeof callMessage>;
export type ResultMessage = z.infer<typeof resultMessage>;
export type ClientMessage = z.infer<typeof clientMessage>;
export type ServerMessage = z.infer<typeof serverMessage>;
