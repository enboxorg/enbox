'use client';

import { ChevronLeft, ChevronRight, Pause, Play } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { MessageScene } from './message-scene';
import styles from './message-flow.module.css';

const STEPS = [
  { name: 'Resolve', to: 'Bob', text: 'Alice looks up Bob’s DID to find his two DWNs.', duration: 2.1 },
  { name: 'Send', to: 'Bob', text: 'Both of Bob’s DWNs store the coffee invite.', duration: 1.6 },
  { name: 'Sync', to: 'Bob', text: 'Bob’s phone syncs first. His laptop catches up.', duration: 2.8 },
  { name: 'Resolve', to: 'Alice', text: 'Bob finds Alice’s DWNs in her DID document.', duration: 2.1 },
  { name: 'Reply', to: 'Alice', text: 'Bob sends “See you!” to both of Alice’s DWNs.', duration: 1.6 },
  { name: 'Receive', to: 'Alice', text: 'Alice’s phone syncs the reply from her west DWN.', duration: 2 },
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
      <MessageScene phase={step.name} replying={step.to === 'Alice'} />
      <div className={styles.timeline} aria-hidden="true">
        {STEPS.map(({ text, duration }, i) => (
          <div key={text} data-complete={i < index}>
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
