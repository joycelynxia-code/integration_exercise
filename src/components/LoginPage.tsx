import { useState, FormEvent } from "react";
import { isValidEmail } from "../lib/validators";
import logo from "../assets/logo.png";

interface LoginPageProps {
  onLogin: (email: string) => void;
  onSwitchToSignUp: () => void;
  isSubmitting?: boolean;
  error?: string | null;
}

const LoginPage = ({
  onLogin,
  onSwitchToSignUp,
  isSubmitting = false,
  error = null,
}: LoginPageProps) => {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  const canSubmit = isValidEmail(email) && password.length > 0 && !isSubmitting;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    onLogin(email.trim());
  };

  return (
    <div className="landing">
      <div className="landing__card">
        <div className="landing__brand">
          <img src={logo} alt="Uno" className="landing__brand-logo" />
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

        <p className="landing__switch">
          Don't have an account?{" "}
          <button type="button" className="landing__link" onClick={onSwitchToSignUp}>
            Sign up
          </button>
        </p>
      </div>
    </div>
  );
};

export default LoginPage;
