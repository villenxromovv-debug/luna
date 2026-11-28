/** Face bias for the crop. Shape Detection first, then MediaPipe if the browser can load it. */

let mediapipePromise = null;

async function mediapipeDetector() {
  if (!mediapipePromise) {
    mediapipePromise = (async () => {
      const version = '0.10.22';
      const bundle = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${version}`;
      const vision = await import(/* @vite-ignore */ bundle);
      const fileset = await vision.FilesetResolver.forVisionTasks(`${bundle}/wasm`);
      return vision.FaceDetector.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite',
        },
        runningMode: 'IMAGE',
        minDetectionConfidence: 0.5,
      });
    })().catch((error) => {
      mediapipePromise = null;
      throw error;
    });
  }
  return mediapipePromise;
}

function biasFromBox(box, video) {
  const width = video.videoWidth || 1;
  const height = video.videoHeight || 1;
  const x = (box.x ?? box.originX ?? 0) + (box.width || 0) / 2;
  const y = (box.y ?? box.originY ?? 0) + (box.height || 0) / 2;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x: Math.min(1, Math.max(0, x / width)),
    y: Math.min(1, Math.max(0, y / height)),
  };
}

export async function detectFace(video) {
  if (typeof window.FaceDetector === 'function') {
    try {
      const detector = new window.FaceDetector({ fastMode: true, maxDetectedFaces: 1 });
      const faces = await detector.detect(video);
      const box = faces?.[0]?.boundingBox;
      if (box) return biasFromBox(box, video);
    } catch {
      /* the built-in detector is often behind a flag */
    }
  }
  const detector = await mediapipeDetector();
  const result = detector.detect(video);
  const box = result?.detections?.[0]?.boundingBox;
  return box ? biasFromBox(box, video) : null;
}
