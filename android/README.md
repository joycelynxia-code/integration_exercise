# April WebView (Android test harness)

A minimal native Android app that loads april's filing flow in a `WebView`, the way a native partner integrates
([native WebView guide](https://developer.getapril.com/docs/native-webview),
[Android best practices](https://developer.getapril.com/docs/android-implementation)).

It covers:

- loading `https://tax-sandbox.getapril.com?userAuthCode=…` as the top-level page (no iframe)
- the `window.aprilWeb.onApplicationExited()` JavaScript bridge, which closes the WebView
- link-outs (`onCreateWindow`), which open in the device browser
- downloads, which are handed to the device browser
- file uploads plus camera capture, with runtime permissions
- page console output, which is mirrored to Logcat (tag `AprilWebView`)

## One-time setup

1. Install Android Studio with `brew install --cask android-studio`. Open it and let it install the SDK.
2. In Device Manager, create an emulator, e.g. a Pixel with API 34 and a Google Play image.
3. Open this `android/` folder (File → Open). Gradle sync downloads everything, and Android Studio uses its bundled JDK.

## Each test run

1. From the repo root, run `npm run dev`. The app gets user auth codes from the dev server's `/api/user-auth-code`
   proxy, so `partnerSecret` never ships in the APK.
2. Start the emulator, then forward its `localhost:3000` to your Mac:

   ```bash
   ~/Library/Android/sdk/platform-tools/adb reverse tcp:3000 tcp:3000
   ```

   Re-run this whenever the emulator restarts. It also works for a USB-connected phone.
3. Press Run in Android Studio. Enter a test email, then tap **Start filing**.

   Check **Repro: WebView inside ScrollView** to load april in a `wrap_content` WebView inside a `ScrollView`, a common
   partner layout. In that layout CSS `vh` resolves to 0, so dropdown lists (`max-height: 40vh`) collapse to a thin strip.

   Or, from the command line with the emulator running:

   ```bash
   export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
   ./gradlew installDebug
   ```

## Debugging

- To get the WebView's devtools (console, network, DOM), open `chrome://inspect` in desktop Chrome.
- In Android Studio's Logcat, filter on `tag:AprilWebView` or `tag:AprilMain`.
