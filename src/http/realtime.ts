import type { IncomingHttpHeaders, Server as HttpServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import { LOBBY_NAMESPACE, NOTIFICATION_EVENT, NOTIFICATIONS_NAMESPACE, SOCKET_PATH, UNREAD_EVENT } from '../contracts';
import { parse } from 'hono/utils/cookie';
import { GUEST_COOKIE, attachLobbySockets } from '../modules/lobbies';
import type { Logger } from '../logger';
import type { createApp } from './app';

type App = ReturnType<typeof createApp>;

export type RealtimeOptions = {
  /** Browser origins allowed to open sockets (the web app's origin, AD-12). */
  trustedOrigins: readonly string[];
  logger?: Logger;
};

function toHeaders(source: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return headers;
}

/**
 * Whether a socket request may connect. Browsers always send the page's Origin, so only the web app
 * gets in with its cookie. React Native sends the API's own address as Origin, so an Origin equal
 * to the requested Host is fine too: another site's page can't send that.
 */
function originAllowed(origin: string | undefined, host: string | undefined, trusted: readonly string[]): boolean {
  if (!origin || trusted.includes(origin)) return true;
  if (!host) return false;
  try {
    const from = new URL(origin);
    // Parsing Host with the Origin's scheme drops default ports on both sides (:443, :80).
    return from.host === new URL(`${from.protocol}//${host}`).host;
  } catch {
    return false;
  }
}

/** The player's Better Auth session (cookie, or `auth.token` as a bearer token for native clients); Lobbies also take guests by their cookie. */
export function socketAuth(app: App, options: { guests?: boolean } = {}) {
  return async (socket: Socket, next: (error?: Error) => void) => {
    try {
      const headers = toHeaders(socket.request.headers);
      const token = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
      if (typeof token === 'string' && token) headers.set('authorization', `Bearer ${token}`);
      const user = await app.accounts.service.sessionUser(headers);
      const guestToken = options.guests ? parse(headers.get('cookie') ?? '', GUEST_COOKIE)[GUEST_COOKIE] : undefined;
      const userId = user?.id ?? (guestToken && app.lobbies.guestId(guestToken));
      if (!userId) return next(new Error('accounts.unauthorized'));
      socket.data.userId = userId;
      next();
    } catch {
      next(new Error('accounts.unauthorized'));
    }
  };
}

/**
 * Socket.IO on the API's HTTP server (AD-1, one instance): `/notifications` pushes notifications
 * live to every signed-in socket of the recipient (FR-26); `/lobby` runs Lobbies (FR-27–FR-34).
 */
export function attachRealtime(httpServer: HttpServer, app: App, options: RealtimeOptions): Server {
  const io = new Server(httpServer, {
    path: SOCKET_PATH,
    serveClient: false,
    allowRequest: (req, callback) => callback(null, originAllowed(req.headers.origin, req.headers.host, options.trustedOrigins)),
  });

  const notifications = io.of(NOTIFICATIONS_NAMESPACE);
  notifications.use(socketAuth(app));
  notifications.on('connection', (socket) => {
    void socket.join(`user:${socket.data.userId as string}`);
  });
  const bus = app.social.notifications.bus;
  bus.on('notification', (userId, event) => notifications.to(`user:${userId}`).emit(NOTIFICATION_EVENT, event));
  bus.on('unread', (userId, unread) => notifications.to(`user:${userId}`).emit(UNREAD_EVENT, { unread }));

  // Lobbies (AD-8): one namespace, each Lobby a server actor.
  const lobby = io.of(LOBBY_NAMESPACE);
  lobby.use(socketAuth(app, { guests: true }));
  attachLobbySockets(lobby, app.lobbies);

  options.logger?.debug('realtime attached');
  return io;
}
