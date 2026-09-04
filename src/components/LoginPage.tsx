import { useState, FormEvent } from "react";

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
      <h1>A Bank</h1>
      {/* <p>Log in to view</p> */}
      <form className="landing__form" onSubmit={handleSubmit}>
        <input
          type="email"
          className="landing__email"
          placeholder="Enter your email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          aria-label="Email address"
          autoComplete="email"
        />
        <input
          type="password"
          className="landing__password"
          placeholder="Enter your password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-label="Password"
          autoComplete="current-password"
        />
        <button className="landing__cta" type="submit" disabled={!canSubmit}>
          {isSubmitting ? "Logging in…" : "Log in"}
        </button>
        {error && <p className="landing__error">{error}</p>}
      </form>
    </div>
  );
};

export default LoginPage;
