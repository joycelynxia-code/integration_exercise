import { useState, type FormEvent } from "react";
import {
  getStoredSettings,
  saveStoredSettings,
  type UserSettings,
} from "../lib/settingsStore";
import { invokeGlobalUserData } from "../lib/aprilApi";
import { hasCreatedAprilAccount } from "../lib/accountStore";
import { getMockAccount } from "../lib/mockAccount";

interface SettingsTabProps {
  email: string;
}

const SettingsTab = ({ email }: SettingsTabProps) => {
  const [settings, setSettings] = useState<UserSettings>(() =>
    getStoredSettings(email),
  );
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const updateField =
    (field: keyof UserSettings) => (e: React.ChangeEvent<HTMLInputElement>) => {
      setSettings((prev) => ({ ...prev, [field]: e.target.value }));
      setSaved(false);
    };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    saveStoredSettings(email, settings);

    // Nothing to sync yet — the april account (and its first data-in)
    // is only created once the user agrees to the tax questionnaire's
    // consent notice. Save locally only, rather than failing on
    // "Not authorized".
    if (!hasCreatedAprilAccount(email)) {
      setSaved(true);
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const account = getMockAccount(email);
      await invokeGlobalUserData({
        userData: {
          primary: {
            basicInfo: {
              firstName: settings.firstName,
              middleName: settings.middleName ?? "",
              lastName: settings.lastName,
              birthDate: settings.birthday,
              socialSecurityNumber: settings.ssn || account.ssn,
              homeAddress: {
                country: "US",
                state: settings.state,
                city: settings.city,
                addressLine1: settings.addressLine1,
                addressLine2: settings.addressLine2,
                zipCode: settings.zip,
              },
              phoneNumber: settings.phone,
            },
          },
          filing: {
            refundDepositMethod: "PARTNER_DIRECT_ACCOUNT",
            refundBankAccount: {
              accountNumber: account.accountNumber,
              routingNumber: account.routingNumber,
              accountType: "CHECKING",
              isBusinessAccount: false,
              isDebitEligible: true,
            },
          },
        },
      });
      setSaved(true);
    } catch (err) {
      console.error("Syncing settings to april failed", err);
      setError("Saved locally, but couldn't sync with april. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="card home__settings" onSubmit={handleSubmit}>
      <div className="home__settings-field">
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
      </div>

      <div className="home__settings-field">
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
      </div>

      <div className="home__settings-field">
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
      </div>

      <div className="home__settings-field">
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
      </div>

      <div className="home__settings-field">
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
      </div>

      <div className="home__settings-field home__settings-field--full">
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
      </div>

      <div className="home__settings-field home__settings-field--full">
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
      </div>

      <div className="home__settings-row">
        <div className="home__settings-field">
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
        <div className="home__settings-field">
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
        <div className="home__settings-field">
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

      <button
        type="submit"
        className="landing__cta home__settings-save"
        disabled={saving}
      >
        {saving ? "Saving…" : "Save"}
      </button>
      {error && <p className="home__error">{error}</p>}
      {saved && !error && (
        <p className="home__settings-saved">
          {hasCreatedAprilAccount(email)
            ? "Saved"
            : "Saved locally. Complete the tax questionnaire's consent step to sync this with april."}
        </p>
      )}
    </form>
  );
};

export default SettingsTab;
