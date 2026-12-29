import UIKit

// Stand-in for the partner's native screen: asks the dev server for a
// fresh userAuthCode, then opens april in AprilWebViewController.
final class MainViewController: UIViewController, UITextFieldDelegate {
    private static let devServerKey = "devServerURL"

    private let emailField = UITextField()
    private let serverField = UITextField()
    private let modeControl = UISegmentedControl(items: ["WebView (native)", "iframe in WebView"])
    private let scrollReproSwitch = UISwitch()
    private let partialScreenSwitch = UISwitch()
    private let startButton = UIButton(configuration: .filled())
    private let statusLabel = UILabel()

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "April WebView"
        view.backgroundColor = .systemBackground

        emailField.placeholder = "Test user email (userId)"
        emailField.keyboardType = .emailAddress
        emailField.autocapitalizationType = .none
        emailField.autocorrectionType = .no
        emailField.borderStyle = .roundedRect
        emailField.returnKeyType = .done
        emailField.delegate = self

        serverField.text = UserDefaults.standard.string(forKey: Self.devServerKey) ?? Config.defaultDevServerURL
        serverField.placeholder = Config.defaultDevServerURL
        serverField.keyboardType = .URL
        serverField.autocapitalizationType = .none
        serverField.autocorrectionType = .no
        serverField.borderStyle = .roundedRect
        serverField.returnKeyType = .done
        serverField.delegate = self

        modeControl.selectedSegmentIndex = 0

        // The two layouts are alternatives, so turning one on turns the other off.
        scrollReproSwitch.addAction(UIAction { [weak self] _ in
            if self?.scrollReproSwitch.isOn == true { self?.partialScreenSwitch.setOn(false, animated: true) }
        }, for: .valueChanged)
        partialScreenSwitch.addAction(UIAction { [weak self] _ in
            if self?.partialScreenSwitch.isOn == true { self?.scrollReproSwitch.setOn(false, animated: true) }
        }, for: .valueChanged)

        startButton.configuration?.title = "Start filing"
        startButton.addAction(UIAction { [weak self] _ in self?.startFiling() }, for: .touchUpInside)

        statusLabel.numberOfLines = 0
        statusLabel.font = .preferredFont(forTextStyle: .footnote)
        statusLabel.textColor = .secondaryLabel

        let stack = UIStackView(arrangedSubviews: [
            caption("Test user email"),
            emailField,
            caption("Dev server"),
            serverField,
            caption("How april is loaded"),
            modeControl,
            switchRow("Repro: auto-height WebView inside a UIScrollView", scrollReproSwitch),
            switchRow("WebView in part of the screen (native panel on top)", partialScreenSwitch),
            startButton,
            statusLabel,
        ])
        stack.axis = .vertical
        stack.spacing = 12
        stack.setCustomSpacing(4, after: stack.arrangedSubviews[0])
        stack.setCustomSpacing(4, after: stack.arrangedSubviews[2])
        stack.setCustomSpacing(4, after: stack.arrangedSubviews[4])
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)

        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
            stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 24),
        ])
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        textField.resignFirstResponder()
        return true
    }

    private func caption(_ text: String) -> UILabel {
        let label = UILabel()
        label.text = text
        label.font = .preferredFont(forTextStyle: .caption1)
        label.textColor = .secondaryLabel
        return label
    }

    private func switchRow(_ text: String, _ toggle: UISwitch) -> UIView {
        let label = UILabel()
        label.text = text
        label.numberOfLines = 0
        label.font = .preferredFont(forTextStyle: .subheadline)
        // Keep the switch at its natural size; the label wraps instead.
        toggle.setContentCompressionResistancePriority(.required, for: .horizontal)
        toggle.setContentHuggingPriority(.required, for: .horizontal)
        let row = UIStackView(arrangedSubviews: [label, toggle])
        row.spacing = 12
        row.alignment = .center
        return row
    }

    private func startFiling() {
        view.endEditing(true)
        let email = emailField.text?.trimmingCharacters(in: .whitespaces) ?? ""
        guard !email.isEmpty else {
            statusLabel.text = "Enter an email first."
            return
        }
        let server = serverField.text?.trimmingCharacters(in: .whitespaces) ?? ""
        UserDefaults.standard.set(server, forKey: Self.devServerKey)

        let layout: WebViewLayout =
            scrollReproSwitch.isOn ? .scrollViewRepro :
            partialScreenSwitch.isOn ? .partialScreen : .fullScreen
        let mode: EmbedMode = modeControl.selectedSegmentIndex == 1 ? .iframe : .webView

        startButton.isEnabled = false
        statusLabel.text = "Requesting user auth code…"

        Task {
            defer { startButton.isEnabled = true }
            do {
                let code = try await fetchUserAuthCode(email: email, server: server)
                statusLabel.text = ""
                let webVC = AprilWebViewController(userAuthCode: code, layout: layout, mode: mode)
                webVC.onExit = { [statusLabel] message in statusLabel.text = message }
                let nav = UINavigationController(rootViewController: webVC)
                nav.modalPresentationStyle = .fullScreen
                present(nav, animated: true)
            } catch {
                mainLog.error("Failed to fetch userAuthCode: \(error.localizedDescription, privacy: .public)")
                statusLabel.text = "Could not get an auth code: \(error.localizedDescription)\n\n"
                    + "Is `npm run dev` running? On a physical iPhone, run `npm run dev -- --host` "
                    + "and set the dev server to http://<your-mac>.local:3000."
            }
        }
    }

    // Same call the web app makes in authorizeUser() (src/lib/aprilApi.ts).
    private func fetchUserAuthCode(email: String, server: String) async throws -> String {
        guard let url = URL(string: server)?.appendingPathComponent("api/user-auth-code") else {
            throw HarnessError("Invalid dev server URL: \(server)")
        }
        var request = URLRequest(url: url, timeoutInterval: 30)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["userId": email])

        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let body = String(decoding: data, as: UTF8.self)
        guard (200..<300).contains(status) else { throw HarnessError("HTTP \(status): \(body)") }

        guard
            let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let code = json["userAuthCode"] as? String, !code.isEmpty
        else { throw HarnessError("No userAuthCode in response: \(body)") }
        return code
    }
}

struct HarnessError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}
