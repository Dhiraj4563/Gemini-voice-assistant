# Backend (Node + WS proxy)

- Serves the frontend on `http://localhost:3000`
- Exposes a WebSocket proxy on `ws://localhost:4000/live`
- Proxies realtime mic audio to Gemini Live API and sends model audio + transcripts back.

## Setup

```bash
cd backend
cp .env.example .env
# put your API key into .env (GEMINI_API_KEY=...)
npm i
npm start
