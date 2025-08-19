import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';
import WebSocket from 'ws';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
const BACKEND_WS_PORT = process.env.BACKEND_WS_PORT || 4000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.MODEL || 'models/gemini-2.5-flash-preview-native-audio-dialog';

if (!GEMINI_API_KEY) {
  console.error('ERROR: GEMINI_API_KEY missing in .env');
  process.exit(1);
}

// --- Basic web server serving the frontend ---
const app = express();
app.use(cors());
app.use(express.static(path.join(__dirname, '..', 'frontend')));

const server = http.createServer(app);
server.listen(PORT, () => {
  console.log(`HTTP server running: http://localhost:${PORT}`);
});

// --- WebSocket proxy server ---
// The browser connects to ws://localhost:4000/live
// We, in turn, connect server-to-server to Gemini Live API WS endpoint.
const wss = new WebSocketServer({ port: BACKEND_WS_PORT });
console.log(`WS proxy listening on ws://localhost:${BACKEND_WS_PORT}/live`);

wss.on('connection', (client, req) => {
  const url = new URL(req.url, 'ws://localhost');
  if (url.pathname !== '/live') {
    client.close(1008, 'Invalid path');
    return;
  }

  // Connect upstream to Gemini Live API (server-to-server)
  // Auth for consumer Gemini API is typically via ?key=<API_KEY> on the URL.
  
// Connect upstream to Gemini Live API (server-to-server)
const GEMINI_WS_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

const upstream = new WebSocket(GEMINI_WS_URL);
  let setupSent = false;

  upstream.on('open', () => {
    // Send setup message: choose model and TTS speech config
    const setup = {
      setup: {
        model: MODEL,
        generationConfig: {
          // Ask for audio back; we’ll still get text in transcriptions.
          responseModalities: ["AUDIO"],
          // Speech config — voice options vary; omit to use defaults.
          speechConfig: {
            // languageCode: "en-US", // uncomment to force language
            // voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } }
          }
        },
        // Automatic activity detection (default) => barge-in supported.
        automaticFunctionCalling: {},
        // You can set systemInstruction here if needed:
        // systemInstruction: "You are a helpful voice assistant."
      }
    };
    upstream.send(JSON.stringify(setup));
    setupSent = true;

    // Let the browser know setup is complete (we’ll also forward the official setupComplete later)
    client.send(JSON.stringify({ type: 'status', message: 'upstream_connected' }));
  });

  upstream.on('message', (data) => {
    // Forward raw server messages after we parse and normalize a bit
    try {
      const msg = JSON.parse(data.toString());

      // Pass setupComplete signal through
      if (msg.setupComplete) {
        client.send(JSON.stringify({ type: 'status', message: 'setup_complete' }));
      }

      // serverContent includes audio chunks, transcriptions, and flags like interrupted/turnComplete
      if (msg.serverContent) {
        const sc = msg.serverContent;

        // 1) playback control signals
        if (sc.interrupted) {
          client.send(JSON.stringify({ type: 'interrupted' }));
        }
        if (sc.generationComplete) {
          client.send(JSON.stringify({ type: 'generation_complete' }));
        }
        if (sc.turnComplete) {
          client.send(JSON.stringify({ type: 'turn_complete' }));
        }

        // 2) input transcription
        if (sc.inputTranscription?.transcript) {
          client.send(JSON.stringify({
            type: 'input_transcript',
            text: sc.inputTranscription.transcript,
            final: !!sc.inputTranscription.final
          }));
        }

        // 3) output transcription (what the model is speaking)
        if (sc.outputTranscription?.transcript) {
          client.send(JSON.stringify({
            type: 'output_transcript',
            text: sc.outputTranscription.transcript,
            final: !!sc.outputTranscription.final
          }));
        }

        // 4) audio: comes inside modelTurn.parts[].inlineData (Blob with base64 + mimeType)
        if (sc.modelTurn?.parts?.length) {
          for (const part of sc.modelTurn.parts) {
            if (part.inlineData?.mimeType?.startsWith('audio/')) {
              const mime = part.inlineData.mimeType; // e.g., "audio/pcm;rate=24000"
              const b64 = part.inlineData.data;
              // Forward raw audio chunk to browser (we keep it base64 to avoid UTF-8 issues)
              client.send(JSON.stringify({
                type: 'audio_chunk',
                mimeType: mime,
                base64: b64
              }));
            } else if (part.text) {
              // Sometimes text parts also appear
              client.send(JSON.stringify({ type: 'model_text', text: part.text }));
            }
          }
        }
      }

      // Tool-calls or other messages can be handled here if needed
      if (msg.toolCall) {
        // For this assignment we won’t execute tools; cancel politely:
        // In a real app, you’d perform the call and respond with toolResponse.
      }

    } catch (e) {
      client.send(JSON.stringify({ type: 'error', message: String(e) }));
    }
  });

  upstream.on('close', (code, reason) => {
    client.send(JSON.stringify({ type: 'status', message: 'upstream_closed', code, reason: reason.toString() }));
    if (client.readyState === WebSocket.OPEN) client.close();
  });

  upstream.on('error', (err) => {
    client.send(JSON.stringify({ type: 'error', message: 'upstream_error', detail: String(err) }));
    if (client.readyState === WebSocket.OPEN) client.close(1011, 'Upstream error');
  });

  // From browser → we accept control and audio stream messages
  client.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());

      // We only forward valid Gemini messages: setup (first), realtimeInput.audio, audioStreamEnd
      if (msg.type === 'realtime_audio' && setupSent && upstream.readyState === WebSocket.OPEN) {
        // msg.payload: { base64: "...", mimeType: "audio/pcm;rate=48000" }
        const realtime = {
          realtimeInput: {
            audio: {
              data: msg.payload.base64,
              mimeType: msg.payload.mimeType || 'audio/pcm;rate=48000'
            }
          }
        };
        upstream.send(JSON.stringify(realtime));
      } else if (msg.type === 'audio_stream_end' && upstream.readyState === WebSocket.OPEN) {
        upstream.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      } else if (msg.type === 'client_text' && upstream.readyState === WebSocket.OPEN) {
        upstream.send(JSON.stringify({ realtimeInput: { text: msg.text } }));
      } else if (msg.type === 'activity_start' && upstream.readyState === WebSocket.OPEN) {
        upstream.send(JSON.stringify({ realtimeInput: { activityStart: {} } }));
      } else if (msg.type === 'activity_end' && upstream.readyState === WebSocket.OPEN) {
        upstream.send(JSON.stringify({ realtimeInput: { activityEnd: {} } }));
      }
    } catch (e) {
      // ignore malformed client messages
    }
  });

  client.on('close', () => {
    try { upstream.close(); } catch {}
  });

  client.on('error', () => {
    try { upstream.close(); } catch {}
  });
});
