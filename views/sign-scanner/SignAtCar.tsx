import React from 'react';
import { AlertTriangle, Car, CheckCircle2, HelpCircle, Info, Navigation } from 'lucide-react';
import { t, type Lang } from '../../i18n';
import type { SessionCleaning, SignComparison } from '../../utils/parkingSignLink';
import { formatClock, formatDate } from './signScannerPresentation';

export type AtCarAnswer = 'ask' | 'yes' | 'no';

interface SignAtCarProps {
  /** Where the driver parked, as the parking session names it. */
  place: string;
  answer: AtCarAnswer;
  onAnswer: (answer: AtCarAnswer) => void;
  comparison: SignComparison;
  cleaning: SessionCleaning | null;
  signStartsAt: number | null;
  /** Set when the phone was clearly somewhere else: nothing is asked and nothing can override it. */
  elsewhereMeters: number | null;
  /** A usable position put the phone near the car. Shown as evidence, never as proof. */
  nearCar: boolean;
  lang: Lang;
}

const ICON = { size: 18, strokeWidth: 2.2, 'aria-hidden': true } as const;

/** Compares a sign with the parked car only after the driver says the sign is at it (approved C8). */
export const SignAtCar = ({ place, answer, onAnswer, comparison, cleaning, signStartsAt, elsewhereMeters, nearCar, lang }: SignAtCarProps) => {
  const stamp = (at: number) => `${formatDate(at, lang)}, ${formatClock(at, lang)}`;
  const block = (heading: string, icon: React.ReactNode, title: string, body: string, extra?: React.ReactNode) => (
    <section className="pq-scan-advice pq-scan-car" aria-label={heading}>
      <h3 className="pq-scan-car-h">{heading}</h3>
      <p role="status">{icon}<span>{title}</span></p>
      <p className="pq-scan-rem-note">{body}</p>
      {extra}
    </section>
  );
  const yours = t('scanner.car_heading_yours');
  const compare = t('scanner.car_heading');

  if (elsewhereMeters !== null) {
    return block(yours, <HelpCircle {...ICON} />, t('scanner.car_elsewhere_title'),
      t('scanner.car_elsewhere_body', { meters: String(elsewhereMeters) }),
      <p className="pq-scan-rem-note">{t('scanner.car_unchanged')}</p>);
  }
  if (comparison === 'unavailable') {
    return block(yours, <Info {...ICON} />, t('scanner.car_unavailable_title'), t('scanner.car_unavailable_body'));
  }
  if (answer === 'no') {
    return block(yours, <Info {...ICON} />, t('scanner.car_separate_title'), t('scanner.car_separate_body'),
      <button type="button" className="pq-scan-link" onClick={() => onAnswer('ask')}>{t('scanner.car_change')}</button>);
  }
  if (answer === 'ask') {
    return (
      <section className="pq-scan-advice pq-scan-car" aria-label={compare}>
        <h3 className="pq-scan-car-h">{compare}</h3>
        <p><Car {...ICON} /><span>{t('scanner.car_question')}</span></p>
        <ul className="pq-scan-car-evidence">
          <li><Car size={16} aria-hidden /><span>{t('scanner.car_parked_on', { place })}</span></li>
          {nearCar && <li><Navigation size={16} aria-hidden /><span>{t('scanner.car_phone_near')}</span></li>}
        </ul>
        <button type="button" className="pq-scan-remind" onClick={() => onAnswer('yes')}>{t('scanner.car_yes')}</button>
        <button type="button" className="pq-scan-remind" onClick={() => onAnswer('no')}>{t('scanner.car_no')}</button>
        <p className="pq-scan-rem-note">{t('scanner.car_report_note')}</p>
      </section>
    );
  }
  const values = {
    parking: cleaning?.nextCleaningAt ? stamp(cleaning.nextCleaningAt) : '',
    sign: signStartsAt ? stamp(signStartsAt) : '',
  };
  return block(compare,
    comparison === 'same' ? <CheckCircle2 {...ICON} /> : comparison === 'none' ? <Info {...ICON} /> : <AlertTriangle {...ICON} />,
    t(`scanner.car_${comparison}_title`), t(`scanner.car_${comparison}_body`, values),
    <>
      <p className="pq-scan-rem-note">{t('scanner.car_answered')}</p>
      <p className="pq-scan-rem-note">{t('scanner.car_unchanged')}</p>
      <button type="button" className="pq-scan-link" onClick={() => onAnswer('ask')}>{t('scanner.car_change')}</button>
    </>);
};
