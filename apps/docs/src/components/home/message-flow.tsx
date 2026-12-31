'use client';

import { ChevronLeft, ChevronRight, Pause, Play } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { MessageScene } from './message-scene';
import styles from './message-flow.module.css';

const STEPS = [
  { name: 'Compose', to: 'Bob', text: 'Alice taps Send. How does her app find Bob?', duration: 2.8 },
  { name: 'Resolve', to: 'Bob', text: 'Alice gets the DWN URL from Bob’s DID document.', duration: 3.2 },
  { name: 'Locate', to: 'Bob', text: 'The URL points to Bob’s DWN.', duration: 1.6 },
  { name: 'Send', to: 'Bob', text: 'Alice’s app saves locally and delivers the invite to Bob’s DWN.', duration: 2.2 },
  { name: 'Sync', to: 'Bob', text: 'Bob’s phone syncs first. His laptop catches up.', duration: 3.3 },
  { name: 'Resolve', to: 'Alice', text: 'Bob looks up Alice’s DWN URL for his reply.', duration: 3.2 },
  { name: 'Locate', to: 'Alice', text: 'This URL points to Alice’s DWN.', duration: 1.6 },
  { name: 'Reply', to: 'Alice', text: 'Bob replies “See you!” through Alice’s DWN.', duration: 1.6 },
  { name: 'Receive', to: 'Alice', text: 'Alice’s phone syncs the reply from her DWN.', duration: 2 },
] as const;

export function MessageFlow() {
  const scene = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [playback, setPlayback] = useState<'playing' | 'paused' | 'manual'>('manual');
  const [index, setIndex] = useState(0);
  const step = STEPS[index];
  const playing = playback === 'playing';

  useEffect(() => {
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = (): void => setPlayback(motion.matches ? 'manual' : 'playing');
    update();
    motion.addEventListener('change', update);

    const observer = new IntersectionObserver(([entry]) => setVisible(entry.intersectionRatio >= 0.4), {
      threshold: 0.4,
    });
    if (scene.current) observer.observe(scene.current);
    return () => {
      observer.disconnect();
      motion.removeEventListener('change', update);
    };
  }, []);

  function stepBy(delta: number): void {
    setPlayback('manual');
    setIndex((index + delta + STEPS.length) % STEPS.length);
  }

  return (
    <div
      ref={scene}
      style={{ '--step-time': `${step.duration}s` } as React.CSSProperties}
      className={styles.scene}
      data-playing={playing && visible}
      data-manual={playback === 'manual'}
    >
      <MessageScene phase={step.name} replying={step.to === 'Alice'} />
      <div className={styles.timeline} aria-hidden="true">
        {STEPS.map(({ text }, i) => (
          <div key={text} data-complete={i < index}>
            {i === index && (
              <div className={styles.progress} onAnimationEnd={() => setIndex((index + 1) % STEPS.length)} />
            )}
          </div>
        ))}
      </div>
      <div className={styles.footer}>
        <span className={styles.count}>
          0{index + 1} · {step.name}
        </span>
        <p aria-live={playing ? 'off' : 'polite'}>{step.text}</p>
        <div className={styles.controls}>
          <button type="button" aria-label="Previous step" onClick={() => stepBy(-1)}>
            <ChevronLeft size={18} />
          </button>
          <button
            type="button"
            className={styles.play}
            aria-label={playing ? 'Pause message flow' : 'Play message flow'}
            onClick={() => setPlayback(playing ? 'paused' : 'playing')}
          >
            {playing ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" />}
          </button>
          <button type="button" aria-label="Next step" onClick={() => stepBy(1)}>
            <ChevronRight size={18} />
          </button>
        </div>
      </div>
    </div>
  );
}
