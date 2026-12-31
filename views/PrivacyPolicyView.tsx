import React from 'react';
import { LegalPage } from './legal/LegalPage';
import { privacyText } from './legal/privacyText';

export const PrivacyPolicyView = ({ onBack }: { onBack: () => void }) => (
  <LegalPage id="privacy" title="legal.privacy" text={privacyText} onBack={onBack} />
);
