# Booth360

A 360 photo-booth camera that runs as an iPhone web app.

- **Starts recording on its own when the arm starts spinning** (uses the phone's gyroscope) and stops when the arm stops, or after a fixed time.
- **Upload an image as a frame.** It is burned into every video (1080×1920 portrait MP4).
- Videos are kept on the phone. Use **Videos → Share** to save to Photos, AirDrop or send.
- Works offline once opened, and keeps the screen awake while armed.

## Use on iPhone
1. Open the site in **Safari** (it must be https).
2. Share → **Add to Home Screen**, then open Booth360 from the home screen.
3. Tap **Start booth** and allow Camera and Motion & Orientation.
4. **Frame** → upload a PNG with a transparent middle (best 1080×1920). `sample-frame.png` is an example.
5. Mount the phone, tap **Arm**, and start the arm. Tune the start speed in ⚙︎ with the speed bar.

No build step: plain HTML/CSS/JS, served from any static host (e.g. GitHub Pages).
