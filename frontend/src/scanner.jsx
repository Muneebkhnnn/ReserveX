import React, { useEffect, useRef, useState } from "react";

// Reads QR codes from the camera and calls onCode once per code. A ticket held in front of the camera is not
// sent again until it has been out of view for a few seconds.
export function Scanner({ onCode }) {
  const video = useRef(null);
  const handler = useRef(onCode);
  handler.current = onCode;
  const [on, setOn] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!on) return;
    let stream, timer, stopped = false, last = { code: "", at: 0 };
    (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("The camera only works on https or localhost.");
        const { default: jsQR } = await import("jsqr"); // loaded only when someone scans
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
        if (stopped) return stream.getTracks().forEach((t) => t.stop());
        video.current.srcObject = stream;
        await video.current.play();
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        const tick = async () => {
          const v = video.current;
          if (stopped || !v) return;
          if (v.videoWidth) {
            canvas.width = v.videoWidth; canvas.height = v.videoHeight;
            ctx.drawImage(v, 0, 0);
            const code = jsQR(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height)?.data;
            if (code) {
              const fresh = code !== last.code || Date.now() - last.at > 4000;
              if (fresh) await handler.current(code);
              last = { code, at: Date.now() };
            }
          }
          if (!stopped) timer = setTimeout(tick, 200);
        };
        tick();
      } catch (e) {
        setError(e.name === "NotAllowedError" ? "Camera access was blocked. Allow it in the browser, then try again." : e.message);
        setOn(false);
      }
    })();
    return () => { stopped = true; clearTimeout(timer); stream?.getTracks().forEach((t) => t.stop()); };
  }, [on]);

  return <div>
    <button className="primary" onClick={() => { setError(""); setOn(!on); }}>{on ? "Stop camera" : "Scan with camera"}</button>
    {error && <p role="alert">{error}</p>}
    {on && <video ref={video} className="camera" muted playsInline />}
  </div>;
}
