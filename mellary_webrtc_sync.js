(function () {
  'use strict';

  var sessions = new Map();
  var nextSessionId = 1;
  // STUN servers are used only for ICE address discovery (never relay data);
  // host candidates still have highest priority on local Wi-Fi, while srflx
  // enables P2P hole-punching when LAN UDP is blocked by router AP isolation,
  // hotspot firewalls, or iOS Local Network privacy.
  var ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];

  // Attaches gathering listeners BEFORE setLocalDescription so early host
  // candidates are never missed on fast devices.
  function createIceGatheringWatcher(pc) {
    var settled = false;
    var postHostTimer = null;
    var hardTimer = null;
    var resolveFn = null;
    var promise = new Promise(function (resolve) {
      resolveFn = resolve;
    });

    function finish() {
      if (settled) return;
      settled = true;
      if (postHostTimer) clearTimeout(postHostTimer);
      if (hardTimer) clearTimeout(hardTimer);
      pc.removeEventListener('icegatheringstatechange', onStateChange);
      pc.removeEventListener('icecandidate', onCandidate);
      resolveFn();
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
      if ((cand.indexOf(' typ host') !== -1 || cand.indexOf(' typ srflx') !== -1) && !postHostTimer) {
        postHostTimer = setTimeout(finish, 1200);
      }
    }

    pc.addEventListener('icegatheringstatechange', onStateChange);
    pc.addEventListener('icecandidate', onCandidate);

    return {
      wait: function () {
        if (pc.iceGatheringState === 'complete') {
          finish();
          return promise;
        }
        if (!hardTimer) {
          hardTimer = setTimeout(finish, 3000);
        }
        return promise;
      },
      dispose: finish,
    };
  }

  function emitOpen(session, dc) {
    if (dc && session.dc !== dc) return;
    if (session.openEmitted) return;
    session.openEmitted = true;
    if (session.callbacks && typeof session.callbacks.onOpen === 'function') {
      session.callbacks.onOpen();
    }
  }

  function detachPeerConnection(pc) {
    if (!pc) return;
    pc.oniceconnectionstatechange = null;
    pc.onconnectionstatechange = null;
    pc.ondatachannel = null;
  }

  function detachDataChannel(dc) {
    if (!dc) return;
    dc.onopen = null;
    dc.onmessage = null;
    dc.onclose = null;
    dc.onerror = null;
  }

  function attachDataChannel(session, dc) {
    if (session.dc && session.dc !== dc) {
      detachDataChannel(session.dc);
    }
    session.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 65536;

    // WebKit/Safari can deliver ondatachannel when readyState is already 'open'.
    if (dc.readyState === 'open') {
      emitOpen(session, dc);
    }

    dc.onopen = function () {
      emitOpen(session, dc);
    };

    dc.onmessage = function (event) {
      if (session.dc !== dc) return;
      var data = event.data;
      if (!session.callbacks || typeof session.callbacks.onMessage !== 'function') {
        return;
      }
      if (data instanceof ArrayBuffer) {
        session.callbacks.onMessage(new Uint8Array(data));
      } else if (data instanceof Blob) {
        data.arrayBuffer().then(function (buf) {
          if (session.dc === dc && session.callbacks && typeof session.callbacks.onMessage === 'function') {
            session.callbacks.onMessage(new Uint8Array(buf));
          }
        });
      } else if (typeof data === 'string') {
        var encoded = new TextEncoder().encode(data);
        session.callbacks.onMessage(encoded);
      }
    };

    dc.onclose = function () {
      if (session.dc !== dc) return;
      if (session.callbacks && typeof session.callbacks.onClose === 'function') {
        session.callbacks.onClose();
      }
    };

    dc.onerror = function (event) {
      if (session.dc !== dc) return;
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

  function hasNonMdnsHostCandidate(sdp) {
    if (!sdp) return false;
    var lines = sdp.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (line.indexOf('a=candidate:') !== 0 || line.indexOf(' typ host') === -1) {
        continue;
      }
      var parts = line.split(/\s+/);
      var addr = (parts[4] || '').toLowerCase();
      if (!addr || addr.endsWith('.local') || addr === '0.0.0.0' || addr === '::1' || addr.indexOf('127.') === 0) {
        continue;
      }
      return true;
    }
    return false;
  }

  // Browsers obfuscate private LAN IPv4 addresses behind .local mDNS UUIDs
  // until camera/mic permission has been granted, which breaks direct Wi-Fi
  // WebRTC connections when no STUN server is used. Briefly holding a camera
  // track while gathering host candidates unlocks real LAN IPv4 addresses
  // completely offline with zero external servers.
  async function acquireWarmupCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return null;
    }
    try {
      return await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
    } catch (_) {
      return null;
    }
  }

  function stopMediaStream(stream) {
    if (!stream) return;
    try {
      stream.getTracks().forEach(function (track) {
        track.stop();
      });
    } catch (_) {}
  }

  function describeHostCandidates(sdp) {
    if (!sdp) return 'none';
    var out = [];
    var seen = new Set();
    var lines = sdp.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (line.indexOf('a=candidate:') !== 0 ||
          (line.indexOf(' typ host') === -1 && line.indexOf(' typ srflx') === -1)) {
        continue;
      }
      var parts = line.split(/\s+/);
      var proto = (parts[2] || '').toLowerCase();
      var addr = (parts[4] || '').toLowerCase();
      var port = parts[5] || '?';
      var typ = (parts[7] || '').toLowerCase();
      if (!addr) continue;
      var entry;
      if (addr.endsWith('.local')) {
        entry = proto + ':mdns';
      } else if (addr.indexOf(':') !== -1) {
        entry = (typ === 'srflx' ? 'srflx:' : proto + ':') + 'v6';
      } else {
        var octets = addr.split('.');
        var masked = octets.length === 4 ? octets[0] + '.' + octets[1] + '.' + octets[2] + '.x' : addr;
        entry = (typ === 'srflx' ? 'srflx:' : proto + ':') + masked + ':' + port;
      }
      if (!seen.has(entry)) {
        seen.add(entry);
        out.push(entry);
      }
    }
    return out.slice(0, 4).join(',') || 'none';
  }

  function pushState(arr, val) {
    if (!val) return;
    if (arr.length === 0 || arr[arr.length - 1] !== val) {
      arr.push(val);
      if (arr.length > 6) arr.shift();
    }
  }

  function splitSdpCandidates(sdp) {
    var baseLines = [];
    var candidates = [];
    var mid = '0';
    var lines = (sdp || '').split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      if (line.indexOf('a=mid:') === 0) {
        var parsedMid = line.slice(6).trim();
        if (parsedMid) mid = parsedMid;
      }
      if (line.indexOf('a=candidate:') === 0) {
        candidates.push(line.slice(2));
        continue;
      }
      if (line === 'a=end-of-candidates') {
        continue;
      }
      baseLines.push(line);
    }
    return {
      sdp: baseLines.join('\r\n') + '\r\n',
      candidates: candidates,
      mid: mid,
    };
  }

  async function applyRemoteDescriptionWithCandidates(
    pc,
    type,
    rawSdp,
    deferCandidates,
  ) {
    var parsed = splitSdpCandidates(rawSdp);
    await pc.setRemoteDescription({ type: type, sdp: parsed.sdp });
    if (deferCandidates) {
      return {
        added: 0,
        failed: 0,
        deferred: parsed.candidates.length,
        parsed: parsed,
      };
    }
    var added = 0;
    var failed = 0;
    for (var i = 0; i < parsed.candidates.length; i++) {
      try {
        await pc.addIceCandidate({
          candidate: parsed.candidates[i],
          sdpMid: parsed.mid,
          sdpMLineIndex: 0,
        });
        added++;
      } catch (_) {
        failed++;
      }
    }
    try {
      await pc.addIceCandidate(null);
    } catch (_) {}
    return { added: added, failed: failed, deferred: 0, parsed: parsed };
  }

  async function collectPairSummary(pc) {
    if (!pc || typeof pc.getStats !== 'function') return '';
    try {
      var stats = await Promise.race([
        pc.getStats(),
        new Promise(function (resolve) { setTimeout(function () { resolve(null); }, 400); }),
      ]);
      if (!stats) return '';
      var best = null;
      var pairCount = 0;
      var lc = 0;
      var rc = 0;
      stats.forEach(function (r) {
        if (r.type === 'local-candidate') lc++;
        else if (r.type === 'remote-candidate') rc++;
        else if (r.type === 'candidate-pair') {
          pairCount++;
          if (!best || r.nominated || (r.requestsSent || 0) > (best.requestsSent || 0)) {
            best = r;
          }
        }
      });
      var counts = 'lc:' + lc + ' rc:' + rc + ' p:' + pairCount;
      if (!best) return counts;
      return counts + ' ' + (best.state || '?') +
        ' tx:' + (best.requestsSent || 0) + '/' + (best.packetsSent || 0) +
        ' rx:' + (best.requestsReceived || 0) + '/' + (best.responsesReceived || 0);
    } catch (_) {
      return '';
    }
  }

  async function emitIceFailure(session, code, trigger) {
    clearDisconnectTimer(session);
    if (session.iceFailureEmitted) return;
    session.iceFailureEmitted = true;
    var pc = session.pc;
    var pairInfo = await collectPairSummary(pc);
    var iceH = session.iceHist && session.iceHist.length ? session.iceHist.join('>') : (pc && pc.iceConnectionState) || '?';
    var connH = session.connHist && session.connHist.length ? session.connHist.join('>') : (pc && pc.connectionState) || '?';
    var dtlsH = session.dtlsHist && session.dtlsHist.length ? session.dtlsHist.join('>') : '';
    var detail = code + (trigger ? '[' + trigger + ']' : '') +
      '\nice:' + iceH +
      '\nconn:' + connH;
    if (dtlsH) detail += '\ndtls:' + dtlsH;
    if (pairInfo) detail += '\n' + pairInfo;
    if (session.midStats) detail += '\nmid:' + session.midStats;
    if (session.addIceInfo) detail += '\nadd:' + session.addIceInfo;
    if (session.localSummary || session.remoteSummary) {
      detail += '\nL:' + (session.localSummary || '?') + '\nR:' + (session.remoteSummary || '?');
    }
    if (session.callbacks && typeof session.callbacks.onError === 'function') {
      session.callbacks.onError(detail);
    }
  }

  function attachPeerConnection(session, pc) {
    if (session.pc && session.pc !== pc) {
      detachPeerConnection(session.pc);
    }
    session.pc = pc;
    session.iceHist = [];
    session.connHist = [];
    session.dtlsHist = [];
    session.midStats = '';
    if (session.midStatsTimer) {
      clearTimeout(session.midStatsTimer);
      session.midStatsTimer = null;
    }
    pushState(session.iceHist, pc.iceConnectionState);
    pushState(session.connHist, pc.connectionState);
    pc.oniceconnectionstatechange = function () {
      if (session.pc !== pc) return;
      var state = pc.iceConnectionState;
      pushState(session.iceHist, state);
      if (state === 'checking' && !session.midStatsTimer) {
        session.midStatsTimer = setTimeout(function () {
          if (!sessions.has(session.id) || session.pc !== pc) return;
          collectPairSummary(pc).then(function (summary) {
            if (sessions.has(session.id) && session.pc === pc && summary) {
              session.midStats = summary;
            }
          });
        }, 2500);
      }
      if (state === 'failed') {
        emitIceFailure(session, 'ice_failed', 'ice');
      } else if (state === 'disconnected') {
        clearDisconnectTimer(session);
        session.disconnectTimer = setTimeout(function () {
          session.disconnectTimer = null;
          if (!sessions.has(session.id) || session.pc !== pc) return;
          if (pc.iceConnectionState === 'disconnected') {
            emitIceFailure(session, 'ice_failed', 'disc');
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
      if (session.pc !== pc) return;
      var state = pc.connectionState;
      pushState(session.connHist, state);
      if (pc.sctp && pc.sctp.transport && !session.dtlsBound) {
        session.dtlsBound = true;
        var dtls = pc.sctp.transport;
        pushState(session.dtlsHist, dtls.state);
        dtls.onstatechange = function () {
          if (session.pc !== pc) return;
          pushState(session.dtlsHist, dtls.state);
        };
      }
      if (state === 'failed') {
        emitIceFailure(session, 'ice_failed', 'conn');
      } else if (state === 'connected') {
        clearDisconnectTimer(session);
      }
    };
  }

  function peekSignalType(raw) {
    if (typeof raw !== 'string' || raw.indexOf('MLW1:') !== 0) return null;
    var body = raw.slice(5).trim();
    if (!body || body.length > 16384) return null;
    try {
      var b64 = body.replace(/-/g, '+').replace(/_/g, '/');
      var mod = b64.length % 4;
      if (mod) b64 += '===='.slice(mod);
      var parsed = JSON.parse(atob(b64));
      if (parsed && (parsed.t === 'offer' || parsed.t === 'answer')) {
        return parsed.t;
      }
    } catch (_) {}
    return null;
  }

  window.__mellaryWebRtc = {
    createSession: function (callbacks) {
      var id = 'rtc_' + nextSessionId++;
      sessions.set(id, {
        id: id,
        pc: null,
        dc: null,
        callbacks: callbacks || {},
        openEmitted: false,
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
      var warmupStream = await acquireWarmupCamera();
      try {
        var pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        attachPeerConnection(session, pc);
        var dc = pc.createDataChannel('mellary-sync-v1', { ordered: true });
        attachDataChannel(session, dc);

        var watcher = createIceGatheringWatcher(pc);
        try {
          var offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          await watcher.wait();
        } finally {
          watcher.dispose();
        }
        if (!pc.localDescription || !pc.localDescription.sdp) {
          throw new Error('offer_sdp_missing');
        }
        session.localSummary = describeHostCandidates(pc.localDescription.sdp);
        return pc.localDescription.sdp;
      } finally {
        stopMediaStream(warmupStream);
      }
    },

    acceptOfferCreateAnswer: async function (sessionId, offerSdp) {
      var session = sessions.get(sessionId);
      if (!session) throw new Error('missing_session');
      if (typeof RTCPeerConnection === 'undefined') {
        throw new Error('webrtc_unsupported');
      }
      session.remoteSummary = describeHostCandidates(offerSdp);

      async function gatherAnswer() {
        var oldDc = session.dc;
        var oldPc = session.pc;
        session.dc = null;
        session.pc = null;
        session.dtlsBound = false;
        session.openEmitted = false;
        session.iceFailureEmitted = false;
        clearDisconnectTimer(session);
        if (oldDc) {
          detachDataChannel(oldDc);
          try { oldDc.close(); } catch (_) {}
        }
        if (oldPc) {
          detachPeerConnection(oldPc);
          try { oldPc.close(); } catch (_) {}
        }
        if (session.responderCandTimer) {
          clearTimeout(session.responderCandTimer);
          session.responderCandTimer = null;
        }
        var pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        attachPeerConnection(session, pc);
        pc.ondatachannel = function (event) {
          if (session.pc !== pc) return;
          if (event && event.channel) {
            attachDataChannel(session, event.channel);
          }
        };
        var addResult = await applyRemoteDescriptionWithCandidates(
          pc,
          'offer',
          offerSdp,
          true,
        );
        session.addIceInfo = 'deferred:' + addResult.deferred;
        var watcher = createIceGatheringWatcher(pc);
        try {
          var answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          await watcher.wait();
        } finally {
          watcher.dispose();
        }
        if (!pc.localDescription || !pc.localDescription.sdp) {
          throw new Error('answer_sdp_missing');
        }
        // Wait 3s so fast LAN scans connect immediately via prflx, then add
        // offer candidates so the responder also punches NAT/firewall pinholes
        // for srflx/strict mobile networks.
        var deferredParsed = addResult.parsed;
        session.responderCandTimer = setTimeout(async function () {
          session.responderCandTimer = null;
          if (!sessions.has(session.id) || session.pc !== pc || session.openEmitted) {
            return;
          }
          var added = 0;
          var failed = 0;
          for (var i = 0; i < deferredParsed.candidates.length; i++) {
            if (!sessions.has(session.id) || session.pc !== pc || session.openEmitted) {
              return;
            }
            try {
              await pc.addIceCandidate({
                candidate: deferredParsed.candidates[i],
                sdpMid: deferredParsed.mid,
                sdpMLineIndex: 0,
              });
              added++;
            } catch (_) {
              failed++;
            }
          }
          session.addIceInfo = added + ' ok/' + failed + ' err (3s)';
        }, 3000);
        return pc.localDescription.sdp;
      }

      var sdp = await gatherAnswer();
      // On strict Safari/WebKit, stopping the QR scanner stream before
      // createAnswer can re-enable .local mDNS obfuscation. Retry once while
      // briefly holding a camera track only if no real host IP was gathered,
      // and always return the SDP matching the active session.pc.
      if (!hasNonMdnsHostCandidate(sdp)) {
        var warmupStream = await acquireWarmupCamera();
        if (warmupStream) {
          try {
            sdp = await gatherAnswer();
          } finally {
            stopMediaStream(warmupStream);
          }
        }
      }
      session.localSummary = describeHostCandidates(sdp);
      return sdp;
    },

    acceptAnswer: async function (sessionId, answerSdp) {
      var session = sessions.get(sessionId);
      if (!session || !session.pc) throw new Error('missing_session');
      session.remoteSummary = describeHostCandidates(answerSdp);
      var addResult = await applyRemoteDescriptionWithCandidates(
        session.pc,
        'answer',
        answerSdp,
        false,
      );
      session.addIceInfo = addResult.added + ' ok/' + addResult.failed + ' err';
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
      if (session.midStatsTimer) {
        clearTimeout(session.midStatsTimer);
        session.midStatsTimer = null;
      }
      if (session.responderCandTimer) {
        clearTimeout(session.responderCandTimer);
        session.responderCandTimer = null;
      }
      var dc = session.dc;
      var pc = session.pc;
      session.dc = null;
      session.pc = null;
      session.callbacks = null;
      detachDataChannel(dc);
      detachPeerConnection(pc);
      try {
        if (dc) dc.close();
      } catch (_) {}
      try {
        if (pc) pc.close();
      } catch (_) {}
    },
  };

  window.__mellaryQrScanner = {
    scanQr: async function (options) {
      var opts = options || {};
      var title = opts.title || 'Scan QR';
      var cancelLabel = opts.cancelLabel || 'Cancel';
      var defaultHint = opts.hint || 'Mellary QR';
      var expectedType = opts.expectedType || null;
      var wrongTypeHint = opts.wrongTypeHint || 'Wrong QR step';

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('camera_unavailable');
      }

      var stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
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
        var hintTimerId = null;
        var scanTick = 0;

        var overlay = document.createElement('div');
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.style.cssText =
          'position:fixed;inset:0;z-index:2147483640;background:#06090F;' +
          'display:flex;flex-direction:column;color:#F5F7FB;' +
          'font-family:"Roboto",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;' +
          'padding:max(env(safe-area-inset-top,0px),12px) 16px max(env(safe-area-inset-bottom,16px),16px) 16px;';

        var header = document.createElement('div');
        header.style.cssText =
          'display:flex;align-items:center;gap:12px;min-height:48px;';

        var cancelIconBtn = document.createElement('button');
        cancelIconBtn.type = 'button';
        cancelIconBtn.setAttribute('aria-label', cancelLabel);
        cancelIconBtn.innerHTML =
          '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
        cancelIconBtn.style.cssText =
          'width:44px;height:44px;border-radius:999px;flex-shrink:0;' +
          'display:flex;align-items:center;justify-content:center;' +
          'border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.1);' +
          'color:#F5F7FB;cursor:pointer;padding:0;';

        var titleEl = document.createElement('div');
        titleEl.textContent = title;
        titleEl.style.cssText = 'font-size:17px;font-weight:600;letter-spacing:-0.01em;';

        header.appendChild(cancelIconBtn);
        header.appendChild(titleEl);

        var stage = document.createElement('div');
        stage.style.cssText =
          'flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;' +
          'gap:16px;overflow:hidden;position:relative;padding:12px 0;';

        var frame = document.createElement('div');
        frame.style.cssText =
          'position:relative;width:min(84vw,320px);aspect-ratio:1/1;border-radius:26px;' +
          'overflow:hidden;background:#000;border:1px solid rgba(255,255,255,0.14);';

        var video = document.createElement('video');
        video.setAttribute('playsinline', 'true');
        video.playsInline = true;
        video.muted = true;
        video.autoplay = true;
        video.srcObject = stream;
        video.style.cssText =
          'width:100%;height:100%;object-fit:cover;display:block;';

        frame.appendChild(video);

        var corners = [
          'top:12px;left:12px;border-top:3px solid #5C89C7;border-left:3px solid #5C89C7;border-top-left-radius:14px;',
          'top:12px;right:12px;border-top:3px solid #5C89C7;border-right:3px solid #5C89C7;border-top-right-radius:14px;',
          'bottom:12px;left:12px;border-bottom:3px solid #5C89C7;border-left:3px solid #5C89C7;border-bottom-left-radius:14px;',
          'bottom:12px;right:12px;border-bottom:3px solid #5C89C7;border-right:3px solid #5C89C7;border-bottom-right-radius:14px;',
        ];
        for (var ci = 0; ci < corners.length; ci++) {
          var corner = document.createElement('div');
          corner.style.cssText =
            'position:absolute;width:28px;height:28px;pointer-events:none;' + corners[ci];
          frame.appendChild(corner);
        }

        var hintEl = document.createElement('div');
        hintEl.textContent = defaultHint;
        hintEl.style.cssText =
          'padding:8px 14px;border-radius:999px;font-size:13px;font-weight:500;' +
          'color:#E2E8F2;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.14);' +
          'text-align:center;max-width:92%;';

        stage.appendChild(frame);
        stage.appendChild(hintEl);

        var footer = document.createElement('div');
        footer.style.cssText = 'display:flex;justify-content:center;padding-top:4px;';

        var cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.textContent = cancelLabel;
        cancelBtn.style.cssText =
          'width:100%;max-width:340px;height:48px;border-radius:18px;' +
          'border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.1);' +
          'color:#F5F7FB;font-size:14px;font-weight:600;cursor:pointer;';

        footer.appendChild(cancelBtn);

        overlay.appendChild(header);
        overlay.appendChild(stage);
        overlay.appendChild(footer);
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

        function showWrongTypeHint() {
          hintEl.textContent = wrongTypeHint;
          hintEl.style.color = '#FFD6D6';
          hintEl.style.background = 'rgba(209, 67, 67, 0.28)';
          hintEl.style.borderColor = 'rgba(255, 130, 130, 0.5)';
          if (hintTimerId) clearTimeout(hintTimerId);
          hintTimerId = setTimeout(function () {
            hintTimerId = null;
            hintEl.textContent = defaultHint;
            hintEl.style.color = '#E2E8F2';
            hintEl.style.background = 'rgba(255,255,255,0.1)';
            hintEl.style.borderColor = 'rgba(255,255,255,0.14)';
          }, 2200);
        }

        function handleCandidateRaw(raw) {
          if (typeof raw !== 'string' || raw.indexOf('MLW1:') !== 0) {
            return false;
          }
          if (expectedType) {
            var actualType = peekSignalType(raw);
            if (actualType && actualType !== expectedType) {
              showWrongTypeHint();
              return false;
            }
          }
          cleanup(raw);
          return true;
        }

        function cleanup(result) {
          if (settled) return;
          settled = true;
          if (timerId) clearInterval(timerId);
          if (hintTimerId) clearTimeout(hintTimerId);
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
        cancelIconBtn.addEventListener('click', function () {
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
                  if (handleCandidateRaw(raw)) return;
                }
              } catch (_) {
                detector = null;
              }
            }

            if (typeof window.jsQR === 'function' && ctx && video.videoWidth > 0 && video.videoHeight > 0) {
              var vw = video.videoWidth;
              var vh = video.videoHeight;
              // Alternate between a crisp center-square crop (matching the
              // viewfinder for dense MLW1 QR codes on iOS Safari) and a full
              // frame pass when the user holds the phone slightly further back.
              var useCenterCrop = (scanTick++ % 2) === 0;
              var sx = 0;
              var sy = 0;
              var sw = vw;
              var sh = vh;
              var maxDim = 1024;
              if (useCenterCrop) {
                var side = Math.min(vw, vh);
                sx = Math.round((vw - side) / 2);
                sy = Math.round((vh - side) / 2);
                sw = side;
                sh = side;
                maxDim = 960;
              }
              var scale = Math.min(1, maxDim / Math.max(sw, sh));
              var dw = Math.max(1, Math.round(sw * scale));
              var dh = Math.max(1, Math.round(sh * scale));
              if (canvas.width !== dw) canvas.width = dw;
              if (canvas.height !== dh) canvas.height = dh;
              ctx.drawImage(video, sx, sy, sw, sh, 0, 0, dw, dh);
              var imageData = ctx.getImageData(0, 0, dw, dh);
              var code = window.jsQR(imageData.data, dw, dh, {
                inversionAttempts: 'dontInvert',
              });
              if (code && handleCandidateRaw(code.data)) {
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
