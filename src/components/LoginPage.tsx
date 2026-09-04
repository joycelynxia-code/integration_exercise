import { useState, FormEvent } from "react";
import { ShieldIcon } from "./Icons";

interface LoginPageProps {
  onLogin: (email: string) => void;
  isSubmitting?: boolean;
  error?: string | null;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const LoginPage = ({ onLogin, isSubmitting = false, error = null }: LoginPageProps) => {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  const isValidEmail = EMAIL_PATTERN.test(email.trim());
  const canSubmit = isValidEmail && password.length > 0 && !isSubmitting;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    onLogin(email.trim());
  };

  return (
    <div className="landing">
      <div className="landing__card">
        <div className="landing__brand">
          <ShieldIcon />
          Uno
        </div>
        <p className="landing__subtitle">Log in to your account</p>

        <form className="landing__form" onSubmit={handleSubmit}>
          <label className="landing__label" htmlFor="email">
            Email address
          </label>
          <input
            id="email"
            type="email"
            className="landing__email"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="email"
          />

          <label className="landing__label" htmlFor="password">
            Password
          </label>
          <input
            id="password"
            type="password"
            className="landing__password"
            placeholder="Enter your password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
          />

          <button className="landing__cta" type="submit" disabled={!canSubmit}>
            {isSubmitting ? "Logging in…" : "Log in"}
          </button>
          {error && <p className="landing__error">{error}</p>}
        </form>
      </div>
    </div>
  );
};

export default LoginPage;
