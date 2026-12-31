'use client';

import { type KeyboardEvent, useRef, useState } from 'react';
import { MessageFlow } from './message-flow';
import { getNextTabIndex } from './tab-keyboard';

const VIEWS = [
  { id: 'message', label: 'Message flow' },
  { id: 'flow', label: 'Local sync' },
  { id: 'compare', label: 'Compare' },
] as const;

type DiagramMode = (typeof VIEWS)[number]['id'];

function FlowDiagram() {
  return (
    <svg
      viewBox="0 0 920 330"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-labelledby="enbox-flow-title enbox-flow-desc"
      className="w-full h-auto min-w-[680px] block"
    >
      <title id="enbox-flow-title">How data flows in Enbox</title>
      <desc id="enbox-flow-desc">
        Apps on a user device read and write through a local DWN using scoped grants from the user
        wallet, then sync records over HTTP and WebSockets with a remote DWN server and other
        devices, with end-to-end encryption for module types marked encryptionRequired.
      </desc>

      <defs>
        <marker
          id="enbox-arrow"
          viewBox="0 0 10 10"
          refX="8.5"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 1 1.5 L 8.5 5 L 1 8.5" stroke="var(--enbox-text-secondary)" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </marker>
        <marker
          id="enbox-arrow-strong"
          viewBox="0 0 10 10"
          refX="8.5"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 1 1.5 L 8.5 5 L 1 8.5" stroke="var(--enbox-ink-strong)" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </marker>
      </defs>

      {/* Outer zone: User device */}
      <rect
        x="16"
        y="16"
        width="474"
        height="242"
        rx="10"
        fill="var(--enbox-surface-1)"
        stroke="var(--enbox-border-default)"
        strokeWidth="1"
        strokeDasharray="4 4"
      />
      <text
        x="32"
        y="38"
        fill="var(--enbox-text-tertiary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10.5"
        letterSpacing="0.08em"
      >
        USER DEVICE · OFFLINE-CAPABLE
      </text>

      {/* App A */}
      <rect
        x="32"
        y="56"
        width="162"
        height="58"
        rx="7"
        fill="var(--enbox-surface-2)"
        stroke="var(--enbox-border-default)"
        strokeWidth="1.2"
      />
      <text
        x="48"
        y="80"
        fill="var(--enbox-text-primary)"
        fontFamily="var(--enbox-font-sans)"
        fontSize="13"
        fontWeight="600"
      >
        App A
      </text>
      <text
        x="48"
        y="99"
        fill="var(--enbox-text-tertiary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10.5"
      >
        notes module
      </text>

      {/* App B */}
      <rect
        x="32"
        y="128"
        width="162"
        height="58"
        rx="7"
        fill="var(--enbox-surface-2)"
        stroke="var(--enbox-border-default)"
        strokeWidth="1.2"
      />
      <text
        x="48"
        y="152"
        fill="var(--enbox-text-primary)"
        fontFamily="var(--enbox-font-sans)"
        fontSize="13"
        fontWeight="600"
      >
        App B
      </text>
      <text
        x="48"
        y="171"
        fill="var(--enbox-text-tertiary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10.5"
      >
        notes + tasks
      </text>

      {/* Scoped permission note under apps */}
      <rect
        x="32"
        y="200"
        width="162"
        height="40"
        rx="6"
        fill="var(--enbox-bg)"
        stroke="var(--enbox-border-subtle)"
        strokeWidth="1"
      />
      <text
        x="113"
        y="218"
        textAnchor="middle"
        fill="var(--enbox-text-secondary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10"
      >
        Scoped permissions
      </text>
      <text
        x="113"
        y="232"
        textAnchor="middle"
        fill="var(--enbox-text-tertiary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="9.5"
      >
        approved per module
      </text>

      {/* Connectors: Apps -> Local DWN */}
      <path
        d="M 194 85 L 228 85 L 228 112 L 260 112"
        stroke="var(--enbox-text-secondary)"
        strokeWidth="1.25"
        markerEnd="url(#enbox-arrow)"
      />
      <path
        d="M 194 157 L 228 157 L 228 128 L 260 128"
        stroke="var(--enbox-text-secondary)"
        strokeWidth="1.25"
        markerEnd="url(#enbox-arrow)"
      />

      {/* Local DWN box */}
      <rect
        x="264"
        y="56"
        width="208"
        height="88"
        rx="8"
        fill="var(--enbox-surface-2)"
        stroke="var(--enbox-ink-strong)"
        strokeWidth="1.4"
      />
      <text
        x="278"
        y="84"
        fill="var(--enbox-ink-strong)"
        fontFamily="var(--enbox-font-sans)"
        fontSize="14"
        fontWeight="600"
      >
        Local DWN
      </text>
      <text
        x="278"
        y="105"
        fill="var(--enbox-text-secondary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="9.5"
      >
        IndexedDB / Level replica
      </text>
      <text
        x="278"
        y="124"
        fill="var(--enbox-text-tertiary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="9.5"
      >
        local reads, offline writes
      </text>

      {/* Wallet / Identity box */}
      <rect
        x="264"
        y="162"
        width="208"
        height="78"
        rx="8"
        fill="var(--enbox-bg)"
        stroke="var(--enbox-border-default)"
        strokeWidth="1.2"
      />
      <text
        x="282"
        y="188"
        fill="var(--enbox-text-primary)"
        fontFamily="var(--enbox-font-sans)"
        fontSize="13"
        fontWeight="600"
      >
        DID &amp; Key Vault
      </text>
      <text
        x="282"
        y="207"
        fill="var(--enbox-text-tertiary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10.5"
      >
        did:dht · did:jwk · did:web
      </text>
      <text
        x="282"
        y="224"
        fill="var(--enbox-text-tertiary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10"
      >
        signs + derives E2EE keys
      </text>

      {/* Vertical dashed connector: Vault <-> Local DWN */}
      <line
        x1="368"
        y1="144"
        x2="368"
        y2="162"
        stroke="var(--enbox-text-tertiary)"
        strokeWidth="1.2"
        strokeDasharray="3 3"
      />

      {/* Dashed connectors: Vault -> Scoped permissions -> Apps */}
      <line
        x1="264"
        y1="220"
        x2="198"
        y2="220"
        stroke="var(--enbox-text-tertiary)"
        strokeWidth="1.2"
        strokeDasharray="3 3"
        markerEnd="url(#enbox-arrow)"
      />
      <line
        x1="113"
        y1="200"
        x2="113"
        y2="189"
        stroke="var(--enbox-text-tertiary)"
        strokeWidth="1.2"
        strokeDasharray="3 3"
      />

      {/* Outer zone: Remote DWN */}
      <rect
        x="640"
        y="16"
        width="264"
        height="242"
        rx="10"
        fill="var(--enbox-surface-1)"
        stroke="var(--enbox-border-default)"
        strokeWidth="1"
        strokeDasharray="4 4"
      />
      <text
        x="656"
        y="38"
        fill="var(--enbox-text-tertiary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10.5"
        letterSpacing="0.08em"
      >
        ANY HOST · PORTABLE
      </text>

      {/* Remote DWN Server box */}
      <rect
        x="656"
        y="56"
        width="232"
        height="88"
        rx="8"
        fill="var(--enbox-surface-2)"
        stroke="var(--enbox-ink-strong)"
        strokeWidth="1.4"
      />
      <text
        x="670"
        y="84"
        fill="var(--enbox-ink-strong)"
        fontFamily="var(--enbox-font-sans)"
        fontSize="14"
        fontWeight="600"
      >
        Your Remote DWN
      </text>
      <text
        x="670"
        y="105"
        fill="var(--enbox-text-secondary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="9.5"
      >
        dev.dwn.enbox.id or self-hosted
      </text>
      <text
        x="670"
        y="124"
        fill="var(--enbox-text-tertiary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="9.5"
      >
        E2EE payloads per module type
      </text>

      {/* Arrow: Remote DWN <-> Other devices */}
      <line
        x1="772"
        y1="144"
        x2="772"
        y2="174"
        stroke="var(--enbox-text-secondary)"
        strokeWidth="1.25"
        markerEnd="url(#enbox-arrow)"
      />

      {/* Other devices & peers box */}
      <rect
        x="656"
        y="178"
        width="232"
        height="62"
        rx="8"
        fill="var(--enbox-bg)"
        stroke="var(--enbox-border-default)"
        strokeWidth="1.2"
      />
      <text
        x="674"
        y="204"
        fill="var(--enbox-text-primary)"
        fontFamily="var(--enbox-font-sans)"
        fontSize="13"
        fontWeight="600"
      >
        Other devices &amp; peers
      </text>
      <text
        x="674"
        y="223"
        fill="var(--enbox-text-tertiary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10"
      >
        discovered via DID document
      </text>

      {/* Bidirectional Live Sync arrows (rendered above container borders) */}
      <line
        x1="472"
        y1="92"
        x2="653"
        y2="92"
        stroke="var(--enbox-ink-strong)"
        strokeWidth="1.4"
        markerEnd="url(#enbox-arrow-strong)"
      />
      <line
        x1="656"
        y1="112"
        x2="475"
        y2="112"
        stroke="var(--enbox-text-secondary)"
        strokeWidth="1.25"
        markerEnd="url(#enbox-arrow)"
      />

      {/* Center sync label pill */}
      <rect
        x="520"
        y="60"
        width="88"
        height="22"
        rx="11"
        fill="var(--enbox-surface-2)"
        stroke="var(--enbox-border-strong)"
        strokeWidth="1"
      />
      <text
        x="564"
        y="74.5"
        textAnchor="middle"
        fill="var(--enbox-ink-strong)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10"
        fontWeight="500"
      >
        Live sync
      </text>
      <text
        x="564"
        y="132"
        textAnchor="middle"
        fill="var(--enbox-text-tertiary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10"
      >
        HTTP + WebSocket
      </text>

      {/* Bottom architectural strip */}
      <rect
        x="16"
        y="276"
        width="888"
        height="38"
        rx="7"
        fill="var(--enbox-surface-1)"
        stroke="var(--enbox-border-subtle)"
        strokeWidth="1"
      />
      <text
        x="164"
        y="299"
        textAnchor="middle"
        fill="var(--enbox-text-secondary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="11"
      >
        No app-owned user database
      </text>
      <line x1="312" y1="286" x2="312" y2="304" stroke="var(--enbox-border-default)" strokeWidth="1" />
      <text
        x="462"
        y="299"
        textAnchor="middle"
        fill="var(--enbox-text-secondary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="11"
      >
        Local-first replica, live sync
      </text>
      <line x1="612" y1="286" x2="612" y2="304" stroke="var(--enbox-border-default)" strokeWidth="1" />
      <text
        x="758"
        y="299"
        textAnchor="middle"
        fill="var(--enbox-text-secondary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="11"
      >
        Switch hosts via your DID
      </text>
    </svg>
  );
}

function CompareDiagram() {
  return (
    <svg
      viewBox="0 0 920 330"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-labelledby="enbox-compare-title enbox-compare-desc"
      className="w-full h-auto min-w-[680px] block"
    >
      <title id="enbox-compare-title">Traditional web apps compared with Enbox</title>
      <desc id="enbox-compare-desc">
        Traditional apps store user records in separate app-owned databases behind separate
        accounts. Enbox lets multiple apps read and write shared modules in a single user-controlled
        DWN using scoped wallet permissions.
      </desc>

      <defs>
        <marker
          id="cmp-arrow-muted"
          viewBox="0 0 10 10"
          refX="8.5"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto"
        >
          <path d="M 1 1.5 L 8.5 5 L 1 8.5" stroke="var(--enbox-text-tertiary)" strokeWidth="1.4" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </marker>
        <marker
          id="cmp-arrow-strong"
          viewBox="0 0 10 10"
          refX="8.5"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto"
        >
          <path d="M 1 1.5 L 8.5 5 L 1 8.5" stroke="var(--enbox-ink-strong)" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </marker>
      </defs>

      {/* Left panel: Traditional */}
      <rect
        x="16"
        y="16"
        width="430"
        height="298"
        rx="10"
        fill="var(--enbox-surface-1)"
        stroke="var(--enbox-border-subtle)"
        strokeWidth="1"
      />
      <text
        x="34"
        y="40"
        fill="var(--enbox-text-tertiary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10.5"
        letterSpacing="0.08em"
      >
        TRADITIONAL WEB APPS · SILOED BACKENDS
      </text>

      {[
        { y: 66, app: 'App A', db: "App A's DB", login: 'Account A' },
        { y: 132, app: 'App B', db: "App B's DB", login: 'Account B' },
        { y: 198, app: 'App C', db: "App C's DB", login: 'Account C' },
      ].map((row) => (
        <g key={row.app}>
          <rect
            x="34"
            y={row.y}
            width="100"
            height="46"
            rx="6"
            fill="var(--enbox-surface-2)"
            stroke="var(--enbox-border-default)"
            strokeWidth="1"
          />
          <text
            x="84"
            y={row.y + 27}
            textAnchor="middle"
            fill="var(--enbox-text-secondary)"
            fontFamily="var(--enbox-font-sans)"
            fontSize="13"
            fontWeight="500"
          >
            {row.app}
          </text>

          <line
            x1="134"
            y1={row.y + 23}
            x2="262"
            y2={row.y + 23}
            stroke="var(--enbox-text-tertiary)"
            strokeWidth="1.2"
            markerEnd="url(#cmp-arrow-muted)"
          />
          <rect
            x="160"
            y={row.y + 11}
            width="76"
            height="24"
            rx="4"
            fill="var(--enbox-bg)"
            stroke="var(--enbox-border-subtle)"
            strokeWidth="1"
          />
          <text
            x="198"
            y={row.y + 26.5}
            textAnchor="middle"
            fill="var(--enbox-text-tertiary)"
            fontFamily="var(--enbox-font-mono)"
            fontSize="9.5"
          >
            {row.login}
          </text>

          <rect
            x="266"
            y={row.y}
            width="162"
            height="46"
            rx="6"
            fill="var(--enbox-bg)"
            stroke="var(--enbox-border-default)"
            strokeWidth="1"
            strokeDasharray="3 3"
          />
          <text
            x="347"
            y={row.y + 27}
            textAnchor="middle"
            fill="var(--enbox-text-tertiary)"
            fontFamily="var(--enbox-font-mono)"
            fontSize="11.5"
          >
            {row.db}
          </text>
        </g>
      ))}

      <text
        x="34"
        y="280"
        fill="var(--enbox-text-tertiary)"
        fontFamily="var(--enbox-font-sans)"
        fontSize="12"
      >
        Each app holds its own copy behind its own login.
      </text>
      <text
        x="34"
        y="298"
        fill="var(--enbox-text-tertiary)"
        fontFamily="var(--enbox-font-sans)"
        fontSize="12"
      >
        Switching apps leaves your data trapped in the old server.
      </text>

      {/* Right panel: Enbox */}
      <rect
        x="474"
        y="16"
        width="430"
        height="298"
        rx="10"
        fill="var(--enbox-surface-1)"
        stroke="var(--enbox-border-strong)"
        strokeWidth="1.2"
      />
      <text
        x="492"
        y="40"
        fill="var(--enbox-ink-strong)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10.5"
        letterSpacing="0.08em"
      >
        ENBOX · SHARED MODULES, USER-OWNED STORE
      </text>

      {[
        { y: 66, app: 'App A', lineY: 89, targetY: 132 },
        { y: 132, app: 'App B', lineY: 155, targetY: 155 },
        { y: 198, app: 'App C', lineY: 221, targetY: 178 },
      ].map((row) => (
        <g key={row.app}>
          <rect
            x="492"
            y={row.y}
            width="92"
            height="46"
            rx="6"
            fill="var(--enbox-surface-2)"
            stroke="var(--enbox-border-default)"
            strokeWidth="1.2"
          />
          <text
            x="538"
            y={row.y + 27}
            textAnchor="middle"
            fill="var(--enbox-text-primary)"
            fontFamily="var(--enbox-font-sans)"
            fontSize="13"
            fontWeight="600"
          >
            {row.app}
          </text>
          <path
            d={`M 584 ${row.lineY} L 614 ${row.lineY} L 614 ${row.targetY} L 636 ${row.targetY}`}
            stroke="var(--enbox-text-secondary)"
            strokeWidth="1.25"
            markerEnd="url(#cmp-arrow-strong)"
          />
        </g>
      ))}

      {/* Scoped permission gate */}
      <rect
        x="640"
        y="94"
        width="68"
        height="122"
        rx="7"
        fill="var(--enbox-bg)"
        stroke="var(--enbox-border-strong)"
        strokeWidth="1.2"
      />
      <text
        x="674"
        y="148"
        textAnchor="middle"
        fill="var(--enbox-text-primary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10.5"
        fontWeight="600"
      >
        Scoped
      </text>
      <text
        x="674"
        y="164"
        textAnchor="middle"
        fill="var(--enbox-text-primary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10.5"
        fontWeight="600"
      >
        grants
      </text>

      <line
        x1="708"
        y1="155"
        x2="736"
        y2="155"
        stroke="var(--enbox-ink-strong)"
        strokeWidth="1.5"
        markerEnd="url(#cmp-arrow-strong)"
      />

      {/* User's DWN destination */}
      <rect
        x="740"
        y="74"
        width="146"
        height="162"
        rx="8"
        fill="var(--enbox-surface-2)"
        stroke="var(--enbox-ink-strong)"
        strokeWidth="1.6"
      />
      <text
        x="813"
        y="112"
        textAnchor="middle"
        fill="var(--enbox-ink-strong)"
        fontFamily="var(--enbox-font-sans)"
        fontSize="14.5"
        fontWeight="600"
      >
        Your DWN
      </text>
      <line x1="758" y1="126" x2="868" y2="126" stroke="var(--enbox-border-default)" strokeWidth="1" />
      <text
        x="813"
        y="150"
        textAnchor="middle"
        fill="var(--enbox-text-secondary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10.5"
      >
        notes records
      </text>
      <text
        x="813"
        y="170"
        textAnchor="middle"
        fill="var(--enbox-text-secondary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10.5"
      >
        tasks records
      </text>
      <text
        x="813"
        y="190"
        textAnchor="middle"
        fill="var(--enbox-text-secondary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="10.5"
      >
        profile records
      </text>
      <text
        x="813"
        y="218"
        textAnchor="middle"
        fill="var(--enbox-text-tertiary)"
        fontFamily="var(--enbox-font-mono)"
        fontSize="9.5"
      >
        E2EE per type · portable
      </text>

      <text
        x="492"
        y="280"
        fill="var(--enbox-text-secondary)"
        fontFamily="var(--enbox-font-sans)"
        fontSize="12"
      >
        One identity and one personal data store across compatible apps.
      </text>
      <text
        x="492"
        y="298"
        fill="var(--enbox-text-secondary)"
        fontFamily="var(--enbox-font-sans)"
        fontSize="12"
      >
        Revoke future DWN access or change hosts without losing data.
      </text>
    </svg>
  );
}

export function EcosystemDiagram() {
  const [mode, setMode] = useState<DiagramMode>('message');
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const nextIndex = getNextTabIndex(event, index, VIEWS.length);
    if (nextIndex === undefined) return;
    event.preventDefault();
    setMode(VIEWS[nextIndex].id);
    tabRefs.current[nextIndex]?.focus();
  }

  return (
    <figure className="enbox-surface-card rounded-xl overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 px-3 sm:px-4 py-2.5 border-b border-[var(--enbox-border-subtle)] bg-[var(--enbox-surface-2)]">
        <span className="font-mono text-xs text-[var(--enbox-text-tertiary)] uppercase tracking-[0.06em]">
          Architecture
        </span>
        <div
          role="tablist"
          aria-label="Architecture diagram view"
          className="inline-flex items-center gap-1 p-0.5 rounded-md border border-[var(--enbox-border-subtle)] bg-[var(--enbox-bg)]"
        >
          {VIEWS.map(({ id, label }, index) => {
            const isSelected = mode === id;
            return (
              <button
                key={id}
                ref={(node) => {
                  tabRefs.current[index] = node;
                }}
                id={`diagram-tab-${id}`}
                type="button"
                role="tab"
                tabIndex={isSelected ? 0 : -1}
                aria-selected={isSelected}
                aria-controls="diagram-panel"
                onClick={() => setMode(id)}
                onKeyDown={(event) => handleKeyDown(event, index)}
                className={`inline-flex items-center min-h-[40px] px-2.5 sm:px-3 py-1 rounded text-xs font-mono transition-colors cursor-pointer ${
                  isSelected
                    ? 'bg-[var(--enbox-ink-strong)] text-[var(--enbox-ink-inverse)] font-medium'
                    : 'text-[var(--enbox-text-tertiary)] hover:text-[var(--enbox-text-primary)]'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <div
        id="diagram-panel"
        role="tabpanel"
        aria-labelledby={`diagram-tab-${mode}`}
        className="bg-[var(--enbox-bg)]"
      >
        {mode === 'message' ? (
          <MessageFlow />
        ) : (
          <>
            <div className="p-4 sm:p-6 overflow-x-auto">
              {mode === 'flow' ? <FlowDiagram /> : <CompareDiagram />}
            </div>
            <div className="md:hidden px-4 py-2 border-t border-[var(--enbox-border-subtle)] bg-[var(--enbox-surface-2)] font-mono text-[11px] text-[var(--enbox-text-tertiary)]">
              Scroll horizontally to view full diagram →
            </div>
          </>
        )}
      </div>
    </figure>
  );
}
