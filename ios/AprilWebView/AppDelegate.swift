import UIKit
import os

enum Config {
    static let aprilBaseURL = "https://tax-sandbox.getapril.com"
    // The Simulator shares the Mac's network, so localhost reaches `npm run dev`.
    // On a physical iPhone, change it in the app to http://<your-mac>.local:3000.
    static let defaultDevServerURL = "http://localhost:3000"
    // Origin of the iframe host page. april's frame-ancestors CSP allow-lists
    // http://localhost:3000; the page is never fetched from here.
    static let iframeHostOrigin = "http://localhost:3000/"
}

// Shown in Xcode's console and in Console.app (filter on subsystem com.example.aprilwebview).
let mainLog = Logger(subsystem: "com.example.aprilwebview", category: "AprilMain")
let webLog = Logger(subsystem: "com.example.aprilwebview", category: "AprilWebView")

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = UINavigationController(rootViewController: MainViewController())
        window.makeKeyAndVisible()
        self.window = window
    }
}
