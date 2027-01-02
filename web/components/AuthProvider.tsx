"use client";

import { createContext, useCallback, useContext, useEffect, useState, type FormEvent, type ReactNode } from "react";
import {
  createUserWithEmailAndPassword,
  GoogleAuthProvider,
  onAuthStateChanged,
  sendEmailVerification,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut as firebaseSignOut,
  type User,
} from "firebase/auth";
import { API_URL } from "@/lib/api";
import { firebaseConfigured, getFirebaseAuth } from "@/lib/firebase";

interface AuthContextValue {
  user: User;
  token: string;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}

function authErrorMessage(err: unknown): string {
  const code = (err as { code?: string } | null)?.code ?? "";
  switch (code) {
    case "auth/invalid-credential":
    case "auth/wrong-password":
    case "auth/user-not-found":
      return "Incorrect email or password.";
    case "auth/email-already-in-use":
      return "An account with that email already exists. Sign in instead.";
    case "auth/weak-password":
      return "Use a password with at least 6 characters.";
    case "auth/invalid-email":
      return "Enter a valid email address.";
    case "auth/popup-closed-by-user":
    case "auth/cancelled-popup-request":
      return "Sign-in popup was closed.";
    case "auth/popup-blocked":
      return "Allow popups for this site and try again.";
    case "auth/too-many-requests":
      return "Too many attempts. Wait a moment and try again.";
    case "auth/network-request-failed":
      return "Network error. Check your connection and try again.";
    case "auth/operation-not-allowed":
      return "This sign-in method is not enabled in Firebase Console.";
    case "auth/invalid-api-key":
      return "Firebase API key is invalid. Check the NEXT_PUBLIC_FIREBASE_* values.";
    default:
      return err instanceof Error ? err.message : "Sign-in failed. Try again.";
  }
}

export default function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(firebaseConfigured);
  const [accessError, setAccessError] = useState<string | null>(
    firebaseConfigured ? null : "Firebase is not configured. Add the NEXT_PUBLIC_FIREBASE_* values to web/.env.local.",
  );
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const verifyUser = useCallback(async (u: User | null) => {
    if (!u) {
      setUser(null);
      setToken(null);
      setAccessError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const idToken = await u.getIdToken();
      const res = await fetch(`${API_URL}/api/session`, {
        headers: { Authorization: `Bearer ${idToken}` },
        cache: "no-store",
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      if (!res.ok) {
        setUser(u);
        setToken(null);
        setAccessError(
          body.message ?? (body.error && body.error !== "not_found" ? body.error : null)
            ?? `Session check failed (${res.status}). The Worker may not be deployed with the latest code.`,
        );
        return;
      }
      setUser(u);
      setToken(idToken);
      setAccessError(null);
    } catch (e) {
      setUser(u);
      setToken(null);
      setAccessError(e instanceof Error ? e.message : "Could not verify your session.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!firebaseConfigured) {
      setAccessError("Firebase is not configured. Add the NEXT_PUBLIC_FIREBASE_* values to web/.env.local.");
      setLoading(false);
      return;
    }
    if (window.location.pathname.startsWith("/auth") && new URLSearchParams(window.location.search).get("mode") === "signup") {
      setMode("signup");
    }
    return onAuthStateChanged(getFirebaseAuth(), (u) => { void verifyUser(u); });
  }, [verifyUser]);

  // The dedicated /auth page is only for signing in; once authenticated, go to the dashboard.
  useEffect(() => {
    if (user && token && window.location.pathname.startsWith("/auth")) {
      window.location.replace("/");
    }
  }, [user, token]);

  // Firebase ID tokens expire after an hour; refresh well before that and when
  // the tab wakes up so polling and the live WebSocket keep working.
  useEffect(() => {
    if (!user || !token) return;
    let cancelled = false;
    const refresh = async () => {
      try {
        const next = await user.getIdToken();
        if (!cancelled && next && next !== token) setToken(next);
      } catch { /* next verification retries */ }
    };
    const timer = setInterval(() => { void refresh(); }, 10 * 60_000);
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [user, token]);

  const signOut = useCallback(async () => {
    try {
      await firebaseSignOut(getFirebaseAuth());
    } catch { /* already signed out */ }
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setFormError(null);
    setNotice(null);
    setBusy(true);
    try {
      const auth = getFirebaseAuth();
      const cleanEmail = email.trim();
      if (mode === "signin") {
        await signInWithEmailAndPassword(auth, cleanEmail, password);
      } else {
        const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
        await sendEmailVerification(cred.user);
        setNotice(`Verification email sent to ${cleanEmail}. Verify it, then press "I've verified".`);
      }
      setPassword("");
    } catch (err) {
      setFormError(authErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function googleSignIn() {
    if (busy) return;
    setFormError(null);
    setNotice(null);
    setBusy(true);
    try {
      await signInWithPopup(getFirebaseAuth(), new GoogleAuthProvider());
    } catch (err) {
      setFormError(authErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function resendVerification() {
    if (!user || busy) return;
    setBusy(true);
    setFormError(null);
    setNotice(null);
    try {
      await sendEmailVerification(user);
      setNotice(`Verification email sent to ${user.email ?? "your email"}.`);
    } catch (err) {
      setFormError(authErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function recheckVerification() {
    if (!user || busy) return;
    setBusy(true);
    setFormError(null);
    try {
      await user.reload();
      const fresh = getFirebaseAuth().currentUser;
      if (fresh) {
        await fresh.getIdToken(true);
        await verifyUser(fresh);
      }
    } catch (err) {
      setFormError(authErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (user && token) {
    return (
      <AuthContext.Provider value={{ user, token, signOut }}>
        {children}
      </AuthContext.Provider>
    );
  }

  return (
    <main className="gate">
      <div className="gate-shell">
        <div className="gate-brand">
          <img className="brand-mark" src="/logo.svg" alt="" width={26} height={26} />
          <span className="brand-name">NVIDIA Usage</span>
        </div>
        <div className="gate-card">
          <div className="gate-head">
            <span className="gate-kicker">Dashboard access</span>
            <h1>{user ? "Verify your access" : mode === "signin" ? "Sign in" : "Create an account"}</h1>
            <p>
              {user
                ? "This account is signed in but cannot open the dashboard yet."
                : "Use Google or your email and password to view usage, request history, and live activity."}
            </p>
          </div>

          {loading ? (
            <p className="gate-hint">Checking your session…</p>
          ) : user ? (
            <>
              <p className="gate-user">Signed in as <strong>{user.email}</strong></p>
              {accessError ? <p className="gate-error" role="alert">{accessError}</p> : null}
              {formError ? <p className="gate-error" role="alert">{formError}</p> : null}
              {notice ? <p className="gate-notice" role="status">{notice}</p> : null}
              {!user.emailVerified ? (
                <div className="gate-actions">
                  <button type="button" className="gate-submit" disabled={busy} onClick={() => void recheckVerification()}>
                    I&apos;ve verified
                  </button>
                  <button type="button" className="gate-secondary" disabled={busy} onClick={() => void resendVerification()}>
                    Resend verification email
                  </button>
                </div>
              ) : null}
              <button type="button" className="gate-linkbtn" onClick={() => void signOut()}>
                Sign out
              </button>
            </>
          ) : (
            <>
              <button type="button" className="gate-google" disabled={busy || !firebaseConfigured} onClick={() => void googleSignIn()}>
                Continue with Google
              </button>
              <div className="gate-divider"><span>or</span></div>
              <form className="gate-form" onSubmit={(e) => void submit(e)}>
                {formError ?? accessError ? <p className="gate-error" role="alert">{formError ?? accessError}</p> : null}
                {notice ? <p className="gate-notice" role="status">{notice}</p> : null}
                <div className="gate-field">
                  <label htmlFor="auth-email">Email</label>
                  <input
                    id="auth-email"
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    required
                  />
                </div>
                <div className="gate-field">
                  <label htmlFor="auth-password">Password</label>
                  <input
                    id="auth-password"
                    type="password"
                    autoComplete={mode === "signin" ? "current-password" : "new-password"}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={mode === "signin" ? "Your password" : "At least 6 characters"}
                    minLength={6}
                    required
                  />
                </div>
                <button type="submit" className="gate-submit" disabled={busy || !email.trim() || !password}>
                  {busy ? "Please wait…" : mode === "signin" ? "Sign in" : "Create account"}
                </button>
              </form>
              <button
                type="button"
                className="gate-linkbtn"
                onClick={() => {
                  setMode((m) => (m === "signin" ? "signup" : "signin"));
                  setFormError(null);
                  setNotice(null);
                }}
              >
                {mode === "signin" ? "Need an account? Create one" : "Already have an account? Sign in"}
              </button>
            </>
          )}
        </div>
        <p className="gate-footnote">Your sign-in is handled by Firebase. Each account gets its own workspace.</p>
      </div>
    </main>
  );
}
