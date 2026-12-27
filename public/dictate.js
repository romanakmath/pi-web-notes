/**
 * Browser-side dictation controller for pi-web-notes.
 * Captures 16 kHz mono PCM16 WAV via AudioWorklet and posts it to:
 *   1. <origin>/asr/transcribe  (when served remotely, e.g. Tailscale HTTPS)
 *   2. http://127.0.0.1:31046/transcribe  (local speech-server / proxy)
 */

const MAX_PCM_CHUNKS = 2300; // 2048 samples/chunk @ 16 kHz ~= 294 s (under 300 s cap)

export function selectAsrCandidates(loc = window.location) {
  const host = loc?.hostname || "";
  const isLocal = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  return isLocal ? ["http://127.0.0.1:31046"] : [`${loc.origin}/asr`, "http://127.0.0.1:31046"];
}

export function encodeWav(chunks, sampleRate = 16000) {
  let samples = 0;
  for (const c of chunks) samples += c.length;
  const buf = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buf);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  v.setUint32(4, 36 + samples * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  writeStr(36, "data");
  v.setUint32(40, samples * 2, true);
  let off = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      v.setInt16(off, c[i], true);
      off += 2;
    }
  }
  return new Blob([buf], { type: "audio/wav" });
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function probeUrl(base, timeoutMs) {
  try {
    const r = await fetchWithTimeout(`${base}/health`, { cache: "no-store" }, timeoutMs);
    if (!r.ok) return false;
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("application/json")) return false;
    const data = await r.json();
    return Boolean(data && data.ok === true);
  } catch {
    return false;
  }
}

const WORKLET_CODE = `
  class PCMCapture extends AudioWorkletProcessor {
    constructor() {
      super();
      this.frac = 0;
      this.acc = 0;
      this.cnt = 0;
      this.buf = new Int16Array(2048);
      this.n = 0;
    }
    process(inputs) {
      const ch = inputs[0] && inputs[0][0];
      if (!ch || !ch.length) return true;
      const ratio = sampleRate / 16000;
      for (let i = 0; i < ch.length; i++) {
        this.acc += ch[i];
        this.cnt += 1;
        this.frac += 1;
        while (this.frac >= ratio) {
          this.frac -= ratio;
          const raw = this.cnt > 0 ? this.acc / this.cnt : ch[i];
          this.acc = 0;
          this.cnt = 0;
          const s = Math.max(-1, Math.min(1, raw));
          this.buf[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
          if (this.n === this.buf.length) {
            this.port.postMessage(this.buf.slice(0));
            this.n = 0;
          }
        }
      }
      return true;
    }
  }
  registerProcessor("pcm-capture", PCMCapture);
`;

export function createDictationController({ onState, onTranscript, onError } = {}) {
  const candidates = selectAsrCandidates();
  let state = "idle"; // "idle" | "starting" | "listening" | "transcribing"
  let localBase = null;
  let probeInFlight = null;
  let mediaStream = null;
  let audioCtx = null;
  let workletNode = null;
  let sourceNode = null;
  let pcmBuffer = [];

  const setState = (next, info) => {
    state = next;
    onState?.(next, info);
  };

  const probeServer = async () => {
    if (localBase) return localBase;
    if (probeInFlight) return probeInFlight;
    probeInFlight = (async () => {
      for (const base of candidates) {
        if (await probeUrl(base, 1200)) {
          localBase = base;
          return base;
        }
      }
      return null;
    })().finally(() => {
      probeInFlight = null;
    });
    return probeInFlight;
  };

  // Warm probe on load without caching failures.
  probeServer().catch(() => {});

  const teardownAudio = () => {
    try { workletNode?.disconnect(); } catch {}
    try { sourceNode?.disconnect(); } catch {}
    try { mediaStream?.getTracks().forEach((t) => t.stop()); } catch {}
    try { audioCtx?.close(); } catch {}
    workletNode = sourceNode = mediaStream = audioCtx = null;
  };

  const setupMic = async () => {
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
      throw new Error("browser has no mic capture (AudioWorklet)");
    }
    // Create & resume synchronously inside the tap gesture for iOS Safari.
    let recCtx;
    try {
      recCtx = new AudioContext({ sampleRate: 16000 });
    } catch {
      recCtx = new AudioContext();
    }
    audioCtx = recCtx;
    if (recCtx.state === "suspended") {
      recCtx.resume().catch(() => {});
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    mediaStream = stream;
    if (recCtx.state === "suspended") {
      await recCtx.resume().catch(() => {});
    }

    const blobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: "application/javascript" }));
    try {
      await recCtx.audioWorklet.addModule(blobUrl);
    } finally {
      URL.revokeObjectURL(blobUrl);
    }

    sourceNode = recCtx.createMediaStreamSource(stream);
    workletNode = new AudioWorkletNode(recCtx, "pcm-capture");
    workletNode.port.onmessage = (ev) => {
      pcmBuffer.push(new Int16Array(ev.data));
      if (pcmBuffer.length > MAX_PCM_CHUNKS) pcmBuffer.shift();
    };
    sourceNode.connect(workletNode);
  };

  const start = async () => {
    pcmBuffer = [];
    setState("starting");
    try {
      const [, base] = await Promise.all([setupMic(), probeServer()]);
      if (!base) {
        teardownAudio();
        pcmBuffer = [];
        setState("idle");
        onError?.(new Error("speech server unreachable"));
        return false;
      }
      setState("listening", { base });
      return true;
    } catch (err) {
      teardownAudio();
      pcmBuffer = [];
      setState("idle");
      onError?.(err);
      return false;
    }
  };

  const stop = async () => {
    const base = localBase;
    const chunks = pcmBuffer;
    pcmBuffer = [];
    teardownAudio();

    const total = chunks.reduce((n, c) => n + c.length, 0);
    if (!total || !base) {
      setState("idle");
      onError?.(new Error(total ? "speech server unreachable" : "no speech detected"));
      return;
    }

    setState("transcribing");
    let gotHttpResponse = false;
    try {
      const res = await fetchWithTimeout(
        `${base}/transcribe`,
        {
          method: "POST",
          headers: { "Content-Type": "audio/wav" },
          body: encodeWav(chunks, 16000),
        },
        60000,
      );
      gotHttpResponse = true;
      if (!res.ok) throw new Error(`ASR HTTP ${res.status}`);
      const data = await res.json();
      const text = String(data.text || "").replace(/\s+/g, " ").trim();
      setState("idle");
      if (text) onTranscript?.(text);
      else onError?.(new Error("no speech detected"));
    } catch (err) {
      if (!gotHttpResponse) localBase = null;
      setState("idle");
      onError?.(err);
    }
  };

  const toggle = async () => {
    if (state === "starting" || state === "transcribing") return false;
    if (state === "listening") {
      await stop();
      return false;
    }
    return start();
  };

  return {
    getState: () => state,
    toggle,
    cancel: () => {
      teardownAudio();
      pcmBuffer = [];
      setState("idle");
    },
  };
}
