'use client';

import { type KeyboardEvent, useRef, useState } from 'react';
import { CopyButton } from './copy-button';
import { getNextTabIndex } from './tab-keyboard';

const TARGETS = [
  { id: 'create', label: 'New app', command: 'bun create @enbox/dapp@latest my-tasks' },
  { id: 'browser', label: 'Browser', command: 'bun add @enbox/browser' },
  { id: 'api', label: 'Node / CLI', command: 'bun add @enbox/cli @enbox/api' },
  { id: 'server', label: 'Server', command: 'bun add @enbox/dwn-server' },
] as const;

export function InstallTabs() {
  const [activeId, setActiveId] = useState<(typeof TARGETS)[number]['id']>('create');
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const active = TARGETS.find((target) => target.id === activeId) ?? TARGETS[0];

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const nextIndex = getNextTabIndex(event, index, TARGETS.length);
    if (nextIndex === undefined) return;
    event.preventDefault();
    setActiveId(TARGETS[nextIndex].id);
    tabRefs.current[nextIndex]?.focus();
  }

  return (
    <div className="w-full max-w-[460px]">
      <div
        role="tablist"
        aria-label="Package install targets"
        className="flex flex-wrap items-center gap-4 mb-1.5 px-0.5"
      >
        {TARGETS.map((target, index) => {
          const isSelected = target.id === active.id;
          return (
            <button
              key={target.id}
              ref={(node) => {
                tabRefs.current[index] = node;
              }}
              id={`install-tab-${target.id}`}
              type="button"
              role="tab"
              tabIndex={isSelected ? 0 : -1}
              aria-selected={isSelected}
              aria-controls="install-command-panel"
              onClick={() => setActiveId(target.id)}
              onKeyDown={(event) => handleKeyDown(event, index)}
              className={`inline-flex items-center min-h-[40px] font-mono text-xs border-b transition-colors cursor-pointer ${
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
