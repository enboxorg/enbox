'use client';

import { ChevronLeft, ChevronRight, Pause, Play } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { MessageScene } from './message-scene';
import styles from './message-flow.module.css';

const STEPS = [
  { name: 'Find', text: 'Alice’s phone uses Bob’s DID to find his node.', duration: 1.9 },
  { name: 'Send', text: 'Alice sends the invite to Bob’s DWN.', duration: 1.6 },
  { name: 'Store', text: 'Bob’s DWN stores it while his laptop is offline.', duration: 1.7 },
  { name: 'Sync', text: 'Bob’s laptop reconnects and syncs the invite.', duration: 2.8 },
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
      className={styles.scene}
      data-playing={playing && visible}
      data-manual={playback === 'manual'}
    >
      <MessageScene phase={step.name} />
      <div className={styles.timeline} aria-hidden="true">
        {STEPS.map(({ name, duration }, i) => (
          <div key={name} data-complete={i < index}>
            {i === index && (
              <div
                className={styles.progress}
                style={{ animationDuration: `${duration}s` }}
                onAnimationEnd={() => setIndex((index + 1) % STEPS.length)}
              />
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
