"use client";

import { useAuth } from "@/lib/auth/auth-provider";
import { useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";

export function ProtectedRoute({ children }: { children: ReactNode }) {
  const { isAuthenticated, isLoading, sessionBlocked } = useAuth();
  const router = useRouter();

  useEffect(() => {
    // D7 : client verrouillé → l'écran sûr reste seul ; jamais de bascule vers /login.
    if (!isLoading && !isAuthenticated && !sessionBlocked) {
      router.replace("/login");
    }
  }, [isAuthenticated, isLoading, sessionBlocked, router]);

  if (sessionBlocked) {
    return null;
  }

  if (isLoading) {
    return <p className="p-6 text-sm text-muted-foreground">Chargement de la session…</p>;
  }

  if (!isAuthenticated) {
    return null;
  }

  return <>{children}</>;
}
