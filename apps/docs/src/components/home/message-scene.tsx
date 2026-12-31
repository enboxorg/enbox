import { ArrowUp, Check, Coffee, FileJson, Fingerprint, Mail, MoonStar, Wifi, WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import styles from './message-flow.module.css';

type Owner = 'Alice' | 'Bob';
type Phase = 'Compose' | 'Resolve' | 'Locate' | 'Send' | 'Sync' | 'Reply' | 'Receive';

function Compose() {
  return (
    <div className={styles.intro}>
      <strong className={styles.heading}>Alice invites Bob for coffee</strong>
      <div className={styles.chat}>
        <div className={styles.contact}>
          <Fingerprint size={32} />
          <div>
            <strong>Bob</strong>
            <code>did:web:bob.example</code>
          </div>
        </div>
        <div className={styles.bubble}>
          <Coffee size={28} />
          Coffee at 3?
        </div>
        <div className={styles.composer} aria-hidden="true">
          <span>Coffee at 3?</span>
          <ArrowUp size={32} />
        </div>
      </div>
    </div>
  );
}

// The ring follows the lookup as the resolver fetches the DID document.
function ResolverGlobe() {
  return (
    <svg viewBox="-52 -52 104 104" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <title>DID resolver</title>
      <circle r="36" fill="currentColor" fillOpacity=".1" />
      <ellipse rx="17" ry="36" />
      <path d="M-36 0H36M-30-20Q0-12 30-20M-30 20Q0 12 30 20" />
      <circle r="45" strokeDasharray="2 5" opacity=".55" />
      <g className={styles.orbit}>
        <path d="M0-45A45 45 0 0 1 45 0" strokeWidth="3" strokeLinecap="round" />
        <circle cx="45" r="4" fill="currentColor" />
      </g>
    </svg>
  );
}

// Keep the card mounted as it leaves the conversation and becomes the resolver input.
function Lookup({ recipient, entering }: { recipient: Owner; entering: boolean }) {
  const sender = recipient === 'Bob' ? 'Alice' : 'Bob';
  const domain = `${recipient.toLowerCase()}.example`;
  return (
    <div className={styles.resolution} data-entering={entering} aria-hidden={entering}>
      <div className={styles.query}>
        <svg viewBox="0 0 116 88" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <title>Decentralized identifier</title>
          <rect x="10" y="10" width="96" height="68" rx="11" fill="var(--screen)" />
          <path d="M11 24h94" opacity=".5" />
          <circle cx="20" cy="17" r="2" fill="currentColor" />
          <Fingerprint x="20" y="33" size={36} />
          <path d="M65 40h29M65 51h22M65 62h14" strokeLinecap="round" strokeWidth="3" />
        </svg>
        <code>
          did:web:<b>{domain}</b>
        </code>
      </div>

      <div className={styles.details}>
        <strong className={styles.heading}>
          {sender} resolves {recipient}’s DID
        </strong>
        <div className={styles.request} aria-hidden="true">
          <span />
        </div>
        <div className={styles.resolver}>
          <ResolverGlobe />
          DID resolver
        </div>
        <div className={styles.result} aria-hidden="true">
          <span />
        </div>
        <div className={styles.document}>
          <strong>
            <FileJson size={20} />
            {recipient}’s DID document
          </strong>
          <div className={styles.source}>
            <b>{domain}</b>/.well-known/did.json
          </div>
          <dl>
            <dt>id</dt>
            <dd>#dwn</dd>
            <dt>type</dt>
            <dd>DecentralizedWebNode</dd>
          </dl>
          <code className={styles.endpoint}>
            <span aria-hidden="true" className={styles.selection} />
            serviceEndpoint
          </code>
        </div>
      </div>
    </div>
  );
}

// The extracted URL stays mounted as it moves from the document to the destination.
function Resolution({ recipient, phase }: { recipient: Owner; phase: Phase }) {
  const entering = phase === 'Compose' || phase === 'Sync';
  return (
    <>
      {(entering || phase === 'Resolve') && (
        <Lookup recipient={phase === 'Sync' ? 'Alice' : recipient} entering={entering} />
      )}
      {phase === 'Locate' && <strong className={styles.destinationName}>{recipient}’s DWN</strong>}
      {phase !== 'Compose' && (
        <code className={styles.address}>
          <Check size={18} />
          https://dwn.{recipient.toLowerCase()}.example
          {phase === 'Locate' && <span className={styles.pin} />}
        </code>
      )}
    </>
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

function Phone({ owner, phase, replying }: { owner: Owner; phase: Phase; replying: boolean }) {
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

function NodeStack({ owner, phase, replying }: { owner: Owner; phase: Phase; replying: boolean }) {
  const isAlice = owner === 'Alice';
  const target = isAlice === replying;
  const arriving = target && (phase === 'Send' || phase === 'Reply');
  // Bob keeps the invite while the reply travels through Alice’s DWN.
  const stored = arriving || (isAlice ? phase === 'Receive' : replying || phase === 'Sync');

  return (
    <g data-owner={owner}>
      <defs>
        <linearGradient id={`rack-${owner}`}>
          <stop stopColor="var(--rack-side)" />
          <stop offset=".5" stopColor="var(--rack-shadow)" />
          <stop offset=".51" stopColor="#181738" />
          <stop offset="1" stopColor="var(--rack-side)" />
        </linearGradient>
        <linearGradient id={`lid-${owner}`} x2="1" y2="1">
          <stop stopColor="var(--rack-top)" />
          <stop offset="1" stopColor="var(--rack-side)" />
        </linearGradient>
      </defs>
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
            fill={`url(#rack-${owner})`}
            stroke="var(--rack-edge)"
          />
          <path
            d="M-70-6l62-27q8-4 16 0L70-6q12 6 0 12L8 33q-8 4-16 0L-70 6q-12-6 0-12Z"
            fill={`url(#lid-${owner})`}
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
          <rect
            x="-22"
            y="-55"
            width="44"
            height="38"
            rx="9"
            fill={isAlice ? 'var(--mint)' : 'var(--blue)'}
          />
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

// Both DWNs stay in place. The active diagonal changes direction for the reply.
const wide = {
  width: 880,
  height: 444,
  alice: 'translate(113 295) scale(.95)',
  bob: 'translate(766 295) scale(.95)',
  laptop: 'translate(512 324) scale(1.02)',
  nodes: { Alice: 235, Bob: 645, y: 98, scale: 0.9 },
  labels: [
    [113, 427],
    [766, 427],
    [512, 427],
    [235, 28],
    [645, 28],
  ],
  send: 'M113 288 Q372 51 645 98',
  phoneSync: 'M645 98 Q827 78 766 290',
  laptopSync: 'M645 98 Q521 127 512 324',
  reply: 'M766 288 Q508 51 235 98',
  receive: 'M235 98 Q53 78 113 290',
};

const narrow = {
  width: 380,
  height: 374,
  alice: 'translate(59 259) scale(.72)',
  bob: 'translate(321 259) scale(.72)',
  laptop: 'translate(190 285) scale(.59)',
  nodes: { Alice: 94, Bob: 286, y: 79, scale: 0.72 },
  labels: [
    [59, 362],
    [321, 362],
    [190, 362],
    [94, 22],
    [286, 22],
  ],
  send: 'M59 244 Q121 105 286 79',
  phoneSync: 'M286 79 Q380 80 321 244',
  laptopSync: 'M286 79 Q191 133 190 285',
  reply: 'M321 244 Q259 105 94 79',
  receive: 'M94 79 Q0 80 59 244',
};

const labels = ['Alice’s phone', 'Bob’s phone', 'Bob’s laptop', 'Alice’s DWN', 'Bob’s DWN'];

export function MessageScene({ phase, replying }: { phase: Phase; replying: boolean }) {
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 719px)');
    const update = (): void => setCompact(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  const layout = compact ? narrow : wide;
  const { width, height, nodes } = layout;
  const recipient = replying ? 'Alice' : 'Bob';
  return (
    <div className={styles.stage} data-reply={replying} data-phase={phase}>
      {phase === 'Compose' && <Compose />}
      <Resolution recipient={recipient} phase={phase} />
      <svg
        aria-hidden="true"
        viewBox={`0 0 ${width} ${height}`}
        style={
          {
            '--node-x': `${(100 * nodes[recipient]) / width}%`,
            '--node-y': `${(100 * nodes.y) / height}%`,
          } as React.CSSProperties
        }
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
        </defs>
        {replying ? (
          <Route path={layout.reply} active={phase === 'Reply'} reply />
        ) : (
          <Route path={layout.send} active={phase === 'Send'} />
        )}
        <Route path={layout.receive} active={phase === 'Receive'} reply />
        <Route path={layout.phoneSync} active={phase === 'Sync'} />
        <g className={styles.later}>
          <Route path={layout.laptopSync} active={phase === 'Sync'} />
        </g>
        <g transform={layout.alice}>
          <Phone owner="Alice" phase={phase} replying={replying} />
        </g>
        <g transform={layout.bob}>
          <Phone owner="Bob" phase={phase} replying={replying} />
        </g>
        <g transform={layout.laptop} className={styles.later}>
          <Laptop online={replying} syncing={phase === 'Sync'} />
        </g>
        {(['Alice', 'Bob'] as const).map((owner) => (
          <g
            key={owner}
            transform={`translate(${nodes[owner]} ${nodes.y}) scale(${nodes.scale})`}
            className={owner === recipient ? styles.target : undefined}
          >
            <NodeStack owner={owner} phase={phase} replying={replying} />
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
