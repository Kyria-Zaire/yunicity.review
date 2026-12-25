/**
 * MEDIA-03 — bouchons du harnais « cadre avant chargement ».
 *
 * Remplacent UNIQUEMENT la session et l'accès réseau. Les composants, le CSS et le
 * pipeline blob (`useAuthorizedMediaSource` → `<img>` → `naturalWidth`) sont réels.
 *
 * Chargement RETARDÉ : chaque requête de média attend `window.media03Release()`. On
 * peut donc mesurer le cadre PENDANT le chargement, puis APRÈS décodage. L'image
 * renvoyée a les dimensions inscrites dans son URL (`…/w1600h900-…`), dessinée dans
 * le navigateur : médias fictifs, aucun réseau.
 */

import type { ReactNode } from "react";

declare global {
  interface Window {
    media03Release: () => void;
    media03Pending: number;
  }
}

let waiters: Array<() => void> = [];
window.media03Pending = 0;
window.media03Release = () => {
  const ready = waiters;
  waiters = [];
  for (const resolve of ready) resolve();
};

function sizeFromUrl(url: string): { width: number; height: number } {
  const match = /w(\d+)h(\d+)/.exec(url);
  if (!match) throw new Error(`dimensions absentes de l'URL fictive : ${url}`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

async function drawPng(width: number, height: number): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#2A2FFF";
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, Math.max(4, Math.round(height / 20)));
  }
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("toBlob"))), "image/png");
  });
}

/**
 * Instance UNIQUE, comme le vrai `useYunicityApi` (mémorisé par le fournisseur) : une
 * nouvelle instance à chaque rendu relancerait l'effet de `useAuthorizedMediaSource`,
 * qui remettrait sans fin l'image en « decoding ».
 */
const API = {
  fetchAuthorizedMediaBlob: async (url: string): Promise<{ blob: Blob; contentType: string }> => {
    window.media03Pending += 1;
    await new Promise<void>((resolve) => waiters.push(resolve));
    window.media03Pending -= 1;
    const { width, height } = sizeFromUrl(url);
    return { blob: await drawPng(width, height), contentType: "image/png" };
  },
};

export function useYunicityApi() {
  return API;
}

export function useAuth() {
  return { user: { id: "media03-harnais" }, isAuthenticated: true, isLoading: false };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

export function useRouter() {
  return { push: () => {}, replace: () => {}, back: () => {}, refresh: () => {} };
}

export function useSearchParams() {
  return { get: () => null };
}

export function usePathname() {
  return "/";
}

/** `next/image` et `next/link` ne rendent rien d'utile hors du runtime Next. */
export default function ImageOuLien() {
  return null;
}
