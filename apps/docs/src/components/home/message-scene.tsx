import { Check, Coffee, Fingerprint, Mail, MoonStar, Search, Wifi, WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import styles from './message-flow.module.css';

type Recipient = { name: string; domain: string; nodes: [string, string] };

type Phase = 'Resolve' | 'Send' | 'Sync' | 'Reply' | 'Receive';

const alice: Recipient = { name: 'Alice', domain: 'alice.example', nodes: ['west', 'east'] };
const bob: Recipient = { name: 'Bob', domain: 'bob.example', nodes: ['home', 'cloud'] };

// Use the same endpoint names in the DID document and on the illustrated nodes.
function Resolution({ recipient }: { recipient: Recipient }) {
  return (
    <div className={styles.resolution}>
      <div className={styles.identity}>
        <Fingerprint size={30} />
        <div>
          <strong>{recipient.name}’s DID</strong>
          <code>did:web:{recipient.domain}</code>
        </div>
      </div>
      <div className={styles.resolver}>
        <span className={styles.arrow} />
        <Search size={20} />
        DID resolver
        <span className={styles.arrow} />
      </div>
      <div className={styles.document}>
        <strong>DID document · #dwn</strong>
        {recipient.nodes.map((node) => (
          <code key={node}>
            <Check size={15} />
            https://{node}.{recipient.domain}
          </code>
        ))}
      </div>
    </div>
  );
}

function Invitation() {
  return (
    <g>
      <rect x="-55" y="-42" width="110" height="84" rx="12" fill="url(#chat)" />
      <Coffee x="-14" y="-28" size={28} color="white" strokeWidth={1.8} />
      <text y="25" fill="white" fontSize="16" fontWeight="600">
        Coffee at 3?
      </text>
    </g>
  );
}

function Phone({ owner, phase, replying }: { owner: 'Alice' | 'Bob'; phase: Phase; replying: boolean }) {
  const isAlice = owner === 'Alice';
  const hasInvite = isAlice || replying || phase === 'Sync';
  const hasReply = isAlice ? phase === 'Receive' : replying;

  return (
    <g>
      <rect x="-68" y="-112" width="136" height="224" rx="24" className={styles.shell} />
      <rect x="-63" y="-107" width="126" height="214" rx="20" fill="var(--screen)" />
      <rect x="-19" y="-100" width="38" height="8" rx="4" fill="var(--rim)" />
      <path d="M-53-76l-5 5 5 5 M-62-53H62" stroke="var(--rim)" fill="none" strokeWidth="1.5" />
      <text y="-66" fontSize="16" fontWeight="600">
        {isAlice ? 'Chat · Bob' : 'Chat · Alice'}
      </text>
      {hasInvite ? (
        <g className={!isAlice && phase === 'Sync' ? styles.received : undefined}>
          <Invitation />
        </g>
      ) : (
        <g fill="var(--muted)">
          <Wifi x="-15" y="-28" size={30} color="var(--mint)" />
          <text y="24" fontSize="16">
            Online
          </text>
        </g>
      )}
      {hasReply ? (
        <g className={isAlice ? styles.received : styles.pop}>
          <rect x="-53" y="53" width="106" height="33" rx="12" fill="var(--mint)" />
          <text y="75" fontSize="17" fontWeight="650" fill="var(--enbox-ink-inverse)">
            See you!
          </text>
        </g>
      ) : (
        <g transform="translate(0 74)">
          <rect x="-52" y="-14" width="104" height="28" rx="14" fill="var(--rim)" fillOpacity=".2" />
          <path d="M-43 0h9m-4.5-4.5v9" stroke="var(--rim)" strokeWidth="1.7" />
          {isAlice && phase === 'Send' && (
            <circle className={styles.tap} cx="38" r="11" fill="none" stroke="var(--blue)" strokeWidth="2" />
          )}
          <circle cx="38" r="11" fill="#427af0" />
          <path d="M38 5V-5m-4 4 4-4 4 4" stroke="white" fill="none" strokeWidth="1.8" />
        </g>
      )}
      <path d="M-20 99H20" stroke="var(--rim)" strokeWidth="3" strokeLinecap="round" />
    </g>
  );
}

function Laptop({ online, syncing }: { online: boolean; syncing: boolean }) {
  return (
    <g>
      <rect x="-102" y="-73" width="204" height="142" rx="12" className={styles.shell} />
      <rect x="-96" y="-65" width="192" height="128" rx="6" fill="var(--screen)" />
      <circle cy="-69" r="1.6" fill={online ? 'var(--mint)' : 'var(--rim)'} />
      <path d="M-118 68H118L110 77Q108 79 101 79H-101Q-108 79-110 77Z" className={styles.shell} />
      <path d="M-22 69H22L18 73H-18Z" fill="var(--rim)" />
      {!online && (
        <g className={syncing ? styles.sleeping : undefined}>
          <MoonStar x="-21" y="-38" size={42} color="var(--amber)" strokeWidth={1.5} />
          <g transform="translate(0 28)" fill="var(--muted)">
            <WifiOff x="-44" y="-13" size={17} color="var(--muted)" />
            <text x="12" fontSize="17" fontWeight="500">
              Offline
            </text>
          </g>
        </g>
      )}
      {syncing && (
        <g className={styles.waking} fill="var(--mint)">
          <Wifi x="-15" y="-24" size={30} color="var(--mint)" />
          <text y="27" fontSize="17">
            Online
          </text>
        </g>
      )}
      {(online || syncing) && (
        <g className={syncing ? styles.received : undefined}>
          <Wifi x="70" y="-56" size={17} color="var(--mint)" />
          <text y="-41" fontSize="16" fontWeight="600">
            From Alice
          </text>
          <g transform="translate(0 10)">
            <Invitation />
          </g>
        </g>
      )}
    </g>
  );
}

function NodeStack({ phase }: { phase: Phase }) {
  const stored = phase !== 'Resolve';
  const arriving = phase === 'Send' || phase === 'Reply';
  return (
    <g>
      {arriving && (
        <ellipse className={styles.pulse} rx="88" ry="39" cy="39" fill="none" stroke="var(--mint)" />
      )}
      <ellipse rx="93" ry="39" cy="39" fill="var(--rack-edge)" opacity=".07" />
      <ellipse
        rx="107"
        ry="46"
        cy="39"
        stroke="var(--rack-edge)"
        strokeOpacity=".3"
        strokeDasharray="3 5"
        fill="none"
      />
      {[2, 1, 0].map((layer) => (
        <g key={layer} transform={`translate(0 ${layer * 23 - 24})`}>
          <path
            d="M-76 0v12q0 4 7 7l61 27q8 4 16 0l61-27q7-3 7-7V0"
            fill="url(#rack)"
            stroke="var(--rack-edge)"
          />
          <path
            d="M-70-6l62-27q8-4 16 0L70-6q12 6 0 12L8 33q-8 4-16 0L-70 6q-12-6 0-12Z"
            fill="url(#lid)"
            stroke="var(--rack-edge)"
            strokeWidth="1.5"
          />
          <path d="M-61 16l15 6.5" stroke="var(--rack-edge)" strokeWidth="3" strokeLinecap="round" />
          <circle cx="59" cy="17" r="2.7" fill={stored ? '#68efc5' : '#cab8ff'} />
          <circle cx="49" cy="21" r="2.7" fill={stored ? '#68efc5' : '#cab8ff'} />
        </g>
      ))}
      {stored ? (
        <g className={arriving ? styles.received : undefined}>
          <rect x="-22" y="-55" width="44" height="38" rx="9" fill="var(--mint)" />
          <Mail x="-13" y="-49" size={26} color="var(--enbox-ink-inverse)" />
        </g>
      ) : (
        <Fingerprint x="-20" y="-44" size={40} color="white" strokeWidth={1.5} />
      )}
    </g>
  );
}

function Route({ path, active, reply = false }: { path: string; active: boolean; reply?: boolean }) {
  return (
    <g fill="none" strokeLinecap="round">
      <path className={styles.route} d={path} stroke="var(--rim)" strokeDasharray="3 6" strokeWidth="2" />
      {active && (
        <g
          color={reply ? 'var(--mint)' : 'var(--blue)'}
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

// The two layouts keep the phones on opposite sides. Each device only
// needs to sync from one of the published replicas.
const wide = {
  viewBox: '0 0 880 400',
  alice: 'translate(118 182)',
  bob: 'translate(712 96) scale(.74)',
  laptop: 'translate(712 297) scale(.83)',
  nodes: ['translate(403 92) scale(.77)', 'translate(403 276) scale(.77)'],
  labels: [
    [118, 327],
    [712, 206],
    [712, 386],
    [403, 178],
    [403, 362],
  ],
  send: ['M118 182 Q216 42 403 92', 'M118 182 Q216 325 403 276'],
  sync: ['M403 92 Q565 20 712 96', 'M403 276 Q565 203 712 297'],
  reply: ['M712 96 Q565 20 403 92', 'M712 96 Q588 120 403 276'],
  receive: 'M403 92 Q216 42 118 182',
};

const narrow = {
  viewBox: '0 0 380 374',
  alice: 'translate(59 259) scale(.72)',
  bob: 'translate(321 259) scale(.72)',
  laptop: 'translate(190 285) scale(.59)',
  nodes: ['translate(94 79) scale(.72)', 'translate(286 79) scale(.72)'],
  labels: [
    [59, 362],
    [321, 362],
    [190, 362],
    [94, 22],
    [286, 22],
  ],
  send: ['M59 244 Q0 80 94 79', 'M59 244 Q121 105 286 79'],
  sync: ['M286 79 Q380 80 321 244', 'M94 79 Q191 133 190 285'],
  reply: ['M321 244 Q380 80 286 79', 'M321 244 Q259 105 94 79'],
  receive: 'M94 79 Q0 80 59 244',
};

export function MessageScene({ phase, replying }: { phase: Phase; replying: boolean }) {
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 719px)');
    const update = (): void => setCompact(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  const recipient = replying ? alice : bob;
  const layout = compact ? narrow : wide;
  const labels = [
    'Alice’s phone',
    'Bob’s phone',
    'Bob’s laptop',
    ...recipient.nodes.map((node) => `${recipient.name}’s ${node} DWN`),
  ];
  return (
    <div data-reply={replying} data-resolving={phase === 'Resolve'}>
      <Resolution recipient={recipient} />
      <svg
        aria-hidden="true"
        viewBox={layout.viewBox}
        className={styles.canvas}
        textAnchor="middle"
        fill="var(--enbox-text-primary)"
      >
        <title>Alice invites Bob for coffee and Bob replies</title>
        <defs>
          <linearGradient id="chat" x2="0.6" y2="1">
            <stop stopColor="#5085fb" />
            <stop offset="1" stopColor="#285ed4" />
          </linearGradient>
          <linearGradient id="rack">
            <stop stopColor="var(--rack-side)" />
            <stop offset=".5" stopColor="var(--rack-shadow)" />
            <stop offset=".51" stopColor="#181738" />
            <stop offset="1" stopColor="var(--rack-side)" />
          </linearGradient>
          <linearGradient id="lid" x2="1" y2="1">
            <stop stopColor="var(--rack-top)" />
            <stop offset="1" stopColor="var(--rack-side)" />
          </linearGradient>
        </defs>
        {replying ? (
          <>
            {layout.reply.map((path) => (
              <Route key={path} path={path} active={phase === 'Reply'} reply />
            ))}
            <Route path={layout.receive} active={phase === 'Receive'} reply />
          </>
        ) : (
          <>
            {layout.send.map((path) => (
              <Route key={path} path={path} active={phase === 'Send'} />
            ))}
            {layout.sync.map((path, i) => (
              <g key={path} className={i === 1 ? styles.later : undefined}>
                <Route path={path} active={phase === 'Sync'} />
              </g>
            ))}
          </>
        )}
        <g transform={layout.alice}>
          <Phone owner="Alice" phase={phase} replying={replying} />
        </g>
        <g transform={layout.bob}>
          <Phone owner="Bob" phase={phase} replying={replying} />
        </g>
        <g transform={layout.laptop} className={styles.later}>
          <Laptop online={replying} syncing={phase === 'Sync'} />
        </g>
        {layout.nodes.map((transform) => (
          <g key={transform} transform={transform}>
            <g className={styles.node}>
              <NodeStack phase={phase} />
            </g>
          </g>
        ))}
        <g fontWeight="600" fontSize={compact ? 15 : 17}>
          {labels.map((label, i) => (
            <text key={label} x={layout.labels[i][0]} y={layout.labels[i][1]}>
              {label}
            </text>
          ))}
        </g>
      </svg>
    </div>
  );
}
