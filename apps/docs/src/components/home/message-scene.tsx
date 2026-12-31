import { Check, Coffee, Fingerprint, Mail, MoonStar, Wifi, WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import styles from './message-flow.module.css';

const status = {
  Find: 'DID lookup',
  Send: 'Address found',
  Store: 'Message stored',
  Sync: 'Message stored',
} as const;

type Phase = keyof typeof status;

// One chat bubble appears on both devices so the reader can follow the same message.
function Invitation() {
  return (
    <g>
      <path
        d="M-54-31 Q-54-42-43-42 H43 Q54-42 54-31 V31 Q54 42 43 42 H-43 Q-54 42-54 31Z"
        fill="url(#chat)"
      />
      <Coffee x="-14" y="-28" size={28} color="white" strokeWidth={1.8} />
      <text y="25" fill="white" fontSize="15" fontWeight="600">
        Coffee at 3?
      </text>
    </g>
  );
}

function Phone({ phase }: { phase: Phase }) {
  return (
    <g>
      <rect x="-68" y="-112" width="136" height="224" rx="24" className={styles.shell} />
      <rect x="-63" y="-107" width="126" height="214" rx="20" fill="var(--screen)" />
      <rect x="-19" y="-100" width="38" height="8" rx="4" fill="var(--rim)" />
      <path d="M-53-76l-5 5 5 5 M-62-53H62" stroke="var(--rim)" fill="none" strokeWidth="1.5" />
      <text y="-66" fontSize="14" fontWeight="600">
        To Bob
      </text>
      <g className={phase === 'Find' ? styles.pop : undefined}>
        <Invitation />
      </g>
      <g transform="translate(0 74)">
        <rect x="-52" y="-14" width="104" height="28" rx="14" fill="var(--rim)" fillOpacity=".2" />
        <path d="M-43 0h9m-4.5-4.5v9" stroke="var(--rim)" strokeWidth="1.7" />
        {phase === 'Send' && (
          <circle className={styles.tap} cx="38" r="11" fill="none" stroke="var(--blue)" strokeWidth="2" />
        )}
        <circle cx="38" r="11" fill="#427af0" />
        <path d="M38 5V-5m-4 4 4-4 4 4" stroke="white" fill="none" strokeWidth="1.8" />
      </g>
      <path d="M-20 99H20" stroke="var(--rim)" strokeWidth="3" strokeLinecap="round" />
    </g>
  );
}

function Laptop({ online }: { online: boolean }) {
  return (
    <g>
      <rect x="-102" y="-73" width="204" height="142" rx="12" className={styles.shell} />
      <rect x="-96" y="-65" width="192" height="128" rx="6" fill="var(--screen)" />
      <circle cy="-69" r="1.6" fill={online ? 'var(--mint)' : 'var(--rim)'} />
      <path d="M-118 68H118L110 77Q108 79 101 79H-101Q-108 79-110 77Z" className={styles.shell} />
      <path d="M-22 69H22L18 73H-18Z" fill="var(--rim)" />
      {online ? (
        <>
          <Wifi x="70" y="-56" size={17} color="var(--mint)" />
          <g className={styles.waking} fill="var(--mint)">
            <Wifi x="-15" y="-24" size={30} color="var(--mint)" />
            <text y="27" fontSize="14">
              Online
            </text>
          </g>
          <g className={styles.received}>
            <text y="-41" fontSize="14" fontWeight="600">
              From Alice
            </text>
            <g transform="translate(0 10)">
              <Invitation />
            </g>
          </g>
        </>
      ) : (
        <g>
          <MoonStar x="-21" y="-38" size={42} color="var(--amber)" strokeWidth={1.5} />
          <g transform="translate(0 28)" fill="var(--muted)">
            <WifiOff x="-40" y="-12" size={17} color="var(--muted)" />
            <text x="12" fontSize="15" fontWeight="500">
              Offline
            </text>
          </g>
        </g>
      )}
    </g>
  );
}

function NodeStack({ phase }: { phase: Phase }) {
  const stored = phase === 'Store' || phase === 'Sync';
  return (
    <g>
      {phase === 'Store' && (
        <ellipse className={styles.pulse} rx="88" ry="39" cy="39" fill="none" stroke="var(--mint)" />
      )}
      <ellipse rx="93" ry="39" cy="39" fill="var(--violet)" opacity=".07" />
      <ellipse
        rx="107"
        ry="46"
        cy="39"
        stroke="var(--violet)"
        strokeOpacity=".3"
        strokeDasharray="3 5"
        fill="none"
      />
      {[2, 1, 0].map((layer) => (
        <g key={layer} transform={`translate(0 ${layer * 23 - 24})`}>
          <path
            d="M-76 0v12q0 4 7 7l61 27q8 4 16 0l61-27q7-3 7-7V0"
            fill="url(#rack)"
            stroke="var(--violet)"
          />
          <path
            d="M-70-6l62-27q8-4 16 0L70-6q12 6 0 12L8 33q-8 4-16 0L-70 6q-12-6 0-12Z"
            fill="url(#lid)"
            stroke="var(--violet)"
            strokeWidth="1.5"
          />
          <path d="M-61 16l15 6.5" stroke="var(--violet)" strokeWidth="3" strokeLinecap="round" />
          <circle cx="59" cy="17" r="2.7" fill={stored ? '#68efc5' : '#cab8ff'} />
          <circle cx="49" cy="21" r="2.7" fill={stored ? '#68efc5' : '#cab8ff'} />
        </g>
      ))}
      {stored ? (
        <g className={phase === 'Store' ? styles.pop : undefined}>
          <rect x="-22" y="-55" width="44" height="38" rx="9" fill="var(--mint)" />
          <Mail x="-13" y="-49" size={26} color="var(--enbox-ink-inverse)" />
        </g>
      ) : (
        <>
          <Fingerprint x="-20" y="-44" size={40} color="white" strokeWidth={1.5} />
          {phase === 'Find' && (
            <path
              className={styles.scan}
              d="M-24-24h48"
              stroke="#9fffea"
              strokeWidth="3"
              strokeLinecap="round"
            />
          )}
        </>
      )}
    </g>
  );
}

function Route({ path, active, sync }: { path: string; active: boolean; sync?: boolean }) {
  return (
    <g fill="none" strokeLinecap="round">
      <path d={path} stroke="var(--rim)" strokeDasharray="3 6" strokeWidth="2" />
      {active && (
        <g
          color={sync ? 'var(--mint)' : 'var(--blue)'}
          style={{ '--route': `path('${path}')` } as React.CSSProperties}
        >
          <path d={path} pathLength="1" stroke="currentColor" strokeWidth="2.5" className={styles.trail} />
          <g className={styles.flight}>
            <path
              d="M19 0-14-13-8 0-14 13Z"
              stroke="var(--screen)"
              strokeWidth="2"
              strokeLinejoin="round"
              fill="currentColor"
            />
            <path d="M-8 0H14" stroke="var(--screen)" strokeWidth="1.5" />
          </g>
        </g>
      )}
    </g>
  );
}

export function MessageScene({ phase }: { phase: Phase }) {
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 719px)');
    const update = (): void => setCompact(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  return (
    <svg
      aria-hidden="true"
      viewBox={compact ? '0 0 380 438' : '0 0 864 320'}
      className={styles.canvas}
      textAnchor="middle"
      fill="var(--enbox-text-primary)"
    >
      <title>A message from Alice to Bob</title>
      <defs>
        <linearGradient id="chat" x2="0.6" y2="1">
          <stop stopColor="#5085fb" />
          <stop offset="1" stopColor="#285ed4" />
        </linearGradient>
        <linearGradient id="rack">
          <stop stopColor="#544392" />
          <stop offset=".5" stopColor="#37276e" />
          <stop offset=".51" stopColor="#221847" />
          <stop offset="1" stopColor="#473581" />
        </linearGradient>
        <linearGradient id="lid" x2="1" y2="1">
          <stop stopColor="#a493fa" />
          <stop offset="1" stopColor="#5841b0" />
        </linearGradient>
      </defs>
      <Route
        path={compact ? 'M74 302 C0 107 23 86 190 93' : 'M114 155 C215 15 301 46 409 116'}
        active={phase === 'Send'}
      />
      <Route
        path={compact ? 'M190 93 C338 86 375 115 275 309' : 'M409 116 C529 34 625 24 722 170'}
        active={phase === 'Sync'}
        sync
      />
      <g transform={compact ? 'translate(74 302) scale(.87)' : 'translate(114 155)'}>
        <Phone phase={phase} />
      </g>
      <g transform={compact ? 'translate(275 314) scale(.81)' : 'translate(722 179)'}>
        <Laptop online={phase === 'Sync'} />
      </g>
      <g transform={compact ? 'translate(190 90) scale(.83)' : 'translate(409 141)'}>
        <NodeStack phase={phase} />
      </g>
      <g fontWeight="600" fontSize="17">
        <text x={compact ? 74 : 114} y={compact ? 419 : 294}>
          Alice’s phone
        </text>
        <text x={compact ? 275 : 722} y={compact ? 419 : 294}>
          Bob’s laptop
        </text>
        <text x={compact ? 190 : 409} y={compact ? 27 : 45}>
          Bob’s DWN
        </text>
      </g>
      <g transform={compact ? 'translate(190 176)' : 'translate(409 258)'}>
        <rect
          x="-85"
          y="-17"
          width="170"
          height="34"
          rx="17"
          fill="var(--screen)"
          stroke="var(--enbox-border-strong)"
        />
        {phase === 'Find' ? (
          <Fingerprint x="-72" y="-10" size={20} color="var(--violet)" />
        ) : (
          <Check x="-72" y="-10" size={20} color="var(--mint)" />
        )}
        <text x="10" y="5" fontSize="14" fontWeight="550">
          {status[phase]}
        </text>
      </g>
    </svg>
  );
}
