import UIKit
import WebKit

enum WebViewLayout {
    case fullScreen
    // A WKWebView sized to its content inside a UIScrollView: a common partner
    // layout, and the iOS counterpart of Android's wrap_content WebView in a
    // ScrollView. The web view's frame follows the page height, so CSS `vh`
    // stays tied to the content instead of the screen.
    case scrollViewRepro
    // A native panel on top and the WebView in the remaining 75%.
    case partialScreen
}

enum EmbedMode {
    // april's URL is the WebView's top-level page (native integration).
    case webView
    // The WebView loads a host page that embeds april in an <iframe>, like the
    // web app's src/components/AprilIframe.tsx, and listens for its postMessage events.
    case iframe
}

// Hosts april's filing app in a native WKWebView, the iOS counterpart of
// android/.../AprilWebViewActivity.kt.
final class AprilWebViewController: UIViewController {
    // Called with a short message when april closes itself through the bridge.
    var onExit: ((String) -> Void)?

    private let userAuthCode: String
    private let layout: WebViewLayout
    private let mode: EmbedMode
    private var webView: WKWebView!
    private var contentSizeObservation: NSKeyValueObservation?
    // Windows april opens without a URL (window.open() then location = ...):
    // kept alive until their first navigation, which opens in Safari.
    private var popupCatchers: [PopupLinkCatcher] = []

    // Handler names the page can post to: window.webkit.messageHandlers.<name>.postMessage(...)
    private static let bridgeHandlers = ["aprilWeb", "onApplicationExited"]
    private static let consoleHandler = "aprilConsole"
    // The iframe host page forwards april's postMessage events here.
    private static let iframeHostHandler = "iframeHost"

    init(userAuthCode: String, layout: WebViewLayout, mode: EmbedMode) {
        self.userAuthCode = userAuthCode
        self.layout = layout
        self.mode = mode
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        webView = makeWebView()
        install(webView)

        let code = userAuthCode.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? userAuthCode
        let aprilURL = "\(Config.aprilBaseURL)?userAuthCode=\(code)"

        switch mode {
        case .webView:
            guard let url = URL(string: aprilURL) else { return }
            webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        case .iframe:
            // The host page is loaded from a string, but its origin is
            // Config.iframeHostOrigin, which april's frame-ancestors CSP allows.
            // Nothing is fetched from that origin, so this works on a phone too.
            webView.loadHTMLString(
                Self.iframeHostPage(src: aprilURL, aprilOrigin: Config.aprilBaseURL),
                baseURL: URL(string: Config.iframeHostOrigin)
            )
        }
    }

    // The WebView fills the whole screen: no navigation bar.
    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        navigationController?.setNavigationBarHidden(true, animated: false)
    }

    // With no Close button, shake the device to leave without the bridge
    // (Simulator: Device → Shake, or ⌃⌘Z). Shakes from the WebView travel up
    // the responder chain to here.
    override var canBecomeFirstResponder: Bool { true }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        becomeFirstResponder()
    }

    override func motionEnded(_ motion: UIEvent.EventSubtype, with event: UIEvent?) {
        if motion == .motionShake {
            webLog.info("Shake: closing the WebView")
            close()
        } else {
            super.motionEnded(motion, with: event)
        }
    }

    private func makeWebView() -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.preferences.javaScriptCanOpenWindowsAutomatically = true

        let content = config.userContentController
        let handler = WeakScriptMessageHandler(self)
        content.add(handler, name: Self.consoleHandler)
        content.addUserScript(WKUserScript(
            source: Self.consoleScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        ))
        switch mode {
        case .webView:
            for name in Self.bridgeHandlers { content.add(handler, name: name) }
            content.addUserScript(WKUserScript(
                source: Self.aprilWebShimScript,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            ))
        case .iframe:
            // No native bridge here: april runs as a plain web iframe and
            // talks to its parent page with postMessage only.
            content.add(handler, name: Self.iframeHostHandler)
        }

        let webView = WKWebView(frame: .zero, configuration: config)
        // Lets you inspect the page from desktop Safari: Develop → <device or Simulator>.
        webView.isInspectable = true
        // Swipe from the edge to go back, like Android's back button.
        webView.allowsBackForwardNavigationGestures = true
        webView.navigationDelegate = self
        webView.uiDelegate = self
        return webView
    }

    private func install(_ webView: WKWebView) {
        webView.translatesAutoresizingMaskIntoConstraints = false

        switch layout {
        case .fullScreen:
            view.addSubview(webView)
            NSLayoutConstraint.activate([
                webView.topAnchor.constraint(equalTo: view.topAnchor),
                webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
                webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
                webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            ])

        case .partialScreen:
            let panel = UILabel()
            panel.text = "Host app content\n(native view; the WebView fills the rest of the screen)"
            panel.numberOfLines = 0
            panel.textAlignment = .center
            panel.textColor = .darkGray
            panel.backgroundColor = .systemGray5
            let stack = UIStackView(arrangedSubviews: [panel, webView])
            stack.axis = .vertical
            stack.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(stack)
            NSLayoutConstraint.activate([
                stack.topAnchor.constraint(equalTo: view.topAnchor),
                stack.leadingAnchor.constraint(equalTo: view.leadingAnchor),
                stack.trailingAnchor.constraint(equalTo: view.trailingAnchor),
                stack.bottomAnchor.constraint(equalTo: view.bottomAnchor),
                panel.heightAnchor.constraint(equalTo: webView.heightAnchor, multiplier: 1.0 / 3.0),
            ])

        case .scrollViewRepro:
            let scrollView = UIScrollView()
            scrollView.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(scrollView)
            scrollView.addSubview(webView)
            // The outer scroll view scrolls; the web view grows to fit its page.
            webView.scrollView.isScrollEnabled = false
            let height = webView.heightAnchor.constraint(equalToConstant: 1)
            NSLayoutConstraint.activate([
                scrollView.topAnchor.constraint(equalTo: view.topAnchor),
                scrollView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
                scrollView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
                scrollView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
                webView.topAnchor.constraint(equalTo: scrollView.contentLayoutGuide.topAnchor),
                webView.leadingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.leadingAnchor),
                webView.trailingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.trailingAnchor),
                webView.bottomAnchor.constraint(equalTo: scrollView.contentLayoutGuide.bottomAnchor),
                webView.widthAnchor.constraint(equalTo: scrollView.frameLayoutGuide.widthAnchor),
                height,
            ])
            contentSizeObservation = webView.scrollView.observe(\.contentSize, options: [.new]) { inner, _ in
                let newHeight = max(1, inner.contentSize.height)
                DispatchQueue.main.async {
                    if abs(height.constant - newHeight) > 0.5 {
                        webLog.debug("Auto-height WebView: \(newHeight, privacy: .public)pt")
                        height.constant = newHeight
                    }
                }
            }
        }
    }

    private func close() {
        dismiss(animated: true)
    }

    private func openExternally(_ url: URL) {
        webLog.info("Opening externally: \(url.absoluteString, privacy: .public)")
        UIApplication.shared.open(url) { opened in
            if !opened { webLog.error("Could not open URL externally: \(url.absoluteString, privacy: .public)") }
        }
    }

    // WebView mode only, top-level page: defines window.aprilWeb.onApplicationExited(data),
    // the bridge april calls on Android, and forwards it to the native "aprilWeb"
    // handler. If april defines window.aprilWeb itself, that one is kept.
    private static let aprilWebShimScript = """
    (function () {
      if (window.aprilWeb) return;
      window.aprilWeb = {
        onApplicationExited: function (data) {
          try {
            window.webkit.messageHandlers.aprilWeb.postMessage(
              { method: 'onApplicationExited', data: data === undefined ? null : data });
          } catch (e) {}
        }
      };
    })();
    """

    // Every frame, both modes: mirrors console output and uncaught errors to the Xcode console.
    private static let consoleScript = """
    (function () {
      function post(name, body) {
        try { window.webkit.messageHandlers[name].postMessage(body); } catch (e) {}
      }
      ['log', 'info', 'warn', 'error', 'debug'].forEach(function (level) {
        var original = console[level];
        console[level] = function () {
          var parts = Array.prototype.map.call(arguments, function (a) {
            if (typeof a === 'string') return a;
            try { return JSON.stringify(a); } catch (e) { return String(a); }
          });
          post('aprilConsole', { level: level, message: parts.join(' '), url: location.href });
          return original.apply(console, arguments);
        };
      });
      window.addEventListener('error', function (e) {
        post('aprilConsole', {
          level: 'error',
          message: 'Uncaught ' + e.message + ' (' + e.filename + ':' + e.lineno + ')',
          url: location.href
        });
      });
    })();
    """

    // Mirrors the web app's AprilIframe component: a full-viewport iframe and a
    // `message` listener. april's X button (and its other exits) posts
    // { type: "exitApril", reason? } to window.parent. The listener handles that
    // browser event here, in the page: it removes the iframe and asks native to
    // return to the login screen. Every message is also forwarded to native for logging.
    private static func iframeHostPage(src: String, aprilOrigin: String) -> String {
        """
        <!DOCTYPE html>
        <html lang="en">
        <head>
          <meta charset="UTF-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0" />
          <title>april iframe host</title>
          <style>html, body { margin: 0; padding: 0; }</style>
        </head>
        <body>
          <iframe
            id="april"
            src="\(src)"
            title="April tax filing"
            style="position: fixed; top: 0; left: 0; width: 100%; height: 100%; border: none; z-index: 1000;"
          ></iframe>
          <script>
            var APRIL_ORIGIN = "\(aprilOrigin)";

            function toNative(body) {
              try {
                window.webkit.messageHandlers.iframeHost.postMessage(body);
              } catch (e) {
                window.webkit.messageHandlers.iframeHost.postMessage(
                  { action: body.action, origin: body.origin, data: String(body.data) });
              }
            }

            // Back to the partner's login/auth screen: drop april and let native navigate.
            function returnToLogin(reason) {
              var frame = document.getElementById('april');
              if (frame) frame.remove();
              toNative({ action: 'returnToLogin', reason: reason || null });
            }

            window.addEventListener('message', function (event) {
              toNative({ action: 'log', origin: event.origin, data: event.data });

              // Only trust april's own frame.
              if (event.origin !== APRIL_ORIGIN) return;
              var data = event.data || {};

              if (data.type === 'exitApril') {
                returnToLogin(data.reason);
              } else if (data.type === 'onUserActivity') {
                toNative({ action: 'userActivity' });
              }
            });
          </script>
        </body>
        </html>
        """
    }
}

// MARK: - JavaScript bridge

extension AprilWebViewController: WKScriptMessageHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == Self.consoleHandler {
            let body = message.body as? [String: Any]
            let level = body?["level"] as? String ?? "log"
            let text = body?["message"] as? String ?? String(describing: message.body)
            webLog.log("console.\(level, privacy: .public): \(text, privacy: .public)")
            return
        }

        if message.name == Self.iframeHostHandler {
            handleIframeMessage(message.body)
            return
        }

        // Every bridge message is logged, so the exact shape april sends shows up in the console.
        webLog.info("Bridge message on \(message.name, privacy: .public): \(String(describing: message.body), privacy: .public)")

        if message.name == "onApplicationExited" || Self.isExitMessage(message.body) {
            let data = (message.body as? [String: Any])?["data"] ?? message.body
            webLog.info("onApplicationExited: \(String(describing: data), privacy: .public)")
            onExit?("april exited: \(String(describing: data))")
            close()
        }
    }

    // Messages from the iframe host page's script.
    private func handleIframeMessage(_ body: Any) {
        let dict = body as? [String: Any] ?? [:]

        switch dict["action"] as? String {
        case "returnToLogin":
            let reason = dict["reason"] as? String
            webLog.info("exitApril from iframe (reason: \(reason ?? "none", privacy: .public)); returning to login")
            onExit?("april exited (iframe X)" + (reason.map { ": \($0)" } ?? ""))
            close()
        case "userActivity":
            webLog.info("user activity ping from april iframe")
        default:
            let origin = dict["origin"] as? String ?? "?"
            let data = dict["data"] ?? body
            webLog.info("iframe postMessage from \(origin, privacy: .public): \(String(describing: data), privacy: .public)")
        }
    }

    private static func isExitMessage(_ body: Any) -> Bool {
        if let dict = body as? [String: Any] {
            return ["method", "event", "type", "name", "action"].contains {
                (dict[$0] as? String) == "onApplicationExited"
            }
        }
        if let text = body as? String { return text.contains("onApplicationExited") }
        return false
    }
}

// MARK: - Navigation: link-outs, downloads, errors

extension AprilWebViewController: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url, let scheme = url.scheme?.lowercased() else {
            decisionHandler(.allow)
            return
        }
        if ["http", "https", "about", "blob", "data"].contains(scheme) {
            decisionHandler(.allow)
        } else {
            // mailto:, tel:, sms:, app links: hand to iOS.
            openExternally(url)
            decisionHandler(.cancel)
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        let http = navigationResponse.response as? HTTPURLResponse
        if let http, http.statusCode >= 400 {
            webLog.error("HTTP \(http.statusCode) for \(http.url?.absoluteString ?? "?", privacy: .public)")
        }

        // Downloads (attachments, or files WebKit can't display): hand off to Safari, like Android.
        let isAttachment = http?.value(forHTTPHeaderField: "Content-Disposition")?
            .lowercased().hasPrefix("attachment") == true
        if let url = navigationResponse.response.url,
           ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
           isAttachment || !navigationResponse.canShowMIMEType {
            openExternally(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        webLog.error("Load error: \(error.localizedDescription, privacy: .public)")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        webLog.error("Navigation error: \(error.localizedDescription, privacy: .public)")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webLog.error("Web content process terminated; reloading")
        webView.reload()
    }
}

// MARK: - New windows and JavaScript dialogs

extension AprilWebViewController: WKUIDelegate {
    // Link-outs (Terms, Privacy, IRS, ...) open in Safari.
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url,
           !url.absoluteString.isEmpty, url.absoluteString != "about:blank" {
            openExternally(url)
            return nil
        }

        // window.open() with no URL: give the page a hidden window and send
        // its first real navigation to Safari.
        let popup = WKWebView(frame: .zero, configuration: configuration)
        let catcher = PopupLinkCatcher(popup: popup) { [weak self] catcher, url in
            self?.openExternally(url)
            self?.popupCatchers.removeAll { $0 === catcher }
        }
        popup.navigationDelegate = catcher
        popupCatchers.append(catcher)
        return popup
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak alert] _ in
            completionHandler(alert?.textFields?.first?.text)
        })
        present(alert, animated: true)
    }

    func webViewDidClose(_ webView: WKWebView) {
        popupCatchers.removeAll { $0.popup === webView }
    }
}

// MARK: - Helpers

// WKUserContentController retains its handlers; this avoids a retain cycle
// with the view controller.
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?

    init(_ target: WKScriptMessageHandler) { self.target = target }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}

private final class PopupLinkCatcher: NSObject, WKNavigationDelegate {
    let popup: WKWebView
    private let onLink: (PopupLinkCatcher, URL) -> Void

    init(popup: WKWebView, onLink: @escaping (PopupLinkCatcher, URL) -> Void) {
        self.popup = popup
        self.onLink = onLink
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url, url.absoluteString != "about:blank" else {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        onLink(self, url)
    }
}
