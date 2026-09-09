import { getStoredSettings } from "../lib/settingsStore";

interface BankTabProps {
  email: string;
}

const currencyFormatter = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

const BankTab = ({ email }: BankTabProps) => {
  const account = getStoredSettings(email);

  return (
    <>
      <div className="balance-card">
        <div className="balance-card__top">
          <div>
            <span className="balance-card__label">Available balance</span>
            <p className="balance-card__amount">
              {currencyFormatter.format(account.balance)}
            </p>
          </div>
          <span className="balance-card__badge">{account.tier}</span>
        </div>
        <div className="balance-card__meta">
          <div>
            <span className="balance-card__meta-label">Account number</span>
            <span className="balance-card__meta-value">
              {account.accountNumber}
            </span>
          </div>
          <div>
            <span className="balance-card__meta-label">Routing number</span>
            <span className="balance-card__meta-value">
              {account.routingNumber}
            </span>
          </div>
        </div>
      </div>

      <div className="stat-grid">
        <div className="stat-card">
          <div className="stat-card__label">Account status</div>
          <div className="stat-card__value">{account.tier}</div>
        </div>
        <div className="stat-card">
          <div className="stat-card__label">Social security number</div>
          <div className="stat-card__value">
            •••-••-{account.ssn.slice(-4)}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-card__label">Account type</div>
          <div className="stat-card__value">Checking</div>
        </div>
      </div>
    </>
  );
};

export default BankTab;
