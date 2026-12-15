// Склейка отдельных дорожек YouTube (видео + звук) в один MP4 без перекодирования.
import { Input, Output, BlobSource, CustomSource, BufferTarget, Mp4OutputFormat, ALL_FORMATS, EncodedPacketSink, EncodedVideoPacketSource, EncodedAudioPacketSource } from 'mediabunny';

// Источник из массива кусков (ArrayBuffer): без промежуточного большого Blob, который Chrome
// не всегда может прочитать целиком («network error» на сотнях мегабайт).
function partsSource(parts) {
  const bufs = parts.map((p) => new Uint8Array(p));
  const offsets = []; let total = 0;
  for (const b of bufs) { offsets.push(total); total += b.byteLength; }
  return new CustomSource({
    getSize: () => total,
    read: (start, end) => {
      const out = new Uint8Array(end - start);
      let i = offsets.findLastIndex((o) => o <= start);
      let pos = start;
      while (pos < end && i < bufs.length) {
        const from = pos - offsets[i];
        const take = Math.min(bufs[i].byteLength - from, end - pos);
        out.set(bufs[i].subarray(from, from + take), pos - start);
        pos += take; i += 1;
      }
      return out;
    },
  });
}

const sourceOf = (x) => (Array.isArray(x) ? partsSource(x) : new BlobSource(x));

/** video, audio: Blob или массив ArrayBuffer-кусков по порядку. */
export async function muxAV(video, audio, onProgress = () => {}) {
  const vIn = new Input({ source: sourceOf(video), formats: ALL_FORMATS });
  const aIn = new Input({ source: sourceOf(audio), formats: ALL_FORMATS });
  const vTrack = await vIn.getPrimaryVideoTrack();
  const aTrack = await aIn.getPrimaryAudioTrack();
  if (!vTrack || !aTrack) throw new Error('Не нашлась видео- или аудиодорожка');
  const vCodec = await vTrack.getCodec?.() ?? vTrack.codec;
  const aCodec = await aTrack.getCodec?.() ?? aTrack.codec;
  const target = new BufferTarget();
  const out = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const vSrc = new EncodedVideoPacketSource(vCodec);
  const aSrc = new EncodedAudioPacketSource(aCodec);
  out.addVideoTrack(vSrc, { rotation: await vTrack.getRotation?.() ?? 0 });
  out.addAudioTrack(aSrc);
  await out.start();
  const vCfg = await vTrack.getDecoderConfig();
  const aCfg = await aTrack.getDecoderConfig();
  const duration = await vTrack.computeDuration();
  const vIt = new EncodedPacketSink(vTrack).packets();
  const aIt = new EncodedPacketSink(aTrack).packets();
  let v = await vIt.next(), a = await aIt.next(), firstV = true, firstA = true, n = 0;
  // Чередуем пакеты по времени, чтобы mdat был перемешан и файл нормально перематывался.
  while (!v.done || !a.done) {
    if (!v.done && (a.done || v.value.timestamp <= a.value.timestamp)) {
      await vSrc.add(v.value, firstV ? { decoderConfig: vCfg } : undefined); firstV = false;
      if (++n % 500 === 0) onProgress(v.value.timestamp / duration);
      v = await vIt.next();
    } else {
      await aSrc.add(a.value, firstA ? { decoderConfig: aCfg } : undefined); firstA = false;
      a = await aIt.next();
    }
  }
  await out.finalize();
  return new Blob([target.buffer], { type: 'video/mp4' });
}
