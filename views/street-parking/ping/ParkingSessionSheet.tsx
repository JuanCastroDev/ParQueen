import React, { useState } from 'react';
import { Car, CheckCircle2, ChevronRight, Info, Navigation, ScanLine, XCircle } from 'lucide-react';
import { t, useLang } from '../../../i18n';
import { VehicleIcon } from '../../../utils/vehicleIcon';
import { EndParking } from './EndParking';
import { ParkingReminders, type ParkingRemindersProps } from './ParkingReminders';
import { SharePanel, type ShareActions, type ShareState } from './SharePanel';
import { StopSharingConfirm } from './StopSharingConfirm';
import { pt, sideName } from './pingFormat';
import { linkedPingView, type OwnPingRead } from './linkedPing';
import { useMinuteTick } from './useMinuteTick';
import { useSessionSignReminders } from '../../sign-scanner/SignReminders';
import './ping.css';
import './session.css';

export interface ParkingSessionSheetProps {
  vehicleType?: string | null;
  vehicleColor?: string | null;
  address?: string | null;
  /** Verified street and curb side. null until the curb resolver established them. */
  street: string | null;
  curbSide: string | null;
  parkedFor: string;
  arrived: boolean;
  onNavigate: () => void;

  linkedPingId: string | null;
  ownPing: OwnPingRead;
  share: ShareActions & ShareState;

  /** Curb-side or street confirmation, while the resolver is waiting for one. */
  task: React.ReactNode;
  taskPrompt: 'side' | 'street' | null;
  /** Parking rules for this session. Omitted while a confirmation is pending. */
  rules: React.ReactNode;
  rulesBusy: boolean;

  reminders: ParkingRemindersProps;
  /** Opens the Sign Scanner. Nothing in the session changes from there. */
  onScanSign?: () => void;
  onSignReminderChoice?: (cancel: boolean) => void;

  onStopSharing: () => Promise<void>;
  stopError: string | null;

  endOpen: boolean;
  removing: boolean;
  onEndOpen: () => void;
  onEndClose: () => void;
  onEnd: () => void;
  onEndAndRemove: () => void;
}

/** The parked session: where the car is, its Ping, the parking rules, reminders and how to end it. */
export const ParkingSessionSheet: React.FC<ParkingSessionSheetProps> = props => {
  useLang();
  const { share, street, curbSide, taskPrompt, reminders } = props;
  // Scheduled becomes live, and live becomes ended, while the sheet is open.
  const view = linkedPingView(props.linkedPingId, props.ownPing, useMinuteTick(5_000));
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const signReminders = useSessionSignReminders(reminders.sessionId);
  const shared = view.phase !== null && view.phase !== 'ended';

  const stop = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      await props.onStopSharing();
    } finally {
      setStopping(false);
    }
  };

  if (props.endOpen) {
    return (
      <div className="p2-sheet">
        <EndParking view={view} removing={props.removing} error={props.stopError}
          onEnd={props.onEnd} onEndAndRemove={props.onEndAndRemove} onClose={props.onEndClose}
          signReminders={signReminders.length} onSignReminderChoice={props.onSignReminderChoice} />
      </div>
    );
  }

  return (
    <div className="p2-active p3-active" data-parking-session={view.phase === null ? 'saved' : 'ping'}>
      <section className="p2-car p3-car" aria-labelledby="pq-car-address">
        <span className="p2-car-icon" aria-hidden="true">
          <VehicleIcon type={props.vehicleType} color={props.vehicleColor} size={24} />
        </span>
        <span className="p2-car-text">
          <span className="p2-eyebrow">{pt(street ? 'parked_at' : 'saved_location')}</span>
          <span className="p2-car-address" id="pq-car-address">{props.address || street || t('ping_modal.locating')}</span>
          <span className="p2-car-since">{props.parkedFor || t('my_car.just_parked')}{props.arrived ? ` · ${t('my_car.youve_arrived')}` : ''}</span>
        </span>
        <button type="button" className="p2-nav" onClick={props.onNavigate} aria-label={t('my_car.navigate')}>
          <Navigation size={17} strokeWidth={2.4} aria-hidden="true" /><span aria-hidden="true">{t('ping_flow.navigate')}</span>
        </button>
        {!taskPrompt && street && curbSide && (
          <span className="p2-curb is-verified">
            <CheckCircle2 size={15} strokeWidth={2.4} aria-hidden="true" />{pt('side_of', { side: sideName(curbSide), street })}
          </span>
        )}
        {!taskPrompt && street && !curbSide && <span className="p2-curb">{street}</span>}
        {taskPrompt && (
          <span className="p2-curb">
            <Info size={15} strokeWidth={2.3} aria-hidden="true" />{pt(taskPrompt === 'street' ? 'confirm_street_below' : 'confirm_side_below')}
          </span>
        )}
      </section>

      {props.task && (
        <section className="p2-task" aria-label={pt(taskPrompt === 'street' ? 'confirm_street_task' : 'confirm_side_task')}>
          {props.task}
        </section>
      )}

      <SharePanel view={view} {...share} />

      {props.rules && (
        <section className="p2-block pq-session-rules" aria-labelledby="pq-rules-title" aria-busy={props.rulesBusy}>
          <h3 className="p2-h" id="pq-rules-title">{pt('rules_title')}</h3>
          {props.rules}
        </section>
      )}

      {props.onScanSign && (
        <div className="p2-block">
          <div className="p2-list">
            <button type="button" className="p2-row" onClick={props.onScanSign}>
              <span className="p2-row-icon"><ScanLine size={18} strokeWidth={2.3} aria-hidden="true" /></span>
              <span className="p2-row-text"><span className="p2-row-title">{t('scanner.session_scan')}</span>
                <span className="p2-row-sub">{t('scanner.session_scan_sub')}</span></span>
              <ChevronRight size={18} strokeWidth={2.4} aria-hidden="true" className="p2-chev" />
            </button>
          </div>
        </div>
      )}

      <ParkingReminders {...reminders} />

      <section className="p2-block" aria-labelledby="pq-manage-title">
        <h3 className="p2-h" id="pq-manage-title">{pt('manage')}</h3>
        <div className="p2-list">
          {shared && (!confirmingStop ? (
            <button type="button" className="p2-row" aria-expanded={false} onClick={() => setConfirmingStop(true)}>
              <span className="p2-row-icon"><XCircle size={18} strokeWidth={2.3} aria-hidden="true" /></span>
              <span className="p2-row-text"><span className="p2-row-title">{t('my_car.stop_sharing')}</span>
                <span className="p2-row-sub">{pt('stop_row_sub')}</span></span>
            </button>
          ) : (
            <StopSharingConfirm phase={view.phase ?? 'unknown'} startsAt={view.startsAt} driverName={view.driverName}
              parked busy={stopping} error={props.stopError}
              onKeep={() => setConfirmingStop(false)} onStop={() => { void stop(); }} />
          ))}
          <button type="button" className="p2-row is-danger" onClick={props.onEndOpen} disabled={stopping}>
            <span className="p2-row-icon"><Car size={18} strokeWidth={2.3} aria-hidden="true" /></span>
            <span className="p2-row-text"><span className="p2-row-title">{t('active_ping.end_parking')}</span>
              <span className="p2-row-sub">{pt('end_row_sub')}</span></span>
            <ChevronRight size={18} strokeWidth={2.4} aria-hidden="true" className="p2-chev" />
          </button>
        </div>
      </section>
    </div>
  );
};
