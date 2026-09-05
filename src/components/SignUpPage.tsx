import { useState, type FormEvent } from "react";
import { EMPTY_SETTINGS, type UserSettings } from "../lib/settingsStore";
import logo from "../assets/logo.png";
import {
  isValidEmail,
  isValidPhone,
  isValidSsn,
  normalizeSsn,
  normalizePhoneDigits,
} from "../lib/validators";

interface SignUpPageProps {
  onSignUp: (email: string, settings: UserSettings) => void;
  onSwitchToLogin: () => void;
}

const SignUpPage = ({ onSignUp, onSwitchToLogin }: SignUpPageProps) => {
  const [fullName, setFullName] = useState("");
  const [addressLine1, setAddressLine1] = useState("");
  const [addressLine2, setAddressLine2] = useState("");
  const [city, setCity] = useState("");
  const [state, setState] = useState("");
  const [zip, setZip] = useState("");
  const [ssn, setSsn] = useState("");
  const [birthday, setBirthday] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  const trimmedName = fullName.trim();
  const trimmedEmail = email.trim();

  const emailValid = isValidEmail(trimmedEmail);
  const phoneValid = isValidPhone(phone);
  const ssnValid = isValidSsn(ssn);

  const canSubmit =
    trimmedName.length > 0 &&
    addressLine1.trim().length > 0 &&
    city.trim().length > 0 &&
    state.trim().length > 0 &&
    zip.trim().length > 0 &&
    birthday.length > 0 &&
    ssnValid &&
    phoneValid &&
    emailValid &&
    password.length > 0;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;

    const [firstName, ...rest] = trimmedName.split(/\s+/);

    onSignUp(trimmedEmail, {
      ...EMPTY_SETTINGS,
      firstName,
      lastName: rest.join(" "),
      birthday,
      phone: normalizePhoneDigits(phone),
      ssn: normalizeSsn(ssn),
      addressLine1: addressLine1.trim(),
      addressLine2: addressLine2.trim(),
      city: city.trim(),
      state: state.trim().toUpperCase(),
      zip: zip.trim(),
    });
  };

  return (
    <div className="landing">
      <div className="landing__card landing__card--wide">
        <div className="landing__brand">
          <img src={logo} alt="Uno" className="landing__brand-logo" />
        </div>
        <p className="landing__subtitle">Create your account</p>

        <form className="home__settings" onSubmit={handleSubmit}>
          <div className="home__settings-field home__settings-field--full">
            <label className="home__settings-label" htmlFor="fullName">
              Full name
            </label>
            <input
              id="fullName"
              className="home__settings-input"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder="Jane Doe"
              autoComplete="name"
            />
          </div>

          <div className="home__settings-field home__settings-field--full">
            <label className="home__settings-label" htmlFor="addressLine1">
              Address line 1
            </label>
            <input
              id="addressLine1"
              className="home__settings-input"
              value={addressLine1}
              onChange={(e) => setAddressLine1(e.target.value)}
              placeholder="123 Main St"
              autoComplete="address-line1"
            />
          </div>

          <div className="home__settings-field home__settings-field--full">
            <label className="home__settings-label" htmlFor="addressLine2">
              Address line 2
            </label>
            <input
              id="addressLine2"
              className="home__settings-input"
              value={addressLine2}
              onChange={(e) => setAddressLine2(e.target.value)}
              placeholder="Apt 4B"
              autoComplete="address-line2"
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
                value={city}
                onChange={(e) => setCity(e.target.value)}
                autoComplete="address-level2"
              />
            </div>
            <div className="home__settings-field">
              <label className="home__settings-label" htmlFor="state">
                State
              </label>
              <input
                id="state"
                className="home__settings-input"
                value={state}
                onChange={(e) => setState(e.target.value)}
                autoComplete="address-level1"
              />
            </div>
            <div className="home__settings-field">
              <label className="home__settings-label" htmlFor="zip">
                ZIP
              </label>
              <input
                id="zip"
                className="home__settings-input"
                value={zip}
                onChange={(e) => setZip(e.target.value)}
                autoComplete="postal-code"
              />
            </div>
          </div>

          <div className="home__settings-row">
            <div className="home__settings-field">
              <label className="home__settings-label" htmlFor="ssn">
                Social Security number
              </label>
              <input
                id="ssn"
                className="home__settings-input"
                value={ssn}
                onChange={(e) => setSsn(e.target.value)}
                placeholder="123-45-6789"
                inputMode="numeric"
                autoComplete="off"
              />
              {ssn.length > 0 && !ssnValid && (
                <p className="landing__field-error">Enter a valid SSN</p>
              )}
            </div>
            <div className="home__settings-field">
              <label className="home__settings-label" htmlFor="birthday">
                Date of birth
              </label>
              <input
                id="birthday"
                type="date"
                className="home__settings-input"
                value={birthday}
                onChange={(e) => setBirthday(e.target.value)}
                autoComplete="bday"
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
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="1234567890"
                autoComplete="tel"
              />
              {phone.length > 0 && !phoneValid && (
                <p className="landing__field-error">Enter a valid phone number</p>
              )}
            </div>
          </div>

          <div className="home__settings-field home__settings-field--full">
            <label className="home__settings-label" htmlFor="email">
              Email address
            </label>
            <input
              id="email"
              type="email"
              className="home__settings-input"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              autoComplete="email"
            />
            {email.length > 0 && !emailValid && (
              <p className="landing__field-error">Enter a valid email address</p>
            )}
          </div>

          <div className="home__settings-field home__settings-field--full">
            <label className="home__settings-label" htmlFor="password">
              Password
            </label>
            <input
              id="password"
              type="password"
              className="home__settings-input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Create a password"
              autoComplete="new-password"
            />
          </div>

          <div className="home__settings-field home__settings-field--full">
            <button className="landing__cta" type="submit" disabled={!canSubmit}>
              Create account
            </button>
          </div>
        </form>

        <p className="landing__switch">
          Already have an account?{" "}
          <button type="button" className="landing__link" onClick={onSwitchToLogin}>
            Log in
          </button>
        </p>
      </div>
    </div>
  );
};

export default SignUpPage;
