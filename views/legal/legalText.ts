// The shape of a legal page. privacyText.ts and termsText.ts are converted from the approved web pages.
export type LegalInline = string | { b: string } | { mail: string };
export type LegalBlock = { p: LegalInline[] } | { ul: LegalInline[][] };
export interface LegalArticle {
  /** Label and value: when it took effect, when it last changed. */
  dates: string[][];
  intro: LegalBlock[];
  sections: { title: string; blocks: LegalBlock[] }[];
}
export type LegalText = Record<'en' | 'es', LegalArticle>;
