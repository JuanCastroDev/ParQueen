import React from 'react';
import { Check } from 'lucide-react';
import type { SideConfirmation } from '../../utils/canonicalCurbClient';
import {
  type CurbCardinal,
  curbScreenPosition,
  obliqueCardinalsMatch,
  OPPOSITE,
  sidesForBearing,
} from '../../utils/curbOrientation';
import { streetIntelClientFeaturesEnabled } from '../../utils/streetIntelClientFeatures';
import { useLang } from '../../i18n';
import { confirmSideLabel, pt, sideName } from './ping/pingFormat';
import { radioKeys, Spinner } from './ping/PingParts';
import { StreetArt } from './ping/StreetArt';
import './ping/ping.css';

type Props = Readonly<{
  confirmation: SideConfirmation;
  /** Called only from Confirm, with the selected curb of the challenge on screen. */
  onSelect: (candidateToken: string) => void;
  onCancel: () => void;
  loading: boolean;
  allowDiagonalCurbDrawing?: boolean;
}>;

const AXIS: Readonly<Record<string, string>> = {
  North: 'east-west', South: 'east-west', East: 'north-south', West: 'north-south',
};

export function curbCrossSectionReady(
  confirmation: SideConfirmation,
  options: Readonly<{ allowDiagonalCurbDrawing?: boolean }> = {},
): boolean {
  const [first, second] = confirmation.curbs;
  if (confirmation.orientation.north !== 'up' || first.token === second.token) return false;
  if (OPPOSITE[first.cardinal] !== second.cardinal) return false;
  if (confirmation.orientation.axis === 'oblique') {
    const allowDiagonal = options.allowDiagonalCurbDrawing ?? streetIntelClientFeaturesEnabled();
    const hasDrivingChoice = Boolean(first.drivingSide && second.drivingSide && first.drivingSide !== second.drivingSide);
    if (!allowDiagonal && !hasDrivingChoice) return false;
    return obliqueCardinalsMatch(
      confirmation.orientation.bearingDegrees,
      first.cardinal,
      second.cardinal,
    );
  }
  return AXIS[first.cardinal] === confirmation.orientation.axis
    && AXIS[second.cardinal] === confirmation.orientation.axis;
}

type Curb = SideConfirmation['curbs'][number];

/**
 * The two curbs in drawing order: north above south, west left of east, left before
 * right for a verified direction of traffic. Null when the drawing cannot place them.
 */
function orderedCurbs(confirmation: SideConfirmation): readonly [Curb, Curb] | null {
  const pair = (first: Curb | undefined, second: Curb | undefined) => (first && second ? [first, second] as const : null);
  const facing = (cardinal: CurbCardinal) => confirmation.curbs.find(curb => curb.cardinal === cardinal);
  const left = confirmation.curbs.find(curb => curb.drivingSide === 'left');
  const right = confirmation.curbs.find(curb => curb.drivingSide === 'right');
  if (left && right) return [left, right];
  if (confirmation.orientation.axis === 'east-west') return pair(facing('North'), facing('South'));
  if (confirmation.orientation.axis === 'north-south') return pair(facing('West'), facing('East'));
  if (confirmation.orientation.axis !== 'oblique') return null;
  const bearing = confirmation.orientation.bearingDegrees;
  const sides = sidesForBearing(bearing);
  if (!sides || confirmation.curbs.some(curb => !curbScreenPosition(bearing, curb.cardinal))) return null;
  return pair(facing(sides.LEFT), facing(sides.RIGHT));
}

const challengeKey = (confirmation: SideConfirmation) => confirmation.curbs.map(curb => curb.token).join('|');

/**
 * Which side of the street? Tapping a curb only highlights it. Nothing is sent until
 * Confirm, and a new challenge remounts this step with nothing selected, so a
 * selection can never be confirmed against another challenge.
 */
// ping.css is scoped to .pq-ping and this step also renders outside a Ping sheet (My Car), so it brings its own scope.
export const CurbSideCrossSection: React.FC<Props> = props => (
  <div className="pq-ping">
    <SideStep key={challengeKey(props.confirmation)} {...props} />
  </div>
);

const SideStep: React.FC<Props> = ({
  confirmation, onSelect, onCancel, loading,
  allowDiagonalCurbDrawing = streetIntelClientFeaturesEnabled(),
}) => {
  useLang();
  const [selected, setSelected] = React.useState<string | null>(null);

  const curbs = curbCrossSectionReady(confirmation, { allowDiagonalCurbDrawing }) ? orderedCurbs(confirmation) : null;
  if (!curbs) {
    return (
      <div className="p2-side pq-curb-side-fallback" role="status">
        <h3 className="p2-q">{pt('side_unclear')}</h3>
        <p className="p2-q-sub">{pt('side_unclear_sub')}</p>
        <button type="button" className="p2-secondary p2-wide" data-curb-action="cancel" onClick={onCancel}>{pt('side_continue')}</button>
      </div>
    );
  }

  const traffic = Boolean(curbs[0].drivingSide && curbs[1].drivingSide);
  const oblique = !traffic && confirmation.orientation.axis === 'oblique';
  const orient = traffic || confirmation.orientation.axis === 'north-south' ? 'vertical' : 'horizontal';
  const chosen = curbs.find(curb => curb.token === selected) ?? null;
  const highlight = !chosen ? null : chosen === curbs[0] ? 'first' : 'second';
  const bearing = confirmation.orientation.axis === 'oblique' ? confirmation.orientation.bearingDegrees : 90;
  const label = (curb: Curb) => (traffic ? pt(`side_${curb.drivingSide}`) : sideName(curb.cardinal));
  const confirm = () => {
    if (chosen && !loading) onSelect(chosen.token);
  };

  const choice = (curb: Curb, index: 0 | 1) => {
    const isChosen = chosen === curb;
    const place = oblique ? 'oblique' : orient === 'horizontal' ? (index ? 'bottom' : 'top') : (index ? 'right' : 'left');
    const position = oblique ? curbScreenPosition(bearing, curb.cardinal) : null;
    return (
      <button
        key={index}
        type="button"
        role="radio"
        aria-checked={isChosen}
        className={`pq-curb-side-choice ${oblique ? `p2-curb-pin p3-curb-pin${isChosen ? ' is-selected' : ''}` : `p2-curb-btn p3-curb-btn is-${place}`}`}
        {...(traffic ? { 'data-driving-side': curb.drivingSide } : { 'data-cardinal': curb.cardinal })}
        data-place={place}
        style={position ? { left: `${position.x}%`, top: `${position.y}%`, '--pin-x': position.x } as React.CSSProperties : undefined}
        disabled={loading}
        onClick={() => { if (!loading) setSelected(curb.token); }}
      >
        <span className={`p2-curb-chip${isChosen ? ' is-selected' : ''}`}>
          {isChosen
            ? <span className="p3-chip-check" aria-hidden="true"><Check size={12} strokeWidth={3.4} /></span>
            : <span className="p2-curb-radio" aria-hidden="true" />}
          {label(curb)}
        </span>
      </button>
    );
  };

  return (
    <div className="p2-side p3-side">
      <h3 className="p2-q">{confirmation.streetName ? pt('side_q', { street: confirmation.streetName }) : pt('side_q_plain')}</h3>
      <p className="p2-q-sub">{pt(traffic ? 'side_hint_traffic' : 'side_hint')}</p>
      <div className={`p2-street p3-street is-${oblique ? 'oblique' : orient}`} role="radiogroup" aria-label={pt('side_group')} onKeyDown={radioKeys}>
        {oblique
          ? <div className="p2-street-rot" style={{ transform: `rotate(${bearing - 90}deg)` }}><StreetArt orient="horizontal" highlight={highlight} /></div>
          : <StreetArt orient={orient} highlight={highlight} traffic={traffic} label={orient === 'horizontal' ? confirmation.streetName : undefined} />}
        {choice(curbs[0], 0)}
        {choice(curbs[1], 1)}
        {!traffic && (
          <span className="p2-compass" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="14" height="14"><path d="M12 3l5 14-5-3-5 3z" fill="currentColor" /></svg>N
          </span>
        )}
      </div>
      <p className="p2-fine is-center">{pt(traffic ? 'side_fine_traffic' : 'side_fine')}</p>
      <button type="button" className="p2-primary p2-wide p3-confirm-btn" data-curb-action="confirm"
        disabled={!chosen || loading} aria-busy={loading || undefined} onClick={confirm}>
        {loading ? <><Spinner /><span>{pt('side_confirming')}</span></>
          : <span>{!chosen ? pt('side_choose') : traffic ? pt(`confirm_${chosen.drivingSide}`) : confirmSideLabel(chosen.cardinal)}</span>}
      </button>
      <div className="p2-notsure">
        <button type="button" className="p2-link" data-curb-action="cancel" onClick={onCancel} disabled={loading}>{pt('side_not_sure')}</button>
        <span className="p2-fine">{pt('side_not_sure_sub')}</span>
      </div>
    </div>
  );
};
