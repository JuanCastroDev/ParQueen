import React from 'react';
import { LegalPage } from './legal/LegalPage';
import { termsText } from './legal/termsText';

export const TermsOfUseView = ({ onBack }: { onBack: () => void }) => (
  <LegalPage id="terms" title="legal.terms" text={termsText} onBack={onBack} />
);
