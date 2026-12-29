"use client";

import { useEffect, useReducer } from "react";

/**
 * Horloge `performance.now()` d'un décompte : redessine à chaque seconde pleine restante, puis
 * exactement à l'échéance de chacune, et s'arrête. N'exécute rien d'autre.
 */
export function useDeadlineClock(...deadlines: (number | null)[]): number {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const pending = deadlines.filter((deadline): deadline is number => deadline !== null);
  const key = pending.join("|");

  useEffect(() => {
    const until = key === "" ? [] : key.split("|").map(Number);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const now = performance.now();
      const left = until.filter((deadline) => deadline > now).map((deadline) => (deadline - now) % 1000 || 1000);
      if (left.length === 0) return;
      timer = setTimeout(() => {
        redraw();
        schedule();
      }, Math.min(...left));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [key]);

  return performance.now();
}
