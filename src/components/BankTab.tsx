import { getMockAccount } from "../lib/mockAccount";

interface BankTabProps {
  email: string;
}

const currencyFormatter = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

const BankTab = ({ email }: BankTabProps) => {
  const account = getMockAccount(email);

  return (
    <div className="home__card">
      <div className="home__row">
        <span className="home__label">Status</span>
        <span className="home__badge">{account.tier}</span>
      </div>
      <div className="home__row">
        <span className="home__label">Account balance</span>
        <span className="home__value">
          {currencyFormatter.format(account.balance)}
        </span>
      </div>
      <div className="home__row">
        <span className="home__label">Routing number</span>
        <span className="home__value">{account.routingNumber}</span>
      </div>
      <div className="home__row">
        <span className="home__label">Account number</span>
        <span className="home__value">{account.accountNumber}</span>
      </div>
      <div className="home__row">
        <span className="home__label">SSN</span>
        <span className="home__value">•••-••-{account.ssn.slice(-4)}</span>
      </div>
    </div>
  );
};

export default BankTab;
