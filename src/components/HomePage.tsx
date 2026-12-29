import { useState } from "react";
import BankTab from "./BankTab";
import DocumentsTab from "./DocumentsTab";
import SettingsTab from "./SettingsTab";
import TaxQuestionnaireTab from "./TaxQuestionnaireTab";
import {
  BankIcon,
  DocumentsIcon,
  LogoutIcon,
  QuestionnaireIcon,
  SettingsIcon,
} from "./Icons";
import logo from "../assets/logo.png";

interface HomePageProps {
  email: string;
  onFileTaxes: () => void;
  onLogout: () => void;
  onCreateAccount: () => Promise<{ success: boolean; error?: string }>;
  isFilingReady?: boolean;
  error?: string | null;
}

type Tab = "bank" | "documents" | "questionnaire" | "settings";

const TABS: { id: Tab; label: string; title: string; Icon: typeof BankIcon }[] = [
  { id: "bank", label: "Accounts", title: "Accounts", Icon: BankIcon },
  { id: "documents", label: "Documents", title: "Documents", Icon: DocumentsIcon },
  {
    id: "questionnaire",
    label: "Tax Filing",
    title: "Tax Filing",
    Icon: QuestionnaireIcon,
  },
  { id: "settings", label: "Settings", title: "Profile settings", Icon: SettingsIcon },
];

const HomePage = ({
  email,
  onFileTaxes,
  onLogout,
  onCreateAccount,
  isFilingReady = false,
  error = null,
}: HomePageProps) => {
  const [activeTab, setActiveTab] = useState<Tab>("bank");
  const activeTabMeta = TABS.find((tab) => tab.id === activeTab)!;

  return (
    <div className="home">
      <aside className="sidebar">
        <div className="sidebar__brand">
          <img src={logo} alt="Uno" className="sidebar__brand-logo" />
        </div>

        <nav className="sidebar__nav">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`sidebar__nav-item${
                activeTab === tab.id ? " sidebar__nav-item--active" : ""
              }`}
              onClick={() => setActiveTab(tab.id)}
            >
              <tab.Icon />
              {tab.label}
            </button>
          ))}
        </nav>

        <div className="sidebar__spacer" />

        <button type="button" className="sidebar__logout" onClick={onFileTaxes}>
          Go to april
        </button>

        <button type="button" className="sidebar__logout" onClick={onLogout}>
          <LogoutIcon />
          Log out
        </button>
      </aside>

      <main className="home__main">
        <header className="home__topbar">
          <h1>{activeTabMeta.title}</h1>
          <span className="home__email">{email}</span>
        </header>

        <div className="home__content">
          {error && <p className="home__error">{error}</p>}
          {activeTab === "bank" && <BankTab email={email} />}
          {activeTab === "documents" && <DocumentsTab email={email} />}
          {activeTab === "questionnaire" && (
            <TaxQuestionnaireTab
              email={email}
              onConsent={onCreateAccount}
              onFileTaxes={onFileTaxes}
              isFilingReady={isFilingReady}
            />
          )}
          {activeTab === "settings" && <SettingsTab email={email} />}
        </div>
      </main>
    </div>
  );
};

export default HomePage;
