import { randomBytes, randomInt } from 'node:crypto';
import { AVATAR_IDS, type LobbyPlayerCard } from '../../contracts';

/** The HttpOnly cookie that holds a guest's token. */
export const GUEST_COOKIE = 'kno_guest';
const GUEST_ID_PREFIX = 'guest_';

/** Guests have no account: nothing about them is ever stored. */
export const isGuestId = (userId: string) => userId.startsWith(GUEST_ID_PREFIX);

/** Players without an account, each good for one Lobby and forgotten with it (in memory, AD-8). */
export function createGuests() {
  const byToken = new Map<string, { code: string; card: LobbyPlayerCard }>();
  return {
    add(code: string, name: string): { token: string; card: LobbyPlayerCard } {
      const token = randomBytes(24).toString('base64url');
      const card: LobbyPlayerCard = {
        id: `${GUEST_ID_PREFIX}${randomBytes(9).toString('base64url')}`,
        username: name,
        avatar: AVATAR_IDS[randomInt(AVATAR_IDS.length)]!,
        title: null,
        guest: true,
      };
      byToken.set(token, { code, card });
      return { token, card };
    },
    idOf: (token: string): string | undefined => byToken.get(token)?.card.id,
    /** The guest's card, only in the Lobby they were let into. */
    card(code: string, userId: string): LobbyPlayerCard | undefined {
      for (const guest of byToken.values()) if (guest.code === code && guest.card.id === userId) return guest.card;
      return undefined;
    },
    forget(code: string): void {
      for (const [token, guest] of byToken) if (guest.code === code) byToken.delete(token);
    },
  };
}
