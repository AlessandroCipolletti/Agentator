import { NavLink } from "react-router-dom";
import { Bell, Database, KeyRound, Laptop, Shield } from "lucide-react";
import { CredentialsPanel } from "../credentials";
import { NotificationsPanel } from "../push";
import { DevicesPanel } from "./DevicesPanel";
import { DiagnosticSummary } from "./DiagnosticSummary";
import { StorageLimitsPanel } from "./StorageLimitsPanel";
import { WorkerStatusPanel } from "./WorkerStatusPanel";

export const SETTINGS_SECTIONS = [
  { path: "/settings/worker", label: "Local worker", icon: Laptop, section: "worker" },
  { path: "/settings/credentials", label: "Credentials & budgets", icon: KeyRound, section: "credentials" },
  { path: "/settings/notifications", label: "Notifications", icon: Bell, section: "notifications" },
  { path: "/settings/security", label: "Security", icon: Shield, section: "security" },
  { path: "/settings/storage", label: "Storage & diagnostics", icon: Database, section: "storage" },
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]["section"] | "missing";

export function settingsSectionLabel(section: SettingsSection): string {
  return SETTINGS_SECTIONS.find((item) => item.section === section)?.label ?? "Settings";
}

export function SettingsPage({ section }: { section: SettingsSection }) {
  return (
    <section className="settings-page">
      <header className="settings-hero">
        <h1>Settings</h1>
        <p>Configure this private Agentator environment.</p>
      </header>
      <div className="settings-layout">
        <nav className="settings-subnav" aria-label="Settings">
          {SETTINGS_SECTIONS.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink key={item.path} to={item.path} className={({ isActive }) => (isActive ? "settings-subnav-link active" : "settings-subnav-link")}>
                <Icon aria-hidden="true" />
                <span>{item.label}</span>
              </NavLink>
            );
          })}
        </nav>
        <div className="settings-main">
          {section === "worker" ? <WorkerStatusPanel /> : null}
          {section === "credentials" ? <CredentialsPanel /> : null}
          {section === "notifications" ? <NotificationsPanel /> : null}
          {section === "security" ? <DevicesPanel /> : null}
          {section === "storage" ? (
            <>
              <StorageLimitsPanel />
              <DiagnosticSummary />
            </>
          ) : null}
          {section === "missing" ? (
            <section className="stack settings-stack" role="alert">
              <h2>Settings page not found</h2>
              <p>Choose Local worker, Credentials & budgets, Notifications, Security, or Storage & diagnostics.</p>
            </section>
          ) : null}
        </div>
      </div>
    </section>
  );
}
