// Public interface of the lobbies module (AD-2). Other modules import only from here.
export { LobbyActor, DISCONNECT_GRACE_MS, DROP_GRACE_MS, REACTION_GAP_MS, IDLE_CLOSE_MS, REVEAL_MS, systemClock, type Clock, type GameQuestion, type GameResult, type LobbyEnv, type LobbyQuiz } from './actor';
export { createLobbyHub, type LobbyHub, type LobbyTransport, type HubDeps } from './hub';
export { GUEST_COOKIE, isGuestId } from './guests';
export { lobbyRoutes, type LobbyRouteDeps } from './routes';
export { attachLobbySockets } from './sockets';
export { deleteLobbiesUserData, lobbyPlayerIds, playedTogether, saveLobbyGame, type FinishedLobbyGame } from './results';
