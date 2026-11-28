"""Compose the DriftTap demo video from take1 frame captures and the ElevenLabs voiceover.

python3 demo/edit.py [--preview SECONDS]   (run from the repo root)
Writes demo/out/drifttap-demo.mp4 (1920x1080, 30 fps).
"""
import bisect, json, os, subprocess, sys, textwrap
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = os.path.dirname(os.path.abspath(__file__))
TAKE = os.path.join(ROOT, "raw", "take1")
OUT = os.path.join(ROOT, "out")
os.makedirs(OUT, exist_ok=True)
W, H, FPS = 1920, 1080, 30

BG = (12, 12, 12)
INK = (238, 238, 238)
GREY = (150, 150, 150)
RULE = (48, 48, 48)
FONT = "/System/Library/Fonts/HelveticaNeue.ttc"
IDX = {400: 0, 500: 10, 600: 10, 700: 1}


def font(size, weight=400):
    return ImageFont.truetype(FONT, size, index=IDX[weight])


F_BRAND = font(34, 700)
F_LABEL = font(22, 400)
F_SUB = font(34, 500)
F_CARD = font(50, 600)
F_STATE = font(42, 500)
F_NOTE = font(22, 400)
F_CARD_SMALL = font(28, 500)
F_END = font(84, 700)


class Source:
    def __init__(self, name, ext):
        d = os.path.join(TAKE, name)
        self.dir = d
        self.files = sorted(f for f in os.listdir(d) if f.endswith(ext))
        self.ts = [int(f[:8]) for f in self.files]
        self.cache = (None, None)

    def at(self, t):
        i = max(0, bisect.bisect_right(self.ts, t) - 1)
        if self.cache[0] != i:
            self.cache = (i, Image.open(os.path.join(self.dir, self.files[i])).convert("RGB"))
        return self.cache[1]


GL = Source("glasses", ".png")
WV = Source("webview", ".png")
TG = Source("tg", ".jpg")
VO = json.load(open(os.path.join(ROOT, "vo", "lines.json")))
VO_TEXT = {k: v for k, v in VO}


def vo_len(k):
    p = os.path.join(ROOT, "vo", f"vo-{k}.mp3")
    return float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", p]))


# Shots: (vo id, layout, [(src_start_ms, src_end_ms), ...], extra seconds after the voice)
SHOTS = [
    ("01", "hook", [(186500, 195500)], 0.6),
    ("02", "statement", [(195500, 209000)], 1.0),
    ("03", "connect", [(49000, 55500), (149300, 153200), (171800, 186500)], 1.0),
    ("04", "live", [(209500, 217900)], 0.6),
    ("05", "live", [(217900, 234500)], 1.2),
    ("06", "live", [(246500, 262500)], 1.0),
    ("07a", "live", [(296800, 314500), (331200, 336200)], 1.5),
    ("07b", "live", [(338600, 356500)], 2.5),
    ("08", "live", [(375000, 396800)], 3.0),
    ("09", "end", [(406500, 416500)], 2.5),
]


def build_timeline():
    tl, t = [], 0.0
    for vid, layout, pieces, extra in SHOTS:
        dur = vo_len(vid) + 0.4 + extra
        src_total = sum(b - a for a, b in pieces)
        speed = (src_total / 1000.0) / dur if pieces else 1.0
        tl.append(dict(vid=vid, layout=layout, pieces=pieces, start=t, dur=dur, speed=speed, src_total=src_total))
        t += dur
    return tl, t


def src_time(shot, local):
    """Map seconds inside a shot to a source time in ms (plays faster when speed > 1, holds the end when < 1)."""
    if not shot["pieces"]:
        return None
    sp = max(1.0, shot["speed"])
    ms = local * 1000.0 * sp
    for a, b in shot["pieces"]:
        if ms <= b - a:
            return a + ms
        ms -= b - a
    return shot["pieces"][-1][1]


def label(d, xy, text):
    d.text(xy, text, font=F_LABEL, fill=GREY)


def boxed(canvas, img, xy):
    canvas.paste(img, xy)
    d = ImageDraw.Draw(canvas)
    x, y = xy
    d.rectangle([x - 1, y - 1, x + img.width, y + img.height], outline=RULE)


def tg_panel(t, w):
    im = TG.at(t).crop((305, 0, 1366, 663))
    return im.resize((w, round(663 * w / 1061)), Image.LANCZOS)


def phone_panel(t, w):
    im = WV.at(t).copy()
    if t < 176450:  # the API key field shows plain text until the page switches to Connected: blur it
        box = (60, 402, 560, 456)
        im.paste(im.crop(box).filter(ImageFilter.GaussianBlur(9)), box[:2])
    return im.resize((w, round(im.height * w / im.width)), Image.LANCZOS)


def hud_panel(t, scale):
    im = GL.at(t)
    return im.resize((round(576 * scale), round(288 * scale)), Image.NEAREST)


def subtitles(d, text, y0=880):
    lines = textwrap.wrap(text, 92)
    y = y0 + (3 - len(lines)) * 22
    for ln in lines:
        w = d.textlength(ln, font=F_SUB)
        d.text(((W - w) / 2, y), ln, font=F_SUB, fill=INK)
        y += 46


def top_bar(d, shot):
    d.text((60, 36), "DriftTap", font=F_BRAND, fill=INK)
    right = "Live run: Even Hub simulator, Binance Spot Testnet, Telegram"
    d.text((W - 60 - d.textlength(right, font=F_LABEL), 44), right, font=F_LABEL, fill=GREY)
    d.line([(60, 92), (W - 60, 92)], fill=RULE)
    if shot["speed"] > 1.3:
        s = f"Sped up {shot['speed']:.1f}x"
        d.text((W - 60 - d.textlength(s, font=F_LABEL), 104), s, font=F_LABEL, fill=GREY)


def frame(shot, local):
    c = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(c)
    st = src_time(shot, local)
    lay = shot["layout"]
    if lay == "hook":
        # Cold open: the glance itself, glasses only and large.
        d.text((60, 36), "DriftTap", font=F_BRAND, fill=INK)
        right = "Even Realities G2, live on the Even Hub simulator"
        d.text((W - 60 - d.textlength(right, font=F_LABEL), 44), right, font=F_LABEL, fill=GREY)
        d.line([(60, 92), (W - 60, 92)], fill=RULE)
        hud = hud_panel(st, 2.0)
        boxed(c, hud, ((W - hud.width) // 2, 150))
        subtitles(d, VO_TEXT[shot["vid"]], 790)
        return c
    if lay == "statement":
        hud = hud_panel(st, 1.25)
        boxed(c, hud, ((W - hud.width) // 2, 70))
        head = "What it does that built-in Even AI cannot"
        d.text(((W - d.textlength(head, font=F_CARD_SMALL)) / 2, 470), head, font=F_CARD_SMALL, fill=GREY)
        y = 525
        for ln in textwrap.wrap(VO_TEXT["02"], 64):
            d.text(((W - d.textlength(ln, font=F_STATE)) / 2, y), ln, font=F_STATE, fill=INK)
            y += 60
        return c
    top_bar(d, shot)
    if lay == "connect":
        label(d, (60, 130), "Phone page (inside the Even app)")
        boxed(c, phone_panel(st, 450), (60, 166))
        label(d, (560, 130), "Glasses")
        boxed(c, hud_panel(st, 1.0), (560, 166))
        label(d, (1176, 130), "Telegram")
        boxed(c, tg_panel(st, 684), (1176, 166))
        subtitles(d, VO_TEXT[shot["vid"]], 790)
        return c
    label(d, (60, 130), "Glasses")
    boxed(c, hud_panel(st, 1.5), (60, 166))
    label(d, (956, 130), "Telegram")
    boxed(c, tg_panel(st, 904), (956, 166))
    subtitles(d, VO_TEXT[shot["vid"]], 790)
    if shot["vid"] == "04":
        note = "Cut: right after linking, /cap 5000 was sent in Telegram (visible above)."
        d.text((60, 1010), note, font=F_NOTE, fill=GREY)
    if lay == "end" and local > shot["dur"] - 5.5:
        a = min(1.0, (local - (shot["dur"] - 5.5)) / 0.6)
        over = Image.new("RGB", (W, H), BG)
        od = ImageDraw.Draw(over)
        t1 = "DriftTap"
        od.text(((W - od.textlength(t1, font=F_END)) / 2, 380), t1, font=F_END, fill=INK)
        t2 = "github.com/needsbuilder/drifttap"
        od.text(((W - od.textlength(t2, font=F_CARD_SMALL)) / 2, 500), t2, font=F_CARD_SMALL, fill=INK)
        t3 = "Binance Spot Testnet only. Rule-based, no investment advice."
        od.text(((W - od.textlength(t3, font=F_CARD_SMALL)) / 2, 552), t3, font=F_CARD_SMALL, fill=GREY)
        c = Image.blend(c, over, a)
    return c


def main():
    tl, total = build_timeline()
    preview = None
    if "--preview" in sys.argv:
        preview = [float(x) for x in sys.argv[sys.argv.index("--preview") + 1].split(",")]
    for s in tl:
        print(f"{s['vid']} {s['layout']:8} start {s['start']:6.1f}s dur {s['dur']:5.1f}s src {s['src_total']/1000:5.1f}s speed {s['speed']:.2f}")
    print(f"total {total:.1f}s")
    if preview:
        for t in preview:
            s = next(x for x in tl if x["start"] <= t < x["start"] + x["dur"])
            frame(s, t - s["start"]).save(os.path.join(OUT, f"preview-{t:05.1f}.png"))
        return
    video = os.path.join(OUT, "video-only.mp4")
    ff = subprocess.Popen(["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS),
                           "-i", "-", "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", video], stdin=subprocess.PIPE)
    n = round(total * FPS)
    si = 0
    for i in range(n):
        t = i / FPS
        while si + 1 < len(tl) and t >= tl[si + 1]["start"]:
            si += 1
        ff.stdin.write(frame(tl[si], t - tl[si]["start"]).tobytes())
        if i % 300 == 0:
            print(f"frame {i}/{n}", flush=True)
    ff.stdin.close()
    ff.wait()
    # Voice: each line starts 0.4 s into its shot.
    inputs, filters = [], []
    for k, s in enumerate(tl):
        inputs += ["-i", os.path.join(ROOT, "vo", f"vo-{s['vid']}.mp3")]
        ms = round((s["start"] + 0.4) * 1000)
        filters.append(f"[{k + 1}:a]adelay={ms}|{ms}[a{k}]")
    mix = "".join(f"[a{k}]" for k in range(len(tl))) + f"amix=inputs={len(tl)}:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11,apad[aout]"
    final = os.path.join(OUT, "drifttap-demo.mp4")
    subprocess.check_call(["ffmpeg", "-y", "-v", "error", "-i", video, *inputs, "-filter_complex", ";".join(filters) + ";" + mix,
                           "-map", "0:v", "-map", "[aout]", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-t", f"{n / FPS:.3f}", final])
    print("wrote", final)


if __name__ == "__main__":
    main()
