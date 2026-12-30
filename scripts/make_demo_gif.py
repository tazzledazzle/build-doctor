#!/usr/bin/env python3
"""Render docs/demo.gif: a 30-second walkthrough of the BuildDoctor UI (illustrative mock render).

Replace it with a real screen recording once deployed (see README -> "Re-recording the GIF").
Usage: python3 scripts/make_demo_gif.py   (needs: pip install pillow)
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

W, H, FPS, SECONDS = 960, 540, 5, 30
BG, PANEL, LINE, TEXT, MUTED = (15, 20, 25), (23, 29, 36), (42, 50, 60), (230, 233, 238), (139, 149, 163)
ACCENT, OK, USER_BG, BOT_BG = (246, 130, 31), (63, 185, 80), (36, 50, 66), (29, 37, 46)

FONT_DIR = "/usr/share/fonts/truetype/dejavu/"
f = lambda name, size: ImageFont.truetype(FONT_DIR + name, size)
SANS, BOLD, MONO = f("DejaVuSans.ttf", 13), f("DejaVuSans-Bold.ttf", 13), f("DejaVuSansMono.ttf", 11)
TITLE, SMALL = f("DejaVuSans-Bold.ttf", 20), f("DejaVuSans.ttf", 11)

# Illustrative pipeline timings (seconds into each run): (step, start, end, detail)
STEPS = [
    ("normalize", 0.3, 0.9, "42 lines → 1 chunk(s), fingerprint 9c1f…"),
    ("summarize-chunk-1", 1.0, 3.2, "2,904 chars · 612 tok"),
    ("classify", 3.3, 5.0, "DEPENDENCY_RESOLUTION @ 92% · 1,044 tok"),
    ("recall-similar", 5.1, 5.6, "0 exact, 0 same-category"),
    ("propose-fix", 5.7, 8.4, "2 fix(es) · 1,310 tok"),
    ("self-check", 8.5, 10.0, "passed · 402 tok"),
    ("persist", 10.1, 10.6, "saved"),
]
STEPS_RUN2 = [  # second run is faster and finds the exact memory hit
    ("normalize", 0.2, 0.5, "42 lines → 1 chunk(s), fingerprint 9c1f…"),
    ("summarize-chunk-1", 0.6, 1.9, "2,904 chars · 598 tok"),
    ("classify", 2.0, 3.2, "DEPENDENCY_RESOLUTION @ 94% · 1,020 tok"),
    ("recall-similar", 3.3, 3.7, "1 exact, 0 same-category"),
    ("propose-fix", 3.8, 5.4, "2 fix(es) · 1,288 tok"),
    ("self-check", 5.5, 6.4, "passed · 380 tok"),
    ("persist", 6.5, 6.9, "saved"),
]


def rrect(d, box, fill, outline=None, r=10):
    d.rounded_rectangle(box, radius=r, fill=fill, outline=outline)


def wrap(text, width):
    out, line = [], ""
    for word in text.split():
        if len(line) + len(word) + 1 > width:
            out.append(line)
            line = word
        else:
            line = (line + " " + word).strip()
    return out + [line]


def draw_frame(t):
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    d.text((24, 14), "BuildDoctor", font=TITLE, fill=TEXT)
    d.text((24, 40), "CI failure triage · Llama 3.3 on Workers AI · Cloudflare Workflows", font=SMALL, fill=MUTED)

    rrect(d, (16, 64, 640, 510), PANEL, LINE)  # chat panel
    rrect(d, (656, 64, 944, 510), PANEL, LINE)  # timeline panel

    # Sample buttons (clicked twice: t≈2.5 and t≈20.5)
    clicking = 2.0 <= t < 3.0 or 20.0 <= t < 21.0
    x = 28
    for i, label in enumerate(["Gradle dependency conflict", "Bazel cache miss", "Flaky test", "Gradle OOM"]):
        w = int(d.textlength(label, font=SANS)) + 24
        hot = clicking and i == 0
        rrect(d, (x, 74, x + w, 100), (60, 40, 20) if hot else (31, 39, 48), ACCENT if hot else LINE, r=13)
        d.text((x + 12, 80), label, font=SANS, fill=TEXT)
        x += w + 8

    # Which run are we in, and how far along?
    run1_start, run2_start = 3.0, 21.0
    in_run2 = t >= run2_start
    rt = t - (run2_start if in_run2 else run1_start)
    steps = STEPS_RUN2 if in_run2 else STEPS
    started = (t >= run1_start)
    done_at = steps[-1][2] + 0.4
    finished = started and rt >= done_at

    y = 112
    if started:  # first user message stays on screen throughout
        msgs = [("user", "📋 Sample: Gradle dependency conflict")]
        if in_run2:
            msgs = [("user", "Sample: Gradle dependency conflict (first run)"), ("bot", "DEPENDENCY_RESOLUTION · 92% (see above)")]
            msgs = [("user", "Sample: Gradle dependency conflict")]
        for role, text in msgs:
            tw = int(d.textlength(text.replace("📋 ", ""), font=SANS)) + 24
            rrect(d, (628 - tw, y, 628, y + 30), USER_BG)
            d.text((640 - tw, y + 7), text.replace("📋 ", ""), font=SANS, fill=TEXT)
            y += 40

    def result_card(top, seen_before):
        rrect(d, (28, top, 628, top + 292 - (top - 152)), BOT_BG, LINE)
        d.rounded_rectangle((40, top + 12, 250, top + 34), radius=6, fill=ACCENT)
        d.text((48, top + 16), "DEPENDENCY_RESOLUTION", font=BOLD, fill=(17, 17, 17))
        d.text((262, top + 16), "92% confidence" if not seen_before else "94% confidence", font=SANS, fill=MUTED)
        ty = top + 44
        for ln in wrap("jackson-bom pins jackson-databind strictly to 2.15.2, but com.acme:ingest-client:3.4.1 requires 2.18.0.", 78):
            d.text((40, ty), ln, font=SANS, fill=TEXT)
            ty += 18
        d.text((40, ty + 4), "Evidence", font=SMALL, fill=MUTED)
        ty += 22
        d.text((40, ty), "…jackson-databind:{strictly 2.15.2}", font=MONO, fill=TEXT)
        ty += 18
        d.text((40, ty), "Cannot find a version of 'jackson-databind' that satisfies…", font=MONO, fill=TEXT)
        ty += 26
        d.text((40, ty), "1. Align Jackson versions through the BOM  (risk: low)", font=BOLD, fill=TEXT)
        ty += 20
        for ln in ["• Bump jackson-bom to 2.18.0 in gradle/libs.versions.toml", "• Run ./gradlew :app:dependencyInsight --dependency jackson-databind"]:
            d.text((52, ty), ln, font=SANS, fill=TEXT)
            ty += 18
        foot = "🧠 Seen before 2×  · " if seen_before else "New failure signature 9c1f…  · "
        foot = ("Seen before 2×" if seen_before else "New failure signature") + " · self-check passed · 4,806 tok"
        d.text((40, ty + 10), foot, font=SMALL, fill=OK if seen_before else MUTED)

    if started and not finished:
        rrect(d, (28, y, 220, y + 30), BOT_BG, LINE)
        dots = "." * (1 + int(t * 3) % 3)
        d.text((40, y + 7), "Working" + dots, font=SANS, fill=MUTED)
    elif finished:
        result_card(y, in_run2)

    # Composer
    rrect(d, (28, 440, 628, 498), (13, 17, 23), LINE, r=8)
    d.text((40, 450), "Paste a build log, or ask a follow-up question…", font=SANS, fill=MUTED)

    # Timeline panel
    d.text((668, 74), "WORKFLOW TIMELINE", font=SMALL, fill=MUTED)
    ty = 100
    if not started:
        d.text((668, ty), "Run a triage to see steps.", font=SMALL, fill=MUTED)
    else:
        for name, s, e, detail in steps:
            if rt < s:
                break
            status_done = rt >= e
            col = OK if status_done else ACCENT
            d.rectangle((662, ty, 665, ty + 30), fill=col)
            mark = "✓" if status_done else "…"
            d.text((674, ty), f"{mark} {name}", font=SANS, fill=TEXT)
            meta = f"{int((e - s) * 1000)} ms · {detail}" if status_done else "running"
            d.text((674, ty + 15), meta[:38], font=SMALL, fill=MUTED)
            ty += 38

    # Memory panel
    d.text((668, 392), "AGENT MEMORY (D1)", font=SMALL, fill=MUTED)
    seen = 0
    if t >= run1_start + STEPS[-1][2]:
        seen = 1
    if t >= run2_start + STEPS_RUN2[-1][2]:
        seen = 2
    if seen:
        d.rectangle((662, 412, 665, 442), fill=OK if seen == 2 else LINE)
        d.text((674, 412), f"DEPENDENCY_RESOLUTION ×{seen}", font=SANS, fill=TEXT)
        d.text((674, 428), "jackson-bom pins databind 2.15.2…", font=SMALL, fill=MUTED)
    else:
        d.text((668, 412), "No failures learned yet.", font=SMALL, fill=MUTED)

    d.text((24, 520), "Illustrative render, not a live recording", font=SMALL, fill=(90, 100, 112))
    return img


def main():
    frames = [draw_frame(i / FPS) for i in range(FPS * SECONDS)]
    out = Path(__file__).resolve().parent.parent / "docs" / "demo.gif"
    out.parent.mkdir(exist_ok=True)
    frames[0].save(out, save_all=True, append_images=frames[1:], duration=int(1000 / FPS), loop=0, optimize=True)
    print(f"wrote {out} ({out.stat().st_size / 1024:.0f} KiB, {len(frames)} frames, {SECONDS}s)")
    # Also drop a mid-run and a final still for quick visual checks
    frames[int(8 * FPS)].save(out.with_name("demo-midrun.png"))
    frames[int(29 * FPS)].save(out.with_name("demo-final.png"))


if __name__ == "__main__":
    main()
