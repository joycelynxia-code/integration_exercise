package com.example.aprilwebview

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Message
import android.util.Log
import android.view.Gravity
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.addCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import java.io.File

// Hosts april's filing app in a native WebView, following
// https://developer.getapril.com/docs/native-webview and
// https://developer.getapril.com/docs/android-implementation
class AprilWebViewActivity : AppCompatActivity() {
    private lateinit var webView: WebView

    private var pathCallback: ValueCallback<Array<Uri>>? = null
    private var cameraOutputUri: Uri? = null
    private var pendingPermissionRequest: PermissionRequest? = null
    private var pendingFileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var pendingFileChooserParams: WebChromeClient.FileChooserParams? = null

    // Camera/mic requested by the page (getUserMedia).
    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { result ->
        val request = pendingPermissionRequest
        pendingPermissionRequest = null

        if (request != null && result.values.all { it }) {
            request.grant(request.resources)
        } else {
            request?.deny()
        }
    }

    private val takePictureLauncher = registerForActivityResult(
        ActivityResultContracts.TakePicture()
    ) { success ->
        val callback = pathCallback
        val uri = cameraOutputUri
        pathCallback = null
        cameraOutputUri = null

        callback?.onReceiveValue(if (success && uri != null) arrayOf(uri) else null)
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = pathCallback
        pathCallback = null
        cameraOutputUri = null

        if (result.resultCode != RESULT_OK || result.data == null) {
            callback?.onReceiveValue(null)
            return@registerForActivityResult
        }
        callback?.onReceiveValue(
            WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
        )
    }

    private val cameraPermissionForChooserLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val callback = pendingFileChooserCallback
        val params = pendingFileChooserParams
        pendingFileChooserCallback = null
        pendingFileChooserParams = null

        if (callback == null || params == null) return@registerForActivityResult
        launchFileChooser(callback, params, includeCamera = granted)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val userAuthCode = intent.getStringExtra(EXTRA_USER_AUTH_CODE)
        if (userAuthCode.isNullOrEmpty()) {
            finish()
            return
        }

        // Lets you inspect the WebView from desktop Chrome at chrome://inspect.
        WebView.setWebContentsDebuggingEnabled(true)

        setupWebView()
        webView.loadUrl("${BuildConfig.APRIL_BASE_URL}?userAuthCode=${Uri.encode(userAuthCode)}")

        onBackPressedDispatcher.addCallback(this) {
            if (webView.canGoBack()) webView.goBack() else finish()
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "AddJavascriptInterface")
    private fun setupWebView() {
        webView = WebView(this)
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            javaScriptCanOpenWindowsAutomatically = true
            loadWithOverviewMode = true
            useWideViewPort = true
            cacheMode = WebSettings.LOAD_NO_CACHE
            setSupportMultipleWindows(true)
        }

        // april calls window.aprilWeb.onApplicationExited(...) from inside the page.
        webView.addJavascriptInterface(AprilJSInterface(), "aprilWeb")

        webView.webViewClient = object : WebViewClient() {
            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                Log.e(TAG, "Load error ${error?.errorCode} ${error?.description} for ${request?.url}")
                super.onReceivedError(view, request, error)
            }

            override fun onReceivedHttpError(
                view: WebView?,
                request: WebResourceRequest?,
                errorResponse: WebResourceResponse?
            ) {
                Log.e(TAG, "HTTP ${errorResponse?.statusCode} for ${request?.url}")
                super.onReceivedHttpError(view, request, errorResponse)
            }
        }

        webView.webChromeClient = AprilChromeClient()

        // PDFs / octet-stream downloads: hand off to the system browser.
        webView.setDownloadListener { url, _, _, _, _ -> openExternally(url) }

        if (intent.getBooleanExtra(EXTRA_WRAP_CONTENT_REPRO, false)) {
            // Reproduces a partner layout bug: a wrap_content WebView inside a
            // ScrollView. Chromium forces the layout viewport height to 0 here,
            // so CSS `vh` resolves to 0 and april's dropdown list (max-height: 40vh)
            // collapses to a thin strip.
            setContentView(ScrollView(this).apply {
                addView(webView, ViewGroup.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            })
        } else if (intent.getBooleanExtra(EXTRA_PARTIAL_SCREEN, false)) {
            // WebView embedded in part of a native screen: a native panel on
            // top and the WebView in the remaining 75%. The WebView's height is
            // bounded (weight inside a match_parent parent), so CSS `vh` works.
            val padding = (16 * resources.displayMetrics.density).toInt()
            setContentView(LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                addView(TextView(this@AprilWebViewActivity).apply {
                    text = getString(R.string.host_app_panel)
                    gravity = Gravity.CENTER
                    setPadding(padding, padding, padding, padding)
                    setBackgroundColor(Color.LTGRAY)
                    setTextColor(Color.DKGRAY)
                }, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
                addView(webView, LinearLayout.LayoutParams(MATCH_PARENT, 0, 3f))
            })
        } else {
            setContentView(webView)
        }
    }

    private inner class AprilJSInterface {
        @JavascriptInterface
        fun onApplicationExited(data: String?) {
            runOnUiThread {
                Log.i(TAG, "onApplicationExited: $data")
                Toast.makeText(this@AprilWebViewActivity, R.string.april_exited, Toast.LENGTH_SHORT).show()
                finish()
            }
        }
    }

    private inner class AprilChromeClient : WebChromeClient() {
        // Link-outs (Terms, Privacy, IRS, ...) open in the device browser.
        override fun onCreateWindow(
            view: WebView?,
            isDialog: Boolean,
            isUserGesture: Boolean,
            resultMsg: Message?
        ): Boolean {
            val tempWebView = WebView(view!!.context)
            tempWebView.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?
                ): Boolean {
                    val url = request?.url ?: return false
                    openExternally(url.toString())
                    return true
                }
            }

            val transport = resultMsg?.obj as WebView.WebViewTransport
            transport.webView = tempWebView
            resultMsg.sendToTarget()
            return true
        }

        override fun onPermissionRequest(request: PermissionRequest?) {
            if (request == null) return

            val perms = mutableSetOf<String>()
            for (resource in request.resources) {
                when (resource) {
                    PermissionRequest.RESOURCE_VIDEO_CAPTURE -> perms.add(Manifest.permission.CAMERA)
                    PermissionRequest.RESOURCE_AUDIO_CAPTURE -> perms.add(Manifest.permission.RECORD_AUDIO)
                }
            }

            if (perms.isEmpty()) {
                request.grant(request.resources)
                return
            }

            pendingPermissionRequest = request
            permissionLauncher.launch(perms.toTypedArray())
        }

        override fun onShowFileChooser(
            webView: WebView?,
            filePathCallback: ValueCallback<Array<Uri>>?,
            fileChooserParams: FileChooserParams?
        ): Boolean {
            // Cancel any chooser still pending so the page doesn't hang.
            pathCallback?.onReceiveValue(null)
            pathCallback = null
            cameraOutputUri = null
            pendingFileChooserCallback = null
            pendingFileChooserParams = null

            if (filePathCallback == null) return false
            if (fileChooserParams == null) {
                filePathCallback.onReceiveValue(null)
                return false
            }

            val useCamera = fileChooserParams.isCaptureEnabled
            if (useCamera && !hasCameraPermission()) {
                pendingFileChooserCallback = filePathCallback
                pendingFileChooserParams = fileChooserParams
                cameraPermissionForChooserLauncher.launch(Manifest.permission.CAMERA)
                return true
            }

            launchFileChooser(filePathCallback, fileChooserParams, includeCamera = useCamera)
            return true
        }

        override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {
            consoleMessage?.let {
                Log.d(TAG, "console.${it.messageLevel()}: ${it.message()} (${it.sourceId()}:${it.lineNumber()})")
            }
            return super.onConsoleMessage(consoleMessage)
        }
    }

    private fun hasCameraPermission() =
        ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED

    private fun launchFileChooser(
        callback: ValueCallback<Array<Uri>>,
        params: WebChromeClient.FileChooserParams,
        includeCamera: Boolean
    ) {
        pathCallback = callback
        cameraOutputUri = null
        val mainIntent = params.createIntent()

        if (includeCamera && hasCameraPermission()) {
            // Own dialog rather than EXTRA_INITIAL_INTENTS: the system chooser
            // returns RESULT_CANCELED for "Take photo", losing the camera result.
            AlertDialog.Builder(this)
                .setTitle(R.string.select_file)
                .setItems(
                    arrayOf(getString(R.string.take_photo), getString(R.string.choose_from_library))
                ) { _, which ->
                    when (which) {
                        0 -> launchCameraIntent()
                        1 -> launchPickerIntent(mainIntent)
                    }
                }
                .setOnCancelListener {
                    callback.onReceiveValue(null)
                    pathCallback = null
                }
                .show()
        } else {
            launchPickerIntent(mainIntent)
        }
    }

    private fun launchCameraIntent() {
        try {
            val photoFile = File(cacheDir, "webview_photo_${System.currentTimeMillis()}.jpg")
            val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", photoFile)
            cameraOutputUri = uri
            takePictureLauncher.launch(uri)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to launch camera", e)
            pathCallback?.onReceiveValue(null)
            pathCallback = null
            cameraOutputUri = null
        }
    }

    private fun launchPickerIntent(mainIntent: Intent) {
        try {
            fileChooserLauncher.launch(Intent.createChooser(mainIntent, getString(R.string.select_file)))
        } catch (e: Exception) {
            Log.e(TAG, "Failed to show file chooser", e)
            pathCallback?.onReceiveValue(null)
            pathCallback = null
        }
    }

    private fun openExternally(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                addCategory(Intent.CATEGORY_BROWSABLE)
                flags = Intent.FLAG_ACTIVITY_NEW_TASK
            })
        } catch (e: Exception) {
            Log.e(TAG, "Could not open URL externally: $url", e)
        }
    }

    override fun onDestroy() {
        if (::webView.isInitialized) {
            webView.destroy()
        }
        super.onDestroy()
    }

    companion object {
        private const val TAG = "AprilWebView"
        private const val EXTRA_USER_AUTH_CODE = "userAuthCode"
        private const val EXTRA_WRAP_CONTENT_REPRO = "wrapContentRepro"
        private const val EXTRA_PARTIAL_SCREEN = "partialScreen"

        fun intent(
            context: Context,
            userAuthCode: String,
            wrapContentRepro: Boolean = false,
            partialScreen: Boolean = false,
        ) =
            Intent(context, AprilWebViewActivity::class.java)
                .putExtra(EXTRA_USER_AUTH_CODE, userAuthCode)
                .putExtra(EXTRA_WRAP_CONTENT_REPRO, wrapContentRepro)
                .putExtra(EXTRA_PARTIAL_SCREEN, partialScreen)
    }
}
