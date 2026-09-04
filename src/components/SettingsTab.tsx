import { useState, type FormEvent } from "react";
import {
  getStoredSettings,
  saveStoredSettings,
  type UserSettings,
} from "../lib/settingsStore";

interface SettingsTabProps {
  email: string;
}

const SettingsTab = ({ email }: SettingsTabProps) => {
  const [settings, setSettings] = useState<UserSettings>(() =>
    getStoredSettings(email),
  );
  const [saved, setSaved] = useState(false);

  const updateField =
    (field: keyof UserSettings) => (e: React.ChangeEvent<HTMLInputElement>) => {
      setSettings((prev) => ({ ...prev, [field]: e.target.value }));
      setSaved(false);
    };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    saveStoredSettings(email, settings);
    setSaved(true);
  };

  return (
    <form className="home__settings" onSubmit={handleSubmit}>
      <label className="home__settings-label" htmlFor="firstName">
        First name
      </label>
      <input
        id="firstName"
        className="home__settings-input"
        value={settings.firstName}
        onChange={updateField("firstName")}
        placeholder="Jane"
      />

      <label className="home__settings-label" htmlFor="middleName">
        Middle name
      </label>
      <input
        id="middleName"
        className="home__settings-input"
        value={settings.middleName}
        onChange={updateField("middleName")}
        placeholder="M"
      />

      <label className="home__settings-label" htmlFor="lastName">
        Last name
      </label>
      <input
        id="lastName"
        className="home__settings-input"
        value={settings.lastName}
        onChange={updateField("lastName")}
        placeholder="Doe"
      />

      <label className="home__settings-label" htmlFor="birthday">
        Date of birth
      </label>
      <input
        id="birthday"
        type="date"
        className="home__settings-input"
        value={settings.birthday}
        onChange={updateField("birthday")}
      />

      <label className="home__settings-label" htmlFor="phone">
        Phone number
      </label>
      <input
        id="phone"
        type="tel"
        className="home__settings-input"
        value={settings.phone}
        onChange={updateField("phone")}
        maxLength={10}
        placeholder="1234567890"
      />

      <label className="home__settings-label" htmlFor="addressLine1">
        Address line 1
      </label>
      <input
        id="addressLine1"
        className="home__settings-input"
        value={settings.addressLine1}
        onChange={updateField("addressLine1")}
        placeholder="123 Main St"
      />

      <label className="home__settings-label" htmlFor="addressLine2">
        Address line 2
      </label>
      <input
        id="addressLine2"
        className="home__settings-input"
        value={settings.addressLine2}
        onChange={updateField("addressLine2")}
        placeholder="Apt 4B"
      />

      <div className="home__settings-row">
        <div>
          <label className="home__settings-label" htmlFor="city">
            City
          </label>
          <input
            id="city"
            className="home__settings-input"
            value={settings.city}
            onChange={updateField("city")}
          />
        </div>
        <div>
          <label className="home__settings-label" htmlFor="state">
            State
          </label>
          <input
            id="state"
            className="home__settings-input"
            value={settings.state}
            onChange={updateField("state")}
          />
        </div>
        <div>
          <label className="home__settings-label" htmlFor="zip">
            ZIP
          </label>
          <input
            id="zip"
            className="home__settings-input"
            value={settings.zip}
            onChange={updateField("zip")}
          />
        </div>
      </div>

      <button type="submit" className="landing__cta home__settings-save">
        Save
      </button>
      {saved && <p className="home__settings-saved">Saved</p>}
    </form>
  );
};

export default SettingsTab;
