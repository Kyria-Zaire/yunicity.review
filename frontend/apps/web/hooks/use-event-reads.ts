"use client";

import { useEffect, useState } from "react";

/**
 * Lectures d'une fiche événement : une seule en vol à la fois (EVENTS-PAST-SERVER-01). Le chargement
 * de la fiche prime : il interrompt la lecture en cours. La relecture de fin, elle, attend son tour.
 */
export class EventReads {
  private current: AbortController | null = null;

  get busy(): boolean {
    return this.current !== null;
  }

  /** Interrompt la lecture en cours, puis en ouvre une. */
  start(): AbortController {
    this.stop();
    this.current = new AbortController();
    return this.current;
  }

  /** Lecture finie, ou abandonnée : sa requête est alors rompue. Sans effet sur une lecture plus récente. */
  stop(read: AbortController | null = this.current): void {
    if (this.current === read) this.current = null;
    read?.abort();
  }
}

/** Lectures de la fiche affichée ; toutes interrompues quand elle est quittée. */
export function useEventReads(): EventReads {
  const [reads] = useState(() => new EventReads());
  useEffect(() => () => reads.stop(), [reads]);
  return reads;
}
