export interface UserLocationGeohashInput {
  trackingAllowed: boolean;
  authUid: string | null;
  ownerUid: string | null;
  geohash: string;
}

export type UserLocationGeohashWrite = (uid: string, geohash: string) => Promise<void>;

/** About one city block. Nearby alerts allow for the size of the cell, so more digits would add nothing. */
const STORED_LENGTH = 7;

export const createUserLocationGeohashPersister = (write: UserLocationGeohashWrite) => {
  let lastWrittenOwnerPrefix: string | null = null;
  let writeInFlight = false;
  let generation = 0;

  return {
    /** The stored code was cut: write the next position again, also in the same area. */
    reset(): void {
      generation += 1;
      lastWrittenOwnerPrefix = null;
    },
    async persist(input: UserLocationGeohashInput): Promise<'written' | 'skipped'> {
      const { trackingAllowed, authUid, ownerUid, geohash } = input;
      if (!trackingAllowed || !authUid || !ownerUid || authUid !== ownerUid) return 'skipped';

      const prefix = geohash.substring(0, 5);
      if (!prefix) return 'skipped';
      const ownerPrefix = `${ownerUid}:${prefix}`;
      if (writeInFlight || ownerPrefix === lastWrittenOwnerPrefix) return 'skipped';

      writeInFlight = true;
      const startedIn = generation;
      try {
        await write(ownerUid, geohash.slice(0, STORED_LENGTH));
        if (startedIn === generation) lastWrittenOwnerPrefix = ownerPrefix;
        return 'written';
      } finally {
        writeInFlight = false;
      }
    },
  };
};

/**
 * Location is off, so the stored place has to go. The rules let nobody delete the record, so the code is cut to its
 * first letter, which only says which part of the continent, and which no nearby alert can match.
 */
export const forgetStoredGeohash = async (
  uid: string,
  read: (uid: string) => Promise<unknown>,
  write: UserLocationGeohashWrite,
): Promise<'forgotten' | 'nothing'> => {
  const stored = await read(uid);
  if (typeof stored !== 'string' || stored.length <= 1) return 'nothing';
  await write(uid, stored.slice(0, 1));
  return 'forgotten';
};
