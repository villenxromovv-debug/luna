/** Framing for 9:16, 1:1 and 3:4: center, blurred sides, or a face bias. */

export function targetSize(aspect) {
  if (aspect === '1:1') return { w: 720, h: 720 };
  if (aspect === '3:4') return { w: 720, h: 960 };
  return { w: 720, h: 1280 };
}

export function coverRect(srcW, srcH, dstW, dstH, biasX = 0.5, biasY = 0.5) {
  const scale = Math.max(dstW / srcW, dstH / srcH);
  const sw = dstW / scale;
  const sh = dstH / scale;
  const sx = clamp((srcW - sw) * biasX, 0, Math.max(0, srcW - sw));
  const sy = clamp((srcH - sh) * biasY, 0, Math.max(0, srcH - sh));
  return { sx, sy, sw, sh };
}

function containRect(srcW, srcH, dstW, dstH) {
  const scale = Math.min(dstW / srcW, dstH / srcH);
  const w = srcW * scale;
  const h = srcH * scale;
  return { x: (dstW - w) / 2, y: (dstH - h) / 2, w, h };
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function seekVideo(video, time) {
  return new Promise((resolve) => {
    const target = Math.min(Math.max(0, time), Number.isFinite(video.duration) ? video.duration : time);
    if (video.readyState >= 2 && Math.abs(video.currentTime - target) < 0.02) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      video.removeEventListener('seeked', finish);
      resolve();
    };
    const timer = setTimeout(finish, 2500);
    video.addEventListener('seeked', finish);
    video.currentTime = target;
  });
}

export function drawCrop(ctx, video, mode, bias) {
  const width = ctx.canvas.width;
  const height = ctx.canvas.height;
  const srcW = video.videoWidth;
  const srcH = video.videoHeight;
  ctx.fillStyle = '#111';
  ctx.fillRect(0, 0, width, height);
  if (!srcW || !srcH) return;
  if (mode === 'blur') {
    const cover = coverRect(srcW, srcH, width, height, 0.5, 0.5);
    ctx.save();
    ctx.filter = 'blur(28px)';
    ctx.drawImage(video, cover.sx, cover.sy, cover.sw, cover.sh, -24, -24, width + 48, height + 48);
    ctx.restore();
    ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
    ctx.fillRect(0, 0, width, height);
    const box = containRect(srcW, srcH, width, height);
    ctx.drawImage(video, 0, 0, srcW, srcH, box.x, box.y, box.w, box.h);
    return;
  }
  const cover = coverRect(srcW, srcH, width, height, bias?.x ?? 0.5, bias?.y ?? 0.45);
  ctx.drawImage(video, cover.sx, cover.sy, cover.sw, cover.sh, 0, 0, width, height);
}
