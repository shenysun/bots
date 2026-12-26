import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  LoginRequestSchema,
  RegisterRequestSchema,
  type ErrorCode,
  type UserDto,
} from '@bots/protocol';
import { z } from 'zod';
import { hashPassword, verifyPassword } from '../auth/password.js';
import { generateSessionToken, hashSessionToken } from '../auth/session-token.js';
import type { WsTicketStore } from '../auth/ws-ticket-store.js';
import type { ServerEnv } from '../config/env.js';
import type { PushService } from '../push/index.js';
import {
  EmailAlreadyExistsError,
  type AuthSessionRecord,
  type BotsRepository,
  type UserRecord,
} from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';

export const SESSION_COOKIE_NAME = 'bots_session';

function toUserDto(user: UserRecord): UserDto {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    createdAt: user.createdAt,
  };
}

export function sendHttpError(
  reply: FastifyReply,
  status: number,
  code: ErrorCode,
  message: string,
  details?: unknown,
): FastifyReply {
  return reply.code(status).send({
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
    },
  });
}

function setSessionCookie(
  reply: FastifyReply,
  rawToken: string,
  env: ServerEnv,
): void {
  reply.setCookie(SESSION_COOKIE_NAME, rawToken, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: env.NODE_ENV === 'production',
    maxAge: Math.floor(env.SESSION_TTL_MS / 1000),
  });
}

function extractBearerToken(request: FastifyRequest): {
  isBearerScheme: boolean;
  token: string | null;
} {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !/^Bearer(?:\s|$)/i.test(header.trim())) {
    return { isBearerScheme: false, token: null };
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return { isBearerScheme: true, token: match?.[1] ?? null };
}

export async function resolveSession(
  request: FastifyRequest,
  repository: BotsRepository,
  secret: string,
): Promise<{ session: AuthSessionRecord; user: UserRecord } | null> {
  const bearer = extractBearerToken(request);
  const rawToken = bearer.isBearerScheme
    ? bearer.token
    : (request.cookies?.[SESSION_COOKIE_NAME] ?? null);
  if (!rawToken) {
    return null;
  }
  const tokenHash = hashSessionToken(rawToken, secret);
  const session = await repository.findActiveSessionByTokenHash(tokenHash);
  if (!session) {
    return null;
  }
  const user = await repository.findUserById(session.userId);
  if (!user) {
    return null;
  }
  return { session, user };
}

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: {
    env: ServerEnv;
    repository: BotsRepository;
    wsTicketStore: WsTicketStore;
    registry: WsConnectionRegistry;
    onSessionRevoked?: (sessionId: string, reason: string, userId?: string) => void | Promise<void>;
    pushService?: PushService;
  },
): void {
  const { env, repository, wsTicketStore, registry, onSessionRevoked, pushService } = deps;

  app.addHook('onSend', async (request, reply) => {
    if (request.url.startsWith('/api/auth/')) {
      reply.header('cache-control', 'no-store');
      reply.header('pragma', 'no-cache');
    }
  });

  app.post('/api/auth/register', async (request, reply) => {
    const parsed = RegisterRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendHttpError(
        reply,
        400,
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message ?? 'Invalid registration input',
        parsed.error.issues,
      );
    }

    const { email, password, displayName } = parsed.data;
    const derivedName =
      displayName ?? (email.split('@')[0]?.slice(0, 100) || 'User');
    const passwordHash = await hashPassword(password);

    try {
      const created = await repository.createUserWithDefaultBot({
        email,
        passwordHash,
        displayName: derivedName,
      });

      const rawToken = generateSessionToken();
      const tokenHash = hashSessionToken(rawToken, env.SESSION_SECRET);
      await repository.createSession({
        userId: created.user.id,
        tokenHash,
        expiresAt: new Date(Date.now() + env.SESSION_TTL_MS),
      });

      setSessionCookie(reply, rawToken, env);
      return reply.code(201).send({
        user: toUserDto(created.user),
        sessionToken: rawToken,
      });
    } catch (err) {
      if (err instanceof EmailAlreadyExistsError) {
        return sendHttpError(
          reply,
          409,
          'EMAIL_ALREADY_EXISTS',
          'An account with this email already exists',
        );
      }
      throw err;
    }
  });

  app.post('/api/auth/login', async (request, reply) => {
    const parsed = LoginRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendHttpError(
        reply,
        400,
        'VALIDATION_ERROR',
        parsed.error.issues[0]?.message ?? 'Invalid login input',
      );
    }

    const user = await repository.findUserByEmail(parsed.data.email);
    if (!user) {
      return sendHttpError(
        reply,
        401,
        'INVALID_CREDENTIALS',
        'Invalid email or password',
      );
    }

    const valid = await verifyPassword(parsed.data.password, user.passwordHash);
    if (!valid) {
      return sendHttpError(
        reply,
        401,
        'INVALID_CREDENTIALS',
        'Invalid email or password',
      );
    }

    const rawToken = generateSessionToken();
    const tokenHash = hashSessionToken(rawToken, env.SESSION_SECRET);
    await repository.createSession({
      userId: user.id,
      tokenHash,
      expiresAt: new Date(Date.now() + env.SESSION_TTL_MS),
    });

    setSessionCookie(reply, rawToken, env);
    return reply.code(200).send({
      user: toUserDto(user),
      sessionToken: rawToken,
    });
  });

  app.post('/api/auth/dev-login', async (_request, reply) => {
    if (!env.ENABLE_DEV_LOGIN || env.NODE_ENV === 'production') {
      return sendHttpError(
        reply,
        403,
        'FORBIDDEN',
        'Development quick login is disabled',
      );
    }

    const devEmail = 'dev@bots.local';
    let user = await repository.findUserByEmail(devEmail);
    if (!user) {
      const passwordHash = await hashPassword('dev-account-secret-password');
      const created = await repository.createUserWithDefaultBot({
        email: devEmail,
        passwordHash,
        displayName: 'Dev Explorer',
      });
      user = created.user;
    }

    const rawToken = generateSessionToken();
    const tokenHash = hashSessionToken(rawToken, env.SESSION_SECRET);
    await repository.createSession({
      userId: user.id,
      tokenHash,
      expiresAt: new Date(Date.now() + env.SESSION_TTL_MS),
    });

    setSessionCookie(reply, rawToken, env);
    return reply.code(200).send({
      user: toUserDto(user),
      sessionToken: rawToken,
    });
  });

  app.get('/api/auth/me', async (request, reply) => {
    const resolved = await resolveSession(
      request,
      repository,
      env.SESSION_SECRET,
    );
    if (!resolved) {
      return sendHttpError(reply, 401, 'UNAUTHORIZED', 'Authentication required');
    }
    return reply.code(200).send({ user: toUserDto(resolved.user) });
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const resolved = await resolveSession(
      request,
      repository,
      env.SESSION_SECRET,
    );
    if (resolved) {
      const reason = 'User logged out';
      await repository.revokeSession(resolved.session.id);
      wsTicketStore.revokeBySessionId(resolved.session.id);
      registry.revokeSessionConnections(resolved.session.id, reason);
      await onSessionRevoked?.(resolved.session.id, reason, resolved.user.id);
      await pushService?.cleanupUser(resolved.user.id);
    }

    reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return reply.code(200).send({ ok: true });
  });

  // Public ticket issuance is limited to client/machine; browser_live tickets
  // may only be minted via the authenticated browserLive.open RPC.
  const wsTicketBodySchema = z.object({
    purpose: z.enum(['client', 'machine']).default('client'),
  });

  app.post('/api/auth/ws-ticket', async (request, reply) => {
    const resolved = await resolveSession(
      request,
      repository,
      env.SESSION_SECRET,
    );
    if (!resolved) {
      return sendHttpError(reply, 401, 'UNAUTHORIZED', 'Authentication required');
    }

    const parsedBody = wsTicketBodySchema.safeParse(request.body ?? {});
    if (!parsedBody.success) {
      return sendHttpError(
        reply,
        400,
        'VALIDATION_ERROR',
        'Invalid ws-ticket request payload',
      );
    }

    const issued = wsTicketStore.issue(
      resolved.user.id,
      resolved.session.id,
      parsedBody.data.purpose,
    );
    return reply.code(200).send({
      ticket: issued.ticket,
      expiresAt: issued.expiresAt.toISOString(),
      purpose: issued.purpose,
    });
  });

  app.post('/api/auth/machine-ticket', async (request, reply) => {
    const resolved = await resolveSession(
      request,
      repository,
      env.SESSION_SECRET,
    );
    if (!resolved) {
      return sendHttpError(reply, 401, 'UNAUTHORIZED', 'Authentication required');
    }

    const issued = wsTicketStore.issue(
      resolved.user.id,
      resolved.session.id,
      'machine',
    );
    return reply.code(200).send({
      ticket: issued.ticket,
      expiresAt: issued.expiresAt.toISOString(),
      purpose: issued.purpose,
    });
  });
}
