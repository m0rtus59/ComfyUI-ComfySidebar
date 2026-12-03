"""Remove embedded metadata (prompt, workflow, EXIF, XMP, comments) from media files.

This module has no ComfyUI imports, so it can be used and tested on its own.

Images (PNG, JPEG, WebP, GIF) are handled on the container structure (chunks,
segments, blocks) in pure Python. Video and audio are remuxed with ffmpeg using
stream copy. Nothing is ever re-encoded, so the result is lossless and fast.
"""

import os
import shutil
import subprocess
import tempfile

# Ancillary PNG chunks that can carry generation data, EXIF or timestamps.
# Everything needed to decode and colour-manage the image (IHDR, PLTE, IDAT,
# tRNS, gAMA, iCCP, ...) is kept, so the pixels are byte-for-byte untouched.
_PNG_METADATA_CHUNKS = {b"tEXt", b"zTXt", b"iTXt", b"eXIf", b"tIME"}
IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp", ".gif")
# Video and audio need ffmpeg (see find_ffmpeg).
MEDIA_EXTENSIONS = (".mp4", ".webm", ".mov", ".mkv", ".flac", ".mp3", ".ogg", ".wav", ".m4a")
SUPPORTED_EXTENSIONS = IMAGE_EXTENSIONS + MEDIA_EXTENSIONS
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


def _skip_sub_blocks(data, pos):
    while True:
        if pos >= len(data):
            raise ValueError("Truncated GIF")
        size = data[pos]
        pos += size + 1
        if size == 0:
            return pos


def _strip_gif_metadata(data):
    if data[:6] not in (b"GIF87a", b"GIF89a") or len(data) < 13:
        raise ValueError("Not a GIF file")
    packed = data[10]
    pos = 13
    if packed & 0x80:
        pos += 3 * (2 ** ((packed & 7) + 1))
    out = [data[:pos]]
    while pos < len(data):
        block = data[pos]
        start = pos
        if block == 0x3B:  # trailer
            out.append(b"\x3b")
            return b"".join(out)
        if block == 0x2C:  # image: descriptor, optional colour table, LZW data
            local_packed = data[pos + 9]
            pos += 10
            if local_packed & 0x80:
                pos += 3 * (2 ** ((local_packed & 7) + 1))
            pos = _skip_sub_blocks(data, pos + 1)
            out.append(data[start:pos])
        elif block == 0x21:  # extension
            label = data[pos + 1]
            pos += 2
            keep = True
            if label == 0xFF:  # application: keep looping info, drop XMP and anything else
                size = data[pos]
                identifier = data[pos + 1:pos + 1 + size]
                pos = _skip_sub_blocks(data, pos + 1 + size)
                keep = identifier.startswith((b"NETSCAPE", b"ANIMEXTS"))
            elif label == 0xFE:  # comment
                pos = _skip_sub_blocks(data, pos)
                keep = False
            else:  # graphic control (timing/transparency) and plain text: part of the picture
                pos = _skip_sub_blocks(data, pos + 1 + data[pos])
            if keep:
                out.append(data[start:pos])
        else:
            raise ValueError("Corrupt GIF")
    raise ValueError("GIF has no trailer")


def find_ffmpeg():
    """Path of an ffmpeg executable (system install or the imageio-ffmpeg bundle), or None."""
    executable = shutil.which("ffmpeg")
    if executable:
        return executable
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return None


def strip_media_metadata(path, extension, ffmpeg_executable, timeout=300):
    """Remux a video/audio file without global, stream or chapter metadata; returns the new bytes."""
    extension = extension.lower()
    if extension not in MEDIA_EXTENSIONS:
        raise ValueError("Unsupported media format")
    with tempfile.TemporaryDirectory() as folder:
        target = os.path.join(folder, "clean" + extension)
        command = [
            ffmpeg_executable, "-nostdin", "-v", "error", "-i", path,
            "-map", "0:v?", "-map", "0:a?", "-map", "0:s?",
            "-map_metadata", "-1", "-map_metadata:s:v", "-1", "-map_metadata:s:a", "-1",
            "-map_chapters", "-1", "-c", "copy",
            # no "Lavf" encoder tag either
            "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact",
            "-y", target,
        ]
        try:
            result = subprocess.run(command, capture_output=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            raise ValueError("ffmpeg timed out")
        if result.returncode != 0 or not os.path.isfile(target):
            detail = result.stderr.decode("utf-8", "replace").strip().splitlines()[-1:] or ["ffmpeg failed"]
            raise ValueError(detail[0])
        with open(target, "rb") as f:
            return f.read()


def strip_image_metadata(data, extension):
    """Return `data` with embedded metadata removed, without re-encoding pixels."""
    extension = extension.lower()
    if extension == ".png":
        return _strip_png_metadata(data)
    if extension in (".jpg", ".jpeg"):
        return _strip_jpeg_metadata(data)
    if extension == ".webp":
        return _strip_webp_metadata(data)
    if extension == ".gif":
        return _strip_gif_metadata(data)
    raise ValueError("Unsupported image format")
