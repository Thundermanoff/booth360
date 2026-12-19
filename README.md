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

## Private mode (no cloud account)

Leave the Cloudinary fields empty and pair the iPad (⚙︎ → Share station).
Each video then goes straight from the iPhone to the iPad over the local
connection. If that fails, it goes through a temporary relay that deletes it
within a few hours. Videos are saved on the iPad under their event. Tap
**Save / AirDrop** to keep or send one. No QR code or email is offered in this mode.

## QR code & email sharing setup (one time, free accounts)

Each recording uploads by itself to **Cloudinary** (video storage). The QR code and the email link both open a download page for that video (`v.html`). Emails go through **EmailJS**. If the Wi-Fi drops, uploads and emails wait on the phone and retry.

### 1. Cloudinary (video storage)
1. Sign up at cloudinary.com (free plan).
2. On the dashboard, copy your **Cloud name**.
3. Settings (gear) → **Upload** → **Upload presets** → **Add upload preset**:
   - Signing mode: **Unsigned**
   - Folder: leave **empty**. The app files each video into a folder per event, e.g. `booth360/2026-12-19_0802_breakfast`.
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

## iPad share station

An iPad next to the booth shows each new video, a big QR code, an email box and a strip of recent videos (so guests who walked away can still find theirs).

1. Finish the Sharing setup above on the booth phone.
2. iPad: open https://thundermanoff.github.io/booth360/station.html in Safari, then Share → **Add to Home Screen**. The icon is called **Booth360 Station**. Open the station from that icon, not from the Booth360 camera icon.
3. The station shows a **6-digit code**. Phone: ⚙︎ → **Share station** → **Pair an iPad**, type the code, tap **Pair**. (Scanning the QR code with the iPad's Camera app also works, but only in Safari, not inside the home-screen app.)
   Settings → Accessibility → **Guided Access** keeps guests inside the station.
4. After changing the event name or EmailJS settings, pair again.

The phone tells the iPad about each uploaded video through **ntfy.sh**, a free public notification relay (no account needed), on a random private channel name. The notice contains only the public download link details: no video, no emails. **New pairing code** on the phone switches to a fresh channel.

## Events (one folder per event)

On the phone: ⚙︎ → Sharing → type the **Event subject** (e.g. *Breakfast*) and tap **Start new event**. Every video after that belongs to that event:
- in Cloudinary it goes into its own folder named with the date, time and subject;
- on the phone, **Videos** is grouped by event;
- on the iPad, the current event shows by default and **All events** lists every event (subject, date and time, number of videos). Tap one to browse its videos, each with its QR code and email box. After 45 seconds without a touch the iPad returns to the newest video.

Pair the iPad again after changing EmailJS settings. A new event does not need re-pairing.
