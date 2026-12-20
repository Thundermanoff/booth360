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
3b. **Lens** (⚙︎): back camera Wide (1×) or Ultra-wide (0.5×), using the iPhone's ultra-wide camera when Safari offers it. Front camera Normal or Widest, which shows the camera's whole uncropped picture with dim bands above and below (where the frame's title and footer go).
4. **Frame** → tap one of the ready-made frames (in `frames/`), or upload your own PNG with a transparent middle (best 1080×1920). `sample-frame.png` is an example. To add a ready-made frame: put `<name>.webp` and a small `<name>-s.webp` in `frames/`, and add it to `FRAMES` in `app.js` and `FILES` in `sw.js`.
5. Mount the phone, tap **Arm**, and start the arm. Tune the start speed in ⚙︎ with the speed bar.

No build step: plain HTML/CSS/JS, served from any static host (e.g. GitHub Pages).

## QR code & email sharing setup (one time, free accounts)

Each recording and its photos upload by themselves to **Cloudinary** (video storage). The iPad station's QR code, the phone's QR code and the email link all open the download page (`get.html`), which downloads from Cloudinary, so it works on any guest phone, cellular included, even with the iPad off. Until the upload is done, the iPad's QR code gets the video straight from the iPad instead. Emails go through **EmailJS**. If the Wi-Fi drops, uploads and emails wait on the phone and retry.

### 1. Cloudinary (video storage)
1. Sign up at cloudinary.com (free plan).
2. On the dashboard, copy your **Cloud name**.
3. Settings (gear) → **Upload** → **Upload presets** → **Add upload preset**:
   - Signing mode: **Unsigned**
   - Folder: leave **empty**. The app files each video into a folder per event, e.g. `booth360/2026-12-19_0802_breakfast`. (A folder here would stop the photos from being found next to their video.)
   - Save, and copy the **preset name**.
4. So the iPad can list **all** past events (not only the ones it saw live): Settings → **Security** → *Restricted media types* → untick **Resource list** → Save.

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

## iPad share station (private, no pairing)

The iPad keeps a copy of every video the booth phone records, old ones included, one folder per event.

1. iPad: open https://thundermanoff.github.io/booth360/station.html in Safari, then Share → **Add to Home Screen** (icon **Booth360 Station**). Always open it from that icon.
2. Open the booth app on the iPhone. Both must be open and online at the same time. The phone finds the iPad by itself; ⚙︎ → Share station shows "Connected to the iPad ✓".
3. The phone sends every video the iPad doesn't have yet, oldest first. A new recording appears on the iPad a few seconds after the spin. Tap **Save / AirDrop** to keep or send one.

Every recording is a normal-speed video with sound. The phone also takes photos during the spin, one every second by default (⚙︎ → Photos: ½, 1 or 2 seconds), up to 20, with the frame on top. The iPad shows each video as a still (its 5th frame) and plays it when tapped. Camera and microphone are both required: the booth won't start without them, and if iOS stops them (a call, the app in the background) it asks you to tap Start again.

Stabilizer (⚙︎ → Stabilizer, Normal by default): the gyroscope measures the shake and each frame is moved back by it, with a small zoom to keep the edges filled. The steady turn of the arm is kept. It calibrates itself on each phone (camera delay, direction, strength) while the arm moves, so the first spins after installing are less steady than later ones. Strong zooms in more.

Guest download: the iPad shows a QR code for the video on screen. Each video has its own QR code with a secret key, so it opens only that video. The guest gets the video and the 20 photos (Save video / Save all photos). Their phone downloads them straight from the iPad (nothing is stored online), so the station must be open while guests scan. **Delete** removes a video from the iPad, and the phone won't send it again.

Folders: each event (name + date and time) has its own folder under **All events**. Videos recorded without an event name are in **Old videos**.

How it works: the free PeerJS server (0.peerjs.com) only introduces the two devices. The video then goes device to device over an encrypted WebRTC connection and is never stored online. Being on the same Wi‑Fi, or the iPad on the iPhone's hotspot, is the most reliable setup.
Privacy: the built-in link name is in `link.js`, which is public in this repository. Change `LINK` there to your own random letters to make it yours alone.
Settings → Accessibility → **Guided Access** keeps guests inside the station.

## Events (one folder per event)

On the phone: ⚙︎ → Sharing → type the **Event subject** (e.g. *Breakfast*) and tap **Start new event**. Every video after that belongs to that event:
- in Cloudinary it goes into its own folder named with the date, time and subject;
- on the phone, **Videos** is grouped by event;
- on the iPad, the current event shows by default and **All events** lists every event (subject, date and time, number of videos). Tap one to browse its videos, each with its QR code and email box. After 45 seconds without a touch the iPad returns to the newest video.

Pair the iPad again after changing EmailJS settings. A new event does not need re-pairing.
