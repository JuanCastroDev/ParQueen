import React, { useState, useEffect } from 'react';
import { CheckCircle2, ChevronRight, Clock, HelpCircle, MapPin, Users } from 'lucide-react';
import { InlineLoader } from '../../components/LoadingScreen';
import { t, useLang } from '../../i18n';
import { HANDOFF_FAILURE_REASONS, type HandoffFailureReason } from '../../utils/spotFeedback';
import { driverNameOf, ft } from './finder/format';
import { ParkedScreen, type ParkedSave } from './finder/ParkedScreen';
import { Btn, Status } from './finder/parts';

/** Stored reason values are unchanged; only what the driver reads is translated. */
const REASON_COPY: Record<HandoffFailureReason, { key: string; icon: typeof Users }> = {
    'Someone else got it': { key: 'reason_someone', icon: Users },
    "Finder hadn't left yet": { key: 'reason_not_left', icon: Clock },
    "Couldn't find the location": { key: 'reason_not_found', icon: MapPin },
    Other: { key: 'reason_other', icon: HelpCircle },
};

interface HandoffFlowProps {
    step: 'outcome' | 'celebration' | 'failure_reason' | 'waiting';
    finderName?: string | null;
    onOutcome: (outcome: 'success' | 'failed') => void;
    onFailureReason: (reason: string) => void;
    onSkip: () => void;
    /** Set when the terminal write was rejected. Stays inside this sheet. */
    submitError?: string | null;
    submitting?: boolean;
    onRetry?: () => void;
    /** The confirmed handoff's address and the private save of it. */
    address?: string;
    save?: ParkedSave;
    onRetrySave?: () => void;
    onManage?: () => void;
}

export const HandoffFlow: React.FC<HandoffFlowProps> = ({
    step, finderName, onOutcome, onFailureReason, onSkip,
    submitError = null, submitting = false, onRetry,
    address = '', save = null, onRetrySave, onManage,
}) => {
    useLang();
    const [submitted, setSubmitted] = useState(false);

    useEffect(() => {
        if (submitError) setSubmitted(false);
    }, [submitError]);

    const answer = (outcome: 'success' | 'failed') => {
        if (submitted || submitting) return;
        setSubmitted(true);
        return onOutcome(outcome);
    };

    const submissionStatus = (submitting || submitError) ? (
        <>
            {submitting && (
                <p data-testid="handoff-submit-pending" className="pqf-fine" role="status">
                    {t('handoff.submit_saving')}
                </p>
            )}
            {submitError && !submitting && (
                <div role="alert" data-testid="handoff-submit-error" className="pqf-error is-block">
                    <p>{submitError}</p>
                    {onRetry && (
                        <button
                            type="button"
                            data-testid="handoff-submit-retry"
                            disabled={submitting}
                            onClick={() => { if (!submitting) return onRetry(); }}
                            className="pqf-btn is-secondary"
                        >
                            {t('handoff.submit_retry')}
                        </button>
                    )}
                </div>
            )}
        </>
    ) : null;

    if (step === 'outcome') {
        return (
            <div className="pqf pqf-sheet">
                <Status kind="ok">{ft('arrival_confirmed')}</Status>
                <h2 className="pqf-title">{ft('outcome_question')}</h2>
                {address && <p className="pqf-sub">{address}</p>}
                <div className="pqf-row2 is-answer">
                    <Btn kind="secondary" disabled={submitted || submitting} onClick={() => answer('failed')}>{ft('no_luck')}</Btn>
                    <Btn disabled={submitted || submitting} onClick={() => answer('success')}>
                        <CheckCircle2 size={18} aria-hidden="true" />{ft('got_it')}
                    </Btn>
                </div>
                <p className="pqf-fine">{ft('outcome_fine', { name: driverNameOf(finderName) })}</p>
                {submissionStatus}
            </div>
        );
    }

    if (step === 'waiting') {
        return (
            <div className="pqf pqf-sheet">
                <div className="pqf-done" data-testid="handoff-waiting" role="status" aria-busy="true">
                    <span className="pqf-done-icon" aria-hidden="true"><InlineLoader size={24} /></span>
                    <h2>{ft('outcome_waiting')}</h2>
                    <p>{ft('outcome_waiting_body')}</p>
                </div>
            </div>
        );
    }

    if (step === 'celebration') {
        return (
            <ParkedScreen
                finderName={finderName}
                address={address}
                save={save}
                onRetrySave={onRetrySave}
                onManage={onManage ?? onSkip}
                onBackToMap={onSkip}
            />
        );
    }

    if (step === 'failure_reason') {
        return (
            <div className="pqf pqf-sheet">
                <h2 className="pqf-title is-sheet">{ft('what_happened')}</h2>
                <div className="pqf-list pqf-gap">
                    {HANDOFF_FAILURE_REASONS.map(value => {
                        const { key, icon: Icon } = REASON_COPY[value];
                        return (
                            <button
                                key={value}
                                type="button"
                                disabled={submitting}
                                onClick={() => { if (!submitting) return onFailureReason(value); }}
                                className="pqf-choice pqf-app handoff-failure-reason"
                            >
                                <Icon size={19} aria-hidden="true" />
                                <b>{ft(key)}</b>
                                <ChevronRight size={18} aria-hidden="true" />
                            </button>
                        );
                    })}
                </div>
                {submissionStatus}
            </div>
        );
    }

    return null;
};
