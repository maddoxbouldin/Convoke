'use strict';

const video = document.querySelector('video');
const canvas = document.createElement('canvas');
const context = canvas.getContext('2d', { alpha: false });
let track, lastFps;

async function startMonitor() {
  video.srcObject = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { max: 20 } }, audio: false });
  track = video.srcObject.getVideoTracks()[0];
  await video.play();
  return true;
}

async function captureFrame({ fps, quality, maxWidth, bandwidthKbps }) {
  if (track.readyState !== 'live' || track.muted || !video.videoWidth || !video.videoHeight) throw Error('Display unavailable');
  if (lastFps !== fps) {
    lastFps = fps;
    await track.applyConstraints({ frameRate: { max: fps } }).catch(() => {});
  }
  const { videoWidth: width, videoHeight: height } = video;
  const limit = Math.min(4 * 1024 * 1024, bandwidthKbps * 125);
  let size = Math.min(1, maxWidth / Math.max(width, height));
  // Avoid multi-second stalls on noisy screens at low bandwidth. The server
  // paces subsequent frames against the encoded byte count.
  for (;;) {
    const w = Math.max(1, Math.round(width * size));
    const h = Math.max(1, Math.round(height * size));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    context.drawImage(video, 0, 0, w, h);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality / 100));
    if (!blob) throw Error('Encoding failed');
    if (blob.size <= limit || Math.max(w, h) <= 320) return new Uint8Array(await blob.arrayBuffer());
    size *= Math.min(0.8, 0.9 * Math.sqrt(limit / blob.size));
  }
}
