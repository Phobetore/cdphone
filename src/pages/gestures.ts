/** Coordinates and distances are in CSS pixels. */
export type Gesture =
  | { kind: 'tap'; x: number; y: number }
  | { kind: 'hold'; x: number; y: number; ms: number }
  | { kind: 'swipe'; from: [number, number]; to: [number, number]; ms: number }
  | { kind: 'pinch'; center: [number, number]; startDistance: number; endDistance: number; ms: number };

/** A gesture of one finger on an element, whose place is only known by the page. */
export type ElementGesture = { kind: 'tap' } | { kind: 'hold'; ms: number };

export interface TouchStep {
  type: 'touchStart' | 'touchMove' | 'touchEnd';
  touchPoints: { x: number; y: number; id: number }[];
  /** Time between the previous step and this one. */
  delayMs: number;
}

const MOVE_MS = 16;

export function gestureSteps(g: Gesture): TouchStep[] {
  switch (g.kind) {
    case 'tap':
    case 'hold':
      return [
        { type: 'touchStart', touchPoints: fingers([g.x, g.y]), delayMs: 0 },
        { type: 'touchEnd', touchPoints: [], delayMs: g.kind === 'hold' ? g.ms : 0 },
      ];
    case 'swipe':
      return movement(g.ms, (progress) => fingers([
        between(g.from[0], g.to[0], progress),
        between(g.from[1], g.to[1], progress),
      ]));
    case 'pinch':
      return movement(g.ms, (progress) => {
        const [x, y] = g.center;
        const reach = between(g.startDistance, g.endDistance, progress) / 2;
        return fingers([x - reach, y], [x + reach, y]);
      });
  }
}

function movement(ms: number, at: (progress: number) => TouchStep['touchPoints']): TouchStep[] {
  const steps: TouchStep[] = [{ type: 'touchStart', touchPoints: at(0), delayMs: 0 }];
  let elapsed = 0;
  do {
    const next = Math.min(elapsed + MOVE_MS, ms);
    steps.push({ type: 'touchMove', touchPoints: at(ms > 0 ? next / ms : 1), delayMs: next - elapsed });
    elapsed = next;
  } while (elapsed < ms);
  return [...steps, { type: 'touchEnd', touchPoints: [], delayMs: 0 }];
}

function fingers(...points: [number, number][]): TouchStep['touchPoints'] {
  return points.map(([x, y], id) => ({ x, y, id }));
}

function between(start: number, end: number, progress: number): number {
  return start + (end - start) * progress;
}
