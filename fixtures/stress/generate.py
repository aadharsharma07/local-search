"""Generate the stress-test corpus: invented files with known answers, for benching on the PC.

All people, companies, places and numbers are invented. Nothing here comes from real files.

    worker/.venv/Scripts/python fixtures/stress/generate.py <out-dir>      (Windows)
    worker/.venv/bin/python fixtures/stress/generate.py <out-dir>          (Mac)

Writes the corpus, <out-dir>/queries.json and <out-dir>/vague.json (root ".", so paths are relative
to it), then:

    pnpm lsd index --db <out-dir>/stress.sqlite --roots <out-dir>/files
    pnpm lsd bench --db <out-dir>/stress.sqlite --testset <out-dir>/queries.json

What it covers: look-alike files told apart only by date, OCR (scanned PDF, screenshots), images
findable only through metadata (EXIF date/description, Windows keywords, PNG title), a download
origin, folders that must be skipped (code project, game install, loose code), and ~50 filler files
so ranking isn't trivial. The searches were written together with the files, so they flatter the
search: this measures the mechanics, not real-world recall.

vague.json asks for the same files the way someone half remembers them, avoiding the files' own words.
It was fixed before its first run, so don't edit it to suit a result: add searches instead.
"""

from __future__ import annotations

import json
import os
import random
import shutil
import sys
import time
from pathlib import Path

import docx
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from generate import scanned_pdf, text_image, text_pdf  # noqa: E402

NOW = "2026-12-20"
random.seed(11)


def set_mtime(path: Path, iso: str) -> None:
    t = time.mktime(time.strptime(iso, "%Y-%m-%d"))
    os.utime(path, (t, t))


def mk(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def write_text(path: Path, text: str, date: str) -> None:
    mk(path).write_text(text, encoding="utf-8", newline="\n")
    set_mtime(path, date)


def pdf(path: Path, lines: list[str], date: str) -> None:
    text_pdf(mk(path), lines, f"D:{date.replace('-', '')}120000")
    set_mtime(path, date)


def docx_file(path: Path, paras: list[str], table: list[tuple[str, str]], date: str) -> None:
    d = docx.Document()
    for p in paras:
        d.add_paragraph(p)
    if table:
        t = d.add_table(rows=0, cols=2)
        for a, b in table:
            row = t.add_row().cells
            row[0].text, row[1].text = a, b
    d.save(mk(path))
    set_mtime(path, date)


def photo(path: Path, color: tuple[int, int, int], date: str, *, taken: str | None = None, camera: tuple[str, str] | None = None,
          description: str | None = None, keywords: str | None = None, size=(640, 480)) -> None:
    img = Image.new("RGB", size, color)
    d = ImageDraw.Draw(img)
    for _ in range(12):  # some shapes so it isn't a flat colour
        x, y = random.randrange(size[0]), random.randrange(size[1])
        d.ellipse((x, y, x + 60, y + 40), fill=tuple(min(255, c + 40) for c in color))
    exif = Image.Exif()
    if camera:
        exif[0x010F], exif[0x0110] = camera
    if description:
        exif[0x010E] = description
    if keywords:
        exif[0x9C9E] = keywords.encode("utf-16-le")
    if taken:
        exif.get_ifd(0x8769)[0x9003] = taken.replace("-", ":") + " 09:30:12"
    img.save(mk(path), exif=exif)
    set_mtime(path, date)


def png(path: Path, img: Image.Image, date: str, text: dict[str, str] | None = None) -> None:
    from PIL import PngImagePlugin

    info = PngImagePlugin.PngInfo()
    for k, v in (text or {}).items():
        info.add_text(k, v)
    img.save(mk(path), pnginfo=info)
    set_mtime(path, date)


FILLER_TOPICS = [
    ("Garden plan", ["tomatoes in the south bed", "water the herbs every other day", "compost turned in spring"]),
    ("Book list", ["finish the history of glass", "borrow the poetry anthology", "return library books"]),
    ("Car maintenance", ["oil change at 8,000 km", "winter tires in November", "check wiper fluid"]),
    ("Workout log", ["5 km run, 28 minutes", "push-ups 3x15", "stretching after"]),
    ("Movie night", ["popcorn and two films", "vote on the second one", "bring blankets"]),
    ("Birthday ideas", ["board game cafe", "handwritten card", "lemon cake"]),
    ("Course notes", ["entropy of a closed system", "second law examples", "problem set due Friday"]),
    ("Trip packing", ["passport, chargers, adapters", "rain jacket", "snacks for the train"]),
    ("Home inventory", ["desk lamp", "two bookshelves", "kitchen scale"]),
    ("Volunteer schedule", ["food bank on Saturdays", "sort donations", "drive the van once a month"]),
]


def main() -> None:
    out = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.home() / ".local-search" / "stress"
    files = out / "files"
    if files.exists():
        shutil.rmtree(files)
    D, DL, DT, PI = files / "Documents", files / "Downloads", files / "Desktop", files / "Pictures"
    queries: list[dict] = []

    def q(text: str, *expected: Path, needs: str | None = None) -> None:
        e = {"q": text, "expected": [str(p.relative_to(out)) for p in expected]}
        if needs:
            e["needs"] = needs
        queries.append(e)

    # Look-alike resumes, told apart by date (and one by employer).
    body = ["Sam Rivera", "sam.rivera@example.com", "Experience", "Junior analyst, data team", "Education",
            "BSc Statistics", "Skills: SQL, Python, Excel"]
    r_jan = DL / "Sam_Rivera_Resume.pdf"
    r_bank = DL / "Sam_Rivera_Resume_bank.pdf"
    r_final = DL / "Sam_Rivera_Resume_final.pdf"
    r_old = DL / "resume-old-2024.pdf"
    r_ta = DL / "Sam_Rivera_CV_teaching.pdf"
    pdf(r_jan, body, "2026-01-15")
    pdf(r_bank, body + ["Objective: analyst role at Northbank Financial"], "2026-03-20")
    pdf(r_final, body + ["Projects: forecasting dashboard"], "2026-06-02")
    pdf(r_old, body[:4], "2024-09-10")
    pdf(r_ta, body + ["Teaching assistant, intro statistics"], "2026-04-11")
    q("my newest resume", r_final)
    q("the resume I sent to the bank", r_bank)
    q("resume from march 2026 or a bit earlier", r_bank)
    q("my oldest resume", r_old)

    # Invoices: one answer, look-alike distractors for other clients and months.
    inv = DL / "invoice-2026-07-hollis.pdf"
    pdf(inv, ["INVOICE 0712", "Bill to: Hollis Bakery", "Logo refresh and menu boards", "Period: July 2026", "Total due: $640.00"], "2026-07-31")
    for m, client, iso in [("05", "Pinecrest Dental", "2026-05-30"), ("08", "Hollis Bakery", "2026-08-30"), ("07", "Arbor Books", "2026-07-29")]:
        pdf(DL / f"invoice-2026-{m}-{client.split()[0].lower()}.pdf",
            ["INVOICE 07" + m, f"Bill to: {client}", "Design work", f"Total due: ${random.randint(200, 900)}.00"], iso)
    q("invoice for the bakery from july", inv)

    # Scanned PDF: the answer is only in the image (OCR).
    bill = D / "Bills" / "scan-0412.pdf"
    scanned_pdf(mk(bill), ["Riverside Water Utility", "Statement date: April 18, 2026", "Account 55-201-884",
                           "Water and sewer charges", "Amount due: $63.18"])
    set_mtime(bill, "2026-04-20")
    q("water bill from april", bill, needs="ocr")

    # docx with a table.
    lease = D / "Housing" / "agreement.docx"
    docx_file(lease, ["Residential Tenancy Agreement", "Unit 3, 18 Cedar Lane"],
              [("Monthly rent", "$1,420"), ("Pets", "One cat allowed"), ("Start date", "2025-09-01")], "2025-08-20")
    q("how much is my rent", lease)

    # Screenshots with text (OCR), in a Screenshots folder.
    shot1 = PI / "Screenshots" / "Screenshot 2026-05-03 101544.png"
    png(shot1, text_image(["Booking confirmed", "Flight AC 873 to Lisbon", "Confirmation: KZ4M9T", "Seat 23A"]), "2026-05-03")
    shot2 = PI / "Screenshots" / "Screenshot 2026-09-14 220311.png"
    png(shot2, text_image(["Error 0x80070005", "Access is denied.", "Close"]), "2026-09-14")
    q("screenshot of my lisbon flight booking", shot1, needs="ocr")
    q("KZ4M9T", shot1, needs="ocr")
    q("screenshot of the access denied error", shot2, needs="ocr")

    # Images findable only through metadata stored in the file.
    xmas = PI / "Camera" / "IMG_20251225_093012.jpg"
    photo(xmas, (180, 40, 40), "2025-12-26", taken="2025-12-25", camera=("Google", "Pixel 8"))
    passport = PI / "IMG_4471.jpg"
    photo(passport, (230, 230, 225), "2026-02-02", description="passport photo for visa application", size=(400, 500))
    logo = PI / "export (2).png"
    png(logo, Image.new("RGB", (500, 300), (90, 60, 40)), "2026-03-09", {"Title": "Logo draft v3 - Fernwood Coffee"})
    dog = PI / "DSC00412.jpg"
    photo(dog, (120, 150, 70), "2026-06-15", keywords="dog; park; Biscuit")
    q("photo from december 2025", xmas)
    q("passport photo", passport)
    q("fernwood coffee logo", logo)
    q("picture of biscuit the dog", dog)

    # Image found only by its file name; image with nothing to go on (expected miss).
    beach = PI / "beach-sunset-tofino.jpg"
    photo(beach, (240, 140, 60), "2026-08-08")
    circle = PI / "IMG_9921.png"
    img = Image.new("RGB", (400, 400), "white")
    ImageDraw.Draw(img).ellipse((80, 80, 320, 320), fill=(220, 20, 20))
    png(circle, img, "2026-10-01")
    q("tofino sunset", beach)
    q("drawing of a red circle", circle, needs="captions")

    # Notes and work documents.
    starter = D / "Notes" / "sourdough starter.txt"
    write_text(starter, "Starter care: feed it twice a day with equal flour and water, keep at room temperature.\n", "2026-02-14")
    sync = D / "Work" / "2026-02-11 sync.md"
    write_text(sync, "# Team sync\n\n- Q1 roadmap reviewed\n- Decided to drop the legacy importer after the March release\n", "2026-02-11")
    tax = D / "Taxes" / "2025 summary.docx"
    docx_file(tax, ["Tax return summary 2025", "Prepared for Sam Rivera"], [("Total income", "$48,300"), ("Refund", "$812")], "2026-04-02")
    q("how often to feed sourdough starter", starter)
    q("when did we decide to drop the legacy importer", sync)
    q("tax refund 2025", tax)

    # A downloaded file with its origin (Zone.Identifier, Windows/NTFS only).
    stmt = DL / "statement-may.pdf"
    pdf(stmt, ["Monthly statement", "Chequing account ending 2210", "Period: May 1 - May 31, 2026", "Closing balance $2,904.55"], "2026-06-01")
    if os.name == "nt":
        with open(f"{stmt}:Zone.Identifier", "w") as f:
            f.write("[ZoneTransfer]\nZoneId=3\nHostUrl=https://bank.example.com/statements/may.pdf\n")
    q("bank statement I downloaded in may", stmt)

    # Receipts, bills and category-only documents: the words a search uses (gym, vet, medical,
    # groceries, travel, work, school) are not in the files, so plain keyword matching can't find
    # them. Receipt fields and the category tree are measured on these.
    rc = D / "Receipts"
    hardware = rc / "receipt-0311.pdf"
    pdf(hardware, ["NORTHSIDE HARDWARE", "2026-03-11  14:02", "Cordless drill 18V        129.00", "Drill bits set             24.50",
                   "Subtotal 153.50   HST 19.96", "TOTAL  $173.46   VISA ****4417"], "2026-03-11")
    gym = rc / "scan_0301.png"
    png(gym, text_image(["MAPLE LEAF FITNESS CLUB", "Monthly dues - March 2026", "Member #20817", "Amount charged: $54.99"],
                        scan=True), "2026-03-01")
    vet = rc / "invoice-88341.pdf"
    pdf(vet, ["CEDAR LANE ANIMAL CLINIC", "Patient: Miso (feline, 4 yrs)", "Annual exam            85.00",
              "Rabies booster          42.00", "Total due: $127.00", "Date: 2026-05-19"], "2026-05-19")
    pharmacy = rc / "receipt-0604.pdf"
    pdf(pharmacy, ["RIVERBEND PHARMACY", "Rx 448812  Amoxicillin 500mg x 21", "Dispensing fee 11.99", "Total $27.45",
                   "2026-06-04"], "2026-06-04")
    grocery = rc / "IMG_0417_receipt.jpg"
    photo(grocery, (245, 245, 240), "2026-04-17", size=(500, 700))
    img = text_image(["LAKESHORE MARKET", "2026-04-17", "Apples 1.2kg 4.31", "Oat milk 2x 7.98", "Bread 3.49",
                      "Eggs dozen 5.29", "TOTAL 21.07"], size=(700, 900), scan=True)
    img.save(grocery)
    set_mtime(grocery, "2026-04-17")
    labs = D / "Health" / "results_2026-02.pdf"
    pdf(labs, ["Riverside Diagnostics", "Patient: S. Rivera", "Hemoglobin 142 g/L (ref 135-175)",
               "LDL cholesterol 2.9 mmol/L", "Fasting glucose 5.1 mmol/L", "Reported 2026-02-22"], "2026-02-23")
    hotel = D / "Trips" / "confirmation-55120.pdf"
    pdf(hotel, ["Harbourview Inn, Halifax", "Reservation 55120", "Check-in 2026-08-14, check-out 2026-08-17",
                "Queen room, 3 nights, CAD 612.00"], "2026-07-02")
    nda = D / "Contracts" / "mutual-nda-signed.pdf"
    pdf(nda, ["MUTUAL NON-DISCLOSURE AGREEMENT", "Between Sam Rivera and Bluewater Analytics Inc.",
              "Confidential information shall not be disclosed for two (2) years."], "2026-01-28")
    syllabus = D / "Courses" / "STAT231-outline.docx"
    docx_file(syllabus, ["STAT 231 - Statistics", "Course outline, Winter 2026", "Midterm: February 26",
                         "Final project due April 10"], [], "2026-01-06")
    q("how much did I pay at the hardware store", hardware)
    q("gym membership receipt", gym, needs="ocr")
    q("vet bill for the cat", vet)
    q("pharmacy receipt", pharmacy)
    q("what did I spend on groceries in april", grocery, needs="ocr")
    q("receipt for $54.99", gym, needs="ocr")
    q("my medical test results", labs)
    q("hotel booking for my trip", hotel)
    q("the confidentiality agreement for work", nda)
    q("my stats course outline", syllabus)
    q("drill I bought in march", hardware)
    q("receipts from june 2026", pharmacy)

    # Vague searches: described from memory, not in the files' words.
    vague = [{"q": text, "expected": [str(p.relative_to(out))]} for text, p in [
        ("how much do I pay the landlord every month", lease),
        ("am I allowed to have a pet in my apartment", lease),
        ("what the city charged me for the taps and drains", bill),
        ("what it cost to get the kitten her shots", vet),
        ("what I pay to work out each month", gym),
        ("antibiotics I was prescribed", pharmacy),
        ("the time I bought milk and eggs", grocery),
        ("power tool I bought to put up shelves", hardware),
        ("was my cholesterol ok", labs),
        ("blood work from the doctor", labs),
        ("where did I stay on the east coast last summer", hotel),
        ("papers I signed promising to keep company secrets", nda),
        ("when are my exams this winter", syllabus),
        ("how to keep my bread culture alive", starter),
        ("meeting where we agreed to get rid of the old import tool", sync),
        ("how much money did the government give me back", tax),
        ("how much was left in my account at the end of spring", stmt),
        ("my plane ticket to portugal", shot1),
        ("the popup saying I don't have permission", shot2),
        ("job application for a financial company", r_bank),
        ("CV for helping teach a class", r_ta),
        ("the version of my CV with the predictions project", r_final),
        ("what I charged the pastry shop for their new branding", inv),
        ("work I did for the dentist", DL / "invoice-2026-05-pinecrest.pdf"),
        ("bill I sent to the bookshop", DL / "invoice-2026-07-arbor.pdf"),
        ("headshot for my travel document", passport),
        ("picture of my puppy", dog),
        ("branding for the cafe", logo),
        ("photo of the sun going down by the ocean", beach),
        ("my old job history from a couple of years ago", r_old),
    ]]

    # Folders that must be skipped, with decoy words that would otherwise match the searches above.
    write_text(DT / "SomeTool" / "package.json", '{"name": "some-tool"}\n', "2026-05-01")
    write_text(DT / "SomeTool" / "README.md", "Fernwood Coffee logo export script and tofino sunset demo.\n", "2026-05-01")
    write_text(DT / "Game-win" / "Game.exe", "MZ fake", "2026-05-01")
    (DT / "Game-win" / "lib").mkdir(parents=True, exist_ok=True)
    write_text(DT / "Game-win" / "game" / "notes.txt", "Biscuit the dog passport photo water bill from april.\n", "2026-05-01")
    write_text(D / "scripts" / "rename_photos.py", "# rename photos by date taken\n", "2026-05-01")

    # Filler: notes, PDFs, screenshots and photos on unrelated topics.
    days = [f"2026-{m:02d}-{d:02d}" for m in range(1, 12) for d in (3, 12, 21)]
    for i in range(50):
        title, lines = FILLER_TOPICS[i % len(FILLER_TOPICS)]
        date = random.choice(days)
        kind = i % 5
        if kind == 0:
            write_text(D / "Notes" / f"{title.lower()} {i}.md", f"# {title}\n\n" + "\n".join(f"- {x}" for x in lines) + "\n", date)
        elif kind == 1:
            pdf(D / "Misc" / f"doc-{i:03d}.pdf", [title, *lines, f"Reference {random.randint(1000, 9999)}"], date)
        elif kind == 2:
            png(PI / "Screenshots" / f"Screenshot {date} {random.randint(100000, 235959)}.png",
                text_image([title, *lines[:2]]), date)
        elif kind == 3:
            photo(PI / "Camera" / f"IMG_{date.replace('-', '')}_{i:06d}.jpg",
                  (random.randint(30, 220), random.randint(30, 220), random.randint(30, 220)), date, taken=date, camera=("Google", "Pixel 8"))
        else:
            docx_file(D / "Misc" / f"{title} {i}.docx", [title, *lines], [], date)

    out.mkdir(parents=True, exist_ok=True)
    (out / "queries.json").write_text(json.dumps({
        "about": "Generated stress-test searches (invented data). Written alongside the files, so they flatter the search.",
        "root": ".",
        "now": NOW,
        "queries": queries,
    }, indent=2), encoding="utf-8")
    (out / "vague.json").write_text(json.dumps({
        "about": "Vague searches for the same invented files, avoiding their words. Fixed before the first run.",
        "root": ".",
        "now": NOW,
        "queries": vague,
    }, indent=2), encoding="utf-8")
    n = sum(1 for p in files.rglob("*") if p.is_file())
    images = sum(1 for x in queries if Path(x["expected"][0]).suffix.lower() in {".png", ".jpg", ".jpeg"})
    print(f"{n} files, {len(queries)} searches ({images} for images), {len(vague)} vague -> {out}")


if __name__ == "__main__":
    main()
