(function () {
  'use strict';

  var sessions = new Map();
  var nextSessionId = 1;

  function waitForIceGathering(pc) {
    if (pc.iceGatheringState === 'complete') {
      return Promise.resolve();
    }
    return new Promise(function (resolve) {
      var settled = false;
      var postHostTimer = null;
      var hardTimer = null;

      function finish() {
        if (settled) return;
        settled = true;
        if (postHostTimer) clearTimeout(postHostTimer);
        if (hardTimer) clearTimeout(hardTimer);
        pc.removeEventListener('icegatheringstatechange', onStateChange);
        pc.removeEventListener('icecandidate', onCandidate);
        resolve();
      }

      function onStateChange() {
        if (pc.iceGatheringState === 'complete') {
          finish();
        }
      }

      function onCandidate(event) {
        if (!event.candidate) {
          finish();
          return;
        }
        var cand = event.candidate.candidate || '';
        if (cand.indexOf(' typ host') !== -1 && !postHostTimer) {
          postHostTimer = setTimeout(finish, 1500);
        }
      }

      pc.addEventListener('icegatheringstatechange', onStateChange);
      pc.addEventListener('icecandidate', onCandidate);
      hardTimer = setTimeout(finish, 3000);
    });
  }

  function attachDataChannel(session, dc) {
    session.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 65536;

    dc.onopen = function () {
      if (session.callbacks && typeof session.callbacks.onOpen === 'function') {
        session.callbacks.onOpen();
      }
    };

    dc.onmessage = function (event) {
      var data = event.data;
      if (!session.callbacks || typeof session.callbacks.onMessage !== 'function') {
        return;
      }
      if (data instanceof ArrayBuffer) {
        session.callbacks.onMessage(new Uint8Array(data));
      } else if (data instanceof Blob) {
        data.arrayBuffer().then(function (buf) {
          if (session.callbacks && typeof session.callbacks.onMessage === 'function') {
            session.callbacks.onMessage(new Uint8Array(buf));
          }
        });
      } else if (typeof data === 'string') {
        var encoded = new TextEncoder().encode(data);
        session.callbacks.onMessage(encoded);
      }
    };

    dc.onclose = function () {
      if (session.callbacks && typeof session.callbacks.onClose === 'function') {
        session.callbacks.onClose();
      }
    };

    dc.onerror = function (event) {
      if (session.callbacks && typeof session.callbacks.onError === 'function') {
        var msg = (event && event.error && event.error.message) || 'datachannel_error';
        session.callbacks.onError(String(msg));
      }
    };
  }

  function clearDisconnectTimer(session) {
    if (session.disconnectTimer) {
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
    }
  }

  function emitIceFailure(session, code) {
    clearDisconnectTimer(session);
    if (session.iceFailureEmitted) return;
    session.iceFailureEmitted = true;
    if (session.callbacks && typeof session.callbacks.onError === 'function') {
      session.callbacks.onError(code);
    }
  }

  function attachPeerConnection(session, pc) {
    session.pc = pc;
    pc.oniceconnectionstatechange = function () {
      var state = pc.iceConnectionState;
      if (state === 'failed') {
        emitIceFailure(session, 'ice_failed');
      } else if (state === 'disconnected') {
        clearDisconnectTimer(session);
        session.disconnectTimer = setTimeout(function () {
          session.disconnectTimer = null;
          if (!sessions.has(session.id)) return;
          if (pc.iceConnectionState === 'disconnected') {
            emitIceFailure(session, 'ice_failed');
          }
        }, 6000);
      } else if (state === 'connected' || state === 'completed') {
        clearDisconnectTimer(session);
      } else if (state === 'closed') {
        clearDisconnectTimer(session);
        if (session.callbacks && typeof session.callbacks.onClose === 'function') {
          session.callbacks.onClose();
        }
      }
    };
    pc.onconnectionstatechange = function () {
      var state = pc.connectionState;
      if (state === 'failed') {
        emitIceFailure(session, 'ice_failed');
      } else if (state === 'connected') {
        clearDisconnectTimer(session);
      }
    };
  }

  window.__mellaryWebRtc = {
    createSession: function (callbacks) {
      var id = 'rtc_' + nextSessionId++;
      sessions.set(id, {
        id: id,
        pc: null,
        dc: null,
        callbacks: callbacks || {},
        iceFailureEmitted: false,
        disconnectTimer: null,
      });
      return id;
    },

    createOffer: async function (sessionId) {
      var session = sessions.get(sessionId);
      if (!session) throw new Error('missing_session');
      if (typeof RTCPeerConnection === 'undefined') {
        throw new Error('webrtc_unsupported');
      }
      var pc = new RTCPeerConnection({ iceServers: [] });
      attachPeerConnection(session, pc);
      var dc = pc.createDataChannel('mellary-sync-v1', { ordered: true });
      attachDataChannel(session, dc);

      var offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIceGathering(pc);
      if (!pc.localDescription || !pc.localDescription.sdp) {
        throw new Error('offer_sdp_missing');
      }
      return pc.localDescription.sdp;
    },

    acceptOfferCreateAnswer: async function (sessionId, offerSdp) {
      var session = sessions.get(sessionId);
      if (!session) throw new Error('missing_session');
      if (typeof RTCPeerConnection === 'undefined') {
        throw new Error('webrtc_unsupported');
      }
      var pc = new RTCPeerConnection({ iceServers: [] });
      attachPeerConnection(session, pc);
      pc.ondatachannel = function (event) {
        if (event && event.channel) {
          attachDataChannel(session, event.channel);
        }
      };

      await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
      var answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceGathering(pc);
      if (!pc.localDescription || !pc.localDescription.sdp) {
        throw new Error('answer_sdp_missing');
      }
      return pc.localDescription.sdp;
    },

    acceptAnswer: async function (sessionId, answerSdp) {
      var session = sessions.get(sessionId);
      if (!session || !session.pc) throw new Error('missing_session');
      await session.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    },

    sendChunk: function (sessionId, chunk) {
      var session = sessions.get(sessionId);
      if (!session || !session.dc || session.dc.readyState !== 'open') {
        throw new Error('channel_not_open');
      }
      var bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      session.dc.send(bytes);
    },

    waitForBufferLow: function (sessionId) {
      var session = sessions.get(sessionId);
      if (!session || !session.dc || session.dc.readyState !== 'open') {
        return Promise.reject(new Error('channel_not_open'));
      }
      var dc = session.dc;
      if (dc.bufferedAmount <= 262144) {
        return Promise.resolve();
      }
      return new Promise(function (resolve) {
        var settled = false;
        var timer = null;
        function finish() {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          dc.removeEventListener('bufferedamountlow', finish);
          resolve();
        }
        dc.addEventListener('bufferedamountlow', finish);
        timer = setTimeout(finish, 10000);
      });
    },

    close: function (sessionId) {
      var session = sessions.get(sessionId);
      if (!session) return;
      sessions.delete(sessionId);
      clearDisconnectTimer(session);
      session.callbacks = null;
      try {
        if (session.dc) session.dc.close();
      } catch (_) {}
      try {
        if (session.pc) session.pc.close();
      } catch (_) {}
    },
  };

  window.__mellaryQrScanner = {
    scanQr: async function (options) {
      var opts = options || {};
      var title = opts.title || 'Scan QR';
      var cancelLabel = opts.cancelLabel || 'Cancel';

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('camera_unavailable');
      }

      var stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
      } catch (err) {
        var name = (err && err.name) || '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          throw new Error('camera_denied');
        }
        throw new Error('camera_unavailable');
      }

      return new Promise(function (resolve) {
        var settled = false;
        var timerId = null;

        var overlay = document.createElement('div');
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.style.cssText =
          'position:fixed;inset:0;z-index:2147483640;background:#090E16;' +
          'display:flex;flex-direction:column;color:#FFFFFF;' +
          'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
          'padding:env(safe-area-inset-top,0px) 16px env(safe-area-inset-bottom,16px) 16px;';

        var header = document.createElement('div');
        header.style.cssText =
          'display:flex;align-items:center;justify-content:space-between;' +
          'min-height:56px;gap:12px;';

        var titleEl = document.createElement('div');
        titleEl.textContent = title;
        titleEl.style.cssText = 'font-size:18px;font-weight:600;';

        var cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.textContent = cancelLabel;
        cancelBtn.style.cssText =
          'min-width:48px;min-height:48px;padding:0 16px;border-radius:12px;' +
          'border:1px solid rgba(255,255,255,0.22);background:rgba(255,255,255,0.12);' +
          'color:#FFFFFF;font-size:15px;font-weight:600;cursor:pointer;';

        header.appendChild(titleEl);
        header.appendChild(cancelBtn);

        var stage = document.createElement('div');
        stage.style.cssText =
          'flex:1;display:flex;align-items:center;justify-content:center;overflow:hidden;position:relative;';

        var video = document.createElement('video');
        video.setAttribute('playsinline', 'true');
        video.playsInline = true;
        video.muted = true;
        video.autoplay = true;
        video.srcObject = stream;
        video.style.cssText =
          'width:100%;max-width:480px;max-height:70vh;border-radius:20px;' +
          'object-fit:cover;background:#000;box-shadow:0 0 0 2px rgba(255,255,255,0.25);';

        stage.appendChild(video);
        overlay.appendChild(header);
        overlay.appendChild(stage);
        document.body.appendChild(overlay);

        var canvas = document.createElement('canvas');
        var ctx = canvas.getContext('2d', { willReadFrequently: true });
        var detector = null;
        if (typeof window.BarcodeDetector === 'function') {
          try {
            detector = new window.BarcodeDetector({ formats: ['qr_code'] });
          } catch (_) {
            detector = null;
          }
        }

        function cleanup(result) {
          if (settled) return;
          settled = true;
          if (timerId) clearInterval(timerId);
          window.removeEventListener('keydown', onKeyDown);
          try {
            stream.getTracks().forEach(function (track) {
              track.stop();
            });
          } catch (_) {}
          if (overlay.parentNode) {
            overlay.parentNode.removeChild(overlay);
          }
          resolve(result);
        }

        function onKeyDown(e) {
          if (e.key === 'Escape') {
            cleanup(null);
          }
        }

        cancelBtn.addEventListener('click', function () {
          cleanup(null);
        });
        window.addEventListener('keydown', onKeyDown);

        video.play().catch(function () {});

        var scanning = false;
        timerId = setInterval(async function () {
          if (settled || scanning || video.readyState < 2) return;
          scanning = true;
          try {
            if (detector) {
              try {
                var barcodes = await detector.detect(video);
                for (var i = 0; i < barcodes.length; i++) {
                  var raw = barcodes[i] && barcodes[i].rawValue;
                  if (typeof raw === 'string' && raw.indexOf('MLW1:') === 0) {
                    cleanup(raw);
                    return;
                  }
                }
              } catch (_) {
                detector = null;
              }
            }

            if (typeof window.jsQR === 'function' && ctx && video.videoWidth > 0) {
              var scale = Math.min(1, 640 / video.videoWidth);
              var w = Math.max(1, Math.round(video.videoWidth * scale));
              var h = Math.max(1, Math.round(video.videoHeight * scale));
              if (canvas.width !== w) canvas.width = w;
              if (canvas.height !== h) canvas.height = h;
              ctx.drawImage(video, 0, 0, w, h);
              var imageData = ctx.getImageData(0, 0, w, h);
              var code = window.jsQR(imageData.data, w, h, {
                inversionAttempts: 'dontInvert',
              });
              if (code && typeof code.data === 'string' && code.data.indexOf('MLW1:') === 0) {
                cleanup(code.data);
                return;
              }
            }
          } finally {
            scanning = false;
          }
        }, 120);
      });
    },
  };
})();
