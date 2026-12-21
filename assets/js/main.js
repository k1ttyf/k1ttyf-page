(function () {
  const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
  const DEFAULT_VOLUME = 10;
  const DRIFT_SEC = 3.5;

  const audioElement = new Audio();
  audioElement.preload = 'auto';
  audioElement.loop = false;

  const player = document.querySelector('.player');
  const playerToggle = player && player.querySelector('.player-toggle');
  const volumeInput = player && player.querySelector('.player-volume');
  const volumeValue = player && player.querySelector('.player-value');

  let entered = false;
  let userPaused = false;
  let remotePlaying = false;
  let activeUrl = '';
  let startMs = null;
  let durationMs = 0;
  let unlocking = false;

  const readSavedVolume = () => {
    try {
      const saved = parseInt(localStorage.getItem('k1ttyf-volume'), 10);
      return saved >= 0 && saved <= 100 ? saved : DEFAULT_VOLUME;
    } catch (e) {
      return DEFAULT_VOLUME;
    }
  };

  const setVolume = (percent, save) => {
    audioElement.volume = percent / 100;
    if (volumeInput) {
      volumeInput.value = percent;
      volumeInput.style.setProperty('--fill', percent + '%');
    }
    if (volumeValue) volumeValue.textContent = percent + '%';
    if (save) {
      try { localStorage.setItem('k1ttyf-volume', String(percent)); } catch (e) {}
    }
  };

  const syncPlayer = () => {
    if (!player || !playerToggle) return;
    const hasTrack = remotePlaying && Boolean(activeUrl);
    const isPlaying = !unlocking && hasTrack && !audioElement.paused;
    player.classList.toggle('is-paused', !isPlaying);
    player.classList.toggle('is-idle', !hasTrack);
    playerToggle.disabled = !hasTrack;
    playerToggle.setAttribute(
      'aria-label',
      !hasTrack ? 'На паузе в Spotify' : (isPlaying ? 'Пауза' : 'Играть'),
    );
  };

  const seekToLive = (force) => {
    if (startMs == null || !activeUrl || unlocking) return true;
    const targetSec = Math.max(0, (Date.now() - startMs) / 1000);
    const dur = Number.isFinite(audioElement.duration) && audioElement.duration > 0
      ? audioElement.duration
      : (durationMs > 0 ? durationMs / 1000 : 0);

    if (dur > 0 && targetSec >= dur - 0.35) {
      audioElement.pause();
      return false;
    }
    if (audioElement.readyState >= 1) {
      if (force || Math.abs(audioElement.currentTime - targetSec) > DRIFT_SEC) {
        try { audioElement.currentTime = targetSec; } catch (e) {}
      }
    }
    return true;
  };

  setVolume(readSavedVolume(), false);

  if (player && volumeInput && Math.abs(audioElement.volume - volumeInput.value / 100) > 0.01) {
    player.classList.add('no-volume');
  }

  audioElement.addEventListener('play', syncPlayer);
  audioElement.addEventListener('pause', syncPlayer);
  audioElement.addEventListener('loadedmetadata', () => {
    if (unlocking || !activeUrl) return;
    const canPlay = seekToLive(true);
    if (canPlay && entered && remotePlaying && !userPaused) {
      audioElement.play().catch(() => {});
    }
    syncPlayer();
  });
  audioElement.addEventListener('ended', () => {
    syncPlayer();
    setTimeout(() => {
      if (window.k1ttyfNowPlaying) window.k1ttyfNowPlaying.refresh();
    }, 600);
  });

  if (playerToggle) {
    playerToggle.addEventListener('click', () => {
      if (!remotePlaying || !activeUrl) return;
      if (!audioElement.paused) {
        userPaused = true;
        audioElement.pause();
      } else {
        userPaused = false;
        if (audioElement.getAttribute('src') !== activeUrl || audioElement.error) {
          audioElement.src = activeUrl;
          audioElement.load();
        }
        if (seekToLive(true)) {
          audioElement.play().catch(() => {});
        }
      }
      syncPlayer();
    });
  }

  if (volumeInput) {
    volumeInput.addEventListener('input', () => {
      setVolume(parseInt(volumeInput.value, 10), true);
    });
  }

  syncPlayer();

  window.k1ttyfAudio = {
    isEntered: () => entered,
    enter() {
      if (entered) return;
      entered = true;

      if (remotePlaying && activeUrl) {
        if (audioElement.getAttribute('src') !== activeUrl || audioElement.error) {
          audioElement.src = activeUrl;
          audioElement.load();
        }
        if (seekToLive(true) && !userPaused) {
          audioElement.play().catch(() => {});
        }
      } else {
        unlocking = true;
        const prevVol = audioElement.volume;
        audioElement.muted = true;
        audioElement.src = SILENT_WAV;
        const finishUnlock = () => {
          if (!unlocking) return;
          unlocking = false;
          audioElement.pause();
          audioElement.muted = false;
          audioElement.volume = prevVol;
          if (activeUrl) {
            audioElement.src = activeUrl;
            audioElement.load();
            if (remotePlaying && !userPaused && seekToLive(true)) {
              audioElement.play().catch(() => {});
            }
          } else {
            audioElement.removeAttribute('src');
          }
          syncPlayer();
        };
        audioElement.play().then(finishUnlock, finishUnlock);
      }
      syncPlayer();
    },
    sync(np) {
      if (!np || !np.playing) {
        remotePlaying = false;
        if (!unlocking && !audioElement.paused) {
          audioElement.pause();
        }
        syncPlayer();
        return;
      }

      startMs = np.startMs != null ? np.startMs : startMs;
      durationMs = np.durationMs || 0;

      if (!np.audioUrl) {
        remotePlaying = false;
        activeUrl = '';
        if (!unlocking) {
          audioElement.pause();
          audioElement.removeAttribute('src');
          audioElement.load();
        }
        syncPlayer();
        return;
      }

      const urlChanged = activeUrl !== np.audioUrl;
      const wasStopped = !remotePlaying;
      remotePlaying = true;
      activeUrl = np.audioUrl;

      if (unlocking) {
        syncPlayer();
        return;
      }

      if (urlChanged || audioElement.error || audioElement.getAttribute('src') !== activeUrl) {
        audioElement.src = activeUrl;
        audioElement.load();
        if (entered && !userPaused) {
          audioElement.play().catch(() => {});
        }
      } else {
        const canPlay = seekToLive(wasStopped);
        if (canPlay && entered && !userPaused && audioElement.paused) {
          audioElement.play().catch(() => {});
        }
      }
      syncPlayer();
    },
  };

  document.addEventListener('DOMContentLoaded', function () {
    const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const fontsLoaded = document.fonts
      ? Promise.all([
          document.fonts.load('500 48px "Geist"'),
          document.fonts.load('400 12px "Geist Mono"'),
        ]).catch(() => {})
      : Promise.resolve();
    const timeout = new Promise((resolve) => setTimeout(resolve, 1500));

    Promise.race([fontsLoaded, timeout]).then(() => {
      requestAnimationFrame(() => document.documentElement.classList.add('is-ready'));
    });

    const clickScreen = document.querySelector('.click');
    const block = document.querySelector('.block');
    const blockTitle = block.querySelector('h1');
    const blockParagraph = block.querySelector('.info p');

    const awesomeEffect = (options) => {
      let element = options.el;
      let result = '';
      let text = options.text;
      let possibleChars = options.possible ? options.possible : 'ABCDEFASIRUWJFCKSJHYWRKJEsdfskdjfk-+*/|}{[]~\\":;?/.><=+-_)(*&^%$#@!)}';
      let delay = options.delay ? options.delay : 70;

      const setText = (index, newText) => {
        setTimeout(() => {
          element.innerText = newText;
        }, index * delay);
      };

      for (let i = 0; i < text.length + 1; i++) {
        result = text.substr(0, i);
        for (let j = i; j < text.length; j++) {
          result += possibleChars.charAt(Math.floor(Math.random() * possibleChars.length));
        }
        setText(i, result);
        result = '';
      }
    };

    const awesomeEffectTitle = (options) => {
      let text = options.text;
      let possibleChars = options.possible ? options.possible : 'ABCDEFASIRUWJFCKSJHYWRKJEsdfskdjfk-+*/|}{[]~\\":;?/.><=+-_)(*&^%$#@!)}';
      let delay = options.delay ? options.delay : 70;

      const setTitle = (index, newText) => {
        setTimeout(() => {
          document.title = newText;
        }, index * delay);
      };

      for (let i = 0; i < text.length + 1; i++) {
        let result = text.substr(0, i);
        for (let j = i; j < text.length; j++) {
          result += possibleChars.charAt(Math.floor(Math.random() * possibleChars.length));
        }
        setTitle(i, result);
      }

      setTimeout(() => {
        document.title = text;
      }, text.length * delay);
    };

    const bgVideo = document.querySelector('.bg-video');
    const loadingLabel = clickScreen.querySelector('.loading');
    let revealed = false;

    const showVideo = () => {
      if (!revealed || !bgVideo.getAttribute('src')) return;
      bgVideo.play().catch(() => {});
    };

    const setVideoSource = (url) => {
      bgVideo.src = url;
      showVideo();
    };

    const loadBackground = async () => {
      const src = bgVideo.dataset.src;

      bgVideo.addEventListener('playing', () => {
        bgVideo.classList.add('is-on');
        if (prefersReducedMotion) bgVideo.pause();
      });

      bgVideo.addEventListener('error', () => {
        if (bgVideo.src.startsWith('blob:')) setVideoSource(src);
      });

      const saveData = navigator.connection && navigator.connection.saveData;
      if (prefersReducedMotion || saveData) {
        setVideoSource(src);
        return;
      }

      loadingLabel.hidden = false;
      try {
        const response = await fetch(src);
        if (!response.ok || !response.body) throw new Error('fetch failed');

        const total = parseInt(response.headers.get('content-length'), 10) || 0;
        const reader = response.body.getReader();
        const chunks = [];
        let received = 0;

        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.length;
          if (total) {
            loadingLabel.textContent = 'загрузка фона ' + Math.min(99, Math.floor(received / total * 100)) + '%';
          }
        }

        setVideoSource(URL.createObjectURL(new Blob(chunks, { type: 'video/mp4' })));
      } catch (e) {
        setVideoSource(src);
      }
      loadingLabel.hidden = true;
    };

    if (bgVideo) loadBackground();

    const reveal = () => {
      if (revealed) return;
      revealed = true;

      window.k1ttyfAudio.enter();

      if (bgVideo) showVideo();
      clickScreen.classList.add('is-leaving');

      setTimeout(() => {
        clickScreen.hidden = true;
        block.hidden = false;
        block.classList.add('is-in');
      }, 240);

      if (prefersReducedMotion) return;

      const blockTitleText = blockTitle.textContent;
      const blockParagraphText = blockParagraph.textContent;
      const documentTitle = document.title;

      setInterval(function () {
        awesomeEffect({ el: blockTitle, text: blockTitleText });
        awesomeEffect({ el: blockParagraph, text: blockParagraphText });
        awesomeEffectTitle({ text: documentTitle });
      }, 2500);
    };

    clickScreen.addEventListener('click', reveal);
    clickScreen.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        reveal();
      }
    });
  });
})();
