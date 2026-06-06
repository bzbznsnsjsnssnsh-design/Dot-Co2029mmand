#!/usr/bin/env python3
"""
Persistent Edge TTS server — keeps edge_tts module loaded between requests.
Eliminates per-request Python subprocess startup (~1-2s saved per call).
"""
import asyncio
import os
import tempfile
from aiohttp import web
import edge_tts

PORT = int(os.environ.get("TTS_SERVER_PORT", "19998"))


async def handle_synthesize(request: web.Request) -> web.Response:
    try:
        data = await request.json()
        text = (data.get("text") or "").strip()
        voice = (data.get("voice") or "ar-SA-HamedNeural").strip()
        rate_str = (data.get("rate") or "+0%").strip()

        if not text:
            return web.json_response({"error": "النص فارغ"}, status=400)

        communicate = edge_tts.Communicate(text, voice, rate=rate_str)

        with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as f:
            tmp_path = f.name

        try:
            await communicate.save(tmp_path)
            with open(tmp_path, "rb") as f:
                audio_data = f.read()
            return web.Response(
                body=audio_data,
                content_type="audio/mpeg",
                headers={"Content-Length": str(len(audio_data))},
            )
        finally:
            try:
                os.unlink(tmp_path)
            except Exception:
                pass
    except Exception as e:
        return web.json_response({"error": str(e)}, status=500)


async def handle_health(request: web.Request) -> web.Response:
    return web.json_response({"ok": True})


app = web.Application()
app.router.add_post("/synthesize", handle_synthesize)
app.router.add_get("/health", handle_health)

if __name__ == "__main__":
    print(f"[tts_server] Starting on port {PORT}", flush=True)
    web.run_app(app, host="127.0.0.1", port=PORT, print=None)
