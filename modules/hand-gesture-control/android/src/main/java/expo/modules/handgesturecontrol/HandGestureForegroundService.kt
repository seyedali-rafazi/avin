package expo.modules.handgesturecontrol

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Matrix
import android.media.AudioManager
import android.os.Build
import android.os.SystemClock
import android.util.Log
import android.util.Size
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleService
import com.google.mediapipe.framework.image.BitmapImageBuilder
import com.google.mediapipe.tasks.core.BaseOptions
import com.google.mediapipe.tasks.core.Delegate
import com.google.mediapipe.tasks.vision.core.RunningMode
import com.google.mediapipe.tasks.vision.handlandmarker.HandLandmarker
import java.nio.ByteBuffer
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

internal object HandGestureServiceBridge {
  interface Listener {
    fun onGesture(gesture: DetectedGesture, volume: Double?, timestampMs: Long)
    fun onStateChange(status: String, handDetected: Boolean)
    fun onError(code: String, message: String)
  }

  @Volatile var listener: Listener? = null
  @Volatile var isRunning: Boolean = false
  @Volatile var handDetected: Boolean = false
  @Volatile var pendingStartCallback: ((Boolean) -> Unit)? = null

  fun completePendingStart(success: Boolean) {
    val cb = pendingStartCallback
    pendingStartCallback = null
    cb?.invoke(success)
  }
}

/**
 * Android Foreground Service (foregroundServiceType="camera") that binds CameraX
 * to its own LifecycleService owner so hand gesture tracking continues working
 * when the user switches to another app or the home screen.
 *
 * Automatically pauses camera capture while the screen is turned off to save
 * battery, and includes a persistent notification with a one-tap Stop action.
 */
class HandGestureForegroundService : LifecycleService() {
  private val classifier = HandGestureClassifier()

  @Volatile private var isTrackingActive = false
  @Volatile private var isScreenOff = false
  @Volatile private var usingFrontCamera = true
  @Volatile private var currentHandDetected = false
  @Volatile private var lastHandDetectedMs = 0L
  @Volatile private var lastAnalyzedMs = 0L
  @Volatile private var lastMpTimestampMs = 0L

  private val isProcessingFrame = AtomicBoolean(false)

  private var cameraProvider: ProcessCameraProvider? = null
  private var imageAnalysis: ImageAnalysis? = null
  private var handLandmarker: HandLandmarker? = null
  private var modelAssetBuffer: ByteBuffer? = null
  private var analyzerExecutor: ExecutorService? = null

  // Reusable frame buffers (zero per-frame Bitmap GC churn)
  private var rawBitmap: Bitmap? = null
  private var uprightBitmap: Bitmap? = null
  private var uprightCanvas: Canvas? = null
  private var packedRowBuffer: ByteBuffer? = null
  private var scratchRowBytes: ByteArray? = null
  private val transformMatrix = Matrix()

  private var screenReceiverRegistered = false
  private val screenStateReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
      when (intent?.action) {
        Intent.ACTION_SCREEN_OFF -> {
          isScreenOff = true
          unbindCameraOnMainThread()
          updateHandDetectedState(false)
          if (HandGestureServiceBridge.isRunning) {
            HandGestureServiceBridge.listener?.onStateChange("paused", false)
          }
        }
        Intent.ACTION_SCREEN_ON -> {
          isScreenOff = false
          if (HandGestureServiceBridge.isRunning && hasCameraPermission()) {
            bindCameraOnMainThread(
              onSuccess = {
                HandGestureServiceBridge.listener?.onStateChange("active", false)
              },
              onFailure = { message ->
                Log.w(TAG, "Failed to rebind camera after screen on: $message")
              }
            )
          }
        }
      }
    }
  }

  override fun onCreate() {
    super.onCreate()
    createNotificationChannel()
    registerScreenReceiver()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    super.onStartCommand(intent, flags, startId)

    if (intent?.action == ACTION_STOP) {
      stopServiceCleanly()
      return START_NOT_STICKY
    }

    if (!hasCameraPermission()) {
      HandGestureServiceBridge.listener?.onError(
        "PERMISSION_DENIED",
        "اجازه دسترسی به دوربین داده نشده است."
      )
      HandGestureServiceBridge.completePendingStart(false)
      stopSelf()
      return START_NOT_STICKY
    }

    try {
      val notification = buildNotification()
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        startForeground(
          NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
        )
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
    } catch (t: Throwable) {
      Log.e(TAG, "startForeground failed", t)
      HandGestureServiceBridge.listener?.onError(
        "FOREGROUND_SERVICE_FAILED",
        "امکان شروع سرویس پس‌زمینه دوربین وجود نداشت (${t.localizedMessage ?: t.javaClass.simpleName})."
      )
      HandGestureServiceBridge.completePendingStart(false)
      stopSelf()
      return START_NOT_STICKY
    }

    if (HandGestureServiceBridge.isRunning && isTrackingActive) {
      HandGestureServiceBridge.listener?.onStateChange("active", currentHandDetected)
      HandGestureServiceBridge.completePendingStart(true)
      return START_NOT_STICKY
    }

    HandGestureServiceBridge.isRunning = true
    HandGestureServiceBridge.listener?.onStateChange("starting", false)

    ensureExecutor().execute {
      val landmarkerReady = ensureHandLandmarker()
      if (!landmarkerReady || !HandGestureServiceBridge.isRunning) {
        HandGestureServiceBridge.isRunning = false
        HandGestureServiceBridge.listener?.onStateChange("error", false)
        HandGestureServiceBridge.completePendingStart(false)
        stopSelf()
        return@execute
      }

      bindCameraOnMainThread(
        onSuccess = {
          HandGestureServiceBridge.listener?.onStateChange("active", false)
          HandGestureServiceBridge.completePendingStart(true)
        },
        onFailure = { message ->
          HandGestureServiceBridge.isRunning = false
          HandGestureServiceBridge.listener?.onStateChange("error", false)
          HandGestureServiceBridge.listener?.onError("CAMERA_START_FAILED", message)
          HandGestureServiceBridge.completePendingStart(false)
          stopSelf()
        }
      )
    }

    return START_NOT_STICKY
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    super.onTaskRemoved(rootIntent)
    stopServiceCleanly()
  }

  override fun onDestroy() {
    unregisterScreenReceiver()
    val wasRunning = HandGestureServiceBridge.isRunning
    isTrackingActive = false
    HandGestureServiceBridge.isRunning = false
    HandGestureServiceBridge.handDetected = false
    HandGestureServiceBridge.completePendingStart(false)
    currentHandDetected = false
    unbindCameraImmediate()
    releaseNativeResources()
    if (wasRunning) {
      HandGestureServiceBridge.listener?.onStateChange("idle", false)
    }
    super.onDestroy()
  }

  private fun stopServiceCleanly() {
    HandGestureServiceBridge.isRunning = false
    HandGestureServiceBridge.handDetected = false
    HandGestureServiceBridge.completePendingStart(false)
    isTrackingActive = false
    currentHandDetected = false
    classifier.reset()
    unbindCameraOnMainThread()
    HandGestureServiceBridge.listener?.onStateChange("idle", false)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      stopForeground(STOP_FOREGROUND_REMOVE)
    } else {
      @Suppress("DEPRECATION")
      stopForeground(true)
    }
    stopSelf()
  }

  private fun registerScreenReceiver() {
    if (screenReceiverRegistered) return
    val filter = IntentFilter().apply {
      addAction(Intent.ACTION_SCREEN_OFF)
      addAction(Intent.ACTION_SCREEN_ON)
    }
    ContextCompat.registerReceiver(
      this,
      screenStateReceiver,
      filter,
      ContextCompat.RECEIVER_NOT_EXPORTED
    )
    screenReceiverRegistered = true
  }

  private fun unregisterScreenReceiver() {
    if (!screenReceiverRegistered) return
    try {
      unregisterReceiver(screenStateReceiver)
    } catch (_: Throwable) {
    }
    screenReceiverRegistered = false
  }

  private fun hasCameraPermission(): Boolean {
    return ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
      PackageManager.PERMISSION_GRANTED
  }

  private fun createNotificationChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = getSystemService(NotificationManager::class.java) ?: return
    val channel = NotificationChannel(
      CHANNEL_ID,
      "کنترل حرکتی با دست",
      NotificationManager.IMPORTANCE_LOW
    ).apply {
      description = "فعال ماندن کنترل پخش موسیقی با حرکت دست در پس‌زمینه"
      setShowBadge(false)
    }
    manager.createNotificationChannel(channel)
  }

  private fun buildNotification(): Notification {
    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
    val contentPendingIntent = launchIntent?.let {
      PendingIntent.getActivity(
        this,
        0,
        it,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
    }

    val stopIntent = Intent(this, HandGestureForegroundService::class.java).apply {
      action = ACTION_STOP
    }
    val stopPendingIntent = PendingIntent.getService(
      this,
      1,
      stopIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.ic_menu_camera)
      .setContentTitle("کنترل حرکتی آوین فعال است")
      .setContentText("راست/چپ: آهنگ • ☝️ بالا/پایین: صدا • ✋ کف دست: توقف/پخش")
      .setOngoing(true)
      .setSilent(true)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .addAction(0, "توقف", stopPendingIntent)

    if (contentPendingIntent != null) {
      builder.setContentIntent(contentPendingIntent)
    }
    return builder.build()
  }

  @Synchronized
  private fun ensureExecutor(): ExecutorService {
    val existing = analyzerExecutor
    if (existing != null && !existing.isShutdown) {
      return existing
    }
    return Executors.newSingleThreadExecutor { runnable ->
      Thread(runnable, "HandGestureAnalyzer").apply {
        priority = Thread.NORM_PRIORITY - 1
      }
    }.also { analyzerExecutor = it }
  }

  private fun loadModelAssetBuffer(): ByteBuffer {
    modelAssetBuffer?.let { existing ->
      existing.rewind()
      return existing
    }
    val bytes = assets.open(MODEL_ASSET_PATH).use { it.readBytes() }
    return ByteBuffer.allocateDirect(bytes.size).apply {
      put(bytes)
      rewind()
    }.also {
      modelAssetBuffer = it
    }
  }

  @Synchronized
  private fun ensureHandLandmarker(): Boolean {
    if (handLandmarker != null) return true

    val buffer = try {
      loadModelAssetBuffer()
    } catch (t: Throwable) {
      Log.e(TAG, "Failed to read $MODEL_ASSET_PATH from assets", t)
      HandGestureServiceBridge.listener?.onError(
        "MODEL_ASSET_MISSING",
        "فایل مدل تشخیص دست یافت نشد (${t.localizedMessage ?: t.javaClass.simpleName})."
      )
      return false
    }

    val delegates = listOf(Delegate.GPU, Delegate.CPU)
    var lastError: Throwable? = null

    for (delegate in delegates) {
      try {
        buffer.rewind()
        val baseOptions = BaseOptions.builder()
          .setModelAssetBuffer(buffer)
          .setDelegate(delegate)
          .build()

        val options = HandLandmarker.HandLandmarkerOptions.builder()
          .setBaseOptions(baseOptions)
          .setRunningMode(RunningMode.VIDEO)
          .setNumHands(1)
          .setMinHandDetectionConfidence(0.55f)
          .setMinHandPresenceConfidence(0.55f)
          .setMinTrackingConfidence(0.5f)
          .build()

        handLandmarker = HandLandmarker.createFromOptions(applicationContext, options)
        Log.i(TAG, "Initialized MediaPipe HandLandmarker with delegate=$delegate")
        return true
      } catch (t: Throwable) {
        lastError = t
        Log.w(TAG, "Failed to initialize HandLandmarker with $delegate", t)
      }
    }

    val rootCause = generateSequence(lastError) { it.cause }.lastOrNull()
    val detail = rootCause?.localizedMessage
      ?: lastError?.localizedMessage
      ?: rootCause?.javaClass?.simpleName
      ?: "خطای ناشناخته"

    HandGestureServiceBridge.listener?.onError(
      "MODEL_INIT_FAILED",
      "مدل تشخیص دست آماده نشد ($detail)."
    )
    return false
  }

  private fun bindCameraOnMainThread(
    onSuccess: () -> Unit,
    onFailure: (String) -> Unit
  ) {
    val mainExecutor = ContextCompat.getMainExecutor(this)
    val providerFuture = ProcessCameraProvider.getInstance(this)

    providerFuture.addListener({
      try {
        if (!HandGestureServiceBridge.isRunning) {
          onFailure("کنترل حرکتی متوقف شد.")
          return@addListener
        }

        val provider = providerFuture.get()
        cameraProvider = provider

        val resolutionSelector = ResolutionSelector.Builder()
          .setResolutionStrategy(
            ResolutionStrategy(
              Size(TARGET_ANALYSIS_WIDTH, TARGET_ANALYSIS_HEIGHT),
              ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER
            )
          )
          .build()

        val analysis = ImageAnalysis.Builder()
          .setResolutionSelector(resolutionSelector)
          .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_RGBA_8888)
          .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
          .build()

        val executor = ensureExecutor()
        analysis.setAnalyzer(executor) { imageProxy ->
          analyzeFrame(imageProxy)
        }

        val hasFront = provider.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA)
        usingFrontCamera = hasFront
        val selector = if (hasFront) {
          CameraSelector.DEFAULT_FRONT_CAMERA
        } else {
          CameraSelector.DEFAULT_BACK_CAMERA
        }

        provider.unbindAll()
        // Bind to this LifecycleService so CameraX stays active outside the app UI
        provider.bindToLifecycle(this, selector, analysis)
        imageAnalysis = analysis
        isTrackingActive = true
        lastAnalyzedMs = 0L
        classifier.reset()
        onSuccess()
      } catch (t: Throwable) {
        Log.e(TAG, "CameraX bind in service failed", t)
        onFailure("راه‌اندازی دوربین با خطا مواجه شد: ${t.localizedMessage ?: "نامشخص"}")
      }
    }, mainExecutor)
  }

  private fun unbindCameraOnMainThread() {
    isTrackingActive = false
    classifier.reset()
    val mainExecutor = ContextCompat.getMainExecutor(this)
    mainExecutor.execute {
      unbindCameraImmediate()
    }
  }

  private fun unbindCameraImmediate() {
    try {
      imageAnalysis?.clearAnalyzer()
      imageAnalysis = null
      cameraProvider?.unbindAll()
    } catch (t: Throwable) {
      Log.w(TAG, "Error stopping CameraX in service", t)
    }
  }

  private fun analyzeFrame(imageProxy: ImageProxy) {
    try {
      if (!isTrackingActive || !HandGestureServiceBridge.isRunning || isScreenOff) return

      val nowMs = SystemClock.uptimeMillis()

      // Adaptive FPS: ~3.5 FPS in standby, ~13 FPS while hand is active
      val isWarm = lastHandDetectedMs > 0L && (nowMs - lastHandDetectedMs) < ACTIVE_WINDOW_MS
      val minIntervalMs = if (isWarm) ACTIVE_FRAME_INTERVAL_MS else IDLE_FRAME_INTERVAL_MS
      if (nowMs - lastAnalyzedMs < minIntervalMs) {
        return
      }

      if (!isProcessingFrame.compareAndSet(false, true)) {
        return
      }

      try {
        lastAnalyzedMs = nowMs
        val landmarker = handLandmarker ?: return
        val upright = convertImageProxyToUprightMirroredBitmap(imageProxy) ?: return
        val mpImage = BitmapImageBuilder(upright).build()

        val ts = if (nowMs > lastMpTimestampMs) nowMs else lastMpTimestampMs + 1L
        lastMpTimestampMs = ts

        val result = landmarker.detectForVideo(mpImage, ts)
        val hands = result.landmarks()
        val hasHand = hands.isNotEmpty() && hands[0].size >= 21

        if (hasHand) {
          lastHandDetectedMs = nowMs
          updateHandDetectedState(true)
          val gesture = classifier.processLandmarks(hands[0], nowMs)
          if (gesture != null) {
            handleDetectedGesture(gesture, nowMs)
          }
        } else {
          updateHandDetectedState(false)
          classifier.onNoHand(nowMs)
        }
      } finally {
        isProcessingFrame.set(false)
      }
    } catch (t: Throwable) {
      Log.w(TAG, "Frame analysis skipped: ${t.message}")
    } finally {
      imageProxy.close()
    }
  }

  private fun convertImageProxyToUprightMirroredBitmap(imageProxy: ImageProxy): Bitmap? {
    val width = imageProxy.width
    val height = imageProxy.height
    if (width <= 0 || height <= 0) return null

    val plane = imageProxy.planes[0]
    val buffer = plane.buffer
    buffer.rewind()

    val pixelStride = plane.pixelStride
    val rowStride = plane.rowStride
    val expectedRowBytes = width * pixelStride

    val srcBitmap = ensureRawBitmap(width, height)
    if (rowStride == expectedRowBytes) {
      srcBitmap.copyPixelsFromBuffer(buffer)
    } else {
      val packed = ensurePackedBuffer(expectedRowBytes * height)
      packed.clear()
      val rowBytes = ensureScratchRowBytes(expectedRowBytes)
      for (row in 0 until height) {
        buffer.position(row * rowStride)
        buffer.get(rowBytes, 0, expectedRowBytes)
        packed.put(rowBytes, 0, expectedRowBytes)
      }
      packed.rewind()
      srcBitmap.copyPixelsFromBuffer(packed)
    }

    val rotationDegrees = imageProxy.imageInfo.rotationDegrees
    val rotatedWidth = if (rotationDegrees == 90 || rotationDegrees == 270) height else width
    val rotatedHeight = if (rotationDegrees == 90 || rotationDegrees == 270) width else height

    val dstBitmap = ensureUprightBitmap(rotatedWidth, rotatedHeight)
    val canvas = uprightCanvas ?: return null

    transformMatrix.reset()
    transformMatrix.postTranslate(-width / 2f, -height / 2f)
    if (rotationDegrees != 0) {
      transformMatrix.postRotate(rotationDegrees.toFloat())
    }
    if (usingFrontCamera) {
      transformMatrix.postScale(-1f, 1f)
    }
    transformMatrix.postTranslate(rotatedWidth / 2f, rotatedHeight / 2f)

    canvas.drawBitmap(srcBitmap, transformMatrix, null)
    return dstBitmap
  }

  private fun ensureRawBitmap(width: Int, height: Int): Bitmap {
    val existing = rawBitmap
    if (existing != null && !existing.isRecycled && existing.width == width && existing.height == height) {
      return existing
    }
    existing?.recycle()
    return Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).also {
      rawBitmap = it
    }
  }

  private fun ensureUprightBitmap(width: Int, height: Int): Bitmap {
    val existing = uprightBitmap
    if (existing != null && !existing.isRecycled && existing.width == width && existing.height == height) {
      return existing
    }
    existing?.recycle()
    return Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).also {
      uprightBitmap = it
      uprightCanvas = Canvas(it)
    }
  }

  private fun ensurePackedBuffer(capacity: Int): ByteBuffer {
    val existing = packedRowBuffer
    if (existing != null && existing.capacity() >= capacity) {
      return existing
    }
    return ByteBuffer.allocateDirect(capacity).also {
      packedRowBuffer = it
    }
  }

  private fun ensureScratchRowBytes(size: Int): ByteArray {
    val existing = scratchRowBytes
    if (existing != null && existing.size >= size) {
      return existing
    }
    return ByteArray(size).also {
      scratchRowBytes = it
    }
  }

  private fun handleDetectedGesture(gesture: DetectedGesture, nowMs: Long) {
    val normalizedVolume = if (
      gesture == DetectedGesture.VOLUME_UP || gesture == DetectedGesture.VOLUME_DOWN
    ) {
      adjustSystemMediaVolume(raise = gesture == DetectedGesture.VOLUME_UP)
    } else {
      null
    }

    HandGestureServiceBridge.listener?.onGesture(gesture, normalizedVolume, nowMs)
  }

  private fun adjustSystemMediaVolume(raise: Boolean): Double? {
    return try {
      val audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        ?: return null
      val direction = if (raise) AudioManager.ADJUST_RAISE else AudioManager.ADJUST_LOWER
      audioManager.adjustStreamVolume(
        AudioManager.STREAM_MUSIC,
        direction,
        AudioManager.FLAG_SHOW_UI
      )
      val current = audioManager.getStreamVolume(AudioManager.STREAM_MUSIC)
      val max = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
      current.toDouble() / max.toDouble()
    } catch (t: Throwable) {
      Log.w(TAG, "Failed to adjust system volume", t)
      null
    }
  }

  private fun updateHandDetectedState(detected: Boolean) {
    if (currentHandDetected == detected) return
    currentHandDetected = detected
    HandGestureServiceBridge.handDetected = detected
    HandGestureServiceBridge.listener?.onStateChange(
      if (isTrackingActive) "active" else "idle",
      detected
    )
  }

  @Synchronized
  private fun releaseNativeResources() {
    val executor = analyzerExecutor
    analyzerExecutor = null

    val cleanup = Runnable {
      try {
        handLandmarker?.close()
      } catch (_: Throwable) {
      }
      handLandmarker = null
      modelAssetBuffer = null

      rawBitmap?.recycle()
      rawBitmap = null
      uprightBitmap?.recycle()
      uprightBitmap = null
      uprightCanvas = null
      packedRowBuffer = null
      scratchRowBytes = null
    }

    if (executor != null && !executor.isShutdown) {
      executor.execute(cleanup)
      executor.shutdown()
    } else {
      cleanup.run()
    }
  }

  companion object {
    private const val TAG = "HandGestureService"
    private const val MODEL_ASSET_PATH = "hand_landmarker.task"
    private const val CHANNEL_ID = "avin_hand_gesture_channel"
    private const val NOTIFICATION_ID = 4401

    private const val ACTION_START = "expo.modules.handgesturecontrol.action.START"
    private const val ACTION_STOP = "expo.modules.handgesturecontrol.action.STOP"

    private const val TARGET_ANALYSIS_WIDTH = 320
    private const val TARGET_ANALYSIS_HEIGHT = 240

    private const val IDLE_FRAME_INTERVAL_MS = 280L    // ~3.5 FPS standby
    private const val ACTIVE_FRAME_INTERVAL_MS = 75L   // ~13 FPS active tracking
    private const val ACTIVE_WINDOW_MS = 4500L

    fun start(context: Context) {
      val intent = Intent(context, HandGestureForegroundService::class.java).apply {
        action = ACTION_START
      }
      ContextCompat.startForegroundService(context, intent)
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, HandGestureForegroundService::class.java))
    }
  }
}
