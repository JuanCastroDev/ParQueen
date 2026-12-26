import { getApp } from 'firebase/app';
import { getFunctions, httpsCallable } from 'firebase/functions';

export async function completeHandoffSuccessCallable(input: {
  spotId: string;
  finderId: string;
}): Promise<{ outcome?: string }> {
  const functions = getFunctions(getApp(), 'us-central1');
  const callable = httpsCallable<typeof input, { outcome?: string }>(functions, 'completeHandoffSuccess');
  try {
    const response = await callable(input);
    return response.data;
  } catch (error: any) {
    // A backend without this function (it is only a retry path): the stored
    // attestation is completed by the awardCrowns trigger. The caller still
    // waits for the server's own record before it shows success.
    if (error?.code === 'functions/not-found' || error?.code === 'functions/unimplemented') {
      return { outcome: 'unavailable' };
    }
    throw error;
  }
}
