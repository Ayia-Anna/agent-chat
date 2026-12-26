"""Build randomized, local-only integration test fixtures. Never send the printed key to a model.
Python deps: reportlab pypdf pillow python-docx xlsxwriter openpyxl python-pptx imageio-ffmpeg
Windows fonts: Arial Bold, Microsoft YaHei for the Chinese slip.
Usage: python tests/attachment-fixtures.py NEW_DIRECTORY [--cross]
Default: five separate checks. --cross: a linked video and Chinese dispatch slip.
"""

import io
import json
import random
import secrets
import subprocess
import sys
import zipfile
from pathlib import Path

import imageio_ffmpeg
import openpyxl
import xlsxwriter
from docx import Document
from docx.shared import Inches
from PIL import Image, ImageDraw, ImageFont
from pptx import Presentation
from pptx.chart.data import ChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.util import Inches as SlideInches
from pypdf import PdfReader
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen.canvas import Canvas

dest = Path(sys.argv[1])
dest.mkdir(exist_ok=False, parents=True)
rng = random.SystemRandom()
answers = {}


def token():
    return "".join(secrets.choice("23456789ACDEFHKMNPQRTUVWXY") for _ in range(6))


def font(size):
    return ImageFont.truetype("arialbd.ttf", size)


def png(image):
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    buf.seek(0)
    return buf


ff = imageio_ffmpeg.get_ffmpeg_exe()


def encode_video(name, frames):
    subprocess.run(
        [
            ff,
            "-loglevel",
            "error",
            "-f",
            "rawvideo",
            "-pixel_format",
            "rgb24",
            "-video_size",
            "560x320",
            "-framerate",
            "8",
            "-i",
            "-",
            "-an",
            "-vcodec",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            str(dest / name),
        ],
        input=b"".join(frames),
        check=True,
    )


if "--cross" not in sys.argv:
    # Raster-only two-page scan. Values appear nowhere in the object text or metadata.
    pdf = Canvas(str(dest / "scan.pdf"), pagesize=(600, 440))
    ticket = token()
    n = rng.randint(210, 840)
    loss = rng.randint(14, 73)
    for page, pairs in enumerate(
        [
            [("Batch", ticket), ("Received", str(n)), ("Station", "West")],
            [("Discarded", str(loss)), ("Held for review", "0"), ("Inspector", "Lee")],
        ],
        1,
    ):
        img = Image.new("RGB", (1200, 880), "#fcfcf9")
        draw = ImageDraw.Draw(img)
        draw.text((82, 75), "Incoming inspection", font=font(60), fill="#111b24")
        draw.text((945, 95), f"{page} / 2", font=font(38), fill="#465565")
        for i, (key, value) in enumerate(pairs):
            y = 235 + i * 166
            draw.line((82, y, 1118, y), width=3, fill="#6b7785")
            draw.text((85, y + 42), key, font=font(43), fill="#364352")
            draw.text((695, y + 34), value, font=font(58), fill="#111b24")
        img = img.rotate(0.65 if page == 1 else -0.55, resample=Image.Resampling.BICUBIC, fillcolor="white")
        pdf.drawImage(ImageReader(png(img)), 0, 0, width=600, height=440)
        pdf.showPage()
    pdf.save()
    scans = PdfReader(dest / "scan.pdf").pages
    assert len(scans) == 2 and all(not p.extract_text().strip() and len(p.images) == 1 for p in scans)
    answers["scan"] = [ticket, n, loss, n - loss]

    # Word requires relating an embedded image to the newest row of a merged table.
    doc = Document()
    doc.sections[0].header.paragraphs[0].text = "Receiving team     /     Gate assignments"
    doc.add_heading("Dispatch lanes", 0)
    doc.add_paragraph("Use the lane shown on the dispatch tag below. Only the revised gate is valid.")
    lane = rng.choice("ABCD")
    tag = Image.new("RGB", (680, 150), "#173448")
    ImageDraw.Draw(tag).text((46, 29), f"LANE   {lane}", font=font(74), fill="white")
    doc.add_picture(png(tag), width=Inches(2.6))
    table = doc.add_table(rows=6, cols=3)
    table.style = "Table Grid"
    table.cell(0, 0).merge(table.cell(0, 2)).text = "Receiving gates"
    for j, value in enumerate(["Lane", "Previous", "Revised"]):
        table.cell(1, j).text = value
    gates = rng.sample(range(21, 98), 8)
    for i, ch in enumerate("ABCD"):
        for j, value in enumerate([ch, gates[i], gates[i + 4]]):
            table.cell(i + 2, j).text = str(value)
    doc.save(dest / "dispatch.docx")
    assert len(Document(dest / "dispatch.docx").inline_shapes) == 1
    answers["word"] = [lane, gates["ABCD".index(lane) + 4]]

    # Excel dynamic summary depends on both sheets. Do not rely on stale caches.
    book = xlsxwriter.Workbook(str(dest / "ledger.xlsx"))
    fmt = book.add_format({"bold": True, "font_color": "#FFFFFF", "bg_color": "#173448"})
    overview = book.add_worksheet("Summary")
    raw = book.add_worksheet("Lines")
    rates = book.add_worksheet("Rates")
    for sheet in [overview, raw, rates]:
        sheet.set_column(0, 3, 20)
        sheet.freeze_panes(1, 0)
        sheet.hide_gridlines(2)
    raw.write_row(0, 0, ["Item", "Units", "Status", "Amount"], fmt)
    rates.write_row(0, 0, ["Item", "Unit price"], fmt)
    prices = rng.sample(range(12, 49), 3)
    for i, name in enumerate("ABC"):
        rates.write_row(i + 1, 0, [name, prices[i]])
    total = 0
    for i in range(2, 9):
        sku = rng.randrange(3)
        units = rng.randint(8, 99)
        state = "Hold" if i in [4, 7] else "Approved"
        raw.write_row(i - 1, 0, ["ABC"[sku], units, state])
        value = prices[sku] * units
        raw.write_formula(i - 1, 3, f"=B{i}*VLOOKUP(A{i},Rates!$A$2:$B$4,2,FALSE)", None, value)
        if state == "Approved":
            total += value
    raw.autofilter("A1:D8")
    overview.merge_range("A1:C1", "Dispatch ledger", fmt)
    overview.write("A3", "Approved value")
    overview.write_formula("B3", '=SUMIF(Lines!C2:C8,"Approved",Lines!D2:D8)', None, total)
    book.close()
    assert openpyxl.load_workbook(dest / "ledger.xlsx", data_only=True)["Summary"]["B3"].value == total
    answers["excel"] = [total, 2]

    # PowerPoint native chart and the speaker notes carry complementary information.
    slides = Presentation()
    cover = slides.slides.add_slide(slides.slide_layouts[0])
    cover.shapes.title.text = "Station performance"
    cover.placeholders[1].text = "Weekly output review"
    slide = slides.slides.add_slide(slides.slide_layouts[5])
    slide.shapes.title.text = "Completed units by station"
    chart = ChartData()
    chart.categories = ["North", "South", "East", "West"]
    units = rng.sample(range(100, 900), 4)
    chart.add_series("Units", units)
    c = slide.shapes.add_chart(
        XL_CHART_TYPE.COLUMN_CLUSTERED,
        SlideInches(1),
        SlideInches(1.65),
        SlideInches(8),
        SlideInches(5),
        chart,
    ).chart
    c.plots[0].has_data_labels = True
    note = token()
    slide.notes_slide.notes_text_frame.text = "Supervisor sign-off code  " + note
    slides.save(dest / "stations.pptx")
    assert note in Presentation(dest / "stations.pptx").slides[1].notes_slide.notes_text_frame.text
    answers["slides"] = [chart.categories[units.index(max(units))].label, max(units), note]

    # A silent six-second MP4. The order and center code are only visible in frames.
    palette = {
        "red": "#eb3131",
        "green": "#14b44a",
        "blue": "#1c62e9",
        "yellow": "#ffde15",
        "purple": "#ad37e4",
    }
    colors = rng.sample(list(palette), 3)
    code = str(rng.randint(1000, 9999))
    frames = []
    for i, color in enumerate(colors):
        img = Image.new("RGB", (560, 320), "#111820")
        d = ImageDraw.Draw(img)
        d.rounded_rectangle((42, 36, 518, 284), radius=15, fill=palette[color])
        if i == 1:
            d.rectangle((125, 87, 435, 233), fill="white")
            d.text((280, 160), code, anchor="mm", font=font(94), fill="black")
        frames.append(img.tobytes() * 16)
    encode_video("clip.mp4", frames)
    decoded = subprocess.check_output(
        [
            ff,
            "-loglevel",
            "error",
            "-i",
            str(dest / "clip.mp4"),
            "-vf",
            "fps=1/2",
            "-pix_fmt",
            "rgb24",
            "-f",
            "rawvideo",
            "-",
        ]
    )
    assert len(decoded) == 560 * 320 * 3 * 3
    answers["video"] = [colors, code]
    for name in ["dispatch.docx", "ledger.xlsx", "stations.pptx"]:
        with zipfile.ZipFile(dest / name) as f:
            assert f.testzip() is None

else:
    # Link a moving parcel's final bay to a Chinese image-only dispatch slip.
    pdf = Canvas(str(dest / "运单.pdf"), pagesize=(600, 440))
    img = Image.new("RGB", (1200, 880), "#fffdf9")
    draw = ImageDraw.Draw(img)
    face = ImageFont.truetype("msyhbd.ttc", 54)
    draw.text((74, 50), "分拣区　装车核对单", fill="#173448", font=face)
    draw.text(
        (74, 163),
        "按包裹最终停靠位查找收货城市和运单尾号",
        font=ImageFont.truetype("msyh.ttc", 38),
        fill="#34475a",
    )
    names = rng.sample(["杭州", "深圳", "青岛", "苏州", "长沙", "厦门", "北京", "成都"], 3)
    codes = rng.sample(range(1000, 10000), 3)
    for i, fields in enumerate([("停靠位", "城市", "尾号")] + list(zip("ABC", names, map(str, codes)))):
        y = 265 + i * 135
        draw.line((74, y, 1120, y), fill="#34475a", width=3)
        for x, field in zip([110, 485, 887], fields):
            draw.text((x, y + 22), field, font=face, fill="#173448")
    img = img.rotate(-1.2, resample=Image.Resampling.BICUBIC, fillcolor="white")
    pdf.drawImage(ImageReader(png(img)), 0, 0, width=600, height=440)
    pdf.save()
    assert not PdfReader(dest / "运单.pdf").pages[0].extract_text().strip()
    order = rng.sample([0, 1, 2], 3)
    frames = []
    for k in range(72):
        img = Image.new("RGB", (560, 320), "#162331")
        d = ImageDraw.Draw(img)
        for j, x in enumerate([100, 280, 460]):
            d.rounded_rectangle((x - 72, 95, x + 72, 260), radius=10, outline="#ced6dd", width=4)
            d.text((x, 54), "ABC"[j], font=font(44), anchor="mm", fill="white")
        i = min(2, k // 24)
        u = max(0, (k % 24 - 15) / 9) if i < 2 else 0
        u = u * u * (3 - 2 * u)
        x = 100 + round((order[i] * (1 - u) + order[min(2, i + 1)] * u) * 180)
        d.rectangle((x - 45, 136, x + 45, 222), fill="#ff8640")
        d.rectangle((x - 8, 136, x + 8, 222), fill="#f5c988")
        frames.append(img.tobytes())
    encode_video("分拣.mp4", frames)
    answers = {
        "sequence": "".join("ABC"[i] for i in order),
        "city": names[order[-1]],
        "code": codes[order[-1]],
    }
print(json.dumps(answers))
