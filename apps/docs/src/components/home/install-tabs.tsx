'use client';

import { useState } from 'react';
import { CopyButton } from './copy-button';

const TARGETS = [
  { id: 'create', label: 'New app', command: 'bun create @enbox/dapp' },
  { id: 'browser', label: 'Browser', command: 'bun add @enbox/browser' },
  { id: 'api', label: 'Node / CLI', command: 'bun add @enbox/api' },
  { id: 'server', label: 'Server', command: 'bun add @enbox/dwn-server' },
] as const;

export function InstallTabs() {
  const [activeId, setActiveId] = useState<(typeof TARGETS)[number]['id']>('create');
  const active = TARGETS.find((target) => target.id === activeId) ?? TARGETS[0];

  return (
    <div className="w-full max-w-[460px]">
      <div
        role="tablist"
        aria-label="Package install targets"
        className="flex items-center gap-4 mb-2 px-0.5"
      >
        {TARGETS.map((target) => {
          const isSelected = target.id === active.id;
          return (
            <button
              key={target.id}
              id={`install-tab-${target.id}`}
              type="button"
              role="tab"
              aria-selected={isSelected}
              aria-controls="install-command-panel"
              onClick={() => setActiveId(target.id)}
              className={`font-mono text-xs pb-1 border-b transition-colors cursor-pointer ${
                isSelected
                  ? 'border-[var(--enbox-ink-strong)] text-[var(--enbox-ink-strong)] font-medium'
                  : 'border-transparent text-[var(--enbox-text-tertiary)] hover:text-[var(--enbox-text-primary)]'
              }`}
            >
              {target.label}
            </button>
          );
        })}
      </div>
      <div
        id="install-command-panel"
        role="tabpanel"
        aria-labelledby={`install-tab-${active.id}`}
        className="enbox-surface-card rounded-lg flex items-center justify-between gap-3 px-3.5 py-2 font-mono text-[13px]"
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="select-none text-[var(--enbox-text-tertiary)]">$</span>
          <code className="truncate text-[var(--enbox-text-primary)]">{active.command}</code>
        </div>
        <CopyButton text={active.command} />
      </div>
    </div>
  );
}
