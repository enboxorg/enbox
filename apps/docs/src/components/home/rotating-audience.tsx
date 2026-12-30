'use client';

import { useEffect, useState } from 'react';

const AUDIENCES = [
  'web apps',
  'agents',
  'humans',
  'organizations',
  'communities',
  'developers',
] as const;

const AUDIENCE_SUMMARY = `${AUDIENCES.slice(0, -1).join(', ')}, and ${AUDIENCES.at(-1)}.`;

const INTERVAL_MS = 3200;

interface RotationState {
  active: number;
  previous: number | null;
}

export function RotatingAudience() {
  const [state, setState] = useState<RotationState>({ active: 0, previous: null });

  useEffect(() => {
    const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    let timerId: number | undefined;

    const advance = () => {
      setState((current) => ({
        active: (current.active + 1) % AUDIENCES.length,
        previous: current.active,
      }));
    };

    const start = () => {
      if (timerId !== undefined || document.hidden || motionQuery.matches) return;
      timerId = window.setInterval(advance, INTERVAL_MS);
    };

    const stop = () => {
      if (timerId === undefined) return;
      window.clearInterval(timerId);
      timerId = undefined;
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        stop();
      } else {
        start();
      }
    };

    const handleMotionChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        stop();
        setState({ active: 0, previous: null });
      } else {
        start();
      }
    };

    start();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    motionQuery.addEventListener('change', handleMotionChange);

    return () => {
      stop();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      motionQuery.removeEventListener('change', handleMotionChange);
    };
  }, []);

  return (
    <>
      <span className="sr-only">{AUDIENCE_SUMMARY}</span>
      <span
        aria-hidden="true"
        className="relative inline-grid align-baseline overflow-clip py-[0.14em] -my-[0.14em]"
      >
        {AUDIENCES.map((label, index) => {
          let stateClass = 'enbox-audience-idle';
          if (index === state.active) {
            stateClass = 'enbox-audience-active';
          } else if (index === state.previous) {
            stateClass = 'enbox-audience-exit';
          }

          return (
            <span key={label} className={`col-start-1 row-start-1 ${stateClass}`}>
              {label}.
            </span>
          );
        })}
      </span>
    </>
  );
}
