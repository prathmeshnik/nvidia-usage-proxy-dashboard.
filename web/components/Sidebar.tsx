"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { API_URL } from "@/lib/api";
import { useAuth } from "@/components/AuthProvider";

function Icon({ name }: { name: "overview" | "models" | "settings" }) {
  const paths = {
    overview: <><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" /><rect x="9" y="2.5" width="4.5" height="4.5" rx="1" /><rect x="2.5" y="9" width="4.5" height="4.5" rx="1" /><rect x="9" y="9" width="4.5" height="4.5" rx="1" /></>,
    models: <><path d="M8 1.8 14.2 5 8 8.2 1.8 5 8 1.8Z" /><path d="m1.8 8 6.2 3.2L14.2 8" /><path d="m1.8 11 6.2 3.2L14.2 11" /></>,
    settings: <><path d="M2 4h7M11 4h3M2 12h3M7 12h7M2 8h2M6 8h8" /><circle cx="10" cy="4" r="1.4" /><circle cx="5" cy="12" r="1.4" /><circle cx="5" cy="8" r="1.4" /></>,
  };
  return (
    <svg className="side-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}

const LINKS = [
  { href: "/", label: "Overview", icon: "overview" },
  { href: "/models", label: "Models", icon: "models" },
  { href: "/settings", label: "Settings", icon: "settings" },
] as const;

type Theme = "dark" | "light";

export default function Sidebar() {
  const pathname = usePathname();
  const { user, signOut } = useAuth();
  const [copied, setCopied] = useState(false);
  const [theme, setThemeState] = useState<Theme>("dark");
  const baseUrl = `${API_URL}/v1`;

  useEffect(() => {
    setThemeState(document.documentElement.dataset.theme === "light" ? "light" : "dark");
  }, []);

  const chooseTheme = (next: Theme) => {
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("theme", next);
    } catch { /* storage unavailable */ }
    setThemeState(next);
  };

  return (
    <aside className="sidebar">
      <div className="brand">
        <img className="brand-mark" src="/logo.svg" alt="" width={26} height={26} />
        <span className="brand-name">NVIDIA Usage</span>
      </div>

      <nav className="side-nav" aria-label="Primary">
        <div className="side-section">Monitor</div>
        {LINKS.slice(0, 2).map((l) => (
          <Link key={l.href} href={l.href} className="side-link" aria-current={pathname === l.href ? "page" : undefined}>
            <Icon name={l.icon} />
            {l.label}
          </Link>
        ))}
        <div className="side-section">Manage</div>
        {LINKS.slice(2).map((l) => (
          <Link key={l.href} href={l.href} className="side-link" aria-current={pathname === l.href ? "page" : undefined}>
            <Icon name={l.icon} />
            {l.label}
          </Link>
        ))}
      </nav>

      <div className="theme-switch" role="group" aria-label="Color theme">
        <button type="button" className={theme === "dark" ? "active" : ""} aria-pressed={theme === "dark"} onClick={() => chooseTheme("dark")}>
          Dark
        </button>
        <button type="button" className={theme === "light" ? "active" : ""} aria-pressed={theme === "light"} onClick={() => chooseTheme("light")}>
          Light
        </button>
      </div>

      <div className="side-account">
        <span className="side-account-email" title={user.email ?? ""}>{user.email}</span>
        <button type="button" onClick={() => void signOut()}>Sign out</button>
      </div>

      <div className="side-bottom">
        <div className="side-bottom-label">Proxy base URL</div>
        <code className="side-url" title={baseUrl}>{baseUrl}</code>
        <button
          type="button"
          className="side-copy"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(baseUrl);
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            } catch { /* clipboard unavailable */ }
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </aside>
  );
}
