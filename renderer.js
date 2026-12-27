const stage = document.getElementById('stage');
const petEl = document.getElementById('pet');
const spriteEl = document.getElementById('sprite');
const placeholderEl = document.getElementById('placeholder');

const FRAME_MS = {
  idle: 400,
  walk: 125,
  roll: 100,
  drag: 165,
  'air-grab': 165,
  fall: 165,
  wave: 130,
  surprise: 165,
  sleep: 550,
  dizzy: 140,
  photo: 160,
};

const EYE_MAX_X = 6; // max horizontal eye offset in px
const EYE_MAX_Y = 6; // max vertical eye offset in px

let sprites = { idle: [], walk: [], drag: [], fall: [] };
let state = 'idle';
let facing = 'right';
let eyeTarget = { x: 0, y: 0 };
let frameIndex = 0;
let frameTimer = null;
let cacheBust = Date.now();
let isDragging = false;

function getFramesForState(targetState) {
  const mappedState = targetState === 'air-grab' ? 'drag' : targetState;
  if (sprites[mappedState] && sprites[mappedState].length > 0) {
    return sprites[mappedState];
  }
  if (sprites.idle && sprites.idle.length > 0) {
    return sprites.idle;
  }
  return [];
}

function renderFrame() {
  const frames = getFramesForState(state);

  if (frames.length === 0) {
    spriteEl.style.display = 'none';
    placeholderEl.style.display = 'block';
    return;
  }

  const url = frames[frameIndex % frames.length];
  spriteEl.src = `${url}?v=${cacheBust}`;
  spriteEl.style.display = 'block';
  placeholderEl.style.display = 'none';
}

function restartAnimation() {
  if (frameTimer) {
    clearInterval(frameTimer);
    frameTimer = null;
  }

  frameIndex = 0;
  renderFrame();

  const frames = getFramesForState(state);
  if (frames.length <= 1) return;

  const interval = FRAME_MS[state] || 250;
  frameTimer = setInterval(() => {
    frameIndex = (frameIndex + 1) % frames.length;
    renderFrame();
  }, interval);
}

function updateEyeOffset() {
  if (state !== 'idle') {
    placeholderEl.style.setProperty('--eye-x', '0px');
    placeholderEl.style.setProperty('--eye-y', '0px');
    return;
  }

  // Flip horizontal offset when the pet container is mirrored with scaleX(-1)
  const localX = facing === 'left' ? -eyeTarget.x : eyeTarget.x;
  const pxX = localX * EYE_MAX_X;
  const pxY = eyeTarget.y * EYE_MAX_Y;
  placeholderEl.style.setProperty('--eye-x', `${pxX.toFixed(2)}px`);
  placeholderEl.style.setProperty('--eye-y', `${pxY.toFixed(2)}px`);
}

function applyState(nextState, nextFacing) {
  const stateChanged = nextState !== state;
  state = nextState;
  facing = nextFacing;

  stage.dataset.state = state;
  // Default placeholder and sprite art are assumed to face right; flip for left
  petEl.classList.toggle('flip', facing === 'left');
  updateEyeOffset();

  if (stateChanged) {
    restartAnimation();
  }
}

// Dragging with Pointer Capture so fast drags never lose the release event
stage.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  isDragging = true;
  stage.classList.add('dragging');
  try {
    stage.setPointerCapture(e.pointerId);
  } catch {
    // Ignore if pointer capture is unavailable
  }
  window.petAPI.startDrag();
});

function stopDragging(e) {
  if (!isDragging) return;
  isDragging = false;
  stage.classList.remove('dragging');
  if (e && e.pointerId !== undefined) {
    try {
      stage.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if not captured
    }
  }
  window.petAPI.endDrag();
}

stage.addEventListener('pointerup', stopDragging);
stage.addEventListener('pointercancel', stopDragging);
window.addEventListener('blur', () => stopDragging());

// Listen for updates from the main process
window.petAPI.onStateChange(({ state: nextState, facing: nextFacing }) => {
  applyState(nextState, nextFacing);
});

window.petAPI.onSpritesUpdate((nextSprites) => {
  sprites = nextSprites;
  cacheBust = Date.now();
  restartAnimation();
});

window.petAPI.onEyeMove((offset) => {
  eyeTarget = offset;
  updateEyeOffset();
});

let snapTimer = null;
window.petAPI.onSnap(() => {
  stage.classList.remove('snap');
  // Force reflow so rapid snaps restart the flash burst cleanly
  void stage.offsetWidth;
  stage.classList.add('snap');
  if (snapTimer) clearTimeout(snapTimer);
  snapTimer = setTimeout(() => {
    stage.classList.remove('snap');
    snapTimer = null;
  }, 300);
});

// Initialize on startup
(async () => {
  const [loadedSprites, initialState] = await Promise.all([
    window.petAPI.getSprites(),
    window.petAPI.getInitialState(),
  ]);
  sprites = loadedSprites;
  applyState(initialState.state, initialState.facing);
  restartAnimation();
})();
