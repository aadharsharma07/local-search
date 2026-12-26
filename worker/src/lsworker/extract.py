"""Per-type text extraction. One file in, text (with page numbers when known) out.

Never raises for a bad file: errors are returned in the result so the caller can mark the
file failed and move on. Crashes and hangs are handled by the caller (timeout + restart).
"""

from __future__ import annotations

import io
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime
from pathlib import Path

from . import ocr

EXTRACTOR_VERSION = "0.3.0"  # 0.2.0: image metadata page + content_date; 0.3.0: Windows OCR retries sideways text
MIN_PAGE_CHARS = 20  # below this a PDF page is treated as scanned and OCR'd
OCR_DPI = 200
WORD_GAP = 0.1  # wider than this share of the line height is a space between words

PDF_EXTS = {".pdf"}
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff", ".gif"}
DOCX_EXTS = {".docx"}
CODE_EXTS = {
    ".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".go", ".rs", ".java", ".kt", ".c", ".h",
    ".cpp", ".hpp", ".cs", ".rb", ".php", ".swift", ".sh", ".ps1", ".bat", ".sql", ".lua", ".r",
    ".scala", ".css", ".scss", ".html", ".vue", ".svelte",
}
TEXT_EXTS = {".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".yaml", ".yml", ".toml",
             ".ini", ".log", ".xml", ".rst", ".tex", ".org"}


def kind_for(ext: str) -> str:
    ext = ext.lower()
    if ext in PDF_EXTS or ext in DOCX_EXTS:
        return "document"
    if ext in IMAGE_EXTS:
        return "image"
    if ext in CODE_EXTS:
        return "code"
    if ext in TEXT_EXTS:
        return "text"
    return "other"


@dataclass
class Page:
    page: int | None
    text: str
    method: str  # text | ocr:<engine> | docx | plain


@dataclass
class Result:
    path: str
    kind: str
    ok: bool
    extractor: str = EXTRACTOR_VERSION
    pages: list[Page] = field(default_factory=list)
    error: str | None = None
    ms: float = 0.0
    ocr_engine: str | None = None
    content_date: int | None = None  # unix ms of a date stored inside the file (EXIF), if any

    @property
    def text(self) -> str:
        return "\n\n".join(p.text for p in self.pages if p.text)

    def to_json(self) -> dict:
        d = asdict(self)
        d["text"] = self.text
        d["chars"] = len(d["text"])
        return d


def _decode(raw: bytes) -> str:
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw[3:].decode("utf-8", errors="replace")
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16", errors="replace")
    if b"\x00" in raw[:4096]:
        raise ValueError("binary content")
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("cp1252", errors="replace")


def _open_pdf(path: Path):
    import pypdfium2 as pdfium

    try:
        return pdfium.PdfDocument(path)
    except pdfium.PdfiumError as e:
        if "password" in str(e).lower():
            raise ValueError("encrypted PDF") from e
        raise


def pdf_preview(path: Path, size: int = 132) -> bytes:
    """A square JPEG of the top of the first page, without its empty margins (they'd be most of it)."""
    from PIL import Image, ImageOps

    with _open_pdf(path) as doc:
        page = doc[0]
        try:
            w, h = page.get_size()
            img = page.render(scale=4 * size / max(w, h)).to_pil().convert("RGB")
        finally:
            page.close()
    ink = ImageOps.invert(img.convert("L")).point(lambda v: 255 if v > 40 else 0).getbbox()
    left, top, right, _ = ink or (0, 0, *img.size)
    pad = size // 12
    side = min(max(right - left + 2 * pad, img.width * 2 // 5), *img.size)
    x = max(0, min((left + right - side) // 2, img.width - side))
    y = max(0, min(top - pad, img.height - side))
    img = img.crop((x, y, x + side, y + side)).resize((size, size), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    img.save(out, "JPEG", quality=80)
    return out.getvalue()


def _same_line_gap(tp, i: int, j: int) -> float | None:
    """Space between characters i and j as a share of the line height; None on different lines."""
    l0, b0, r0, t0 = tp.get_charbox(i, loose=True)
    l1, b1, _r1, t1 = tp.get_charbox(j, loose=True)
    height = min(t0 - b0, t1 - b1)
    if height <= 0 or min(t0, t1) - max(b0, b1) < height / 2:
        return None
    gap = (l1 - r0) / height
    return gap if gap > -0.5 else None  # far to the left: a new line or column


def _pdf_text(page) -> str:
    """Page text in reading order.

    PDFium starts a new line whenever a PDF repositions its text, which some PDFs do between the
    words of a line or even inside a word, so each break is checked against the letter positions.
    (get_text_bounded() drops such breaks and glues the words together.)
    """
    import pypdfium2.raw as raw

    tp = page.get_textpage()
    try:
        n = tp.count_chars()
        text = tp.get_text_range() if n else ""
        if len(text) != n:  # characters outside the BMP or unmapped: go one by one to keep the indexes
            text = "".join(chr(raw.FPDFText_GetUnicode(tp, i)) for i in range(n))
        out: list[str] = []
        pos = 0
        while (brk := text.find("\r\n", pos)) >= 0:
            out.append(text[pos:brk])
            pos = brk + 2
            gap = None
            if 0 < brk and pos < n and not text[brk - 1].isspace() and not text[pos].isspace():
                gap = _same_line_gap(tp, brk - 1, pos)
            out.append("\n" if gap is None else " " if gap > WORD_GAP else "")
        out.append(text[pos:])
    finally:
        tp.close()
    # PDFium marks the hyphen of a word split across two lines with U+0002 (or U+FFFE).
    joined = "".join(out).replace("\x02", "-").replace("\ufffe", "-").replace("\x00", "")
    # Characters outside the BMP come one UTF-16 half at a time.
    return joined.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace").strip()


def _pdf(path: Path, res: Result, ocr_name: str) -> None:
    engine = None
    with _open_pdf(path) as doc:
        if len(doc) == 0:
            raise ValueError("PDF has no readable pages")
        doc.init_forms()  # so filled-in form fields show up on pages that go to OCR
        for i in range(1, len(doc) + 1):
            page = doc[i - 1]
            try:
                text = _pdf_text(page)
                if len(text) >= MIN_PAGE_CHARS:
                    res.pages.append(Page(i, text, "text"))
                    continue
                if engine is None:
                    engine = (ocr_name != "none" and ocr.resolve(ocr_name)) or False
                if not engine:
                    res.pages.append(Page(i, text, "text"))
                    continue
                name, fn = engine
                img = page.render(scale=OCR_DPI / 72).to_pil().convert("RGB")
                res.pages.append(Page(i, fn(img).strip(), f"ocr:{name}"))
                res.ocr_engine = name
            finally:
                page.close()


FORMAT_WORDS = {
    "JPEG": "JPEG photo image",
    "PNG": "PNG image",
    "WEBP": "WebP image",
    "GIF": "GIF image",
    "BMP": "bitmap image",
    "TIFF": "TIFF image scan",
}
# EXIF tags (base IFD and Exif sub-IFD) worth indexing as text.
_EXIF_TEXT = {0x010E: "description", 0x013B: "artist", 0x9286: "comment"}
_EXIF_XP = {0x9C9B: "title", 0x9C9F: "subject", 0x9C9E: "keywords", 0x9C9C: "comment"}
_PNG_TEXT_KEYS = ("title", "description", "comment", "software", "author", "subject", "keywords")


def _exif_date(raw: str | None) -> datetime | None:
    if not raw:
        return None
    try:
        return datetime.strptime(raw.strip()[:19], "%Y:%m:%d %H:%M:%S")
    except ValueError:
        return None


def _image_meta(img, res: Result) -> str:
    """Searchable text from metadata stored inside the image itself.

    Only content-intrinsic data: texts are keyed by content hash, so nothing derived from the
    path (file or folder names) may go in here. No GPS/location.
    """
    parts: list[str] = [FORMAT_WORDS.get(img.format or "", f"{img.format or ''} image".strip())]
    w, h = img.size
    parts.append(f"{w}x{h} pixels, {'portrait' if h > w else 'landscape' if w > h else 'square'}")

    exif = img.getexif()
    sub = exif.get_ifd(0x8769) if exif else {}
    taken = _exif_date(sub.get(0x9003) or exif.get(0x0132))  # DateTimeOriginal, else DateTime
    if taken:
        parts.append(f"taken {taken:%Y-%m-%d}, {taken:%B %Y}")
        res.content_date = int(taken.timestamp() * 1000)
    camera = " ".join(str(exif.get(t, "")).strip() for t in (0x010F, 0x0110)).strip()  # Make, Model
    if camera:
        parts.append(f"camera {camera}")
    for tag, label in _EXIF_TEXT.items():
        v = exif.get(tag) or sub.get(tag)
        if isinstance(v, bytes):  # UserComment carries an 8-byte charset header
            v = v[8:].decode("utf-8", errors="ignore") if v[:8] in (b"ASCII\0\0\0", b"UNICODE\0") else ""
        if isinstance(v, str) and v.strip(" \x00"):
            parts.append(f"{label}: {v.strip(chr(0)).strip()}")
    for tag, label in _EXIF_XP.items():
        v = exif.get(tag)
        if isinstance(v, (bytes, tuple)):  # Windows XP* tags: UTF-16LE bytes
            v = bytes(v).decode("utf-16-le", errors="ignore").strip("\x00 ")
            if v:
                parts.append(f"{label}: {v}")

    info = {k.lower(): v for k, v in (getattr(img, "text", None) or {}).items() if isinstance(v, str)}
    for key in _PNG_TEXT_KEYS:
        v = info.get(key, "").strip()
        if v:
            parts.append(f"{key}: {v[:300]}")
    return ". ".join(parts)


def _image(path: Path, res: Result, ocr_name: str) -> None:
    from PIL import Image

    if ocr_name == "none":
        # OCR switched off: the image is still indexed, by name and metadata only.
        with Image.open(path) as img:
            img.verify()
        res.pages.append(Page(None, "", "none"))
    else:
        engine = ocr.resolve(ocr_name)
        if engine is None:
            raise RuntimeError("no OCR engine available")
        name, fn = engine
        with Image.open(path) as img:
            img.load()
            res.pages.append(Page(None, fn(img).strip(), f"ocr:{name}"))
        res.ocr_engine = name
    # Always add metadata, so images with no readable text are still findable by more than name.
    with Image.open(path) as img:
        res.pages.append(Page(None, _image_meta(img, res), "meta"))


def _docx(path: Path, res: Result) -> None:
    import docx

    d = docx.Document(str(path))
    parts = [p.text for p in d.paragraphs if p.text.strip()]
    for table in d.tables:
        for row in table.rows:
            cells = [c.text.strip() for c in row.cells]
            if any(cells):
                parts.append(" | ".join(cells))
    res.pages.append(Page(None, "\n".join(parts), "docx"))


def extract(path: str | Path, ocr_engine: str = "auto", max_bytes: int = 10 * 1024 * 1024) -> Result:
    p = Path(path)
    ext = p.suffix.lower()
    res = Result(path=str(p), kind=kind_for(ext), ok=False)
    t0 = time.perf_counter()
    try:
        size = p.stat().st_size
        if size > max_bytes:
            raise ValueError(f"file too large ({size} bytes)")
        if ext in PDF_EXTS:
            _pdf(p, res, ocr_engine)
        elif ext in IMAGE_EXTS:
            _image(p, res, ocr_engine)
        elif ext in DOCX_EXTS:
            _docx(p, res)
        elif ext in TEXT_EXTS or ext in CODE_EXTS:
            res.pages.append(Page(None, _decode(p.read_bytes()), "plain"))
        else:
            raise ValueError(f"unsupported type {ext or '(none)'}")
        res.ok = True
    except Exception as e:  # noqa: BLE001 - report every failure, never crash the worker
        res.error = f"{type(e).__name__}: {e}"
    res.ms = round((time.perf_counter() - t0) * 1000, 1)
    return res
