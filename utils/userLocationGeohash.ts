export interface UserLocationGeohashInput {
  trackingAllowed: boolean;
  authUid: string | null;
  ownerUid: string | null;
  geohash: string;
}

export type UserLocationGeohashWrite = (uid: string, geohash: string) => Promise<void>;

/** About one city block. Nearby alerts allow for the size of the cell, so more digits would add nothing. */
const STORED_LENGTH = 7;

/** How often the stored code was cut in this app session. */
let cuts = 0;
/** The stored code was cut: every persister writes its next position again, also in the same area. */
export const storedGeohashWasCut = (): void => { cuts += 1; };

export const createUserLocationGeohashPersister = (write: UserLocationGeohashWrite) => {
  let lastWrittenOwnerPrefix: string | null = null;
  let lastWrittenAfterCuts = cuts;
  let writeInFlight = false;

  return {
    async persist(input: UserLocationGeohashInput): Promise<'written' | 'skipped'> {
      const { trackingAllowed, authUid, ownerUid, geohash } = input;
      if (!trackingAllowed || !authUid || !ownerUid || authUid !== ownerUid) return 'skipped';

      const prefix = geohash.substring(0, 5);
      if (!prefix) return 'skipped';
      const ownerPrefix = `${ownerUid}:${prefix}`;
      const alreadyStored = ownerPrefix === lastWrittenOwnerPrefix && lastWrittenAfterCuts === cuts;
      if (writeInFlight || alreadyStored) return 'skipped';

      writeInFlight = true;
      const startedAfterCuts = cuts;
      try {
        await write(ownerUid, geohash.slice(0, STORED_LENGTH));
        lastWrittenOwnerPrefix = ownerPrefix;
        lastWrittenAfterCuts = startedAfterCuts;
        return 'written';
      } finally {
        writeInFlight = false;
      }
    },
  };
};
