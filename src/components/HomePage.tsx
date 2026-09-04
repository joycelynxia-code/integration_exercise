import { useState } from "react";
import BankTab from "./BankTab";
import DocumentsTab from "./DocumentsTab";
import SettingsTab from "./SettingsTab";

interface HomePageProps {
  email: string;
  onFileTaxes: () => void;
  onLogout: () => void;
  isFilingReady?: boolean;
  error?: string | null;
}

type Tab = "bank" | "documents" | "settings";

const TABS: { id: Tab; label: string }[] = [
  { id: "bank", label: "Bank" },
  { id: "documents", label: "Documents" },
  { id: "settings", label: "Settings" },
];

const HomePage = ({
  email,
  onFileTaxes,
  onLogout,
  isFilingReady = false,
  error = null,
}: HomePageProps) => {
  const [activeTab, setActiveTab] = useState<Tab>("bank");

  return (
    <div className="home">
      <div className="home__header">
        <div>
          <h1>Welcome back</h1>
          <p className="home__email">{email}</p>
        </div>
        <button
          type="button"
          className="home__logout"
          onClick={onLogout}
        >
          Log out
        </button>
      </div>

      <nav className="home__nav">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={`home__nav-tab${
              activeTab === tab.id ? " home__nav-tab--active" : ""
            }`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
        <button
          type="button"
          className="home__nav-tab home__nav-tab--file"
          onClick={onFileTaxes}
          disabled={!isFilingReady}
        >
          {isFilingReady ? "File taxes" : "Setting up…"}
        </button>
      </nav>

      {activeTab === "bank" && <BankTab email={email} />}
      {activeTab === "documents" && <DocumentsTab email={email} />}
      {activeTab === "settings" && <SettingsTab email={email} />}

      {error && <p className="landing__error">{error}</p>}
    </div>
  );
};

export default HomePage;
