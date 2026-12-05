export function createRunner(root) {
  const progressIndicator = root.querySelector('[data-progress]');
  const progressPercent = progressIndicator.querySelector('.au2-progress-percent');
  const progressMeter = progressIndicator.querySelector('.au2-progress-meter');
  const progressBar = progressIndicator.querySelector('progress');
  const runnerHome = root.querySelector('.au2-runner-home');
  const runner = root.querySelector('.au2-runner');
  const runnerArt = runner.getContext('2d');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const progressSegments = 16;
  const homeDuration = 190;
  const entranceDelay = 180;
  const retractDuration = 210;
  runnerHome.style.setProperty('--au2-runner-home-duration', `${homeDuration}ms`);
  progressIndicator.style.setProperty('--au2-retract-duration', `${retractDuration}ms`);
  progressMeter.style.setProperty('--au2-progress-segments', progressSegments);

  // Character and animation by Xiao Su Zao Shui. Palette from the approved artwork.
  const runnerPalette = [null, '294055', '307FA1', '6AD4D9', 'B8C0EF', 'FFFFFF', 'FFB28E', 'FFF700',
    'D6D6D6', '1F58A9', 'F8B400', 'F6F6F6', 'FFDEBF', '55CDFF', '828EB6', 'F69E71',
    '2A6389', '234C72', 'E7896F', 'C5C5C5', 'DDDDDD', 'ADADAD', '536D86', '6B839A',
    '181425', '347AB5', '231023', '281529'].map(color => color?.match(/../g).map(channel => parseInt(channel, 16)));
  const runnerFrameCache = new Map();
  let runnerFrames;
  let runnerFinishTimer;
  let runnerIdleTimer;
  let nextRunnerGesture = 0;
  let transferTimer;
  let movementTimer;
  let lastStep = 0;
  let active;
  const runnerIdleGestures = [
    {
      frameDuration: 140,
      frames: [
        { pose: 'cheering', frame: 6 },
        { pose: 'cheering', frame: 2, lift: 2 },
        { pose: 'cheering', frame: 7 },
        { pose: 'cheering', frame: 8, lift: 3 },
        { pose: 'cheering', frame: 10, offset: 2 },
        { pose: 'cheering', frame: 11, offset: 2 },
        { pose: 'cheering', frame: 12 },
      ],
    },
    {
      frameDuration: 145,
      frames: [
        { pose: 'running', frame: 3, offset: 4 },
        { pose: 'running', frame: 4, offset: 8 },
        { pose: 'running', frame: 6, offset: 12 },
        { pose: 'running', frame: 8, offset: 16 },
        { pose: 'running', frame: 0, offset: 20 },
        { pose: 'idle', frame: 0, offset: 24 },
        { pose: 'idle', frame: 0, offset: 24, faceRight: true },
        { pose: 'running', frame: 3, offset: 20, faceRight: true },
        { pose: 'running', frame: 4, offset: 16, faceRight: true },
        { pose: 'running', frame: 6, offset: 12, faceRight: true },
        { pose: 'running', frame: 8, offset: 8, faceRight: true },
        { pose: 'running', frame: 0, offset: 4, faceRight: true },
        { pose: 'idle', frame: 0, faceRight: true },
      ],
    },
  ];

  function drawRunner(pose, step = 0) {
    if (!runnerArt || !runnerFrames) return;
    const frames = runnerFrames[pose];
    const frame = frames[step % frames.length];
    if (!runnerFrameCache.has(frame)) {
      const pixels = runnerArt.createImageData(runner.width, runner.height);
      const encoded = atob(frame);
      let position = 0;
      for (let index = 0; index < encoded.length; index += 2) {
        const end = position + encoded.charCodeAt(index) * 4;
        const color = runnerPalette[encoded.charCodeAt(index + 1)];
        if (color) {
          for (let offset = position; offset < end; offset += 4) {
            pixels.data.set(color, offset);
            pixels.data[offset + 3] = 255;
          }
        }
        position = end;
      }
      runnerFrameCache.set(frame, pixels);
    }
    runnerArt.putImageData(runnerFrameCache.get(frame), 0, 0);
  }

  function resetRunnerIdlePosition() {
    runnerHome.style.removeProperty('--au2-runner-idle-offset');
    runnerHome.style.removeProperty('--au2-runner-idle-lift');
    runnerHome.classList.remove('is-walking-back');
  }

  function playRunnerIdle() {
    clearTimeout(runnerIdleTimer);
    resetRunnerIdlePosition();
    drawRunner('idle');
    if (!runnerArt || !runnerFrames || reducedMotion.matches) return;

    const idleStarted = performance.now();
    let nextBlinkAt = idleStarted + 4000;
    let nextGestureAt = idleStarted + 15_000;

    function schedule() {
      const gestureIsNext = nextGestureAt <= nextBlinkAt;
      const nextAt = gestureIsNext ? nextGestureAt : nextBlinkAt;
      runnerIdleTimer = setTimeout(gestureIsNext ? playGesture : blink, Math.max(0, nextAt - performance.now()));
    }

    function blink() {
      drawRunner('idle', 1);
      runnerIdleTimer = setTimeout(() => {
        drawRunner('idle');
        nextBlinkAt = performance.now() + 4000;
        schedule();
      }, 180);
    }

    function playGesture() {
      nextGestureAt = performance.now() + 15_000;
      const { frames, frameDuration } = runnerIdleGestures[nextRunnerGesture];
      nextRunnerGesture = (nextRunnerGesture + 1) % runnerIdleGestures.length;
      let index = 0;

      function advance() {
        if (index === frames.length) {
          resetRunnerIdlePosition();
          drawRunner('idle');
          nextBlinkAt = performance.now() + 4000;
          schedule();
          return;
        }
        const { pose, frame, offset = 0, lift = 0, faceRight = false } = frames[index++];
        runnerHome.style.setProperty('--au2-runner-idle-offset', `${offset}px`);
        runnerHome.style.setProperty('--au2-runner-idle-lift', `${lift}px`);
        runnerHome.classList.toggle('is-walking-back', faceRight);
        drawRunner(pose, frame);
        runnerIdleTimer = setTimeout(advance, frameDuration);
      }

      advance();
    }

    schedule();
  }

  function hideProgress() {
    clearTimeout(runnerFinishTimer);
    progressIndicator.hidden = true;
    progressIndicator.classList.remove('is-closing');
    if (runnerFrames && !reducedMotion.matches) {
      runnerHome.classList.add('is-rising');
      runnerFinishTimer = setTimeout(() => runnerHome.classList.remove('is-rising'), homeDuration);
    }
    runnerHome.append(runner);
    playRunnerIdle();
  }

  function retract() {
    if (reducedMotion.matches) {
      hideProgress();
      return;
    }
    progressIndicator.classList.add('is-closing');
    runnerFinishTimer = setTimeout(hideProgress, retractDuration);
  }

  function playRunnerFinish() {
    if (!runnerFrames || reducedMotion.matches) {
      retract();
      return;
    }
    const sequence = [
      ['running', lastStep + 1, 140],
      ['stopping', 0, 130],
      ['stopping', 1, 140],
      ...runnerFrames.cheering.map((_, index) => ['cheering', index, 120])
    ];
    let index = 0;

    function advance() {
      if (reducedMotion.matches) {
        hideProgress();
        return;
      }
      if (index === sequence.length) {
        retract();
        return;
      }
      const [pose, frame, delay] = sequence[index++];
      drawRunner(pose, frame);
      runnerFinishTimer = setTimeout(advance, delay);
    }

    runnerFinishTimer = setTimeout(advance, 100);
  }


  function showProgress() {
    clearTimeout(transferTimer);
    transferTimer = undefined;
    progressIndicator.prepend(runner);
    runnerHome.classList.remove('is-sinking', 'is-rising');
    runnerHome.style.removeProperty('--au2-runner-sink-from');
    resetRunnerIdlePosition();
    drawRunner('idle');
    progressIndicator.hidden = false;
    const start = performance.now() + entranceDelay;
    movementTimer = setInterval(() => {
      const elapsed = performance.now() - start;
      if (elapsed < 0 || reducedMotion.matches) return;
      lastStep = Math.floor(elapsed / 100);
      drawRunner('running', lastStep);
    }, 100);
  }

  function showPercent(percent) {
    progressBar.value = percent;
    progressMeter.style.setProperty('--au2-progress-filled', Math.floor(progressBar.position * progressSegments));
    progressPercent.textContent = `${percent}%`;
    progressPercent.hidden = false;
  }

  function update({ id, host, caption, percent }) {
    if (active !== id) {
      active = id;
      lastStep = 0;
      clearTimeout(runnerIdleTimer);
      clearTimeout(runnerFinishTimer);
      clearTimeout(transferTimer);
      clearInterval(movementTimer);
      progressIndicator.classList.remove('is-closing');
      root.querySelector(`[data-progress-host="${host}"]`).append(progressIndicator);
      if (runnerFrames && runner.parentElement === runnerHome && !reducedMotion.matches) {
        if (runnerHome.classList.contains('is-rising')) {
          runnerHome.style.setProperty('--au2-runner-sink-from', getComputedStyle(runner).translate);
          runnerHome.classList.remove('is-rising');
        }
        runnerHome.classList.add('is-sinking');
        transferTimer = setTimeout(showProgress, homeDuration);
      } else {
        showProgress();
      }
    }
    progressBar.setAttribute('aria-label', caption);
    if (Number.isFinite(percent)) {
      showPercent(percent);
    } else {
      progressBar.removeAttribute('value');
      progressPercent.hidden = true;
    }
  }

  function finish(success) {
    if (!active) return;
    active = undefined;
    if (transferTimer !== undefined) showProgress();
    clearInterval(movementTimer);
    if (success) {
      showPercent(100);
      playRunnerFinish();
    } else {
      retract();
    }
  }

  reducedMotion.addEventListener('change', () => {
    if (reducedMotion.matches) {
      runnerHome.classList.remove('is-rising');
      if (active && transferTimer !== undefined) showProgress();
      else if (active) drawRunner('idle');
      else if (!progressIndicator.hidden) hideProgress();
    }
    if (!active && progressIndicator.hidden) playRunnerIdle();
  });

  return {
    update,
    finish,
    load(frames) {
      runnerFrames = frames;
      if (!active) playRunnerIdle();
    }
  };
}
