const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { pathToFileURL } = require('url');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  screen,
  ipcMain,
  nativeImage,
  protocol,
  session,
  clipboard,
  ClipboardItem,
  desktopCapturer,
} = require('electron');

// Must be called before app.whenReady()
// Serves tracker.html + MediaPipe WASM + local .task model on one secure origin
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'petmp',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const PET_SIZE = 128;
const SPRITE_STATES = ['idle', 'walk', 'roll', 'drag', 'fall', 'wave', 'surprise', 'sleep', 'dizzy', 'photo'];

const TICK_MS = 16; // ~60 FPS
const WALK_SPEED = 90; // pixels per second
const ROLL_SPEED = 210; // pixels per second
const GRAVITY = 1800; // pixels per second^2
const MAX_FALL_SPEED = 1800;
const MAX_THROW_SPEED = 2200;
const AIR_DRAG = 0.88; // horizontal retention per second
const WALL_BOUNCE = 0.65;
const CEILING_BOUNCE = 0.55;
const FLOOR_BOUNCE = 0.52;
const FLOOR_FRICTION = 0.08;
const FLOOR_BOUNCE_MIN_VY = 260;
const THROW_MIN_SPEED = 140;
const HIGH_FALL_HEIGHT = 800; // px above floor
const DIZZY_DURATION = 4.0;
const SLEEP_IDLE_MS = 12000;
const SURPRISE_JUMP_VY = -620;
const WAVE_DURATION = 1.6;
const PHOTO_DURATION = 1.6;
const PHOTO_SHUTTER_DELAY_MS = 450;
const EYE_LOOK_RANGE = 120; // cursor/hand distance (px) for full eye movement
const FACE_FLIP_DEADZONE = 35; // px before idling pet turns to face target
const HAND_ACTIVE_MS = 600;
const AIR_GRAB_TIMEOUT_MS = 450;
const DRAG_HISTORY_MS = 120;

let win = null;
let trackerWin = null;
let flashWin = null;
let tray = null;
let loopTimer = null;
let photoTimer = null;
let lastTickTime = Date.now();
let lastActivityAt = Date.now();
let lastCursorPos = null;
let isQuitting = false;
let isTakingPhoto = false;

let webcamEnabled = true;
let trackerStatus = 'Starting...';

// Latest webcam hand state (normalized 0..1, X already mirrored)
const hand = {
  visible: false,
  x: 0.5,
  y: 0.5,
  pinching: false,
  lastSeenAt: 0,
};

// Pet simulation state
const pet = {
  x: 0,
  y: 0,
  vx: 0,
  vy: 0,
  peakY: 0,
  state: 'idle', // 'idle' | 'walk' | 'roll' | 'drag' | 'air-grab' | 'fall' | 'wave' | 'surprise' | 'sleep' | 'dizzy' | 'photo'
  facing: 'right', // 'left' | 'right'
  stateTimer: 2,
  dragOffsetX: PET_SIZE / 2,
  dragOffsetY: PET_SIZE / 2,
  dragHistory: [], // { x, y, t }
  lastSentState: '',
  lastSentFacing: '',
  lastSentEyeX: 0,
  lastSentEyeY: 0,
};

function randomBetween(min, max) {
  return min + Math.random() * (max - min);
}

function getWorkArea() {
  return screen.getPrimaryDisplay().workArea;
}

function getFloorY(area = getWorkArea()) {
  return area.y + area.height - PET_SIZE;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function moveWindow() {
  if (!win || win.isDestroyed()) return;
  win.setBounds({
    x: Math.round(pet.x),
    y: Math.round(pet.y),
    width: PET_SIZE,
    height: PET_SIZE,
  });
}

function sendState(force = false) {
  if (!win || win.isDestroyed()) return;
  if (
    !force &&
    pet.state === pet.lastSentState &&
    pet.facing === pet.lastSentFacing
  ) {
    return;
  }
  pet.lastSentState = pet.state;
  pet.lastSentFacing = pet.facing;
  win.webContents.send('pet:state', {
    state: pet.state,
    facing: pet.facing,
  });
}

function sendEye(x, y, force = false) {
  if (!win || win.isDestroyed()) return;
  if (
    !force &&
    Math.abs(x - pet.lastSentEyeX) < 0.01 &&
    Math.abs(y - pet.lastSentEyeY) < 0.01
  ) {
    return;
  }
  pet.lastSentEyeX = x;
  pet.lastSentEyeY = y;
  win.webContents.send('pet:eye', { x, y });
}

function setState(nextState, duration = 0) {
  pet.state = nextState;
  pet.stateTimer = duration;
  sendState();
  if (nextState !== 'idle') {
    sendEye(0, 0);
  }
}

function recordActivity(now = Date.now()) {
  lastActivityAt = now;
  if (pet.state === 'sleep') {
    setState('idle', randomBetween(1.8, 3.5));
  }
}

function recordDragSample(now = Date.now()) {
  pet.dragHistory.push({ x: pet.x, y: pet.y, t: now });
  const cutoff = now - DRAG_HISTORY_MS;
  while (pet.dragHistory.length > 2 && pet.dragHistory[0].t < cutoff) {
    pet.dragHistory.shift();
  }
}

function computeThrowVelocity(now = Date.now()) {
  const cutoff = now - DRAG_HISTORY_MS;
  const recent = pet.dragHistory.filter((s) => s.t >= cutoff);
  if (recent.length < 2) return { vx: 0, vy: 0 };

  const first = recent[0];
  const last = recent[recent.length - 1];
  const dt = (last.t - first.t) / 1000;
  if (dt < 0.015) return { vx: 0, vy: 0 };

  return {
    vx: clamp((last.x - first.x) / dt, -MAX_THROW_SPEED, MAX_THROW_SPEED),
    vy: clamp((last.y - first.y) / dt, -MAX_THROW_SPEED, MAX_THROW_SPEED),
  };
}

function triggerScreenFlash() {
  if (flashWin && !flashWin.isDestroyed()) {
    flashWin.close();
    flashWin = null;
  }

  const primary = screen.getPrimaryDisplay();
  const { x, y, width, height } = primary.bounds;

  flashWin = new BrowserWindow({
    x,
    y,
    width,
    height,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  flashWin.setAlwaysOnTop(true, 'screen-saver');
  flashWin.setIgnoreMouseEvents(true);

  const html = `<!doctype html><html><head><style>
    html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;}
    #f{position:fixed;inset:0;background:#fff;opacity:0.95;animation:flash 240ms ease-out forwards;}
    @keyframes flash{0%{opacity:0.95;}25%{opacity:0.9;}100%{opacity:0;}}
  </style></head><body><div id="f"></div></body></html>`;

  flashWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);

  const closingWin = flashWin;
  setTimeout(() => {
    if (closingWin && !closingWin.isDestroyed()) {
      closingWin.close();
    }
    if (flashWin === closingWin) {
      flashWin = null;
    }
  }, 300);
}

async function captureScreenshotToClipboard() {
  const primary = screen.getPrimaryDisplay();
  const scaleFactor = primary.scaleFactor || 1;
  const thumbWidth = Math.max(1, Math.round(primary.bounds.width * scaleFactor));
  const thumbHeight = Math.max(1, Math.round(primary.bounds.height * scaleFactor));

  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: thumbWidth, height: thumbHeight },
  });

  if (!sources || sources.length === 0) {
    throw new Error('No screen source available');
  }

  const displayIdStr = String(primary.id);
  const match = sources.find((s) => s.display_id === displayIdStr) || sources[0];
  const pngBuffer = match.thumbnail.toPNG();
  const pngBlob = new Blob([pngBuffer], { type: 'image/png' });
  await clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
}

function triggerPeacePhoto() {
  if (isTakingPhoto) return;
  if (
    pet.state === 'drag' ||
    pet.state === 'air-grab' ||
    pet.state === 'dizzy' ||
    pet.state === 'fall' ||
    pet.state === 'surprise'
  ) {
    return;
  }

  isTakingPhoto = true;
  pet.vx = 0;
  pet.vy = 0;
  setState('photo', PHOTO_DURATION);

  if (photoTimer) clearTimeout(photoTimer);
  photoTimer = setTimeout(async () => {
    photoTimer = null;
    try {
      // Capture cleanly before flashing the screen white
      await captureScreenshotToClipboard();
      trackerStatus = 'Screenshot copied!';
      rebuildTrayMenu();
    } catch (err) {
      console.error('Screenshot failed:', err);
      trackerStatus = 'Screenshot failed';
      rebuildTrayMenu();
    }
    triggerScreenFlash();
    if (win && !win.isDestroyed()) {
      win.webContents.send('pet:snap');
    }
  }, PHOTO_SHUTTER_DELAY_MS);
}

function loadSprites() {
  const sprites = {};
  const assetsRoot = path.join(__dirname, 'assets');

  for (const state of SPRITE_STATES) {
    const dir = path.join(assetsRoot, state);
    if (!fs.existsSync(dir)) {
      sprites[state] = [];
      continue;
    }

    const files = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.png'))
      .map((entry) => entry.name)
      .sort((a, b) =>
        a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
      );

    sprites[state] = files.map((file) => pathToFileURL(path.join(dir, file)).href);
  }

  return sprites;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createDefaultTrayIcon() {
  const size = 16;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // PNG filter type: None
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);

      if (dist <= 6.8) {
        if (dist >= 5.7) {
          raw[idx] = 66;
          raw[idx + 1] = 48;
          raw[idx + 2] = 64;
          raw[idx + 3] = 255;
        } else {
          raw[idx] = 255;
          raw[idx + 1] = 122;
          raw[idx + 2] = 107;
          raw[idx + 3] = 255;
        }
        const isLeftEye = Math.abs(x - 5.5) < 0.9 && Math.abs(y - 7) < 1.1;
        const isRightEye = Math.abs(x - 10.5) < 0.9 && Math.abs(y - 7) < 1.1;
        if (isLeftEye || isRightEye) {
          raw[idx] = 45;
          raw[idx + 1] = 35;
          raw[idx + 2] = 46;
          raw[idx + 3] = 255;
        }
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw);
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const pngBuffer = Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);

  return nativeImage.createFromBuffer(pngBuffer);
}

function getTrayIcon() {
  const customTrayPath = path.join(__dirname, 'assets', 'tray.png');
  if (fs.existsSync(customTrayPath)) {
    const img = nativeImage.createFromPath(customTrayPath);
    if (!img.isEmpty()) {
      return img.resize({ width: 16, height: 16 });
    }
  }
  return createDefaultTrayIcon();
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.html') return 'text/html; charset=utf-8';
  if (ext === '.js' || ext === '.mjs') return 'text/javascript; charset=utf-8';
  if (ext === '.wasm') return 'application/wasm';
  if (ext === '.task') return 'application/octet-stream';
  return 'application/octet-stream';
}

function resolveTrackerAsset(pathname) {
  const mpRoot = path.join(__dirname, 'node_modules', '@mediapipe', 'tasks-vision');
  const wasmRoot = path.join(mpRoot, 'wasm');

  if (pathname === '/tracker.html') return path.join(__dirname, 'tracker.html');
  if (pathname === '/tracker.js') return path.join(__dirname, 'tracker.js');
  if (pathname === '/mp/vision_bundle.mjs') {
    return path.join(mpRoot, 'vision_bundle.mjs');
  }
  if (pathname === '/models/hand_landmarker.task') {
    return path.join(__dirname, 'models', 'hand_landmarker.task');
  }
  if (pathname.startsWith('/mp/wasm/')) {
    const fileName = path.basename(pathname.slice('/mp/wasm/'.length));
    if (!fileName) return null;
    const candidate = path.join(wasmRoot, fileName);
    if (candidate.startsWith(wasmRoot + path.sep)) return candidate;
  }
  return null;
}

function registerTrackerProtocol() {
  protocol.handle('petmp', async (request) => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== 'app') {
        return new Response('Forbidden', { status: 403 });
      }
      const filePath = resolveTrackerAsset(url.pathname);
      if (!filePath || !fs.existsSync(filePath)) {
        return new Response('Not found', { status: 404 });
      }
      const data = await fs.promises.readFile(filePath);
      return new Response(data, {
        status: 200,
        headers: {
          'Content-Type': getMimeType(filePath),
          'Access-Control-Allow-Origin': '*',
        },
      });
    } catch (err) {
      console.error('petmp protocol error:', err);
      return new Response('Internal error', { status: 500 });
    }
  });
}

function setupCameraPermissions() {
  const allowCameraOrigin = (url) =>
    typeof url === 'string' && url.startsWith('petmp://app/');

  session.defaultSession.setPermissionCheckHandler((webContents, permission, origin) => {
    if (permission === 'media' && allowCameraOrigin(origin || webContents?.getURL())) {
      return true;
    }
    return false;
  });

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    if (permission === 'media' && allowCameraOrigin(webContents?.getURL())) {
      callback(true);
      return;
    }
    callback(false);
  });
}

function dropFromTop() {
  const area = getWorkArea();
  recordActivity();
  pet.x = area.x + (area.width - PET_SIZE) / 2;
  pet.y = area.y + 40;
  pet.vx = 0;
  pet.vy = 0;
  pet.peakY = pet.y;
  moveWindow();
  setState('fall');
}

function setWebcamEnabled(enabled) {
  webcamEnabled = enabled;
  if (!enabled) {
    hand.visible = false;
    hand.pinching = false;
    if (pet.state === 'air-grab') {
      const floorY = getFloorY();
      if (pet.y < floorY - 1) {
        pet.vy = 0;
        setState('fall');
      } else {
        setState('idle', randomBetween(2, 4));
      }
    }
  }
  if (trackerWin && !trackerWin.isDestroyed()) {
    trackerWin.webContents.send('tracker:toggle', webcamEnabled);
  }
  rebuildTrayMenu();
}

function togglePreviewWindow() {
  if (!trackerWin || trackerWin.isDestroyed()) return;
  if (trackerWin.isVisible()) {
    trackerWin.hide();
    trackerWin.webContents.send('tracker:visible', false);
  } else {
    trackerWin.show();
    trackerWin.focus();
    trackerWin.webContents.send('tracker:visible', true);
  }
  rebuildTrayMenu();
}

function rebuildTrayMenu() {
  if (!tray) return;
  const shortStatus =
    trackerStatus.length > 42 ? `${trackerStatus.slice(0, 39)}...` : trackerStatus;
  const previewVisible = trackerWin && !trackerWin.isDestroyed() && trackerWin.isVisible();

  const menu = Menu.buildFromTemplate([
    {
      label: `Camera: ${shortStatus}`,
      enabled: false,
    },
    {
      label: 'Webcam Hand Tracking',
      type: 'checkbox',
      checked: webcamEnabled,
      click: (item) => setWebcamEnabled(item.checked),
    },
    {
      label: previewVisible ? 'Hide Camera Preview' : 'Show Camera Preview',
      click: () => togglePreviewWindow(),
    },
    { type: 'separator' },
    {
      label: 'Drop from Top',
      click: () => dropFromTop(),
    },
    {
      label: 'Reload Sprites',
      click: () => {
        if (win && !win.isDestroyed()) {
          win.webContents.send('pet:sprites', loadSprites());
        }
      },
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => app.quit(),
    },
  ]);

  tray.setContextMenu(menu);
}

function createTray() {
  tray = new Tray(getTrayIcon());
  tray.setToolTip('Desktop Pet');
  rebuildTrayMenu();
}

function releasePetWithThrow(now = Date.now()) {
  const area = getWorkArea();
  const floorY = getFloorY(area);
  const { vx, vy } = computeThrowVelocity(now);
  pet.dragHistory = [];
  pet.vx = vx;
  pet.vy = vy;

  const speed = Math.hypot(vx, vy);
  if (Math.abs(vx) > 60) {
    pet.facing = vx > 0 ? 'right' : 'left';
  }

  if (pet.y < floorY - 1 || speed > THROW_MIN_SPEED) {
    pet.peakY = Math.min(pet.peakY, pet.y);
    setState('fall');
  } else {
    pet.y = floorY;
    pet.vx = 0;
    pet.vy = 0;
    pet.peakY = floorY;
    moveWindow();
    setState('idle', randomBetween(2, 4));
  }
}

function releaseAirGrab() {
  if (pet.state !== 'air-grab') return;
  releasePetWithThrow(Date.now());
}

function startLoop() {
  lastTickTime = Date.now();
  lastActivityAt = lastTickTime;
  lastCursorPos = screen.getCursorScreenPoint();

  loopTimer = setInterval(() => {
    const now = Date.now();
    const dt = Math.min((now - lastTickTime) / 1000, 0.05);
    lastTickTime = now;

    const area = getWorkArea();
    const minX = area.x;
    const maxX = area.x + area.width - PET_SIZE;
    const minY = area.y;
    const floorY = getFloorY(area);

    const cursor = screen.getCursorScreenPoint();
    if (
      !lastCursorPos ||
      Math.hypot(cursor.x - lastCursorPos.x, cursor.y - lastCursorPos.y) > 2
    ) {
      lastCursorPos = { x: cursor.x, y: cursor.y };
      recordActivity(now);
    }

    if (pet.state === 'drag') {
      recordActivity(now);
      pet.x = clamp(cursor.x - pet.dragOffsetX, minX, maxX);
      pet.y = clamp(cursor.y - pet.dragOffsetY, minY, floorY);
      pet.vx = 0;
      pet.vy = 0;
      pet.peakY = Math.min(pet.peakY, pet.y);
      recordDragSample(now);
      moveWindow();
      return;
    }

    if (pet.state === 'air-grab') {
      recordActivity(now);
      if (
        !webcamEnabled ||
        !hand.pinching ||
        now - hand.lastSeenAt > AIR_GRAB_TIMEOUT_MS
      ) {
        releaseAirGrab();
        return;
      }
      const targetX = clamp(area.x + hand.x * area.width - PET_SIZE / 2, minX, maxX);
      const targetY = clamp(area.y + hand.y * area.height - PET_SIZE / 2, minY, floorY);
      // Smooth follow so webcam jitter doesn't make the pet shake
      const follow = Math.min(dt * 14, 1);
      pet.x += (targetX - pet.x) * follow;
      pet.y += (targetY - pet.y) * follow;
      pet.vx = 0;
      pet.vy = 0;
      pet.peakY = Math.min(pet.peakY, pet.y);
      recordDragSample(now);
      moveWindow();
      return;
    }

    if (pet.state === 'fall' || pet.state === 'surprise') {
      const wasAirborne = pet.y < floorY - 1;
      pet.vy = Math.min(pet.vy + GRAVITY * dt, MAX_FALL_SPEED);
      if (wasAirborne) {
        pet.vx *= Math.pow(AIR_DRAG, dt);
      }

      pet.x += pet.vx * dt;
      pet.y += pet.vy * dt;
      pet.peakY = Math.min(pet.peakY, pet.y);

      // Left / right screen edge bounce
      if (pet.x < minX) {
        pet.x = minX;
        pet.vx = Math.abs(pet.vx) * WALL_BOUNCE;
        pet.facing = 'right';
        sendState();
      } else if (pet.x > maxX) {
        pet.x = maxX;
        pet.vx = -Math.abs(pet.vx) * WALL_BOUNCE;
        pet.facing = 'left';
        sendState();
      }

      // Top screen edge bounce
      if (pet.y < minY) {
        pet.y = minY;
        pet.vy = Math.abs(pet.vy) * CEILING_BOUNCE;
      }

      // Floor collision
      if (pet.y >= floorY) {
        const impactVy = pet.vy;
        const fallHeight = floorY - pet.peakY;
        pet.y = floorY;

        // Dizzy/stunned if dropped from >= 800px above the floor
        if (pet.state === 'fall' && fallHeight >= HIGH_FALL_HEIGHT && impactVy > 200) {
          pet.vx = 0;
          pet.vy = 0;
          pet.peakY = floorY;
          moveWindow();
          setState('dizzy', DIZZY_DURATION);
          return;
        }

        if (impactVy > FLOOR_BOUNCE_MIN_VY) {
          pet.vy = -impactVy * FLOOR_BOUNCE;
          pet.vx *= 0.8;
          // Reset peakY after bounce so small rebounds don't re-trigger dizzy
          pet.peakY = floorY;
        } else {
          pet.vy = 0;
          pet.vx *= Math.pow(FLOOR_FRICTION, dt);
          pet.peakY = floorY;
          if (Math.abs(pet.vx) < 25) {
            pet.vx = 0;
            setState('idle', randomBetween(2, 4));
          }
        }
      }

      moveWindow();
      return;
    }

    // Grounded states: dizzy, photo, sleep, wave, roll, walk, idle
    pet.y = floorY;
    pet.peakY = floorY;
    pet.vx = 0;
    pet.vy = 0;

    if (pet.state === 'dizzy') {
      pet.stateTimer -= dt;
      if (pet.stateTimer <= 0) {
        setState('idle', randomBetween(1.8, 3.2));
      }
      moveWindow();
      return;
    }

    if (pet.state === 'photo') {
      pet.stateTimer -= dt;
      if (pet.stateTimer <= 0) {
        isTakingPhoto = false;
        setState('idle', randomBetween(1.8, 3.2));
      }
      moveWindow();
      return;
    }

    if (pet.state === 'sleep') {
      moveWindow();
      return;
    }

    // Check inactivity sleep timer (12s without mouse or hand activity)
    if (now - lastActivityAt >= SLEEP_IDLE_MS) {
      setState('sleep');
      moveWindow();
      return;
    }

    pet.stateTimer -= dt;

    if (pet.state === 'wave') {
      if (pet.stateTimer <= 0) {
        setState('idle', randomBetween(1.8, 3.5));
      }
      moveWindow();
      return;
    }

    if (pet.state === 'walk' || pet.state === 'roll') {
      const speed = pet.state === 'roll' ? ROLL_SPEED : WALK_SPEED;
      const dir = pet.facing === 'right' ? 1 : -1;
      pet.x += dir * speed * dt;

      if (pet.x <= minX) {
        pet.x = minX;
        pet.facing = 'right';
        sendState();
      } else if (pet.x >= maxX) {
        pet.x = maxX;
        pet.facing = 'left';
        sendState();
      }

      if (pet.stateTimer <= 0) {
        setState('idle', randomBetween(2, 4.5));
      }

      moveWindow();
      return;
    }

    // idle: follow hand if visible, otherwise follow mouse cursor
    const handFresh =
      webcamEnabled && hand.visible && now - hand.lastSeenAt < HAND_ACTIVE_MS;
    const target = handFresh
      ? { x: area.x + hand.x * area.width, y: area.y + hand.y * area.height }
      : cursor;

    const eyeCenterX = pet.x + PET_SIZE / 2;
    const eyeCenterY = pet.y + 80;
    const dx = target.x - eyeCenterX;
    const dy = target.y - eyeCenterY;

    if (Math.abs(dx) > FACE_FLIP_DEADZONE) {
      const targetFacing = dx > 0 ? 'right' : 'left';
      if (targetFacing !== pet.facing) {
        pet.facing = targetFacing;
        sendState();
      }
    }

    const dist = Math.hypot(dx, dy);
    const strength = Math.min(dist / EYE_LOOK_RANGE, 1);
    const eyeX = dist > 0.001 ? (dx / dist) * strength : 0;
    const eyeY = dist > 0.001 ? (dy / dist) * strength : 0;
    sendEye(eyeX, eyeY);

    if (pet.stateTimer <= 0) {
      // Stay idling gently while a hand is actively interacting nearby
      if (handFresh) {
        pet.stateTimer = 1.5;
      } else {
        const rollChoice = Math.random();
        if (rollChoice < 0.25) {
          // 25% chance to roll like a tire when moving freely
          pet.facing = Math.random() < 0.5 ? 'left' : 'right';
          setState('roll', randomBetween(2.0, 4.0));
        } else if (rollChoice < 0.70) {
          pet.facing = Math.random() < 0.5 ? 'left' : 'right';
          setState('walk', randomBetween(2, 5.5));
        } else {
          setState('idle', randomBetween(2, 4));
        }
      }
    }
  }, TICK_MS);
}

function createWindow() {
  const area = getWorkArea();
  pet.x = area.x + area.width - PET_SIZE - 160;
  pet.y = getFloorY(area);
  pet.vx = 0;
  pet.vy = 0;
  pet.peakY = pet.y;
  pet.state = 'idle';
  pet.facing = 'left';
  pet.stateTimer = 2;

  win = new BrowserWindow({
    width: PET_SIZE,
    height: PET_SIZE,
    x: Math.round(pet.x),
    y: Math.round(pet.y),
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.setAlwaysOnTop(true, 'floating');
  win.loadFile(path.join(__dirname, 'index.html'));

  win.webContents.on('did-finish-load', () => {
    sendState(true);
  });

  win.on('closed', () => {
    win = null;
  });
}

function createTrackerWindow() {
  trackerWin = new BrowserWindow({
    width: 380,
    height: 380,
    minWidth: 280,
    minHeight: 260,
    show: false,
    resizable: true,
    minimizable: true,
    maximizable: true,
    title: 'Hand Tracking Preview',
    backgroundColor: '#1f1b24',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'tracker-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  trackerWin.loadURL('petmp://app/tracker.html');

  // Closing the preview hides it so tracking continues in the background
  trackerWin.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      trackerWin.hide();
      trackerWin.webContents.send('tracker:visible', false);
      rebuildTrayMenu();
    }
  });

  trackerWin.on('closed', () => {
    trackerWin = null;
  });
}

// Pet IPC handlers
ipcMain.handle('pet:get-sprites', () => loadSprites());

ipcMain.handle('pet:get-initial-state', () => ({
  state: pet.state,
  facing: pet.facing,
}));

ipcMain.on('pet:drag-start', () => {
  const now = Date.now();
  recordActivity(now);
  const cursor = screen.getCursorScreenPoint();
  pet.dragOffsetX = cursor.x - pet.x;
  pet.dragOffsetY = cursor.y - pet.y;
  pet.vx = 0;
  pet.vy = 0;
  pet.peakY = pet.y;
  pet.dragHistory = [];
  recordDragSample(now);
  if (photoTimer) {
    clearTimeout(photoTimer);
    photoTimer = null;
    isTakingPhoto = false;
  }
  setState('drag');
});

ipcMain.on('pet:drag-end', () => {
  if (pet.state !== 'drag') return;
  const now = Date.now();
  recordActivity(now);
  releasePetWithThrow(now);
});

// Hand tracker IPC handlers
ipcMain.handle('tracker:get-config', () => ({
  enabled: webcamEnabled,
  previewVisible: Boolean(
    trackerWin && !trackerWin.isDestroyed() && trackerWin.isVisible()
  ),
}));

ipcMain.on('hand:status', (_event, status) => {
  trackerStatus = String(status || 'Unknown');
  rebuildTrayMenu();
});

ipcMain.on('hand:update', (_event, data) => {
  if (!webcamEnabled || !data) return;
  const now = Date.now();

  if (!data.visible) {
    hand.visible = false;
    hand.pinching = false;
    if (pet.state === 'air-grab') {
      releaseAirGrab();
    }
    return;
  }

  hand.visible = true;
  hand.x = clamp(Number(data.x) || 0.5, 0, 1);
  hand.y = clamp(Number(data.y) || 0.5, 0, 1);
  hand.pinching = Boolean(data.pinching);
  hand.lastSeenAt = now;
  recordActivity(now);

  // Pinching picks the pet up into the air (unless mouse drag is active)
  if (hand.pinching && pet.state !== 'drag' && pet.state !== 'air-grab') {
    pet.vx = 0;
    pet.vy = 0;
    pet.peakY = pet.y;
    pet.dragHistory = [];
    recordDragSample(now);
    if (photoTimer) {
      clearTimeout(photoTimer);
      photoTimer = null;
      isTakingPhoto = false;
    }
    setState('air-grab');
  } else if (!hand.pinching && pet.state === 'air-grab') {
    releaseAirGrab();
  }
});

ipcMain.on('hand:gesture', (_event, gesture) => {
  if (!webcamEnabled || !gesture) return;
  recordActivity(Date.now());
  if (pet.state === 'drag' || pet.state === 'air-grab' || pet.state === 'dizzy') return;

  if (gesture.type === 'peace') {
    triggerPeacePhoto();
    return;
  }

  if (gesture.type === 'wave') {
    if (pet.state === 'idle' || pet.state === 'walk' || pet.state === 'roll') {
      pet.vx = 0;
      pet.vy = 0;
      setState('wave', WAVE_DURATION);
    }
    return;
  }

  if (gesture.type === 'swipe') {
    if (
      pet.state === 'idle' ||
      pet.state === 'walk' ||
      pet.state === 'roll' ||
      pet.state === 'wave' ||
      pet.state === 'photo'
    ) {
      if (gesture.direction === 'left' || gesture.direction === 'right') {
        pet.facing = gesture.direction;
      }
      pet.vx = gesture.direction === 'left' ? -240 : 240;
      pet.vy = SURPRISE_JUMP_VY;
      pet.peakY = pet.y;
      setState('surprise');
    }
  }
});

// Single instance lock so the pet isn't launched twice by accident
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.whenReady().then(() => {
    registerTrackerProtocol();
    setupCameraPermissions();
    createWindow();
    createTrackerWindow();
    createTray();
    startLoop();

    screen.on('display-metrics-changed', () => {
      const area = getWorkArea();
      const floorY = getFloorY(area);
      pet.x = clamp(pet.x, area.x, area.x + area.width - PET_SIZE);
      pet.y = clamp(pet.y, area.y, floorY);
      moveWindow();
    });
  });

  app.on('before-quit', () => {
    isQuitting = true;
    if (photoTimer) {
      clearTimeout(photoTimer);
      photoTimer = null;
    }
    if (flashWin && !flashWin.isDestroyed()) {
      flashWin.close();
      flashWin = null;
    }
    if (loopTimer) {
      clearInterval(loopTimer);
      loopTimer = null;
    }
    if (tray) {
      tray.destroy();
      tray = null;
    }
  });
}
