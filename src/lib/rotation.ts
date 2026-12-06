// The fair rotation: one song per person per round.

export interface RotationSong {
  id: string;
  userId: string;
  createdAt: number; // ms
  boostedAt: number | null; // host pressed "Play next"
}

// Turns older than this don't count, so someone back from yesterday's jam
// joins at the back like any late joiner.
export const TURN_MEMORY_MS = 12 * 3600 * 1000;

/**
 * Waiting songs in the order they'll play.
 * - "Play next" songs first, most recently pressed on top. They still use up
 *   that person's turn.
 * - Then whoever's last turn was longest ago, each person's songs in the order
 *   they added them. Someone without a turn yet queues from when they added
 *   their first waiting song, so late joiners start at the back.
 */
export function orderRotation<T extends RotationSong>(songs: T[], lastTurns: Map<string, number>): T[] {
  const byAge = [...songs].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const order = byAge.filter((s) => s.boostedAt !== null).sort((a, b) => b.boostedAt! - a.boostedAt!);

  const waiting = new Map<string, T[]>();
  for (const s of byAge) {
    if (s.boostedAt === null) waiting.set(s.userId, [...(waiting.get(s.userId) ?? []), s]);
  }
  const turn = new Map([...waiting].map(([userId, list]) => [userId, lastTurns.get(userId) ?? list[0].createdAt]));
  let future = Number.MAX_SAFE_INTEGER / 2; // later than any real turn
  for (const s of order) turn.set(s.userId, future++);

  while (waiting.size > 0) {
    const [userId, list] = [...waiting].reduce((a, b) => (turn.get(b[0])! < turn.get(a[0])! ? b : a));
    order.push(list.shift()!);
    turn.set(userId, future++);
    if (list.length === 0) waiting.delete(userId);
  }
  return order;
}

interface Track {
  uri: string;
  name: string;
  artists: string;
}

// Spotify may swap a song for the same one under another ID (different country
// or release), so matching title and artists count too.
export function sameTrack(a: Track, b: Track): boolean {
  return a.uri === b.uri || (a.name === b.name && a.artists.slice(0, 200) === b.artists.slice(0, 200));
}
