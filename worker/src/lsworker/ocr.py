"""OCR engines behind one interface: image in, text out.

Engines:
- windows:   Windows.Media.Ocr via pywinrt (Windows only, built into the OS)
- rapidocr:  PaddleOCR models on ONNX Runtime (cross-platform, pip-installable)
- tesseract: pytesseract + the tesseract binary

Spike S5 decides which engine is the default on the PC.
"""

from __future__ import annotations

import re
import shutil
import sys
from functools import lru_cache
from typing import Callable

from PIL import Image

OcrFn = Callable[[Image.Image], str]

# Below this many real words an upright Windows OCR pass counts as "found nothing" and the image
# is retried turned 90 and 270 degrees. (Sideways text comes back as noise like "o 0 O", so
# characters are the wrong measure.)
MIN_UPRIGHT_WORDS = 3


def real_words(text: str) -> int:
    """Tokens of 3+ letters or digits: what OCR noise mostly lacks."""
    return sum(1 for w in re.findall(r"\w+", text) if len(w) >= 3)


def _windows() -> OcrFn | None:
    if sys.platform != "win32":
        return None
    try:
        import asyncio

        from winrt.windows.graphics.imaging import BitmapPixelFormat, SoftwareBitmap
        from winrt.windows.media.ocr import OcrEngine
        from winrt.windows.storage.streams import DataWriter
    except Exception:
        return None

    engine = OcrEngine.try_create_from_user_profile_languages()
    if engine is None:
        return None
    max_dim = int(OcrEngine.max_image_dimension)

    def run(img: Image.Image) -> str:
        img = img.convert("RGBA")
        if max(img.size) > max_dim:
            img.thumbnail((max_dim, max_dim))
        r, g, b, a = img.split()
        bgra = Image.merge("RGBA", (b, g, r, a)).tobytes()
        writer = DataWriter()
        writer.write_bytes(bgra)
        bitmap = SoftwareBitmap.create_copy_from_buffer(
            writer.detach_buffer(), BitmapPixelFormat.BGRA8, img.width, img.height
        )

        async def recognize() -> str:
            result = await engine.recognize_async(bitmap)
            return "\n".join(line.text for line in result.lines)

        return asyncio.run(recognize())

    def run_any_orientation(img: Image.Image) -> str:
        # Windows OCR reads nothing from text turned 90 degrees (e.g. a card photographed
        # sideways, with no EXIF orientation to fix it). When it finds almost nothing, retry
        # turned both ways and keep the longest result. Costs time only for near-empty images.
        text = run(img)
        best = real_words(text)
        if best >= MIN_UPRIGHT_WORDS:
            return text
        for angle in (90, 270):
            turned = run(img.rotate(angle, expand=True))
            if real_words(turned) > best:
                text, best = turned, real_words(turned)
        return text

    return run_any_orientation


def _rapidocr() -> OcrFn | None:
    try:
        import numpy as np
        from rapidocr import RapidOCR
    except Exception:
        return None
    engine = RapidOCR()

    def run(img: Image.Image) -> str:
        result = engine(np.asarray(img.convert("RGB")))
        txts = getattr(result, "txts", None) or ()
        return "\n".join(txts)

    return run


def _tesseract() -> OcrFn | None:
    if shutil.which("tesseract") is None:
        return None
    try:
        import pytesseract
    except Exception:
        return None
    return lambda img: pytesseract.image_to_string(img)


_FACTORIES: dict[str, Callable[[], OcrFn | None]] = {
    "windows": _windows,
    "rapidocr": _rapidocr,
    "tesseract": _tesseract,
}
PREFERENCE = ["windows", "rapidocr", "tesseract"]


@lru_cache(maxsize=None)
def get_engine(name: str) -> OcrFn | None:
    factory = _FACTORIES.get(name)
    return factory() if factory else None


def available_engines() -> list[str]:
    return [name for name in PREFERENCE if get_engine(name) is not None]


def resolve(name: str) -> tuple[str, OcrFn] | None:
    """Resolve "auto" or a named engine to (name, fn); None if nothing is available."""
    names = PREFERENCE if name == "auto" else [name]
    for n in names:
        fn = get_engine(n)
        if fn is not None:
            return n, fn
    return None
