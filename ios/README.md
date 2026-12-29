# April WebView (iOS test harness)

A minimal native iOS app that loads april's filing flow in a `WKWebView`, the way a native partner integrates.
It is the iOS counterpart of the [Android harness](../android/README.md).

It can load april two ways (pick one under **How april is loaded**):

- **WebView (native):** april's URL is the WebView's top-level page, the way a native partner integrates.
- **iframe in WebView:** the WebView loads a small host page that embeds april in an `<iframe>`, like the web app's
  [AprilIframe](../src/components/AprilIframe.tsx). The host page's origin is `http://localhost:3000` (it is loaded
  from a string, so nothing is fetched from there, and it works on a phone too). It listens for april's
  `postMessage` events: `exitApril` closes the WebView, `onUserActivity` is logged, and every message is logged as
  `iframe postMessage from …`. In this mode the native bridge below is not installed.

  If the iframe stays blank, open the Web Inspector and look for a `frame-ancestors` error: april has to allow-list
  `http://localhost:3000` for your partner account in the environment you're using.

It covers:

- loading `https://tax-sandbox.getapril.com?userAuthCode=…` as the top-level page (no iframe)
- the `window.aprilWeb.onApplicationExited()` JavaScript bridge, which closes the WebView (see [The bridge](#the-bridge))
- link-outs (`target="_blank"`, `window.open`), which open in Safari
- downloads (attachments, or files WebKit can't display), which are handed to Safari
- file uploads plus camera capture (WebKit's built-in picker; camera and photo-library usage strings are set)
- JavaScript `alert` / `confirm` / `prompt` dialogs
- page console output and uncaught errors, which are mirrored to the Xcode console

## One-time setup

1. Install Xcode, open it once, and let it install the iOS platform and a Simulator.
2. Open `ios/AprilWebView.xcodeproj`.

## Each test run (Simulator)

1. From the repo root, run `npm run dev`. The app gets user auth codes from the dev server's `/api/user-auth-code`
   proxy, so `partnerSecret` never ships in the app. The Simulator shares the Mac's network, so `http://localhost:3000`
   works as is.
2. In Xcode, pick an iPhone Simulator as the run destination and press Run (⌘R).
3. Enter a test email, then tap **Start filing**.

   Turn on **Repro: auto-height WebView inside a UIScrollView** to load april in a WebView that is sized to its
   content inside a `UIScrollView`, a common partner layout and the iOS counterpart of Android's `wrap_content`
   repro. Turn on **WebView in part of the screen** to put a native panel above a WebView that fills the
   remaining 75%.

Swipe from the left edge to go back in the page. The WebView fills the whole screen. To leave without the bridge, shake the device (Simulator: Device → Shake, or ⌃⌘Z).

## On a physical iPhone

1. Start the dev server so the phone can reach it: `npm run dev -- --host`.
2. In Xcode, select the AprilWebView target → **Signing & Capabilities**. Pick your Team (a free Apple ID works) and,
   if Xcode says the bundle ID is taken, change `com.example.aprilwebview` to something unique.
3. Plug in the phone, choose it as the run destination, and press Run. The first time, trust the developer profile on
   the phone (Settings → General → VPN & Device Management) and turn on Developer Mode if asked.
4. In the app, set **Dev server** to `http://<your-mac-name>.local:3000`, and allow local network access when asked.

## The bridge

april's iOS integration docs are password protected, so this harness covers the likely bridge shapes:

- An injected script defines `window.aprilWeb.onApplicationExited(data)` (the same API as on Android), unless the
  page defines `window.aprilWeb` itself. Calling it posts to the native `aprilWeb` handler.
- Native handlers are registered as `window.webkit.messageHandlers.aprilWeb` and
  `window.webkit.messageHandlers.onApplicationExited`. Any message on `onApplicationExited`, or a message on `aprilWeb`
  whose `method`, `event`, `type`, `name` or `action` is `onApplicationExited`, closes the WebView.

Every bridge message is logged (`Bridge message on …`), so you can see the exact shape april sends. If it differs,
adjust `bridgeHandlers` / `isExitMessage` in [AprilWebViewController.swift](AprilWebView/AprilWebViewController.swift).

## Debugging

- Web inspector (console, network, DOM): in desktop Safari, turn on Settings → Advanced → "Show features for web
  developers", then use Develop → *Simulator or your iPhone* → the april page. On a phone, also turn on
  Settings → Safari → Advanced → Web Inspector.
- Logs appear in Xcode's console. In Console.app, filter on subsystem `com.example.aprilwebview`
  (categories `AprilWebView` and `AprilMain`).

## Command-line build

```bash
cd ios
xcodebuild -project AprilWebView.xcodeproj -scheme AprilWebView \
  -destination 'platform=iOS Simulator,name=iPhone 18 Pro' build
```
