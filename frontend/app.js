// Connect to backend WS proxy
const WS_URL = 'ws://localhost:4000/live';

const btnStart = document.getElementById('btnStart');
const btnStop = document.getElementById('btnStop');
const pillState = document.getElementById('pillState');
const inputTranscript = document.getElementById('inputTranscript');
const outputTranscript = document.getElementById('outputTranscript');
const modelText = document.getElementById('modelText');
const statusEl = document.getElementById('status');

let ws;
let mediaStream;
let audioContext;
let mediaTrackSource;
let recording = false;

// We’ll play 24kHz PCM Int16 chunks from the model using an AudioWorklet.
let playerCtx;
let playerNode;
let playerReady = false;
let playing = false;

// Queue for audio chunks from model
const playbackQueue = [];

// Utility: Base64 → ArrayBuffer
function base64ToArrayBuffer(base64) {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

async function initPlayer() {
  if (playerCtx) return;
  playerCtx = new AudioContext({ sampleRate: 24000 }); // Model returns 24kHz PCM
  await playerCtx.audioWorklet.addModule('./pcm-player-worklet.js');
  playerNode = new AudioWorkletNode(playerCtx, 'pcm-player');
  playerNode.connect(playerCtx.destination);
  playerReady = true;
}

async function startPlaybackLoop() {
  if (!playerReady) await initPlayer();
  playing = true;
  while (playing) {
    if (playbackQueue.length === 0) {
      await new Promise(r => setTimeout(r, 10));
      continue;
    }
    const chunk = playbackQueue.shift();
    playerNode.port.postMessage({ type: 'pcm', data: chunk });
  }
}

function stopPlayback() {
  playing = false;
  playbackQueue.length = 0;
  if (playerNode) playerNode.port.postMessage({ type: 'flush' });
}

function setState(text) { pillState.textContent = text; }
function logStatus(text) { statusEl.textContent = `[${new Date().toLocaleTimeString()}] ${text}\n` + statusEl.textContent; }

// 🔧 Fixed start()
async function start() {
  ws = new WebSocket(WS_URL);
  setState('connecting…');

  ws.onopen = async () => {
    setState('connected');
    logStatus('Connected to backend');

    // start mic + playback immediately after connection
    await startMic();
    startPlaybackLoop();
  };

  ws.onclose = () => {
    if (recording) {
      stopMic();
      stopPlayback();
    }
    setState('idle');
    logStatus('Connection closed');
  };

  ws.onerror = (e) => {
    setState('error');
    logStatus('WS error: ' + (e.message || e));
  };

  ws.onmessage = async (evt) => {
    const msg = JSON.parse(evt.data);

    if (msg.type === 'status') {
      logStatus(msg.message);
    } else if (msg.type === 'input_transcript') {
      if (msg.final) {
        inputTranscript.textContent += (msg.text + '\n');
      } else {
        const lines = inputTranscript.textContent.split('\n');
        lines[lines.length - 1] = msg.text + ' …';
        inputTranscript.textContent = lines.join('\n');
      }
    } else if (msg.type === 'output_transcript') {
      if (msg.final) {
        outputTranscript.textContent += (msg.text + '\n');
      } else {
        const lines = outputTranscript.textContent.split('\n');
        lines[lines.length - 1] = msg.text + ' …';
        outputTranscript.textContent = lines.join('\n');
      }
    } else if (msg.type === 'model_text') {
      modelText.textContent += (msg.text + '\n');
    } else if (msg.type === 'interrupted') {
      stopPlayback();
      logStatus('Playback interrupted (barge-in)');
    } else if (msg.type === 'audio_chunk') {
      const ab = base64ToArrayBuffer(msg.base64);
      playbackQueue.push(new Int16Array(ab));
    } else if (msg.type === 'error') {
      logStatus('Upstream error: ' + msg.message);
    }
  };
}

async function startMic() {
  if (recording) return;
  mediaStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
      sampleRate: 48000
    }
  });

  audioContext = new AudioContext({ sampleRate: 48000 });
  await audioContext.audioWorklet.addModule('./pcm-player-worklet.js');
  mediaTrackSource = audioContext.createMediaStreamSource(mediaStream);

  const recorderNode = new AudioWorkletNode(audioContext, 'pcm-player', { processorOptions: { mode: 'recorder' } });
  recorderNode.port.onmessage = (e) => {
    const { type, data } = e.data || {};
    if (type === 'pcm_record') {
      if (ws?.readyState === WebSocket.OPEN) {
        const b64 = arrayBufferToBase64(data.buffer);
        ws.send(JSON.stringify({
          type: 'realtime_audio',
          payload: { base64: b64, mimeType: 'audio/pcm;rate=48000' }
        }));
      }
    }
  };

  mediaTrackSource.connect(recorderNode);
  ws?.send(JSON.stringify({ type: 'activity_start' }));

  recording = true;
  setState('recording');
  btnStart.disabled = true;
  btnStop.disabled = false;

  function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }
}

function stopMic() {
  if (!recording) return;
  ws?.send(JSON.stringify({ type: 'audio_stream_end' }));
  ws?.send(JSON.stringify({ type: 'activity_end' }));

  mediaStream?.getTracks().forEach(t => t.stop());
  mediaTrackSource?.disconnect?.();
  try { audioContext?.close(); } catch {}
  recording = false;
  btnStart.disabled = false;
  btnStop.disabled = true;
  setState('connected');
}

btnStart.onclick = start;
btnStop.onclick = () => {
  stopMic();
  stopPlayback();
  try { ws?.close(); } catch {}
};
