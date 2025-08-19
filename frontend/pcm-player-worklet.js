// A single worklet that can do two jobs:
// 1) Player: accepts Int16 PCM @ 24k and plays out
// 2) Recorder: captures Float32 @ 48k from the mic, converts to Int16 PCM and posts to main

class PCMPlayerProcessor extends AudioWorkletProcessor {
  constructor(opts) {
    super();
    this.mode = opts?.processorOptions?.mode || 'player';
    // Player state
    this.queue = [];
    this.readIndex = 0;
    // Recorder settings
    this.REC_FRAME_SAMPLES = 480; // 10ms at 48kHz
    this.recBuffer = new Int16Array(0);

    this.port.onmessage = (e) => {
      if (this.mode !== 'player') return;
      const { type, data } = e.data || {};
      if (type === 'pcm' && data) {
        // Expect Int16Array
        this.queue.push(data);
      } else if (type === 'flush') {
        this.queue = [];
        this.readIndex = 0;
      }
    };
  }

  // Convert Float32 [-1,1] to Int16
  static f32ToI16(float32) {
    const int16 = new Int16Array(float32.length);
    for (let i = 0; i < float32.length; i++) {
      let s = Math.max(-1, Math.min(1, float32[i]));
      int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    return int16;
  }

  process(inputs, outputs) {
    if (this.mode === 'player') {
      const output = outputs[0];
      const channel = output[0];

      if (this.queue.length === 0) {
        // silence
        channel.fill(0);
        return true;
        }
      // Pop first buffer and copy into output converting Int16->Float32
      const curr = this.queue[0];
      const needed = channel.length;

      // We may not match sizes exactly; slice as needed
      const take = Math.min(needed, curr.length - this.readIndex);

      for (let i = 0; i < take; i++) {
        channel[i] = curr[this.readIndex + i] / 32768;
      }

      if (take < needed) {
        // not enough data — pad with zeros
        channel.fill(0, take);
      }

      this.readIndex += take;
      if (this.readIndex >= curr.length) {
        this.queue.shift();
        this.readIndex = 0;
      }
      return true;
    } else {
      // recorder mode: take mono input at 48k, convert to Int16, post in ~10ms frames
      const input = inputs[0];
      if (!input || input.length === 0) return true;
      const inChan = input[0];
      if (!inChan || inChan.length === 0) return true;

      const int16 = PCMPlayerProcessor.f32ToI16(inChan);

      // Chunk into ~10ms frames to keep latency low
      let offset = 0;
      while (offset < int16.length) {
        const end = Math.min(offset + this.REC_FRAME_SAMPLES, int16.length);
        const frame = int16.subarray(offset, end);
        this.port.postMessage({ type: 'pcm_record', data: frame }, [frame.buffer]);
        offset = end;
      }

      return true;
    }
  }
}

registerProcessor('pcm-player', PCMPlayerProcessor);
