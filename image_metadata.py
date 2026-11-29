"""Remove embedded metadata (prompt, workflow, EXIF, XMP, comments) from image files.

This module has no ComfyUI imports, so it can be used and tested on its own.

Works on the file's container structure (PNG chunks, JPEG segments, WebP RIFF
chunks) and never re-encodes pixels, so the result is lossless and fast.
"""

# Ancillary PNG chunks that can carry generation data, EXIF or timestamps.
# Everything needed to decode and colour-manage the image (IHDR, PLTE, IDAT,
# tRNS, gAMA, iCCP, ...) is kept, so the pixels are byte-for-byte untouched.
_PNG_METADATA_CHUNKS = {b"tEXt", b"zTXt", b"iTXt", b"eXIf", b"tIME"}
SUPPORTED_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp")
_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


def _strip_png_metadata(data):
    if not data.startswith(_PNG_SIGNATURE):
        raise ValueError("Not a PNG file")
    out = [_PNG_SIGNATURE]
    pos = len(_PNG_SIGNATURE)
    while pos + 8 <= len(data):
        length = int.from_bytes(data[pos:pos + 4], "big")
        chunk_type = data[pos + 4:pos + 8]
        end = pos + 12 + length  # length + type + data + crc
        if end > len(data):
            raise ValueError("Truncated PNG")
        if chunk_type not in _PNG_METADATA_CHUNKS:
            out.append(data[pos:end])
        pos = end
        if chunk_type == b"IEND":
            break
    return b"".join(out)


def _strip_jpeg_metadata(data):
    if data[:2] != b"\xff\xd8":
        raise ValueError("Not a JPEG file")
    out = [b"\xff\xd8"]
    pos = 2
    while pos + 4 <= len(data):
        if data[pos] != 0xFF:
            raise ValueError("Corrupt JPEG")
        marker = data[pos + 1]
        if marker == 0xFF:  # fill byte
            pos += 1
            continue
        if marker == 0xDA:  # start of scan: the rest is entropy-coded data
            out.append(data[pos:])
            return b"".join(out)
        if 0xD0 <= marker <= 0xD9 or marker == 0x01:  # standalone markers
            out.append(data[pos:pos + 2])
            pos += 2
            continue
        length = int.from_bytes(data[pos + 2:pos + 4], "big")
        end = pos + 2 + length
        if end > len(data):
            raise ValueError("Truncated JPEG")
        # Keep JFIF (APP0), ICC profile (APP2) and Adobe colour transform (APP14);
        # drop EXIF/XMP (APP1), other APPn blocks and comments.
        keep = marker in (0xE0, 0xE2, 0xEE) or not (0xE1 <= marker <= 0xEF or marker == 0xFE)
        if keep:
            out.append(data[pos:end])
        pos = end
    raise ValueError("JPEG has no image data")


def _strip_webp_metadata(data):
    if data[:4] != b"RIFF" or data[8:12] != b"WEBP":
        raise ValueError("Not a WebP file")
    chunks = []
    pos = 12
    riff_end = min(len(data), 8 + int.from_bytes(data[4:8], "little"))
    while pos + 8 <= riff_end:
        fourcc = data[pos:pos + 4]
        size = int.from_bytes(data[pos + 4:pos + 8], "little")
        end = pos + 8 + size + (size & 1)  # chunks are padded to even size
        if fourcc not in (b"EXIF", b"XMP "):
            chunk = bytearray(data[pos:end])
            if fourcc == b"VP8X" and len(chunk) >= 9:
                chunk[8] &= ~(0x08 | 0x04)  # clear the EXIF and XMP feature flags
            chunks.append(bytes(chunk))
        pos = end
    body = b"WEBP" + b"".join(chunks)
    return b"RIFF" + len(body).to_bytes(4, "little") + body


def strip_image_metadata(data, extension):
    """Return `data` with embedded metadata removed, without re-encoding pixels."""
    extension = extension.lower()
    if extension == ".png":
        return _strip_png_metadata(data)
    if extension in (".jpg", ".jpeg"):
        return _strip_jpeg_metadata(data)
    if extension == ".webp":
        return _strip_webp_metadata(data)
    raise ValueError("Unsupported image format")
