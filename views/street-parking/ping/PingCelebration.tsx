import React, { useEffect, useRef } from 'react';
import { t, useLang } from '../../../i18n';
import './ping.css';

/** Long enough to read. With reduced motion the same surface shows, without movement. */
export const CELEBRATION_MS = 3400;

/** Spot Pinged! plays after the Ping committed. onDone runs once, when it has finished. */
export const PingCelebration: React.FC<{ onDone: () => void }> = ({ onDone }) => {
  useLang();
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    const id = setTimeout(() => done.current(), CELEBRATION_MS);
    return () => clearTimeout(id);
  }, []);
  return (
    <div className="pq-ping p4-celebrate absolute inset-0 z-50 flex items-start justify-center pointer-events-none">
      <div className="ping-celebration flex flex-col items-center gap-5" role="status">
        <div className="relative flex items-center justify-center">
          <div className="ping-ring" />
          <div className="ping-ring ping-ring-2" />
          <div className="ping-ring ping-ring-3" />
          <img src="/Parqueen_Logo.png" alt="" className="ping-logo-drop relative z-10 w-20 h-20 object-contain drop-shadow-2xl" />
        </div>
        <div className="ping-text-fade p4-celebrate-text">
          <p className="p4-celebrate-title">{t('my_car.spot_pinged')}</p>
          <p className="p4-celebrate-sub">{t('my_car.nearby_notified')}</p>
        </div>
      </div>
    </div>
  );
};
