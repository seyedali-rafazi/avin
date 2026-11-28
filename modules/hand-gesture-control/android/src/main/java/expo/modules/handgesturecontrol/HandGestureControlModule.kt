package expo.modules.handgesturecontrol

import android.Manifest
import android.content.pm.PackageManager
import android.util.Log
import android.view.WindowManager
import androidx.core.content.ContextCompat
import expo.modules.interfaces.permissions.Permissions
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class HandGestureControlModule : Module() {
  private val serviceListener = object : HandGestureServiceBridge.Listener {
    override fun onGesture(gesture: DetectedGesture, volume: Double?, timestampMs: Long) {
      val payload = mutableMapOf<String, Any?>(
        "gesture" to gesture.eventName,
        "timestamp" to timestampMs
      )
      if (volume != null) {
        payload["volume"] = volume
      }
      try {
        sendEvent("onGesture", payload)
      } catch (_: Throwable) {
      }
    }

    override fun onStateChange(status: String, handDetected: Boolean) {
      if (status == "idle" || status == "error") {
        setKeepScreenOn(false)
      }
      emitState(status, handDetected)
    }

    override fun onError(code: String, message: String) {
      emitError(code, message)
    }
  }

  override fun definition() = ModuleDefinition {
    Name("HandGestureControl")

    Events("onGesture", "onStateChange", "onError")

    OnCreate {
      HandGestureServiceBridge.listener = serviceListener
    }

    Function("isSupported") {
      val ctx = appContext.reactContext ?: return@Function false
      val pm = ctx.packageManager
      pm.hasSystemFeature(PackageManager.FEATURE_CAMERA_FRONT) ||
        pm.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
    }

    AsyncFunction("getPermissionStatusAsync") { promise: Promise ->
      Permissions.getPermissionsWithPermissionsManager(
        appContext.permissions,
        promise,
        Manifest.permission.CAMERA
      )
    }

    AsyncFunction("requestPermissionAsync") { promise: Promise ->
      Permissions.askForPermissionsWithPermissionsManager(
        appContext.permissions,
        promise,
        Manifest.permission.CAMERA
      )
    }

    AsyncFunction("startAsync") { promise: Promise ->
      val ctx = appContext.reactContext
      if (ctx == null) {
        emitError("NO_CONTEXT", "محیط اندروید در دسترس نیست.")
        promise.resolve(false)
        return@AsyncFunction
      }

      if (!hasCameraPermission()) {
        emitError("PERMISSION_DENIED", "اجازه دسترسی به دوربین داده نشده است.")
        promise.resolve(false)
        return@AsyncFunction
      }

      HandGestureServiceBridge.listener = serviceListener
      HandGestureServiceBridge.completePendingStart(false)
      HandGestureServiceBridge.pendingStartCallback = { success ->
        setKeepScreenOn(success)
        promise.resolve(success)
      }

      try {
        HandGestureForegroundService.start(ctx)
      } catch (t: Throwable) {
        Log.e(TAG, "Failed to start HandGestureForegroundService", t)
        HandGestureServiceBridge.pendingStartCallback = null
        setKeepScreenOn(false)
        emitState("error", false)
        emitError(
          "SERVICE_START_FAILED",
          "راه‌اندازی سرویس کنترل حرکتی با خطا مواجه شد (${t.localizedMessage ?: t.javaClass.simpleName})."
        )
        promise.resolve(false)
      }
    }

    AsyncFunction("stopAsync") { promise: Promise ->
      HandGestureServiceBridge.completePendingStart(false)
      val ctx = appContext.reactContext
      if (ctx != null) {
        HandGestureForegroundService.stop(ctx)
      }
      setKeepScreenOn(false)
      emitState("idle", false)
      promise.resolve(null)
    }

    OnActivityEntersBackground {
      // Keep the camera foreground service running outside the app; only release keep-screen-on
      setKeepScreenOn(false)
    }

    OnActivityEntersForeground {
      if (HandGestureServiceBridge.isRunning) {
        setKeepScreenOn(true)
        emitState("active", HandGestureServiceBridge.handDetected)
      }
    }

    OnDestroy {
      HandGestureServiceBridge.completePendingStart(false)
      if (HandGestureServiceBridge.listener === serviceListener) {
        HandGestureServiceBridge.listener = null
      }
      setKeepScreenOn(false)
      val ctx = appContext.reactContext
      if (ctx != null && HandGestureServiceBridge.isRunning) {
        HandGestureForegroundService.stop(ctx)
      }
    }
  }

  private fun hasCameraPermission(): Boolean {
    val ctx = appContext.reactContext ?: return false
    return ContextCompat.checkSelfPermission(ctx, Manifest.permission.CAMERA) ==
      PackageManager.PERMISSION_GRANTED
  }

  private fun setKeepScreenOn(keepOn: Boolean) {
    val activity = appContext.currentActivity ?: return
    activity.runOnUiThread {
      try {
        if (keepOn) {
          activity.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
          activity.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
      } catch (t: Throwable) {
        Log.w(TAG, "Unable to toggle keep-screen-on flag", t)
      }
    }
  }

  private fun emitState(status: String, handDetected: Boolean) {
    try {
      sendEvent(
        "onStateChange",
        mapOf(
          "status" to status,
          "handDetected" to handDetected
        )
      )
    } catch (_: Throwable) {
    }
  }

  private fun emitError(code: String, message: String) {
    try {
      sendEvent(
        "onError",
        mapOf(
          "code" to code,
          "message" to message
        )
      )
    } catch (_: Throwable) {
    }
  }

  companion object {
    private const val TAG = "HandGestureControl"
  }
}
