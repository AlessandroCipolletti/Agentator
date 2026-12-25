import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  clearApiState,
  fetchSession,
  login as loginRequest,
  logout as logoutRequest,
  setUnauthorizedHandler,
} from "../../api/client";
import type { AuthSession } from "@agentator/contracts";
import { clearPrivateCache } from "./privateCache";

type AuthState = {
  loading: boolean;
  authenticated: boolean;
  session: AuthSession | null;
  error: string | null;
  login: (password: string) => Promise<boolean>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  clearPrivateState: () => void;
};

const AuthContext = createContext<AuthState | null>(null);

function deviceAlias(): string {
  if (typeof navigator === "undefined") return "Browser";
  return navigator.userAgent.slice(0, 80) || "Browser";
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [session, setSession] = useState<AuthSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const authenticatedRef = useRef(false);

  const clearPrivateState = useCallback(() => {
    authenticatedRef.current = false;
    clearApiState();
    clearPrivateCache();
    setAuthenticated(false);
    setSession(null);
    setError(null);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const data = await fetchSession();
      authenticatedRef.current = true;
      setAuthenticated(true);
      setSession(data.session ?? null);
      setError(null);
    } catch {
      clearApiState();
      setAuthenticated(false);
      setSession(null);
    } finally {
      setLoading(false);
    }
  }, [clearPrivateState]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (authenticatedRef.current) {
        clearPrivateState();
      }
    });
    void refresh();
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        void refresh();
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void refresh();
      }
    };
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      setUnauthorizedHandler(null);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [clearPrivateState, refresh]);

  const login = useCallback(async (password: string) => {
    setError(null);
    try {
      const data = await loginRequest(password, deviceAlias());
      authenticatedRef.current = true;
      setAuthenticated(true);
      setSession(data.session ?? null);
      return true;
    } catch (caught) {
      clearPrivateState();
      const status = (caught as Error & { status?: number }).status;
      setError(status === 429 ? "Login failed. Try again later." : "Login failed");
      return false;
    }
  }, [clearPrivateState]);

  const logout = useCallback(async () => {
    try {
      await logoutRequest();
    } finally {
      clearPrivateState();
    }
  }, [clearPrivateState]);

  const value = useMemo(
    () => ({ loading, authenticated, session, error, login, logout, refresh, clearPrivateState }),
    [loading, authenticated, session, error, login, logout, refresh, clearPrivateState],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const value = useContext(AuthContext);
  if (!value) {
    throw new Error("AuthProvider missing");
  }
  return value;
}
