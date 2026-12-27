import { getFunctions, httpsCallable } from "firebase/functions";
import { getApp } from "firebase/app";
import { AI_PHOTO_CONSENT_VERSION, hasAiPhotoConsent, signedInAccountId } from "../utils/aiPhotoConsent";
import { getLang, type Lang } from "../i18n";

// All Gemini calls are proxied through Cloud Functions.
// The API key lives in Secret Manager and never reaches the browser bundle.

const getFns = () => getFunctions(getApp());

/** The analyzeSign v1 response. The model writes its text in the language the call asks for, else English. */
export interface SignAnalysisResult {
  status: "YES" | "NO" | "CONDITIONAL" | "ERROR";
  explanation: string;
  restrictionStartsAt?: string | null;
  restrictionEndsAt?: string | null;
  actionableAdvice?: string | null;
}

/** Why a reading did not arrive. Each one has its own screen, because the useful next step differs. */
export type SignReadingFailure =
  | "consent" | "network" | "timeout" | "unavailable" | "rate" | "account" | "too-large" | "unsupported-image" | "invalid";

export type SignReading =
  | { ok: true; result: SignAnalysisResult & { status: "YES" | "NO" | "CONDITIONAL" } }
  | { ok: false; reason: SignReadingFailure };

/** The Firebase SDK reports callable failures as "functions/<code>". */
function signReadingFailure(error: unknown): SignReadingFailure {
  const { code: rawCode, message: rawMessage } = (error ?? {}) as { code?: unknown; message?: unknown };
  const code = String(rawCode ?? "").replace(/^functions\//, "");
  const message = String(rawMessage ?? "");
  // The server asks for the permission statement; the screen asks the driver.
  if ((error as { details?: { code?: unknown } } | null)?.details?.code === "scan-consent-required") return "consent";
  switch (code) {
    case "deadline-exceeded": return "timeout";
    case "unauthenticated": return "account";
    // analyzeSign uses this code both for the hourly limit and when the AI service is busy.
    case "resource-exhausted": return /too many requests/i.test(message) ? "rate" : "unavailable";
    case "invalid-argument":
      if (/too large/i.test(message)) return "too-large";
      return /unsupported/i.test(message) ? "unsupported-image" : "invalid";
    // The SDK reports a request that never completed as code and message "internal".
    case "internal": return message === "internal" ? "network" : "unavailable";
    default: return "unavailable";
  }
}

/**
 * Sends the photo to analyzeSign, with a statement of the permission given.
 * Nothing is sent unless the signed-in account has agreed to Google's AI service.
 */
export const analyzeParkingSign = async (imageBase64: string): Promise<SignReading> => {
  const uid = signedInAccountId();
  if (!uid) return { ok: false, reason: "account" };
  if (!hasAiPhotoConsent(uid)) return { ok: false, reason: "consent" };
  try {
    const fn = httpsCallable<{ imageBase64: string; aiConsent: string; lang: Lang }, SignAnalysisResult>(getFns(), "analyzeSign");
    const { data } = await fn({ imageBase64, aiConsent: AI_PHOTO_CONSENT_VERSION, lang: getLang() });
    const status = data?.status;
    if ((status !== "YES" && status !== "NO" && status !== "CONDITIONAL") || typeof data.explanation !== "string") {
      return { ok: false, reason: "invalid" };
    }
    return { ok: true, result: { ...data, status } };
  } catch (error) {
    const reason = signReadingFailure(error);
    console.error("Sign reading failed:", reason);
    return { ok: false, reason };
  }
};

export const generateListingDescription = async (features: string[]): Promise<string> => {
  try {
    const fn = httpsCallable<{ features: string[] }, { description: string }>(
      getFns(),
      "generateListingDescription"
    );
    const result = await fn({ features });
    return result.data.description;
  } catch (error) {
    console.error("Gemini Text Error:", error);
    return "Secure parking spot available for rent.";
  }
};

// Messages D-04: conversation content is never sent to an AI service. The app has
// no client for the generateSmartReplies callable; quick replies are local
// (utils/messageQuickReplies.ts). Retiring the callable itself is a separate
// backend change (WP-01b).
