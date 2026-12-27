import { FilesetResolver, HandLandmarker } from '/mp/vision_bundle.mjs';

const videoEl = document.getElementById('video');
const canvasEl = document.getElementById('overlay');
const ctx = canvasEl.getContext('2d');
const cameraSelect = document.getElementById('camera-select');
const refreshBtn = document.getElementById('refresh-btn');
const statusText = document.getElementById('status-text');
const gestureBadge = document.getElementById('gesture-badge');

const LOOP_INTERVAL_MS = 66; // ~15 FPS (lightweight on CPU)
const PINCH_ON_THRESHOLD = 0.38;
const PINCH_OFF_THRESHOLD = 0.55;
const PINCH_FRAMES_NEEDED = 2;
const HAND_LOST_GRACE_MS = 280;

const SWIPE_WINDOW_MS = 260;
const SWIPE_MIN_DISTANCE = 0.22;
const SWIPE_MIN_SPEED = 1.3; // frame widths per second
const SWIPE_COOLDOWN_MS = 1100;

const WAVE_WINDOW_MS = 1000;
const WAVE_MIN_LEG = 0.045;
const WAVE_REVERSALS_NEEDED = 3;
const WAVE_COOLDOWN_MS = 1800;

const PEACE_FRAMES_NEEDED = 4;
const PEACE_COOLDOWN_MS = 3500;

// Landmark pairs for drawing a clean hand skeleton in the preview window
const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],       // thumb
  [0, 5], [5, 6], [6, 7], [7, 8],       // index
  [5, 9], [9, 10], [10, 11], [11, 12],  // middle
  [9, 13], [13, 14], [14, 15], [15, 16],// ring
  [13, 17], [17, 18], [18, 19], [19, 20],// pinky
  [0, 17],
];

let handLandmarker = null;
let mediaStream = null;
let selectedDeviceId = '';
let trackingEnabled = true;
let previewVisible = false;
let loopTimer = null;
let retryTimer = null;
let lastVideoTime = -1;

// Tracking & gesture state
let smoothX = 0.5;
let smoothY = 0.5;
let hasSmoothPos = false;
let lastHandSeenAt = 0;

let isPinching = false;
let pinchHoldFrames = 0;

let positionHistory = []; // { x, y, t }
let waveExtremum = null;
let waveDir = 0; // -1 left, +1 right
let waveReversals = []; // timestamps of direction reversals

let lastSwipeAt = 0;
let lastWaveAt = 0;
let peaceHoldFrames = 0;
let lastPeaceAt = 0;
let badgeTimer = null;

function setStatus(text) {
  statusText.textContent = text;
  window.trackerAPI.sendStatus(text);
}

function showBadge(label, durationMs = 1200) {
  gestureBadge.textContent = label;
  if (badgeTimer) clearTimeout(badgeTimer);
  if (durationMs > 0) {
    badgeTimer = setTimeout(() => {
      if (gestureBadge.textContent === label) {
        gestureBadge.textContent = '';
      }
    }, durationMs);
  }
}

function resetGestureState() {
  positionHistory = [];
  waveExtremum = null;
  waveDir = 0;
  waveReversals = [];
  pinchHoldFrames = 0;
  peaceHoldFrames = 0;
  if (isPinching) {
    isPinching = false;
    window.trackerAPI.sendHandData({ visible: false, pinching: false });
  }
  hasSmoothPos = false;
}

function clearCanvas() {
  ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
}

function drawHandOverlay(landmarks, pinching) {
  if (!previewVisible) return;
  clearCanvas();

  const w = canvasEl.width;
  const h = canvasEl.height;

  // Draw mirrored skeleton lines
  ctx.lineWidth = 2;
  ctx.strokeStyle = pinching ? '#ffd166' : '#7ae582';
  ctx.beginPath();
  for (const [a, b] of HAND_CONNECTIONS) {
    const p1 = landmarks[a];
    const p2 = landmarks[b];
    ctx.moveTo((1 - p1.x) * w, p1.y * h);
    ctx.lineTo((1 - p2.x) * w, p2.y * h);
  }
  ctx.stroke();

  // Draw landmarks
  for (let i = 0; i < landmarks.length; i++) {
    const p = landmarks[i];
    const isPinchPoint = i === 4 || i === 8;
    ctx.fillStyle = isPinchPoint && pinching ? '#ff6b6b' : '#ffffff';
    ctx.beginPath();
    ctx.arc((1 - p.x) * w, p.y * h, isPinchPoint ? 4.5 : 2.5, 0, Math.PI * 2);
    ctx.fill();
  }
}

async function initModel() {
  if (handLandmarker) return true;
  setStatus('Loading MediaPipe (CPU mode)...');
  try {
    const vision = await FilesetResolver.forVisionTasks('/mp/wasm');
    handLandmarker = await HandLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: '/models/hand_landmarker.task',
        delegate: 'CPU',
      },
      runningMode: 'VIDEO',
      numHands: 1,
      minHandDetectionConfidence: 0.55,
      minHandPresenceConfidence: 0.55,
      minTrackingConfidence: 0.5,
    });
    return true;
  } catch (err) {
    console.error('Failed to initialize MediaPipe:', err);
    setStatus(`Model error: ${err.message || err}`);
    return false;
  }
}

async function listCameras() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cameras = devices.filter((d) => d.kind === 'videoinput');

    const prev = selectedDeviceId;
    cameraSelect.innerHTML = '';

    if (cameras.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No camera detected';
      cameraSelect.appendChild(opt);
      selectedDeviceId = '';
      return cameras;
    }

    for (let i = 0; i < cameras.length; i++) {
      const cam = cameras[i];
      const opt = document.createElement('option');
      opt.value = cam.deviceId;
      opt.textContent = cam.label || `Camera ${i + 1}`;
      cameraSelect.appendChild(opt);
    }

    const stillExists = cameras.some((c) => c.deviceId === prev);
    if (stillExists) {
      selectedDeviceId = prev;
    } else {
      // Automatically prefer DroidCam when available
      const droid = cameras.find((c) => /droidcam/i.test(c.label));
      selectedDeviceId = droid ? droid.deviceId : cameras[0].deviceId;
    }
    cameraSelect.value = selectedDeviceId;
    return cameras;
  } catch (err) {
    console.error('enumerateDevices failed:', err);
    return [];
  }
}

function stopCamera() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (loopTimer) {
    clearTimeout(loopTimer);
    loopTimer = null;
  }
  if (mediaStream) {
    for (const track of mediaStream.getTracks()) {
      track.stop();
    }
    mediaStream = null;
  }
  videoEl.srcObject = null;
  lastVideoTime = -1;
  resetGestureState();
  clearCanvas();
}

function scheduleRetry() {
  if (retryTimer || !trackingEnabled) return;
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    if (trackingEnabled && !mediaStream) {
      await startTracking();
    }
  }, 3000);
}

async function startCamera() {
  stopCamera();

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setStatus('Camera API unavailable');
    return false;
  }

  await listCameras();

  const videoConstraints = {
    width: { ideal: 320 },
    height: { ideal: 240 },
    frameRate: { ideal: 15, max: 20 },
  };
  if (selectedDeviceId) {
    videoConstraints.deviceId = { exact: selectedDeviceId };
  }

  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      video: videoConstraints,
      audio: false,
    });
    videoEl.srcObject = mediaStream;
    await videoEl.play();

    // Refresh labels once camera permission is granted
    await listCameras();

    const tracks = mediaStream.getVideoTracks();
    const camName = tracks[0]?.label || 'Camera';
    tracks[0]?.addEventListener('ended', () => {
      setStatus('Camera disconnected — retrying...');
      stopCamera();
      scheduleRetry();
    });

    setStatus(`Tracking (${camName})`);
    return true;
  } catch (err) {
    const msg =
      err?.name === 'NotFoundError' || err?.name === 'OverconstrainedError'
        ? 'Waiting for DroidCam / camera...'
        : err?.name === 'NotReadableError'
          ? 'Camera busy (another app using it)'
          : err?.name === 'NotAllowedError'
            ? 'Camera permission denied in Windows'
            : `Camera error: ${err?.message || err}`;
    setStatus(msg);
    scheduleRetry();
    return false;
  }
}

function detectWave(x, now) {
  waveReversals = waveReversals.filter((t) => now - t <= WAVE_WINDOW_MS);

  if (waveExtremum === null) {
    waveExtremum = x;
    return false;
  }

  const delta = x - waveExtremum;

  if (waveDir === 0) {
    if (Math.abs(delta) >= WAVE_MIN_LEG) {
      waveDir = delta > 0 ? 1 : -1;
      waveExtremum = x;
    }
    return false;
  }

  // Extend extremum if moving in the same direction
  if ((waveDir === 1 && x > waveExtremum) || (waveDir === -1 && x < waveExtremum)) {
    waveExtremum = x;
    return false;
  }

  // Check for reversal
  if (
    (waveDir === 1 && waveExtremum - x >= WAVE_MIN_LEG) ||
    (waveDir === -1 && x - waveExtremum >= WAVE_MIN_LEG)
  ) {
    waveDir = -waveDir;
    waveExtremum = x;
    waveReversals.push(now);

    if (
      waveReversals.length >= WAVE_REVERSALS_NEEDED &&
      now - lastWaveAt > WAVE_COOLDOWN_MS
    ) {
      lastWaveAt = now;
      waveReversals = [];
      return true;
    }
  }

  return false;
}

function landmarkDist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function isPeaceSign(lm, handScale) {
  const wrist = lm[0];
  const indexExtended =
    landmarkDist(lm[8], wrist) > landmarkDist(lm[6], wrist) * 1.18 &&
    landmarkDist(lm[8], lm[5]) > landmarkDist(lm[6], lm[5]) * 1.1;
  const middleExtended =
    landmarkDist(lm[12], wrist) > landmarkDist(lm[10], wrist) * 1.18 &&
    landmarkDist(lm[12], lm[9]) > landmarkDist(lm[10], lm[9]) * 1.1;
  const ringCurled =
    landmarkDist(lm[16], wrist) < landmarkDist(lm[14], wrist) * 1.12;
  const pinkyCurled =
    landmarkDist(lm[20], wrist) < landmarkDist(lm[18], wrist) * 1.12;
  const fingerSpread = landmarkDist(lm[8], lm[12]) > handScale * 0.22;

  return (
    indexExtended && middleExtended && ringCurled && pinkyCurled && fingerSpread
  );
}

function detectSwipe(x, now) {
  if (positionHistory.length < 2) return null;

  // Find the oldest sample inside the swipe window
  let ref = positionHistory[0];
  for (let i = 0; i < positionHistory.length; i++) {
    if (now - positionHistory[i].t <= SWIPE_WINDOW_MS) {
      ref = positionHistory[i];
      break;
    }
  }

  const dt = (now - ref.t) / 1000;
  if (dt < 0.08) return null;

  const dx = x - ref.x;
  const vx = dx / dt;

  if (
    Math.abs(dx) >= SWIPE_MIN_DISTANCE &&
    Math.abs(vx) >= SWIPE_MIN_SPEED &&
    now - lastSwipeAt > SWIPE_COOLDOWN_MS
  ) {
    lastSwipeAt = now;
    positionHistory = [];
    waveReversals = [];
    return dx > 0 ? 'right' : 'left';
  }

  return null;
}

function processFrame() {
  if (!trackingEnabled || !mediaStream || !handLandmarker) return;

  const now = performance.now();

  if (videoEl.readyState >= 2 && videoEl.currentTime !== lastVideoTime) {
    lastVideoTime = videoEl.currentTime;

    let result;
    try {
      result = handLandmarker.detectForVideo(videoEl, now);
    } catch (err) {
      console.error('Detection error:', err);
      scheduleNextTick();
      return;
    }

    if (result.landmarks && result.landmarks.length > 0) {
      const lm = result.landmarks[0];
      lastHandSeenAt = now;

      // Mirror X so moving your hand right moves the pet right
      const palmX = 1 - (lm[0].x + lm[9].x) / 2;
      const palmY = (lm[0].y + lm[9].y) / 2;

      const pinchMidX = 1 - (lm[4].x + lm[8].x) / 2;
      const pinchMidY = (lm[4].y + lm[8].y) / 2;

      // Scale-normalized pinch ratio
      const handScale = Math.max(
        Math.hypot(lm[9].x - lm[0].x, lm[9].y - lm[0].y),
        0.05
      );
      const pinchRatio =
        Math.hypot(lm[4].x - lm[8].x, lm[4].y - lm[8].y) / handScale;

      if (!isPinching) {
        if (pinchRatio < PINCH_ON_THRESHOLD) {
          pinchHoldFrames++;
          if (pinchHoldFrames >= PINCH_FRAMES_NEEDED) {
            isPinching = true;
            showBadge('Pinch! (air grab)', 0);
          }
        } else {
          pinchHoldFrames = 0;
        }
      } else if (pinchRatio > PINCH_OFF_THRESHOLD) {
        isPinching = false;
        pinchHoldFrames = 0;
        gestureBadge.textContent = '';
      }

      // Smooth target position slightly
      const targetX = isPinching ? pinchMidX : palmX;
      const targetY = isPinching ? pinchMidY : palmY;
      if (!hasSmoothPos) {
        smoothX = targetX;
        smoothY = targetY;
        hasSmoothPos = true;
      } else {
        const alpha = isPinching ? 0.5 : 0.35;
        smoothX += (targetX - smoothX) * alpha;
        smoothY += (targetY - smoothY) * alpha;
      }

      // Update rolling history for swipe/wave gestures
      positionHistory.push({ x: palmX, y: palmY, t: now });
      positionHistory = positionHistory.filter((p) => now - p.t <= 500);

      if (!isPinching) {
        if (isPeaceSign(lm, handScale)) {
          peaceHoldFrames++;
          if (
            peaceHoldFrames >= PEACE_FRAMES_NEEDED &&
            now - lastPeaceAt > PEACE_COOLDOWN_MS
          ) {
            lastPeaceAt = now;
            peaceHoldFrames = 0;
            waveReversals = [];
            positionHistory = [];
            showBadge('Peace! 📸', 1800);
            window.trackerAPI.sendGesture({ type: 'peace' });
          }
        } else {
          peaceHoldFrames = 0;
          const waved = detectWave(palmX, now);
          if (waved) {
            showBadge('Wave! 👋');
            window.trackerAPI.sendGesture({ type: 'wave' });
          } else {
            const swipeDir = detectSwipe(palmX, now);
            if (swipeDir) {
              showBadge(`Swipe ${swipeDir}!`);
              window.trackerAPI.sendGesture({ type: 'swipe', direction: swipeDir });
            }
          }
        }
      } else {
        // Clear wave/swipe/peace buffers while pinching so releasing never falsely triggers
        peaceHoldFrames = 0;
        waveReversals = [];
        waveExtremum = null;
        waveDir = 0;
        positionHistory = [];
      }

      window.trackerAPI.sendHandData({
        visible: true,
        x: smoothX,
        y: smoothY,
        pinching: isPinching,
      });

      drawHandOverlay(lm, isPinching);
    } else {
      if (previewVisible) clearCanvas();

      if (now - lastHandSeenAt > HAND_LOST_GRACE_MS) {
        resetGestureState();
        window.trackerAPI.sendHandData({ visible: false, pinching: false });
      }
    }
  }

  scheduleNextTick();
}

function scheduleNextTick() {
  if (loopTimer) clearTimeout(loopTimer);
  if (!trackingEnabled || !mediaStream) return;
  loopTimer = setTimeout(processFrame, LOOP_INTERVAL_MS);
}

async function startTracking() {
  if (!trackingEnabled) return;
  const modelReady = await initModel();
  if (!modelReady || !trackingEnabled) return;

  const camReady = await startCamera();
  if (!camReady || !trackingEnabled) return;

  scheduleNextTick();
}

cameraSelect.addEventListener('change', async () => {
  selectedDeviceId = cameraSelect.value;
  if (trackingEnabled) {
    await startTracking();
  }
});

refreshBtn.addEventListener('click', async () => {
  await listCameras();
  if (trackingEnabled && !mediaStream) {
    await startTracking();
  }
});

window.trackerAPI.onToggleTracking(async (enabled) => {
  trackingEnabled = enabled;
  if (enabled) {
    await startTracking();
  } else {
    stopCamera();
    gestureBadge.textContent = '';
    setStatus('Webcam tracking paused');
  }
});

window.trackerAPI.onVisibilityChange((visible) => {
  previewVisible = visible;
  if (!visible) clearCanvas();
});

(async () => {
  const cfg = await window.trackerAPI.getInitialConfig();
  trackingEnabled = cfg.enabled;
  previewVisible = cfg.previewVisible;
  if (trackingEnabled) {
    await startTracking();
  } else {
    setStatus('Webcam tracking paused');
  }
})();
