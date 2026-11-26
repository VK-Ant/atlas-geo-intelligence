/**
 * VK Voice Agent — 3D Avatar with Lip Sync & Emotions
 *
 * Uses Three.js to render a Ready Player Me avatar (GLB).
 * Audio-driven lip sync via WebAudio FFT analysis.
 * Emotion expressions from LLM response sentiment.
 *
 * Avatar requirements:
 *   - Ready Player Me full-body GLB
 *   - ARKit + Oculus Viseme blend shapes
 *   - Place at: public/models/avatar.glb
 *
 * Usage:
 *   const avatar = new AvatarEngine('canvasId');
 *   await avatar.init('/models/avatar.glb');
 *   avatar.speakAudio(audioElement);  // lip sync
 *   avatar.setEmotion('happy');       // facial expression
 */

// Oculus viseme blend shape names (mapped from audio frequencies)
const VISEME_NAMES = [
  'viseme_sil',  // Silence
  'viseme_PP',   // P, B, M
  'viseme_FF',   // F, V
  'viseme_TH',   // Th
  'viseme_DD',   // T, D
  'viseme_kk',   // K, G
  'viseme_CH',   // Ch, J, Sh
  'viseme_SS',   // S, Z
  'viseme_nn',   // N, L
  'viseme_RR',   // R
  'viseme_aa',   // A
  'viseme_E',    // E
  'viseme_I',    // I
  'viseme_O',    // O
  'viseme_U',    // U
];

// Emotion presets — maps to ARKit blend shapes
const EMOTIONS = {
  neutral: {},
  happy: { mouthSmile: 0.6, eyeSquintLeft: 0.2, eyeSquintRight: 0.2 },
  sad: { mouthFrownLeft: 0.4, mouthFrownRight: 0.4, browDownLeft: 0.3, browDownRight: 0.3 },
  surprised: { mouthOpen: 0.5, eyeWideLeft: 0.6, eyeWideRight: 0.6, browOuterUpLeft: 0.5, browOuterUpRight: 0.5 },
  thinking: { eyeLookUpLeft: 0.3, eyeLookUpRight: 0.3, mouthPucker: 0.2, browInnerUp: 0.3 },
  excited: { mouthSmile: 0.8, eyeSquintLeft: 0.3, eyeSquintRight: 0.3, browInnerUp: 0.2 },
  concerned: { browInnerUp: 0.5, mouthFrownLeft: 0.2, mouthFrownRight: 0.2 },
};

// Body gesture poses: delta rotations (radians) applied on top of each bone's
// rest pose. Driven procedurally from the skeleton, so no animation clips or
// downloads are needed. Axis signs can vary by rig; tune here if a gesture
// looks off on a given model.
const GESTURE_POSES = {
  idle:  {},
  talk:  { rForeArm: { x: 0.25 }, lForeArm: { x: 0.22 } },
  wave:  { rUpperArm: { z: -1.15, x: -0.2 }, rForeArm: { z: -0.5 } },
  point: { rUpperArm: { x: -1.0 }, rForeArm: { x: 0.15 } },
  think: { rUpperArm: { x: -0.5 }, rForeArm: { x: 1.3 } },
};

// Simple sentiment keywords for emotion detection
const SENTIMENT_MAP = {
  happy: ['great', 'awesome', 'wonderful', 'fantastic', 'glad', 'happy', 'love', 'excellent', 'sure', 'absolutely', 'perfect', 'amazing'],
  sad: ['sorry', 'unfortunately', 'sad', 'difficult', 'tough', 'hard', 'problem', 'issue', 'regret'],
  surprised: ['wow', 'really', 'incredible', 'unbelievable', 'shocking', 'amazing'],
  thinking: ['let me think', 'hmm', 'well', 'consider', 'perhaps', 'maybe', 'interesting', 'good question'],
  excited: ['exciting', 'brilliant', 'fantastic', 'yes', 'definitely', 'let\'s go', 'cool'],
  concerned: ['careful', 'warning', 'caution', 'risk', 'danger', 'worry', 'concern'],
};

export class AvatarEngine {
  constructor(containerId) {
    this.containerId = containerId;
    this.scene = null;
    this.camera = null;
    this.renderer = null;
    this.avatar = null;
    this.mixer = null;
    this.clock = null;
    this.morphMeshes = [];       // Meshes with morph targets
    this.currentVisemes = {};    // Current viseme weights
    this.targetVisemes = {};     // Target viseme weights
    this.currentEmotion = {};    // Current emotion blend shapes
    this.targetEmotion = {};     // Target emotion blend shapes
    this.analyser = null;
    this.audioContext = null;
    this.isLoaded = false;
    this.isSpeaking = false;
    this.animationId = null;

    // Idle animation state
    this.idleTime = 0;
    this.blinkTimer = 0;
    this.blinkDuration = 0.15;
    this.nextBlink = 2 + Math.random() * 4;
    this.isBlinking = false;
    this.headBobPhase = Math.random() * Math.PI * 2;

    // Body gestures
    this._gesture = 'idle';
    this._gestureBones = {};
    this._gestureRest = {};
    this._gestureTimer = null;
  }

  /**
   * Initialize Three.js scene and load avatar GLB.
   */
  async init(modelPath = '/models/human_m1.glb') {
    // Dynamic import Three.js from CDN
    const THREE = await import('https://cdn.jsdelivr.net/npm/three@0.169.0/+esm');
    const { GLTFLoader } = await import('https://cdn.jsdelivr.net/npm/three@0.169.0/examples/jsm/loaders/GLTFLoader.js/+esm');
    const { OrbitControls } = await import('https://cdn.jsdelivr.net/npm/three@0.169.0/examples/jsm/controls/OrbitControls.js/+esm');

    this.THREE = THREE;

    const container = document.getElementById(this.containerId);
    if (!container) throw new Error(`Container #${this.containerId} not found`);

    // Clean up previous scene if re-initializing
    if (this.renderer) {
      cancelAnimationFrame(this.animationId);
      if (this.renderer.domElement.parentNode === container) {
        container.removeChild(this.renderer.domElement);
      }
      this.renderer.dispose();
      this.scene = null;
      this.avatar = null;
      this.morphMeshes = [];
      this.isLoaded = false;
    }

    const width = Math.max(container.clientWidth, 300);
    const height = Math.max(container.clientHeight, 400);
    console.log(`[Avatar] Container: ${container.clientWidth}x${container.clientHeight} → using ${width}x${height}`);

    // Scene
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x111111);

    // Camera — portrait framing for avatar
    this.camera = new THREE.PerspectiveCamera(25, width / height, 0.1, 100);
    this.camera.position.set(0, 1.45, 1.8);
    this.camera.lookAt(0, 1.35, 0);

    // Renderer
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    this.renderer.setSize(width, height);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.2;
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.renderer.domElement.style.display = 'block';
    container.appendChild(this.renderer.domElement);

    // Auto-resize with ResizeObserver
    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => this._onResize());
      this._resizeObserver.observe(container);
    }

    // Controls — allow user to rotate/zoom avatar
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 1.35, 0);
    this.controls.enablePan = false;
    this.controls.minDistance = 0.8;
    this.controls.maxDistance = 4;
    this.controls.update();

    // Lighting
    const ambientLight = new THREE.AmbientLight(0xffffff, 0.6);
    this.scene.add(ambientLight);

    const mainLight = new THREE.DirectionalLight(0xffffff, 1.2);
    mainLight.position.set(2, 3, 2);
    mainLight.castShadow = true;
    this.scene.add(mainLight);

    const fillLight = new THREE.DirectionalLight(0x76b900, 0.3);
    fillLight.position.set(-2, 1, -1);
    this.scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0x4488ff, 0.4);
    rimLight.position.set(0, 2, -3);
    this.scene.add(rimLight);

    // Clock for animation
    this.clock = new THREE.Clock();

    // Load avatar
    try {
      await this._loadAvatar(modelPath, GLTFLoader);
      this.isLoaded = true;
      console.log('[Avatar] Loaded with', this.morphMeshes.length, 'morph target meshes');
    } catch (err) {
      console.warn('[Avatar] Could not load avatar:', err.message);
      this._createPlaceholder();
    }

    // Start render loop
    this._animate();

    // Handle resize
    window.addEventListener('resize', () => this._onResize());

    return this.isLoaded;
  }

  async _loadAvatar(path, GLTFLoader) {
    const loader = new GLTFLoader();

    return new Promise((resolve, reject) => {
      loader.load(
        path,
        (gltf) => {
          this.avatar = gltf.scene;
          this.avatar.position.set(0, 0, 0);

          // Find all meshes with morph targets AND skeleton bones
          this.avatar.traverse((child) => {
            if (child.isMesh || child.isSkinnedMesh) {
              if (child.morphTargetDictionary && child.morphTargetInfluences) {
                this.morphMeshes.push(child);
                console.log(`[Avatar] Found morph mesh: ${child.name}`, Object.keys(child.morphTargetDictionary).slice(0, 10));
              }
              child.castShadow = true;
              child.receiveShadow = true;
            }
            // Find jaw/head bones for bone-based lip sync
            if (child.isBone) {
              const name = child.name.toLowerCase();
              if (name.includes('jaw') || name.includes('chin')) {
                this._jawBone = child;
                this._jawRestRotation = child.rotation.x;
                console.log(`[Avatar] Found jaw bone: ${child.name}`);
              }
              if (name.includes('head') && !this._headBone) {
                this._headBone = child;
                console.log(`[Avatar] Found head bone: ${child.name}`);
              }
              // Arm / spine bones for body gestures (RPM and Mixamo naming).
              const grab = (role, cond) => {
                if (!this._gestureBones[role] && cond) {
                  this._gestureBones[role] = child;
                  this._gestureRest[role] = { x: child.rotation.x, y: child.rotation.y, z: child.rotation.z };
                }
              };
              grab('rForeArm', name.includes('rightforearm'));
              grab('rUpperArm', name.includes('rightarm'));
              grab('rHand', name.includes('righthand'));
              grab('lForeArm', name.includes('leftforearm'));
              grab('lUpperArm', name.includes('leftarm'));
              grab('spine', name === 'spine' || name.includes('spine1') || name.includes('spine_01'));
            }
          });

          console.log(`[Avatar] Loaded with ${this.morphMeshes.length} morph target meshes`);
          if (this.morphMeshes.length === 0 && !this._jawBone) {
            console.log('[Avatar] No morph targets or jaw bone — lip sync will use head movement');
          }

          // Setup animation mixer
          this.mixer = new this.THREE.AnimationMixer(this.avatar);
          if (gltf.animations.length > 0) {
            const action = this.mixer.clipAction(gltf.animations[0]);
            action.play();
          }

          this.scene.add(this.avatar);
          resolve();
        },
        undefined,
        (err) => reject(err)
      );
    });
  }

  _createPlaceholder() {
    const THREE = this.THREE;
    const group = new THREE.Group();
    group.position.set(0, 0, 0);

    // Head — big, bright, centered
    const headGeo = new THREE.SphereGeometry(0.4, 32, 32);
    const headMat = new THREE.MeshStandardMaterial({ color: 0xffcc88, roughness: 0.5 });
    const head = new THREE.Mesh(headGeo, headMat);
    head.position.set(0, 0.5, 0);
    group.add(head);

    // Eyes
    const eyeGeo = new THREE.SphereGeometry(0.06, 16, 16);
    const eyeMat = new THREE.MeshStandardMaterial({ color: 0xffffff });
    const pupilGeo = new THREE.SphereGeometry(0.035, 16, 16);
    const pupilMat = new THREE.MeshStandardMaterial({ color: 0x111111 });

    const leftEye = new THREE.Mesh(eyeGeo, eyeMat);
    leftEye.position.set(-0.13, 0.55, 0.35);
    group.add(leftEye);
    const leftPupil = new THREE.Mesh(pupilGeo, pupilMat);
    leftPupil.position.set(-0.13, 0.55, 0.41);
    group.add(leftPupil);

    const rightEye = new THREE.Mesh(eyeGeo, eyeMat);
    rightEye.position.set(0.13, 0.55, 0.35);
    group.add(rightEye);
    const rightPupil = new THREE.Mesh(pupilGeo, pupilMat);
    rightPupil.position.set(0.13, 0.55, 0.41);
    group.add(rightPupil);

    // Mouth
    const mouthGeo = new THREE.TorusGeometry(0.1, 0.02, 8, 16, Math.PI);
    const mouthMat = new THREE.MeshStandardMaterial({ color: 0xdd4444 });
    this._mouth = new THREE.Mesh(mouthGeo, mouthMat);
    this._mouth.position.set(0, 0.35, 0.35);
    this._mouth.rotation.x = Math.PI;
    group.add(this._mouth);

    // Inner mouth
    const innerGeo = new THREE.CircleGeometry(0.07, 16);
    const innerMat = new THREE.MeshStandardMaterial({ color: 0x440000 });
    this._innerMouth = new THREE.Mesh(innerGeo, innerMat);
    this._innerMouth.position.set(0, 0.35, 0.34);
    this._innerMouth.scale.y = 0;
    group.add(this._innerMouth);

    // Nose
    const noseGeo = new THREE.ConeGeometry(0.04, 0.08, 8);
    const noseMat = new THREE.MeshStandardMaterial({ color: 0xeebb88 });
    const nose = new THREE.Mesh(noseGeo, noseMat);
    nose.position.set(0, 0.45, 0.4);
    nose.rotation.x = -Math.PI * 0.5;
    group.add(nose);

    // Eyebrows
    const browGeo = new THREE.BoxGeometry(0.1, 0.015, 0.015);
    const browMat = new THREE.MeshStandardMaterial({ color: 0x4a3728 });
    this._leftBrow = new THREE.Mesh(browGeo, browMat);
    this._leftBrow.position.set(-0.13, 0.66, 0.35);
    group.add(this._leftBrow);
    this._rightBrow = new THREE.Mesh(browGeo, browMat.clone());
    this._rightBrow.position.set(0.13, 0.66, 0.35);
    group.add(this._rightBrow);

    // Eyelids
    const lidGeo = new THREE.SphereGeometry(0.065, 16, 8, 0, Math.PI * 2, 0, Math.PI * 0.5);
    const lidMat = new THREE.MeshStandardMaterial({ color: 0xffcc88 });
    this._leftLid = new THREE.Mesh(lidGeo, lidMat);
    this._leftLid.position.set(-0.13, 0.55, 0.35);
    this._leftLid.rotation.x = -Math.PI * 0.5;
    this._leftLid.scale.y = 0;
    group.add(this._leftLid);
    this._rightLid = new THREE.Mesh(lidGeo, lidMat.clone());
    this._rightLid.position.set(0.13, 0.55, 0.35);
    this._rightLid.rotation.x = -Math.PI * 0.5;
    this._rightLid.scale.y = 0;
    group.add(this._rightLid);

    // Body — VK green
    const bodyGeo = new THREE.CylinderGeometry(0.25, 0.35, 0.7, 16);
    const bodyMat = new THREE.MeshStandardMaterial({ color: 0x76b900 });
    const body = new THREE.Mesh(bodyGeo, bodyMat);
    body.position.set(0, -0.25, 0);
    group.add(body);

    // VK text on body
    const badgeGeo = new THREE.PlaneGeometry(0.15, 0.08);
    const badgeMat = new THREE.MeshStandardMaterial({ color: 0xffffff, side: THREE.DoubleSide });
    const badge = new THREE.Mesh(badgeGeo, badgeMat);
    badge.position.set(0, -0.15, 0.35);
    group.add(badge);

    this.scene.add(group);
    this.avatar = group;
    this._isProceduralAvatar = true;
    this._mouthOpenAmount = 0;
    this._browRaise = 0;

    // Adjust camera for this avatar size
    this.camera.position.set(0, 0.5, 2.5);
    this.camera.lookAt(0, 0.3, 0);
    if (this.controls) {
      this.controls.target.set(0, 0.3, 0);
      this.controls.update();
    }

    console.log('[Avatar] Procedural cartoon avatar created — should be visible now');
  }

  /**
   * Connect TTS audio for lip sync.
   * Uses simple volume tracking — works with any audio source.
   */
  connectAudio(audioElement) {
    this.isSpeaking = true;
    this._currentAudio = audioElement;
    // Move the arms while speaking unless a specific gesture is already set.
    if (this._gesture === 'idle') this.setGesture('talk');

    // Method 1: Try Web Audio API analyser (best quality)
    try {
      if (!this.audioContext || this.audioContext.state === 'closed') {
        this.audioContext = new AudioContext();
      }
      // Resume if suspended (Chrome autoplay policy)
      if (this.audioContext.state === 'suspended') {
        this.audioContext.resume();
      }

      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.5;

      const source = this.audioContext.createMediaElementSource(audioElement);
      source.connect(this.analyser);
      this.analyser.connect(this.audioContext.destination);
      this._lipSyncMode = 'fft';
      console.log('[Avatar] Lip sync: FFT analyser connected');
    } catch (e) {
      // Method 2: Simple volume-based lip sync (always works)
      this.analyser = null;
      this._lipSyncMode = 'volume';
      console.log('[Avatar] Lip sync: using volume fallback');
    }

    audioElement.addEventListener('ended', () => {
      this.isSpeaking = false;
      this._currentAudio = null;
      this._resetVisemes();
      this.setGesture('idle');
    }, { once: true });

    audioElement.addEventListener('pause', () => {
      this.isSpeaking = false;
      this._resetVisemes();
      this.setGesture('idle');
    }, { once: true });
  }

  /**
   * Create audio element from base64 for lip-synced playback.
   */
  createSyncedAudio(base64Audio) {
    const bytes = Uint8Array.from(atob(base64Audio), c => c.charCodeAt(0));
    const isWav = bytes[0] === 0x52 && bytes[1] === 0x49;
    const mime = isWav ? 'audio/wav' : 'audio/mpeg';
    const blob = new Blob([bytes], { type: mime });
    const url = URL.createObjectURL(blob);
    const audio = new Audio();
    audio.crossOrigin = 'anonymous';
    audio.src = url;
    return { audio, url, cleanup: () => URL.revokeObjectURL(url) };
  }

  /**
   * Set avatar emotion from preset.
   */
  setEmotion(emotionName) {
    const emotion = EMOTIONS[emotionName] || EMOTIONS.neutral;
    this.targetEmotion = { ...emotion };
  }

  /**
   * Auto-detect emotion from LLM response text.
   */
  detectEmotion(text) {
    const lower = text.toLowerCase();

    // Pick a body gesture from the same text that drives emotion.
    this.setGesture(this._pickGesture(text));

    for (const [emotion, keywords] of Object.entries(SENTIMENT_MAP)) {
      for (const keyword of keywords) {
        if (lower.includes(keyword)) {
          this.setEmotion(emotion);
          return emotion;
        }
      }
    }

    this.setEmotion('neutral');
    return 'neutral';
  }

  /**
   * Main animation loop.
   */
  _animate() {
    this.animationId = requestAnimationFrame(() => this._animate());

    const delta = this.clock.getDelta();
    this.idleTime += delta;

    // Update animation mixer
    if (this.mixer) this.mixer.update(delta);

    // Update lip sync from audio analysis
    if (this.isSpeaking) {
      if (this._lipSyncMode === 'fft' && this.analyser) {
        this._updateLipSync();
      } else if (this._lipSyncMode === 'volume' || !this.analyser) {
        this._updateLipSyncVolume();
      }
    }

    // Smooth morph target transitions
    this._smoothMorphTargets(delta);

    // Body gestures (arms/spine), blended toward the current gesture pose
    this._updateGestures(delta);

    // Idle animations (blink, breathing, micro head movement)
    this._updateIdleAnimations(delta);

    // Update controls
    if (this.controls) this.controls.update();

    // Render
    this.renderer.render(this.scene, this.camera);
  }

  /**
   * Audio-driven lip sync — maps FFT frequency bands to visemes.
   */
  _updateLipSync() {
    const bufferLength = this.analyser.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLength);
    this.analyser.getByteFrequencyData(dataArray);

    // Extract frequency bands relevant to speech (85-8000 Hz)
    const sampleRate = this.audioContext?.sampleRate || 44100;
    const binWidth = sampleRate / this.analyser.fftSize;

    // Low frequencies (85-300 Hz) — vowels, voiced consonants
    const lowStart = Math.floor(85 / binWidth);
    const lowEnd = Math.floor(300 / binWidth);
    let lowEnergy = 0;
    for (let i = lowStart; i < lowEnd && i < bufferLength; i++) lowEnergy += dataArray[i];
    lowEnergy = lowEnergy / (lowEnd - lowStart) / 255;

    // Mid frequencies (300-2000 Hz) — most speech formants
    const midStart = Math.floor(300 / binWidth);
    const midEnd = Math.floor(2000 / binWidth);
    let midEnergy = 0;
    for (let i = midStart; i < midEnd && i < bufferLength; i++) midEnergy += dataArray[i];
    midEnergy = midEnergy / (midEnd - midStart) / 255;

    // High frequencies (2000-8000 Hz) — fricatives, sibilants
    const highStart = Math.floor(2000 / binWidth);
    const highEnd = Math.floor(8000 / binWidth);
    let highEnergy = 0;
    for (let i = highStart; i < highEnd && i < bufferLength; i++) highEnergy += dataArray[i];
    highEnergy = highEnergy / (highEnd - highStart) / 255;

    // Map to visemes based on frequency profile.
    // Values are kept deliberately low: real speech barely opens the jaw, and
    // stacking several morphs near 1.0 is what makes an avatar gape unnaturally.
    const newVisemes = {};
    const totalEnergy = (lowEnergy + midEnergy + highEnergy) / 3;
    const mouthOpen = Math.min(totalEnergy * 1.8, 0.7);

    if (mouthOpen < 0.06) {
      newVisemes['viseme_sil'] = 1;
    } else if (highEnergy > midEnergy && highEnergy > 0.3) {
      // Fricatives: S, Sh, F, Th (narrow mouth)
      newVisemes['viseme_SS'] = Math.min(highEnergy, 0.5);
      newVisemes['viseme_FF'] = Math.min(highEnergy * 0.5, 0.4);
    } else if (lowEnergy > midEnergy && lowEnergy > 0.2) {
      // Open vowels: A, O
      newVisemes['viseme_aa'] = Math.min(lowEnergy * 0.7, 0.5);
      newVisemes['viseme_O'] = Math.min(lowEnergy * 0.4, 0.4);
    } else if (midEnergy > 0.2) {
      if (midEnergy > 0.5) {
        newVisemes['viseme_E'] = Math.min(midEnergy * 0.6, 0.45);
        newVisemes['viseme_I'] = Math.min(midEnergy * 0.4, 0.35);
      } else {
        newVisemes['viseme_nn'] = Math.min(midEnergy * 0.7, 0.4);
        newVisemes['viseme_DD'] = Math.min(midEnergy * 0.3, 0.3);
      }
    }

    // Drive the jaw gently. ARKit models use jawOpen, Oculus models mouthOpen;
    // set both, kept small so the mouth never gapes.
    newVisemes['jawOpen'] = mouthOpen * 0.5;
    newVisemes['mouthOpen'] = mouthOpen * 0.4;

    this.targetVisemes = newVisemes;
  }

  /**
   * Simple volume-based lip sync — works when FFT analyser fails.
   * Uses audio currentTime to generate rhythmic mouth movement.
   */
  _updateLipSyncVolume() {
    if (!this._currentAudio || this._currentAudio.paused) {
      this.targetVisemes = {};
      return;
    }

    const t = this._currentAudio.currentTime;
    const duration = this._currentAudio.duration || 1;

    // Generate mouth movement from time — simulates speech rhythm
    // Mix multiple frequencies for natural-looking movement
    const wave1 = Math.sin(t * 12) * 0.5 + 0.5;     // ~2Hz — jaw open/close
    const wave2 = Math.sin(t * 18) * 0.3 + 0.3;     // ~3Hz — faster variation
    const wave3 = Math.sin(t * 7) * 0.2 + 0.2;      // ~1Hz — slower modulation
    const combined = Math.min((wave1 + wave2 + wave3) / 3, 1.0);

    // Vary which viseme is active for more natural look
    const phase = (t * 5) % 4;
    const newVisemes = {};

    if (phase < 1) {
      newVisemes['viseme_aa'] = combined * 0.5;
      newVisemes['jawOpen'] = combined * 0.4;
      newVisemes['mouthOpen'] = combined * 0.32;
    } else if (phase < 2) {
      newVisemes['viseme_O'] = combined * 0.45;
      newVisemes['jawOpen'] = combined * 0.32;
    } else if (phase < 3) {
      newVisemes['viseme_E'] = combined * 0.4;
      newVisemes['jawOpen'] = combined * 0.22;
    } else {
      newVisemes['viseme_SS'] = combined * 0.4;
      newVisemes['mouthOpen'] = combined * 0.2;
    }

    this.targetVisemes = newVisemes;
  }

  /**
   * Smoothly interpolate morph targets toward target values.
   */
  _smoothMorphTargets(delta) {
    const lerpSpeed = 12 * delta;

    // ── Procedural avatar: animate mouth, eyes, brows directly ──
    if (this._isProceduralAvatar) {
      let targetMouth = 0;
      for (const [name, val] of Object.entries(this.targetVisemes)) {
        if (name === 'mouthOpen' || name.startsWith('viseme_aa') || name.startsWith('viseme_O') || name.startsWith('viseme_E')) {
          targetMouth = Math.max(targetMouth, val);
        }
      }
      this._mouthOpenAmount += (targetMouth - this._mouthOpenAmount) * Math.min(lerpSpeed, 1);

      if (this._mouth) {
        this._mouth.scale.y = 0.5 + this._mouthOpenAmount * 1.5;
      }
      if (this._innerMouth) {
        this._innerMouth.scale.y = this._mouthOpenAmount;
        this._innerMouth.scale.x = 0.5 + this._mouthOpenAmount * 0.5;
      }

      let targetBrow = 0;
      if (this.targetEmotion['browInnerUp']) targetBrow = this.targetEmotion['browInnerUp'];
      if (this.targetEmotion['browOuterUpLeft']) targetBrow = Math.max(targetBrow, this.targetEmotion['browOuterUpLeft']);
      this._browRaise += (targetBrow - this._browRaise) * Math.min(lerpSpeed * 0.5, 1);
      if (this._leftBrow) this._leftBrow.position.y = 0.66 + this._browRaise * 0.04;
      if (this._rightBrow) this._rightBrow.position.y = 0.66 + this._browRaise * 0.04;

      return;
    }

    // ── Bone-based lip sync (for GLB models without morph targets) ──
    if (this.morphMeshes.length === 0) {
      let targetMouth = 0;
      for (const [name, val] of Object.entries(this.targetVisemes)) {
        if (name === 'mouthOpen' || name.startsWith('viseme_')) {
          targetMouth = Math.max(targetMouth, val);
        }
      }

      // Jaw bone rotation (kept subtle so the mouth does not gape)
      if (this._jawBone) {
        const jawTarget = (this._jawRestRotation || 0) + Math.min(targetMouth, 0.7) * 0.28;
        this._jawBone.rotation.x += (jawTarget - this._jawBone.rotation.x) * Math.min(lerpSpeed, 1);
      }

      // Head movement — DRAMATIC, clearly visible to viewers
      if (this._headBone) {
        // Strong head nod when speaking
        const headNod = targetMouth * 0.25;
        this._headBone.rotation.x += (headNod - this._headBone.rotation.x) * Math.min(lerpSpeed, 1);

        // Head tilts side to side — conversational gesture
        const tilt = Math.sin(Date.now() * 0.003) * targetMouth * 0.12;
        this._headBone.rotation.z += (tilt - this._headBone.rotation.z) * Math.min(lerpSpeed * 0.5, 1);

        // Slight head turn — like looking at you while talking
        const turn = Math.sin(Date.now() * 0.002) * targetMouth * 0.08;
        this._headBone.rotation.y += (turn - this._headBone.rotation.y) * Math.min(lerpSpeed * 0.3, 1);
      }

      // Body movement — VISIBLE sway and lean
      if (this.avatar && this.isSpeaking && targetMouth > 0.05) {
        const sway = Math.sin(Date.now() * 0.0025) * 0.06;
        this.avatar.rotation.y += (sway - this.avatar.rotation.y) * 0.08;

        const lean = Math.sin(Date.now() * 0.002) * 0.03;
        this.avatar.rotation.x += (lean - this.avatar.rotation.x) * 0.08;

        // Breathing pulse
        const pulse = 1.0 + Math.sin(Date.now() * 0.004) * 0.008;
        this.avatar.scale.setScalar(pulse);
      } else if (this.avatar && !this.isSpeaking) {
        this.avatar.rotation.y += (0 - this.avatar.rotation.y) * 0.03;
        this.avatar.rotation.x += (0 - this.avatar.rotation.x) * 0.03;
        this.avatar.scale.setScalar(1.0);
      }

      // Update speaking glow effect via CSS
      this._updateSpeakingGlow(targetMouth);

      return;
    }

    // ── GLB avatar: use morph target influences ──
    for (const mesh of this.morphMeshes) {
      if (!mesh.morphTargetDictionary || !mesh.morphTargetInfluences) continue;

      for (const [name, index] of Object.entries(mesh.morphTargetDictionary)) {
        let target = 0;

        // Viseme target
        if (this.targetVisemes[name] !== undefined) {
          target = Math.max(target, this.targetVisemes[name]);
        }

        // Emotion target
        if (this.targetEmotion[name] !== undefined) {
          target = Math.max(target, this.targetEmotion[name]);
        }

        // Keep any mouth/jaw opening shape within a natural range so the
        // avatar never gapes wide. Other shapes (smile, blink) stay full.
        const n = name.toLowerCase();
        const isOpen = n.includes('jaw') || n.includes('mouthopen') ||
          n.includes('viseme_aa') || n.includes('viseme_o') || n.includes('viseme_u') ||
          n.includes('viseme_ch') || n.includes('funnel') || n.includes('pucker');
        target = Math.min(target, isOpen ? 0.5 : 1);

        // Lerp current toward target
        const current = mesh.morphTargetInfluences[index] || 0;
        mesh.morphTargetInfluences[index] = current + (target - current) * Math.min(lerpSpeed, 1);
      }
    }
  }

  /**
   * Idle animations — natural micro-movements.
   */
  _updateIdleAnimations(delta) {
    // Blinking
    this.blinkTimer += delta;
    if (this.blinkTimer >= this.nextBlink) {
      this.isBlinking = true;
      this.blinkTimer = 0;
      this.nextBlink = 2 + Math.random() * 5;

      // Set blink targets
      this.targetEmotion['eyeBlinkLeft'] = 1;
      this.targetEmotion['eyeBlinkRight'] = 1;

      // Clear blink after duration
      setTimeout(() => {
        if (this._isProceduralAvatar) {
          // Reset procedural eyelids
          if (this._leftLid) this._leftLid.scale.y = 0;
          if (this._rightLid) this._rightLid.scale.y = 0;
        }
        if (!this.targetEmotion['eyeBlinkLeft'] || this.targetEmotion['eyeBlinkLeft'] >= 0.9) {
          delete this.targetEmotion['eyeBlinkLeft'];
          delete this.targetEmotion['eyeBlinkRight'];
        }
        this.isBlinking = false;
      }, this.blinkDuration * 1000);

      // Procedural blink
      if (this._isProceduralAvatar) {
        if (this._leftLid) this._leftLid.scale.y = 1;
        if (this._rightLid) this._rightLid.scale.y = 1;
      }
    }

    // Subtle head bob (breathing)
    if (this.avatar && this.avatar.position) {
      this.headBobPhase += delta * 0.5;
      // Very subtle breathing motion
      const breathe = Math.sin(this.headBobPhase) * 0.002;
      this.avatar.position.y = breathe;
    }
  }

  _resetVisemes() {
    this.targetVisemes = {};
    this._updateSpeakingGlow(0);
  }

  /**
   * Set the current body gesture. One-shot gestures (wave, point, think)
   * auto-return to a talking posture so the avatar does not freeze mid-pose.
   */
  setGesture(name) {
    if (!GESTURE_POSES[name]) name = 'talk';
    this._gesture = name;
    if (this._gestureTimer) { clearTimeout(this._gestureTimer); this._gestureTimer = null; }
    if (name === 'wave' || name === 'point' || name === 'think') {
      this._gestureTimer = setTimeout(() => {
        this._gesture = this.isSpeaking ? 'talk' : 'idle';
      }, 2600);
    }
  }

  /** Choose a gesture from the answer text. */
  _pickGesture(text) {
    const t = (text || '').toLowerCase();
    if (/\b(hi|hello|hey|welcome|greetings|namaste|vanakkam|good morning|good evening|good afternoon)\b/.test(t)) return 'wave';
    if (/\b(show|showing|here|there|look|see|located|location|map|north|south|east|west|near|towards|this place|that place)\b/.test(t)) return 'point';
    if (/\b(let me think|hmm|maybe|perhaps|not sure|i think|considering|interesting|good question)\b/.test(t)) return 'think';
    return 'talk';
  }

  /** Blend arm/spine bones toward the current gesture pose, with small life. */
  _updateGestures(delta) {
    const bones = this._gestureBones;
    if (!bones || Object.keys(bones).length === 0) return;
    const lerp = Math.min(6 * delta, 1);
    const tt = Date.now() / 1000;
    const pose = GESTURE_POSES[this._gesture] || {};

    for (const role of Object.keys(bones)) {
      const bone = bones[role];
      const rest = this._gestureRest[role];
      if (!bone || !rest) continue;
      const d = pose[role] || {};
      let ox = 0, oz = 0;
      // Add a little motion so gestures feel alive, not frozen.
      if (this._gesture === 'wave' && role === 'rForeArm') oz = Math.sin(tt * 8) * 0.35;
      if (this._gesture === 'talk' && (role === 'rForeArm' || role === 'lForeArm')) {
        ox = Math.sin(tt * 3.5 + (role === 'lForeArm' ? 1.2 : 0)) * 0.12;
      }
      const tx = rest.x + (d.x || 0) + ox;
      const ty = rest.y + (d.y || 0);
      const tz = rest.z + (d.z || 0) + oz;
      bone.rotation.x += (tx - bone.rotation.x) * lerp;
      bone.rotation.y += (ty - bone.rotation.y) * lerp;
      bone.rotation.z += (tz - bone.rotation.z) * lerp;
    }
  }

  /**
   * Visual glow around avatar panel when speaking.
   * Makes it OBVIOUS the agent is talking.
   */
  _updateSpeakingGlow(intensity) {
    const container = document.getElementById(this.containerId);
    if (!container) return;
    const parent = container.parentElement;
    if (!parent) return;

    if (intensity > 0.05 && this.isSpeaking) {
      const glow = Math.min(intensity * 30, 15);
      parent.style.boxShadow = `inset 0 0 ${glow}px rgba(118, 185, 0, ${intensity * 0.4})`;
      parent.style.borderColor = `rgba(118, 185, 0, ${intensity * 0.6})`;
    } else {
      parent.style.boxShadow = 'none';
      parent.style.borderColor = '';
    }
  }

  _onResize() {
    const container = document.getElementById(this.containerId);
    if (!container || !this.renderer || !this.camera) return;
    const w = Math.max(container.clientWidth, 300);
    const h = Math.max(container.clientHeight, 400);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  dispose() {
    cancelAnimationFrame(this.animationId);
    if (this._resizeObserver) this._resizeObserver.disconnect();
    if (this.renderer) {
      this.renderer.dispose();
      const container = document.getElementById(this.containerId);
      if (container && this.renderer.domElement.parentNode === container) {
        container.removeChild(this.renderer.domElement);
      }
    }
    this.scene = null;
    this.avatar = null;
    this.morphMeshes = [];
    this.isLoaded = false;
    this._isProceduralAvatar = false;
  }
}