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
  const npCard = document.querySelector('.np');
  const npStatus = npCard && npCard.querySelector('.np-status');
  const npStatusText = npStatus && npStatus.querySelector('.np-status-text');

  let entered = false;
  let userPaused = false;
  let remotePlaying = false;
  let activeUrl = '';
  let startMs = null;
  let durationMs = 0;
  let unlocking = false;
  let isReadyToPlay = false;
  let isStalled = false;
  let stallTimer = null;
  let failedUrl = '';
  let endedAtTail = false;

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

  const getAudioState = () => {
    const isUnavailable = remotePlaying && (!activeUrl || failedUrl === activeUrl);
    const wantsPlayback = entered && remotePlaying && Boolean(activeUrl) && !isUnavailable && !userPaused && !endedAtTail;
    const isLoading = wantsPlayback && (!isReadyToPlay || isStalled);
    const isPlaying = !unlocking && !isUnavailable && !isLoading && remotePlaying && Boolean(activeUrl) && !audioElement.paused;
    return { isUnavailable, isLoading, isPlaying };
  };

  const syncPlayer = () => {
    const { isUnavailable, isLoading, isPlaying } = getAudioState();
    const hasPlayableTrack = remotePlaying && !isUnavailable;

    if (player && playerToggle) {
      player.classList.toggle('is-loading', isLoading);
      player.classList.toggle('is-unavailable', isUnavailable);
      player.classList.toggle('is-paused', !isPlaying && !isLoading && !isUnavailable);
      player.classList.toggle('is-idle', !remotePlaying);
      playerToggle.disabled = !hasPlayableTrack;

      let label = 'Играть';
      if (!remotePlaying) label = 'На паузе в Spotify';
      else if (isUnavailable) label = 'Аудио недоступно';
      else if (isLoading) label = 'Загрузка аудио (нажми для паузы)';
      else if (isPlaying) label = 'Пауза';

      playerToggle.setAttribute('aria-label', label);
      playerToggle.title = isUnavailable || isLoading ? label : '';
    }

    if (npCard) {
      npCard.classList.toggle('is-audio-loading', isLoading);
    }
    if (npStatus && npStatusText) {
      const showCardStatus = entered && remotePlaying && (isLoading || isUnavailable);
      if (showCardStatus) {
        npStatusText.textContent = isLoading ? 'загрузка…' : 'без звука';
      }
      npStatus.classList.toggle('is-loading', showCardStatus && isLoading);
      npStatus.classList.toggle('is-on', showCardStatus);
    }
  };

  const clearStall = () => {
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
    isStalled = false;
  };

  const scheduleStall = () => {
    if (stallTimer || isStalled) return;
    stallTimer = setTimeout(() => {
      stallTimer = null;
      if (!unlocking && entered && remotePlaying && activeUrl && !userPaused && !audioElement.paused) {
        isStalled = true;
        syncPlayer();
      }
    }, 180);
  };

  const playAudio = () => {
    audioElement.play().catch((err) => {
      if (err && err.name === 'NotAllowedError') {
        userPaused = true;
        clearStall();
        syncPlayer();
      }
    });
  };

  const startTrackLoad = (url) => {
    isReadyToPlay = false;
    endedAtTail = false;
    clearStall();
    audioElement.src = url;
    audioElement.load();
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
        try {
          audioElement.currentTime = targetSec;
          if (audioElement.readyState < 3) isReadyToPlay = false;
        } catch (e) {}
      }
    }
    return true;
  };

  setVolume(readSavedVolume(), false);

  if (player && volumeInput && Math.abs(audioElement.volume - volumeInput.value / 100) > 0.01) {
    player.classList.add('no-volume');
  }

  audioElement.addEventListener('play', syncPlayer);
  audioElement.addEventListener('playing', () => {
    if (unlocking || !activeUrl) return;
    isReadyToPlay = true;
    endedAtTail = false;
    failedUrl = '';
    clearStall();
    syncPlayer();
  });
  audioElement.addEventListener('canplay', () => {
    if (unlocking || !activeUrl) return;
    if (!audioElement.seeking) {
      isReadyToPlay = true;
      clearStall();
      syncPlayer();
    }
  });
  audioElement.addEventListener('seeked', () => {
    if (unlocking || !activeUrl) return;
    if (audioElement.readyState >= 3) {
      isReadyToPlay = true;
      clearStall();
      syncPlayer();
    }
  });
  audioElement.addEventListener('waiting', () => {
    if (unlocking || !activeUrl) return;
    if (isReadyToPlay) {
      scheduleStall();
    }
    syncPlayer();
  });
  audioElement.addEventListener('pause', () => {
    clearStall();
    syncPlayer();
  });
  audioElement.addEventListener('loadedmetadata', () => {
    if (unlocking || !activeUrl) return;
    const canPlay = seekToLive(true);
    if (!canPlay) {
      endedAtTail = true;
      clearStall();
    } else if (entered && remotePlaying && !userPaused) {
      endedAtTail = false;
      playAudio();
    }
    syncPlayer();
  });
  audioElement.addEventListener('ended', () => {
    clearStall();
    endedAtTail = true;
    syncPlayer();
    setTimeout(() => {
      if (window.k1ttyfNowPlaying) window.k1ttyfNowPlaying.refresh();
    }, 600);
  });
  audioElement.addEventListener('error', () => {
    if (unlocking || !activeUrl) return;
    if (audioElement.getAttribute('src') === activeUrl) {
      failedUrl = activeUrl;
      isReadyToPlay = false;
      clearStall();
      syncPlayer();
    }
  });

  if (playerToggle) {
    playerToggle.addEventListener('click', () => {
      const { isUnavailable, isLoading } = getAudioState();
      if (isUnavailable || !remotePlaying || !activeUrl) return;
      if (isLoading || !audioElement.paused) {
        userPaused = true;
        clearStall();
        audioElement.pause();
      } else {
        userPaused = false;
        endedAtTail = false;
        if (audioElement.getAttribute('src') !== activeUrl || audioElement.error) {
          startTrackLoad(activeUrl);
        }
        if (seekToLive(true)) {
          playAudio();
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

      if (remotePlaying && activeUrl && failedUrl !== activeUrl) {
        if (audioElement.getAttribute('src') !== activeUrl || audioElement.error) {
          startTrackLoad(activeUrl);
        }
        if (!userPaused) {
          if (seekToLive(true)) {
            endedAtTail = false;
            playAudio();
          } else {
            endedAtTail = true;
          }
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
          if (activeUrl && failedUrl !== activeUrl) {
            startTrackLoad(activeUrl);
            if (remotePlaying && !userPaused && seekToLive(true)) {
              playAudio();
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
        endedAtTail = false;
        clearStall();
        if (!unlocking && !audioElement.paused) {
          audioElement.pause();
        }
        syncPlayer();
        return;
      }

      startMs = np.startMs != null ? np.startMs : startMs;
      durationMs = np.durationMs || 0;

      if (!np.audioUrl) {
        remotePlaying = true;
        activeUrl = '';
        failedUrl = '';
        isReadyToPlay = false;
        endedAtTail = false;
        clearStall();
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
      if (urlChanged) {
        failedUrl = '';
        endedAtTail = false;
      }

      if (unlocking) {
        if (urlChanged) {
          isReadyToPlay = false;
          clearStall();
        }
        syncPlayer();
        return;
      }

      if (failedUrl === activeUrl) {
        syncPlayer();
        return;
      }

      if (urlChanged || audioElement.error || audioElement.getAttribute('src') !== activeUrl) {
        startTrackLoad(activeUrl);
        if (entered && !userPaused) {
          playAudio();
        }
      } else {
        const canPlay = seekToLive(wasStopped);
        if (canPlay) {
          endedAtTail = false;
          if (entered && !userPaused && audioElement.paused) {
            playAudio();
          }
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
