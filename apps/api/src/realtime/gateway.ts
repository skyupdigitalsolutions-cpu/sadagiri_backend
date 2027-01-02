import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { decodeJwt } from 'jose';
import { createAdapter } from '@socket.io/redis-adapter';
import { ADMIN_ROLES, type ClientToServer, type ServerToClient } from '@fc/contracts';
import { env } from '../config/env';
import { getRedis } from '../config/redis';
import { logger } from '../common/logger';
import { verifyAccessToken } from '../modules/auth/tokens';
import { onSessionsRevoked, revocationOf } from '../modules/auth/session-revocation';
import type { AuthContext } from '../common/context';
import { getDb } from '../config/database';
import { setOutboxEmitter, startOutboxSweep, stopOutboxSweep } from '../infra/outbox/publisher';
import { rooms } from './rooms';
import { setRoomJoiner } from './membership';
import { conversationsService } from '../modules/conversations/conversations.service';
import { loginLocationService, nextIndiaMidnight } from '../modules/login-location/login-location.service';

interface SocketData {
  auth: AuthContext;
  /** Caretakers (ADR 0016): when this socket must close for the daily location check; null = no deadline. */
  closeAt: number | null;
}

export type Io = Server<ClientToServer, ServerToClient, Record<string, never>, SocketData>;
let io: Io | undefined;

export { rooms };

/** Deactivation and access removal: the event goes out first (outbox), this disconnect is the backstop. */
const NOTICE_GRACE_MS = 3_000;
/** account:deactivated / family:access-revoked: let the event reach the client before closing the socket. */
const DISCONNECT_AFTER_EMIT_MS = 500;

/** Spread the midnight disconnects of many caretaker sockets over this window. */
const MIDNIGHT_SPREAD_MS = 60_000;

/**
 * Caretaker sockets and the daily location check (ADR 0016). A session that passed today's check (or has the
 * one-day exception, or the rule is off) may stay until the next midnight in India. One without today's check is
 * closed when its access token expires (at most 15 minutes), like its HTTP requests; after that it can only
 * reconnect with a token from a refresh that passed the check.
 */
export async function caretakerSocketCloseAt(auth: AuthContext, tokenExpMs: number, now = new Date()): Promise<number | null> {
  if (auth.role !== 'caretaker') return null;
  const session = await getDb().session.findUnique({ where: { id: auth.sessionId }, select: { locationCheckedOn: true } });
  if (await loginLocationService.sessionClearedToday(auth.userId, session?.locationCheckedOn ?? null, now)) {
    return nextIndiaMidnight(now).getTime() + Math.floor(Math.random() * MIDNIGHT_SPREAD_MS);
  }
  return tokenExpMs;
}

/** Patient rooms from the database (current assignments, the active family link), checked on every connect. */
async function patientRooms(auth: AuthContext): Promise<string[]> {
  const db = getDb();
  if (auth.role === 'family') {
    const links = await db.familyLink.findMany({ where: { familyUserId: auth.userId, status: 'active' }, select: { patientId: true } });
    return links.map((l) => rooms.patientFamily(l.patientId));
  }
  if (auth.role === 'caretaker' || auth.role === 'nurse' || auth.role === 'doctor') {
    const rows = await db.patientAssignment.findMany({ where: { staffId: auth.userId, unassignedAt: null }, select: { patientId: true } });
    return rows.map((a) => rooms.patientStaff(a.patientId));
  }
  return [];
}

/**
 * Socket.IO (packages/contracts/src/realtime.ts). Authenticated with the access token (`auth: { token }`);
 * the server alone decides the rooms. With REDIS_URL the Redis adapter spreads events across API
 * processes; without it, events reach only this process (fine for one dev server).
 * Patient and conversation rooms are joined by their modules.
 */
export function attachRealtime(server: HttpServer): Io {
  io = new Server(server, {
    path: '/socket.io',
    cors: { origin: env.CORS_ORIGINS, credentials: true },
    serveClient: false,
  });

  const redis = getRedis();
  if (redis) {
    const pub = redis.duplicate();
    const sub = redis.duplicate();
    io.adapter(createAdapter(pub, sub));
    logger.info('socket.io: redis adapter');
  } else {
    logger.info('socket.io: in-memory adapter (single instance, REDIS_URL not set)');
  }

  io.use(async (socket, next) => {
    try {
      const token = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
      if (typeof token !== 'string') throw new Error('missing token');
      const claims = await verifyAccessToken(token);
      if (await revocationOf(claims.sessionId)) throw new Error('session ended');
      socket.data.auth = claims;
      const exp = decodeJwt(token).exp;
      socket.data.closeAt = await caretakerSocketCloseAt(claims, typeof exp === 'number' ? exp * 1000 : Date.now());
      next();
    } catch {
      next(new Error('UNAUTHORIZED'));
    }
  });

  io.on('connection', (socket) => {
    const { userId, role, sessionId } = socket.data.auth;
    if (socket.data.closeAt !== null) {
      const timer = setTimeout(() => socket.disconnect(true), Math.max(0, socket.data.closeAt - Date.now()));
      timer.unref();
      socket.on('disconnect', () => clearTimeout(timer));
    }
    void socket.join([rooms.user(userId), rooms.session(sessionId), ...(ADMIN_ROLES.includes(role) ? [rooms.admins] : [])]);
    patientRooms(socket.data.auth)
      .then((list) => list.length && socket.join(list))
      .catch((err: unknown) => logger.error({ err, userId }, 'could not join patient rooms'));
    conversationsService
      .roomsOf(userId)
      .then((list) => list.length && socket.join(list))
      .catch((err: unknown) => logger.error({ err, userId }, 'could not join conversation rooms'));

    // user:typing is relayed (never stored) only when the sender takes part in the conversation; the check
    // is cached per socket. The client sends it at most every 3 s.
    const allowed = new Map<string, string | null>();
    socket.on('user:typing', (payload) => {
      const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId.toLowerCase() : '';
      if (!conversationId) return;
      const relay = (name: string | null) => {
        if (name === null) return;
        const room = rooms.conversation(conversationId);
        void socket.join(room);
        socket.to(room).emit('user:typing', { conversationId, userId, name });
      };
      if (allowed.has(conversationId)) return relay(allowed.get(conversationId) ?? null);
      conversationsService
        .typingName(userId, conversationId)
        .then((name) => {
          if (allowed.size > 200) allowed.clear();
          allowed.set(conversationId, name);
          relay(name);
        })
        .catch((err: unknown) => logger.error({ err, userId }, 'typing check failed'));
    });
    logger.debug({ userId, role }, 'socket connected');
  });

  onSessionsRevoked((ids, reason) => {
    if (reason === 'revoked') disconnectSessions(ids);
    else setTimeout(() => disconnectSessions(ids), NOTICE_GRACE_MS).unref();
  });

  const sio = io;
  setRoomJoiner((userIds, room) => {
    if (userIds.length) sio.in(userIds.map((id) => rooms.user(id))).socketsJoin(room);
  });
  setOutboxEmitter((to, event, payload, then) => {
    if (to.length === 0) return;
    // Event names and payloads are checked when the outbox row is written (addEvent is typed by ServerEvents).
    sio.to([...to]).emit(event as 'account:deactivated', payload as unknown as Parameters<ServerToClient['account:deactivated']>[0]);
    if (then === 'disconnect') setTimeout(() => sio.in([...to]).disconnectSockets(true), DISCONNECT_AFTER_EMIT_MS).unref();
  });
  startOutboxSweep();
  return io;
}

/** Disconnects every socket of these sessions (logout, password change, deactivation). */
export function disconnectSessions(sessionIds: readonly string[]): void {
  if (!io) return;
  for (const id of sessionIds) io.in(rooms.session(id)).disconnectSockets(true);
}

export async function closeRealtime(): Promise<void> {
  stopOutboxSweep();
  setOutboxEmitter(null);
  setRoomJoiner(undefined);
  await io?.close();
  io = undefined;
}
