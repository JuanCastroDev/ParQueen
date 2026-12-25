import React from 'react';

/** Illustration of a street with parked cars. Not drawn from street data, and labelled that way. */
const ART = { horizontal: { A: 320, C: 228, walk: 40, lane: 36 }, vertical: { A: 250, C: 320, walk: 60, lane: 40 } };
const CARS = {
  horizontal: [[22, 128, 236], [64, 172, 276]],
  vertical: [[16, 150], [70, 196]],
};
const CAR_LENGTH = 46;
const CAR_WIDTH = 22;

const ParkedCar: React.FC<{ x: number; y: number }> = ({ x, y }) => (
  <g transform={`translate(${x} ${y})`} className="p2-art-car">
    <rect width={CAR_LENGTH} height={CAR_WIDTH} rx="7" />
    <rect x="29" y="3.5" width="9" height="15" rx="2.5" className="p2-art-glass" />
    <rect x="8" y="3.5" width="7" height="15" rx="2" className="p2-art-glass" />
  </g>
);

export const StreetArt: React.FC<{
  orient: 'horizontal' | 'vertical';
  label?: string;
  traffic?: boolean;
  highlight: 'first' | 'second' | null;
}> = ({ orient, label, traffic, highlight }) => {
  const { A, C, walk, lane } = ART[orient];
  const band = walk + lane + 2;
  const rows = [walk + 2 + (lane - CAR_WIDTH) / 2, C - walk - 2 - lane + (lane - CAR_WIDTH) / 2];
  const body = (
    <>
      <rect x="0" y="0" width={A} height={walk} className="p2-art-walk" />
      <rect x="0" y={C - walk} width={A} height={walk} className="p2-art-walk" />
      <rect x="0" y={walk} width={A} height={C - 2 * walk} className="p2-art-road" data-road="" />
      <rect x="0" y="0" width={A} height="7" className="p2-art-bldg" />
      <rect x="0" y={C - 7} width={A} height="7" className="p2-art-bldg" />
      <rect x="0" y={walk - 2} width={A} height="4" className="p2-art-curb" />
      <rect x="0" y={C - walk - 2} width={A} height="4" className="p2-art-curb" />
      <line x1="0" x2={A} y1={C / 2} y2={C / 2} className="p3-art-center" />
      {CARS[orient].map((row, i) => row.map(x => <ParkedCar key={`${i}-${x}`} x={x} y={rows[i]} />))}
      {highlight && (
        <rect x="1.5" y={highlight === 'first' ? 1.5 : C - band + 1.5} width={A - 3} height={band - 3} rx="10" className="p3-art-hi" />
      )}
      {label && <text x={A / 2} y={C / 2 - 9} textAnchor="middle" className="p2-art-label">{label}</text>}
    </>
  );
  return (
    <>
      <svg viewBox={orient === 'horizontal' ? `0 0 ${A} ${C}` : `0 0 ${C} ${A}`} className="p2-art" aria-hidden="true">
        {orient === 'horizontal' ? body : <g transform={`rotate(-90) translate(-${A} 0)`}>{body}</g>}
      </svg>
      {traffic && <span className="p2-art-traffic" aria-hidden="true">↑</span>}
    </>
  );
};
