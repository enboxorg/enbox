import type { KeyboardEvent } from 'react';

export function getNextTabIndex(
  event: KeyboardEvent<HTMLButtonElement>,
  currentIndex: number,
  count: number,
): number | undefined {
  if (count <= 0) return undefined;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return undefined;
  }
  if (event.key === 'ArrowRight') return (currentIndex + 1) % count;
  if (event.key === 'ArrowLeft') return (currentIndex - 1 + count) % count;
  if (event.key === 'Home') return 0;
  if (event.key === 'End') return count - 1;
  return undefined;
}
