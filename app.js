(function () {
  'use strict';

  var MESSAGE_READY = 'english-lab-shadow-ready';
  var MESSAGE_RESULT = 'english-lab-shadow-result';
  var MESSAGE_ACCEPTED = 'english-lab-shadow-accepted';
  var MESSAGE_SESSION = 'english-lab-shadow-session';
  var MESSAGE_NAVIGATE = 'english-lab-shadow-navigate';
  var MESSAGE_FINISH = 'english-lab-shadow-finish';
  var MESSAGE_LOOKUP = 'english-lab-shadow-pronunciation-lookup';
  var MESSAGE_PRONUNCIATIONS = 'english-lab-shadow-pronunciations';
  var MESSAGE_TRANSCRIBE = 'english-lab-shadow-transcribe';
  var MESSAGE_TRANSCRIPT = 'english-lab-shadow-transcript';
  var AUTO_ADVANCE_SCORE = .95;
  var AUTO_ADVANCE_STORAGE = 'english-lab-shadow-auto-advance';
  var params = new URLSearchParams(location.hash.replace(/^#/, ''));
  // iPhone/iPad: nhận dạng giọng nói của trình duyệt chỉ chạy 1 lần mỗi tab (Safari lẫn Chrome; từ lượt 2 micro
  // mở nhưng thu toàn im lặng, tải lại trang cũng không gỡ). Nên tự thu âm rồi nhờ English Lab (Gemini) chép thành chữ.
  var IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var session = params.get('session') || '';
  var returnOrigin = validOrigin(params.get('returnOrigin'));
  var lesson = null;
  var currentIndex = 0;
  var recognition = null;
  var recognitionFinished = false;
  var userStopped = false;
  var samplePlayedAt = 0;   // chẩn đoán: iPhone có thể mất micro sau khi vừa phát audio mẫu
  var retryTimer = null;
  var stopTimer = null;
  var recording = null;     // iPhone: lượt thu âm đang chạy
  var transcribeWait = {};  // iPhone: đoạn ghi âm đang chờ English Lab chép thành chữ
  var transcribeSeq = 0;
  var sessionNo = 0;        // chẩn đoán: lượt nghe thứ mấy trong trang (iPhone hay hỏng từ lượt 2)
  var prevRec = null;       // chẩn đoán: lượt trước đã báo kết thúc chưa lúc mở lượt mới     // trần chờ trình duyệt trả câu cuối sau khi người dùng bấm dừng
  var results = {};
  var passed = {};
  var pronunciations = {};
  var requestedWords = {};
  var pronunciationRequest = 0;
  var pronunciationBatches = {};
  var pronunciationAudio = null;
  var autoAdvance = true;
  var slow = false;
  var hiddenText = false;
  var player = null;
  var playerReady = false;
  var playerFailed = false;
  var audioPoll = null;
  var advanceTimer = null;
  var connectionTimer = null;

  var el = {
    empty: document.getElementById('emptyState'),
    emptyEyebrow: document.getElementById('emptyEyebrow'),
    emptyTitle: document.getElementById('emptyTitle'),
    emptyHint: document.getElementById('emptyHint'),
    practice: document.getElementById('practiceState'),
    summary: document.getElementById('summaryState'),
    lesson: document.getElementById('lessonLabel'),
    progress: document.getElementById('progressLabel'),
    progressFill: document.getElementById('progressFill'),
    videoStage: document.getElementById('videoStage'),
    target: document.getElementById('targetText'),
    translation: document.getElementById('translationText'),
    ipa: document.getElementById('ipaText'),
    scriptCard: document.querySelector('.script-card'),
    sample: document.getElementById('sampleButton'),
    sampleLabel: document.getElementById('sampleLabel'),
    speed: document.getElementById('speedButton'),
    hide: document.getElementById('hideButton'),
    autoAdvance: document.getElementById('autoAdvanceToggle'),
    recorder: document.getElementById('recorder'),
    statusTitle: document.getElementById('statusTitle'),
    statusHint: document.getElementById('statusHint'),
    record: document.getElementById('recordButton'),
    recordLabel: document.getElementById('recordLabel'),
    result: document.getElementById('resultPanel'),
    dial: document.getElementById('scoreDial'),
    score: document.getElementById('scoreValue'),
    scoreTitle: document.getElementById('scoreTitle'),
    words: document.getElementById('wordResult'),
    mistakeHint: document.getElementById('mistakeHint'),
    heard: document.getElementById('heardText'),
    retry: document.getElementById('retryButton'),
    nextResult: document.getElementById('nextResultButton'),
    sendStatus: document.getElementById('sendStatus'),
    previous: document.getElementById('previousButton'),
    next: document.getElementById('nextButton'),
    summaryPassed: document.getElementById('summaryPassed'),
    summaryTotal: document.getElementById('summaryTotal'),
    summaryHint: document.getElementById('summaryHint'),
    retryMissed: document.getElementById('retryMissedButton'),
    close: document.getElementById('closeButton')
  };

  try { autoAdvance = localStorage.getItem(AUTO_ADVANCE_STORAGE) !== 'false'; } catch (e) {}
  el.autoAdvance.checked = autoAdvance;

  function validOrigin(value) {
    if (!value) return '';
    try {
      var url = new URL(value);
      if (url.protocol !== 'https:' && url.hostname !== 'localhost') return '';
      return url.origin;
    } catch (e) { return ''; }
  }

  function words(value) {
    return String(value || '').toLowerCase()
      .replace(/[’']/g, "'")
      .replace(/[^a-z0-9' ]+/g, ' ')
      .split(/\s+/).filter(Boolean);
  }

  function compare(expected, heard) {
    var targetWords = words(expected);
    var heardWords = words(heard);
    var flags = targetWords.map(function () { return false; });
    var cursor = 0;
    for (var i = 0; i < targetWords.length; i++) {
      for (var k = cursor; k < heardWords.length && k < cursor + 4; k++) {
        if (heardWords[k] === targetWords[i]) {
          flags[i] = true;
          cursor = k + 1;
          break;
        }
      }
    }
    var correct = flags.filter(Boolean).length;
    return { score: targetWords.length ? correct / targetWords.length : 0, flags: flags };
  }

  function safeLesson(raw) {
    if (!raw || !Array.isArray(raw.lines)) return null;
    var lines = raw.lines.slice(0, 500).map(function (line) {
      var text = String(line && line.text || '').trim().slice(0, 2000);
      return {
        text: text,
        vi: String(line && line.vi || '').trim().slice(0, 2000),
        t: line && line.t != null && isFinite(Number(line.t)) ? Math.max(0, Number(line.t)) : null,
        end: line && line.end != null && isFinite(Number(line.end)) ? Math.max(0, Number(line.end)) : null
      };
    }).filter(function (line) { return words(line.text).length >= 1; });   // phần Nói của chặng học gửi từng từ đơn
    if (!lines.length) return null;
    var videoId = /^[A-Za-z0-9_-]{11}$/.test(String(raw.videoId || '')) ? String(raw.videoId) : '';
    var pronunciationMap = {};
    Object.keys(raw.pronunciations || {}).slice(0, 300).forEach(function (key) {
      var normalized = String(key || '').toLowerCase().trim();
      var value = raw.pronunciations[key];
      if (!normalized || !value) return;
      pronunciationMap[normalized] = typeof value === 'string'
        ? { ipa: value, audio: '', source: 'vocab' }
        : {
            ipa: String(value.ipa || '').trim().slice(0, 200),
            audio: String(value.audio || '').trim().slice(0, 1000),
            source: String(value.source || 'vocab').slice(0, 30)
          };
    });
    return {
      id: String(raw.id || '').slice(0, 200),
      topic: String(raw.topic || 'Shadowing').slice(0, 300),
      videoId: videoId,
      startIndex: Math.max(0, Math.min(lines.length - 1, Number(raw.startIndex) || 0)),
      pronunciations: pronunciationMap,
      lines: lines
    };
  }

  function sendToGas(message) {
    if (!window.opener || window.opener.closed || !returnOrigin || !session) return false;
    window.opener.postMessage(Object.assign({ session: session, version: 2 }, message), returnOrigin);
    return true;
  }

  function currentLine() {
    return lesson && lesson.lines[currentIndex] ? lesson.lines[currentIndex] : null;
  }

  function buildWordSegments(flags) {
    var tokens = currentLine().text.split(/\s+/);
    var segments = [], activeMiss = null, flagIndex = 0;
    tokens.forEach(function (raw) {
      var normalized = words(raw);
      var tokenFlags = flags.slice(flagIndex, flagIndex + normalized.length);
      flagIndex += normalized.length;
      var correct = !normalized.length || tokenFlags.every(Boolean);
      if (correct) {
        activeMiss = null;
        segments.push({ correct: true, label: raw });
        return;
      }
      if (!activeMiss) {
        activeMiss = { correct: false, labels: [], words: [] };
        segments.push(activeMiss);
      }
      activeMiss.labels.push(raw);
      activeMiss.words = activeMiss.words.concat(normalized);
    });
    return segments.map(function (segment) {
      if (segment.correct) return segment;
      segment.label = segment.labels.join(' ');
      segment.key = segment.words.join(' ');
      return segment;
    });
  }

  function stripIpa(value) {
    return String(value || '').trim().replace(/^\/+|\/+$/g, '').trim();
  }

  function pronunciationFor(segment) {
    var direct = pronunciations[segment.key];
    if (direct && direct.ipa) return direct;
    var entries = segment.words.map(function (word) { return pronunciations[word]; });
    if (entries.length && entries.every(function (entry) { return entry && entry.ipa; })) {
      return {
        ipa: '/' + entries.map(function (entry) { return stripIpa(entry.ipa); }).join(' ') + '/',
        audio: entries.length === 1 ? entries[0].audio : '',
        source: entries.some(function (entry) { return entry.source === 'ai'; }) ? 'ai' : 'dictionary'
      };
    }
    return null;
  }

  function playMistake(segment) {
    stopAudio();
    var pronunciation = pronunciationFor(segment);
    var audioUrl = pronunciation && String(pronunciation.audio || '');
    if (audioUrl) {
      audioUrl = audioUrl.indexOf('//') === 0 ? 'https:' + audioUrl : audioUrl.replace(/^http:/, 'https:');
      try {
        pronunciationAudio = new Audio(audioUrl);
        pronunciationAudio.addEventListener('error', function () { speakPhrase(segment.label); }, { once: true });
        var started = pronunciationAudio.play();
        if (started && typeof started.catch === 'function') started.catch(function () { speakPhrase(segment.label); });
        return;
      } catch (e) {}
    }
    speakPhrase(segment.label);
  }

  function speakPhrase(text) {
    if (!window.speechSynthesis) return;
    var utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'en-US'; utterance.rate = .78;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
  }

  // GAS tra tối đa 16 từ mỗi lượt → câu dài được chia thành nhiều lô
  function lookupWords(list) {
    var missing = [];
    list.forEach(function (word) {
      if (/^[a-z][a-z'-]{0,39}$/.test(word) && !requestedWords[word] && missing.indexOf(word) === -1) missing.push(word);
    });
    for (var i = 0; i < missing.length; i += 16) {
      var batch = missing.slice(i, i + 16);
      batch.forEach(function (word) { requestedWords[word] = 'pending'; });
      pronunciationRequest++;
      var requestId = String(pronunciationRequest);
      pronunciationBatches[requestId] = batch;
      if (!sendToGas({ type: MESSAGE_LOOKUP, requestId: requestId, words: batch })) {
        batch.forEach(function (word) { requestedWords[word] = 'done'; });
      }
    }
  }

  function requestMissingPronunciations(segments) {
    var missing = [];
    segments.filter(function (segment) { return !segment.correct; }).forEach(function (segment) {
      segment.words.forEach(function (word) {
        var pronunciation = pronunciations[word];
        if (!pronunciation || !pronunciation.ipa || !pronunciation.audio) missing.push(word);
      });
    });
    lookupWords(missing);
  }

  // Một dòng IPA cho cả câu đang đọc; từ chưa tra xong hiện "…", tra không ra thì giữ nguyên chữ
  function renderIpa() {
    var line = currentLine();
    var list = line ? words(line.text) : [];
    lookupWords(list.filter(function (word) { return !(pronunciations[word] && pronunciations[word].ipa); }));
    var waiting = false, ai = false;
    var parts = list.map(function (word) {
      var entry = pronunciations[word];
      if (entry && entry.ipa) { if (entry.source === 'ai') ai = true; return stripIpa(entry.ipa); }
      if (requestedWords[word] === 'pending') { waiting = true; return '…'; }
      return word;
    });
    el.ipa.hidden = !parts.length;
    el.ipa.textContent = parts.length ? '/' + parts.join(' ') + '/' : '';
    el.ipa.classList.toggle('loading', waiting);
    el.ipa.title = ai ? 'Có từ dùng IPA tham khảo do AI bổ sung' : '';
  }

  function renderWords(result) {
    result.segments = result.segments || buildWordSegments(result.flags);
    requestMissingPronunciations(result.segments);
    var hasMistakes = false;
    el.words.textContent = '';
    result.segments.forEach(function (segment, index, list) {
      if (segment.correct) {
        var span = document.createElement('span');
        span.className = 'ok';
        span.textContent = segment.label + (index < list.length - 1 ? ' ' : '');
        el.words.appendChild(span);
        return;
      }
      hasMistakes = true;
      var pronunciation = pronunciationFor(segment);
      var button = document.createElement('button');
      var label = document.createElement('span');
      var ipa = document.createElement('small');
      var waiting = segment.words.some(function (word) { return requestedWords[word] === 'pending'; });
      button.type = 'button';
      button.className = 'mistake-token' + (waiting ? ' loading' : '');
      button.title = 'Nghe phát âm: ' + segment.label;
      button.setAttribute('aria-label', 'Nghe phát âm ' + segment.label + (pronunciation && pronunciation.ipa ? ', ' + pronunciation.ipa : ''));
      label.textContent = segment.label;
      ipa.textContent = pronunciation && pronunciation.ipa
        ? pronunciation.ipa + (pronunciation.source === 'ai' ? ' · AI' : '')
        : waiting ? 'Đang lấy IPA…' : 'Chưa có IPA';
      if (pronunciation && pronunciation.source === 'ai') {
        ipa.title = 'IPA tham khảo do AI bổ sung';
      }
      button.appendChild(label); button.appendChild(ipa);
      button.addEventListener('click', function () { playMistake(segment); });
      el.words.appendChild(button);
      if (index < list.length - 1) el.words.appendChild(document.createTextNode(' '));
    });
    el.mistakeHint.hidden = !hasMistakes;
  }

  function renderResult(result) {
    var percent = Math.round(result.score * 100);
    el.recorder.hidden = true;
    el.result.hidden = false;
    el.dial.style.setProperty('--score', percent);
    el.score.textContent = percent;
    el.scoreTitle.textContent = percent >= 80 ? 'Câu nói đã rõ và đủ ý' : percent >= 50 ? 'Gần đạt — sửa các từ đỏ' : 'Nghe mẫu rồi thử lại';
    el.heard.textContent = '“' + result.heard + '”';
    el.nextResult.textContent = currentIndex >= lesson.lines.length - 1 ? 'Xem kết quả phiên' : 'Câu tiếp theo';
    renderWords(result);
  }

  function setStatus(title, hint, isListening) {
    el.statusTitle.textContent = title;
    el.statusHint.textContent = hint;
    el.recorder.classList.toggle('listening', !!isListening);
    el.recordLabel.textContent = isListening ? 'Dừng và chấm' : 'Bắt đầu nói';
  }

  function errorMessage(code) {
    var messages = {
      'not-allowed': 'Micro đang bị chặn. Hãy cho phép quyền micro trong cài đặt trình duyệt rồi thử lại.',
      'service-not-allowed': 'Trình duyệt không cho phép dịch vụ nhận dạng giọng nói trên trang này.',
      'audio-capture': 'Không tìm thấy micro đang hoạt động.',
      'no-speech': 'Chưa nghe thấy giọng nói. Hãy đưa micro gần hơn và thử lại.',
      'network': 'Dịch vụ nhận dạng đang mất kết nối. Hãy kiểm tra mạng và thử lại.'
    };
    return messages[code] || 'Không thể nhận dạng giọng nói lúc này. Hãy thử lại.';
  }

  function stopRecognition() {
    clearTimeout(retryTimer);
    retryTimer = null;
    clearTimeout(stopTimer);
    if (recording) { cleanupRecording(recording); recording = null; el.recorder.classList.remove('listening'); }
    if (transcribeWait.id) { clearTimeout(transcribeWait.timer); transcribeWait = {}; el.record.disabled = false; }
    if (!recognition) return;
    // Lượt cũ phải chết hẳn: sự kiện báo muộn của nó (iPhone hay báo aborted/end trễ) không được chen vào lượt sau
    recognition.dead = true;
    // Lượt đã chấm xong thì để trình duyệt tự đóng; abort() thêm lần nữa trên WebKit có thể kéo hỏng lượt kế tiếp
    if (!recognitionFinished) try { recognition.abort(); } catch (e) {}
    recognitionFinished = true;
    el.record.disabled = false;
    recognition = null;
    el.recorder.classList.remove('listening');
  }

  function useRecorder() {
    return IS_IOS && !!session && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
      && !!(window.AudioContext || window.webkitAudioContext);
  }

  function cleanupRecording(turn) {
    try { if (turn.node) { turn.node.onaudioprocess = null; turn.node.disconnect(); } } catch (e) {}
    try { if (turn.stream) turn.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
    try { if (turn.ctx && turn.ctx.state !== 'closed') turn.ctx.close(); } catch (e) {}
  }

  function toggleRecording() {
    if (recording) { finishRecording('bấm dừng'); return; }
    if (transcribeWait.id) return;
    stopAudio();
    clearTimeout(advanceTimer);
    var Ctx = window.AudioContext || window.webkitAudioContext;
    var turn = recording = { chunks: [], frames: 0, speechFrames: 0, silentMs: 0, peak: 0, floor: 0, startedAt: Date.now(), index: currentIndex };
    turn.ctx = new Ctx();   // tạo ngay trong lúc chạm để iPhone cho chạy âm thanh
    try { turn.ctx.resume(); } catch (e) {}
    setStatus('Đang mở micro…', 'Cho phép micro nếu iPhone hỏi.', true);
    navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).then(function (stream) {
      if (recording !== turn) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
      turn.stream = stream;
      turn.startedAt = Date.now();
      var source = turn.ctx.createMediaStreamSource(stream);
      turn.node = turn.ctx.createScriptProcessor(4096, 1, 1);
      turn.node.onaudioprocess = function (event) { onRecordFrame(turn, event.inputBuffer.getChannelData(0)); };
      source.connect(turn.node);
      turn.node.connect(turn.ctx.destination);   // phải nối ra loa thì ScriptProcessor mới chạy; đầu ra để trống nên không vọng tiếng
      setStatus('Đang nghe bạn nói…', 'Đọc hết câu rồi ngừng nói để tự chấm, hoặc bấm “Dừng và chấm”.', true);
    }).catch(function (err) {
      if (recording !== turn) return;
      cleanupRecording(turn);
      recording = null;
      var name = err && err.name || String(err);
      setStatus('Không mở được micro', (name === 'NotAllowedError'
        ? 'Micro đang bị chặn. Hãy cho phép micro cho trang này trong cài đặt trình duyệt rồi thử lại.'
        : 'Đóng các ứng dụng đang dùng micro rồi thử lại.') + ' (mã lỗi: ' + name + ')', false);
    });
  }

  // Tự dừng khi đã nghe giọng rồi im ~1,4s (giống nhận dạng của trình duyệt); 9s chưa nghe gì hoặc quá 30s cũng dừng
  function onRecordFrame(turn, data) {
    if (recording !== turn) return;
    turn.chunks.push(new Float32Array(data));
    var sum = 0;
    for (var i = 0; i < data.length; i++) sum += data[i] * data[i];
    var rms = Math.sqrt(sum / data.length);
    if (rms > turn.peak) turn.peak = rms;
    turn.frames++;
    if (turn.frames <= 3) { turn.floor = Math.max(turn.floor, rms); return; }
    var threshold = Math.max(.02, Math.min(turn.floor * 2.5, .08));
    if (rms > threshold) { turn.speechFrames++; turn.silentMs = 0; }
    else if (turn.speechFrames >= 3) turn.silentMs += data.length / turn.ctx.sampleRate * 1000;
    var elapsed = Date.now() - turn.startedAt;
    if (turn.speechFrames >= 3 && turn.silentMs >= 1400) finishRecording('tự dừng');
    else if (turn.speechFrames < 3 && elapsed > 9000) finishRecording('không nghe thấy');
    else if (elapsed > 30000) finishRecording('quá 30s');
  }

  function finishRecording(reason) {
    var turn = recording;
    if (!turn) return;
    recording = null;
    var rate = turn.ctx.sampleRate;
    cleanupRecording(turn);
    el.recorder.classList.remove('listening');
    var diag = ' (' + reason + ' · ' + ((Date.now() - turn.startedAt) / 1000).toFixed(1) + 's · âm lượng đỉnh ' + turn.peak.toFixed(3) + ')';
    if (turn.speechFrames < 3) {
      setStatus('Chưa nghe thấy giọng nói', 'Micro không bắt được tiếng nói. Đưa máy gần miệng hơn, đọc to rồi thử lại.' + diag, false);
      return;
    }
    var id = 'tr' + (++transcribeSeq) + '-' + Date.now();
    var payload = encodeWav(turn.chunks, rate, 16000);
    el.record.disabled = true;
    setStatus('Đang chấm…', 'AI đang nghe lại câu bạn vừa nói.', false);
    transcribeWait = {
      id: id, index: turn.index, diag: diag,
      timer: setTimeout(function () {
        if (transcribeWait.id !== id) return;
        transcribeWait = {};
        el.record.disabled = false;
        setStatus('Chấm quá lâu', 'English Lab chưa trả kết quả sau 30 giây. Giữ tab English Lab mở rồi thử lại.' + diag, false);
      }, 30000)
    };
    if (!sendToGas({ type: MESSAGE_TRANSCRIBE, requestId: id, data: payload })) {
      clearTimeout(transcribeWait.timer);
      transcribeWait = {};
      el.record.disabled = false;
      setStatus('Mất kết nối với English Lab', 'Đóng phòng luyện rồi mở lại từ màn Shadowing.' + diag, false);
    }
  }

  // WAV 16 kHz mono 16-bit (Gemini đọc được WAV; mp4 của iPhone thì không chắc) → base64
  function encodeWav(chunks, rate, target) {
    var length = 0, offset = 0;
    chunks.forEach(function (chunk) { length += chunk.length; });
    var all = new Float32Array(length);
    chunks.forEach(function (chunk) { all.set(chunk, offset); offset += chunk.length; });
    var ratio = rate / target, outLength = Math.floor(length / ratio);
    var buffer = new ArrayBuffer(44 + outLength * 2), view = new DataView(buffer);
    var text = function (at, value) { for (var k = 0; k < value.length; k++) view.setUint8(at + k, value.charCodeAt(k)); };
    text(0, 'RIFF'); view.setUint32(4, 36 + outLength * 2, true); text(8, 'WAVE'); text(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, target, true); view.setUint32(28, target * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    text(36, 'data'); view.setUint32(40, outLength * 2, true);
    for (var i = 0; i < outLength; i++) {
      var from = Math.floor(i * ratio), to = Math.min(length, Math.floor((i + 1) * ratio)), sum = 0;
      for (var j = from; j < to; j++) sum += all[j];
      var sample = Math.max(-1, Math.min(1, to > from ? sum / (to - from) : 0));
      view.setInt16(44 + i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    }
    var bytes = new Uint8Array(buffer), binary = '';
    for (var b = 0; b < bytes.length; b += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(b, b + 0x8000));
    return btoa(binary);
  }

  function startRecognition(retry) {
    var attempt = retry === true ? 1 : 0;   // lượt bấm nút truyền vào Event → 0
    var retryPending = !!retryTimer && !attempt;
    clearTimeout(retryTimer);
    retryTimer = null;
    var SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!window.isSecureContext) {
      setStatus('Trang chưa chạy qua HTTPS', 'Micro chỉ hoạt động trên kết nối an toàn.', false);
      return;
    }
    if (useRecorder()) { toggleRecording(); return; }
    if (!SpeechRecognition) {
      setStatus('Trình duyệt chưa hỗ trợ', 'Hãy mở trang này bằng Chrome hoặc Edge phiên bản mới.', false);
      el.record.disabled = true;
      return;
    }
    if (recognition) {
      // Bấm "Dừng và chấm": người dùng đã nói xong → luôn chấm, không phó mặc cho trình duyệt.
      // iPhone hay vứt câu cuối khi stop() (báo aborted hoặc im luôn), nên chỉ đợi tối đa 1,2s để lấy bản chốt.
      if (userStopped) return;
      userStopped = true;
      var stopping = recognition;
      setStatus('Đang chấm…', 'Đang lấy trọn câu bạn vừa nói.', false);
      el.record.disabled = true;
      try { stopping.stop(); } catch (e) {}
      // Đã có chữ thì chấm sau 1,2s; chưa có chữ nào thì đợi bản chốt lâu hơn (tới 3,5s) rồi mới báo
      stopTimer = setTimeout(function () {
        if (recognition !== stopping || recognitionFinished) return;
        if (stopping.hasText()) { stopping.finishNow(); return; }
        stopTimer = setTimeout(function () {
          if (recognition !== stopping || recognitionFinished) return;
          stopping.finishNow();
        }, 2300);
      }, 1200);
      return;
    }
    if (retryPending) {
      // Đang chờ bật lại micro mà người dùng bấm dừng → huỷ, không mở lượt nghe mới
      setStatus('Sẵn sàng thử lại', 'Bấm micro rồi đọc câu.', false);
      return;
    }
    stopAudio();
    el.record.disabled = false;
    recognitionFinished = false;
    userStopped = false;
    var startedAt = Date.now();
    var prevEnded = !prevRec || prevRec.ended ? '' : ' · lượt trước chưa đóng';
    sessionNo++;
    var rec = recognition = new SpeechRecognition();
    prevRec = rec;
    // Chẩn đoán: micro có mở không (audio), có thu được âm không (sound), có nhận ra giọng không (speech)
    var got = { audio: false, sound: false, speech: false };
    recognition.onaudiostart = function () { got.audio = true; };
    recognition.onsoundstart = function () { got.sound = true; };
    recognition.onspeechstart = function () { got.speech = true; };
    recognition.lang = 'en-US';
    recognition.continuous = false;
    // Safari/Chrome trên iPhone (cùng lõi WebKit) hay vứt kết quả cuối khi bấm dừng rồi báo lỗi "aborted".
    // Nhận cả chữ nghe được dọc đường, giữ bản dài nhất để vẫn chấm được khi trình duyệt huỷ.
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    var heardSoFar = '';
    rec.hasText = function () { return !!heardSoFar; };
    var mark = function (ok) { return ok ? '✓' : '✗'; };
    // Mã chẩn đoán gắn vào mọi lời báo lỗi, để biết iPhone hỏng ở khâu nào
    var diag = function (code) {
      var secs = (Date.now() - startedAt) / 1000;
      var sinceSample = samplePlayedAt ? Math.round((startedAt - samplePlayedAt) / 1000) : -1;
      return ' (mã lỗi: ' + code + ' · ' + secs.toFixed(1) + 's · lượt ' + sessionNo
        + (userStopped ? ' · đã bấm dừng' : '') + (attempt ? ' · đã thử lại' : '') + prevEnded
        + ' · mic' + mark(got.audio) + ' âm' + mark(got.sound) + ' giọng' + mark(got.speech)
        + (sinceSample >= 0 && sinceSample < 120 ? ' · phát mẫu ' + sinceSample + 's trước' : ' · chưa phát mẫu') + ')';
    };
    var settle = function () {
      if (rec.dead || recognitionFinished || !heardSoFar) return false;
      showResult(heardSoFar);
      return true;
    };
    // Trình duyệt không trả gì sau khi bấm dừng: chấm bằng chữ đã nghe, hoặc báo chưa nghe được chữ nào
    rec.finishNow = function () {
      if (rec.dead || recognitionFinished) return;
      if (!settle()) {
        recognitionFinished = true;
        el.record.disabled = false;
        setStatus('Chưa ghi nhận được câu nói', 'Chưa nghe được chữ nào trước khi bạn bấm dừng. Đọc to, đọc hết câu rồi mới bấm dừng.' + diag('không phản hồi'), false);
      }
      rec.dead = true;
      if (recognition === rec) recognition = null;
      try { rec.abort(); } catch (e) {}
    };
    recognition.onstart = function () {
      setStatus('Đang nghe bạn nói…', 'Đọc hết câu rồi ngừng nói để tự chấm, hoặc bấm “Dừng và chấm”.', true);
    };
    recognition.onresult = function (event) {
      if (rec.dead) return;
      var parts = [], isFinal = true;
      for (var i = 0; i < event.results.length; i++) {
        parts.push(String(event.results[i][0] && event.results[i][0].transcript || '').trim());
        if (!event.results[i].isFinal) isFinal = false;
      }
      var text = parts.join(' ').replace(/\s+/g, ' ').trim();
      // Bản chốt (final) luôn được dùng, kể cả khi ngắn hơn bản tạm — trình duyệt đã sửa lại chữ
      if (text && (isFinal || text.length >= heardSoFar.length)) heardSoFar = text;
      if (isFinal && heardSoFar && !recognitionFinished) showResult(heardSoFar);
    };
    recognition.onerror = function (event) {
      if (rec.dead || settle() || recognitionFinished) return;
      clearTimeout(stopTimer);
      el.record.disabled = false;
      var secs = (Date.now() - startedAt) / 1000;
      // iPhone hay huỷ lượt nghe ngay khi loa vừa phát audio mẫu → tự bật lại micro một lần
      if (event.error === 'aborted' && !userStopped && !attempt && secs < 2) {
        rec.dead = true;
        if (recognition === rec) recognition = null;
        setStatus('Đang bật lại micro…', 'Chờ một chút rồi đọc câu.', true);
        retryTimer = setTimeout(function () { startRecognition(true); }, 500);
        return;
      }
      recognitionFinished = true;
      var hint = userStopped && event.error === 'aborted'
        ? 'Chưa nghe được chữ nào trước khi bạn bấm dừng. Đọc to, đọc hết câu rồi mới bấm dừng.'
        : errorMessage(event.error);
      setStatus('Chưa ghi nhận được câu nói', hint + diag(event.error), false);
    };
    recognition.onend = function () {
      rec.ended = true;
      if (rec.dead) return;
      if (recognition === rec) recognition = null;
      if (settle()) return;
      clearTimeout(stopTimer);
      el.record.disabled = false;
      if (!recognitionFinished) setStatus('Chưa nghe trọn câu', 'Bấm micro và đọc lại một lần nữa.' + diag('end'), false);
    };
    try {
      recognition.start();
    } catch (e) {
      recognition = null;
      setStatus('Không mở được micro', 'Đóng các ứng dụng đang dùng micro rồi thử lại.', false);
    }
  }

  function showResult(heard) {
    var result = compare(currentLine().text, heard);
    result.heard = heard;
    recognitionFinished = true;
    clearTimeout(stopTimer);
    el.record.disabled = false;
    results[currentIndex] = result;
    if (result.score >= .8) passed[currentIndex] = true;
    el.recorder.classList.remove('listening');
    el.sendStatus.textContent = sendToGas({ type: MESSAGE_RESULT, index: currentIndex, heard: heard, clientScore: result.score, createdAt: Date.now() })
      ? 'Đang đồng bộ tiến độ với English Lab…' : 'Kết quả đang được giữ trong phiên này.';
    renderResult(result);
    if (autoAdvance && result.score >= AUTO_ADVANCE_SCORE) {
      clearTimeout(advanceTimer);
      advanceTimer = setTimeout(nextLine, 1300);
    }
  }

  function retry() {
    clearTimeout(advanceTimer);
    el.result.hidden = true;
    el.recorder.hidden = false;
    el.sendStatus.textContent = '';
    setStatus('Sẵn sàng thử lại', 'Nghe lại audio gốc nếu cần, rồi đọc tự nhiên.', false);
  }

  function renderLine() {
    var line = currentLine();
    clearTimeout(advanceTimer);
    stopRecognition();
    stopAudio();
    el.lesson.textContent = lesson.topic;
    el.progress.textContent = 'Câu ' + (currentIndex + 1) + ' / ' + lesson.lines.length;
    el.progressFill.style.width = ((currentIndex + 1) / lesson.lines.length * 100) + '%';
    el.target.textContent = line.text;
    el.translation.textContent = line.vi;
    el.translation.hidden = !line.vi;
    renderIpa();
    el.previous.disabled = currentIndex === 0;
    el.next.textContent = currentIndex >= lesson.lines.length - 1 ? 'Kết thúc phiên →' : 'Câu sau →';
    el.scriptCard.classList.toggle('blind', hiddenText);
    el.result.hidden = true;
    el.mistakeHint.hidden = true;
    el.recorder.hidden = false;
    setStatus('Sẵn sàng khi bạn sẵn sàng', 'Nghe câu mẫu, sau đó bấm micro và đọc theo.', false);
    if (results[currentIndex]) renderResult(results[currentIndex]);
    sendToGas({ type: MESSAGE_NAVIGATE, index: currentIndex });
  }

  function goTo(index) {
    if (!lesson) return;
    if (index < 0) index = 0;
    if (index >= lesson.lines.length) { finishSession(); return; }
    currentIndex = index;
    renderLine();
  }

  function nextLine() { goTo(currentIndex + 1); }
  function previousLine() { goTo(currentIndex - 1); }

  function finishSession() {
    clearTimeout(advanceTimer);
    stopRecognition();
    stopAudio();
    var passedCount = Object.keys(passed).length;
    el.practice.hidden = true;
    el.summary.hidden = false;
    el.summaryPassed.textContent = passedCount;
    el.summaryTotal.textContent = lesson.lines.length;
    el.retryMissed.hidden = passedCount >= lesson.lines.length;
    el.summaryHint.textContent = sendToGas({ type: MESSAGE_FINISH, passed: passedCount, total: lesson.lines.length })
      ? 'Tiến độ đã được đồng bộ về English Lab.' : 'Không tìm thấy tab English Lab; kết quả chỉ được giữ trong phiên này.';
  }

  function retryMissed() {
    var missed = lesson.lines.findIndex(function (_, index) { return !passed[index]; });
    if (missed < 0) missed = 0;
    el.summary.hidden = true;
    el.practice.hidden = false;
    goTo(missed);
  }

  function closeRoom() {
    sendToGas({ type: MESSAGE_FINISH, passed: Object.keys(passed).length, total: lesson ? lesson.lines.length : 0 });
    window.close();
  }

  function stopAudio() {
    clearInterval(audioPoll);
    audioPoll = null;
    if (player && player.pauseVideo) try { player.pauseVideo(); } catch (e) {}
    if (pronunciationAudio) {
      try { pronunciationAudio.pause(); } catch (e) {}
      pronunciationAudio = null;
    }
    try { window.speechSynthesis && window.speechSynthesis.cancel(); } catch (e) {}
  }

  function speakWithBrowser() {
    if (!window.speechSynthesis) return;
    samplePlayedAt = Date.now();
    var utterance = new SpeechSynthesisUtterance(currentLine().text);
    utterance.lang = 'en-US';
    utterance.rate = slow ? .68 : .92;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
  }

  function playSample() {
    var line = currentLine();
    stopRecognition();
    stopAudio();
    if (!lesson.videoId || line.t == null || playerFailed) {
      speakWithBrowser();
      return;
    }
    if (!playerReady || !player) {
      setStatus('Audio gốc đang tải…', 'Đợi một chút rồi bấm nghe lại.', false);
      return;
    }
    samplePlayedAt = Date.now();
    try {
      player.seekTo(Math.max(0, line.t - .3), true);
      player.setPlaybackRate(slow ? .75 : 1);
      player.playVideo();
      // iPhone thường chặn lệnh phát từ trang ngoài cho tới khi người dùng tự chạm ▶ trên khung video một lần
      setTimeout(function () {
        var st = -9;
        try { st = player.getPlayerState(); } catch (e) {}
        if (st !== 1 && st !== 3) {
          setStatus('Video chưa phát được', 'Chạm nút ▶ ngay trên khung video một lần, rồi bấm “Nghe audio gốc” lại. (trạng thái video: ' + st + ')', false);
          try { el.videoStage.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
        }
      }, 1500);
      if (line.end != null && line.end > line.t) {
        audioPoll = setInterval(function () {
          try { if (player.getCurrentTime() >= line.end) stopAudio(); }
          catch (e) { stopAudio(); }
        }, 160);
      }
    } catch (e) {
      playerFailed = true;
      el.videoStage.hidden = true;
      el.sampleLabel.textContent = 'Nghe giọng trình duyệt';
      speakWithBrowser();
    }
  }

  function loadYouTubePlayer() {
    if (!lesson.videoId) {
      el.videoStage.hidden = true;
      el.sampleLabel.textContent = 'Nghe giọng trình duyệt';
      return;
    }
    el.videoStage.hidden = false;
    window.onYouTubeIframeAPIReady = function () {
      player = new window.YT.Player('ytPlayer', {
        width: '580', height: '326', videoId: lesson.videoId,
        playerVars: { playsinline: 1, controls: 1, rel: 0, modestbranding: 1, origin: location.origin },
        events: {
          onReady: function () { playerReady = true; },
          onError: function () {
            playerFailed = true;
            el.videoStage.hidden = true;
            el.sampleLabel.textContent = 'Nghe giọng trình duyệt';
          },
          onAutoplayBlocked: function () {
            setStatus('Trình duyệt đang chặn audio', 'Bấm nút Play trên video một lần, sau đó dùng “Nghe audio gốc”.', false);
          }
        }
      });
    };
    var tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    tag.id = 'youtube-iframe-api';
    document.head.appendChild(tag);
  }

  function startLesson(rawLesson) {
    lesson = safeLesson(rawLesson);
    if (!lesson) {
      showConnectionError('Bài học không có câu hợp lệ để luyện.');
      return;
    }
    pronunciations = Object.assign({}, lesson.pronunciations || {});
    requestedWords = {};
    pronunciationBatches = {};
    clearTimeout(connectionTimer);
    currentIndex = lesson.startIndex;
    el.empty.hidden = true;
    el.summary.hidden = true;
    el.practice.hidden = false;
    loadYouTubePlayer();
    renderLine();
  }

  function showConnectionError(message) {
    el.empty.hidden = false;
    el.practice.hidden = true;
    el.summary.hidden = true;
    el.emptyEyebrow.textContent = 'Không nhận được bài học';
    el.emptyTitle.textContent = message;
    el.emptyHint.textContent = 'Quay lại English Lab, giữ tab đó mở và bấm “Mở phiên luyện nói” lần nữa.';
  }

  window.addEventListener('message', function (event) {
    if (event.origin !== returnOrigin || (window.opener && event.source !== window.opener)) return;
    var data = event.data || {};
    if (data.session !== session) return;
    if (data.type === MESSAGE_SESSION) {
      startLesson(data.lesson);
      return;
    }
    if (data.type === MESSAGE_TRANSCRIPT) {
      var wait = transcribeWait;
      if (!wait.id || data.requestId !== wait.id) return;
      clearTimeout(wait.timer);
      transcribeWait = {};
      el.record.disabled = false;
      if (wait.index !== currentIndex) return;
      var spoken = String(data.text || '').replace(/\s+/g, ' ').trim().slice(0, 1000);
      if (data.error) setStatus('Chưa chấm được', String(data.error).slice(0, 300) + wait.diag, false);
      else if (!spoken) setStatus('Chưa nghe rõ câu nói', 'AI không nghe ra chữ nào. Đọc to, rõ hơn rồi thử lại.' + wait.diag, false);
      else showResult(spoken);
      return;
    }
    if (data.type === MESSAGE_PRONUNCIATIONS) {
      var requestId = String(data.requestId || '');
      var batch = pronunciationBatches[requestId] || [];
      batch.forEach(function (word) { requestedWords[word] = 'done'; });
      delete pronunciationBatches[requestId];
      (Array.isArray(data.items) ? data.items : []).slice(0, 16).forEach(function (item) {
        var word = String(item && item.word || '').toLowerCase().trim();
        if (!/^[a-z][a-z'-]{0,39}$/.test(word)) return;
        pronunciations[word] = {
          ipa: String(item.ipa || '').trim().slice(0, 200),
          audio: String(item.audio || '').trim().slice(0, 1000),
          source: String(item.source || 'dictionary').slice(0, 30)
        };
      });
      if (lesson) renderIpa();
      if (results[currentIndex] && !el.result.hidden) renderResult(results[currentIndex]);
      return;
    }
    if (data.type === MESSAGE_ACCEPTED && results[data.index]) {
      results[data.index].score = Number(data.score) || 0;
      if (data.passed) passed[data.index] = true;
      if (Number(data.index) === currentIndex && !el.result.hidden) {
        renderResult(results[data.index]);
        el.sendStatus.textContent = 'Đã đồng bộ với English Lab.';
      }
    }
  });

  el.record.addEventListener('click', startRecognition);
  el.retry.addEventListener('click', retry);
  el.nextResult.addEventListener('click', nextLine);
  el.sample.addEventListener('click', playSample);
  el.previous.addEventListener('click', previousLine);
  el.next.addEventListener('click', nextLine);
  el.retryMissed.addEventListener('click', retryMissed);
  el.close.addEventListener('click', closeRoom);
  el.speed.addEventListener('click', function () {
    slow = !slow;
    el.speed.setAttribute('aria-pressed', String(slow));
  });
  el.hide.addEventListener('click', function () {
    hiddenText = !hiddenText;
    el.hide.setAttribute('aria-pressed', String(hiddenText));
    el.hide.textContent = hiddenText ? 'Hiện lời' : 'Ẩn lời';
    el.scriptCard.classList.toggle('blind', hiddenText);
  });
  el.autoAdvance.addEventListener('change', function () {
    autoAdvance = el.autoAdvance.checked;
    clearTimeout(advanceTimer);
    try { localStorage.setItem(AUTO_ADVANCE_STORAGE, String(autoAdvance)); } catch (e) {}
    var current = results[currentIndex];
    if (autoAdvance && current && !el.result.hidden && current.score >= AUTO_ADVANCE_SCORE) {
      advanceTimer = setTimeout(nextLine, 1300);
    }
  });

  el.empty.hidden = false;
  if (session && returnOrigin && window.opener) {
    sendToGas({ type: MESSAGE_READY });
    connectionTimer = setTimeout(function () {
      if (!lesson) showConnectionError('Kết nối với English Lab đã hết thời gian chờ.');
    }, 6000);
  } else if (params.get('target')) {
    startLesson({
      topic: params.get('lesson') || 'Bản thử',
      videoId: params.get('videoId') || '',
      startIndex: 0,
      lines: [{
        text: params.get('target'),
        vi: params.get('translation') || '',
        t: params.get('t') == null ? null : Number(params.get('t')),
        end: params.get('end') == null ? null : Number(params.get('end'))
      }]
    });
  } else {
    showConnectionError('Hãy mở phòng thu từ màn Shadowing.');
  }
}());
