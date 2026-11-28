package expo.modules.handgesturecontrol

import com.google.mediapipe.tasks.components.containers.NormalizedLandmark
import kotlin.math.abs
import kotlin.math.hypot

enum class DetectedGesture(val eventName: String) {
  NEXT("next"),
  PREVIOUS("previous"),
  VOLUME_UP("volume_up"),
  VOLUME_DOWN("volume_down"),
  TOGGLE_PLAY("toggle_play"),
}

/**
 * High-precision, posture-separated hand gesture state machine for upright
 * mirrored MediaPipe hand landmarks (x: 0 left -> 1 right, y: 0 top -> 1 bottom).
 *
 * Gestures:
 * - Horizontal Swipe Right / Left -> NEXT / PREVIOUS
 * - Vertical Move with Volume Posture (1-2 fingers pointing or fist, NEVER open palm)
 *   -> VOLUME_UP / VOLUME_DOWN
 * - Steady Open Palm (5 fingers open, ~380ms hold) -> TOGGLE_PLAY
 *
 * Anti-false-positive safeguards:
 * - EMA low-pass smoothing on palm anchor to reject frame jitter
 * - Palm-size normalization (consistent across hand distances; ignores tiny distant hands)
 * - Entry warmup (260ms) so raising a hand into frame never fires volume_up
 * - Edge deadzone so dropping a hand out the bottom never fires volume_down
 * - Post-palm exit lock (1000ms) so lowering the hand after Pause/Play never changes volume
 * - Posture separation + 140ms volume posture settle time so Open Palm never triggers volume
 */
internal class HandGestureClassifier {
  private data class AnchorSample(val x: Float, val y: Float, val timestampMs: Long)

  private val history = ArrayDeque<AnchorSample>(16)

  private var smoothX: Float = Float.NaN
  private var smoothY: Float = Float.NaN

  private var handEnteredMs: Long = 0L
  private var lastSeenHandMs: Long = 0L
  private var lastSwipeMs: Long = 0L
  private var lastVolumeMs: Long = 0L
  private var lastPalmTriggerMs: Long = 0L

  private var volumePostureSinceMs: Long = 0L
  private var verticalAnchorX: Float = Float.NaN
  private var verticalAnchorY: Float = Float.NaN

  private var palmHoldStartMs: Long = 0L
  private var palmAnchorX: Float = Float.NaN
  private var palmAnchorY: Float = Float.NaN
  private var palmLatched: Boolean = false
  private var palmReleasedSinceMs: Long = 0L

  fun reset() {
    history.clear()
    smoothX = Float.NaN
    smoothY = Float.NaN
    handEnteredMs = 0L
    lastSeenHandMs = 0L
    lastSwipeMs = 0L
    lastVolumeMs = 0L
    lastPalmTriggerMs = 0L
    volumePostureSinceMs = 0L
    verticalAnchorX = Float.NaN
    verticalAnchorY = Float.NaN
    palmHoldStartMs = 0L
    palmAnchorX = Float.NaN
    palmAnchorY = Float.NaN
    palmLatched = false
    palmReleasedSinceMs = 0L
  }

  fun onNoHand(nowMs: Long) {
    if (lastSeenHandMs > 0L && nowMs - lastSeenHandMs >= HAND_LOST_RESET_MS) {
      resetTransientTracking()
      handEnteredMs = 0L
    }
  }

  private fun resetTransientTracking() {
    history.clear()
    smoothX = Float.NaN
    smoothY = Float.NaN
    volumePostureSinceMs = 0L
    verticalAnchorX = Float.NaN
    verticalAnchorY = Float.NaN
    palmHoldStartMs = 0L
    palmAnchorX = Float.NaN
    palmAnchorY = Float.NaN
    palmLatched = false
    palmReleasedSinceMs = 0L
  }

  fun processLandmarks(landmarks: List<NormalizedLandmark>, nowMs: Long): DetectedGesture? {
    if (landmarks.size < 21) {
      onNoHand(nowMs)
      return null
    }

    val wrist = landmarks[0]
    val indexMcp = landmarks[5]
    val middleMcp = landmarks[9]
    val pinkyMcp = landmarks[17]

    // Reject distant/tiny background hands and normalize motion thresholds to hand scale
    val palmSize = dist(wrist, middleMcp)
    if (palmSize < MIN_PALM_SIZE) {
      onNoHand(nowMs)
      return null
    }
    val distanceScale = (palmSize / REFERENCE_PALM_SIZE).coerceIn(0.75f, 1.35f)

    // Detect fresh hand entry after absence so lifting hand into frame doesn't misfire
    val isFreshEntry = lastSeenHandMs == 0L || (nowMs - lastSeenHandMs >= HAND_LOST_RESET_MS)
    if (isFreshEntry) {
      resetTransientTracking()
      handEnteredMs = nowMs
    }
    lastSeenHandMs = nowMs

    // Stable palm center anchor with EMA low-pass filter
    val rawX = (wrist.x() + indexMcp.x() + middleMcp.x() + pinkyMcp.x()) * 0.25f
    val rawY = (wrist.y() + indexMcp.y() + middleMcp.y() + pinkyMcp.y()) * 0.25f
    if (smoothX.isNaN() || smoothY.isNaN()) {
      smoothX = rawX
      smoothY = rawY
    } else {
      smoothX += EMA_ALPHA * (rawX - smoothX)
      smoothY += EMA_ALPHA * (rawY - smoothY)
    }

    val inEntryWarmup = (nowMs - handEnteredMs) < ENTRY_WARMUP_MS
    val inPostPalmLock = lastPalmTriggerMs > 0L && (nowMs - lastPalmTriggerMs) < POST_PALM_LOCK_MS

    // Only accumulate swipe history once initial entry settles and post-palm lock is clear
    if (!inPostPalmLock && (nowMs - handEnteredMs) >= SWIPE_ENTRY_SETTLE_MS) {
      history.addLast(AnchorSample(smoothX, smoothY, nowMs))
      while (history.isNotEmpty() && nowMs - history.first().timestampMs > SWIPE_WINDOW_MS) {
        history.removeFirst()
      }
    } else {
      history.clear()
    }

    val extendedCount = countExtendedMainFingers(landmarks)
    val openPalm = extendedCount == 4 && isThumbOpen(landmarks) && isHandUpright(landmarks)
    val isVolumePosture = !openPalm && extendedCount <= 2

    // 1. Horizontal Swipe (Right -> Next, Left -> Previous)
    if (!inPostPalmLock && nowMs - lastSwipeMs >= SWIPE_COOLDOWN_MS) {
      val swipe = detectHorizontalSwipe(smoothX, smoothY, nowMs, distanceScale)
      if (swipe != null) {
        lastSwipeMs = nowMs
        lastVolumeMs = nowMs
        history.clear()
        volumePostureSinceMs = 0L
        verticalAnchorX = smoothX
        verticalAnchorY = smoothY
        palmHoldStartMs = 0L
        return swipe
      }
    }

    // 2. Vertical Volume (ONLY in pointing/fist posture, NEVER while Open Palm is shown)
    val insideActiveBox =
      smoothY in ACTIVE_MIN_Y..ACTIVE_MAX_Y && smoothX in ACTIVE_MIN_X..ACTIVE_MAX_X

    if (!isVolumePosture || inEntryWarmup || inPostPalmLock || !insideActiveBox) {
      volumePostureSinceMs = 0L
      verticalAnchorX = smoothX
      verticalAnchorY = smoothY
    } else {
      if (volumePostureSinceMs == 0L) {
        volumePostureSinceMs = nowMs
        verticalAnchorX = smoothX
        verticalAnchorY = smoothY
      } else if (
        nowMs - volumePostureSinceMs >= VOLUME_POSTURE_SETTLE_MS &&
        nowMs - lastVolumeMs >= VOLUME_COOLDOWN_MS &&
        nowMs - lastSwipeMs >= POST_SWIPE_GUARD_MS
      ) {
        val dx = smoothX - verticalAnchorX
        val dy = smoothY - verticalAnchorY
        val volumeStep = BASE_VOLUME_STEP * distanceScale

        if (abs(dy) >= volumeStep && abs(dy) >= abs(dx) * VERTICAL_AXIS_RATIO) {
          lastVolumeMs = nowMs
          verticalAnchorX = smoothX
          verticalAnchorY = smoothY
          palmHoldStartMs = 0L
          return if (dy < 0f) DetectedGesture.VOLUME_UP else DetectedGesture.VOLUME_DOWN
        }

        // Gently follow horizontal drift so side movement doesn't accumulate vertical error
        if (abs(dx) > volumeStep * 1.3f && abs(dx) > abs(dy) * 1.4f) {
          verticalAnchorX = smoothX
          verticalAnchorY = smoothY
        }
      }
    }

    // 3. Steady Open Palm Hold -> Pause / Play
    if (!openPalm) {
      palmHoldStartMs = 0L
      palmAnchorX = Float.NaN
      palmAnchorY = Float.NaN
      if (palmLatched) {
        if (palmReleasedSinceMs == 0L) {
          palmReleasedSinceMs = nowMs
        } else if (nowMs - palmReleasedSinceMs >= PALM_RELEASE_MS) {
          palmLatched = false
          palmReleasedSinceMs = 0L
        }
      }
      return null
    }

    palmReleasedSinceMs = 0L
    if (
      palmLatched ||
      nowMs - lastSwipeMs < POST_SWIPE_GUARD_MS ||
      nowMs - lastVolumeMs < POST_VOLUME_PALM_GUARD_MS
    ) {
      palmHoldStartMs = 0L
      return null
    }

    if (palmHoldStartMs == 0L || palmAnchorX.isNaN()) {
      palmHoldStartMs = nowMs
      palmAnchorX = smoothX
      palmAnchorY = smoothY
      return null
    }

    val drift = hypot(
      (smoothX - palmAnchorX).toDouble(),
      (smoothY - palmAnchorY).toDouble()
    ).toFloat()
    val maxPalmDrift = BASE_PALM_MAX_DRIFT * distanceScale
    if (drift > maxPalmDrift) {
      // Hand is still settling into place
      palmHoldStartMs = nowMs
      palmAnchorX = smoothX
      palmAnchorY = smoothY
      return null
    }

    if (nowMs - palmHoldStartMs >= PALM_HOLD_MS && nowMs - lastPalmTriggerMs >= PALM_COOLDOWN_MS) {
      lastPalmTriggerMs = nowMs
      palmLatched = true
      palmHoldStartMs = 0L
      history.clear()
      volumePostureSinceMs = 0L
      verticalAnchorX = smoothX
      verticalAnchorY = smoothY
      return DetectedGesture.TOGGLE_PLAY
    }

    return null
  }

  private fun detectHorizontalSwipe(
    currentX: Float,
    currentY: Float,
    nowMs: Long,
    distanceScale: Float
  ): DetectedGesture? {
    val threshold = BASE_SWIPE_THRESHOLD * distanceScale
    for (sample in history) {
      val dt = nowMs - sample.timestampMs
      if (dt < MIN_SWIPE_DURATION_MS) continue
      val dx = currentX - sample.x
      val dy = currentY - sample.y
      if (abs(dx) >= threshold && abs(dx) >= abs(dy) * HORIZONTAL_AXIS_RATIO) {
        return if (dx > 0f) DetectedGesture.NEXT else DetectedGesture.PREVIOUS
      }
    }
    return null
  }

  private fun countExtendedMainFingers(landmarks: List<NormalizedLandmark>): Int {
    val wrist = landmarks[0]
    var count = 0
    if (isFingerExtended(wrist, landmarks[5], landmarks[6], landmarks[8])) count++
    if (isFingerExtended(wrist, landmarks[9], landmarks[10], landmarks[12])) count++
    if (isFingerExtended(wrist, landmarks[13], landmarks[14], landmarks[16])) count++
    if (isFingerExtended(wrist, landmarks[17], landmarks[18], landmarks[20])) count++
    return count
  }

  private fun isFingerExtended(
    wrist: NormalizedLandmark,
    mcp: NormalizedLandmark,
    pip: NormalizedLandmark,
    tip: NormalizedLandmark
  ): Boolean {
    val tipDist = dist(tip, wrist)
    val pipDist = dist(pip, wrist)
    val mcpDist = dist(mcp, wrist)
    return tipDist > pipDist * 1.12f && tipDist > mcpDist * 1.40f
  }

  private fun isThumbOpen(landmarks: List<NormalizedLandmark>): Boolean {
    val thumbTip = landmarks[4]
    val thumbIp = landmarks[3]
    val pinkyMcp = landmarks[17]
    return dist(thumbTip, pinkyMcp) > dist(thumbIp, pinkyMcp) * 1.05f
  }

  private fun isHandUpright(landmarks: List<NormalizedLandmark>): Boolean {
    val wrist = landmarks[0]
    val middleTip = landmarks[12]
    return middleTip.y() < wrist.y() - 0.05f
  }

  private fun dist(a: NormalizedLandmark, b: NormalizedLandmark): Float {
    return hypot((a.x() - b.x()).toDouble(), (a.y() - b.y()).toDouble()).toFloat()
  }

  companion object {
    private const val MIN_PALM_SIZE = 0.075f
    private const val REFERENCE_PALM_SIZE = 0.18f
    private const val EMA_ALPHA = 0.45f

    private const val HAND_LOST_RESET_MS = 260L
    private const val ENTRY_WARMUP_MS = 260L
    private const val SWIPE_ENTRY_SETTLE_MS = 100L

    private const val ACTIVE_MIN_X = 0.08f
    private const val ACTIVE_MAX_X = 0.92f
    private const val ACTIVE_MIN_Y = 0.10f
    private const val ACTIVE_MAX_Y = 0.85f

    private const val SWIPE_WINDOW_MS = 420L
    private const val MIN_SWIPE_DURATION_MS = 70L
    private const val BASE_SWIPE_THRESHOLD = 0.21f
    private const val HORIZONTAL_AXIS_RATIO = 1.75f
    private const val SWIPE_COOLDOWN_MS = 850L
    private const val POST_SWIPE_GUARD_MS = 480L

    private const val VOLUME_POSTURE_SETTLE_MS = 140L
    private const val BASE_VOLUME_STEP = 0.11f
    private const val VERTICAL_AXIS_RATIO = 1.65f
    private const val VOLUME_COOLDOWN_MS = 250L
    private const val POST_VOLUME_PALM_GUARD_MS = 420L

    private const val PALM_HOLD_MS = 380L
    private const val BASE_PALM_MAX_DRIFT = 0.06f
    private const val PALM_COOLDOWN_MS = 1000L
    private const val PALM_RELEASE_MS = 260L
    private const val POST_PALM_LOCK_MS = 1000L
  }
}
