"""Bounded JPEG-to-JPEG worker. No source paths or executable input are accepted."""

import resource
import sys

# Install limits before importing the decoder or reading any untrusted bytes.
resource.setrlimit(resource.RLIMIT_CPU, (6, 8))
resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024, 512 * 1024 * 1024))
resource.setrlimit(resource.RLIMIT_FSIZE, (2 * 1024 * 1024, 2 * 1024 * 1024))


def thumbnail():
    import io
    import warnings

    from PIL import Image, ImageFile, ImageOps

    Image.MAX_IMAGE_PIXELS = 40_000_000
    ImageFile.LOAD_TRUNCATED_IMAGES = False
    warnings.simplefilter("error", Image.DecompressionBombWarning)
    source = sys.stdin.buffer.read(50 * 1024 * 1024 + 1)
    if not source or len(source) > 50 * 1024 * 1024:
        raise ValueError("input")
    data = io.BytesIO(source)
    try:
        with Image.open(data, formats=("JPEG",)) as image:
            width, height = image.size
            if max(width, height) > 12_000 or width * height > 40_000_000:
                raise ValueError("dimensions")
            image.verify()
    except Image.DecompressionBombError:
        raise ValueError("dimensions") from None
    data.seek(0)
    with Image.open(data, formats=("JPEG",)) as image:
        image.load()
        oriented = ImageOps.exif_transpose(image)
        oriented.thumbnail((512, 512), Image.Resampling.LANCZOS)
        # A fresh pixel-only image prevents implicit EXIF, XMP, ICC and comment copies.
        pixels = Image.new("RGB", oriented.size)
        pixels.paste(oriented.convert("RGB"))
        output = io.BytesIO()
        pixels.save(output, format="JPEG", quality=82)
        result = output.getvalue()
        if len(result) > 2 * 1024 * 1024:
            raise ValueError("output")
        sys.stdout.buffer.write(result)


if __name__ == "__main__":
    try:
        thumbnail()
    except (MemoryError, OSError, ValueError, SyntaxError, Warning):
        sys.stderr.write('{"category":"rejected"}\n')
        sys.exit(2)
    except Exception:
        # Never serialize decoder exceptions: they may contain private metadata.
        sys.stderr.write('{"category":"failed"}\n')
        sys.exit(1)
