import { useEffect, useRef, useState } from "react";
import AprilIframe from "./components/AprilIframe";
import LoginPage from "./components/LoginPage";
import SignUpPage from "./components/SignUpPage";
import HomePage from "./components/HomePage";
import {
  authorizePartner,
  authorizeUser,
  invokeGlobalUserData,
  setUserPricing,
} from "./lib/aprilApi";
import { getMockAccount } from "./lib/mockAccount";
import { getStoredSettings, saveStoredSettings, type UserSettings } from "./lib/settingsStore";
import { hasCreatedAprilAccount, recordAprilAccountCreated } from "./lib/accountStore";

// Base URL for the april filing flow; the userAuthCode from
// authorizeUser() is appended when the user starts filing.
const APRIL_BASE_PATH = "https://tax-sandbox.getapril.com";

const TIER_PRICING: Record<ReturnType<typeof getMockAccount>["tier"], number> = {
  "Tier 1": 10,
  "Tier 2": 20,
};

// Re-authorize on this cadence to keep tokens fresh for the life of
// the session.
const TOKEN_REFRESH_INTERVAL_MS = 14 * 60 * 1000;

type AuthStatus = "pending" | "ready" | "error";
type UserAuthStatus = "pending" | "ready" | "error";
type AuthView = "login" | "signup";

function App() {
  const [authStatus, setAuthStatus] = useState<AuthStatus>("pending");
  const [authView, setAuthView] = useState<AuthView>("login");
  const [email, setEmail] = useState<string | null>(null);
  const [userAuthStatus, setUserAuthStatus] = useState<UserAuthStatus>(
    "pending"
  );
  const [userAuthError, setUserAuthError] = useState<string | null>(null);
  const [userAuthCode, setUserAuthCode] = useState<string | null>(null);
  const [showApril, setShowApril] = useState(false);

  const emailRef = useRef(email);
  emailRef.current = email;

  // Refreshes the user's april token for an account that already
  // exists — does NOT create an account or send the initial data-in
  // (see handleCreateAccount for that). Safe to call repeatedly.
  const refreshUserAuth = async (userEmail: string): Promise<boolean> => {
    setUserAuthStatus("pending");
    setUserAuthError(null);
    try {
      const { userAuthCode: code } = await authorizeUser(userEmail);
      setUserAuthCode(code);

      const { tier } = getMockAccount(userEmail);
      try {
        await setUserPricing(TIER_PRICING[tier]);
      } catch (err) {
        console.error("Setting user pricing failed", err);
      }

      setUserAuthStatus("ready");
      return true;
    } catch (err) {
      console.error("User authorization failed", err);
      setUserAuthError(err instanceof Error ? err.message : String(err));
      setUserAuthStatus("error");
      return false;
    }
  };

  // Creates the user's april account: authorizes them (for the first
  // time), then sends their profile as the first data-in write. Called
  // once, when the user agrees to the tax questionnaire's data-sharing
  // consent — not on every login, unlike the old behavior.
  const handleCreateAccount = async (): Promise<{
    success: boolean;
    error?: string;
  }> => {
    if (!email) return { success: false, error: "Not logged in." };
    setUserAuthStatus("pending");
    setUserAuthError(null);
    try {
      const { userAuthCode: code } = await authorizeUser(email);
      setUserAuthCode(code);

      const settings = getStoredSettings(email);
      const account = getMockAccount(email);

      try {
        await setUserPricing(TIER_PRICING[account.tier]);
      } catch (err) {
        console.error("Setting user pricing failed", err);
      }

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

      recordAprilAccountCreated(email);
      setUserAuthStatus("ready");
      return { success: true };
    } catch (err) {
      console.error("Creating april account failed", err);
      const message = err instanceof Error ? err.message : String(err);
      setUserAuthError(message);
      setUserAuthStatus("error");
      return { success: false, error: message };
    }
  };

  useEffect(() => {
    authorizePartner()
      .then(() => setAuthStatus("ready"))
      .catch((err) => {
        console.error("Partner authorization failed", err);
        setAuthStatus("error");
      });
  }, []);

  // Restore the logged-in user on page load/reload so the session
  // persists rather than always dropping back to the login page. Only
  // refresh their april token if their account already exists — a user
  // who hasn't consented yet has nothing to refresh.
  useEffect(() => {
    const storedEmail = localStorage.getItem("april_user_email");
    if (storedEmail) {
      setEmail(storedEmail);
      if (hasCreatedAprilAccount(storedEmail)) {
        refreshUserAuth(storedEmail);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Every 14 minutes, re-authorize the partner and (if logged in, and
  // their account already exists) the current user, so tokens don't go
  // stale mid-session.
  useEffect(() => {
    const id = setInterval(() => {
      authorizePartner().catch((err) =>
        console.error("Partner re-authorization failed", err)
      );
      if (emailRef.current && hasCreatedAprilAccount(emailRef.current)) {
        refreshUserAuth(emailRef.current);
      }
    }, TOKEN_REFRESH_INTERVAL_MS);

    return () => clearInterval(id);
  }, []);

  const handleLogin = (userEmail: string) => {
    localStorage.setItem("april_user_email", userEmail);
    setEmail(userEmail);
    if (hasCreatedAprilAccount(userEmail)) {
      refreshUserAuth(userEmail);
    }
  };

  const handleSignUp = (userEmail: string, settings: UserSettings) => {
    saveStoredSettings(userEmail, settings);
    handleLogin(userEmail);
  };

  // Generate a fresh userAuthCode every time the user opts to file,
  // rather than reusing whatever code was issued at login or the last
  // refresh. The account (and its first data-in) already exists by the
  // time this is reachable — isFilingReady only turns on afterward.
  const handleFileTaxes = async () => {
    if (!email) return;
    const success = await refreshUserAuth(email);
    if (!success) return;
    setShowApril(true);
  };

  const handleExit = () => {
    setShowApril(false);
  };

  const handleLogout = () => {
    localStorage.removeItem("april_user_email");
    setEmail(null);
    setUserAuthCode(null);
    setUserAuthStatus("pending");
    setUserAuthError(null);
    setShowApril(false);
  };

  const handleUserActivity = () => {
    // Dummy hook for refreshing session/activity timers.
    // Wire this up to your real session logic later.
    console.log("user activity ping from april iframe");
  };

  if (authStatus === "pending") {
    return (
      <div className="landing">
        <p className="landing__loading">Loading…</p>
      </div>
    );
  }

  if (authStatus === "error") {
    return (
      <div className="landing">
        <div className="landing__card">
          <p className="landing__error">
            Something went wrong. Please try again later.
          </p>
        </div>
      </div>
    );
  }

  if (showApril && userAuthCode) {
    return (
      <AprilIframe
        path={`${APRIL_BASE_PATH}?userAuthCode=${userAuthCode}`}
        onExit={handleExit}
        onUserActivity={handleUserActivity}
      />
    );
  }

  if (email) {
    return (
      <HomePage
        email={email}
        onFileTaxes={handleFileTaxes}
        onLogout={handleLogout}
        onCreateAccount={handleCreateAccount}
        isFilingReady={userAuthStatus === "ready"}
        error={
          userAuthStatus === "error"
            ? userAuthError ??
              "Something went wrong setting up your account. Please try logging in again."
            : null
        }
      />
    );
  }

  if (authView === "signup") {
    return (
      <SignUpPage
        onSignUp={handleSignUp}
        onSwitchToLogin={() => setAuthView("login")}
      />
    );
  }

  return (
    <LoginPage
      onLogin={handleLogin}
      onSwitchToSignUp={() => setAuthView("signup")}
    />
  );
}

export default App;
