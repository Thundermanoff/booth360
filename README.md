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

## QR code & email sharing setup (one time, free accounts)

Each recording uploads by itself to **Cloudinary** (video storage). The QR code and the email link both open a download page for that video (`v.html`). Emails go through **EmailJS**. If the Wi-Fi drops, uploads and emails wait on the phone and retry.

### 1. Cloudinary (video storage)
1. Sign up at cloudinary.com (free plan).
2. On the dashboard, copy your **Cloud name**.
3. Settings (gear) → **Upload** → **Upload presets** → **Add upload preset**:
   - Signing mode: **Unsigned**
   - Folder: `booth360` (optional)
   - Save, and copy the **preset name**.

   Anyone who knows an unsigned preset name can upload to it. In the preset, limit allowed formats to `mp4, webm` and set a maximum file size (e.g. 100 MB).

### 2. EmailJS (sending emails)
1. Sign up at emailjs.com (free plan).
2. **Email Services** → Add new service (e.g. Gmail) → copy the **Service ID**.
3. **Email Templates** → Create new template:
   - To Email: `{{to_email}}`
   - Subject: `Your 360 video from {{event_name}}`
   - Content: `Thanks for visiting the 360 booth! Watch and save your video here: {{video_url}}`
   - Save and copy the **Template ID**.
4. **Account** → copy your **Public Key**.

### 3. In the app
⚙︎ → **Sharing**: enter the event name, Cloudinary cloud name and preset, and the three EmailJS values. Then set "After recording" to **Show the video, wait for me** if you want the QR code and email box on screen after each spin. Otherwise use **Videos → QR / Email** on any video.
